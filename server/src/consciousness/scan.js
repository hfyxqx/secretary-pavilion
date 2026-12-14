import path from 'node:path';
import { promises as fs } from 'node:fs';
import { readFileIfExists } from '../util.js';
import * as registry from './registry.js';
import * as store from './store.js';
import * as vault from './vault.js';

/**
 * 按层扫描 Markdown（只读）：返回 {rel, full, text, fm, mtime}。
 * maintenance / health 共用（此前两份拷贝）；层过滤由调用方决定。
 */
export async function scanLayers(layers) {
  const root = store.vaultRoot();
  const items = [];
  for (const layer of layers) {
    for (const full of await vault.listMd(path.join(root, layer))) {
      const text = await readFileIfExists(full);
      if (text === null) continue;
      const st = await fs.stat(full).catch(() => null);
      items.push({
        rel: path.relative(root, full).replace(/\\/g, '/'),
        full,
        text,
        fm: registry.parseFrontmatter(text),
        mtime: st?.mtimeMs || 0,
      });
    }
  }
  return items;
}
