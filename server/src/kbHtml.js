// 会话里单发 .html 附件（不附文字）：不请求模型，直接存入 40-知识/html书架/。
import crypto from 'node:crypto';
import path from 'node:path';
import { createReadStream, promises as fs } from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { vaultRoot } from './consciousness/store.js';
import { atomicWrite, createLogger, ensureDir, sha256 } from './util.js';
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

const log = createLogger('kbHtml');

export const HTML_KNOWLEDGE_SUBDIR = '40-知识/html书架';

export function htmlKnowledgeDir() {
  return path.join(vaultRoot(), '40-知识', 'html书架');
}

/** 列出 40-知识/html书架/ 下全部 HTML（跳过隐藏目录与 .backups），按修改时间倒序。 */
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

function safeBaseName(raw) {
  return safeBaseNameShared(raw, '-html');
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

function isHtmlName(name) {
  return /.(html?|xhtml)$/i.test(String(name || '').trim());
}

function descriptorFrom({ attrs = {}, inner = '' } = {}) {
  const base = descriptorFromShared({ attrs, inner }, { matchName: isHtmlName });
  if (!base) return null;
  return { filename: base.filename, html: null, remotePath: base.remotePath, size: base.size, sha256Prefix: base.sha256Prefix };
}

export function parseAttachmentDescriptorText(text) {
  return parseAttachmentDescriptorTextShared(text, descriptorFrom);
}

export function extractHtmlAttachments(parts) {
  return extractAttachmentsFromParts(parts, { parseAttachmentPart, parseDescriptorText: parseAttachmentDescriptorText });
}

async function readRemoteAttachment(att, endId) {
  const id = String(endId || '').toLowerCase();
  if (!id || !att?.remotePath) return null;
  const mcp = await import('./mcpHands.js').catch(() => null);
  if (!mcp?.callMcpTool) return null;
  const maxBytes = Math.max(Number(att.size) || 1, 1);
  // 1) 桥接的隐藏只读工具 fs_read_attachment（1.1.0+）；带 sha256 时才能强校验，无 sha 不调用
  if (att.sha256Prefix) {
    const attArgs = { path: att.remotePath, size: Number(att.size), sha256: att.sha256Prefix };
    const attRead = await mcp.callMcpTool(id, 'fs_read_attachment', attArgs).catch(() => null);
    if (attRead?.ok && attRead.result && typeof attRead.result.content === 'string' && attRead.result.content) {
      const buf = Buffer.from(attRead.result.content, 'utf8');
      if (verifyAttachmentBytes(buf, Number(att.size), att.sha256Prefix)) return attRead.result.content;
    }
  }
  // 2) 根目录内的文本文件走受限 fs_read（桥接只允许 roots 内路径）
  const fsRead = await mcp.callMcpTool(id, 'fs_read', { path: att.remotePath, maxBytes }).catch(() => null);
  if (fsRead?.ok && fsRead.result && typeof fsRead.result.content === 'string' && fsRead.result.content) {
    const buf = Buffer.from(fsRead.result.content, 'utf8');
    if (verifyAttachmentBytes(buf, Number(att.size), att.sha256Prefix)) return fsRead.result.content;
  }
  return null;
}


/** 把占位式附件（html 为空、带 remotePath）通过当前手读取；大文件经 /fs/raw 流式直写临时文件，任一失败返回 null。 */
export async function resolveHtmlAttachments(
  attachments,
  { endId = '', readRemote = readRemoteAttachment, streamRemote = streamHandAttachmentToTemp, dir = htmlKnowledgeDir() } = {},
) {
  const out = [];
  for (const att of attachments || []) {
    if (typeof att?.html === 'string' && att.html) {
      out.push(att);
      continue;
    }
    const streamed = await streamRemote({
      endId,
      remotePath: att.remotePath,
      size: att.size,
      sha256Prefix: att.sha256Prefix,
      destDir: dir,
    }).catch(() => null);
    if (streamed?.tempPath) {
      const headText = streamed.head ? streamed.head.toString('utf8') : '';
      if (!/<[a-z!/][^>]*>/i.test(headText)) {
        await fs.rm(streamed.tempPath, { force: true }).catch(() => {});
        cleanupTempFiles(out);
        return null;
      }
      out.push({ ...att, html: null, tempPath: streamed.tempPath, htmlHead: headText });
      continue;
    }
    const html = await readRemote(att, endId);
    if (!html || !/<[a-z!/][^>]*>/i.test(html)) {
      cleanupTempFiles(out);
      return null;
    }
    out.push({ ...att, html });
  }
  return out.length ? out : null;
}

function timestampSlug(d = new Date()) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

const EXPLAIN_MD_SCRIPT_RE = /<script\b[^>]*\bid=["']sp-xl-md["'][^>]*>([\s\S]*?)<\/script>/i;
const EXPLAIN_MD_OPEN_RE = /<script\b[^>]*\bid=["']sp-xl-md["'][^>]*>/i;

function parseExplainPayload(raw) {
  let obj;
  try {
    obj = JSON.parse(String(raw || '').trim());
  } catch {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;
  const title = typeof obj.title === 'string' ? obj.title.trim() : '';
  let markdown = typeof obj.markdown === 'string' ? obj.markdown.trim() : '';
  if (!markdown) {
    const plain = typeof obj.plain === 'string' ? obj.plain.trim() : '';
    const rigorous = typeof obj.rigorous === 'string' ? obj.rigorous.trim() : '';
    if (plain || rigorous) {
      markdown = [
        ...(title ? [`# ${title}`, ''] : []),
        '## 白话科普版',
        '',
        plain,
        '',
        '## 严谨版',
        '',
        rigorous,
      ]
        .join('\n')
        .trim();
    }
  }
  if (!markdown) return null;
  return { title, markdown };
}

/** 从标准讲解 HTML 中抽取双版本 Markdown（<script type="application/json" id="sp-xl-md">）。 */
export function extractExplainMarkdown(html) {
  const m = EXPLAIN_MD_SCRIPT_RE.exec(String(html || ''));
  return m ? parseExplainPayload(m[1]) : null;
}

/** 大文件版：流式扫描临时 HTML 文件，避免整文件读入内存。 */
export async function extractExplainMarkdownFromFile(file) {
  const dec = new StringDecoder('utf8');
  let buf = '';
  let started = false;
  for await (const chunk of createReadStream(file)) {
    buf += dec.write(chunk);
    if (!started) {
      const open = EXPLAIN_MD_OPEN_RE.exec(buf);
      if (open) {
        started = true;
        buf = buf.slice(open.index + open[0].length);
      } else {
        if (buf.length > 8192) buf = buf.slice(-8192);
        continue;
      }
    }
    const closeIdx = buf.toLowerCase().indexOf('</script>');
    if (closeIdx >= 0) {
      return parseExplainPayload(buf.slice(0, closeIdx));
    }
    // 正常情况下负载在前部；若一直没有闭合标签，保留已累积内容继续找
  }
  return started ? parseExplainPayload(buf) : null;
}

function frontmatterValue(v) {
  return String(v ?? '').replace(/\r?\n/g, ' ').trim();
}

function existingUid(text) {
  const m = /^uid:\s*(\S+)/m.exec(String(text || ''));
  return m ? m[1] : '';
}

let shelfIndexChain = Promise.resolve();

/** 单发 HTML 抽出 Markdown 后触发知识索引增量重建（后台串行，避免并发抢锁）。 */
export function triggerShelfIndexRebuild(reason = 'html-explainer-md') {
  shelfIndexChain = shelfIndexChain
    .then(async () => {
      const idx = await import('./consciousness/indexRebuild.js');
      await idx.rebuildIndex({ reason });
    })
    .catch((e) => log.warn('HTML 书架 Markdown 索引重建失败:', e?.message || e));
  return shelfIndexChain;
}

function suggestHtmlName(att, now, used) {
  const fromTitle = safeBaseName(htmlTitle(att.html || att.htmlHead || '') || att.explainTitle || '');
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

/** 存入 40-知识/html书架/：文件名取 <title>（回退附件名/时间戳）；同名覆盖，覆盖前备份旧版。
 *  若 HTML 带标准双版本 Markdown 载荷（<script id="sp-xl-md">），同时写成同名 .md 并触发索引。 */
export async function storeHtmlAttachments(attachments, { now = new Date() } = {}) {
  const dir = htmlKnowledgeDir();
  await ensureDir(dir);
  const saved = [];
  const used = new Set();
  let wroteMd = false;
  for (const att of attachments || []) {
    const explain = att.html
      ? extractExplainMarkdown(att.html)
      : att.tempPath
        ? await extractExplainMarkdownFromFile(att.tempPath).catch(() => null)
        : null;
    const base = suggestHtmlName({ ...att, explainTitle: explain?.title || '' }, now, used);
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
    if (att.tempPath) {
      try {
        await fs.rename(att.tempPath, full);
      } catch {
        await fs.copyFile(att.tempPath, full);
        await fs.rm(att.tempPath, { force: true }).catch(() => {});
      }
    } else {
      await atomicWrite(full, att.html);
    }
    let mdRelPath = '';
    let mdBackup = '';
    if (explain?.markdown) {
      const mdName = `${base}.md`;
      const mdFull = path.join(dir, mdName);
      const mdExisted = await fs.stat(mdFull).then((st) => st.isFile()).catch(() => false);
      const prevMd = mdExisted ? await fs.readFile(mdFull, 'utf8').catch(() => '') : '';
      if (mdExisted) {
        try {
          const backupDir = path.join(dir, '.backups');
          await ensureDir(backupDir);
          const stamp = new Date().toISOString().replace(/[:.]/g, '-');
          const backupPath = path.join(backupDir, `${base}-${stamp}.md`);
          await fs.copyFile(mdFull, backupPath);
          mdBackup = `${HTML_KNOWLEDGE_SUBDIR}/.backups/${path.basename(backupPath)}`;
        } catch {
          // 备份失败不阻断覆盖
        }
      }
      const uid = existingUid(prevMd) || `obj_${crypto.randomBytes(6).toString('hex')}`;
      const title = frontmatterValue(explain.title || base);
      const mdText = [
        '---',
        `uid: ${uid}`,
        'type: note',
        'source: html-explainer',
        `title: ${title}`,
        `html: ${HTML_KNOWLEDGE_SUBDIR}/${fileName}`,
        `updated: ${now.toISOString()}`,
        '---',
        '',
        explain.markdown.trim(),
        '',
      ].join('\n');
      await atomicWrite(mdFull, mdText);
      mdRelPath = `${HTML_KNOWLEDGE_SUBDIR}/${mdName}`;
      wroteMd = true;
    }
    saved.push({ name: fileName, relPath: `${HTML_KNOWLEDGE_SUBDIR}/${fileName}`, replaced: existed, backup, mdRelPath, mdBackup });
  }
  if (wroteMd) void triggerShelfIndexRebuild();
  return saved;
}

export function formatHtmlStoredReply(saved) {
  return (saved || [])
    .flatMap((s) => {
      const lines = [`已收到文件并存入知识库：${s.relPath}`];
      if (s.mdRelPath) lines.push(`已提取 Markdown 并存入知识库：${s.mdRelPath}`);
      return lines;
    })
    .join('\n');
}

/** 批量删除 HTML 书架条目（先备份到 40-知识/html书架/.backups/；同名 .md 讲解稿一起删并触发索引重建）。 */
export async function deleteHtmlShelfItems(names = []) {
  const dir = path.resolve(htmlKnowledgeDir());
  const rootLower = process.platform === 'win32' ? dir.toLowerCase() : dir;
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const deleted = [];
  const failed = [];
  let mdRemoved = false;
  const list = Array.isArray(names) ? names.slice(0, 500) : [];
  for (let i = 0; i < list.length; i += 1) {
    const raw = list[i];
    try {
      let rel = String(raw || '').trim().split(String.fromCharCode(92)).join('/');
      const prefix = HTML_KNOWLEDGE_SUBDIR + '/';
      if (rel.startsWith(prefix)) rel = rel.slice(prefix.length);
      if (!rel || rel.startsWith('/') || rel.split('/').some((seg) => !seg || seg === '.' || seg === '..')) {
        throw new Error('文件路径非法');
      }
      const abs = path.resolve(dir, ...rel.split('/'));
      const check = process.platform === 'win32' ? abs.toLowerCase() : abs;
      if (!check.startsWith(rootLower + path.sep)) throw new Error('文件路径越界');
      const st = await fs.stat(abs).catch(() => null);
      if (!st || !st.isFile()) throw new Error('文件不存在');
      if (!/\.html?$/i.test(abs)) throw new Error('不是 HTML 文件');
      const backupDir = path.join(dir, '.backups');
      await ensureDir(backupDir);
      const base = path.basename(abs);
      const ext = path.extname(base);
      const stem = base.slice(0, -ext.length);
      const backupName = stem + '-' + stamp + '-' + i + ext;
      await fs.copyFile(abs, path.join(backupDir, backupName));
      const backup = HTML_KNOWLEDGE_SUBDIR + '/.backups/' + backupName;
      let mdBackup = '';
      let mdExists = false;
      const mdAbs = abs.replace(/\.html?$/i, '.md');
      if (mdAbs !== abs) {
        mdExists = await fs.stat(mdAbs).then((s) => s.isFile()).catch(() => false);
        if (mdExists) {
          const mdBackupName = stem + '-' + stamp + '-' + i + '.md';
          await fs.copyFile(mdAbs, path.join(backupDir, mdBackupName));
          mdBackup = HTML_KNOWLEDGE_SUBDIR + '/.backups/' + mdBackupName;
        }
      }
      await fs.unlink(abs);
      if (mdExists) {
        await fs.unlink(mdAbs).catch(() => {});
        mdRemoved = true;
      }
      deleted.push({ name: rel, backup, ...(mdBackup ? { mdBackup } : {}) });
    } catch (e) {
      failed.push({ name: String(raw ?? ''), error: e && e.message ? e.message : String(e) });
    }
  }
  if (mdRemoved) void triggerShelfIndexRebuild('html-shelf-delete');
  return { ok: failed.length === 0 || deleted.length > 0, deleted, failed };
}

/** 本地手动上传 HTML 文件到 40-知识/html书架/（与单发附件入库同一套命名/备份/抽 .md 逻辑）。 */
export async function uploadHtmlShelfFiles(files = []) {
  const list = Array.isArray(files) ? files.slice(0, 50) : [];
  const valid = [];
  const failed = [];
  for (const item of list) {
    const rawName = String(item?.filename || '').trim();
    const base = rawName.split(String.fromCharCode(92)).join('/').split('/').pop() || '';
    try {
      if (!base || !/[.]html?$/i.test(base)) throw new Error('只支持 .html / .htm 文件');
      let data = String(item?.dataBase64 || '').trim();
      data = data.replace(/^data:[^,]*,/, '');
      if (!data) throw new Error('文件内容为空');
      const buf = Buffer.from(data, 'base64');
      if (!buf.length) throw new Error('文件内容为空');
      if (buf.length > 50 * 1024 * 1024) throw new Error('单个文件不能超过 50MB');
      const html = buf.toString('utf8');
      if (!html.trim()) throw new Error('文件内容为空');
      valid.push({ filename: base, html });
    } catch (e) {
      failed.push({ name: rawName || '未命名文件', error: e?.message || String(e) });
    }
  }
  let saved = [];
  if (valid.length) {
    try {
      saved = await storeHtmlAttachments(valid);
    } catch (e) {
      for (const v of valid) failed.push({ name: v.filename, error: e?.message || String(e) });
    }
  }
  return { ok: saved.length > 0 || (failed.length === 0 && list.length === 0), saved, failed };
}

/** 把所选 HTML 书架条目（连同存在的同名 .md 讲解稿）打成 zip 供另存导出。 */
function zipStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds());
}

export async function exportHtmlShelfZip(names = []) {
  const dir = path.resolve(htmlKnowledgeDir());
  const rootLower = process.platform === 'win32' ? dir.toLowerCase() : dir;
  const list = Array.isArray(names) ? names.slice(0, 500) : [];
  const entries = [];
  const seen = new Set();
  for (const raw of list) {
    try {
      let rel = String(raw || '').trim().split(String.fromCharCode(92)).join('/');
      const prefix = HTML_KNOWLEDGE_SUBDIR + '/';
      if (rel.startsWith(prefix)) rel = rel.slice(prefix.length);
      if (!rel || rel.startsWith('/') || rel.split('/').some((seg) => !seg || seg === '.' || seg === '..')) continue;
      const abs = path.resolve(dir, ...rel.split('/'));
      const check = process.platform === 'win32' ? abs.toLowerCase() : abs;
      if (!check.startsWith(rootLower + path.sep)) continue;
      if (!/[.]html?$/i.test(abs)) continue;
      const st = await fs.stat(abs).catch(() => null);
      if (!st || !st.isFile()) continue;
      if (!seen.has(rel)) {
        entries.push({ name: rel, data: await fs.readFile(abs) });
        seen.add(rel);
      }
      const mdRel = rel.replace(/[.]html?$/i, '.md');
      const mdAbs = path.resolve(dir, ...mdRel.split('/'));
      if (!seen.has(mdRel) && (await fs.stat(mdAbs).then((s) => s.isFile()).catch(() => false))) {
        entries.push({ name: mdRel, data: await fs.readFile(mdAbs) });
        seen.add(mdRel);
      }
    } catch {
      // skip bad entry
    }
  }
  if (!entries.length) return null;
  const filename = 'html-shelf-' + zipStamp() + '.zip';
  return { filename, buffer: buildZip(entries), count: entries.length };
}

