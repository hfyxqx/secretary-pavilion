import path from 'node:path';
import { getConfig } from '../config.js';
import * as identity from '../identity.js';
import { callUpstreamOnce } from '../upstream.js';
import { atomicWrite, createLogger, ensureDir, readFileIfExists, todayStr, timeStr } from '../util.js';
import * as archive from './archive.js';
import * as events from './events.js';
import * as index from './index.js';
import * as kbGateway from './kbGateway.js';
import { deleteSourceChunks } from './indexRebuild.js';
import * as registry from './registry.js';
import * as store from './store.js';
import * as transcript from './transcript.js';
import * as vault from './vault.js';
import * as sessionNodes from './sessionNodes.js';

const log = createLogger('consciousness:maintenance');

async function scanConversationMd() {
  const root = store.vaultRoot();
  const dir = path.join(root, '20-对话');
  const files = await vault.listMd(dir);
  const items = [];
  for (const full of files) {
    const text = await readFileIfExists(full);
    if (text === null) continue;
    const fm = registry.parseFrontmatter(text);
    const fs = await import('node:fs');
    const st = await fs.promises.stat(full).catch(() => null);
    items.push({
      rel: path.relative(root, full).replace(/\\/g, '/'),
      full,
      fm,
      mtime: st?.mtimeMs || 0,
      text,
    });
  }
  return items;
}

async function scanLayers(layers) {
  const root = store.vaultRoot();
  const items = [];
  for (const layer of layers) {
    const files = await vault.listMd(path.join(root, layer));
    for (const full of files) {
      const text = await readFileIfExists(full);
      if (text === null) continue;
      const fm = registry.parseFrontmatter(text);
      const fs = await import('node:fs');
      const st = await fs.promises.stat(full).catch(() => null);
      items.push({ rel: path.relative(root, full).replace(/\\/g, '/'), full, fm, text, mtime: st?.mtimeMs || 0 });
    }
  }
  return items;
}

/** 结构 lint（规则层要求：只报告不修改）。 */
export async function lintStructure() {
  const root = store.vaultRoot();
  const fs = await import('node:fs');
  const findings = { L1: [], L2: [], L3: [], L4: [], L5: [] };
  for (const layer of store.KB_LAYERS) {
    // 00-规则（规则）与 90-系统（可重建的自动区）免检；README 是导航指针
    if (layer === '00-规则' || layer === '90-系统') continue;
    for (const full of await vault.listMd(path.join(root, layer))) {
      if (path.basename(full).toLowerCase() === 'readme.md') continue;
      const text = await readFileIfExists(full);
      if (text === null) continue;
      const fm = registry.parseFrontmatter(text);
      const rel = path.relative(root, full).replace(/\\/g, '/');
      if (!fm.uid) findings.L1.push(rel);
      if (layer === '20-对话' && fm.source === 'session' && String(fm.archived) !== 'true') findings.L2.push(rel);
      if (layer === '20-对话') {
        // 规则：文件名日期=导出日；因此与 exported_at 比较（created 是会话开始日，本就会不同）
        const fmDate = String(fm.exported_at || '').slice(0, 10);
        const nameDate = (/^(\d{4}-\d{2}-\d{2})-/.exec(path.basename(full)) || [])[1];
        if (fmDate && nameDate && fmDate !== nameDate) findings.L5.push(rel);
      }
    }
  }
  const rootEntries = await fs.promises.readdir(root, { withFileTypes: true }).catch(() => []);
  for (const ent of rootEntries) {
    if (ent.name.startsWith('.')) continue;
    if (!store.KB_LAYERS.includes(ent.name)) findings.L3.push(ent.name);
  }
  for (const layer of store.KB_LAYERS) {
    if ((await vault.listMd(path.join(root, layer))).length === 0) findings.L4.push(layer);
  }
  return {
    warn: findings.L1.length + findings.L3.length,
    error: findings.L2.length,
    info: findings.L4.length + findings.L5.length,
    findings,
  };
}

const THEME_INSTRUCTION = [
  '你是主题派生器。',
  '输入是若干知识库原文（每段以“路径：<rel>”开头）。',
  '任务：跨素材综合，输出 1–N 个派生页（每页一个主题）：title、正文 content（Markdown，结论先行）、sources（引用输入的路径列表）。',
  '只输出 JSON：{"pages":[{"title":"...","content":"...","sources":["..."]}]}。不要解释。',
].join('\n');

function parseJson(text) {
  const m = /\{[\s\S]*\}/.exec(String(text || ''));
  if (!m) return null;
  try {
    return JSON.parse(m[0]);
  } catch {
    return null;
  }
}

/**
 * 清单 5.4 每日维护六步（顺序固定、任一步失败不阻塞其余）。
 */
export async function runDailyMaintenance({ date = todayStr(), dryRun = false } = {}) {
  const result = { date, dryRun, steps: {} };

  // 0) 事件消费 + 组件/模型日志滚动 + 健康报告滚动
  try {
    const consumed = await events.consumeEvents({ handler: registry.applyEvent });
    const rolled = await events.rollComponents(getConfig().consciousness?.knowledge?.componentLogDays || 90);
    const healthRolled = await events.rollHealth(getConfig().consciousness?.knowledge?.healthDays || 180);
    result.steps.consume = { ok: true, consumed, rolled, healthRolled };
  } catch (e) {
    result.steps.consume = { ok: false, error: e.message };
  }

  // 1) 补漏导出：已归档且有事件、但从未导出过（注册表无记录）的会话
  try {
    const regMap = await registry.loadRegistry();
    const exportedSids = new Set([...regMap.values()].filter((o) => o?.session_id).map((o) => String(o.session_id)));
    const mdBySession = new Set(
      (await scanConversationMd()).map((item) => item.fm.session_id).filter(Boolean).map(String),
    );
    let exported = 0;
    for (const node of sessionNodes.allNodes()) {
      const sid = node.current_session_id;
      if (!sid || !node.archived_at) continue;
      if (mdBySession.has(sid)) continue;
      if (exportedSids.has(sid)) continue; // 曾导出而当前缺失 → 交给第 2 步按“外部删除”处理
      const evs = transcript.eventsFor(sid);
      if (!evs.length) continue;
      if (!dryRun) {
        await vault.exportSession({ sessionId: sid, endId: node.end_id, events: evs, createdAt: evs[0]?.createdAt });
      }
      exported += 1;
    }
    result.steps.exportMissing = { ok: true, exported };
  } catch (e) {
    result.steps.exportMissing = { ok: false, error: e.message };
  }

  // 2a) 双向对齐（注册表驱动）：曾导出过、但文件已被外部删除的会话 → 库内也删（先归档，可恢复）
  try {
    const regMap = await registry.loadRegistry();
    const fs = await import('node:fs');
    const root = store.vaultRoot();
    let externalDeleted = 0;
    for (const obj of regMap.values()) {
      if (obj?.type !== 'conversation' || !obj?.session_id || !obj?.path) continue;
      const full = path.join(root, obj.path);
      let exists = true;
      try {
        await fs.promises.access(full);
      } catch {
        exists = false;
      }
      if (exists) continue;
      const sid = String(obj.session_id);
      if (!transcript.hasEvents(sid)) continue; // 已无内容，第 3 步注册表自愈会清
      if (!dryRun) {
        const node = sessionNodes.nodeBySessionId(sid);
        const sessionKey = node?.session_key || `session:${sid}`;
        await archive.archiveSession({ sessionId: sid, sessionKey, reason: 'deleted' });
        archive.removeEvents(sid);
        sessionNodes.markNodeArchived(sessionKey);
        try {
          const storeMod = await import('../store.js');
          if (typeof storeMod.removeSessionJson === 'function') await storeMod.removeSessionJson(sid);
        } catch {
          // ignore
        }
      }
      externalDeleted += 1;
    }
    result.steps.alignExternal = { ok: true, externalDeleted };
  } catch (e) {
    result.steps.alignExternal = { ok: false, error: e.message };
  }

  // 2b) 双向对齐（文件扫描）：冗余快照 / 未归档残留 / 孤儿
  try {
    const items = await scanConversationMd();
    const bySession = new Map();
    for (const item of items) {
      const sid = item.fm.session_id;
      if (!sid) continue;
      if (!bySession.has(sid)) bySession.set(sid, []);
      bySession.get(sid).push(item);
    }
    let removedResidue = 0;
    let removedDuplicates = 0;
    for (const [sid, list] of bySession) {
      list.sort((a, b) => b.mtime - a.mtime);
      for (const dup of list.slice(1)) {
        if (!dryRun) await kbGateway.deleteObject(dup.rel, { reason: 'duplicate' });
        removedDuplicates += 1;
      }
      const keep = list[0];
      const node = sessionNodes.nodeBySessionId(sid);
      if (!transcript.hasEvents(sid)) {
        // 无内容：孤儿
        if (!dryRun) await kbGateway.deleteObject(keep.rel, { reason: 'orphan' });
        removedResidue += 1;
      } else if (node && !node.archived_at) {
        // 未归档残留：活跃会话不应有导出 md
        if (!dryRun) await kbGateway.deleteObject(keep.rel, { reason: 'residue' });
        removedResidue += 1;
      }
    }
    result.steps.align = { ok: true, removedResidue, removedDuplicates };
  } catch (e) {
    result.steps.align = { ok: false, error: e.message };
  }

  // 3) 注册表自愈（以文件 uid 为准）
  try {
    const healed = await registry.reconcileFromFiles({ write: !dryRun });
    result.steps.registry = { ok: true, ...healed, missingUid: healed.missingUid.length };
  } catch (e) {
    result.steps.registry = { ok: false, error: e.message };
  }

  // 4) 去空段（只剩 frontmatter 的 md）
  try {
    let removed = 0;
    for (const item of await scanLayers(store.KB_LAYERS)) {
      const body = item.text.replace(/^---[\s\S]*?\n---\n?/, '').trim();
      if (!body) {
        if (!dryRun) await kbGateway.deleteObject(item.rel, { reason: 'empty' });
        removed += 1;
      }
    }
    result.steps.emptySections = { ok: true, removed };
  } catch (e) {
    result.steps.emptySections = { ok: false, error: e.message };
  }

  // 5) 索引去尸：删死会话块 → 孤儿向量 → 增量重建
  try {
    let deadRemoved = 0;
    if (!dryRun) {
      const idxModule = await import('./indexRebuild.js');
      const db = await import('./db.js');
      const h = db.getDb();
      const rows = h.prepare("SELECT id, path, source FROM memory_index_sources WHERE path LIKE 'sessions:%'").all();
      for (const row of rows) {
        const sid = String(row.path).slice('sessions:'.length);
        if (transcript.isDeadSession(sid)) {
          // 统一走 deleteSourceChunks：同时清 chunks / vec_rowids / vec0 / paths_fts / index_state
          deleteSourceChunks(h, row);
          deadRemoved += 1;
        }
      }
      const purged = idxModule.purgeOrphanVectors();
      const rebuild = await index.rebuildIndex({ reason: 'knowledge' });
      result.steps.indexPurge = { ok: true, deadRemoved, purged, rebuild: { changed: rebuild.changed, removed: rebuild.removed } };
    } else {
      result.steps.indexPurge = { ok: true, dryRun: true };
    }
  } catch (e) {
    result.steps.indexPurge = { ok: false, error: e.message };
  }

  // 5b) 结构 lint（只报告不修改）
  try {
    const lint = await lintStructure();
    result.steps.lint = { ok: true, warn: lint.warn, error: lint.error, info: lint.info, findings: lint.findings };
  } catch (e) {
    result.steps.lint = { ok: false, error: e.message };
  }

  // 6) 主题派生（每轮限 N 页）
  try {
    const maxPages = Math.max(0, Number(getConfig().consciousness?.knowledge?.themesPerRun) || 0);
    if (!maxPages) {
      result.steps.themes = { ok: true, pages: 0, skipped: 'disabled' };
    } else if (dryRun) {
      result.steps.themes = { ok: true, dryRun: true };
    } else {
      const inputs = (await scanLayers(['40-知识', '50-文献']))
        .filter((item) => path.basename(item.rel).toLowerCase() !== 'readme.md')
        .sort((a, b) => b.mtime - a.mtime)
        .slice(0, 6);
      if (!inputs.length) {
        result.steps.themes = { ok: true, pages: 0, skipped: 'no-inputs' };
      } else {
        const themeT0 = Date.now();
        const text = await callUpstreamOnce(
          [
            { role: 'system', content: THEME_INSTRUCTION },
            {
              role: 'user',
              content: inputs
                .map((item) => `路径：${item.rel}\n${item.text.slice(0, 4000)}`)
                .join('\n\n'),
            },
          ],
          { maxTokens: 1600, timeoutMs: 120000, sessionKey: `sp-task:theme:${date}` },
        );
        await events.appendLlmLog({
          task: 'knowledge',
          stage: 'themes',
          model: getConfig().upstream?.model,
          ms: Date.now() - themeT0,
          ok: true,
        });
        const obj = parseJson(text);
        const pages = Array.isArray(obj?.pages) ? obj.pages.slice(0, maxPages) : [];
        const regMap = await registry.loadRegistry();
        const uidByPath = new Map();
        for (const entry of regMap.values()) {
          if (entry?.path && entry?.uid) uidByPath.set(String(entry.path).replace(/\\/g, '/'), entry.uid);
        }
        const written = [];
        const skipped = [];
        for (const page of pages) {
          const title = String(page?.title || '').trim();
          if (!title) continue;
          const sourcePaths = Array.isArray(page?.sources) ? page.sources.map((s) => String(s).replace(/\\/g, '/')) : [];
          const sourceUids = sourcePaths.map((p) => uidByPath.get(p)).filter(Boolean);
          if (sourceUids.length < 2) {
            // 规则：每页至少 2 个可解析来源
            skipped.push(title);
            continue;
          }
          const safeTitle = title.replace(/[\\/:*?"<>|]/g, '-').trim();
          const res = await kbGateway.writeObject({
            relPath: `45-派生/Synthesis/${safeTitle}.md`,
            content: String(page?.content || ''),
            type: 'derived',
            source: 'derived',
            extra: { sources: sourceUids.join(','), needs_review: 'false' },
          });
          written.push(res.path);
        }
        result.steps.themes = { ok: true, pages: written.length, paths: written, skipped };
      }
    }
  } catch (e) {
    result.steps.themes = { ok: false, error: e.message };
  }

  const failedSteps = Object.entries(result.steps).filter(([, v]) => v && v.ok === false);
  result.ok = failedSteps.length === 0;
  result.failedSteps = failedSteps.map(([k]) => k);
  const { appendDreamDiary } = await import('./dreaming.js');
  if (!dryRun) {
    await appendDreamDiary(
      `- ${todayStr()} ${timeStr()} 知识库维护：${Object.entries(result.steps)
        .map(([k, v]) => `${k}=${v?.ok === false ? 'ERR' : 'ok'}`)
        .join(' ')}`,
    );
    // 清单 §5.3：双向对齐/维护报告每轮一份，保留
    try {
      const fsMod = await import('node:fs');
      const reportsDir = path.join(store.vaultRoot(), '90-系统', 'reports');
      await ensureDir(reportsDir);
      await fsMod.promises.appendFile(
        path.join(reportsDir, `maintenance-${todayStr()}.jsonl`),
        `${JSON.stringify({
          ts: Date.now(),
          date,
          ok: result.ok,
          failedSteps: result.failedSteps,
          steps: Object.fromEntries(Object.entries(result.steps).map(([k, v]) => [k, v?.ok !== false])),
        })}\n`,
        'utf8',
      );
    } catch {
      // 报告失败不影响维护结果
    }
  }
  log.info(
    `知识库维护 ${dryRun ? '(dry-run) ' : ''}${result.ok ? '全部完成' : `失败步骤: ${result.failedSteps.join(',')}`}`,
  );
  return result;
}
