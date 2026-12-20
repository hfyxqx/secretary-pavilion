// 会话里单发 Word/文档附件（不附文字）：不请求模型，直接存入知识库根目录 文本/。
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { vaultRoot } from './consciousness/store.js';
import { atomicWrite, ensureDir, sha256 } from './util.js';
import { streamHandAttachmentToTemp } from './kbAttachStream.js';
import { buildZip } from './skills/zip.js';
import {
  FILE_PART_TYPES,
  firstString,
  safeBaseName as safeBaseNameShared,
  descriptorFrom as descriptorFromShared,
  parseAttachmentDescriptorText as parseAttachmentDescriptorTextShared,
  extractAttachmentsFromParts,
  verifyAttachmentBytes,
  cleanupTempFiles,
} from './attachments/descriptor.js';

export const WORD_SHELF_SUBDIR = '文本';
const WORD_EXT_RE = /\.(docx?|rtf|wps|pdf|txt)$/i;
const BINARY_EXTS = new Set(['doc', 'docx', 'wps', 'pdf']);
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

function safeBaseName(raw) {
  return safeBaseNameShared(raw, '-doc');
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

function descriptorFrom({ attrs = {}, inner = '' } = {}) {
  const base = descriptorFromShared({ attrs, inner }, { matchName: isWordName });
  if (!base) return null;
  return { filename: base.filename, buffer: null, remotePath: base.remotePath, size: base.size, sha256Prefix: base.sha256Prefix };
}

export function parseAttachmentDescriptorText(text) {
  return parseAttachmentDescriptorTextShared(text, descriptorFrom);
}

export function extractWordAttachments(parts) {
  return extractAttachmentsFromParts(parts, { parseAttachmentPart, parseDescriptorText: parseAttachmentDescriptorText });
}

async function readRemoteAttachment(att, endId) {
  const id = String(endId || '').toLowerCase();
  if (!id || !att?.remotePath) return null;
  const mcp = await import('./mcpHands.js').catch(() => null);
  if (!mcp?.callMcpTool) return null;
  const size = Number(att.size);
  if (!Number.isInteger(size) || size <= 0) return null;
  if (size > 8 * 1024 * 1024) return null;
  if (!att.sha256Prefix) return null;
  const attArgs = { path: att.remotePath, size, sha256: att.sha256Prefix };
  const attRead = await mcp.callMcpTool(id, 'fs_read_attachment', attArgs).catch(() => null);
  if (!attRead?.ok || !attRead.result) return null;
  const r = attRead.result;
  let buf = null;
  if (typeof r.contentBase64 === 'string' && r.contentBase64) {
    buf = Buffer.from(r.contentBase64, 'base64');
  } else if (typeof r.content === 'string' && r.content && /\.(txt|rtf)$/i.test(att.filename || '')) {
    buf = Buffer.from(r.content, 'utf8');
  }
  if (buf && verifyAttachmentBytes(buf, size, att.sha256Prefix)) return buf;
  return null;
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

/** 批量删除文档书架条目（先备份到 文本/.backups/）。 */
export async function deleteWordShelfItems(names = []) {
  const dir = path.resolve(wordShelfDir());
  const rootLower = process.platform === 'win32' ? dir.toLowerCase() : dir;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const deleted = [];
  const failed = [];
  const list = Array.isArray(names) ? names.slice(0, 500) : [];
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    try {
      let rel = String(raw || '').trim().split(String.fromCharCode(92)).join('/');
      const prefix = WORD_SHELF_SUBDIR + '/';
      if (rel.startsWith(prefix)) rel = rel.slice(prefix.length);
      if (!rel || rel.startsWith('/') || rel.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
        throw new Error('文件路径非法');
      }
      const abs = path.resolve(dir, ...rel.split('/'));
      const check = process.platform === 'win32' ? abs.toLowerCase() : abs;
      if (!check.startsWith(rootLower + path.sep)) throw new Error('文件路径越界');
      const st = await fs.stat(abs).catch(() => null);
      if (!st || !st.isFile()) throw new Error('文件不存在');
      if (!WORD_EXT_RE.test(abs)) throw new Error('不支持删除该类型文件');
      const backupDir = path.join(dir, '.backups');
      await ensureDir(backupDir);
      const base = path.basename(abs);
      const backupName = base + '.' + stamp + '-' + i;
      await fs.copyFile(abs, path.join(backupDir, backupName));
      const backup = WORD_SHELF_SUBDIR + '/.backups/' + backupName;
      await fs.unlink(abs);
      deleted.push({ name: rel, backup });
    } catch (e) {
      failed.push({ name: String(raw ?? ''), error: e && e.message ? e.message : String(e) });
    }
  }
  return { ok: failed.length === 0 || deleted.length > 0, deleted, failed };
}

/** 本地手动上传文档到知识库根目录 文本/（与单发文档附件入库同一套命名/备份逻辑）。 */
export async function uploadWordShelfFiles(files = []) {
  const list = Array.isArray(files) ? files.slice(0, 50) : [];
  const valid = [];
  const failed = [];
  for (const item of list) {
    const rawName = String(item?.filename || '').trim();
    const base = rawName.split(String.fromCharCode(92)).join('/').split('/').pop() || '';
    try {
      if (!base || !/[.](docx?|rtf|wps|pdf|txt)$/i.test(base)) throw new Error('只支持 .docx/.doc/.rtf/.wps/.pdf/.txt 文件');
      let data = String(item?.dataBase64 || '').trim();
      data = data.replace(/^data:[^,]*,/, '');
      if (!data) throw new Error('文件内容为空');
      const buf = Buffer.from(data, 'base64');
      if (!buf.length) throw new Error('文件内容为空');
      if (buf.length > 50 * 1024 * 1024) throw new Error('单个文件不能超过 50MB');
      valid.push({ filename: base, buffer: buf });
    } catch (e) {
      failed.push({ name: rawName || '未命名文件', error: e?.message || String(e) });
    }
  }
  let saved = [];
  if (valid.length) {
    try {
      saved = await storeWordAttachments(valid);
    } catch (e) {
      for (const v of valid) failed.push({ name: v.filename, error: e?.message || String(e) });
    }
  }
  return { ok: saved.length > 0 || (failed.length === 0 && list.length === 0), saved, failed };
}

/** 把所选文档书架条目打成 zip 供另存导出。 */
function zipStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

export async function exportWordShelfZip(names = []) {
  const dir = path.resolve(wordShelfDir());
  const rootLower = process.platform === 'win32' ? dir.toLowerCase() : dir;
  const list = Array.isArray(names) ? names.slice(0, 500) : [];
  const entries = [];
  const seen = new Set();
  for (const raw of list) {
    try {
      let rel = String(raw || '').trim().split(String.fromCharCode(92)).join('/');
      const prefix = WORD_SHELF_SUBDIR + '/';
      if (rel.startsWith(prefix)) rel = rel.slice(prefix.length);
      if (!rel || rel.startsWith('/') || rel.split('/').some((seg) => !seg || seg === '.' || seg === '..')) continue;
      const abs = path.resolve(dir, ...rel.split('/'));
      const check = process.platform === 'win32' ? abs.toLowerCase() : abs;
      if (!check.startsWith(rootLower + path.sep)) continue;
      if (!WORD_EXT_RE.test(abs)) continue;
      const st = await fs.stat(abs).catch(() => null);
      if (!st || !st.isFile()) continue;
      if (seen.has(rel)) continue;
      entries.push({ name: rel, data: await fs.readFile(abs) });
      seen.add(rel);
    } catch {
      // skip bad entry
    }
  }
  if (!entries.length) return null;
  const filename = 'doc-shelf-' + zipStamp() + '.zip';
  return { filename, buffer: buildZip(entries), count: entries.length };
}

