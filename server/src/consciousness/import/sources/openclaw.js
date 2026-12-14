import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';

export const id = 'openclaw';
export const label = 'OpenClaw';
const MAX_AGENTS = 24;

async function exists(p) {
  return Boolean(await fs.stat(p).catch(() => null));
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

function nameFromIdentity(fallbackId, text) {
  const m = /^[\s*-]*\**name\**\s*:\s*\**\s*(.+?)\s*$/m.exec(text || '');
  if (!m) return fallbackId;
  const name = m[1].replace(/\*+$/, '').trim();
  if (!name || name.length > 120 || name.startsWith('(')) return fallbackId;
  return name;
}

async function folderFor(stateDir, agentId, hasWorkspace) {
  const tries = [];
  if (agentId === 'main' && hasWorkspace) tries.push(path.join(stateDir, 'workspace'));
  tries.push(path.join(stateDir, `workspace-${agentId}`));
  tries.push(path.join(stateDir, 'workspace', agentId));
  tries.push(path.join(stateDir, 'agents', agentId));
  for (const dir of tries) {
    if (await exists(dir)) return dir;
  }
  return tries[tries.length - 1];
}

export async function scan(source) {
  const stateDir = source.root;
  const hasWorkspace = await exists(path.join(stateDir, 'workspace'));
  let ids = [];
  try {
    const entries = await fs.readdir(path.join(stateDir, 'agents'), { withFileTypes: true });
    ids = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.')).map((e) => e.name);
  } catch {
    ids = [];
  }
  if (!ids.length && hasWorkspace) ids = ['main'];
  ids = ids.slice(0, MAX_AGENTS);
  const agents = [];
  for (const agentId of ids) {
    const folder = await folderFor(stateDir, agentId, hasWorkspace);
    const identityText = await fs.readFile(path.join(folder, 'IDENTITY.md'), 'utf8').catch(() => '');
    const name = nameFromIdentity(agentId.charAt(0).toUpperCase() + agentId.slice(1), identityText);
    agents.push({ id: agentId, name, folder });
  }
  return { agents };
}
