import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';

export const id = 'openbot';
export const label = 'OpenBot';
const MAX_AGENTS = 24;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

async function isDir(p) {
  return Boolean((await fs.stat(p).catch(() => null))?.isDirectory());
}

async function exists(p) {
  return Boolean(await fs.stat(p).catch(() => null));
}

function dataDirs(home, env = process.env) {
  const list = [];
  if (env.APPDATA) list.push(path.join(env.APPDATA, 'OpenBot'));
  if (process.platform === 'win32' && !env.APPDATA) list.push(path.join(home, 'AppData', 'Roaming', 'OpenBot'));
  list.push(path.join(home, 'Library', 'Application Support', 'OpenBot'));
  list.push(path.join(home, '.config', 'OpenBot'));
  return list;
}

export function agentsRoot(home = os.homedir()) {
  return path.join(home, 'OpenBot', 'Agents');
}

export async function detect(home = os.homedir(), env = process.env) {
  const candidates = [...dataDirs(home, env), agentsRoot(home)];
  for (const dir of candidates) {
    if (await isDir(dir)) return { app: id, label, root: agentsRoot(home), dataRoot: dir };
  }
  return null;
}

function displayName(agentId) {
  const raw = String(agentId || '');
  if (UUID_RE.test(raw)) return 'OpenBot agent';
  const stripped = raw.replace(/^(agent|bot)[-_]/i, '').trim();
  return stripped || 'OpenBot agent';
}

export async function scan(source, { home = os.homedir() } = {}) {
  const root = agentsRoot(home);
  let entries = [];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    entries = [];
  }
  const agents = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
    const folder = path.join(root, ent.name);
    const coreMap = [];
    const hasAgentsMd = await exists(path.join(folder, 'AGENTS.md'));
    if (!hasAgentsMd && (await exists(path.join(folder, 'CLAUDE.md')))) {
      coreMap.push({ from: 'CLAUDE.md', to: 'AGENTS.md' });
    }
    agents.push({
      id: ent.name,
      name: displayName(ent.name),
      folder,
      coreMap,
      skillSpec: {
        kind: 'dirs',
        dirs: [
          { dir: path.join(folder, '.agents', 'skills'), depth: 1 },
          { dir: path.join(folder, '.claude', 'skills'), depth: 1 },
        ],
        skipNames: [],
        originPrefix: 'skills/',
      },
    });
    if (agents.length >= MAX_AGENTS) break;
  }
  return { agents };
}
