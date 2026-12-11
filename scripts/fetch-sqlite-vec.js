#!/usr/bin/env node
// 可选：下载 sqlite-vec 的 win-x64 加载扩展（vec0.dll）到 tools/sqlite-vec/。
// 不下载也能跑：vec.js 会自动回退到内置向量后端（BLOB + 余弦）。
// 用法：
//   node scripts/fetch-sqlite-vec.js                 # 下载默认版本
//   node scripts/fetch-sqlite-vec.js --force        # 覆盖已有文件
//   node scripts/fetch-sqlite-vec.js --sha256 <hex> # 校验（可选）
import path from 'node:path';
import { promises as fs } from 'node:fs';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { REPO_ROOT } from '../server/src/config.js';

const VERSION = process.env.SQLITE_VEC_VERSION || '0.1.6';
const DIR = path.join(REPO_ROOT, 'tools', 'sqlite-vec');
const ZIP = path.join(DIR, 'sqlite-vec-loadable-windows-x86_64.zip');
const DLL = path.join(DIR, 'vec0.dll');

const args = process.argv.slice(2);
const force = args.includes('--force');
const shaIndex = args.indexOf('--sha256');
const expectSha = shaIndex >= 0 ? String(args[shaIndex + 1] || '').toLowerCase() : '';

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function main() {
  await fs.mkdir(DIR, { recursive: true });
  try {
    await fs.access(DLL);
    if (!force) {
      console.log(`已存在: ${DLL}（--force 可重新下载）`);
      return;
    }
  } catch {
    // missing → download
  }

  const url = `https://github.com/asg017/sqlite-vec/releases/download/v${VERSION}/sqlite-vec-${VERSION}-loadable-windows-x86_64.zip`;
  console.log(`下载 ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`下载失败 HTTP ${res.status}；可手动下载放到 ${ZIP}`);
  const buf = Buffer.from(await res.arrayBuffer());
  await fs.writeFile(ZIP, buf);
  const zipSha = sha256(buf);
  console.log(`zip sha256 = ${zipSha}`);

  const expand = spawnSync(
    'powershell',
    ['-NoProfile', '-Command', `Expand-Archive -LiteralPath '${ZIP}' -DestinationPath '${DIR}' -Force`],
    { stdio: 'inherit' },
  );
  if (expand.status !== 0) throw new Error('解压失败（需要 PowerShell Expand-Archive）');

  const dll = await fs.readFile(DLL);
  const dllSha = sha256(dll);
  if (expectSha && dllSha !== expectSha) {
    await fs.rm(DLL, { force: true });
    throw new Error(`vec0.dll sha256 不匹配：期望 ${expectSha}，实际 ${dllSha}`);
  }
  await fs.writeFile(
    path.join(DIR, 'manifest.json'),
    JSON.stringify({ version: VERSION, source: url, zipSha256: zipSha, dllSha256: dllSha, fetchedAt: new Date().toISOString() }, null, 2),
  );
  await fs.rm(ZIP, { force: true });
  console.log(`vec0.dll 就绪: ${DLL}`);
  console.log(`sha256 = ${dllSha}`);
}

main().catch((e) => {
  console.error('fetch-sqlite-vec 失败:', e.message);
  console.error('提示：不装扩展也能用——服务会自动回退内置向量后端。');
  process.exit(1);
});
