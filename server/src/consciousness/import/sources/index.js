import os from 'node:os';
import * as openclaw from './openclaw.js';
import * as packed from './packed.js';

export const ADAPTERS = [openclaw, packed];

export async function detectAll({ home = os.homedir(), env = process.env } = {}) {
  const out = [];
  const found = await openclaw.detect(home, env);
  if (found) {
    const { agents } = await openclaw.scan(found);
    if (agents.length) out.push({ ...found, agents });
  }
  return out;
}

export async function adapterFor(dir) {
  return (await packed.matchesDir(dir)) ? packed : openclaw;
}

export { openclaw, packed };
