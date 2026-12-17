import path from 'node:path';
import { promises as fs } from 'node:fs';
import { atomicWrite, ensureDir, readFileIfExists, sha256 } from '../util.js';
import { consciousnessRoot } from '../consciousness/store.js';
import { cleanDescription, hasCjk, parseSkillMd } from './describe.js';

const SKIP_DIRS = new Set(['node_modules', '.git', '.venv', '__pycache__', '.obsidian']);
const SECRET_DIRS = new Set(['credentials', '.secrets', 'mcp-tokens']);
const SECRET_FILE =
  /^(\.env.*|auth\.json|(openclaw|clawdbot|moltbot)\.json|auth-profiles.*|.*\.(pem|key|p12|pfx|keychain|keychain-db|sqlite|db|db-wal|db-shm)$|.*(secret|credential|password).*)$/i;
const TOKEN_FILE = /(^|[._-])tokens?([._-]|$)/i;
const JUNK_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

export function shelfRoot() {
  return path.join(consciousnessRoot(), 'skills');
}

export function shelfMetaFile() {
  return path.join(shelfRoot(), '.shelf.json');
}

export function normalizeSkillFolder(input) {
  let s = String(input ?? '').trim();
  s = s.replace(/[<>:"/\\|?*\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim();
  s = s.replace(/^\.+/, '').trim();
  if (s.length > 80) s = s.slice(0, 80).trim();
  if (/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(s)) s = `${s}-skill`;
  return s;
}

/** 书架上某个技能的目录；名字非法（含分隔符/以点开头/空）返回 ''。 */
export function resolveShelfSkillDir(folder) {
  const name = String(folder || '');
  if (!name || name === '.' || name === '..' || name.startsWith('.') || /[\\/]/.test(name)) return '';
  const root = path.resolve(shelfRoot());
  const abs = path.resolve(root, name);
  if (path.dirname(abs) !== root) return '';
  return abs;
}

function isSkippedDir(name) {
  return SKIP_DIRS.has(name) || SECRET_DIRS.has(name) || name.startsWith('.bak-');
}

export function isSecretFileName(name) {
  return SECRET_FILE.test(name) || TOKEN_FILE.test(name) || JUNK_FILES.has(name);
}

/** 遍历技能目录，返回允许备份/传送的文件清单（已排除敏感文件与垃圾目录）。 */
export async function walkSkillTree(rootDir) {
  const files = [];
  const skipped = [];
  let bytes = 0;
  const seen = new Set();
  const rootReal = await fs.realpath(rootDir).catch(() => path.resolve(rootDir));
  const norm = (p) => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  const normRoot = norm(rootReal);
  const insideRoot = (real) => {
    const n = norm(real);
    return n === normRoot || n.startsWith(normRoot + path.sep);
  };

  async function visit(absDir, relDir) {
    const real = await fs.realpath(absDir).catch(() => absDir);
    if (!insideRoot(real)) return;
    if (seen.has(real)) return;
    seen.add(real);
    let entries = [];
    try {
      entries = await fs.readdir(absDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      const rel = relDir ? `${relDir}/${ent.name}` : ent.name;
      const abs = path.join(absDir, ent.name);
      if (ent.isSymbolicLink()) {
        // 符号链接必须仍落在技能目录内，否则跳过（避免把外部文件带进书架/传送）
        const realTarget = await fs.realpath(abs).catch(() => null);
        const st = realTarget ? await fs.stat(realTarget).catch(() => null) : null;
        if (!realTarget || !st || !insideRoot(realTarget)) {
          skipped.push({ path: rel, reason: 'symlink' });
          continue;
        }
        if (st.isDirectory()) {
          if (isSkippedDir(ent.name)) skipped.push({ path: rel, reason: SECRET_DIRS.has(ent.name) ? 'secret' : 'dir' });
          else await visit(abs, rel);
        } else if (st.isFile()) {
          if (isSecretFileName(ent.name)) skipped.push({ path: rel, reason: 'secret' });
          else {
            files.push({ rel, size: st.size });
            bytes += st.size;
          }
        }
        continue;
      }
      if (ent.isDirectory()) {
        if (isSkippedDir(ent.name)) skipped.push({ path: rel, reason: SECRET_DIRS.has(ent.name) ? 'secret' : 'dir' });
        else await visit(abs, rel);
        continue;
      }
      if (!ent.isFile()) continue;
      if (ent.name.startsWith('.bak-')) {
        skipped.push({ path: rel, reason: 'dir' });
        continue;
      }
      if (isSecretFileName(ent.name)) {
        skipped.push({ path: rel, reason: 'secret' });
        continue;
      }
      const st = await fs.stat(abs).catch(() => null);
      if (!st?.isFile()) continue;
      files.push({ rel, size: st.size });
      bytes += st.size;
    }
  }

  await visit(rootDir, '');
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return { files, skipped, bytes };
}

export async function copySkillTree(srcDir, dstDir) {
  const tree = await walkSkillTree(srcDir);
  await ensureDir(dstDir);
  for (const f of tree.files) {
    const src = path.join(srcDir, ...f.rel.split('/'));
    const dst = path.join(dstDir, ...f.rel.split('/'));
    await ensureDir(path.dirname(dst));
    await fs.copyFile(src, dst);
  }
  return { files: tree.files.length, bytes: tree.bytes, skipped: tree.skipped.length, secretSkipped: tree.skipped.filter((s) => s.reason === 'secret').length };
}

/** 轻量目录指纹（相对路径 + 大小 + mtime），用于判断书架里的技能是否还是上次迁移写的那份。 */
export async function treeFingerprint(dir) {
  const tree = await walkSkillTree(dir);
  const lines = [];
  for (const f of tree.files) {
    const st = await fs.stat(path.join(dir, ...f.rel.split('/'))).catch(() => null);
    lines.push(`${f.rel}\0${f.size}\0${Math.round(st?.mtimeMs || 0)}`);
  }
  return { hash: sha256(lines.join('\n')), files: tree.files.length, bytes: tree.bytes };
}

const MAX_SKILL_MD_BYTES = 256 * 1024;

/** 读技能目录的 SKILL.md 元数据；没有 SKILL.md 返回 null。 */
export async function readSkillInfo(absDir) {
  const md = path.join(absDir, 'SKILL.md');
  let text;
  try {
    const st = await fs.stat(md);
    if (!st.isFile()) return null;
    if (st.size > MAX_SKILL_MD_BYTES) {
      const fh = await fs.open(md, 'r');
      try {
        const buf = Buffer.alloc(MAX_SKILL_MD_BYTES);
        const { bytesRead } = await fh.read(buf, 0, MAX_SKILL_MD_BYTES, 0);
        text = buf.subarray(0, bytesRead).toString('utf8');
      } finally {
        await fh.close();
      }
    } else {
      text = await fs.readFile(md, 'utf8');
    }
  } catch {
    return null;
  }
  const { fields } = parseSkillMd(text);
  const folder = path.basename(absDir);
  return {
    folder,
    displayName: cleanDescription(fields.name).slice(0, 120) || folder,
    description: cleanDescription(fields.description).slice(0, 800),
    descriptionZhField: cleanDescription(fields.description_zh).slice(0, 800),
    // 原始 SKILL.md 文本只供迁移扫描做「agent 专用」特征判断，不落盘、不进书架元数据
    rawText: text,
  };
}

export async function readShelfMeta() {
  const text = await readFileIfExists(shelfMetaFile());
  if (!text) return { version: 1, skills: {} };
  try {
    const parsed = JSON.parse(text);
    return { version: 1, skills: parsed && typeof parsed.skills === 'object' && parsed.skills ? parsed.skills : {} };
  } catch {
    return { version: 1, skills: {} };
  }
}

export async function writeShelfMeta(meta) {
  await atomicWrite(shelfMetaFile(), `${JSON.stringify({ version: 1, skills: meta.skills || {} }, null, 2)}\n`);
}

/** 书架上的全部技能（供管理端列表与传送）。 */
export async function scanShelf() {
  const root = shelfRoot();
  await ensureDir(root);
  const meta = await readShelfMeta();
  let dirs = [];
  try {
    dirs = await fs.readdir(root, { withFileTypes: true });
  } catch {
    dirs = [];
  }
  const skills = [];
  for (const ent of dirs) {
    if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
    const abs = path.join(root, ent.name);
    const info = await readSkillInfo(abs);
    if (!info) continue;
    const measured = await walkSkillTree(abs);
    const saved = meta.skills?.[ent.name] || {};
    const original = info.description || saved.descriptionOriginal || '';
    let zh = '';
    if (saved.descriptionZh && hasCjk(saved.descriptionZh)) zh = saved.descriptionZh;
    if (!zh && info.descriptionZhField) zh = info.descriptionZhField;
    if (!zh && hasCjk(original)) zh = original;
    if (!zh) zh = original;
    skills.push({
      name: ent.name,
      displayName: info.displayName || saved.displayName || ent.name,
      description: zh,
      descriptionOriginal: original,
      displayNameOriginal: info.displayName || ent.name,
      files: measured.files.length,
      bytes: measured.bytes,
      addedAt: saved.importedAt || null,
      source: saved.source || null,
    });
  }
  skills.sort((a, b) => a.displayName.localeCompare(b.displayName, 'zh-CN'));
  return skills;
}

export async function shelfSkillFiles(dir) {
  return walkSkillTree(dir);
}
