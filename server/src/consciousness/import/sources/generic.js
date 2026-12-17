import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';

const MAX_DIRS = 500;
const MAX_FILES = 8;
const HEAVY = new Set([
  'node_modules',
  '.git',
  'cache',
  'caches',
  'logs',
  'log',
  'sessions',
  'session',
  'backups',
  'backup',
  'extensions',
  'plugins',
  'plugin-cache',
  'blob_storage',
  'code cache',
  'gpucache',
  'temp',
  'tmp',
  'dist',
  'build',
  'releases',
]);
const AGENT_MARKERS = ['SOUL.md', 'IDENTITY.md'];
const PREFERENCE_FILE =
  /(^|[-_.])(agents?|claude|gemini|user[-_]?profile|user[-_]?preferences?|preferences?|instructions?|rules?|persona|system[-_]?prompt|prompts?|assistant|context|profile)(\.(md|mdc|txt))$/i;
const GENERIC_HEADINGS =
  /^(agents?|claude|gemini|soul|identity|memory|user|rules?|preferences?|instructions?|workspace|agent|default|main|系统|规则|记忆|偏好|说明)$/i;
const SPECIAL_PREF_DIRS = new Set(['config', 'configs', 'settings', 'rules', 'prompts', 'preferences', 'profile', 'profiles', 'user']);

let cache = { key: '', at: 0, sources: [], residuals: [] };

const EXE_FILE = /\.(exe|appimage|app|desktop)$/i;

function normName(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
}

/** 根目录/ bin 下的可执行文件：便携软件常把 exe 放在自己的目录里。 */
function hasLocalExecutable(root) {
  if (fileNames(root).some((n) => EXE_FILE.test(n))) return true;
  for (const name of dirNames(root)) {
    if (/^(bin|app|application)$/i.test(name) && fileNames(path.join(root, name)).some((n) => EXE_FILE.test(n))) return true;
  }
  return false;
}

/** 一次性把 PATH 命令和常见安装目录建成索引，避免每个候选根重复扫盘。 */
function buildEvidenceIndex(env, home) {
  const pathNames = new Set();
  const dirs = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const name of fileNames(dir)) {
      const parsed = path.parse(name);
      const normalized = normName(parsed.name || name);
      if (normalized) pathNames.add(normalized);
    }
  }
  const installNames = new Set();
  const bases = [
    env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs'),
    env.ProgramFiles,
    env['ProgramFiles(x86)'],
    path.join(home, 'Applications'),
    '/Applications',
  ].filter(Boolean);
  for (const base of bases) {
    for (const name of dirNames(base)) {
      const normalized = normName(name);
      if (normalized) installNames.add(normalized);
    }
  }
  return { pathNames, installNames };
}

/** 顺藤摸瓜判断“真的装了”：本地可执行文件、PATH 命令、常见安装目录。 */
function hasInstallEvidence(root, label, index) {
  if (hasLocalExecutable(root)) return true;
  const targets = [normName(label), normName(path.basename(root))].filter(Boolean);
  return targets.some((t) => index.pathNames.has(t) || index.installNames.has(t));
}

function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function dirNames(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && !e.name.startsWith('.bak-'))
      .map((e) => e.name);
  } catch {
    return [];
  }
}

function fileNames(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile()).map((e) => e.name);
  } catch {
    return [];
  }
}

function isAgentWorkspace(dir) {
  const files = new Set(fileNames(dir).map((n) => n.toLowerCase()));
  if (['soul.md', 'identity.md', 'persona.md'].some((f) => files.has(f))) return true;
  if ((files.has('agents.md') || files.has('agent.md')) && (files.has('memory.md') || files.has('user.md'))) return true;
  if (files.has('bot.json') && (files.has('agents.md') || files.has('soul.md'))) return true;
  // agents/<id>/ 下即使只有 AGENTS.md，也按智能体工作区处理
  const parent = path.basename(path.dirname(dir)).toLowerCase();
  if (/^(agents?|bots?|profiles?|workspaces?|instances?)$/.test(parent)) {
    if (['agents.md', 'agent.md', 'persona.md', 'prompt.md', 'system_prompt.md'].some((f) => files.has(f))) return true;
  }
  return false;
}

/** 未知软件可能用小写或非标准核心文档名；导入时映射到秘书阁的核心文档。 */
function coreMapFor(folder) {
  const files = new Map(fileNames(folder).map((n) => [n.toLowerCase(), n]));
  const mapping = {
    'soul.md': { to: 'SOUL.md' },
    'persona.md': { to: 'SOUL.md' },
    'identity.md': { to: 'SOUL.md', merge: true },
    'agents.md': { to: 'AGENTS.md' },
    'agent.md': { to: 'AGENTS.md' },
    'user.md': { to: 'USER.md' },
    'memory.md': { to: 'MEMORY.md' },
    'dreams.md': { to: 'DREAMS.md' },
  };
  const out = [];
  for (const [lower, def] of Object.entries(mapping)) {
    const actual = files.get(lower);
    if (actual && actual !== def.to) out.push({ from: actual, to: def.to, ...(def.merge ? { merge: true } : {}) });
  }
  return out;
}

function humanize(name) {
  const raw = String(name || '')
    .replace(/^\./, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/[-_]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!raw) return 'Unknown';
  return raw.replace(/\b[a-z]/g, (c) => c.toUpperCase()).slice(0, 60);
}

function readName(dir) {
  const files = new Map(fileNames(dir).map((n) => [n.toLowerCase(), n]));
  const jsonFiles = ['bot.json', 'agent.json', 'identity.json', 'config.json', 'app.json'];
  for (const name of jsonFiles) {
    const actual = files.get(name);
    if (!actual) continue;
    const file = path.join(dir, actual);
    try {
      if (fs.statSync(file).size > 64 * 1024) continue;
      const obj = JSON.parse(fs.readFileSync(file, 'utf8'));
      const candidates = [obj?.name, obj?.displayName, obj?.identity?.name, obj?.agent?.name, obj?.profile?.name];
      for (const value of candidates) {
        const text = String(value || '').trim();
        if (text && text.length <= 120 && !text.startsWith('(')) return text;
      }
    } catch {
      // continue
    }
  }
  // 未知软件常用 config.yaml / settings.yaml 存名字
  for (const name of ['config.yaml', 'config.yml', 'settings.yaml', 'settings.yml']) {
    const actual = files.get(name);
    if (!actual) continue;
    try {
      const head = fs.readFileSync(path.join(dir, actual), 'utf8').slice(0, 8 * 1024);
      const m = /^\s*(?:display_?name|name)\s*:\s*["']?([^"'\n#]+)/im.exec(head);
      const text = m?.[1]?.trim();
      if (text && text.length <= 120 && !text.startsWith('(')) return text;
    } catch {
      // continue
    }
  }
  for (const name of ['SOUL.md', 'PERSONA.md', 'IDENTITY.md', 'AGENTS.md', 'CLAUDE.md', 'USER.md']) {
    const actual = files.get(name.toLowerCase());
    if (!actual) continue;
    const file = path.join(dir, actual);
    try {
      if (!fs.statSync(file).isFile()) continue;
      const head = fs.readFileSync(file, 'utf8').split(/\r?\n/).slice(0, 30).join('\n');
      const fm = /^\s*name\s*:\s*(.+)$/im.exec(head);
      if (fm?.[1]?.trim()) return fm[1].trim().replace(/^["']|["']$/g, '').slice(0, 120);
      const heading = /^#\s+(.+)$/m.exec(head);
      const title = heading?.[1]?.trim();
      if (
        title &&
        !GENERIC_HEADINGS.test(title) &&
        !/\.(md|mdc|txt)$/i.test(title) &&
        !/^[A-Za-z0-9._-]+\.(md|mdc|txt)(\b|\s*[-—–])/i.test(title)
      ) {
        return title.replace(/\s+[-—–]\s+who you are.*$/i, '').slice(0, 120);
      }
    } catch {
      // continue
    }
  }
  return humanize(path.basename(dir));
}

function skillSpecFor(folder) {
  return {
    kind: 'dirs',
    dirs: [
      { dir: path.join(folder, 'skills'), depth: 2 },
      { dir: path.join(folder, '.agents', 'skills'), depth: 1 },
      { dir: path.join(folder, '.claude', 'skills'), depth: 1 },
    ],
    skipNames: [],
    originPrefix: 'skills/',
  };
}

/**
 * 注意：不把“只有 skills/ 目录”的目录自动判为软件——大量应用资源/插件目录都带技能，
 * 会产生 Agents、Resources 这类误报。未知软件需要至少一个核心文档或偏好文件才纳入。
 */

/** 从候选根开始找未知的智能体工作区：含 SOUL/IDENTITY，或 AGENTS+MEMORY/USER，或 bot.json+AGENTS。 */
function findAgentWorkspaces(root) {
  const found = [];
  const seen = new Set();
  const queue = [{ dir: root, depth: 0 }];
  let visited = 0;
  while (queue.length && visited < MAX_DIRS && found.length < 24) {
    const { dir, depth } = queue.shift();
    let real;
    try {
      real = fs.realpathSync(dir);
    } catch {
      continue;
    }
    if (seen.has(real)) continue;
    seen.add(real);
    visited += 1;
    if (isAgentWorkspace(dir)) found.push(dir);
    if (depth >= 3) continue;
    for (const name of dirNames(dir)) {
      if (HEAVY.has(name.toLowerCase())) continue;
      queue.push({ dir: path.join(dir, name), depth: depth + 1 });
    }
  }
  return found;
}

/** 未知软件的个人偏好文件：常见提示词文件名 / memory 目录下的 md。 */
function findPreferenceFiles(root) {
  const files = [];
  const seen = new Set();
  const queue = [{ dir: root, depth: 0 }];
  let visited = 0;
  while (queue.length && visited < MAX_DIRS && files.length < MAX_FILES) {
    const { dir, depth } = queue.shift();
    visited += 1;
    const base = path.basename(dir).toLowerCase();
    const names = fileNames(dir);
    for (const name of names) {
      if (files.length >= MAX_FILES) break;
      const lower = name.toLowerCase();
      const isMd = /\.(md|mdc|txt)$/i.test(name);
      if (!isMd || lower === 'readme.md' || lower === 'skill.md') continue;
      const memoryLike = (base === 'memory' || base === 'memories') && /\.md$/i.test(name);
      const named = PREFERENCE_FILE.test(name);
      if (!named && !memoryLike) continue;
      // 越深的文件越容易只是应用运行产物：只接受浅层命名偏好文件、memory 目录、专用配置目录。
      const allowed =
        memoryLike
          ? depth <= 2
          : depth <= 1 || (depth === 2 && SPECIAL_PREF_DIRS.has(base));
      if (!allowed) continue;
      const full = path.join(dir, name);
      let real;
      try {
        real = fs.realpathSync(full);
      } catch {
        continue;
      }
      if (seen.has(real)) continue;
      seen.add(real);
      files.push(full);
    }
    if (depth >= 3) continue;
    for (const name of dirNames(dir)) {
      if (HEAVY.has(name.toLowerCase())) continue;
      queue.push({ dir: path.join(dir, name), depth: depth + 1 });
    }
  }
  return files;
}

function candidateRoots(home, env) {
  // configLike=true 表示系统/配置文件落点（点目录、AppData、.config）；
  // home 顶层普通目录只在发现“明确智能体工作区”时才纳入，避免把项目仓库当软件。
  const roots = new Map();
  const add = (p, configLike) => {
    if (!p) return;
    roots.set(p, Boolean(roots.get(p) || configLike));
  };
  const addChildren = (base, configLike, depth = 1) => {
    if (!base || !isDir(base)) return;
    for (const name of dirNames(base)) {
      if (HEAVY.has(name.toLowerCase())) continue;
      const full = path.join(base, name);
      if (depth > 1) {
        for (const sub of dirNames(full)) {
          if (HEAVY.has(sub.toLowerCase())) continue;
          add(path.join(full, sub), configLike);
        }
      } else {
        add(full, configLike);
      }
    }
  };
  // home 下的点目录（未知 agent 最常见的落点）
  for (const name of dirNames(home)) {
    if (name.startsWith('.')) add(path.join(home, name), true);
  }
  // Windows / macOS / Linux 常见配置根
  if (env.APPDATA) addChildren(env.APPDATA, true);
  if (env.LOCALAPPDATA) addChildren(env.LOCALAPPDATA, true);
  if (env.LOCALAPPDATA) addChildren(path.join(env.LOCALAPPDATA, 'Programs'), true, 2);
  addChildren(path.join(home, '.config'), true);
  addChildren(path.join(home, 'Library', 'Application Support'), true);
  // 顶层 home 普通目录：只接受明确的智能体工作区（见 discover）
  for (const name of dirNames(home)) {
    if (!name.startsWith('.')) add(path.join(home, name), false);
  }
  // PATH 里的非系统目录：未知软件可能直接装在自定义盘符，提示词就在安装目录旁
  const pathEnv = env.PATH || env.Path || '';
  for (const dir of String(pathEnv).split(path.delimiter)) {
    if (!dir || !isDir(dir)) continue;
    if (/[\\/](windows|system32|winsxs|nodejs|git|python)[\\/]/i.test(`${dir}/`)) continue;
    if (/program files/i.test(dir)) continue;
    add(dir, true);
  }
  return [...roots.entries()].map(([root, configLike]) => ({ root, configLike }));
}

function coveredByAny(p, excludeRoots) {
  const real = (() => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  })();
  for (const root of excludeRoots) {
    const rel = path.relative(root, real);
    if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) return true;
  }
  return false;
}

/**
 * 通用未知来源发现：不依赖具体软件名，按目录结构与提示词文件特征识别。
 * 已知适配器跑完后调用；excludeRoots 用来避免和已知来源重复。
 */
export function discover({ home = os.homedir(), env = process.env, excludeRoots = [] } = {}) {
  const excluded = excludeRoots.map((p) => path.resolve(p));
  const key = `${home}\0${env.APPDATA || ''}\0${env.LOCALAPPDATA || ''}\0${env.PATH || env.Path || ''}\0${JSON.stringify(excluded)}`;
  if (cache.key === key && Date.now() - cache.at < 8000) return { sources: cache.sources, residuals: cache.residuals };
  const sources = [];
  const residuals = [];
  const seen = new Set();
  const evidenceIndex = buildEvidenceIndex(env, home);
  for (const { root, configLike } of candidateRoots(home, env)) {
    if (coveredByAny(root, excluded)) continue;
    let realRoot;
    try {
      realRoot = fs.realpathSync(root);
    } catch {
      continue;
    }
    if (seen.has(realRoot)) continue;
    seen.add(realRoot);
    const short = crypto.createHash('sha1').update(realRoot).digest('hex').slice(0, 10);
    const softwareLabel = humanize(path.basename(root));
    const agents = findAgentWorkspaces(root);
    const preferenceFiles = agents.length ? [] : findPreferenceFiles(root);
    const evidence = hasInstallEvidence(root, softwareLabel, evidenceIndex);
    if ((agents.length || preferenceFiles.length) && !evidence) {
      residuals.push({ label: softwareLabel, root, kind: agents.length ? 'agent' : 'preference', reason: 'no-install-evidence' });
      continue;
    }
    if (agents.length) {
      agents.forEach((folder, index) => {
        let agentName = readName(folder);
        if (GENERIC_HEADINGS.test(agentName) || /\.(md|mdc|txt)$/i.test(agentName)) agentName = softwareLabel;
        sources.push({
          id: `generic:${short}:${index}`,
          app: `generic:${short}`,
          kind: 'agent',
          label: softwareLabel,
          name: agentName,
          agentId: path.basename(folder) || String(index),
          folder,
          root,
          files: [],
          coreMap: coreMapFor(folder),
          hasCoreDocs: true,
          skillSpec: skillSpecFor(folder),
        });
      });
      continue;
    }
    if (!configLike) continue; // 普通项目目录只有明确智能体工作区才认，偏好文件不认
    const files = preferenceFiles;
    if (files.length) {
      sources.push({
        id: `generic:${short}`,
        app: `generic:${short}`,
        kind: 'preference',
        label: softwareLabel,
        name: `${softwareLabel} 个人偏好`,
        agentId: '',
        folder: '',
        root,
        files,
        coreMap: [],
        hasCoreDocs: true,
        skillSpec: skillSpecFor(root),
      });
    }
  }
  cache = { key, at: Date.now(), sources, residuals };
  return { sources, residuals };
}
