import { getRegistry } from '../store.js';
import { scanShelf } from '../skills/shelf.js';
import { createDelivery, listDeliveries } from '../skills/deliver.js';
import * as mcpHands from '../mcpHands.js';
import { readJSON, sendError, sendJSON } from '../util.js';

export async function skillsRoutes(req, res, url) {
  if (!url.pathname.startsWith('/v1/admin/skills')) return false;

  if (url.pathname === '/v1/admin/skills' && req.method === 'GET') {
    const skills = await scanShelf();
    const now = Date.now();
    const registry = getRegistry();
    const ends = Object.entries(registry.ends || {})
      .map(([id, e]) => ({
        id,
        name: e.name || id,
        lastSeen: e.lastSeen || 0,
        online: now - (e.lastSeen || 0) < 90000,
        // MCP 桥接已连接的端：技能传送直接走 install_skill，不再依赖端协议领取
        mcpConnected: mcpHands.isMcpHand(id),
        mcpConfigured: mcpHands.isMcpConfigured(id),
        mcpStatus: (mcpHands.getMcpHandsStatus().find((h) => h.id === id) || {}).status || '',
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

  sendError(res, 404, `未知书架接口: ${req.method} ${url.pathname}`, 'not_found');
  return true;
}
