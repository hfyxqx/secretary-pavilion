// 构建内置 tsnet 助手：自动准备便携 Go 工具链，编译 tsnet-helper → tools/secretary-pavilion-tsnet.exe
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const toolsDir = path.join(root, 'tools');
const goDir = path.join(toolsDir, 'go');
const goExe = path.join(goDir, 'go', 'bin', 'go.exe');
const helperDir = path.join(root, 'tsnet-helper');
const MOBILE_TARGETS = {
  'linux-arm64': { goos: 'linux', goarch: 'arm64', out: 'secretary-pavilion-tsnet-linux-arm64' },
  'linux-x64': { goos: 'linux', goarch: 'amd64', out: 'secretary-pavilion-tsnet-linux-amd64' },
  'win32-x64': { goos: 'windows', goarch: 'amd64', out: 'secretary-pavilion-tsnet-windows-amd64.exe' },
  'darwin-arm64': { goos: 'darwin', goarch: 'arm64', out: 'secretary-pavilion-tsnet-darwin-arm64' },
  'darwin-x64': { goos: 'darwin', goarch: 'amd64', out: 'secretary-pavilion-tsnet-darwin-amd64' },
};
const targetArg = (process.argv.find((a) => a.startsWith('--target=')) || '').slice('--target='.length) ||
  (process.argv.includes('--mobile') ? 'linux-arm64' : '');
const mobileTarget = targetArg ? MOBILE_TARGETS[targetArg] : null;
if (targetArg && !mobileTarget) {
  console.error(`[build-tsnet] 未知目标平台: ${targetArg}（可选: ${Object.keys(MOBILE_TARGETS).join(', ')}）`);
  process.exit(1);
}
const outExe = mobileTarget
  ? path.join(toolsDir, 'tsnet-mobile', mobileTarget.out)
  : path.join(toolsDir, 'secretary-pavilion-tsnet.exe');

const GO_VERSION = process.env.GO_VERSION || '1.27.4';
const GO_ZIP_URLS = [
  `https://go.dev/dl/go${GO_VERSION}.windows-amd64.zip`,
  `https://golang.google.cn/dl/go${GO_VERSION}.windows-amd64.zip`,
];

function log(msg) {
  console.log(`[build-tsnet] ${msg}`);
}

function newestSourceMtime() {
  let newest = 0;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(p);
      else {
        const st = fs.statSync(p);
        if (st.mtimeMs > newest) newest = st.mtimeMs;
      }
    }
  };
  walk(helperDir);
  return newest;
}

async function download(url, dest) {
  log(`下载 ${url}`);
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`下载失败 HTTP ${res.status}`);
  const tmp = dest + '.part';
  const file = fs.createWriteStream(tmp);
  const reader = res.body.getReader();
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    file.write(Buffer.from(value));
  }
  await new Promise((r) => file.end(r));
  fs.renameSync(tmp, dest);
}

async function ensureGo() {
  const versionFile = path.join(goDir, 'go', 'VERSION');
  if (fs.existsSync(goExe) && fs.existsSync(versionFile)) {
    const installed = fs.readFileSync(versionFile, 'utf8').trim().split(/\r?\n/)[0].trim();
    if (installed === `go${GO_VERSION}`) return;
    log(`Go 版本不匹配（${installed}），重新准备 ${GO_VERSION}…`);
    fs.rmSync(goDir, { recursive: true, force: true });
  }
  fs.mkdirSync(toolsDir, { recursive: true });
  const zipPath = path.join(toolsDir, 'go.zip');
  let lastErr = null;
  for (const url of GO_ZIP_URLS) {
    try {
      await download(url, zipPath);
      lastErr = null;
      break;
    } catch (e) {
      lastErr = e;
      log(`镜像失败：${e.message}`);
    }
  }
  if (lastErr) throw lastErr;
  log('解压 Go 工具链…');
  fs.mkdirSync(goDir, { recursive: true });
  const ps = spawnSync(
    'powershell',
    ['-NoProfile', '-Command', `Expand-Archive -Path '${zipPath}' -DestinationPath '${goDir}' -Force`],
    { stdio: 'inherit' },
  );
  if (ps.status !== 0) {
    const r = spawnSync('tar', ['--force-local', '-xf', zipPath, '-C', goDir], { stdio: 'inherit' });
    if (r.status !== 0) throw new Error('解压 Go 失败');
  }
  fs.rmSync(zipPath, { force: true });
  if (!fs.existsSync(goExe)) throw new Error('Go 工具链解压后未找到 go.exe');
}

async function main() {
  if (fs.existsSync(outExe) && fs.statSync(outExe).mtimeMs > newestSourceMtime()) {
    log('已是最新，跳过编译');
    return;
  }
  await ensureGo();
  log(`拉取依赖并编译${mobileTarget ? `目标 ${targetArg} 静态助手` : ''}（首次较慢，请耐心等待）…`);
  fs.mkdirSync(path.dirname(outExe), { recursive: true });
  const env = {
    ...process.env,
    GOPROXY: process.env.GOPROXY || 'https://goproxy.cn,direct',
    CGO_ENABLED: '0',
    GOTOOLCHAIN: 'local',
    ...(mobileTarget ? { GOOS: mobileTarget.goos, GOARCH: mobileTarget.goarch } : {}),
  };
  const tidy = spawnSync(goExe, ['mod', 'tidy'], { cwd: helperDir, env, stdio: 'inherit' });
  if (tidy.status !== 0) throw new Error('go mod tidy 失败');
  const build = spawnSync(goExe, ['build', '-trimpath', '-ldflags', '-s -w', '-o', outExe, '.'], {
    cwd: helperDir,
    env,
    stdio: 'inherit',
  });
  if (build.status !== 0) throw new Error('go build 失败');
  const size = (fs.statSync(outExe).size / 1024 / 1024).toFixed(1);
  log(`完成：${outExe}（${size} MB）`);
}

main().catch((e) => {
  console.error(`[build-tsnet] 失败：${e.message}`);
  process.exit(1);
});
