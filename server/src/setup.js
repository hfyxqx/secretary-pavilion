import path from 'node:path';
import { DATA_DIR } from './config.js';
import { atomicWrite, readFileIfExists } from './util.js';

const FILE = path.join(DATA_DIR, 'setup.json');

const DEFAULT_STEPS = {
  intro: false,
  model: false,
  consciousness: false,
  engineView: false,
  import: false,
  connect: false,
};

export async function getSetup() {
  const text = await readFileIfExists(FILE);
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = null;
    }
  }
  return {
    completed: false,
    steps: { ...DEFAULT_STEPS },
    ...(data || {}),
    steps: { ...DEFAULT_STEPS, ...(data?.steps || {}) },
  };
}

export async function updateSetup(patch = {}) {
  const cur = await getSetup();
  const next = {
    ...cur,
    ...patch,
    steps: { ...cur.steps, ...(patch.steps || {}) },
    updatedAt: Date.now(),
  };
  await atomicWrite(FILE, JSON.stringify(next, null, 2));
  return next;
}
