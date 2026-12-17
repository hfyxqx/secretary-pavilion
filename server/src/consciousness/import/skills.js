import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { readFileIfExists } from '../../util.js';
import { normalizeSkillFolder, readSkillInfo, walkSkillTree } from '../../skills/shelf.js';
import { resolveChineseDescriptions } from '../../skills/describe.js';

function samePath(a, b) {
  const na = path.resolve(String(a || ''));
  const nb = path.resolve(String(b || ''));
  return process.platform === 'win32' ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

function isInside(child, parent) {
  const rel = path.relative(path.resolve(parent), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

async function isDir(p) {
  return Boolean((await fs.stat(p).catch(() => null))?.isDirectory());
}

async function candidateStateDirs(folder) {
  const out = [];
  const push = async (dir) => {
    if (!dir) return;
    const abs = path.resolve(dir);
    if (out.some((x) => samePath(x, abs))) return;
    if ((await isDir(path.join(abs, 'skills'))) || (await fs.stat(path.join(abs, 'openclaw.json')).catch(() => null))) out.push(abs);
  };
  await push(process.env.OPENCLAW_STATE_DIR);
  for (const name of ['.openclaw', '.clawdbot', '.moltbot']) await push(path.join(os.homedir(), name));
  let cur = path.resolve(folder);
  for (let i = 0; i < 4; i += 1) {
    await push(cur);
    const up = path.dirname(cur);
    if (up === cur) break;
    cur = up;
  }
  return out;
}

async function findStateFor(folder, agentId) {
  for (const dir of await candidateStateDirs(folder)) {
    const text = await readFileIfExists(path.join(dir, 'openclaw.json'));
    let cfg = null;
    try {
      if (text) cfg = JSON.parse(text);
    } catch {
      cfg = null;
    }
    const entry = cfg?.agents?.entries?.[agentId];
    const inside = isInside(folder, dir);
    const matched = Boolean(entry?.workspace) && samePath(entry.workspace, folder);
    if (inside || matched) return { dir, entry };
  }
  return null;
}

/** skills/ 下的一层技能目录（直接含 SKILL.md 的目录或符号链接）。 */
async function listSkillDirs(skillsDir) {
  let entries = [];
  try {
    entries = await fs.readdir(skillsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const ent of entries) {
    if (ent.name.startsWith('.')) continue;
    if (!ent.isDirectory() && !ent.isSymbolicLink()) continue;
    const dir = path.join(skillsDir, ent.name);
    const md = await fs.stat(path.join(dir, 'SKILL.md')).catch(() => null);
    if (md?.isFile()) out.push(dir);
  }
  out.sort((a, b) => a.localeCompare(b));
  return out;
}

const HOST_SIGNALS = [
  { key: 'host-cli', re: /\bopenclaw\s+[a-z][a-z0-9-]*\b/i },
  { key: 'host-config', re: /\bopenclaw\.json\b/i },
  { key: 'host-config', re: /\b(?:agents|plugins)\.entries\b|\bchannels\.[a-z][\w-]*\b|\btools\.(?:deny|elevated|allow)\b/i },
  { key: 'host-tools', re: /\b(?:wiki|qqbot)_[a-z][a-z0-9_]*\b/i },
  { key: 'host-channel', re: /\bopenclaw-weixin\b/i },
];

const AGENT_ONLY_REASON = {
  plugin: 'OpenClaw 插件自带技能，依赖该软件的工具/机制，别家 agent 软件用不了',
  'host-cli': '技能内容依赖 OpenClaw 命令或宿主概念',
  'host-config': '技能内容依赖 OpenClaw 配置项（openclaw.json / entries / channels / tools）',
  'host-tools': '技能依赖 OpenClaw 内置工具（wiki_* / qqbot_*）',
  'host-channel': '技能绑定 OpenClaw 渠道（openclaw-weixin）',
};

/**
 * 判断一个来源技能是否「agent 专用」：
 * - OpenClaw 的 plugin-skills 整类视为插件自带、专用；
 * - 正文出现强宿主特征（命令行、openclaw.json、配置项、内置工具、渠道 id）视为专用；
 * - 仅在说明文字里泛泛指到 OpenClaw（比如列出宿主名称）或只有 ClawHub 打包元数据（emoji/homepage）不算。
 */
function detectAgentOnly({ origin, info }) {
  if (origin === 'plugin') return { agentOnly: true, reason: AGENT_ONLY_REASON.plugin };
  const text = String(info?.rawText || '');
  for (const sig of HOST_SIGNALS) {
    if (sig.re.test(text)) return { agentOnly: true, reason: AGENT_ONLY_REASON[sig.key] };
  }
  return { agentOnly: false, reason: '' };
}

/**
 * 扫描迁移来源里「智能体启用的 skill」：
 * - 有 OpenClaw 配置时按 agents.entries.<agent>.skills 启用清单解析（目录名或 frontmatter name 都能对上）；
 * - 没有清单时退回「已安装的全部」：工作区 skills/ + OpenClaw 的 skills/、plugin-skills/。
 * 返回 { skills, unresolved }；skills 已带解析好的书架目录名与中文描述，以及 agentOnly/reason 标记。
 */
export async function scanSourceSkills({ root, agent } = {}) {
  const folder = path.resolve(String(root || ''));
  const agentId = String(agent || 'main') || 'main';
  const state = await findStateFor(folder, agentId);
  const hasEnabledList = Array.isArray(state?.entry?.skills);
  const enabledNames = hasEnabledList ? state.entry.skills.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim()) : [];

  const candidates = [];
  const seenDirs = new Set();
  const addDirs = async (dir, origin) => {
    for (const d of await listSkillDirs(dir)) {
      const real = await fs.realpath(d).catch(() => path.resolve(d));
      if (seenDirs.has(real)) continue;
      const info = await readSkillInfo(d);
      if (!info) continue;
      seenDirs.add(real);
      candidates.push({ srcDir: real, origin, sourceFolder: path.basename(d), info });
    }
  };
  await addDirs(path.join(folder, 'skills'), 'workspace');
  if (state) {
    await addDirs(path.join(state.dir, 'skills'), 'openclaw');
    await addDirs(path.join(state.dir, 'plugin-skills'), 'plugin');
  }

  const picked = [];
  const unresolved = [];
  if (hasEnabledList) {
    const used = new Set();
    for (const name of enabledNames) {
      const lower = name.toLowerCase();
      const hit =
        candidates.find((c) => c.sourceFolder === name) ||
        candidates.find((c) => c.info.displayName === name) ||
        candidates.find((c) => c.info.displayName.toLowerCase() === lower || c.sourceFolder.toLowerCase() === lower);
      if (!hit) {
        unresolved.push(name);
        continue;
      }
      if (used.has(hit.srcDir)) continue;
      used.add(hit.srcDir);
      picked.push(hit);
    }
  } else {
    picked.push(...candidates);
  }

  const usedNames = new Set();
  const records = [];
  for (const p of picked) {
    const base = normalizeSkillFolder(p.info.displayName) || normalizeSkillFolder(p.sourceFolder) || 'skill';
    let folderName = base;
    let n = 2;
    while (usedNames.has(folderName.toLowerCase())) folderName = `${base}-${n++}`;
    usedNames.add(folderName.toLowerCase());
    const flag = detectAgentOnly({ origin: p.origin, info: p.info });
    records.push({
      srcDir: p.srcDir,
      origin: p.origin,
      sourceFolder: p.sourceFolder,
      folder: folderName,
      displayName: p.info.displayName,
      description: p.info.description,
      descriptionZhField: p.info.descriptionZhField,
      agentOnly: flag.agentOnly,
      agentOnlyReason: flag.reason,
    });
  }

  records.sort((a, b) => a.displayName.localeCompare(b.displayName, 'zh-CN'));
  for (const r of records) {
    const tree = await walkSkillTree(r.srcDir);
    r.files = tree.files.length;
    r.bytes = tree.bytes;
    r.skipped = tree.skipped.length;
  }

  const resolved = await resolveChineseDescriptions(
    records.map((r) => ({ key: r.folder, description: r.description, descriptionZh: r.descriptionZhField })),
  );
  for (const r of records) {
    const z = resolved.get(r.folder);
    r.descriptionZh = z?.zh || r.description || '';
    r.descriptionOriginal = r.description || '';
    r.translated = Boolean(z?.translated);
  }

  return { skills: records, unresolved, stateDir: state?.dir || '' };
}

async function listSkillDirsDepth(skillsDir, depth) {
  const out = [];
  const direct = await listSkillDirs(skillsDir);
  out.push(...direct);
  if (depth >= 2) {
    let entries = [];
    try {
      entries = await fs.readdir(skillsDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
      const category = path.join(skillsDir, ent.name);
      if (direct.includes(category)) continue;
      out.push(...(await listSkillDirs(category)));
    }
  }
  return out;
}

async function finalizeSkillRecords(picked, unresolved) {
  const usedNames = new Set();
  const records = [];
  for (const p of picked) {
    const base = normalizeSkillFolder(p.info.displayName) || normalizeSkillFolder(p.sourceFolder) || 'skill';
    let folderName = base;
    let n = 2;
    while (usedNames.has(folderName.toLowerCase())) folderName = `${base}-${n++}`;
    usedNames.add(folderName.toLowerCase());
    const flag = detectAgentOnly({ origin: p.origin, info: p.info });
    records.push({
      srcDir: p.srcDir,
      origin: p.origin,
      originLabel: p.originLabel || '',
      sourceFolder: p.sourceFolder,
      folder: folderName,
      displayName: p.info.displayName,
      description: p.info.description,
      descriptionZhField: p.info.descriptionZhField,
      agentOnly: flag.agentOnly,
      agentOnlyReason: flag.reason,
    });
  }
  records.sort((a, b) => a.displayName.localeCompare(b.displayName, 'zh-CN'));
  for (const r of records) {
    const tree = await walkSkillTree(r.srcDir);
    r.files = tree.files.length;
    r.bytes = tree.bytes;
    r.skipped = tree.skipped.length;
  }
  const resolved = await resolveChineseDescriptions(
    records.map((r) => ({ key: r.folder, description: r.description, descriptionZh: r.descriptionZhField })),
  );
  for (const r of records) {
    const z = resolved.get(r.folder);
    r.descriptionZh = z?.zh || r.description || '';
    r.descriptionOriginal = r.description || '';
    r.translated = Boolean(z?.translated);
  }
  return { skills: records, unresolved };
}

/** 通用来源技能扫描：OpenClaw 沿用启用清单；其余按适配器声明的目录（depth 1/2）与跳过的内置名。 */
export async function scanSkillSpec(spec) {
  if (!spec) return { skills: [], unresolved: [] };
  if (spec.kind === 'openclaw') {
    const out = await scanSourceSkills({ root: spec.root, agent: spec.agent });
    return { skills: out.skills, unresolved: out.unresolved };
  }
  const skip = new Set((spec.skipNames || []).map((s) => String(s).toLowerCase()));
  const picked = [];
  const seen = new Set();
  for (const d of spec.dirs || []) {
    if (!d?.dir) continue;
    const dirs = await listSkillDirsDepth(d.dir, d.depth || 1);
    for (const abs of dirs) {
      const real = await fs.realpath(abs).catch(() => path.resolve(abs));
      if (seen.has(real)) continue;
      const info = await readSkillInfo(abs);
      if (!info) continue;
      const base = path.basename(abs);
      if (skip.has(base.toLowerCase()) || skip.has(String(info.displayName || '').toLowerCase())) continue;
      seen.add(real);
      picked.push({
        srcDir: real,
        origin: 'spec',
        originLabel: `${spec.originPrefix || 'skills/'}${base}/`,
        sourceFolder: base,
        info,
      });
    }
  }
  return finalizeSkillRecords(picked, []);
}
