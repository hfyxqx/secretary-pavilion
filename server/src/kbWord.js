// 会话里单发 Word/文档附件（不附文字）：不请求模型，直接存入知识库根目录 文本/。
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { vaultRoot } from './consciousness/store.js';
import { atomicWrite, ensureDir, sha256 } from './util.js';
import { streamHandAttachmentToTemp } from './kbAttachStream.js';

export const WORD_SHELF_SUBDIR = '文本';
const WORD_EXT_RE = /\.(docx?|rtf|wps|pdf|txt)$/i;
const BINARY_EXTS = new Set(['doc', 'docx', 'wps', 'pdf']);
const FILE_PART_TYPES = new Set(['file', 'input_file', 'document', 'attachment']);
const MIME_EXT = {
  'application/pdf': 'pdf',
  'application/msword': 'doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': 'docx',
  'application/rtf': 'rtf',
  'text/rtf': 'rtf',
  'text/plain': 'txt',
  'application/kswps': 'wps',
  'application/wps': 'wps',
};

export function wordShelfDir() {
  return path.join(vaultRoot(), WORD_SHELF_SUBDIR);
}

function isWordName(name) {
  return WORD_EXT_RE.test(String(name || '').trim());
}

function firstString(...vals) {
  for (const v of vals) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function safeBaseName(raw) {
  let s = String(raw || '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+|\.+$/g, '')
    .trim();
  if (s.length > 80) s = s.slice(0, 80).trim();
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)) s = `${s}-doc`;
  return s;
}

function timestampSlug(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function extFromName(name) {
  const m = WORD_EXT_RE.exec(String(name || ''));
  return m ? m[1].toLowerCase() : '';
}

function parseAttachmentPart(part) {
  const f = part.file && typeof part.file === 'object' ? part.file : {};
  const src = part.source && typeof part.source === 'object' ? part.source : {};
  const doc = part.document && typeof part.document === 'object' ? part.document : {};
  let filename = firstString(part.filename, part.name, part.title, f.filename, f.name, doc.filename);
  let mime = firstString(
    part.mime_type,
    part.mimeType,
    part.content_type,
    f.mime_type,
    f.mimeType,
    src.media_type,
    src.mime_type,
    doc.mime_type,
  ).toLowerCase();
  let data =
    part.file_data ??
    f.file_data ??
    part.data ??
    f.data ??
    part.content ??
    f.content ??
    src.data ??
    doc.data ??
    (BINARY_EXTS.has(extFromName(filename)) ? undefined : part.text ?? f.text);
  if (typeof data !== 'string' || !data.trim()) return null;
  const encHint = firstString(part.encoding, f.encoding, src.type, doc.type, part.encoding_format).toLowerCase();

  let wasDataUrl = false;
  let dataUrlBase64 = false;
  if (/^data:/i.test(data)) {
    const comma = data.indexOf(',');
    if (comma < 0) return null;
    const meta = data.slice(5, comma);
    if (!mime) mime = String(meta.split(';')[0] || '').toLowerCase();
    dataUrlBase64 = /;base64/i.test(meta);
    wasDataUrl = true;
    data = data.slice(comma + 1);
  }
  const ext = extFromName(filename) || MIME_EXT[mime] || '';
  if (!ext) return null;
  if (!extFromName(filename)) filename = `${filename || 'word'}.${ext}`;

  let buf;
  if (wasDataUrl) {
    if (dataUrlBase64) {
      buf = Buffer.from(data.replace(/\s+/g, ''), 'base64');
    } else {
      let decoded = data;
      try {
        decoded = decodeURIComponent(data);
      } catch {
        // keep raw
      }
      buf = Buffer.from(decoded, 'utf8');
    }
  } else if (encHint === 'base64' || BINARY_EXTS.has(ext)) {
    buf = Buffer.from(data.replace(/\s+/g, ''), 'base64');
  } else {
    const clean = data.replace(/\s+/g, '');
    const looksB64 =
      !/[\r\n]/.test(data) && clean.length >= 16 && clean.length % 4 === 0 && /^[A-Za-z0-9+/]+={0,2}$/.test(clean);
    buf = looksB64 ? Buffer.from(clean, 'base64') : Buffer.from(data, 'utf8');
  }
  if (!buf.length) return null;
  return { filename, buffer: buf };
}

function parseKeyValueAttrs(attrText) {
  const attrs = {};
  const re = /([A-Za-z_][\w:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const m of String(attrText || '').matchAll(re)) attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? '';
  return attrs;
}

function descriptorFrom({ attrs = {}, inner = '' } = {}) {
  const quoted = [...String(inner || '').matchAll(/["'`]([^"'`]+)["'`]/g)].map((m) => m[1].trim()).filter(Boolean);
  let filename = '';
  let remotePath = '';
  for (const key of ['filename', 'name', 'file', 'title']) {
    const v = String(attrs[key] || '').trim();
    if (isWordName(v)) {
      filename = v;
      break;
    }
  }
  for (const key of ['path', 'fullpath', 'file', 'src', 'url', 'id']) {
    const v = String(attrs[key] || '').trim();
    if (isWordName(v) && /[\\/]/.test(v)) {
      remotePath = v;
      break;
    }
  }
  if (!filename || !remotePath) {
    for (const q of quoted) {
      if (!isWordName(q)) continue;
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
  if (!isWordName(filename)) return null;
  if (!remotePath || !Number.isInteger(size) || size <= 0) return null;
  if (sha256Prefix && !/^[0-9a-f]{8,64}$/.test(sha256Prefix)) return null;
  return { filename, buffer: null, remotePath, size, sha256Prefix };
}

export function parseAttachmentDescriptorText(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const out = [];
  const elRe = /<([A-Za-z][\w:.-]*)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/g;
  const els = [...raw.matchAll(elRe)];
  if (els.length) {
    if (raw.replace(elRe, '').trim()) return null;
    for (const m of els) {
      const att = descriptorFrom({ attrs: parseKeyValueAttrs(m[2]), inner: m[3] || '' });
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
      const att = descriptorFrom({ inner: m[0].slice(1, -1) });
      if (!att) return null;
      out.push(att);
    }
    return out;
  }
  return null;
}

export function extractWordAttachments(parts) {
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
  if (texts.length === 1) return parseAttachmentDescriptorText(texts[0]);
  if (texts.length > 1) return parseAttachmentDescriptorText(texts.join('\n'));
  return null;
}

function shellQuote(s) {
  return `'${String(s).replace(/'/g, "'\\''")}'`;
}

function verifyAttachmentBytes(buf, size, shaPrefix) {
  if (!buf || !buf.length) return false;
  if (Number.isFinite(size) && size > 0 && buf.length !== size) return false;
  const hash = sha256(buf).toLowerCase();
  return hash.startsWith(String(shaPrefix || '').toLowerCase());
}

/** 通过当前手的 MCP 桥接读取本机文档附件内容（二进制按字节返回）。 */
async function readRemoteAttachment(att, endId) {
  const id = String(endId || '').toLowerCase();
  if (!id || !att?.remotePath) return null;
  const mcp = await import('./mcpHands.js').catch(() => null);
  if (!mcp?.callMcpTool) return null;
  const size = Number(att.size);
  if (!Number.isInteger(size) || size <= 0) return null;
  if (size <= 8 * 1024 * 1024) {
    const attArgs = { path: att.remotePath, size };
    if (att.sha256Prefix) attArgs.sha256 = att.sha256Prefix;
    const attRead = await mcp.callMcpTool(id, 'fs_read_attachment', attArgs).catch(() => null);
    if (attRead?.ok && attRead.result) {
      const r = attRead.result;
      let buf = null;
      if (typeof r.contentBase64 === 'string' && r.contentBase64) {
        buf = Buffer.from(r.contentBase64, 'base64');
      } else if (typeof r.content === 'string' && r.content && /\.(txt|rtf)$/i.test(att.filename || '')) {
        buf = Buffer.from(r.content, 'utf8');
      }
      if (buf && verifyAttachmentBytes(buf, size, att.sha256Prefix)) return buf;
    }
  }
  const CHUNK = 45000;
  const chunks = [];
  for (let off = 0; off < size; off += CHUNK) {
    const cmd = `dd if=${shellQuote(att.remotePath)} bs=${CHUNK} skip=${Math.floor(off / CHUNK)} count=1 2>/dev/null | base64 | tr -d '\\r\\n'`;
    const r = await mcp.callMcpTool(id, 'exec', { command: cmd, timeoutMs: 20000 }).catch(() => null);
    if (!r?.ok || !r.result || Number(r.result.code) !== 0) return null;
    const b64 = String(r.result.stdout || '').replace(/\s+/g, '');
    if (!b64) return null;
    chunks.push(Buffer.from(b64, 'base64'));
  }
  const all = Buffer.concat(chunks);
  if (!verifyAttachmentBytes(all, size, att.sha256Prefix)) return null;
  return all;
}

function cleanupTempFiles(list) {
  for (const att of list || []) {
    if (att?.tempPath) void fs.rm(att.tempPath, { force: true }).catch(() => {});
  }
}

export async function resolveWordAttachments(
  attachments,
  { endId = '', readRemote = readRemoteAttachment, streamRemote = streamHandAttachmentToTemp, dir = wordShelfDir() } = {},
) {
  const out = [];
  for (const att of attachments || []) {
    if (Buffer.isBuffer(att?.buffer) && att.buffer.length) {
      out.push(att);
      continue;
    }
    // 优先走桥接 /fs/raw 流式直写临时文件（与 5GB 大文件压测同一通路）：不进内存、不限大小
    const streamed = await streamRemote({
      endId,
      remotePath: att.remotePath,
      size: att.size,
      sha256Prefix: att.sha256Prefix,
      destDir: dir,
    }).catch(() => null);
    if (streamed?.tempPath) {
      out.push({ ...att, tempPath: streamed.tempPath, tempBytes: streamed.bytes });
      continue;
    }
    // 旧桥接/无 /fs/raw 时回退到 fs_read_attachment / exec 分块
    const buf = await readRemote(att, endId);
    if (!buf || !buf.length) {
      cleanupTempFiles(out);
      return null;
    }
    out.push({ ...att, buffer: buf });
  }
  return out.length ? out : null;
}

function suggestWordName(att, now, used) {
  const rawFile = String(att.filename || '')
    .replace(/\\/g, '/')
    .split('/')
    .pop();
  const ext = extFromName(rawFile);
  const base = safeBaseName(rawFile.replace(WORD_EXT_RE, '')) || `word-${timestampSlug(now)}`;
  let fileName = `${base}.${ext}`;
  if (used.has(fileName)) {
    let n = 2;
    while (used.has(`${base}-${n}.${ext}`)) n += 1;
    fileName = `${base}-${n}.${ext}`;
  }
  used.add(fileName);
  return fileName;
}

export async function storeWordAttachments(attachments, { now = new Date() } = {}) {
  const dir = wordShelfDir();
  await ensureDir(dir);
  const saved = [];
  const used = new Set();
  for (const att of attachments || []) {
    const fileName = suggestWordName(att, now, used);
    const full = path.join(dir, fileName);
    const existed = await fs.stat(full).then((st) => st.isFile()).catch(() => false);
    let backup = '';
    if (existed) {
      try {
        const backupDir = path.join(dir, '.backups');
        await ensureDir(backupDir);
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const backupPath = path.join(backupDir, `${path.basename(fileName)}.${stamp}`);
        await fs.copyFile(full, backupPath);
        backup = `${WORD_SHELF_SUBDIR}/.backups/${path.basename(backupPath)}`;
      } catch {
        // 备份失败不阻断覆盖
      }
    }
    if (att.tempPath) {
      try {
        await fs.rename(att.tempPath, full);
      } catch {
        await fs.copyFile(att.tempPath, full);
        await fs.rm(att.tempPath, { force: true }).catch(() => {});
      }
    } else {
      await atomicWrite(full, att.buffer);
    }
    saved.push({ name: fileName, relPath: `${WORD_SHELF_SUBDIR}/${fileName}`, replaced: existed, backup });
  }
  return saved;
}

export function formatWordStoredReply(saved) {
  return (saved || []).map((s) => `已收到文件并存入知识库：${s.relPath}`).join('\n');
}

/** 列出 文本/ 下全部文档（跳过隐藏目录与 .backups），按修改时间倒序。 */
export async function listWordShelf() {
  const dir = wordShelfDir();
  const out = [];
  async function walk(current, relPrefix) {
    let entries = [];
    try {
      entries = await fs.readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      if (ent.name.startsWith('.')) continue;
      const full = path.join(current, ent.name);
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      if (ent.isDirectory()) {
        await walk(full, rel);
        continue;
      }
      if (!ent.isFile() || !WORD_EXT_RE.test(ent.name)) continue;
      const st = await fs.stat(full).catch(() => null);
      out.push({
        name: ent.name,
        title: ent.name.replace(WORD_EXT_RE, ''),
        ext: extFromName(ent.name),
        path: `${WORD_SHELF_SUBDIR}/${rel}`,
        fullPath: path.resolve(full),
        size: st?.size || 0,
        mtime: st?.mtimeMs ? Math.round(st.mtimeMs) : 0,
      });
    }
  }
  await walk(dir, '');
  out.sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name, 'zh'));
  return { dir, items: out };
}
