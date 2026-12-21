import path from 'node:path';
import { promises as fs } from 'node:fs';
import { atomicWrite, createLogger, ensureDir, readFileIfExists, sha256 } from '../util.js';
import { consciousnessRoot, vaultRoot } from '../consciousness/store.js';
import { cleanDescription, hasCjk, parseSkillMd } from './describe.js';
import { buildZip, openZipBuffer, openZipFile } from './zip.js';
import { openShelfBackup } from '../shelfTrash.js';

const log = createLogger('skills');

const SKIP_DIRS = new Set(['node_modules', '.git', '.venv', '__pycache__', '.obsidian']);
const SECRET_DIRS = new Set(['credentials', '.secrets', 'mcp-tokens']);
const SECRET_FILE =
  /^(\.env.*|auth\.json|(openclaw|clawdbot|moltbot)\.json|auth-profiles.*|.*\.(pem|key|p12|pfx|keychain|keychain-db|sqlite|db|db-wal|db-shm)$|.*(secret|credential|password).*)$/i;
const TOKEN_FILE = /(^|[._-])tokens?([._-]|$)/i;
const JUNK_FILES = new Set(['.DS_Store', 'Thumbs.db', 'desktop.ini']);

export function shelfRoot() {
  return path.join(vaultRoot(), '10-素材', '技能书架');
}

/** 旧版书架位置（data/consciousness/skills），首次访问书架时自动搬到知识库素材里。 */
export function legacyShelfRoot() {
  return path.join(consciousnessRoot(), 'skills');
}

/** 旧书架整体迁移到知识库 10-素材/技能书架（幂等；新位置已有同名项时保留新的）。 */
export async function migrateLegacyShelfRoot() {
  const oldRoot = legacyShelfRoot();
  const newRoot = shelfRoot();
  if (path.resolve(oldRoot) === path.resolve(newRoot)) return { moved: [] };
  const st = await fs.stat(oldRoot).then((s) => s.isDirectory()).catch(() => false);
  if (!st) return { moved: [] };
  await ensureDir(newRoot);
  const entries = await fs.readdir(oldRoot).catch(() => []);
  const moved = [];
  for (const name of entries) {
    const src = path.join(oldRoot, name);
    const dst = path.join(newRoot, name);
    const exists = await fs.lstat(dst).then(() => true).catch(() => false);
    if (exists) continue;
    try {
      await fs.rename(src, dst);
    } catch {
      await fs.cp(src, dst, { recursive: true }).catch(() => {});
      await fs.rm(src, { recursive: true, force: true }).catch(() => {});
    }
    if (await fs.lstat(dst).then(() => true).catch(() => false)) moved.push(name);
  }
  // 旧目录清空后顺手移除；仍有冲突残留则保留，不丢数据
  await fs.rmdir(oldRoot).catch(() => {});
  if (moved.length) log.info(`技能书架已迁入知识库素材：${moved.length} 项 → ${newRoot}`);
  return { moved };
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

/** 书架上某个技能的稳定 zip 包路径；名字非法返回 ''。 */
export function resolveShelfSkillZip(folder) {
  const name = String(folder || '');
  if (!name || name === '.' || name === '..' || name.startsWith('.') || /[\\/]/.test(name)) return '';
  const root = path.resolve(shelfRoot());
  const abs = path.resolve(root, `${name}.zip`);
  if (path.dirname(abs) !== root) return '';
  return abs;
}

function isSkippedDir(name) {
  return SKIP_DIRS.has(name) || SECRET_DIRS.has(name) || name.startsWith('.bak-');
}

const CATEGORY_RULES = [
  ['文档与办公', ['文档', 'word', 'ppt', 'pptx', 'excel', '表格', 'pdf', 'markdown', 'docx', '幻灯片', 'epub', 'office', '排版', 'doc']],
  ['创作与写作', ['写作', '小说', '故事', '文案', '提示词', 'prompt', '去ai味', '摘要', '翻译', '剧本', '创意', '文风', '内容创作']],
  ['设计与视觉', ['设计', 'ui', '视觉', '配色', '信息图', 'infographic', '前端', 'html', 'css', 'liquid', '玻璃', '界面', '交互']],
  ['视频与动画', ['视频', 'video', '动画', 'animation', 'motion', 'ffmpeg', 'manim', '剪辑', '图像', 'image', 'comfyui', '语音', '配音', '音频', '漫画', '拍摄']],
  ['学术与研究', ['论文', '学术', '文献', '引用', 'citation', '研究', '实验', '考试', '题目', '教学', 'teaching', '课程', 'thesis', 'literature', '科学']],
  ['编程与开发', ['代码', 'code', '编程', '开发', '调试', 'git', 'github', 'json', 'mermaid', 'canvas', '逆向', 'reverse', '终端', '命令行', '脚本', 'api', '软件工程']],
  ['搜索与信息', ['搜索', 'search', '下载', 'download', '抓取', '网页', 'web', '书签', '笔记', 'obsidian', '知识库', '阅读', 'fetch', '链接']],
  ['自动化与工具', ['自动化', 'automation', '桌面', '控制', '电脑', '手机', '工具', 'agent', 'skill', '技能', '客户端', 'windows', '操作', '多引擎', 'quark', '云盘']],
];

export function classifySkill({ name = '', displayName = '', description = '' } = {}) {
  const text = `${name} ${displayName} ${description}`.toLowerCase();
  let best = '其他';
  let bestScore = 0;
  for (const [label, keywords] of CATEGORY_RULES) {
    let score = 0;
    for (const kw of keywords) if (text.includes(kw)) score += 1;
    if (score > bestScore) {
      best = label;
      bestScore = score;
    }
  }
  return best;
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

function skillInfoFromText(text, folder) {
  const { fields } = parseSkillMd(String(text || ''));
  const catField = cleanDescription(fields.category || fields.categories || '').slice(0, 40);
  return {
    folder,
    displayName: cleanDescription(fields.name).slice(0, 120) || folder,
    description: cleanDescription(fields.description).slice(0, 4000),
    descriptionZhField: cleanDescription(fields.description_zh).slice(0, 4000),
    categoryField: catField,
    rawText: String(text || ''),
  };
}

/** 读技能目录的 SKILL.md 元数据；没有 SKILL.md 返回 null（用于迁移源目录扫描）。 */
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
  return skillInfoFromText(text, path.basename(absDir));
}

/** 读书架 zip 技能的 SKILL.md 元数据；不存在或缺 SKILL.md 返回 null。 */
export async function readShelfSkillInfo(name) {
  await migrateLegacyShelfDirs().catch(() => {});
  const zipPath = resolveShelfSkillZip(name);
  if (!zipPath) return null;
  let archive;
  try {
    archive = await openZipFile(zipPath);
    const buf = await archive.read('SKILL.md');
    if (!buf) return null;
    const text = buf.length > MAX_SKILL_MD_BYTES ? buf.subarray(0, MAX_SKILL_MD_BYTES).toString('utf8') : buf.toString('utf8');
    return skillInfoFromText(text, String(name));
  } catch {
    return null;
  } finally {
    await archive?.close?.();
  }
}

/** 列出书架 zip 内的文件元数据（相对路径与解压后大小）。 */
export async function shelfSkillEntries(name) {
  await migrateLegacyShelfDirs().catch(() => {});
  const zipPath = resolveShelfSkillZip(name);
  if (!zipPath) return [];
  let archive;
  try {
    archive = await openZipFile(zipPath);
    return archive.entries.map((e) => ({ path: e.path, size: e.size }));
  } catch {
    return [];
  } finally {
    await archive?.close?.();
  }
}

/** 从书架 zip 读取单个文件内容；路径必须是 zip 内精确相对路径。 */
export async function readShelfSkillFile(name, relPath) {
  await migrateLegacyShelfDirs().catch(() => {});
  const zipPath = resolveShelfSkillZip(name);
  if (!zipPath) return null;
  const rel = String(relPath || '').replace(/\\/g, '/');
  if (!rel || rel.startsWith('/') || rel.split('/').some((seg) => !seg || seg === '.' || seg === '..')) return null;
  let archive;
  try {
    archive = await openZipFile(zipPath);
    const data = await archive.read(rel);
    return data || null;
  } catch {
    return null;
  } finally {
    await archive?.close?.();
  }
}

/** 把源技能目录按原有过滤规则打包成书架 zip。 */
export async function writeShelfZipFromTree(srcDir, zipPath) {
  const tree = await walkSkillTree(srcDir);
  const entries = [];
  for (const f of tree.files) {
    const data = await fs.readFile(path.join(srcDir, ...f.rel.split('/')));
    entries.push({ name: f.rel, data });
  }
  const buffer = buildZip(entries);
  await atomicWrite(zipPath, buffer);
  return {
    files: entries.length,
    bytes: tree.bytes,
    skipped: tree.skipped.length,
    secretSkipped: tree.skipped.filter((x) => x.reason === 'secret').length,
    zipBytes: buffer.length,
    hash: sha256(buffer),
  };
}

export async function shelfZipFingerprint(zipPath) {
  const buf = await fs.readFile(zipPath);
  return sha256(buf);
}

/** 旧版书架目录（<name>/）自动迁移成 <name>.zip，原目录移入隐藏 .legacy-dirs 备查。 */
export async function migrateLegacyShelfDirs() {
  await migrateLegacyShelfRoot().catch(() => {});
  const root = shelfRoot();
  await ensureDir(root);
  let dirs = [];
  try {
    dirs = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return;
  }
  const legacyRoot = path.join(root, '.legacy-dirs');
  for (const ent of dirs) {
    if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
    const dir = path.join(root, ent.name);
    const zipPath = resolveShelfSkillZip(ent.name);
    if (!zipPath) continue;
    const hasMd = await fs.stat(path.join(dir, 'SKILL.md')).then((st) => st.isFile()).catch(() => false);
    if (!hasMd) continue;
    const zipExists = await fs.stat(zipPath).then((st) => st.isFile()).catch(() => false);
    if (!zipExists) {
      try {
        await writeShelfZipFromTree(dir, zipPath);
      } catch {
        continue;
      }
    }
    try {
      await ensureDir(legacyRoot);
      let dest = path.join(legacyRoot, ent.name);
      const ex = await fs.stat(dest).catch(() => null);
      if (ex) dest = path.join(legacyRoot, `${ent.name}-${Date.now()}`);
      await fs.rename(dir, dest).catch(async () => {
        await fs.cp(dir, dest, { recursive: true });
        await fs.rm(dir, { recursive: true, force: true });
      });
    } catch {
      // 移走失败不影响 zip 已生效；下次再试
    }
  }
}

/** 手动导入 zip 到书架：校验路径/过滤敏感与垃圾文件、要求有 SKILL.md、同名冲突可确认覆盖。 */
export async function importShelfSkillZip({ filename = '', buffer, overwrite = false } = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) return { ok: false, error: '不是有效的 zip 文件' };
  await migrateLegacyShelfDirs().catch(() => {});
  let archive;
  try {
    archive = openZipBuffer(buffer, { maxEntries: 10000, maxTotalBytes: 300 * 1024 * 1024 });
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
  if (!archive.entries.length) return { ok: false, error: 'zip 里没有文件' };
  const skipped = [];
  let files = [];
  try {
    for (const e of archive.entries) {
      const segs = e.path.split('/');
      if (segs.some((seg) => isSkippedDir(seg))) {
        skipped.push({ path: e.path, reason: 'dir' });
        continue;
      }
      const base = segs[segs.length - 1];
      if (isSecretFileName(base) || base.startsWith('.bak-')) {
        skipped.push({ path: e.path, reason: 'secret' });
        continue;
      }
      const data = archive.read(e.path);
      if (!data) continue;
      files.push({ path: e.path, data });
    }
  } catch (e) {
    return { ok: false, error: e?.message || String(e) };
  }
  if (!files.length) return { ok: false, error: 'zip 里没有可导入的文件（可能全是敏感/垃圾文件）' };

  let topFolder = '';
  if (!files.some((f) => f.path === 'SKILL.md')) {
    const roots = new Set(files.filter((f) => f.path.includes('/')).map((f) => f.path.split('/')[0]));
    if (roots.size === 1) {
      const top = [...roots][0];
      if (files.some((f) => f.path === `${top}/SKILL.md`)) {
        topFolder = top;
        files = files.map((f) => ({ ...f, path: f.path.slice(top.length + 1) }));
      }
    }
  }
  if (!files.some((f) => f.path === 'SKILL.md')) {
    return { ok: false, error: 'zip 里没有 SKILL.md（需在根目录或单个顶层文件夹内）' };
  }
  const baseName = path.basename(String(filename || '').replace(/\\/g, '/')).replace(/\.zip$/i, '');
  const rawName = topFolder || baseName;
  const name = normalizeSkillFolder(rawName);
  if (!name) return { ok: false, error: '无法确定技能名称（请用有名字的 zip 或文件夹）' };
  const zipPath = resolveShelfSkillZip(name);
  if (!zipPath) return { ok: false, error: '技能名称非法' };
  const existed = await fs.stat(zipPath).then((st) => st.isFile()).catch(() => false);
  if (existed && !overwrite) return { ok: false, conflict: true, name };
  let oldBackup = '';
  let oldRecycleName = '';
  if (existed) {
    try {
      const beforeMeta = await readShelfMeta();
      const job = await openShelfBackup('shelf-old-skill', {
        skillName: name,
        skillMeta: beforeMeta.skills?.[name] || null,
      });
      await job.addFile({ rel: `${name}.zip`, src: zipPath });
      const done = await job.finish();
      if (done) {
        oldBackup = done.backup;
        oldRecycleName = done.name;
      }
    } catch {
      // 备份失败不阻断覆盖
    }
  }
  const zipBuf = buildZip(files.map((f) => ({ name: f.path, data: f.data })));
  await atomicWrite(zipPath, zipBuf);
  const mdFile = files.find((f) => f.path === 'SKILL.md');
  const info = skillInfoFromText(mdFile ? mdFile.data.toString('utf8') : '', name);
  const meta = await readShelfMeta();
  const saved = meta.skills?.[name] || {};
  const original = info.description || '';
  const zh = saved.descriptionZh && hasCjk(saved.descriptionZh) ? saved.descriptionZh : info.descriptionZhField || original;
  meta.skills[name] = {
    ...saved,
    displayName: info.displayName || name,
    descriptionOriginal: original || saved.descriptionOriginal || '',
    descriptionZh: zh || saved.descriptionZh || '',
    category: info.categoryField || saved.category || classifySkill({ name, displayName: info.displayName || name, description: `${zh} ${original}` }),
    importedAt: new Date().toISOString(),
    source: { app: 'import', label: '手动导入' },
  };
  await writeShelfMeta(meta);
  return {
    ok: true,
    name,
    displayName: meta.skills[name].displayName,
    description: meta.skills[name].descriptionZh || original,
    files: files.length,
    bytes: files.reduce((n, f) => n + f.data.length, 0),
    skipped: skipped.length,
    zipBytes: zipBuf.length,
    overwritten: existed,
    ...(oldBackup ? { backup: oldBackup, recycleName: oldRecycleName } : {}),
  };
}

/** 从书架删除一个技能：先把 zip 收进回收站备份，再删掉并清书架元数据。 */
export async function deleteShelfSkill(nameRaw) {
  await migrateLegacyShelfDirs().catch(() => {});
  const name = String(nameRaw ?? '');
  const zipPath = resolveShelfSkillZip(name);
  if (!zipPath) return { ok: false, error: '技能名称非法' };
  const existed = await fs.stat(zipPath).then((st) => st.isFile()).catch(() => false);
  if (!existed) return { ok: false, notFound: true, error: '书架里没有这个技能' };
  const metaBefore = await readShelfMeta();
  const skillMeta = metaBefore.skills?.[name] || null;
  let backup = '';
  let recycleName = '';
  try {
    const job = await openShelfBackup('shelf-skill', { skillName: name, skillMeta });
    await job.addFile({ rel: `${name}.zip`, src: zipPath });
    const done = await job.finish();
    if (done) {
      backup = done.backup;
      recycleName = done.name;
    }
  } catch {
    // 备份失败不阻断删除
  }
  await fs.unlink(zipPath);
  if (metaBefore.skills?.[name]) {
    delete metaBefore.skills[name];
    await writeShelfMeta(metaBefore);
  }
  log.info(`已从书架删除技能：${name}${recycleName ? `（进回收站 ${recycleName}）` : ''}`);
  return { ok: true, name, backup, recycleName };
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

/** 书架上的全部技能（统一为 <name>.zip 包；旧目录会自动迁移成 zip）。 */
export async function scanShelf() {
  const root = shelfRoot();
  await ensureDir(root);
  await migrateLegacyShelfDirs();
  const meta = await readShelfMeta();
  let list = [];
  try {
    list = await fs.readdir(root, { withFileTypes: true });
  } catch {
    list = [];
  }
  const skills = [];
  const seen = new Set();
  for (const ent of list) {
    if (ent.name.startsWith('.')) continue;
    if (ent.isFile() && /\.zip$/i.test(ent.name)) {
      const name = ent.name.replace(/\.zip$/i, '');
      if (!resolveShelfSkillZip(name) || seen.has(name)) continue;
      let archive;
      try {
        archive = await openZipFile(path.join(root, ent.name));
        const mdBuf = await archive.read('SKILL.md');
        if (!mdBuf) continue;
        const text = mdBuf.length > MAX_SKILL_MD_BYTES ? mdBuf.subarray(0, MAX_SKILL_MD_BYTES).toString('utf8') : mdBuf.toString('utf8');
        const info = skillInfoFromText(text, name);
        const saved = meta.skills?.[name] || {};
        const original = info.description || saved.descriptionOriginal || '';
        let zh = '';
        if (saved.descriptionZh && hasCjk(saved.descriptionZh)) zh = saved.descriptionZh;
        if (!zh && info.descriptionZhField) zh = info.descriptionZhField;
        if (!zh && hasCjk(original)) zh = original;
        if (!zh) zh = original;
        const filesCount = archive.entries.length;
        const bytes = archive.entries.reduce((n, e) => n + (Number(e.size) || 0), 0);
        const category =
          String(saved.category || '').trim() ||
          info.categoryField ||
          classifySkill({ name, displayName: info.displayName || saved.displayName || name, description: `${zh} ${original}` });
        seen.add(name);
        skills.push({
          name,
          archive: ent.name,
          displayName: info.displayName || saved.displayName || name,
          description: zh,
          descriptionOriginal: original,
          displayNameOriginal: info.displayName || name,
          category,
          files: filesCount,
          bytes,
          addedAt: saved.importedAt || null,
          source: saved.source || null,
        });
      } catch {
        // 损坏的 zip 跳过
      } finally {
        await archive?.close?.();
      }
      continue;
    }
    if (ent.isDirectory()) {
      const name = ent.name;
      if (seen.has(name)) continue;
      const abs = path.join(root, name);
      const info = await readSkillInfo(abs);
      if (!info) continue;
      const measured = await walkSkillTree(abs);
      const saved = meta.skills?.[name] || {};
      const original = info.description || saved.descriptionOriginal || '';
      let zh = '';
      if (saved.descriptionZh && hasCjk(saved.descriptionZh)) zh = saved.descriptionZh;
      if (!zh && info.descriptionZhField) zh = info.descriptionZhField;
      if (!zh && hasCjk(original)) zh = original;
      if (!zh) zh = original;
      const category =
        String(saved.category || '').trim() ||
        info.categoryField ||
        classifySkill({ name, displayName: info.displayName || saved.displayName || name, description: `${zh} ${original}` });
      seen.add(name);
      skills.push({
        name,
        displayName: info.displayName || saved.displayName || name,
        description: zh,
        descriptionOriginal: original,
        displayNameOriginal: info.displayName || name,
        category,
        files: measured.files.length,
        bytes: measured.bytes,
        addedAt: saved.importedAt || null,
        source: saved.source || null,
      });
    }
  }
  skills.sort((a, b) => a.displayName.localeCompare(b.displayName, 'zh-CN'));
  return skills;
}

export async function shelfSkillFiles(dir) {
  return walkSkillTree(dir);
}
