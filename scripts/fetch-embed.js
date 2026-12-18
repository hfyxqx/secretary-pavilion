#!/usr/bin/env node
// 准备内置嵌入运行时与模型（不走 Ollama）：
//   node scripts/fetch-embed.js --model zh   # 中文小模型（默认，约 24MB）
//   node scripts/fetch-embed.js --model en   # 英文小模型（选装，约 34MB）
//   node scripts/fetch-embed.js --model all
// 依赖装到 tools/embed/，模型装到 tools/embed/models/<id>/；可用 --force 重新下载。
import path from 'node:path';
import { promises as fs, existsSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import {
  EMBED_DIR,
  EMBED_MODELS,
  isEmbedModelInstalled,
  isEmbedRuntimeInstalled,
  modelDirOf,
  resolveEmbedModel,
  transformerEntryPath,
} from '../server/src/consciousness/embedModels.js';

const TRANSFORMERS_VERSION = '4.3.2';
const args = process.argv.slice(2);
const argOf = (name, fallback = '') => {
  const i = args.indexOf(name);
  return i >= 0 ? String(args[i + 1] || fallback) : fallback;
};
const modelArg = argOf('--model', 'zh');
const force = args.includes('--force');

const targets =
  modelArg === 'all' ? Object.values(EMBED_MODELS) : [resolveEmbedModel(modelArg)].filter(Boolean);
if (!targets.length) {
  console.error(`未知模型: ${modelArg}（可选 zh / en / all）`);
  process.exit(1);
}

function fileSize(p) {
  try {
    const st = statSync(p);
    return st.isFile() ? st.size : 0;
  } catch {
    return 0;
  }
}

async function ensureRuntime() {
  await fs.mkdir(EMBED_DIR, { recursive: true });
  if (isEmbedRuntimeInstalled()) {
    console.log(`嵌入运行时已存在：${transformerEntryPath()}`);
    return;
  }
  const pkgPath = path.join(EMBED_DIR, 'package.json');
  const pkg = {
    name: 'secretary-pavilion-embed-runtime',
    private: true,
    type: 'module',
    dependencies: { '@huggingface/transformers': TRANSFORMERS_VERSION },
  };
  await fs.writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`);
  console.log(`安装嵌入运行时依赖 @huggingface/transformers@${TRANSFORMERS_VERSION}…`);
  const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const r = spawnSync(npmCmd, ['install', '--no-audit', '--no-fund', '--registry=https://registry.npmmirror.com'], {
    cwd: EMBED_DIR,
    stdio: 'inherit',
    shell: process.platform === 'win32',
  });
  if (r.status !== 0 || !isEmbedRuntimeInstalled()) {
    throw new Error(`嵌入运行时依赖安装失败（退出码 ${r.status ?? '-'}）`);
  }
}

/** 优先用系统 curl（Node fetch 在部分网络下连镜像会超时）；断点续传，卡住时 30 秒内无速度自动重试。 */
function curlDownload(url, tmp) {
  const args = ['-fSL', '--connect-timeout', '20', '--speed-time', '30', '--speed-limit', '2048', '--max-time', '600'];
  if (fileSize(tmp) > 0) args.push('-C', '-');
  args.push('-o', tmp, url);
  const r = spawnSync('curl', args, { stdio: 'ignore', windowsHide: true });
  return r.status === 0 && fileSize(tmp) > 0;
}

async function fetchDownload(url, tmp) {
  const res = await fetch(url, { signal: AbortSignal.timeout(300000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (!buf.length) throw new Error('空响应');
  await fs.writeFile(tmp, buf);
}

function candidateUrls(def, rel) {
  const custom = String(process.env.SECRETARY_EMBED_MIRROR || '').trim().replace(/\/+$/, '');
  if (custom) return [`${custom}/${def.source}/resolve/main/${rel}`];
  return [
    // ModelScope 是国内镜像，实测比 hf-mirror/xet 快很多
    `https://www.modelscope.cn/api/v1/models/${def.source}/repo?Revision=master&FilePath=${encodeURIComponent(rel)}`,
    `https://hf-mirror.com/${def.source}/resolve/main/${rel}`,
  ];
}

async function fetchFile(urls, dest) {
  await fs.mkdir(path.dirname(dest), { recursive: true });
  const tmp = `${dest}.tmp-${process.pid}`;
  let lastErr = null;
  for (let attempt = 1; attempt <= 4; attempt += 1) {
    for (const url of urls) {
      try {
        if (curlDownload(url, tmp)) {
          await fs.rename(tmp, dest);
          return fileSize(dest);
        }
        if (fileSize(tmp) === 0) {
          await fetchDownload(url, tmp);
          await fs.rename(tmp, dest);
          return fileSize(dest);
        }
        lastErr = new Error(`curl 下载中断（${url}），准备续传`);
      } catch (e) {
        lastErr = e;
      }
    }
    await new Promise((r) => setTimeout(r, 1000 * attempt));
  }
  await fs.rm(tmp, { force: true }).catch(() => {});
  throw new Error(`下载失败 ${urls[0]}：${lastErr?.message || '未知错误'}`);
}

async function ensureModel(def) {
  const dir = modelDirOf(def);
  if (!force && isEmbedModelInstalled(def)) {
    console.log(`模型已存在：${def.id}（${def.label}）`);
    return;
  }
  console.log(`下载模型 ${def.id}（${def.label}，约 ${def.approxMB}MB）…`);
  for (const rel of def.files) {
    const dest = path.join(dir, rel);
    if (!force && fileSize(dest) > 0) {
      console.log(`  已存在 ${rel}`);
      continue;
    }
    const urls = candidateUrls(def, rel);
    process.stdout.write(`  ${rel} …`);
    const bytes = await fetchFile(urls, dest);
    console.log(` ${Math.round(bytes / 1024)} KB`);
  }
  if (!isEmbedModelInstalled(def)) throw new Error(`模型下载不完整：${def.id}`);
  console.log(`模型就绪：${def.id}`);
}

async function main() {
  await ensureRuntime();
  for (const def of targets) await ensureModel(def);
  console.log('内置嵌入准备完成');
}

main().catch((e) => {
  console.error(e?.message || String(e));
  process.exit(1);
});
