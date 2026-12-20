// 会话里单发 .html 附件（不附文字）：不请求模型，直接存入 40-知识/html知识点/。
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { vaultRoot } from './consciousness/store.js';
import { atomicWrite, ensureDir, sha256 } from './util.js';

export const HTML_KNOWLEDGE_SUBDIR = '40-知识/html知识点';
export const MAX_HTML_ATTACHMENT_BYTES = 4 * 1024 * 1024;
const FILE_PART_TYPES = new Set(['file', 'input_file', 'document', 'attachment']);

export function htmlKnowledgeDir() {
  return path.join(vaultRoot(), '40-知识', 'html知识点');
}

/** 列出 40-知识/html知识点/ 下全部 HTML（跳过隐藏目录与 .backups），按修改时间倒序。 */
export async function listHtmlKnowledge() {
  const dir = htmlKnowledgeDir();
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
      if (!ent.isFile() || !/\.html?$/i.test(ent.name)) continue;
      const st = await fs.stat(full).catch(() => null);
      out.push({
        name: ent.name,
        title: ent.name.replace(/\.html?$/i, ''),
        path: `${HTML_KNOWLEDGE_SUBDIR}/${rel}`,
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
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)) s = `${s}-html`;
  return s;
}

const NAMED_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decodeEntities(text) {
  return String(text || '').replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, code) => {
    const c = String(code).toLowerCase();
    if (c.startsWith('#x') || c.startsWith('#')) {
      const n = c.startsWith('#x') ? parseInt(c.slice(2), 16) : parseInt(c.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return NAMED_ENTITIES[c] ?? m;
  });
}

/** 从 HTML 内容取 <title> 文本（已解码实体、去标签、压空白）。 */
export function htmlTitle(html) {
  const m = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(String(html || ''));
  if (!m) return '';
  return decodeEntities(m[1].replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim();
}

function parseAttachmentPart(part) {
  const f = part.file && typeof part.file === 'object' ? part.file : {};
  const src = part.source && typeof part.source === 'object' ? part.source : {};
  const doc = part.document && typeof part.document === 'object' ? part.document : {};
  const filename = firstString(part.filename, part.name, part.title, f.filename, f.name, doc.filename);
  let mime = firstString(
    part.mime_type,
    part.mimeType,
    part.content_type,
    f.mime_type,
    f.mimeType,
    src.media_type,
    src.mime_type,
  ).toLowerCase();
  let data =
    part.file_data ??
    f.file_data ??
    part.data ??
    f.data ??
    part.content ??
    f.content ??
    part.text ??
    f.text ??
    src.data ??
    doc.data ??
    part.url ??
    part.file_url ??
    f.url;
  if (typeof data !== 'string' || !data.trim()) return null;
  let wasDataUrl = false;
  let isBase64 = false;
  if (/^data:/i.test(data)) {
    const comma = data.indexOf(',');
    if (comma < 0) return null;
    const meta = data.slice(5, comma);
    if (!mime) mime = String(meta.split(';')[0] || '').toLowerCase();
    isBase64 = /;base64/i.test(meta);
    wasDataUrl = true;
    data = data.slice(comma + 1);
  }
  const isHtmlName = /\.(html?|xhtml)$/i.test(filename);
  const isHtmlMime = mime === 'text/html' || mime === 'application/xhtml+xml';
  if (!isHtmlName && !isHtmlMime) return null;
  let html;
  if (isBase64) {
    html = Buffer.from(data, 'base64').toString('utf8');
  } else if (wasDataUrl) {
    try {
      html = decodeURIComponent(data);
    } catch {
      html = data;
    }
  } else if (!/<[a-z!/]/i.test(data) && /^[A-Za-z0-9+/=\s]+$/.test(data) && data.replace(/\s+/g, '').length >= 16) {
    const decoded = Buffer.from(data.replace(/\s+/g, ''), 'base64').toString('utf8');
    html = /<[a-z!/]/i.test(decoded) ? decoded : data;
  } else {
    html = data;
  }
  if (typeof html !== 'string' || !/<[a-z!/][^>]*>/i.test(html)) return null;
  return { filename, html };
}

function parseKeyValueAttrs(attrText) {
  const attrs = {};
  const re = /([A-Za-z_][\w:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g;
  for (const m of String(attrText || '').matchAll(re)) attrs[m[1].toLowerCase()] = m[2] ?? m[3] ?? '';
  return attrs;
}

function isHtmlName(name) {
  return /\.(html?|xhtml)$/i.test(String(name || '').trim());
}

/**
 * 从一条「附件描述」的属性或括号内文本里提取 filename/path/size/sha256（不依赖某个客户端的固定格式）。
 * attrs 优先；没有时从 quoted 字符串与文本里按结构推断。
 */
function descriptorFrom({ attrs = {}, inner = '' } = {}) {
  const quoted = [...String(inner || '').matchAll(/["'`]([^"'`]+)["'`]/g)].map((m) => m[1].trim()).filter(Boolean);
  let filename = '';
  let remotePath = '';
  for (const key of ['filename', 'name', 'file', 'title']) {
    const v = String(attrs[key] || '').trim();
    if (isHtmlName(v)) {
      filename = v;
      break;
    }
  }
  for (const key of ['path', 'fullpath', 'file', 'src', 'url', 'id']) {
    const v = String(attrs[key] || '').trim();
    if (isHtmlName(v) && /[\\/]/.test(v)) {
      remotePath = v;
      break;
    }
  }
  if (!filename || !remotePath) {
    for (const q of quoted) {
      if (!isHtmlName(q)) continue;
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
  if (!isHtmlName(filename)) return null;
  if (!remotePath || !Number.isInteger(size) || size <= 0 || size > MAX_HTML_ATTACHMENT_BYTES) return null;
  if (sha256Prefix && !/^[0-9a-f]{8,64}$/.test(sha256Prefix)) return null;
  return { filename, html: null, remotePath, size, sha256Prefix };
}

/**
 * 解析整条文字消息是否只是「本机已保存的 .html 附件」的占位描述（不绑定具体客户端格式）：
 * 允许整条消息由 XML 元素（属性带 filename/path/size）或多个方括号描述块组成，且不含其它文字。
 * 内容稍后用当前手的桥接读取。
 */
export function parseAttachmentDescriptorText(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const out = [];
  // 形态 1：一个或多个 <tag ...>...</tag>（或自闭合 <tag .../>）
  const elRe = /<([A-Za-z][\w:.-]*)\b([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/g;
  const els = [...raw.matchAll(elRe)];
  if (els.length) {
    if (raw.replace(elRe, '').trim()) return null; // 夹带了别的文字 → 不算单发附件
    for (const m of els) {
      const att = descriptorFrom({ attrs: parseKeyValueAttrs(m[2]), inner: m[3] || '' });
      if (!att) return null;
      out.push(att);
    }
    return out;
  }
  // 形态 2：整条消息只有方括号描述块（可多个）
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

/**
 * 若这条 user 消息只有 .html 附件（没有任何文字、也没有图片等其它内容），返回附件列表；
 * 支持 OpenAI 兼容 file/input_file/document part（内容随请求带来），也支持客户端把文件存到本机后
 * 只发本机路径占位描述的形态（内容稍后用当前手的桥接读取）。
 * 否则返回 null（走正常模型流程）。
 */
export function extractHtmlAttachments(parts) {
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
    if (texts.length) return null; // 同时带文字/附件外的文本，不算单发附件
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

/** 通过当前手的 MCP 桥接读取本机附件文件内容（优先 fs_read；根目录受限时用 exec 分块 dd+base64）。 */
async function readRemoteAttachment(att, endId) {
  const id = String(endId || '').toLowerCase();
  if (!id || !att?.remotePath) return null;
  const mcp = await import('./mcpHands.js').catch(() => null);
  if (!mcp?.callMcpTool) return null;
  const maxBytes = Math.min(Math.max(Number(att.size) || MAX_HTML_ATTACHMENT_BYTES, 1), MAX_HTML_ATTACHMENT_BYTES);
  // 1) 优先桥接的隐藏只读工具 fs_read_attachment（桥接 1.1.0+：按占位描述里的 path + size + sha256 校验读取；
  //    路径可能是客户端环境的虚拟路径，由桥接配置的 attachmentPathMap 自行映射，代理不认识具体客户端）
  const attArgs = { path: att.remotePath, size: Number(att.size) };
  if (att.sha256Prefix) attArgs.sha256 = att.sha256Prefix;
  const attRead = await mcp.callMcpTool(id, 'fs_read_attachment', attArgs).catch(() => null);
  if (attRead?.ok && attRead.result && typeof attRead.result.content === 'string' && attRead.result.content) {
    const buf = Buffer.from(attRead.result.content, 'utf8');
    if (verifyAttachmentBytes(buf, Number(att.size), att.sha256Prefix)) return attRead.result.content;
  }
  // 2) 旧桥接/根目录覆盖到附件目录时用 fs_read
  const fsRead = await mcp.callMcpTool(id, 'fs_read', { path: att.remotePath, maxBytes }).catch(() => null);
  if (fsRead?.ok && fsRead.result && typeof fsRead.result.content === 'string' && fsRead.result.content) {
    const buf = Buffer.from(fsRead.result.content, 'utf8');
    if (verifyAttachmentBytes(buf, Number(att.size), att.sha256Prefix)) return fsRead.result.content;
  }
  // 2) 根目录不允许时，用 exec 分块读（dd 每块 45KB → base64 约 60KB，低于桥接 64KB 输出上限）
  const size = Number(att.size);
  if (!Number.isInteger(size) || size <= 0 || size > MAX_HTML_ATTACHMENT_BYTES) return null;
  const CHUNK = 45000;
  const chunks = [];
  for (let off = 0; off < size; off += CHUNK) {
    const cmd = `dd if=${shellQuote(att.remotePath)} bs=${CHUNK} skip=${Math.floor(off / CHUNK)} count=1 2>/dev/null | base64 | tr -d '\\r\\n'`;
    const r = await mcp.callMcpTool(id, 'exec', { command: cmd, timeoutMs: 20000 }).catch(() => null);
    if (!r?.ok || !r.result || Number(r.result.code) !== 0) return null;
    const b64 = String(r.result.stdout || '').replace(/\s+/g, '');
    const buf = Buffer.from(b64, 'base64');
    if (!buf.length) return null;
    chunks.push(buf);
  }
  const all = Buffer.concat(chunks);
  if (!verifyAttachmentBytes(all, size, att.sha256Prefix)) return null;
  return all.toString('utf8');
}

/** 把占位式附件（html 为空、带 remotePath）通过当前手读取成真实内容；任一失败返回 null。 */
export async function resolveHtmlAttachments(attachments, { endId = '', readRemote = readRemoteAttachment } = {}) {
  const out = [];
  for (const att of attachments || []) {
    if (typeof att?.html === 'string' && att.html) {
      out.push(att);
      continue;
    }
    const html = await readRemote(att, endId);
    if (!html || !/<[a-z!/][^>]*>/i.test(html)) return null;
    out.push({ ...att, html });
  }
  return out.length ? out : null;
}

function timestampSlug(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function suggestHtmlName(att, now, used) {
  const fromTitle = safeBaseName(htmlTitle(att.html));
  const rawFile = String(att.filename || '')
    .replace(/\\/g, '/')
    .split('/')
    .pop();
  const fromFile = safeBaseName(rawFile.replace(/\.(html?|xhtml)$/i, ''));
  let base = fromTitle || fromFile || `html-${timestampSlug(now)}`;
  if (used.has(base)) {
    let n = 2;
    while (used.has(`${base}-${n}`)) n += 1;
    base = `${base}-${n}`;
  }
  used.add(base);
  return base;
}

/** 存入 40-知识/html知识点/：文件名取 <title>（回退附件名/时间戳）；同名覆盖，覆盖前备份旧版。 */
export async function storeHtmlAttachments(attachments, { now = new Date() } = {}) {
  const dir = htmlKnowledgeDir();
  await ensureDir(dir);
  const saved = [];
  const used = new Set();
  for (const att of attachments || []) {
    const base = suggestHtmlName(att, now, used);
    const fileName = `${base}.html`;
    const full = path.join(dir, fileName);
    const existed = await fs.stat(full).then((st) => st.isFile()).catch(() => false);
    let backup = '';
    if (existed) {
      try {
        const backupDir = path.join(dir, '.backups');
        await ensureDir(backupDir);
        const stamp = new Date().toISOString().replace(/[:.]/g, '-');
        const backupPath = path.join(backupDir, `${base}-${stamp}.html`);
        await fs.copyFile(full, backupPath);
        backup = `${HTML_KNOWLEDGE_SUBDIR}/.backups/${path.basename(backupPath)}`;
      } catch {
        // 备份失败不阻断覆盖（与书架导入一致）
      }
    }
    await atomicWrite(full, att.html);
    saved.push({ name: fileName, relPath: `${HTML_KNOWLEDGE_SUBDIR}/${fileName}`, replaced: existed, backup });
  }
  return saved;
}

export function formatHtmlStoredReply(saved) {
  return (saved || []).map((s) => `已收到文件并存入知识库：${s.relPath}`).join('\n');
}
