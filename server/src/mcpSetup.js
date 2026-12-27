// MCP 桥接安装助手：为已接入的端生成教程、打包文件（zip）和给 agent 软件的安装提示词
import { crc32 } from './skills/zip.js';
import crypto from 'node:crypto';
import path from 'node:path';
import { existsSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import { REPO_ROOT, getConfig } from './config.js';
import { getRegistry } from './store.js';
import { createLogger, lanAddress, sha256Equal } from './util.js';
import { ensureAgentPorts, ensureAgentToken, findAgentByToken } from './agentTokens.js';
import { BRIDGE_SETUP_MARKER } from './prompt.js';

const log = createLogger('mcp:setup');

const HELPER_PLATFORMS = {
  'linux-arm64': { file: 'secretary-pavilion-tsnet-linux-arm64', bundleName: 'tsnet-mobile' },
  'linux-x64': { file: 'secretary-pavilion-tsnet-linux-amd64', bundleName: 'tsnet-mobile' },
  'win32-x64': { file: 'secretary-pavilion-tsnet-windows-amd64.exe', bundleName: 'tsnet-mobile.exe' },
  'darwin-arm64': { file: 'secretary-pavilion-tsnet-darwin-arm64', bundleName: 'tsnet-mobile' },
  'darwin-x64': { file: 'secretary-pavilion-tsnet-darwin-amd64', bundleName: 'tsnet-mobile' },
};

export function helperPlatformInfo(platformKey = 'linux-arm64') {
  return HELPER_PLATFORMS[String(platformKey || '')] || null;
}

export function helperBinaryPath(platformKey = 'linux-arm64') {
  const info = helperPlatformInfo(platformKey);
  if (!info) return '';
  if (platformKey === 'linux-arm64' && process.env.SECRETARY_TSNET_MOBILE_BIN) {
    return process.env.SECRETARY_TSNET_MOBILE_BIN;
  }
  return path.join(REPO_ROOT, 'tools', 'tsnet-mobile', info.file);
}

export function availableHelperPlatforms() {
  return Object.keys(HELPER_PLATFORMS).filter((k) => {
    const p = helperBinaryPath(k);
    return p && existsSync(p);
  });
}

export async function tailnetRemoteHost() {
  const fromEnv = String(process.env.SECRETARY_TSNET_REMOTE || '').trim();
  if (fromEnv) return fromEnv;
  try {
    const access = await import('./access.js');
    const st = await access.accessStatus();
    return String(st?.tailscale?.ip || st?.tailscale?.dnsName || '').trim();
  } catch {
    return '';
  }
}

function safeEndId(v) {
  return String(v || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, '-');
}

export { lanAddress };

/** 代理与 agent 客户端是否在同一台设备（仅本机回环地址的 MCP 手可手动开启后台保持连接）。 */
function isLocalConfiguredHand(endId) {
  const list = Array.isArray(getConfig().mcpHands) ? getConfig().mcpHands : [];
  const rec = list.find((x) => x && safeEndId(x.id) === endId);
  if (!rec) return false;
  try {
    const host = new URL(String(rec.url || rec.remoteUrl || '')).hostname;
    return ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host);
  } catch {
    return false;
  }
}

/** 已配置的手沿用现有桥接地址里的端口，避免与 agentTokens 历史分配的端口漂移。 */
function configuredBridgePort(endId) {
  const list = Array.isArray(getConfig().mcpHands) ? getConfig().mcpHands : [];
  const rec = list.find((x) => x && safeEndId(x.id) === endId);
  if (!rec) return 0;
  try {
    const u = new URL(String(rec.url || ''));
    const p = Number(u.port);
    if (Number.isInteger(p) && p >= 1024 && p <= 65535) return p;
  } catch {
    // ignore malformed url
  }
  return 0;
}

/** 与基础连接共用同一个 per-agent 专属密钥：一个 agent 只有一个专属密钥。 */
export async function ensureBridgeToken(endId) {
  const id = safeEndId(endId);
  if (!id) throw new Error('缺少端 id');
  const rec = await ensureAgentToken({ id });
  return rec.token;
}

export async function verifyBridgeToken(endId, token) {
  const id = safeEndId(endId);
  if (!id || !token) return false;
  const rec = await findAgentByToken(token);
  return Boolean(rec && rec.id === id && sha256Equal(rec.token, token));
}

// 公开下载（bundle / helper）改用一次性短码：绑定端与用途，5 分钟过期，单次使用，不把长期密钥放进 URL
const DOWNLOAD_CODE_TTL_MS = 5 * 60 * 1000;
const DOWNLOAD_CODE_MAX = 200;
const downloadCodes = new Map();

export function issueDownloadCode({ endId, platform = 'linux-arm64', wave = 'bundle' } = {}) {
  const id = safeEndId(endId);
  if (!id) throw new Error('缺少端 id');
  const now = Date.now();
  for (const [k, v] of downloadCodes) {
    if (!v || v.expiresAt <= now) downloadCodes.delete(k);
  }
  while (downloadCodes.size >= DOWNLOAD_CODE_MAX) {
    const first = downloadCodes.keys().next().value;
    downloadCodes.delete(first);
  }
  const code = crypto.randomBytes(24).toString('base64url');
  downloadCodes.set(code, {
    endId: id,
    platform: String(platform || 'linux-arm64'),
    wave: wave === 'helper' ? 'helper' : 'bundle',
    expiresAt: now + DOWNLOAD_CODE_TTL_MS,
  });
  return code;
}

function takeDownloadCode(code, wave) {
  const key = String(code || '').trim();
  if (!key) return null;
  const rec = downloadCodes.get(key);
  if (!rec) return null;
  if (rec.expiresAt <= Date.now()) {
    downloadCodes.delete(key);
    return null;
  }
  if (rec.wave !== wave) return null;
  downloadCodes.delete(key);
  return { ...rec };
}

function agentDefaults() {
  // 不为具体客户端写专属默认路径或配置格式：默认目录按 config.json 所在目录相对解析，真实路径由 agent 按自己环境写进 config
  return { skillsDir: './skills', roots: ['.'], cwd: '.', installDir: '' };
}

function guessAgent(endId, name) {
  const s = `${endId} ${name}`.toLowerCase();
  if (s.includes('operit')) return 'operit';
  if (s.includes('hermes')) return 'hermes';
  return 'generic';
}

// ---------- 无依赖 ZIP（store 模式） ----------
export function makeZip(entries) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const now = new Date();
  const dosTime = ((now.getHours() & 31) << 11) | ((now.getMinutes() & 63) << 5) | ((now.getSeconds() >> 1) & 31);
  const dosDate = (((now.getFullYear() - 1980) & 127) << 9) | (((now.getMonth() + 1) & 15) << 5) | (now.getDate() & 31);
  for (const ent of entries) {
    const name = Buffer.from(ent.name, 'utf8');
    const raw = Buffer.isBuffer(ent.data) ? ent.data : Buffer.from(String(ent.data ?? ''), 'utf8');
    const crc = crc32(raw);
    const deflated = deflateRawSync(raw, { level: 6 });
    const compressed = deflated.length < raw.length;
    const data = compressed ? deflated : raw;
    const method = compressed ? 8 : 0;
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(raw.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, data);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(dosTime, 12);
    central.writeUInt16LE(dosDate, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(raw.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cd.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cd, eocd]);
}

const BRIDGE_SRC_FILE = () => path.join(REPO_ROOT, 'bridge', 'bridge.mjs');
const BRIDGE_SUPERVISOR_FILE = () => path.join(REPO_ROOT, 'bridge', 'bridge-supervisor.mjs');

const INSTALL_MODES = {
  msg01: { label: '桥接 + 常驻桥接（不装远程）', remote: false, standalone: true, remoteOnly: false },
  msg02: { label: '桥接 + 常驻桥接 + 远程（安卓/Windows 常驻）', remote: true, standalone: true, remoteOnly: false },
  msg1: { label: '只装桥接', remote: false, standalone: false, remoteOnly: false },
  msg2: { label: '只装远程连接', remote: true, standalone: false, remoteOnly: true },
  msg3: { label: '先装桥接，探测后再自动续装对应版本远程', remote: true, standalone: false, remoteOnly: false },
};
export function installModeInfo(mode) {
  const key = String(mode || '').trim().toLowerCase();
  return INSTALL_MODES[key] ? { mode: key, ...INSTALL_MODES[key] } : null;
}

async function coreGuide(endIdRaw, opts = {}) {
  const endId = safeEndId(endIdRaw);
  if (!endId) throw new Error('缺少端 id');
  const reg = getRegistry();
  const rec = reg.ends?.[endId];
  if (!rec && opts.allowUnregistered !== true) throw new Error(`这个端还没接入代理: ${endId}（先让它在对话里连上代理）`);
  const name = String(opts.name || rec?.name || endId).trim() || endId;
  const agent = guessAgent(endId, name);
  const defs = agentDefaults();
  const token = await ensureBridgeToken(endId);
  const { bridgePort: allocatedBridgePort, mobilePort } = await ensureAgentPorts(endId);
  const bridgePort = configuredBridgePort(endId) || allocatedBridgePort;
  const wave = opts.wave === 'helper' ? 'helper' : 'mcp';
  const platform = String(opts.platform || 'linux-arm64');
  const platformInfo = helperPlatformInfo(platform);
  const writeConfig = opts.writeConfig === true;
  const adapter = wave === 'helper' && writeConfig ? String(opts.adapter || '').trim().toLowerCase() : '';
  const config = {
    id: endId,
    name,
    agent,
    host: '0.0.0.0',
    port: bridgePort,
    token,
    skillsDir: defs.skillsDir,
    roots: defs.roots,
    allowExec: true,
    execTimeoutMs: 60000,
    cwd: defs.cwd,
    connection: { adapter, configPath: '', command: '' },
    attachmentPathMap: [],
  };
  const cfg = getConfig();
  const lan = lanAddress();
  const proxyPort = Number(cfg.port) || 18787;
  const remoteHost = wave === 'helper' ? await tailnetRemoteHost() : '';
  const helperBin = wave === 'helper' ? helperBinaryPath(platform) : '';
  const hasHelperBinary = Boolean(helperBin && existsSync(helperBin));
  const bundleName = platformInfo?.bundleName || 'tsnet-mobile';
  const tsnetMobile = {
    enabled: wave === 'helper' && Boolean(remoteHost),
    binary: `./${bundleName}`,
    hostname: `sp-${endId}`.slice(0, 63),
    remoteHost,
    remotePort: proxyPort,
    localHost: '127.0.0.1',
    localPort: mobilePort,
    stateDir: './.tsnet-mobile',
  };
  config.tsnetMobile = tsnetMobile;
  const bundleCode = issueDownloadCode({ endId, wave: 'bundle' });
  const publicBundleUrl = `http://${lan}:${proxyPort}/v1/mcp-bridge/bundle?code=${encodeURIComponent(bundleCode)}`;
  const suggestedUrl = `http://${lan}:${bridgePort}/mcp`;
  const localhostUrl = `http://127.0.0.1:${bridgePort}/mcp`;

  const standaloneAllowed = isLocalConfiguredHand(endId);
  const modeInfo = installModeInfo(opts.mode);
  const standalone = modeInfo ? modeInfo.standalone : opts.standalone === true;
  const handRec = (Array.isArray(getConfig().mcpHands) ? getConfig().mcpHands : []).find((x) => x && safeEndId(x.id) === endId);
  const withRemote = modeInfo ? modeInfo.remote : opts.withRemote === undefined ? handRec?.autoRemote !== false : opts.withRemote !== false;
  const remoteOnly = modeInfo ? modeInfo.remoteOnly : false;
  if (standalone && !standaloneAllowed && !modeInfo) {
    throw new Error('仅当代理与 agent 客户端在同一台设备时，才可开启“关闭客户端后也保持连接”');
  }
  const lifecycleHint = standalone
    ? '已手动开启“关闭客户端后也保持连接”（仅同设备）：除随客户端启动的配置外，再额外配置后台常驻/开机自启，以不带 --stdio 的方式运行桥接。'
    : '默认与客户端启动绑定：桥接作为客户端自己的 MCP server 用 --stdio 随客户端启动/退出；不要额外创建开机自启、计划任务或独立后台常驻进程。';
  const standaloneStep = standalone
    ? '（手动选项已开启）额外配置后台常驻/开机自启：使用 node bridge-supervisor.mjs --config config.json（不带 --stdio）在后台运行；Windows 可用启动目录隐藏脚本或计划任务，Linux/macOS 用 systemd/nohup。不需要时在管理端取消该选项并按提示停用。'
    : '';
  const installStep = '安装位置由 agent 按当前环境自行决定：选一个当前环境里可写、适合常驻的目录即可。';

  let tutorial;
  let prompt;
  if (wave === 'mcp') {
    const spoken = modeInfo?.mode
      ? modeInfo.mode
      : withRemote
        ? `帮我把秘书阁的桥接和远程连接装上${standalone ? '，关闭客户端后也保持连接' : ''}`
        : `帮我把秘书阁的桥接装上，不用远程连接${standalone ? '，关闭客户端后也保持连接' : ''}`;
    tutorial = [
      `确认 ${name} 已经接上代理并能正常对话。`,
      `对 ${name} 只发一句：「${spoken}」——TA 会自己向代理查询最新安装说明并完成安装。`,
      remoteOnly
        ? 'msg2 只装远程连接：桥接只作为远程助手的运行宿主，连上后代理会自动下发远程助手并关闭桥接工具，只保留远程通道（消息/传文件）；最后只需登录一次。'
        : withRemote
          ? '桥接连上后，管理端会自动探测环境并下发远程连接助手；最后只需完成一次 Tailscale 登录（管理端会弹出二维码，或按输出打开 AUTH_URL / 填授权密钥）。'
        : standalone
            ? '常驻桥接：不推送远程助手；关闭客户端后仍保持桥接连接（Windows 与安卓/Termux proot 均可用对应自启方式）。'
            : '只装桥接：不推送远程助手，秘书阁通过局域网/本机直接调用工具。',
      '需要手动兜底时可下载桥接压缩包（bridge-supervisor.mjs + bridge.mjs + config.json + README），放到 agent 设备解压。',
      '装好后回到本页点「好了，已装好桥接」保存桥接地址并开始连接。',
    ];
    prompt = spoken;
  } else {
    const helperNotes = [];
    if (!platformInfo) helperNotes.push(`平台 ${platform} 暂无对应助手版本。`);
    else if (!hasHelperBinary) helperNotes.push(`电脑端尚未准备 ${platform} 版助手二进制（需先构建/放置）。`);
    if (tsnetMobile.enabled) {
      helperNotes.push(
        `助手就绪后该 agent 的模型接口可改为 http://127.0.0.1:${mobilePort}/v1（密钥仍是该 agent 专属密钥）；电脑端 tailnet 节点为 ${remoteHost}:${proxyPort}。`,
        '首次启动按桥接输出里的 AUTH_URL 登录 Tailscale 授权一次（或在 config 填 authKey）。',
      );
    } else {
      helperNotes.push('电脑端内置 Tailscale 尚未就绪：本包已预留配置但助手暂不会启动；先启用 Tailscale 后重试。');
    }
    helperNotes.push(
      adapter
        ? `带自动改配置适配器（${adapter}）：桥接启动后代理可下发 apply_connection 自动改写模型配置。`
        : '仅隧道版（不带自动改配置）：不碰 agent 配置文件，模型地址需由 agent 自适配脚本或手动处理。',
    );
    tutorial = [
      '这是第二波远程连接助手更新包（不是第一次安装 MCP 桥接用的包）；请已有桥接后再推送。',
      `解压覆盖现有桥接目录：更新 config.json、加入 ${bundleName}，然后重启桥接插件/进程（或由代理端通过 install_remote_helper 直接推送，无需手工）。`,
      ...helperNotes,
      '桥接重启后回到管理端设备行查看「远程助手」状态；首次登录可点「Tailscale 登录」打开 AUTH_URL。',
      adapter
        ? '助手就绪后可在设备行点「下发远程配置」让代理改写该 agent 的模型配置。'
        : '此版本不带自动改配置；需要切模型地址时交给 agent 的自适配脚本或手动填写。',
    ];
    prompt = [
      `这是秘书阁「第二波远程连接助手」更新包（当前客户端：${name}；${platform} · ${writeConfig ? '带自动改配置' : '仅隧道'}）。`,
      `1) 把本包解压覆盖进现有桥接目录（不知道在哪就用 config.json 的 cwd/skillsDir 或之前安装时告诉我的路径），覆盖后应包含更新后的 config.json、${bundleName} 和 README.txt；保留原 skillsDir/roots/token 不要改。`,
      '2) 重启该桥接插件/进程；若代理端已走 install_remote_helper 推送，则无需手工解压/重启。',
      ...helperNotes,
      `3) 完成后告诉我：第二波助手已部署、桥接状态、平台 ${platform}、适配器 ${adapter || '无'}。`,
    ].join('\n');
  }
  return {
    endId,
    name,
    agent,
    wave,
    platform,
    writeConfig,
    adapter,
    config,
    tsnetMobile,
    standaloneAllowed,
    standalone,
    withRemote,
    remoteOnly,
    mode: modeInfo?.mode || (remoteOnly ? 'msg2' : standalone ? (withRemote ? 'msg02' : 'msg01') : withRemote ? 'msg3' : 'msg1'),
    hasHelperBinary,
    bundleName,
    installDir: defs.installDir,
    suggestedUrl,
    localhostUrl,
    publicBundleUrl,
    tutorial,
    prompt: wave === 'helper' ? `${BRIDGE_SETUP_MARKER}\n${prompt}` : prompt,
  };
}

/** 给已接入 agent 的实时安装步骤（供 proxy__bridge_setup 工具与压缩包 README 共用）。 */
function agentSetupLines(guide) {
  const c = guide.config;
  const lifecycle = guide.standalone
    ? '已开启常驻桥接（关闭客户端后也保持连接）：由外壳 bridge-supervisor.mjs 以后台方式常驻，不跟随客户端启停。'
    : '本模式不是常驻：把桥接注册为当前客户端自己的 MCP server（如果有 MCP 配置入口），command 用 node，args 为 ["<安装目录>/bridge-supervisor.mjs", "--config", "<安装目录>/config.json", "--stdio"]，只随客户端启动/退出；不要额外创建开机自启、计划任务、VBS/launchd/Termux:Boot/service.d 脚本或独立后台常驻进程，也不要自行考虑常驻。';
  const standaloneText = guide.standalone
    ? [
        '（常驻）不要用 --stdio 绑在任何客户端上，用外壳 `node bridge-supervisor.mjs --config config.json` 后台运行并开机自启：',
        'Windows：在启动目录放隐藏 VBS 脚本，或用计划任务在登录时运行该命令（示例：WScript.Shell.Run "node <安装目录>/bridge-supervisor.mjs --config <安装目录>/config.json", 0, False）。',
        '安卓二选一：',
        'A. 无 root：装独立 Termux 与同来源的 Termux:Boot；Termux 内 `pkg install nodejs`，把桥接目录放到 Termux 家目录；写启动脚本（#!/data/data/com.termux/files/usr/bin/sh，先 `termux-wake-lock`，再 `cd <安装目录> && nohup node bridge-supervisor.mjs --config config.json >>bridge.log 2>&1 &`）放进 ~/.termux/boot/，开机自动拉起；Termux 是独立 UID，关掉 agent 客户端不会被一起杀。',
        'B. 有 root：写 Magisk/KernelSU 的 /data/adb/service.d/sp-bridge.sh（#!/system/bin/sh，chmod 755，同样后台启动 `node bridge-supervisor.mjs --config config.json` 并重定向日志；Node 用 root 可执行的绝对路径），由 root 开机拉起，不依赖任何客户端 App。',
        '不要把常驻进程只放在 agent 客户端自带 proot 里（会随 App 被系统按 UID 杀掉，不算常驻）；Linux 用 systemd，macOS 用 launchd/nohup。以后「更新桥接部件」只替换内层 bridge.mjs，由外壳自动热重启，不需要再重启客户端或外壳。',
      ].join(' ')
    : '';
  const modeLabel = INSTALL_MODES[guide.mode]?.label || guide.mode || '';
  const strictNote = `【模式约束】本次严格按 ${guide.mode}（${modeLabel}）执行：${guide.standalone ? '包含常驻/自启，按第 2 步配置。' : '不是常驻模式，不要做任何常驻/自启配置。'} 不要自行改成其它模式。直接按下面步骤做，不要先检查现有桥接/远程助手状态、不要比版本号或 diff 新旧文件、不要额外多轮自测；覆盖桥接文件与清理旧版备份/临时文件已获授权，仅在安装目录内按步骤操作，无需再确认（新版本没起来时保留备份）。`;
  return [
    strictNote,
    `1) 选一个当前环境里可写、适合长期使用的目录作为安装目录（下称 <安装目录>），下载 "${guide.publicBundleUrl}" 并解压得到 bridge-supervisor.mjs、bridge.mjs、config.json、README.txt；下载地址是电脑局域网地址，仅同局域网可直接下载，下载失败就说明情况，并从秘书阁管理端下载桥接压缩包后告知路径。`,
    `2) ${lifecycle}${standaloneText ? ` ${standaloneText}` : ''} config.json 里的 skillsDir/roots/cwd 是代理预填默认值，路径不符合当前环境时按实际改成可用目录（改后说明一下）。`,
    `3) 不要修改 config.json 的 id/token/port；${c.port} 端口被占用就如实说明，不要擅自换端口（管理端按这个端口找桥接）。这个 token 就是当前客户端的专属密钥（和基础连接共用），不要把它复述到对话里。`,
    `4) 自适配（重要）：你比代理更清楚当前客户端的环境，自行决定本地路径/技能目录，并创建一个配置改写脚本（启动/常驻方式严格按第 2 步，不要自行增减）。把 config.json 的 connection 设为 {"adapter":"custom","command":"运行该脚本的命令"}；脚本读取环境变量 SP_BASE_URL、SP_API_KEY、SP_MODEL（另有 SP_CONNECTION_JSON），先备份再改写当前客户端的模型接口配置，成功退出码 0。附件映射（必须）：只要当前客户端发附件时消息里只有本机/虚拟路径（不是随消息带内容的文件块），就必须在 config.json 的 attachmentPathMap 里写入该客户端保存附件的目录前缀映射（[{"from":"客户端报出的路径前缀/","to":"桥接环境实际可读目录/"}]，同一路径也照写 from/to 相同）；即使桥接进程能直接读到该路径也必须写——桥接 1.3.0+ 只允许读取 roots 与 attachmentPathMap 覆盖的路径，否则 /fs/raw 与 fs_read_attachment 都会拒绝，单发附件会保存失败。不确定当前客户端发附件的方式时按路径占位保守处理：按你对该客户端的了解映射它保存附件的目录前缀（一般在客户端自己的数据/profile 目录下，目录还没创建也可以先写），能查看客户端目录就先确认实际位置再填，不要靠猜。代理只按这条通用契约读取，不要求你迁就任何固定格式；完成后重启桥接并简述平台/配置路径/脚本命令以及填写的 attachmentPathMap。`,
    `5) 启动桥接并确认监听 http://<本机局域网IP>:${c.port}/mcp（启动方式与第 2 步一致）；若设备上已有旧桥接（换装/升级）：先停掉旧进程，备份旧 config.json，用本次包覆盖 bridge-supervisor.mjs、bridge.mjs 与 config.json（id/token/port 以本次包为准），旧 config.json 里已改好的 skillsDir/roots/cwd/connection/attachmentPathMap 要合并保留并按第 2、4 步重新核对，再按第 2 步启动。`,
    guide.remoteOnly
      ? '6) 本模式只装远程连接：桥接连上后，代理会自动下发对应的远程连接助手，随后自动关闭桥接工具（只保留远程通道/消息/传文件）；最后只需完成一次 Tailscale 登录（打开输出里的 AUTH_URL 或管理端弹出的二维码扫码；也可用授权密钥）。'
      : guide.withRemote
        ? '6) 桥接连上后，代理会自动探测平台并下发对应的远程连接助手；不需要手动推送，只需完成一次 Tailscale 登录（打开输出里的 AUTH_URL 或管理端弹出的二维码扫码；也可用授权密钥）。'
        : guide.standalone
          ? '6) 本模式只装桥接并开启常驻（关闭客户端后也保持连接）；不安装远程连接助手，也没有额外登录步骤。'
          : '6) 本模式只装桥接：管理端不装远程连接助手，代理直接通过局域网/本机调用本机工具。',
    '7) 换装/升级时：确认新版本已正常运行（桥接连上或健康检查正常）后，清理旧版备份与临时文件——安装目录里的 config.json.bak.*、*.bak-*、*.bak.*、*.backup-*，以及本次下载/解压产生的压缩包与临时目录；只保留当前版本的 bridge-supervisor.mjs、bridge.mjs、config.json、README.txt、适配脚本、tsnet-mobile 与 .tsnet-mobile/ 登录态、skills/。开机自启位置（如 Windows 启动目录）只保留当前生效的启动脚本，旧版启动脚本的备份放进安装目录或确认新版正常后删掉，不要把 *.bak-* 备份留在启动目录，否则登录时会被系统当作待打开文件弹窗。新版本没正常运行时保留备份用于回滚，不要清理。',
    '8) 完成后汇报：桥接已运行、安装目录与技能目录、旧版备份是否已清理；管理端会自动探测并连上，不需要再点确认按钮。',
  ];
}

/** 给内置代理工具 proxy__bridge_setup 的最新安装说明（按当前手实时生成，不落盘）。 */
export async function buildAgentSetup(endIdRaw, opts = {}) {
  const id = safeEndId(endIdRaw);
  if (!id) throw new Error('缺少当前手 id');
  const modeInfo = installModeInfo(opts.mode);
  let withRemote = typeof opts.withRemote === 'boolean' ? opts.withRemote : undefined;
  if (modeInfo) withRemote = modeInfo.remote;
  if (withRemote === undefined) {
    const list = Array.isArray(getConfig().mcpHands) ? getConfig().mcpHands : [];
    const rec = list.find((x) => x && safeEndId(x.id) === id);
    withRemote = rec?.autoRemote !== false;
  }
  if (modeInfo) {
    const mcpHands = await import('./mcpHands.js');
    await mcpHands.setInstallMode(id, modeInfo.mode).catch(() => {});
  }
  const guide = await coreGuide(id, {
    wave: 'mcp',
    ...(modeInfo ? { mode: modeInfo.mode } : {}),
    standalone: modeInfo ? modeInfo.standalone : opts.standalone === true,
    withRemote,
    allowUnregistered: true,
    ...(opts.name ? { name: opts.name } : {}),
  });
  const { token: _token, ...safeConfig } = guide.config;
  return {
    ok: true,
    endId: guide.endId,
    name: guide.name,
    mode: guide.mode,
    spoken: guide.prompt,
    steps: agentSetupLines(guide),
    bundleUrl: guide.publicBundleUrl,
    bundleFilename: `sp-bridge-${guide.endId}.zip`,
    suggestedUrl: guide.suggestedUrl,
    localhostUrl: guide.localhostUrl,
    withRemote: guide.withRemote,
    remoteOnly: guide.remoteOnly === true,
    standalone: guide.standalone,
    config: safeConfig,
    files: ['bridge-supervisor.mjs', 'bridge.mjs', 'config.json', 'README.txt'],
    hint: '下载包里的 config.json 已填好专属密钥；不要把密钥复述到对话里。',
  };
}

async function bundleEntries(guide) {
  const bridgeSrc = await fs.readFile(BRIDGE_SRC_FILE(), 'utf8');
  const supervisorSrc = await fs.readFile(BRIDGE_SUPERVISOR_FILE(), 'utf8');
  const configText = `${JSON.stringify(guide.config, null, 2)}\n`;
  const tm = guide.config.tsnetMobile || {};
  const readme =
    guide.wave === 'helper'
      ? [
          `# 秘书阁桥接程序（${guide.name}）`,
          '',
          ...guide.tutorial.map((s, i) => `${i + 1}. ${s}`),
          '',
          '## 配置',
          '```json',
          configText.trim(),
          '```',
          '',
          '## 启动',
          '```',
          `node bridge-supervisor.mjs --config config.json`,
          '```',
          '',
          '## 第二波：远程连接助手（tsnet-mobile）',
          tm.enabled
            ? `本包含 ${guide.bundleName || 'tsnet-mobile'}；桥接启动时会自动拉起并跟随桥接退出，崩了自动重启。首次启动按输出里的 AUTH_URL 登录一次 Tailscale；就绪后手机 agent 模型接口可填 http://127.0.0.1:${tm.localPort}/v1。`
            : '电脑端内置 Tailscale 尚未就绪，tsnetMobile 暂未启用；在电脑端启用 Tailscale 后重新生成。',
          '',
        ].join('\n')
      : [
          `# 秘书阁桥接程序（${guide.name}）`,
          '',
          ...agentSetupLines(guide),
          '',
          '## 配置',
          '```json',
          configText.trim(),
          '```',
          '',
          '## 启动',
          '```',
          `node bridge-supervisor.mjs --config config.json`,
          '```',
          '',
          '## 连接地址',
          `- 局域网：${guide.suggestedUrl}`,
          `- 同一台电脑：${guide.localhostUrl}`,
          '',
          '## 远程连接助手',
          guide.withRemote
            ? '桥接连上后，代理会自动探测本机平台并下发对应的远程助手；最后只需完成一次 Tailscale 登录（打开输出里的 AUTH_URL 或管理端弹出的二维码；也可用授权密钥）。'
            : '管理端已关闭自动远程助手；本次只运行桥接。',
          '',
        ].join('\n');
  const entries = [
    { name: 'bridge-supervisor.mjs', data: Buffer.from(supervisorSrc, 'utf8') },
    { name: 'bridge.mjs', data: Buffer.from(bridgeSrc, 'utf8') },
    { name: 'config.json', data: Buffer.from(configText, 'utf8') },
    { name: 'README.txt', data: Buffer.from(readme, 'utf8') },
  ];
  if (guide.wave === 'helper') {
    const binPath = helperBinaryPath(guide.platform);
    if (binPath && existsSync(binPath)) {
      entries.push({ name: guide.bundleName || 'tsnet-mobile', data: await fs.readFile(binPath) });
    }
  }
  return entries;
}

export async function buildGuide(endId, opts = {}) {
  const guide = await coreGuide(endId, opts);
  const entries = await bundleEntries(guide);
  const helper = guide.wave === 'helper';
  const filename = helper
    ? `sp-helper-${guide.endId}-${guide.platform}${guide.writeConfig ? '-write' : '-tunnel'}.zip`
    : `sp-bridge-${guide.endId}.zip`;
  return {
    ok: true,
    ...guide,
    files: entries.map((e) => ({ path: e.name, size: e.data.length })),
    bundleUrl: helper
      ? `/v1/admin/mcp-hands/helper-bundle?endId=${encodeURIComponent(guide.endId)}&platform=${encodeURIComponent(guide.platform)}&writeConfig=${guide.writeConfig ? 1 : 0}&adapter=${encodeURIComponent(guide.adapter || '')}`
      : `/v1/admin/mcp-hands/bundle?endId=${encodeURIComponent(guide.endId)}`,
    bundleFilename: filename,
  };
}

export async function buildBundle(endId, opts = {}) {
  const guide = await coreGuide(endId, opts);
  const entries = await bundleEntries(guide);
  const helper = guide.wave === 'helper';
  const filename = helper
    ? `sp-helper-${guide.endId}-${guide.platform}${guide.writeConfig ? '-write' : '-tunnel'}.zip`
    : `sp-bridge-${guide.endId}.zip`;
  return { filename, buffer: makeZip(entries), guide: { ...guide, files: entries.map((e) => ({ path: e.name, size: e.data.length })) } };
}

export async function buildHelperBundle(endId, opts = {}) {
  const built = await buildBundle(endId, { ...opts, wave: 'helper' });
  return { ok: true, filename: built.filename, buffer: built.buffer, guide: built.guide };
}

function sendZip(res, filename, buffer) {
  res.writeHead(200, {
    'Content-Type': 'application/zip',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Content-Length': buffer.length,
    'Cache-Control': 'no-store',
  });
  res.end(buffer);
}

/** 公开下载（免代理 authToken）：只认一次性短码，码里已绑定端与用途。 */
export async function handlePublicBundle(req, res, url) {
  try {
    const rec = takeDownloadCode(url.searchParams.get('code') || '', 'bundle');
    if (!rec) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'invalid or expired download code' }));
      return;
    }
    const { filename, buffer } = await buildBundle(rec.endId);
    sendZip(res, filename, buffer);
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: e.message }));
  }
}

/** 管理端下载（走代理鉴权）。 */
export async function handleAdminBundle(req, res, url) {
  const endId = url.searchParams.get('endId') || url.searchParams.get('end') || '';
  try {
    const { filename, buffer } = await buildBundle(endId);
    sendZip(res, filename, buffer);
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: e.message }));
  }
}

/** 公开下载第二波助手二进制（免代理 authToken）：只认一次性短码，平台已绑在码里；供桥接自身通过 install_remote_helper 拉取。 */
export async function handlePublicHelper(req, res, url) {
  try {
    const rec = takeDownloadCode(url.searchParams.get('code') || '', 'helper');
    if (!rec) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'invalid or expired download code' }));
      return;
    }
    const platform = rec.platform;
    const info = helperPlatformInfo(platform);
    const bin = helperBinaryPath(platform);
    if (!info || !bin || !existsSync(bin)) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: `没有 ${platform} 版助手二进制` }));
      return;
    }
    const buffer = await fs.readFile(bin);
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': buffer.length,
      'Content-Disposition': `attachment; filename="${info.bundleName}"`,
      'Cache-Control': 'no-store',
    });
    res.end(buffer);
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: e.message }));
  }
}

/** 管理端下载第二波助手更新包（走代理鉴权；可选平台/带不带自动改配置）。 */
export async function handleAdminHelperBundle(req, res, url) {
  try {
    const endId = url.searchParams.get('endId') || url.searchParams.get('end') || '';
    const platform = String(url.searchParams.get('platform') || 'linux-arm64');
    const writeConfig = /^(1|true|yes)$/i.test(String(url.searchParams.get('writeConfig') || ''));
    const adapter = String(url.searchParams.get('adapter') || '').trim();
    const built = await buildHelperBundle(endId, { platform, writeConfig, adapter });
    sendZip(res, built.filename, built.buffer);
  } catch (e) {
    res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ ok: false, error: e.message }));
  }
}
