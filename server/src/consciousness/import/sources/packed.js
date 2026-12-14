import path from 'node:path';
import { promises as fs } from 'node:fs';

export const id = 'packed';
export const label = '打包导出（人格/记忆/知识库）';

export async function matchesDir(dir) {
  const stat = await fs.stat(path.join(String(dir || ''), '人格')).catch(() => null);
  return Boolean(stat?.isDirectory());
}

export async function detect() {
  // 打包目录没有固定探测位置，只能由用户显式指定
  return null;
}

export async function scan(source) {
  const root = path.resolve(source.root);
  const stat = await fs.stat(path.join(root, '人格')).catch(() => null);
  if (!stat?.isDirectory()) return { agents: [] };
  return { agents: [{ id: 'packed', name: path.basename(root), folder: root }] };
}
