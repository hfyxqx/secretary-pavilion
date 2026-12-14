#!/usr/bin/env node
// 下载 sqlite-vec 的 win-x64 加载扩展（vec0.dll）到 tools/sqlite-vec/。
// 通常无需手动执行：服务首次启动检测到缺失时会在后台自动调用（server/src/consciousness/vecEnsure.js）。
// 不下载也能跑：vec.js 会自动回退到内置向量后端（BLOB + 余弦）。
// 用法：
//   node scripts/fetch-sqlite-vec.js                 # 下载默认版本（官方 checksums 校验）
//   node scripts/fetch-sqlite-vec.js --force        # 覆盖已有文件
//   node scripts/fetch-sqlite-vec.js --sha256 <hex> # 额外校验 vec0.dll（可选）
import path from 'node:path';
import zlib from 'node:zlib';
import { promises as fs } from 'node:fs';
import crypto from 'node:crypto';
import { REPO_ROOT } from '../server/src/config.js';

const VERSION = process.env.SQLITE_VEC_VERSION || '0.1.6';
const ASSET = `sqlite-vec-${VERSION}-loadable-windows-x86_64.tar.gz`;
const BASE = `https://github.com/asg017/sqlite-vec/releases/download/v${VERSION}`;
const URL = `${BASE}/${ASSET}`;
const CHECKSUMS_URL = `${BASE}/checksums.txt`;
const DIR = path.join(REPO_ROOT, 'tools', 'sqlite-vec');
const ARCHIVE = path.join(DIR, ASSET);
const DLL = path.join(DIR, 'vec0.dll');

// 官方 checksums.txt 中该资产的 sha256（v0.1.6）。有 pin 则不再依赖远程清单，镜像也不怕被换包。
const PINNED_SHA256 = {
  '0.1.6': 'f1c615577ad2e692d1e2fe046fe65994dafd8a8cae43e9e864f5f682dc295964',
};

// GitHub 直连失败时按序尝试镜像前缀（可用 SQLITE_VEC_MIRRORS 覆盖，逗号分隔）。
const MIRRORS = (process.env.SQLITE_VEC_MIRRORS ?? 'https://ghproxy.net/,https://ghfast.top/')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);

const args = process.argv.slice(2);
const force = args.includes('--force');
const shaIndex = args.indexOf('--sha256');
const expectSha = shaIndex >= 0 ? String(args[shaIndex + 1] || '').toLowerCase() : '';

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function fetchOnce(url, timeoutMs = 25000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return Buffer.from(await res.arrayBuffer());
}

/** 依次尝试直连与镜像；返回 { buf, via }。 */
async function fetchBytes(url) {
  const candidates = [url, ...MIRRORS.map((m) => `${m}${url}`)];
  let lastErr = null;
  for (const candidate of candidates) {
    try {
      const buf = await fetchOnce(candidate);
      return { buf, via: candidate };
    } catch (e) {
      lastErr = e;
    }
  }
  throw new Error(`全部下载源均失败（最后错误：${lastErr?.message || 'unknown'}）`);
}

/** 官方 checksums.txt 形如「文件名  sha256」（也兼容 git 风格「sha；文件名」与 *binary 前缀）。 */
function expectedSha(checksums, asset) {
  for (const line of checksums.split(/\r?\n/)) {
    const tokens = line.trim().replace(/^\*/, '').split(/\s+/);
    if (tokens.length < 2) continue;
    const nameOk = tokens.some((t) => t === asset || t.replace(/^\*/, '') === asset);
    const sha = tokens.find((t) => /^[a-f0-9]{64}$/i.test(t));
    if (nameOk && sha) return sha.toLowerCase();
  }
  return '';
}

function parseOctal(buf) {
  const s = buf.toString('ascii').replace(/\0.*$/s, '').trim();
  return s ? parseInt(s, 8) || 0 : 0;
}

/** 最小 tar.gz 解包（ustar + 长文件名 + 目录；不依赖系统 tar，避开 Git Bash 的盘符解析坑）。 */
async function extractTarGz(buffer, destDir) {
  const tar = zlib.gunzipSync(buffer);
  const destRoot = path.resolve(destDir);
  let off = 0;
  let longName = '';
  while (off + 512 <= tar.length) {
    const header = tar.subarray(off, off + 512);
    if (header.every((b) => b === 0)) break;
    const type = String.fromCharCode(header[156] || 48);
    const size = parseOctal(header.subarray(124, 136));
    const dataStart = off + 512;
    const dataEnd = dataStart + size;
    if (type === 'L') {
      longName = tar.subarray(dataStart, dataEnd).toString('utf8').replace(/\0.*$/s, '');
      off = dataStart + Math.ceil(size / 512) * 512;
      continue;
    }
    let name = header.subarray(0, 100).toString('utf8').replace(/\0.*$/s, '');
    const prefix = header.subarray(345, 500).toString('utf8').replace(/\0.*$/s, '');
    if (prefix) name = `${prefix}/${name}`;
    if (longName) {
      name = longName;
      longName = '';
    }
    const target = path.resolve(destDir, name);
    if (target !== destRoot && !target.startsWith(`${destRoot}${path.sep}`)) {
      throw new Error(`归档路径越界: ${name}`);
    }
    if (type === '0' || type === '\0') {
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, tar.subarray(dataStart, dataEnd));
    } else if (type === '5') {
      await fs.mkdir(target, { recursive: true });
    }
    off = dataStart + Math.ceil(size / 512) * 512;
  }
}

async function findDll(dir, depth = 2) {
  let entries = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return '';
  }
  for (const ent of entries) {
    if (ent.isFile() && ent.name.toLowerCase() === 'vec0.dll') return path.join(dir, ent.name);
  }
  if (depth > 0) {
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const found = await findDll(path.join(dir, ent.name), depth - 1);
      if (found) return found;
    }
  }
  return '';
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

  let expected = PINNED_SHA256[VERSION] || '';
  if (expected) {
    console.log(`校验锚点：内置 pin（v${VERSION}）`);
  } else {
    console.log(`校验锚点：官方清单 ${CHECKSUMS_URL}`);
    const { buf } = await fetchBytes(CHECKSUMS_URL);
    expected = expectedSha(buf.toString('utf8'), ASSET);
    if (!expected) throw new Error(`官方 checksums.txt 中没有 ${ASSET}，请核对版本 ${VERSION}`);
  }

  console.log(`下载 ${URL}`);
  const { buf: tgz, via } = await fetchBytes(URL);
  const actual = sha256(tgz);
  if (actual !== expected) throw new Error(`压缩包 sha256 与官方锚点不一致（期望 ${expected}，实际 ${actual}）`);
  console.log(`来源 ${via}（sha256 已校验）`);
  await extractTarGz(tgz, DIR);

  const found = await findDll(DIR);
  if (!found) throw new Error(`解压后未找到 vec0.dll：${DIR}`);
  if (found !== DLL) {
    await fs.copyFile(found, DLL);
    await fs.rm(path.dirname(found), { recursive: true, force: true }).catch(() => {});
  }
  const dllSha = sha256(await fs.readFile(DLL));
  if (expectSha && dllSha !== expectSha) {
    await fs.rm(DLL, { force: true });
    throw new Error(`vec0.dll sha256 不匹配：期望 ${expectSha}，实际 ${dllSha}`);
  }
  await fs.writeFile(
    path.join(DIR, 'manifest.json'),
    JSON.stringify(
      { version: VERSION, source: via, archiveSha256: actual, dllSha256: dllSha, fetchedAt: new Date().toISOString() },
      null,
      2,
    ),
  );
  await fs.rm(ARCHIVE, { force: true });
  console.log(`vec0.dll 就绪: ${DLL}`);
  console.log(`sha256 = ${dllSha}`);
}

main().catch((e) => {
  console.error('fetch-sqlite-vec 失败:', e.message);
  console.error('提示：不装扩展也能用——服务会自动回退内置向量后端。');
  process.exit(1);
});
