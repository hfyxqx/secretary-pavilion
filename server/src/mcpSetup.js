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

/** 与普通连接共用同一个 per-agent 专属口令：一个 agent 只有一个口令。 */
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

// 公开下载（bundle / helper）改用一次性短码：绑定端与用途，5 分钟过期，单次使用，不把长期口令放进 URL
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

function agentDefaults(agent) {
  if (agent === 'operit') {
    return {
      skillsDir: '/sdcard/Download/Operit/skills',
      roots: ['/sdcard/Download/Operit'],
      cwd: '/sdcard/Download/Operit',
      installDir: '/sdcard/Download/Operit/bridge',
    };
  }
  if (agent === 'hermes') {
    const envHome = String(process.env.HERMES_HOME || '').trim();
    if (envHome) {
      const home = path.resolve(envHome);
      return {
        skillsDir: path.join(home, 'skills'),
        roots: [home],
        cwd: '~',
        installDir: '~/.hermes/sp-bridge',
      };
    }
    return {
      skillsDir: '~/.hermes/skills',
      roots: ['~/.hermes'],
      cwd: '~',
      installDir: '~/.hermes/sp-bridge',
    };
  }
  // 未适配的客户端：不猜系统与家目录，默认目录按 config.json 所在目录相对解析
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

async function coreGuide(endIdRaw, opts = {}) {
  const endId = safeEndId(endIdRaw);
  if (!endId) throw new Error('缺少端 id');
  const reg = getRegistry();
  const rec = reg.ends?.[endId];
  if (!rec) throw new Error(`这个端还没接入代理: ${endId}（先让它在对话里连上代理）`);
  const name = rec.name || endId;
  const agent = guessAgent(endId, name);
  const defs = agentDefaults(agent);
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
  const standalone = opts.standalone === true;
  if (standalone && !standaloneAllowed) {
    throw new Error('仅当代理与 agent 客户端在同一台设备时，才可开启“关闭客户端后也保持连接”');
  }
  const lifecycleHint = standalone
    ? '已手动开启“关闭客户端后也保持连接”（仅同设备）：除随客户端启动的配置外，再额外配置后台常驻/开机自启，以不带 --stdio 的方式运行桥接。'
    : '默认与客户端启动绑定：桥接作为客户端自己的 MCP server 用 --stdio 随客户端启动/退出；不要额外创建开机自启、计划任务或独立后台常驻进程。';
  const standaloneStep = standalone
    ? '（手动选项已开启）额外配置后台常驻/开机自启：使用 node bridge.mjs --config config.json（不带 --stdio）在后台运行；Windows 可用启动目录隐藏脚本或计划任务，Linux/macOS 用 systemd/nohup。不需要时在管理端取消该选项并按提示停用。'
    : '';
  const installStep =
    agent === 'operit'
      ? '安装位置由 agent 按手机环境自行决定；在 Operit 的 MCP 页面导入本地插件并部署，桥接作为本地 MCP 插件随 Operit 启动/退出，不额外配置开机自启或独立后台进程。'
      : agent === 'hermes'
        ? `${name} 的安装位置由 agent 按当前环境决定；默认把桥接注册为 Hermes 自己的 MCP server（config.yaml 的 mcp_servers.sp-bridge），随 Hermes 客户端启动/退出，不另建开机自启或后台常驻进程；技能目录按实际确认：默认 ~/.hermes/skills，环境变量 HERMES_HOME 存在时为 $HERMES_HOME/skills（config.json 的 skillsDir/roots 可按实际调整）。`
        : `${name} 的安装目录由 agent 按当前环境决定；默认注册为客户端自己的 MCP server（stdio 方式随客户端启动/退出，不另建开机自启或后台常驻进程）。`;

  let tutorial;
  let prompt;
  if (wave === 'mcp') {
    tutorial = [
      `确认 ${name} 已经连过代理（能正常和它对话；只接了普通连接也可以先装桥接）。`,
      `第一波只装 MCP 桥接：点「复制给它的提示词」发给 ${name}，或下载桥接压缩包（bridge.mjs + config.json + 说明）。`,
      installStep,
      lifecycleHint,
      ...(standaloneStep ? [standaloneStep] : []),
      `桥接跑起来后，连接地址用 ${suggestedUrl}（和代理同一台电脑就用 ${localhostUrl}），令牌已经在压缩包的 config.json 里。`,
      '回到本页点这个 agent 行的「安装桥接…」，看完教程点「好了，已装好桥接」（相当于保存地址并连接）：显示「桥接已连接」就能直接派工具和发技能了。',
      '桥接连上后代理会通过 MCP 只读探测宿主系统与配置可写性，再在设备行里按结果选择推送第二波远程连接助手（不同平台 / 带不带自动改配置）。',
    ];
    const step2 =
      agent === 'hermes'
        ? `2) 先确认 Hermes 实际技能目录：以你所在环境的 HERMES_HOME 为准（存在则为 $HERMES_HOME/skills，否则默认 ~/.hermes/skills）；config.json 里预填的只是参考，有出入就改成实际目录（并把该目录加进 roots）。默认和 Hermes 客户端启动绑定：把桥接注册进 Hermes 的 config.yaml（路径按 HERMES_HOME 实际位置：存在则 $HERMES_HOME/config.yaml，否则默认 ~/.hermes/config.yaml）的 mcp_servers 段，改前先备份原文件、保留其它配置和注释，加入：
mcp_servers:
  sp-bridge:
    command: node
    args: ["<安装目录>/bridge.mjs", "--config", "<安装目录>/config.json", "--stdio"]
Hermes 启动时会拉起桥接，退出时关闭桥接；不要创建开机自启、计划任务或独立后台常驻进程。确认桥接输出出现 listening。`
        : `2) 默认和客户端启动绑定：把桥接注册为当前客户端自己的 MCP server（如果有 MCP 配置入口，填 command: node，args: ["<安装目录>/bridge.mjs", "--config", "<安装目录>/config.json", "--stdio"]，随客户端启动/退出）；如果客户端没有自动启动入口，也只在客户端运行期间用 --stdio 启动，不要创建开机自启、计划任务或独立后台常驻进程。config.json 里的 skillsDir/roots/cwd 是代理预填的默认值，路径不存在或不符合当前环境时按实际改成可用目录（改后告诉我）。`;
    const downloadNote = '下载地址是电脑的局域网地址，仅当前设备与电脑在同一局域网时可直接下载';
    prompt =
      agent === 'operit'
        ? [
            `在这台设备上（当前客户端：${name}）帮我安装「秘书阁桥接程序」并让它${standalone ? '随 Operit 启动并额外后台常驻（已手动开启同设备保持连接）' : '随 Operit 启动/退出（默认不要后台常驻）'}（第一波：只装本地 MCP 插件，同时对外监听 ${bridgePort} 供秘书阁连接；暂不带远程助手）。`,
            `1) 选一个当前环境里可写、适合常驻的目录作为安装目录（下称 <安装目录>），建好后下载安装包并解压进去：用当前环境可用的方式下载 "${publicBundleUrl}"（${downloadNote}，例如 curl -fsSL "${publicBundleUrl}" -o sp-bridge.zip；连不上或失败就让我从秘书阁管理端下载 zip 放到设备后告诉你路径），应得到 bridge.mjs、config.json。`,
            `2) 在 Operit 的 MCP 页面用“配置导入”加入本地插件并启用/部署（把下面 JSON 里的 <安装目录> 换成你实际选的目录）：`,
            JSON.stringify({ mcpServers: { 'sp-bridge': { command: 'node', args: ['<安装目录>/bridge.mjs', '--config', '<安装目录>/config.json', '--stdio'] } } }, null, 2),
            `2b) ${lifecycleHint}${standaloneStep ? ` ${standaloneStep}` : ''}`,
            `3) 确认插件显示运行中；不要改 config.json 的 id/token/port。config.json 里的 skillsDir/roots/cwd 是代理预填的默认值，如果路径不存在或不符合当前环境，按实际改成可用目录（改后告诉我）。${bridgePort} 被占用就告诉我，不要擅自换端口（管理端按这个端口找桥接）。`,
            `4) 自适配（重要）：你比代理更清楚当前客户端的环境，自行决定本地路径/常驻方式/技能目录，并创建一个配置改写脚本。把 config.json 的 connection 设为 {"adapter":"custom","command":"运行该脚本的命令"}；脚本读取环境变量 SP_BASE_URL、SP_API_KEY、SP_MODEL（另有 SP_CONNECTION_JSON），先备份再改写当前客户端的模型接口配置，成功退出码 0。若当前客户端把附件写成消息里的本机/虚拟路径（不是随消息带内容的文件块），且该路径在桥接环境不能直接读到，就在 config.json 的 attachmentPathMap 里加前缀映射（[{"from":"客户端报出的路径前缀/","to":"桥接环境实际可读目录/"}]），代理只按这条通用契约读取。代理只按此契约调用，不要求你迁就任何固定格式；完成后重启桥接并简述平台/配置路径/脚本命令。`,
            `5) 完成后告诉我：桥接已运行、监听地址 http://<设备局域网IP>:<port>/mcp、你实际使用的安装目录与技能目录；并提醒我回秘书阁管理端「Agent 与工具」里 ${name} 那一行点「安装桥接…」→「好了，已装好桥接」保存桥接地址（否则管理端仍显示未装桥接）。后续管理端会通过 MCP 探测环境并按需推送第二波远程连接助手（tsnetMobile/connection 由代理或配置脚本维护）。`,
          ].join('\n')
        : [
            `在这台设备上（当前客户端：${name}）帮我安装「秘书阁桥接程序」并让它${standalone ? '随客户端启动并额外后台常驻（已手动开启同设备保持连接）' : '随客户端启动/退出（默认不要后台常驻）'}（第一波：只装 MCP server，让秘书阁可以无对话调用本机工具、读写文件、执行命令并接收技能；暂不带远程助手）。`,
            `1) 选一个当前环境里可写、适合常驻的目录作为安装目录（下称 <安装目录>），建好后下载安装包并解压进去：用当前环境可用的方式下载 "${publicBundleUrl}"（${downloadNote}，例如 curl -fsSL "${publicBundleUrl}" -o sp-bridge.zip，Windows 可用 Invoke-WebRequest -Uri "${publicBundleUrl}" -OutFile sp-bridge.zip；连不上或失败就让我从秘书阁管理端下载 zip 后告诉你 zip 路径），应得到 bridge.mjs、config.json。`,
            step2,
            `2b) ${lifecycleHint}${standaloneStep ? ` ${standaloneStep}` : ''}`,
            `3) 不要修改 config.json 的 id/token/port；${bridgePort} 端口被占用就告诉我，不要擅自换端口（管理端按这个端口找桥接）。这个 token 就是当前客户端的专属口令（和普通连接用的是同一个）。`,
            `4) 自适配（重要）：你比代理更清楚当前客户端的环境，自行决定本地路径/常驻方式/技能目录，并创建一个配置改写脚本。把 config.json 的 connection 设为 {"adapter":"custom","command":"运行该脚本的命令"}；脚本读取环境变量 SP_BASE_URL、SP_API_KEY、SP_MODEL（另有 SP_CONNECTION_JSON），先备份再改写当前客户端的模型接口配置，成功退出码 0。若当前客户端把附件写成消息里的本机/虚拟路径（不是随消息带内容的文件块），且该路径在桥接环境不能直接读到，就在 config.json 的 attachmentPathMap 里加前缀映射（[{"from":"客户端报出的路径前缀/","to":"桥接环境实际可读目录/"}]），代理只按这条通用契约读取。代理只按此契约调用，不要求你迁就任何固定格式；完成后重启桥接并简述平台/配置路径/脚本命令。`,
            `5) 完成后告诉我：桥接已运行、监听地址 http://<本机局域网IP>:<port>/mcp、你实际使用的安装目录与技能目录；并提醒我回秘书阁管理端「Agent 与工具」里 ${name} 那一行点「安装桥接…」→「好了，已装好桥接」保存桥接地址（否则管理端仍显示未装桥接）。后续管理端会通过 MCP 探测环境并按需推送第二波远程连接助手（tsnetMobile/connection 由代理或配置脚本维护）。`,
          ].join('\n');
  } else {
    const helperNotes = [];
    if (!platformInfo) helperNotes.push(`平台 ${platform} 暂无对应助手版本。`);
    else if (!hasHelperBinary) helperNotes.push(`电脑端尚未准备 ${platform} 版助手二进制（需先构建/放置）。`);
    if (tsnetMobile.enabled) {
      helperNotes.push(
        `助手就绪后该 agent 的模型接口可改为 http://127.0.0.1:${mobilePort}/v1（口令仍是该 agent 专属口令）；电脑端 tailnet 节点为 ${remoteHost}:${proxyPort}。`,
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
      '桥接重启后回到管理端设备行查看「手机助手」状态；首次登录可点「Tailscale 登录」打开 AUTH_URL。',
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
    hasHelperBinary,
    bundleName,
    installDir: defs.installDir,
    suggestedUrl,
    localhostUrl,
    publicBundleUrl,
    tutorial,
    prompt: `${BRIDGE_SETUP_MARKER}\n${prompt}`,
  };
}

async function bundleEntries(guide) {
  const bridgeSrc = await fs.readFile(BRIDGE_SRC_FILE(), 'utf8');
  const configText = `${JSON.stringify(guide.config, null, 2)}\n`;
  const tm = guide.config.tsnetMobile || {};
  const readme = [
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
    `node bridge.mjs --config config.json`,
    '```',
    '',
    guide.wave === 'helper' ? '## 第二波：远程连接助手（tsnet-mobile）' : '## 第一波：MCP 桥接',
    guide.wave === 'helper'
      ? tm.enabled
        ? `本包含 ${guide.bundleName || 'tsnet-mobile'}；桥接启动时会自动拉起并跟随桥接退出，崩了自动重启。首次启动按输出里的 AUTH_URL 登录一次 Tailscale；就绪后手机 agent 模型接口可填 http://127.0.0.1:${tm.localPort}/v1。`
        : '电脑端内置 Tailscale 尚未就绪，tsnetMobile 暂未启用；在电脑端启用 Tailscale 后重新生成。'
      : '第一波只包含 MCP 桥接（不带远程助手）；桥接连上后由代理探测环境，再选择推送第二波远程连接助手。',
    '',
  ].join('\n');
  const entries = [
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
