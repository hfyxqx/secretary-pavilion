import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { promises as fsp } from 'node:fs';

const MAX_FILES = 8;

async function isFile(p) {
  return Boolean((await fsp.stat(p).catch(() => null))?.isFile());
}

async function isDir(p) {
  return Boolean((await fsp.stat(p).catch(() => null))?.isDirectory());
}

/** 只认“真实安装”而不认卸载残留：PATH 里能找到命令，或存在安装目录，或找到了真实偏好文件。 */
function commandExists(name) {
  const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32'
    ? `${process.env.PATHEXT || '.EXE;.CMD;.BAT;.COM'};`.split(';').filter(Boolean).concat([''])
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      try {
        if (fs.statSync(path.join(dir, `${name}${ext}`)).isFile()) return true;
      } catch {
        // continue
      }
    }
  }
  return false;
}

function apps(home) {
  return [
    {
      app: 'trae',
      label: 'Trae',
      reportNoFiles: true,
      commands: ['traecli', 'trae'],
      roots: [path.join(home, '.trae-cn'), path.join(home, '.trae')],
      files: [path.join(home, '.trae-cn', 'memory', 'user_profile.md'), path.join(home, '.trae', 'memory', 'user_profile.md')],
      memoryDirs: [],
      skillDirs: [path.join(home, '.trae', 'skills'), path.join(home, '.trae-cn', 'skills')],
    },
    {
      app: 'qoder',
      label: 'Qoder',
      reportNoFiles: true,
      commands: ['qoder', 'qoder-cn'],
      roots: [path.join(home, '.qoder'), path.join(home, '.qoder-cn')],
      files: [],
      memoryDirs: [path.join(home, '.qoder-cn', 'memory'), path.join(home, '.qoder', 'memory')],
      skillDirs: [path.join(home, '.qoder', 'skills'), path.join(home, '.qoder-cn', 'skills')],
    },
    {
      app: 'zcode',
      label: 'ZCode',
      reportNoFiles: true,
      commands: ['zcode'],
      roots: [path.join(home, '.zcode')],
      files: [path.join(home, '.zcode', 'AGENTS.md')],
      memoryDirs: [],
      skillDirs: [path.join(home, '.zcode', 'skills')],
    },
    {
      app: 'pi',
      label: 'Pi',
      reportNoFiles: true,
      commands: ['pi'],
      roots: [path.join(home, '.pi')],
      files: [path.join(home, '.pi', 'AGENTS.md'), path.join(home, '.pi', 'agent', 'AGENTS.md')],
      memoryDirs: [],
      skillDirs: [path.join(home, '.pi', 'skills')],
    },
    {
      app: 'oh-my-pi',
      label: 'Oh My Pi',
      reportNoFiles: true,
      commands: ['omp'],
      roots: [path.join(home, '.omp')],
      files: [path.join(home, '.omp', 'AGENTS.md'), path.join(home, '.omp', 'agent', 'AGENTS.md')],
      memoryDirs: [],
      skillDirs: [path.join(home, '.omp', 'skills'), path.join(home, '.omp', 'agent', 'skills')],
    },
    {
      app: 'claude-code',
      label: 'Claude Code',
      commands: ['claude'],
      roots: [path.join(home, '.claude')],
      files: [path.join(home, '.claude', 'CLAUDE.md')],
      memoryDirs: [],
      skillDirs: [path.join(home, '.claude', 'skills')],
    },
    {
      app: 'codex',
      label: 'Codex',
      commands: ['codex'],
      roots: [path.join(home, '.codex')],
      files: [path.join(home, '.codex', 'AGENTS.md'), path.join(home, '.codex', 'instructions.md')],
      memoryDirs: [],
      skillDirs: [path.join(home, '.codex', 'skills')],
    },
    {
      app: 'gemini-cli',
      label: 'Gemini CLI',
      commands: ['gemini'],
      roots: [path.join(home, '.gemini')],
      files: [path.join(home, '.gemini', 'GEMINI.md')],
      memoryDirs: [],
      skillDirs: [path.join(home, '.gemini', 'skills')],
    },
    {
      app: 'opencode',
      label: 'OpenCode',
      commands: ['opencode'],
      roots: [path.join(home, '.config', 'opencode')],
      files: [path.join(home, '.config', 'opencode', 'AGENTS.md')],
      memoryDirs: [],
      skillDirs: [path.join(home, '.config', 'opencode', 'skills')],
    },
  ];
}

async function collectFiles(definition) {
  const files = [];
  for (const file of definition.files || []) {
    if (await isFile(file)) files.push(file);
  }
  for (const dir of definition.memoryDirs || []) {
    let entries = [];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    const mds = entries
      .filter((e) => e.isFile() && /\.md$/i.test(e.name))
      .map((e) => path.join(dir, e.name))
      .sort((a, b) => {
        const am = /MEMORY\.md$/i.test(a) ? 0 : 1;
        const bm = /MEMORY\.md$/i.test(b) ? 0 : 1;
        return am - bm || a.localeCompare(b);
      });
    for (const md of mds) {
      if (files.length >= MAX_FILES) break;
      if (!files.includes(md)) files.push(md);
    }
  }
  return files.slice(0, MAX_FILES);
}

async function firstExistingRoot(definition) {
  for (const root of definition.roots || []) {
    if (await isDir(root)) return root;
  }
  return (definition.roots || [])[0] || '';
}

function hasInstallEvidence(definition, files) {
  if (files.length) return true;
  if ((definition.commands || []).some((c) => commandExists(c))) return true;
  return false;
}

function toSource(definition, root, files, home) {
  return {
    id: definition.app,
    app: definition.app,
    kind: 'preference',
    label: definition.label,
    name: `${definition.label} 个人偏好`,
    agentId: '',
    folder: '',
    root,
    files,
    coreMap: [],
    hasCoreDocs: true,
    skillSpec: {
      kind: 'dirs',
      dirs: (definition.skillDirs || []).map((dir) => ({ dir, depth: 1 })),
      skipNames: [],
      originPrefix: `~/${path.relative(home, path.dirname(definition.skillDirs?.[0] || home))}/skills/`,
    },
  };
}

/** 只返回“有可导入个人偏好文件”的来源（导入计划用）。 */
export async function detect(home = os.homedir()) {
  const found = [];
  for (const definition of apps(home)) {
    const files = await collectFiles(definition);
    if (!files.length) continue;
    const root = await firstExistingRoot(definition);
    found.push(toSource(definition, root, files, home));
  }
  return found;
}

/** 软件级扫描：列已安装的软件；没找到偏好文件的也列出（status=no-files），供自定义路径。 */
export async function detectSoftware(home = os.homedir()) {
  const out = [];
  for (const definition of apps(home)) {
    const files = await collectFiles(definition);
    const root = await firstExistingRoot(definition);
    // 纯未知环境里不能因为“这台机器 PATH 里有某个命令”就凭空列出不存在于该 home 的软件；
    // 至少要有真实配置根或偏好文件。
    if (!files.length && !(root && (await isDir(root)))) continue;
    if (!hasInstallEvidence(definition, files)) continue;
    // 卸载残留（只剩配置目录、没有偏好文件）不列；只有明确要求“无文件也显示”的软件例外。
    if (!files.length && !definition.reportNoFiles) continue;
    out.push({
      id: definition.app,
      app: definition.app,
      kind: 'preference',
      label: definition.label,
      root,
      files,
      status: files.length ? 'ready' : 'no-files',
    });
  }
  return out;
}
