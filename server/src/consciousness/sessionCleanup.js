import path from 'node:path';
import { promises as fs } from 'node:fs';
import { DATA_DIR } from '../config.js';
import { atomicWrite, createLogger, ensureDir } from '../util.js';
import * as db from './db.js';
import { vaultRoot } from './store.js';
import * as store from '../store.js';
import * as registry from './registry.js';
import * as kbGateway from './kbGateway.js';
import * as indexRebuild from './indexRebuild.js';

const log = createLogger('consciousness:cleanup');

function cleanUserText(raw) {
  let text = String(raw ?? '').trim();
  if (/^\[\s*[\{\[]/.test(text)) {
    try {
      const arr = JSON.parse(text);
      if (Array.isArray(arr)) {
        const parts = [];
        for (const it of arr) {
          if (!it || typeof it !== 'object') continue;
          if (it.kind !== undefined) {
            if (String(it.kind).toLowerCase() === 'user' && typeof it.content === 'string' && it.content.trim()) {
              parts.push(it.content.trim());
            }
            continue;
          }
          if (it.type === 'text' && typeof it.text === 'string' && it.text.trim()) parts.push(it.text.trim());
        }
        if (parts.length) text = parts.join('\n');
      }
    } catch {
      // 普通文本
    }
  }
  text = text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, ' ');
  return text.replace(/\s+/g, ' ').trim();
}

function clip(text, max = 120) {
  const t = String(text || '').replace(/\s+/g, ' ').trim();
  return t.length > max ? `${t.slice(0, max)}…` : t;
}

function ensureEntry(map, id) {
  let e = map.get(id);
  if (!e) {
    e = {
      id,
      title: '',
      search: '',
      kind: 'chat',
      auxiliary: false,
      pinned: false,
      archived: false,
      messageCount: 0,
      eventCount: 0,
      hasJson: false,
      hasEvents: false,
      hasArchive: false,
      ends: new Set(),
      kbFiles: [],
      updatedAt: 0,
      createdAt: 0,
    };
    map.set(id, e);
  }
  return e;
}

async function readJsonSessions(map) {
  let files = [];
  try {
    files = await fs.readdir(store.SESSIONS_DIR);
  } catch {
    return 0;
  }
  let count = 0;
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    let session;
    try {
      session = JSON.parse(await fs.readFile(path.join(store.SESSIONS_DIR, file), 'utf8'));
    } catch {
      continue;
    }
    if (!session || typeof session !== 'object') continue;
    const id = String(session.id || file.replace(/\.json$/, ''));
    if (!id) continue;
    const e = ensureEntry(map, id);
    e.hasJson = true;
    e.auxiliary = session.auxiliary === true;
    e.messageCount = Array.isArray(session.messages) ? session.messages.length : 0;
    e.ends = new Set([...e.ends, ...Object.keys(session.ends || {})]);
    e.createdAt = Number(session.createdAt) || e.createdAt;
    e.updatedAt = Math.max(e.updatedAt, Number(session.updatedAt) || Number(session.createdAt) || 0);
    if (!e.title) {
      const firstUser = (session.messages || []).find((m) => m && m.role === 'user');
      e.title = clip(cleanUserText(firstUser?.content ?? ''), 160) || id;
    }
    const lastUser = [...(session.messages || [])].reverse().find((m) => m && m.role === 'user');
    const lastText = clip(cleanUserText(lastUser?.content ?? ''), 160);
    e.search = `${e.search}\n${e.id}\n${e.title}\n${lastText}`.trim();
    count += 1;
  }
  return count;
}

function readSqlite(map) {
  if (!db.isReady()) return;
  const h = db.getDb();
  const sessions = h
    .prepare(
      `SELECT session_id AS sid, COUNT(*) AS n, MIN(created_at) AS firstAt, MAX(created_at) AS lastAt
       FROM transcript_events GROUP BY session_id`,
    )
    .all();
  const firstEvent = h.prepare('SELECT event_json AS eventJson FROM transcript_events WHERE session_id = ? ORDER BY seq ASC LIMIT 1');
  for (const row of sessions) {
    const sid = String(row.sid || '');
    if (!sid) continue;
    const e = ensureEntry(map, sid);
    e.hasEvents = true;
    e.eventCount = Number(row.n) || 0;
    e.createdAt = e.createdAt || Number(row.firstAt) || 0;
    e.updatedAt = Math.max(e.updatedAt, Number(row.lastAt) || 0);
    if (!e.title) {
      const first = firstEvent.get(sid);
      if (first) {
        try {
          const evt = JSON.parse(first.eventJson);
          if (evt && (evt.type === 'user' || evt.role === 'user')) {
            e.title = clip(cleanUserText(evt.content ?? evt.text ?? ''), 160);
          }
        } catch {
          // ignore
        }
      }
      if (!e.title) e.title = sid;
    }
    e.search = `${e.search}\n${e.title}`.trim();
  }

  for (const node of h.prepare('SELECT * FROM session_nodes').all()) {
    const sid = String(node.current_session_id || '');
    if (!sid) continue;
    const e = ensureEntry(map, sid);
    e.pinned = Boolean(node.pinned_at);
    e.archived = Boolean(node.archived_at);
    e.kind = String(node.kind || e.kind || 'chat');
    if (node.end_id) e.ends.add(String(node.end_id));
  }

  const archived = h
    .prepare(
      `SELECT session_id AS sid FROM session_transcript_archives
       UNION SELECT session_id AS sid FROM session_transcript_cold_archives`,
    )
    .all();
  for (const row of archived) {
    const sid = String(row.sid || '');
    if (!sid) continue;
    const e = ensureEntry(map, sid);
    e.hasArchive = true;
    if (!e.title) e.title = sid;
    e.search = `${e.search}\n${e.title}`.trim();
  }
}

async function readVaultExports(map) {
  const dir = path.join(vaultRoot(), '20-对话');
  let files = [];
  try {
    files = await fs.readdir(dir);
  } catch {
    return;
  }
  for (const name of files) {
    if (!name.endsWith('.md') || name.toLowerCase() === 'readme.md') continue;
    const full = path.join(dir, name);
    let text = '';
    try {
      text = await fs.readFile(full, 'utf8');
    } catch {
      continue;
    }
    const fm = registry.parseFrontmatter(text);
    const sid = String(fm.session_id || '').trim();
    if (!sid) continue;
    const rel = `20-对话/${name}`;
    const e = ensureEntry(map, sid);
    e.kbFiles.push(rel);
    if (!e.title) e.title = clip(String(fm.title || name).replace(/^会话\s*/, ''), 160) || sid;
    e.search = `${e.search}\n${e.title}\n${name}\n${rel}`.trim();
  }
}

export async function collectSessionInventory() {
  const map = new Map();
  const jsonCount = await readJsonSessions(map);
  readSqlite(map);
  await readVaultExports(map);
  const items = [...map.values()].map((e) => ({
    id: e.id,
    title: e.title || e.id,
    kind: e.kind || 'chat',
    auxiliary: Boolean(e.auxiliary),
    pinned: Boolean(e.pinned),
    archived: Boolean(e.archived),
    messageCount: e.messageCount,
    eventCount: e.eventCount,
    hasJson: Boolean(e.hasJson),
    hasEvents: Boolean(e.hasEvents),
    hasArchive: Boolean(e.hasArchive),
    ends: [...e.ends],
    kbFiles: e.kbFiles,
    updatedAt: e.updatedAt || 0,
    search: e.search.toLowerCase(),
  }));
  items.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0) || a.id.localeCompare(b.id));
  return { items, jsonCount };
}

function planFromInventory(inventory, { keyword = '', keepPinned = true } = {}) {
  const q = String(keyword || '').trim().toLowerCase();
  const matched = [];
  let skippedPinned = 0;
  for (const item of inventory.items) {
    if (keepPinned && item.pinned) {
      if (!q || item.search.includes(q)) skippedPinned += 1;
      continue;
    }
    if (q && !item.search.includes(q) && !item.id.toLowerCase().includes(q)) continue;
    matched.push(item);
  }
  const summary = {
    considered: inventory.items.length,
    matched: matched.length,
    withJson: matched.filter((m) => m.hasJson).length,
    withEvents: matched.filter((m) => m.hasEvents).length,
    withArchive: matched.filter((m) => m.hasArchive).length,
    kbFiles: matched.reduce((n, m) => n + m.kbFiles.length, 0),
    skippedPinned,
    ids: matched.map((m) => m.id),
    samples: matched.slice(0, 8).map((m) => ({
      id: m.id,
      title: clip(m.title, 100),
      updatedAt: m.updatedAt || 0,
      events: m.eventCount || 0,
      kbFiles: m.kbFiles.length,
    })),
  };
  return { matched, summary, keyword: q, keepPinned };
}

function cleanupStamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

async function backupBeforeCleanup(matched, meta) {
  const kind = meta.kind || 'session-cleanup';
  const prefix = kind === 'session-delete' ? 'session-delete' : 'session-cleanup';
  const dir = path.join(DATA_DIR, 'backups', `${prefix}-${cleanupStamp()}`);
  await ensureDir(dir);
  if (db.isReady()) {
    const sqlitePath = path.join(dir, 'consciousness.sqlite');
    db.getDb().exec(`VACUUM INTO '${sqlitePath.replace(/'/g, "''").replace(/\\/g, '/')}'`);
  }
  const copied = { sessions: 0, kbFiles: 0 };
  if (matched.some((m) => m.hasJson)) {
    const sessionsDir = path.join(dir, 'sessions');
    await ensureDir(sessionsDir);
    for (const item of matched) {
      if (!item.hasJson) continue;
      const file = path.join(store.SESSIONS_DIR, `${store.sanitizeSessionId(item.id)}.json`);
      try {
        await fs.copyFile(file, path.join(sessionsDir, `${store.sanitizeSessionId(item.id)}.json`));
        copied.sessions += 1;
      } catch {
        // JSON 可能刚好不存在
      }
    }
  }
  if (matched.some((m) => m.kbFiles.length)) {
    const vaultBase = vaultRoot();
    const kbDir = path.join(dir, '20-对话');
    await ensureDir(kbDir);
    for (const item of matched) {
      for (const rel of item.kbFiles) {
        try {
          await fs.copyFile(path.join(vaultBase, rel), path.join(kbDir, path.basename(rel)));
          copied.kbFiles += 1;
        } catch {
          // 文件可能刚好不存在
        }
      }
    }
  }
  await atomicWrite(
    path.join(dir, 'manifest.json'),
    JSON.stringify(
      {
        kind,
        createdAt: new Date().toISOString(),
        keyword: meta.keyword || '',
        keepPinned: meta.keepPinned !== false,
        ids: matched.map((m) => m.id),
        kbFiles: matched.flatMap((m) => m.kbFiles),
        copied,
        sqliteBackup: db.isReady() ? 'consciousness.sqlite' : '',
      },
      null,
      2,
    ),
  );
  return dir;
}

function deleteSqliteRows(ids) {
  if (!db.isReady() || !ids.length) return { events: 0, nodes: 0, archives: 0 };
  const h = db.getDb();
  const delEvents = h.prepare('DELETE FROM transcript_events WHERE session_id = ?');
  const delNodes = h.prepare('DELETE FROM session_nodes WHERE current_session_id = ? OR session_key = ?');
  const delArchives = h.prepare('DELETE FROM session_transcript_archives WHERE session_id = ?');
  const delCold = h.prepare('DELETE FROM session_transcript_cold_archives WHERE session_id = ?');
  const delState = h.prepare('DELETE FROM session_transcript_index_state WHERE session_id = ?');
  const out = { events: 0, nodes: 0, archives: 0 };
  db.transaction(() => {
    for (const sid of ids) {
      out.events += Number(delEvents.run(sid).changes || 0);
      out.nodes += Number(delNodes.run(sid, `session:${sid}`).changes || 0);
      const a = Number(delArchives.run(sid).changes || 0);
      const c = Number(delCold.run(sid).changes || 0);
      out.archives += a + c;
      delState.run(sid);
    }
  });
  return out;
}

async function purgeMatched(matched, meta = {}) {
  const kind = meta.kind || 'session-cleanup';
  const backupDir = await backupBeforeCleanup(matched, { ...meta, kind });
  const ids = matched.map((m) => m.id);
  const kbTargets = matched.flatMap((m) => m.kbFiles);

  // 1) 知识库导出：走网关删文件并记事件，随后同步注册表
  let kbDeleted = 0;
  for (const rel of kbTargets) {
    try {
      const out = await kbGateway.deleteObject(rel, { reason: kind });
      if (out?.ok) kbDeleted += 1;
    } catch (e) {
      log.warn(`清理知识库导出失败 ${rel}: ${e.message}`);
    }
  }

  // 2) SQLite：会话事件/节点/归档/索引状态
  const sqlDeleted = deleteSqliteRows(ids);

  // 3) 检索索引：删掉对应 sessions 源（以及可能残留的 20-对话 kb 源）
  const indexPaths = [...ids.map((id) => `sessions:${id}`), ...kbTargets.map((rel) => `kb:${rel}`)];
  let indexDeleted = 0;
  try {
    indexDeleted = indexRebuild.deleteIndexPaths(indexPaths);
  } catch (e) {
    log.warn('清理检索索引失败:', e.message);
  }

  // 4) 会话 JSON
  let jsonDeleted = 0;
  for (const item of matched) {
    if (!item.hasJson) continue;
    try {
      if (await store.removeSessionJson(item.id)) jsonDeleted += 1;
    } catch (e) {
      log.warn(`清理会话 JSON 失败 ${item.id}: ${e.message}`);
    }
  }

  // 5) 注册表与磁盘对齐（删除已移除知识库文件的登记）
  try {
    await registry.reconcileFromFiles({ write: true });
  } catch (e) {
    log.warn('清理后注册表同步失败:', e.message);
  }

  return {
    backupDir,
    removed: {
      sessionJson: jsonDeleted,
      events: sqlDeleted.events,
      nodes: sqlDeleted.nodes,
      archives: sqlDeleted.archives,
      kbFiles: kbDeleted,
      indexSources: indexDeleted,
    },
  };
}

/** 单条会话删除：同样先备份进回收站，再同步清理 SQLite/JSON/知识库/索引；不进会话归档。 */
export async function deleteSessionToRecycle(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!sid) return { ok: false, error: 'missing-session-id' };
  const inventory = await collectSessionInventory();
  const item = inventory.items.find((e) => e.id === sid);
  if (!item) return { ok: false, error: '会话不存在', notFound: true };
  const { backupDir, removed } = await purgeMatched([item], {
    kind: 'session-delete',
    keyword: '',
    keepPinned: false,
  });
  log.info(
    `删除会话 ${sid}（备份进回收站）：json=${removed.sessionJson} events=${removed.events} archives=${removed.archives} kb=${removed.kbFiles} index=${removed.indexSources} 备份=${backupDir}`,
  );
  return { ok: true, id: sid, removed, backupDir, backupName: path.basename(backupDir) };
}

/** 预览或执行聊天记录清理（SQLite + 会话 JSON + 知识库 20-对话 + 注册表 + 检索索引同步）。 */
export async function cleanupSessions({ keyword = '', keepPinned = true, dryRun = true } = {}) {
  const inventory = await collectSessionInventory();
  const plan = planFromInventory(inventory, { keyword, keepPinned });
  if (dryRun) {
    return { ok: true, dryRun: true, ...plan.summary };
  }
  const { matched, summary } = plan;
  if (!matched.length) {
    return {
      ok: true,
      dryRun: false,
      ...summary,
      removed: { sessionJson: 0, events: 0, nodes: 0, archives: 0, kbFiles: 0, indexSources: 0 },
      backupDir: '',
    };
  }

  const { backupDir, removed } = await purgeMatched(matched, { keyword, keepPinned, kind: 'session-cleanup' });
  const result = {
    ok: true,
    dryRun: false,
    ...summary,
    removed,
    backupDir,
  };
  log.info(
    `聊天记录清理：匹配 ${summary.matched} 条（json=${removed.sessionJson} events=${removed.events} archives=${removed.archives} kb=${removed.kbFiles} index=${removed.indexSources}）备份=${backupDir}`,
  );
  return result;
}
