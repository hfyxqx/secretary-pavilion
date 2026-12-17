import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';

export const id = 'openclaw';
export const label = 'OpenClaw';
const MAX_AGENTS = 24;
const CORE_DOCS = ['SOUL.md', 'IDENTITY.md', 'AGENTS.md', 'USER.md', 'MEMORY.md', 'DREAMS.md'];

async function exists(p) {
  return Boolean(await fs.stat(p).catch(() => null));
}

async function readConfig(stateDir) {
  const text = await fs.readFile(path.join(stateDir, 'openclaw.json'), 'utf8').catch(() => '');
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch {
    return {};
  }
}

export async function detect(home = os.homedir(), env = process.env) {
  const candidates = [
    env.OPENCLAW_STATE_DIR,
    path.join(home, '.openclaw'),
    path.join(home, '.clawdbot'),
    path.join(home, '.moltbot'),
  ].filter(Boolean);
  for (const dir of candidates) {
    if (await exists(dir)) return { app: id, label, root: path.resolve(dir) };
  }
  return null;
}

function nameFromIdentity(fallbackId, text, configEntry) {
  const fromConfig = String(configEntry?.identity?.name || configEntry?.name || '').trim();
  if (fromConfig && fromConfig.length <= 120 && !fromConfig.startsWith('(')) return fromConfig;
  const m = /^[\s*-]*\**name\**\s*:\s*\**\s*(.+?)\s*$/m.exec(text || '');
  if (!m) return fallbackId;
  const name = m[1].replace(/\*+$/, '').trim();
  if (!name || name.length > 120 || name.startsWith('(')) return fallbackId;
  return name;
}

async function folderFor(stateDir, agentId, hasWorkspace, configEntry) {
  const tries = [];
  const configured = String(configEntry?.workspace || '').trim();
  if (configured) tries.push(configured);
  if (agentId === 'main' && hasWorkspace) tries.push(path.join(stateDir, 'workspace'));
  tries.push(path.join(stateDir, `workspace-${agentId}`));
  tries.push(path.join(stateDir, 'workspace', agentId));
  tries.push(path.join(stateDir, 'agents', agentId));
  for (const dir of tries) {
    if (await exists(dir)) return dir;
  }
  return tries[tries.length - 1];
}

async function hasCoreDocs(folder) {
  for (const file of CORE_DOCS) {
    if (await exists(path.join(folder, file))) return true;
  }
  return false;
}

export async function scan(source) {
  const stateDir = source.root;
  const cfg = await readConfig(stateDir);
  const entries = cfg?.agents?.entries && typeof cfg.agents.entries === 'object' ? cfg.agents.entries : {};
  const hasWorkspace = await exists(path.join(stateDir, 'workspace'));
  let ids = [];
  try {
    const found = await fs.readdir(path.join(stateDir, 'agents'), { withFileTypes: true });
    ids = found.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name);
  } catch {
    ids = [];
  }
  // 配置里有、但运行时目录没建过的 agent 也要列出来
  for (const key of Object.keys(entries)) {
    if (!ids.includes(key)) ids.push(key);
  }
  if (!ids.length && hasWorkspace) ids = ['main'];
  ids = ids.slice(0, MAX_AGENTS);
  const agents = [];
  for (const agentId of ids) {
    const entry = entries[agentId] || {};
    const folder = await folderFor(stateDir, agentId, hasWorkspace, entry);
    const identityText = await fs.readFile(path.join(folder, 'IDENTITY.md'), 'utf8').catch(() => '');
    const name = nameFromIdentity(agentId.charAt(0).toUpperCase() + agentId.slice(1), identityText, entry);
    const core = await hasCoreDocs(folder);
    agents.push({ id: agentId, name, folder, hasCoreDocs: core, runtimeOnly: !core });
  }
  return { agents };
}
