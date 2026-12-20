// 单发附件（HTML / Word 文档）共用的占位描述解析与字节校验：不绑定任何具体客户端格式。
import { promises as fs } from 'node:fs';
import { sha256 } from '../util.js';

export const FILE_PART_TYPES = new Set(['file', 'input_file', 'document', 'attachment']);

export function firstString(...vals) {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

export function safeBaseName(raw, reservedSuffix = '-file') {
  let s = String(raw || '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .trim();
  if (s.length > 80) s = s.slice(0, 80).trim();
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)) s = `${s}${reservedSuffix}`;
  return s;
}

export function parseKeyValueAttrs(attrText) {
  const attrs = {};
  const re = /([A-Za-z_][\w:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const m of String(attrText || '').matchAll(re)) attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? '';
  return attrs;
}

/**
 * 从一条「附件描述」的属性或括号内文本里提取 filename/path/size/sha256（不依赖某个客户端的固定格式）。
 * matchName(name) 决定认哪种扩展名。返回 { filename, remotePath, size, sha256Prefix } 或 null。
 */
export function descriptorFrom({ attrs = {}, inner = '' } = {}, { matchName } = {}) {
  const accepts = typeof matchName === 'function' ? matchName : () => true;
  const quoted = [...String(inner || '').matchAll(/["'`]([^"'`]+)["'`]/g)].map((m) => m[1].trim()).filter(Boolean);
  let filename = '';
  let remotePath = '';
  for (const key of ['filename', 'name', 'file', 'title']) {
    const v = String(attrs[key] || '').trim();
    if (accepts(v)) {
      filename = v;
      break;
    }
  }
  for (const key of ['path', 'fullpath', 'file', 'src', 'url', 'id']) {
    const v = String(attrs[key] || '').trim();
    if (accepts(v) && /[\\/]/.test(v)) {
      remotePath = v;
      break;
    }
  }
  if (!filename || !remotePath) {
    for (const q of quoted) {
      if (!accepts(q)) continue;
      if (/[\\/]/.test(q)) {
        if (!remotePath) remotePath = q;
      } else if (!filename) {
        filename = q;
      }
    }
  }
  if (!remotePath) {
    for (const key of ['path', 'fullpath', 'src', 'url', 'id']) {
      const v = String(attrs[key] || '').trim();
      if (v) {
        remotePath = v;
        break;
      }
    }
  }
  if (!filename && remotePath) filename = remotePath.replace(/\\/g, '/').split('/').pop() || '';
  let size = 0;
  for (const key of ['size', 'bytes', 'length']) {
    const n = Number(attrs[key]);
    if (Number.isFinite(n) && n > 0) {
      size = n;
      break;
    }
  }
  if (!size) {
    const m = /(\d+)\s*(?:bytes?\b|字节)/i.exec(String(inner || ''));
    if (m) size = Number(m[1]);
  }
  let sha256Prefix = String(attrs.sha256 || attrs.hash || attrs.checksum || '').trim().toLowerCase();
  if (!sha256Prefix) {
    const m = /(?:sha-?256|hash)\s*[:=]\s*([0-9a-f]{8,64})/i.exec(String(inner || ''));
    if (m) sha256Prefix = m[1].toLowerCase();
  }
  if (!accepts(filename)) return null;
  if (!remotePath || !Number.isInteger(size) || size <= 0) return null;
  if (sha256Prefix && !/^[0-9a-f]{8,64}$/.test(sha256Prefix)) return null;
  return { filename, remotePath, size, sha256Prefix };
}

/** 解析整条消息是否只是附件占位描述（XML 元素或方括号描述块），descFrom 由各附件类型提供。 */
export function parseAttachmentDescriptorText(text, descFrom) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const out = [];
  const elRe = /<([A-Za-z][\w:.-]*)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/g;
  const els = [...raw.matchAll(elRe)];
  if (els.length) {
    if (raw.replace(elRe, '').trim()) return null;
    for (const m of els) {
      const att = descFrom({ attrs: parseKeyValueAttrs(m[2]), inner: m[3] || '' });
      if (!att) return null;
      out.push(att);
    }
    return out;
  }
  const brRe = /\[[^\[\]]*\]/g;
  const brs = [...raw.matchAll(brRe)];
  if (brs.length) {
    if (raw.replace(brRe, '').trim()) return null;
    for (const m of brs) {
      const att = descFrom({ inner: m[0].slice(1, -1) });
      if (!att) return null;
      out.push(att);
    }
    return out;
  }
  return null;
}

export function extractAttachmentsFromParts(parts, { parseAttachmentPart, parseDescriptorText }) {
  if (!Array.isArray(parts) || !parts.length) return null;
  const texts = [];
  const out = [];
  for (const p of parts) {
    if (!p || typeof p !== 'object') return null;
    if (p.type === 'text') {
      if (typeof p.text === 'string' && p.text.trim()) texts.push(p.text.trim());
      continue;
    }
    if (!FILE_PART_TYPES.has(p.type)) return null;
    const att = parseAttachmentPart(p);
    if (!att) return null;
    out.push(att);
  }
  if (out.length) {
    if (texts.length) return null;
    return out;
  }
  if (texts.length === 1) return parseDescriptorText(texts[0]);
  if (texts.length > 1) return parseDescriptorText(texts.join('\n'));
  return null;
}

export function verifyAttachmentBytes(buf, size, shaPrefix) {
  if (!buf || !buf.length) return false;
  if (Number.isFinite(size) && size > 0 && buf.length !== size) return false;
  const hash = sha256(buf).toLowerCase();
  return hash.startsWith(String(shaPrefix || '').toLowerCase());
}

export function cleanupTempFiles(list) {
  for (const att of list || []) {
    if (att?.tempPath) void fs.rm(att.tempPath, { force: true }).catch(() => {});
  }
}
