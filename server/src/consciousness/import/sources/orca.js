import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';

export const id = 'orca';
export const label = 'Orca';
const MAX_AGENTS = 24;
const CORE_DOCS = ['SOUL.md', 'IDENTITY.md', 'AGENTS.md', 'USER.md', 'MEMORY.md', 'DREAMS.md'];

async function isDir(p) {
  return Boolean((await fs.stat(p).catch(() => null))?.isDirectory());
}

async function isFile(p) {
  return Boolean((await fs.stat(p).catch(() => null))?.isFile());
}

async function hasCoreDocs(folder) {
  for (const file of CORE_DOCS) {
    if (await isFile(path.join(folder, file))) return true;
  }
  return false;
}

async function nameOf(folder, fallback) {
  try {
    const obj = JSON.parse(await fs.readFile(path.join(folder, 'bot.json'), 'utf8'));
    const name = String(obj?.name || '').trim();
    if (name) return name;
  } catch {
    // fall through
  }
  for (const file of ['SOUL.md', 'AGENTS.md']) {
    const text = await fs.readFile(path.join(folder, file), 'utf8').catch(() => '');
    const m = /^#\s+(.+)$/m.exec(text);
    if (m?.[1]?.trim()) return m[1].trim().slice(0, 120);
  }
  return fallback;
}

export async function detect(home = os.homedir(), env = process.env) {
  const root = path.resolve(String(env.ORCA_HOME || path.join(home, '.orca')));
  if (!(await isDir(path.join(root, 'bots')))) return null;
  return { app: id, label, root };
}

export async function scan(source) {
  const botsRoot = path.join(source.root, 'bots');
  let entries = [];
  try {
    entries = await fs.readdir(botsRoot, { withFileTypes: true });
  } catch {
    entries = [];
  }
  const agents = [];
  for (const ent of entries) {
    if (!ent.isDirectory() || ent.name.startsWith('.')) continue;
    const folder = path.join(botsRoot, ent.name);
    const core = await hasCoreDocs(folder);
    if (!core && !(await isFile(path.join(folder, 'bot.json')))) continue;
    agents.push({
      id: ent.name,
      name: await nameOf(folder, ent.name),
      folder,
      hasCoreDocs: core,
      runtimeOnly: !core,
      coreMap: [],
      skillSpec: {
        kind: 'dirs',
        dirs: [
          { dir: path.join(folder, 'skills'), depth: 2 },
          { dir: path.join(folder, '.claude', 'skills'), depth: 1 },
          { dir: path.join(folder, '.agents', 'skills'), depth: 1 },
        ],
        skipNames: [],
        originPrefix: 'skills/',
      },
    });
    if (agents.length >= MAX_AGENTS) break;
  }
  return { agents };
}
