import { getRegistry } from '../store.js';
import { promises as fs } from 'node:fs';
import { deleteShelfSkill, importShelfSkillZip, resolveShelfSkillZip, scanShelf } from '../skills/shelf.js';
import { createDelivery, listDeliveries, removePendingDeliveriesForSkill } from '../skills/deliver.js';
import { callUpstreamOnce } from '../upstream.js';
import * as mcpHands from '../mcpHands.js';
import { readJSON, sendError, sendJSON } from '../util.js';

export async function skillsRoutes(req, res, url) {
  if (!url.pathname.startsWith('/v1/admin/skills')) return false;

  if (url.pathname === '/v1/admin/skills' && req.method === 'GET') {
    const skills = await scanShelf();
    const now = Date.now();
    const registry = getRegistry();
    const mcpStatus = new Map(mcpHands.getMcpHandsStatus().map((h) => [h.id, h]));
    const ends = Object.entries(registry.ends || {})
      .map(([id, e]) => ({
        id,
        name: e.name || id,
        lastSeen: e.lastSeen || 0,
        online: now - (e.lastSeen || 0) < 90000,
        // MCP 桥接已连接的端：技能传送直接走 install_skill，不再依赖端协议领取
        mcpConnected: mcpHands.isMcpHand(id),
        mcpConfigured: mcpHands.isMcpConfigured(id),
        mcpStatus: (mcpStatus.get(id) || {}).status || '',
        // 只聊天接入、从未走过端协议的端可能不支持 /v1/end/skills 领取
        endProtocol: Boolean(e.endProtocolAt) || e.nameSource === 'registered' || Array.isArray(registry.tools?.[id]),
      }))
      .sort((a, b) => Number(b.online) - Number(a.online) || a.name.localeCompare(b.name, 'zh-CN'));
    const deliveries = (await listDeliveries(50)).map((d) => ({
      id: d.id,
      skill: d.skill,
      displayName: d.displayName,
      end: d.end,
      endName: d.endName,
      status: d.status,
      via: d.via || '',
      installedDir: d.installedDir || '',
      fileCount: Array.isArray(d.files) ? d.files.length : 0,
      bytes: d.bytes || 0,
      createdAt: d.createdAt || null,
      pulledAt: d.pulledAt || null,
      ackedAt: d.ackedAt || null,
      error: d.error || '',
    }));
    sendJSON(res, 200, { ok: true, skills, ends, deliveries });
    return true;
  }

  if (url.pathname === '/v1/admin/skills/import' && req.method === 'POST') {
    let body;
    try {
      body = await readJSON(req, 160 * 1024 * 1024);
    } catch (e) {
      sendError(res, 413, e.message || '读取上传内容失败', 'invalid_request_error');
      return true;
    }
    const dataRaw = String(body?.dataBase64 || '').replace(/^data:[^,]*,/, '');
    if (!dataRaw) {
      sendError(res, 400, '缺少 zip 文件内容', 'invalid_request_error');
      return true;
    }
    let buffer;
    try {
      buffer = Buffer.from(dataRaw, 'base64');
    } catch {
      sendError(res, 400, 'zip 内容不是合法 base64', 'invalid_request_error');
      return true;
    }
    const out = await importShelfSkillZip({ filename: String(body?.filename || ''), buffer, overwrite: body?.overwrite === true });
    if (out.conflict) {
      sendJSON(res, 409, { ok: false, conflict: true, name: out.name, error: { message: `书架里已有同名技能「${out.name}」`, type: 'conflict' } });
      return true;
    }
    if (!out.ok) {
      sendError(res, 400, out.error || '导入技能失败', 'invalid_request_error');
      return true;
    }
    sendJSON(res, 200, { ok: true, ...out });
    return true;
  }

  if (url.pathname === '/v1/admin/skills/delete' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const names = Array.isArray(body.names)
      ? [...new Set(body.names.map((n) => String(n || '').trim()).filter(Boolean))].slice(0, 500)
      : [];
    if (!names.length) {
      sendError(res, 400, '缺少要删除的技能', 'invalid_request_error');
      return true;
    }
    const deleted = [];
    const failed = [];
    for (const name of names) {
      try {
        const out = await deleteShelfSkill(name);
        if (!out.ok) {
          failed.push({ name, error: out.error || '删除失败' });
          continue;
        }
        const cancelledDeliveries = await removePendingDeliveriesForSkill(out.name).catch(() => 0);
        deleted.push({ name: out.name, backup: out.backup || '', cancelledDeliveries });
      } catch (e) {
        failed.push({ name, error: e instanceof Error ? e.message : String(e) });
      }
    }
    sendJSON(res, 200, { ok: failed.length === 0 || deleted.length > 0, deleted, failed });
    return true;
  }

  if (url.pathname === '/v1/admin/skills/deliver-batch' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const end = String(body.end || '').trim();
    const skills = Array.isArray(body.skills)
      ? [...new Set(body.skills.map((s) => String(s || '').trim()).filter(Boolean))].slice(0, 200)
      : [];
    if (!end || !skills.length) {
      sendError(res, 400, '缺少 skills 或 end', 'invalid_request_error');
      return true;
    }
    const results = [];
    for (const skill of skills) {
      try {
        const out = await createDelivery({ skill, end });
        const d = out?.delivery || null;
        results.push({
          skill,
          ok: true,
          existing: Boolean(out?.existing),
          status: d?.status || '',
          delivery: d
            ? {
                id: d.id,
                skill: d.skill,
                displayName: d.displayName,
                end: d.end,
                endName: d.endName,
                status: d.status,
                via: d.via || '',
                installedDir: d.installedDir || '',
                error: d.error || '',
              }
            : null,
        });
      } catch (e) {
        results.push({ skill, ok: false, error: e instanceof Error ? e.message : String(e) });
      }
    }
    sendJSON(res, 200, { ok: results.some((r) => r.ok), results });
    return true;
  }

  if (url.pathname === '/v1/admin/skills/export' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const names = Array.isArray(body.names)
      ? [...new Set(body.names.map((n) => String(n || '').trim()).filter(Boolean))].slice(0, 200)
      : [];
    if (!names.length) {
      sendError(res, 400, '缺少要导出的技能', 'invalid_request_error');
      return true;
    }
    const files = [];
    for (const name of names) {
      const zipPath = resolveShelfSkillZip(name);
      if (!zipPath) continue;
      try {
        const st = await fs.stat(zipPath);
        if (!st.isFile()) continue;
        const data = await fs.readFile(zipPath);
        files.push({ path: `${name}.zip`, size: data.length, dataBase64: data.toString('base64') });
      } catch {
        // skip missing
      }
    }
    if (!files.length) {
      sendError(res, 404, '没有可导出的技能', 'not_found');
      return true;
    }
    sendJSON(res, 200, { ok: true, count: files.length, files });
    return true;
  }

  if (url.pathname === '/v1/admin/skills/translate' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const text = String(body.text || '').trim();
    const target = body.target === 'en' ? 'en' : 'zh';
    if (!text) {
      sendError(res, 400, '缺少要翻译的文字', 'invalid_request_error');
      return true;
    }
    if (text.length > 8000) {
      sendError(res, 400, '简介太长（最多 8000 字）', 'invalid_request_error');
      return true;
    }
    try {
      const out = await callUpstreamOnce(
        [
          {
            role: 'system',
            content:
              target === 'en'
                ? 'You are a professional translator. Translate the user-provided skill description into natural, accurate English. Output only the translation; keep formatting and proper nouns, do not add explanations.'
                : '你是专业翻译。把用户提供的技能简介翻译成自然、准确的简体中文。只输出译文；保留原有格式与专有名词，不要解释或补充。',
          },
          { role: 'user', content: text },
        ],
        { maxTokens: 1500, timeoutMs: 60000 },
      );
      const translated = String(out || '').trim();
      if (!translated) {
        sendError(res, 502, '模型没有返回译文', 'upstream_error');
        return true;
      }
      sendJSON(res, 200, { ok: true, target, text: translated });
    } catch (e) {
      sendError(res, 502, e instanceof Error ? e.message : String(e), 'upstream_error');
    }
    return true;
  }

  if (url.pathname === '/v1/admin/skills/deliver' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    try {
      const out = await createDelivery({ skill: body.skill, end: body.end });
      sendJSON(res, 200, { ok: true, ...out });
    } catch (e) {
      sendError(res, 400, e.message, 'invalid_request_error');
    }
    return true;
  }

  const skillDelete = /^\/v1\/admin\/skills\/([^/]+)$/.exec(url.pathname);
  if (skillDelete && req.method === 'DELETE') {
    try {
      const out = await deleteShelfSkill(decodeURIComponent(skillDelete[1]));
      if (!out.ok) {
        sendError(res, out.notFound ? 404 : 400, out.error || '删除失败', out.notFound ? 'not_found' : 'invalid_request_error');
        return true;
      }
      const cancelledDeliveries = await removePendingDeliveriesForSkill(out.name).catch(() => 0);
      sendJSON(res, 200, { ...out, cancelledDeliveries });
    } catch (e) {
      sendError(res, 400, e instanceof Error ? e.message : String(e), 'invalid_request_error');
    }
    return true;
  }

  sendError(res, 404, `未知书架接口: ${req.method} ${url.pathname}`, 'not_found');
  return true;
}
