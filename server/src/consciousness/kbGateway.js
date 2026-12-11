import path from 'node:path';
import { atomicWrite, createLogger, ensureDir, readFileIfExists, sha256 } from '../util.js';
import * as events from './events.js';
import * as registry from './registry.js';
import * as store from './store.js';

const log = createLogger('consciousness:kb');

const RESERVED_LAYERS = new Set(store.KB_LAYERS);

function stripFrontmatter(text) {
  const src = String(text || '');
  if (!src.startsWith('---')) return src;
  const end = src.indexOf('\n---', 3);
  if (end < 0) return src;
  return src.slice(end + 4).replace(/^\r?\n/, '');
}

function frontmatterBlock(fields) {
  const lines = Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== null && String(v) !== '')
    .map(([k, v]) => `${k}: ${String(v).replace(/\r?\n/g, ' ')}`);
  return `---\n${lines.join('\n')}\n---\n`;
}

/**
 * 清单 5.2：唯一写入通道——分配 uid → 校验 → 落盘 → 注册表 → 事件。
 */
export async function writeObject({ layer, name, relPath, content, type = 'note', source = 'manual', extra = {} }) {
  const root = store.vaultRoot();
  let rel = relPath;
  if (!rel) {
    if (!RESERVED_LAYERS.has(layer)) throw new Error(`非法知识库层: ${layer}`);
    const safeName = String(name || '').replace(/[\\/:*?"<>|]/g, '-').trim() || `note-${Date.now()}`;
    rel = `${layer}/${safeName.endsWith('.md') ? safeName : `${safeName}.md`}`;
  }
  const full = path.resolve(root, rel);
  if (!(full === path.resolve(root) || full.startsWith(`${path.resolve(root)}${path.sep}`))) {
    throw new Error('路径越界');
  }
  const prevText = await readFileIfExists(full);
  const prevFm = prevText ? registry.parseFrontmatter(prevText) : {};
  const uid = prevFm.uid || registry.newUid();
  const body = stripFrontmatter(String(content ?? ''));
  const fields = { uid, type, source, ...extra, updated: new Date().toISOString() };
  const text = `${frontmatterBlock(fields)}\n${body}`;
  await ensureDir(path.dirname(full));
  await atomicWrite(full, text);
  const hash = sha256(text).slice(0, 16);
  await registry.appendObject({
    uid,
    type,
    path: rel,
    source,
    hash,
    state: 'active',
    updatedAt: Date.now(),
    ...(extra.session_id ? { session_id: String(extra.session_id) } : {}),
  });
  await events.appendEvent({
    uid,
    action: 'write',
    path: rel,
    source,
    type,
    hash,
    ...(extra.session_id ? { session_id: String(extra.session_id) } : {}),
  });
  log.info(`写入 ${rel} uid=${uid}`);
  return { uid, path: rel.replace(/\\/g, '/'), hash, created: !prevText };
}

export async function deleteObject(rel, { reason = 'deleted' } = {}) {
  const root = store.vaultRoot();
  const full = path.resolve(root, rel);
  if (!full.startsWith(`${path.resolve(root)}${path.sep}`)) return { ok: false, error: '路径越界' };
  const text = await readFileIfExists(full);
  const fm = text ? registry.parseFrontmatter(text) : {};
  const fs = await import('node:fs');
  await fs.promises.rm(full, { force: true });
  if (fm.uid) await events.appendEvent({ uid: fm.uid, action: 'delete', path: rel, source: fm.source || 'vault', reason });
  log.info(`删除 ${rel}${fm.uid ? ` uid=${fm.uid}` : ''}（${reason}）`);
  return { ok: true, uid: fm.uid || null };
}

/** 会话导出（20-对话）走网关：命名按导出日，frontmatter/正文按规则层格式。 */
export async function exportSessionMarkdown({ sessionId, endId, events: rows, createdAt, rel }) {
  const iso = (t) => (t ? new Date(t).toISOString() : '');
  const blocks = rows
    .map((evt) => {
      const type = evt.type || evt.role || 'user';
      const text = String(evt.content ?? evt.text ?? '').trim();
      if (!text) return '';
      const who = type === 'user' ? '🧑 用户' : '🌙 智能体';
      return `## ${who} *(${iso(evt.createdAt)})*\n\n${text}\n`;
    })
    .filter(Boolean);
  const body = ['> 原始存档：代理会话 SQLite（完整原文，未加工）', '', blocks.join('\n---\n\n')].join('\n');
  const title = `会话 ${new Date(createdAt || Date.now()).toISOString().slice(0, 10)} ${String(sessionId).slice(0, 8)}`;
  return writeObject({
    relPath: rel,
    content: body,
    type: 'conversation',
    source: 'session',
    extra: {
      title,
      created: createdAt ? new Date(createdAt).toISOString() : '',
      archived: true,
      session_id: sessionId,
      end_id: endId || '',
      exported_at: new Date().toISOString(),
      messages: rows.length,
    },
  });
}
