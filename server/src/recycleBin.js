import path from 'node:path';
import fsSync from 'node:fs';
import { promises as fs } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR, getConfig, updateConfig } from './config.js';
import { createLogger } from './util.js';
import * as db from './consciousness/db.js';
import * as indexRebuild from './consciousness/indexRebuild.js';
import * as registry from './consciousness/registry.js';
import { vaultRoot } from './consciousness/store.js';
import * as sessionStore from './store.js';
import * as shelfTrash from './shelfTrash.js';

const log = createLogger('recycle');

const SCHEDULED_BACKUP_RE = /^\d{4}-\d{2}-\d{2}/;
const DAY_MS = 24 * 60 * 60 * 1000;

function backupsRoot() {
  return path.join(DATA_DIR, 'backups');
}

function safeName(raw) {
  const s = String(raw || '').trim();
  if (!s || s.startsWith('.') || s.includes('/') || s.includes('\\') || s.includes('..')) return '';
  return s;
}

function retentionDays() {
  const n = Number(getConfig().recycleBin?.retentionDays);
  return Number.isFinite(n) && n > 0 ? Math.min(3650, Math.floor(n)) : 0;
}

function classify(name) {
  const shelf = shelfTrash.shelfBackupMeta(name);
  if (shelf) return shelf;
  if (name.startsWith('session-cleanup-')) return { kind: 'session-cleanup', label: '聊天记录清理', restorable: true };
  if (name.startsWith('session-delete-')) return { kind: 'session-delete', label: '删除对话', restorable: true };
  if (name.startsWith('conv-export-')) return { kind: 'conv-export', label: '对话导出整理', restorable: true };
  if (name.startsWith('reset-')) return { kind: 'reset', label: '重置引导', restorable: false };
  if (name.startsWith('dsh-name-fix-')) return { kind: 'other', label: '旧数据修正', restorable: false };
  return { kind: 'other', label: '删除备份', restorable: false };
}

async function dirSize(dir) {
  let total = 0;
  let entries = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const ent of entries) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) total += await dirSize(full);
    else if (ent.isFile()) {
      const st = await fs.stat(full).catch(() => null);
      if (st) total += st.size || 0;
    }
  }
  return total;
}

async function readManifest(dir) {
  try {
    const parsed = JSON.parse(await fs.readFile(path.join(dir, 'manifest.json'), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

async function scanItems() {
  const root = backupsRoot();
  const dirs = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  const days = retentionDays();
  const items = [];
  for (const ent of dirs) {
    if (!ent.isDirectory() || SCHEDULED_BACKUP_RE.test(ent.name)) continue;
    const full = path.join(root, ent.name);
    const st = await fs.stat(full).catch(() => null);
    if (!st) continue;
    const meta = classify(ent.name);
    const manifest = await readManifest(full);
    const createdAt = Date.parse(manifest.createdAt || '') || st.mtimeMs || Date.now();
    const sizeBytes = await dirSize(full);
    let sessionCount = 0;
    let kbCount = 0;
    if (meta.kind === 'session-cleanup' || meta.kind === 'session-delete') {
      sessionCount = Array.isArray(manifest.ids) ? manifest.ids.length : 0;
      kbCount = Array.isArray(manifest.kbFiles) ? manifest.kbFiles.length : 0;
    } else if (meta.kind === 'conv-export') {
      const files = await fs.readdir(full).catch(() => []);
      kbCount = files.filter((f) => f.endsWith('.md')).length;
    } else if (String(meta.kind || '').startsWith('shelf-')) {
      kbCount = Array.isArray(manifest.items) ? manifest.items.length : 0;
    }
    items.push({
      name: ent.name,
      kind: meta.kind,
      label: meta.label,
      restorable: meta.restorable,
      createdAt,
      expiresAt: days > 0 ? createdAt + days * DAY_MS : 0,
      sizeBytes,
      sessionCount,
      kbFileCount: kbCount,
      fileCount: kbCount,
    });
  }
  items.sort((a, b) => b.createdAt - a.createdAt || a.name.localeCompare(b.name));
  return { days, items };
}

export async function purgeExpired({ now = Date.now() } = {}) {
  const days = retentionDays();
  if (days <= 0) return { ok: true, removed: [] };
  const root = backupsRoot();
  const dirs = await fs.readdir(root, { withFileTypes: true }).catch(() => []);
  const cutoff = now - days * DAY_MS;
  const removed = [];
  for (const ent of dirs) {
    if (!ent.isDirectory() || SCHEDULED_BACKUP_RE.test(ent.name)) continue;
    const full = path.join(root, ent.name);
    const st = await fs.stat(full).catch(() => null);
    if (!st) continue;
    const manifest = await readManifest(full);
    const createdAt = Date.parse(manifest.createdAt || '') || st.mtimeMs || 0;
    if (!createdAt || createdAt > cutoff) continue;
    try {
      await fs.rm(full, { recursive: true, force: true });
      removed.push(ent.name);
    } catch (e) {
      log.warn(`自动清除过期备份失败 ${ent.name}: ${e.message}`);
    }
  }
  if (removed.length) log.info(`回收站自动清除 ${removed.length} 份过期备份：${removed.join('、')}`);
  return { ok: true, removed };
}

export async function listRecycleBin() {
  await purgeExpired().catch(() => {});
  const { days, items } = await scanItems();
  return {
    ok: true,
    retentionDays: days,
    items,
    totalBytes: items.reduce((n, it) => n + (it.sizeBytes || 0), 0),
  };
}

export async function setRecycleSettings({ retentionDays: raw } = {}) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 3650) {
    return { ok: false, error: '保留天数需为 0–3650 的整数（0 表示不自动清除）' };
  }
  const days = Math.floor(n);
  await updateConfig({ recycleBin: { retentionDays: days } });
  const purged = await purgeExpired();
  return { ok: true, retentionDays: days, removed: purged.removed };
}

export async function purgeBackup(rawName) {
  const name = safeName(rawName);
  if (!name || SCHEDULED_BACKUP_RE.test(name)) return { ok: false, error: '无效的备份名称' };
  const root = path.resolve(backupsRoot());
  const target = path.resolve(root, name);
  if (!target.startsWith(root + path.sep)) return { ok: false, error: '路径越界' };
  const st = await fs.stat(target).catch(() => null);
  if (!st || !st.isDirectory()) return { ok: false, error: '备份不存在' };
  await fs.rm(target, { recursive: true, force: true });
  log.info(`永久删除回收站备份：${name}`);
  return { ok: true, name };
}

function hasTable(handle, name) {
  try {
    return Boolean(handle.prepare("SELECT 1 AS hit FROM sqlite_master WHERE type='table' AND name = ?").get(name));
  } catch {
    return false;
  }
}

async function restoreSqliteRows(backupDir, ids) {
  const warnings = [];
  const counts = { events: 0, nodes: 0, archives: 0 };
  const backupFile = path.join(backupDir, 'consciousness.sqlite');
  if (!ids.length || !db.isReady() || !fsSync.existsSync(backupFile)) return { counts, warnings };
  let bak;
  try {
    bak = new DatabaseSync(backupFile);
  } catch (e) {
    warnings.push(`打开备份状态库失败：${e.message}`);
    return { counts, warnings };
  }
  const h = db.getDb();
  const ph = ids.map(() => '?').join(',');
  try {
    db.transaction(() => {
      if (hasTable(bak, 'transcript_events')) {
        const rows = bak
          .prepare(`SELECT session_id, seq, event_json, created_at FROM transcript_events WHERE session_id IN (${ph})`)
          .all(...ids);
        const ins = h.prepare(
          'INSERT OR REPLACE INTO transcript_events (session_id, seq, event_json, created_at) VALUES (?,?,?,?)',
        );
        for (const r of rows) {
          ins.run(r.session_id, r.seq, r.event_json, r.created_at);
          counts.events += 1;
        }
      }
      if (hasTable(bak, 'session_nodes')) {
        const rows = bak
          .prepare(
            'SELECT session_key, current_session_id, archived_at, pinned_at, last_activity_at, end_id, kind FROM session_nodes',
          )
          .all();
        const idSet = new Set(ids.map(String));
        const ins = h.prepare(
          `INSERT OR REPLACE INTO session_nodes
           (session_key, current_session_id, archived_at, pinned_at, last_activity_at, end_id, kind)
           VALUES (?,?,?,?,?,?,?)`,
        );
        for (const r of rows) {
          const sid = String(r.current_session_id || '');
          const keySid = String(r.session_key || '').replace(/^session:/, '');
          if (!idSet.has(sid) && !idSet.has(keySid)) continue;
          ins.run(
            r.session_key,
            r.current_session_id,
            r.archived_at,
            r.pinned_at,
            r.last_activity_at,
            r.end_id,
            r.kind,
          );
          counts.nodes += 1;
        }
      }
      if (hasTable(bak, 'session_transcript_archives')) {
        const rows = bak
          .prepare(
            `SELECT session_id, session_key, reason, encoding, archive_blob, archived_at, source_bytes, event_count, sha256
             FROM session_transcript_archives WHERE session_id IN (${ph})`,
          )
          .all(...ids);
        const ins = h.prepare(
          `INSERT OR REPLACE INTO session_transcript_archives
           (session_id, session_key, reason, encoding, archive_blob, archived_at, source_bytes, event_count, sha256)
           VALUES (?,?,?,?,?,?,?,?,?)`,
        );
        for (const r of rows) {
          ins.run(
            r.session_id,
            r.session_key,
            r.reason,
            r.encoding,
            r.archive_blob,
            r.archived_at,
            r.source_bytes,
            r.event_count,
            r.sha256,
          );
          counts.archives += 1;
        }
      }
      if (hasTable(bak, 'session_transcript_cold_archives')) {
        const rows = bak
          .prepare(
            `SELECT session_id, generation, archive_name, archive_sha256, event_count, raw_bytes, archive_bytes,
                    last_seq, archived_at, storage, archive_blob
             FROM session_transcript_cold_archives WHERE session_id IN (${ph})`,
          )
          .all(...ids);
        const ins = h.prepare(
          `INSERT OR REPLACE INTO session_transcript_cold_archives
           (session_id, generation, archive_name, archive_sha256, event_count, raw_bytes, archive_bytes,
            last_seq, archived_at, storage, archive_blob)
           VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
        );
        for (const r of rows) {
          ins.run(
            r.session_id,
            r.generation,
            r.archive_name,
            r.archive_sha256,
            r.event_count,
            r.raw_bytes,
            r.archive_bytes,
            r.last_seq,
            r.archived_at,
            r.storage,
            r.archive_blob,
          );
          counts.archives += 1;
        }
      }
    });
  } catch (e) {
    warnings.push(`恢复状态库数据失败：${e.message}`);
  } finally {
    try {
      bak.close();
    } catch {
      // ignore
    }
  }
  return { counts, warnings };
}

async function copyMissingFiles(srcDir, dstDir, { filter = () => true } = {}) {
  let copied = 0;
  let skipped = 0;
  const entries = await fs.readdir(srcDir).catch(() => []);
  if (entries.length) await fs.mkdir(dstDir, { recursive: true });
  for (const name of entries) {
    if (!filter(name)) continue;
    const src = path.join(srcDir, name);
    const dst = path.join(dstDir, name);
    const st = await fs.stat(src).catch(() => null);
    if (!st || !st.isFile()) continue;
    if (fsSync.existsSync(dst)) {
      skipped += 1;
      continue;
    }
    await fs.copyFile(src, dst);
    copied += 1;
  }
  return { copied, skipped };
}

export async function restoreBackup(rawName) {
  const name = safeName(rawName);
  if (!name || SCHEDULED_BACKUP_RE.test(name)) return { ok: false, error: '无效的备份名称' };
  const root = path.resolve(backupsRoot());
  const dir = path.resolve(root, name);
  if (!dir.startsWith(root + path.sep)) return { ok: false, error: '路径越界' };
  const st = await fs.stat(dir).catch(() => null);
  if (!st || !st.isDirectory()) return { ok: false, error: '备份不存在' };
  const meta = classify(name);
  if (!meta.restorable) return { ok: false, error: `「${meta.label}」备份不支持从回收站一键还原` };

  const warnings = [];
  if (String(meta.kind || '').startsWith('shelf-')) {
    const manifest = await readManifest(dir);
    const out = await shelfTrash.restoreShelfBackup(dir, manifest);
    if (!out || out.ok === false) return { ok: false, error: out?.error || '还原书架备份失败' };
    log.info(`回收站还原书架 ${name}：文件 ${out.files || 0}（跳过已有 ${out.filesSkipped || 0}）`);
    return {
      ok: true,
      name,
      restored: { files: out.files || 0, filesSkipped: out.filesSkipped || 0, filesOverwritten: out.filesOverwritten || 0 },
      warnings,
    };
  }
  if (meta.kind === 'session-cleanup' || meta.kind === 'session-delete') {
    const manifest = await readManifest(dir);
    const sessionFilesSrc = path.join(dir, 'sessions');
    const sessionEntries = await fs.readdir(sessionFilesSrc).catch(() => []);
    const ids = (
      Array.isArray(manifest.ids) && manifest.ids.length
        ? manifest.ids
        : sessionEntries.filter((f) => f.endsWith('.json')).map((f) => f.replace(/\.json$/, ''))
    ).map(String);

    const sessionFiles = await copyMissingFiles(sessionFilesSrc, sessionStore.SESSIONS_DIR, {
      filter: (n) => n.endsWith('.json'),
    });
    const kbFiles = await copyMissingFiles(
      path.join(dir, '20-对话'),
      path.join(vaultRoot(), '20-对话'),
      { filter: (n) => n.endsWith('.md') },
    );
    const sqlite = await restoreSqliteRows(dir, ids);
    warnings.push(...sqlite.warnings);
    try {
      await registry.reconcileFromFiles({ write: true });
    } catch (e) {
      warnings.push(`注册表同步失败：${e.message}`);
    }
    void indexRebuild.rebuildIndex({ reason: 'recycle-restore' }).catch((e) => log.warn('回收站还原后索引重建失败:', e.message));
    log.info(
      `回收站还原 ${name}：会话 JSON ${sessionFiles.copied}（跳过已有 ${sessionFiles.skipped}）、20-对话 ${kbFiles.copied}（跳过已有 ${kbFiles.skipped}）、事件 ${sqlite.counts.events}`,
    );
    return {
      ok: true,
      name,
      restored: {
        sessions: sessionFiles.copied,
        sessionsSkipped: sessionFiles.skipped,
        kbFiles: kbFiles.copied,
        kbFilesSkipped: kbFiles.skipped,
        events: sqlite.counts.events,
        nodes: sqlite.counts.nodes,
        archives: sqlite.counts.archives,
      },
      warnings,
    };
  }

  if (meta.kind === 'conv-export') {
    const kbFiles = await copyMissingFiles(dir, path.join(vaultRoot(), '20-对话'), { filter: (n) => n.endsWith('.md') });
    try {
      await registry.reconcileFromFiles({ write: true });
    } catch (e) {
      warnings.push(`注册表同步失败：${e.message}`);
    }
    return { ok: true, name, restored: { kbFiles: kbFiles.copied, kbFilesSkipped: kbFiles.skipped }, warnings };
  }

  return { ok: false, error: '暂不支持还原这个备份' };
}

export function startRecycleAutoPurge() {
  const tick = () => {
    purgeExpired().catch((e) => log.warn('回收站定时清理失败:', e.message));
  };
  tick();
  const timer = setInterval(tick, 6 * 60 * 60 * 1000);
  timer.unref?.();
  return timer;
}
