import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { atomicWrite, createLogger, readFileIfExists } from '../util.js';

const log = createLogger('vaultAdapter:obsidian');

const OBSIDIAN_FILES = {
  'app.json': {
    alwaysUpdateLinks: true,
    newLinkFormat: 'shortest',
    useMarkdownLinks: false,
    attachmentFolderPath: '70-系统/Attachments',
  },
  'appearance.json': {},
  'core-plugins.json': {
    'file-explorer': true,
    'global-search': true,
    switcher: true,
    graph: true,
    backlink: true,
    'outgoing-link': true,
    'tag-pane': true,
    'page-preview': true,
    'note-composer': true,
    'command-palette': true,
    bookmarks: true,
    outline: true,
    'word-count': true,
    'file-recovery': false,
  },
  'workspace.json': {},
};

// Obsidian Bases 视图（只读查询，零维护成本）：放在 70-系统/视图/，随适配器初始化补齐，不覆盖已有文件
const VAULT_BASES = {
  '70-系统/视图/知识库视图.base': `# 知识库视图（Obsidian Bases，只读查询；删掉会在下次启动补齐）
views:
  - type: table
    name: "派生页待审"
    filters:
      and:
        - 'file.inFolder("50-派生")'
        - 'file.ext == "md"'
        - 'needs_review == true'
    order:
      - file.name
      - updated
      - sources
      - confidence
    sort:
      - property: updated
        direction: DESC
  - type: table
    name: "派生页全部"
    filters:
      and:
        - 'file.inFolder("50-派生")'
        - 'file.ext == "md"'
    order:
      - file.name
      - needs_review
      - updated
      - sources
    sort:
      - property: updated
        direction: DESC
  - type: table
    name: "智能体学习笔记"
    filters:
      and:
        - 'file.inFolder("40-知识/智能体学习")'
        - 'file.ext == "md"'
    order:
      - file.name
      - file.mtime
    sort:
      - property: file.mtime
        direction: DESC
  - type: table
    name: "对话导出"
    filters:
      and:
        - 'file.inFolder("20-对话")'
        - 'file.ext == "md"'
    order:
      - file.name
      - session_id
      - messages
      - exported_at
    sort:
      - property: file.name
        direction: DESC
`,
};

function paths(ctx) {
  const repoRoot = ctx.repoRoot;
  const profileRoot = path.join(repoRoot, 'data', 'obsidian', 'User');
  return {
    exe: path.join(repoRoot, 'tools', 'obsidian', 'Obsidian.exe'),
    profileRoot,
    obsidianJson: path.join(profileRoot, 'AppData', 'Roaming', 'obsidian', 'obsidian.json'),
    script: path.join(repoRoot, 'scripts', 'setup-obsidian.ps1'),
  };
}

function normalized(p) {
  return path.resolve(String(p || '')).toLowerCase();
}

function vaultRegistered(obsidianJson, vaultDir) {
  try {
    const raw = JSON.parse(fs.readFileSync(obsidianJson, 'utf8'));
    return Object.values(raw?.vaults || {}).some((v) => normalized(v?.path) === normalized(vaultDir));
  } catch {
    return false;
  }
}

async function ensureFileIfMissing(file, content) {
  if ((await readFileIfExists(file)) !== null) return false;
  await atomicWrite(file, content);
  return true;
}

export const id = 'obsidian-isolated';
export const label = '独立 Obsidian';
export const description =
  '项目自带一份独立 Obsidian 副本和私有配置档案，不读写系统 Obsidian 配置，不影响你已有的 vault。';
export const capabilities = ['status', 'prepare', 'initVault', 'open'];

export async function status(ctx) {
  const p = paths(ctx);
  const missing = [];
  if (!fs.existsSync(p.exe)) missing.push('未准备独立 Obsidian 副本（tools\\obsidian\\Obsidian.exe）');
  if (!fs.existsSync(p.obsidianJson)) missing.push('未初始化独立配置档案（data\\obsidian\\User）');
  else if (!vaultRegistered(p.obsidianJson, ctx.vaultDir)) missing.push('独立配置尚未登记当前知识库');
  if (!fs.existsSync(ctx.vaultDir)) missing.push('知识库目录不存在');
  const prepared = fs.existsSync(p.exe) && fs.existsSync(p.obsidianJson) && vaultRegistered(p.obsidianJson, ctx.vaultDir);
  const hints = [];
  if (!prepared) hints.push('可点「准备环境」自动复用已有副本；若本机未安装 Obsidian，请手动运行 setup-obsidian.ps1 -AppSource "<Obsidian目录>"。');
  return { ready: missing.length === 0, prepared, missing, hints, platformSupported: process.platform === 'win32' };
}

export async function prepare(ctx) {
  if (process.platform !== 'win32') return { ok: false, error: '独立 Obsidian 准备仅支持 Windows' };
  const p = paths(ctx);
  if (!fs.existsSync(p.script)) return { ok: false, error: '找不到 scripts\\setup-obsidian.ps1' };
  const spawnImpl = ctx.spawnImpl || spawn;
  return await new Promise((resolve) => {
    let output = '';
    let settled = false;
    const done = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    let child;
    try {
      child = spawnImpl(
        'powershell.exe',
        ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', p.script],
        { cwd: ctx.repoRoot, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] },
      );
    } catch (e) {
      done({ ok: false, error: e instanceof Error ? e.message : String(e) });
      return;
    }
    child.stdout?.on('data', (chunk) => {
      output += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      output += String(chunk);
    });
    child.on('error', (e) => done({ ok: false, error: e instanceof Error ? e.message : String(e), output: output.slice(-2000) }));
    child.on('close', (code) => {
      const tail = output.trim().slice(-2000);
      if (code === 0) done({ ok: true, output: tail });
      else done({ ok: false, error: tail || `准备脚本退出码 ${code}`, output: tail });
    });
  });
}

export async function initVault(ctx) {
  const dir = path.join(ctx.vaultDir, '.obsidian');
  fs.mkdirSync(dir, { recursive: true });
  const written = [];
  for (const [name, content] of Object.entries(OBSIDIAN_FILES)) {
    if (await ensureFileIfMissing(path.join(dir, name), `${JSON.stringify(content, null, 2)}\n`)) written.push(name);
  }
  for (const [rel, content] of Object.entries(VAULT_BASES)) {
    const full = path.join(ctx.vaultDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    if (await ensureFileIfMissing(full, content)) written.push(rel);
  }
  return { ok: true, files: written };
}

export async function open(ctx) {
  if (process.platform !== 'win32') return { ok: false, error: '独立 Obsidian 启动仅支持 Windows' };
  const p = paths(ctx);
  if (!fs.existsSync(p.exe)) return { ok: false, error: '还没有准备独立 Obsidian 副本，请先运行 scripts\\setup-obsidian.ps1' };
  if (!fs.existsSync(ctx.vaultDir)) return { ok: false, error: '知识库目录不存在（data\\wiki）' };
  try {
    const env = {
      ...process.env,
      USERPROFILE: p.profileRoot,
      APPDATA: path.join(p.profileRoot, 'AppData', 'Roaming'),
      LOCALAPPDATA: path.join(p.profileRoot, 'AppData', 'Local'),
      TEMP: path.join(p.profileRoot, 'Temp'),
      TMP: path.join(p.profileRoot, 'Temp'),
    };
    const spawnImpl = ctx.spawnImpl || spawn;
    const child = spawnImpl(p.exe, [ctx.vaultDir], {
      cwd: path.dirname(p.exe),
      env,
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    child.on?.('error', (e) => log.warn('启动独立 Obsidian 失败:', e.message));
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}
