import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';

export const id = 'hermes';
export const label = 'Hermes';
const MAX_AGENTS = 24;

async function isDir(p) {
  return Boolean((await fs.stat(p).catch(() => null))?.isDirectory());
}

async function isFile(p) {
  return Boolean((await fs.stat(p).catch(() => null))?.isFile());
}

export function resolveBase(home = os.homedir(), env = process.env) {
  let base = path.resolve(String(env.HERMES_HOME || path.join(home, '.hermes')));
  const m = /[\\/]profiles[\\/][^\\/]+$/.exec(base);
  if (m) base = base.slice(0, m.index) || path.parse(base).root;
  return base;
}

export async function detect(home = os.homedir(), env = process.env) {
  const root = resolveBase(home, env);
  if (!(await isDir(root))) return null;
  return { app: id, label, root };
}

async function readBundledManifest(skillsDir) {
  const text = await fs.readFile(path.join(skillsDir, '.bundled_manifest'), 'utf8').catch(() => '');
  const names = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    const before = t.split(':')[0].trim();
    if (before) names.push(before);
  }
  return names;
}

function profileInfo(base, folder, pid) {
  return {
    id: pid,
    name: pid === 'default' ? 'Hermes' : pid,
    folder,
    coreMap: [
      { from: 'memories/USER.md', to: 'USER.md' },
      { from: 'memories/MEMORY.md', to: 'MEMORY.md' },
    ],
    skillSpec: null,
  };
}

export async function scan(source) {
  const base = source.root;
  const profiles = [];
  if ((await isFile(path.join(base, 'SOUL.md'))) || (await isFile(path.join(base, 'config.yaml'))) || (await isFile(path.join(base, 'config.yml')))) {
    profiles.push(profileInfo(base, base, 'default'));
  }
  let entries = [];
  try {
    entries = await fs.readdir(path.join(base, 'profiles'), { withFileTypes: true });
  } catch {
    entries = [];
  }
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
    const folder = path.join(base, 'profiles', ent.name);
    profiles.push(profileInfo(base, folder, ent.name));
  }
  const agents = [];
  for (const p of profiles.slice(0, MAX_AGENTS)) {
    const skillsDir = path.join(p.folder, 'skills');
    p.skillSpec = {
      kind: 'dirs',
      dirs: [{ dir: skillsDir, depth: 2 }],
      skipNames: await readBundledManifest(skillsDir),
      originPrefix: 'skills/',
    };
    agents.push(p);
  }
  return { agents };
}
