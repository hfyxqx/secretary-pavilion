import path from 'node:path';
import { promises as fs } from 'node:fs';
import { atomicWrite, createLogger, ensureDir, readFileIfExists, sha256 } from '../util.js';
import * as events from './events.js';
import * as registry from './registry.js';
import * as store from './store.js';
import * as transcript from './transcript.js';

const log = createLogger('consciousness:kb');

const RESERVED_LAYERS = new Set(store.KB_LAYERS);

function stripFrontmatter(text) {
  const src = String(text || '');
  if (!src.startsWith('---')) return src;
  const end = src.indexOf('\n---', 3);
  if (end < 0) return src;
  return src.slice(end + 4).replace(/^\r?\n/, '');
}

const YAML_RESERVED = /^(?:true|false|null|~|yes|no|on|off)$/i;
const YAML_ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const YAML_NUMBER = /^[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?$/i;
const YAML_PLAIN = /^[A-Za-z0-9\u4e00-\u9fff_][A-Za-z0-9\u4e00-\u9fff_.,\-/ ]*$/;

/** 按 Obsidian Properties（YAML）规则输出标量：普通值原样，含特殊字符的值加双引号转义。 */
function yamlScalar(v) {
  if (typeof v === 'boolean' || typeof v === 'number') return String(v);
  const s = String(v).replace(/\r?\n/g, ' ').trim();
  if (!s) return '""';
  if (YAML_ISO_DATE.test(s) || (YAML_PLAIN.test(s) && !YAML_RESERVED.test(s) && !YAML_NUMBER.test(s))) return s;
  return `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function frontmatterBlock(fields) {
  const lines = Object.entries(fields)
    .filter(([, v]) => v !== undefined && v !== null && String(v) !== '')
    .map(([k, v]) => `${k}: ${yamlScalar(v)}`);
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
  await fs.rm(full, { force: true });
  if (fm.uid) await events.appendEvent({ uid: fm.uid, action: 'delete', path: rel, source: fm.source || 'vault', reason });
  log.info(`删除 ${rel}${fm.uid ? ` uid=${fm.uid}` : ''}（${reason}）`);
  return { ok: true, uid: fm.uid || null };
}

const REMINDER_RE = /<system-reminder>[\s\S]*?<\/system-reminder>/gi;
const TOOL_BLOCK_RE = /<tool_result\b[^>]*>[\s\S]*?<\/tool_result>|<tool\b[^>]*>[\s\S]*?<\/tool>/gi;
const ATTACHMENT_BLOCK_RE = /<attachment\b([^>]*)>[\s\S]*?<\/attachment>/gi;
const RUNTIME_NOTE_RE = /^\s*\[(?:已达到工具循环上限|工具连续未取得新进展)[^\]]*\]\s*$/gm;

function parseContentArray(raw) {
  const trimmed = String(raw || '').trim();
  if (!/^\[\s*[{[]/.test(trimmed)) return null;
  try {
    const arr = JSON.parse(trimmed);
    return Array.isArray(arr) ? arr : null;
  } catch {
    return null;
  }
}

function extractUserText(content) {
  let raw = String(content ?? '');
  const arr = parseContentArray(raw);
  if (arr) {
    const parts = [];
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      if (item.kind !== undefined) {
        if (String(item.kind).toLowerCase() === 'user' && typeof item.content === 'string' && item.content.trim()) {
          parts.push(item.content.trim());
        }
        continue;
      }
      const type = String(item.type || '');
      if (type === 'text' && typeof item.text === 'string' && item.text.trim()) parts.push(item.text.trim());
      else if (type === 'image_url' || type === 'image' || type === 'input_image') parts.push('[图片]');
      else if (type === 'file' || type === 'input_file' || type === 'document') parts.push('[附件]');
    }
    raw = parts.join('\n');
  }
  raw = raw.replace(REMINDER_RE, '');
  raw = raw.replace(TOOL_BLOCK_RE, '');
  raw = raw.replace(ATTACHMENT_BLOCK_RE, (_m, attrs) => {
    const file = /filename\s*=\s*"([^"]*)"/i.exec(String(attrs || ''))?.[1] || '附件';
    return `[附件：${file}]`;
  });
  return raw.trim();
}

function extractAssistantText(content) {
  let raw = String(content ?? '');
  const arr = parseContentArray(raw);
  if (arr) {
    const parts = [];
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      if (item.kind !== undefined) {
        if (String(item.kind).toLowerCase() === 'ai' && typeof item.content === 'string' && item.content.trim()) {
          parts.push(item.content.trim());
        }
        continue;
      }
      if (String(item.type || '') === 'text' && typeof item.text === 'string' && item.text.trim()) parts.push(item.text.trim());
    }
    raw = parts.join('\n');
  }
  // 带工具调用 / 工具结果的轮次是中间过程，不算智能体正式回复
  if (/<tool_result\b|<tool\b/i.test(raw)) return '';
  return raw.replace(REMINDER_RE, '').replace(RUNTIME_NOTE_RE, '').trim();
}

/** 从会话事件中只保留用户消息与智能体正式回复（解包历史 JSON 包裹、剔除工具调用/工具结果/系统提醒）。 */
export function sanitizeConversationEvents(rows) {
  const out = [];
  for (const evt of rows || []) {
    const type = String(evt.type || evt.role || 'user').toLowerCase();
    if (type !== 'user' && type !== 'assistant') continue;
    const text =
      type === 'user'
        ? extractUserText(evt.content ?? evt.text ?? '')
        : extractAssistantText(evt.content ?? evt.text ?? '');
    if (!text) continue;
    out.push({ role: type, text, createdAt: evt.createdAt || 0 });
  }
  return out;
}

export function renderConversationBody(blocks) {
  const iso = (t) => (t ? new Date(t).toISOString() : '');
  const parts = (blocks || []).map((b) => {
    const who = b.role === 'user' ? '🧑 用户' : '🌙 智能体';
    return `## ${who} *(${iso(b.createdAt)})*\n\n${b.text}\n`;
  });
  return ['> 已整理：只保留用户消息与智能体正式回复（不含工具调用与原始数据）', '', parts.join('\n---\n\n')].join('\n');
}

/** 会话导出（20-对话）走网关：命名按导出日，frontmatter/正文按规则层格式。 */
export async function exportSessionMarkdown({ sessionId, endId, events: rows, createdAt, rel, exportedAt, title: titleOverride }) {
  const blocks = sanitizeConversationEvents(rows);
  const body = renderConversationBody(blocks);
  const title =
    String(titleOverride || '').trim() ||
    `会话 ${new Date(createdAt || Date.now()).toISOString().slice(0, 10)} ${String(sessionId).slice(0, 8)}`;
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
      exported_at: exportedAt || new Date().toISOString(),
      messages: blocks.length,
    },
  });
}

/** 一次性整理旧导出：把 20-对话 里按 SQLite 原文照抄的 md 改写成只含用户消息与正式回复（保留原 uid/路径/导出时间）。 */
export async function rebuildConversationExports({ dryRun = false } = {}) {
  const { DATA_DIR } = await import('../config.js');
  const dir = path.join(store.vaultRoot(), '20-对话');
  const names = (await fs.readdir(dir).catch(() => []))
    .filter((n) => n.endsWith('.md') && n.toLowerCase() !== 'readme.md');
  const result = { total: names.length, updated: 0, skipped: 0, failed: [], backupDir: '' };
  // 先整目录备份到 <数据目录>/backups/conv-export-<时间戳>/，再改写；无改动时不动备份
  let backupDir = '';
  const ensureBackup = async () => {
    if (backupDir) return;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    backupDir = path.join(DATA_DIR, 'backups', `conv-export-${stamp}`);
    await fs.mkdir(backupDir, { recursive: true });
    for (const n of names) {
      const src = path.join(dir, n);
      const dst = path.join(backupDir, n);
      await fs.copyFile(src, dst).catch(() => {});
    }
    result.backupDir = backupDir;
  };
  for (const name of names) {
    const rel = `20-对话/${name}`;
    const text = await readFileIfExists(path.join(dir, name));
    if (!text) continue;
    const fm = registry.parseFrontmatter(text);
    const sid = String(fm.session_id || '').trim();
    if (!sid) {
      result.skipped += 1;
      continue;
    }
    const rows = transcript.eventsFor(sid);
    if (!rows.length) {
      result.skipped += 1;
      continue;
    }
    const body = renderConversationBody(sanitizeConversationEvents(rows));
    if (stripFrontmatter(text).trim() === body.trim()) {
      result.skipped += 1;
      continue;
    }
    if (dryRun) {
      result.updated += 1;
      continue;
    }
    try {
      await ensureBackup();
      await exportSessionMarkdown({
        sessionId: sid,
        endId: String(fm.end_id || ''),
        events: rows,
        createdAt: fm.created || rows[0]?.createdAt || Date.now(),
        rel,
        exportedAt: fm.exported_at || new Date().toISOString(),
        title: fm.title || '',
      });
      result.updated += 1;
    } catch (e) {
      result.failed.push({ rel, error: e?.message || String(e) });
    }
  }
  if (result.updated) log.info(`会话导出整理：更新 ${result.updated} 篇（只保留用户消息与智能体正式回复）`);
  return result;
}
