// MCP 桥接安装助手：为已接入的端生成教程、打包文件（zip）和给 agent 软件的安装提示词
import path from 'node:path';
import os from 'node:os';
import { existsSync } from 'node:fs';
import { promises as fs } from 'node:fs';
import { deflateRawSync } from 'node:zlib';
import { REPO_ROOT, getConfig } from './config.js';
import { getRegistry } from './store.js';
import { createLogger } from './util.js';
import { ensureAgentPorts, ensureAgentToken, findAgentByToken } from './agentTokens.js';

const log = createLogger('mcp:setup');

const TSNET_MOBILE_DEFAULT = path.join(REPO_ROOT, 'tools', 'tsnet-mobile', 'secretary-pavilion-tsnet-linux-arm64');

function tsnetMobileBinaryPath() {
  return process.env.SECRETARY_TSNET_MOBILE_BIN || TSNET_MOBILE_DEFAULT;
}

async function tailnetRemoteHost() {
  const fromEnv = String(process.env.SECRETARY_TSNET_REMOTE || '').trim();
  if (fromEnv) return fromEnv;
  try {
    const access = await import('../access.js');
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

export function lanAddress() {
  const nets = os.networkInterfaces();
  for (const list of Object.values(nets)) {
    for (const n of list || []) {
      if (n.family === 'IPv4' && !n.internal) return n.address;
    }
  }
  return '127.0.0.1';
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
  return Boolean(rec && rec.id === id);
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
  return { skillsDir: '~/sp-bridge/skills', roots: ['~/sp-bridge'], cwd: '~', installDir: '~/sp-bridge' };
}

function guessAgent(endId, name) {
  const s = `${endId} ${name}`.toLowerCase();
  if (s.includes('operit')) return 'operit';
  if (s.includes('hermes')) return 'hermes';
  return 'generic';
}

// ---------- 无依赖 ZIP（store 模式） ----------
const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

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

async function coreGuide(endIdRaw) {
  const endId = safeEndId(endIdRaw);
  if (!endId) throw new Error('缺少端 id');
  const reg = getRegistry();
  const rec = reg.ends?.[endId];
  if (!rec) throw new Error(`这个端还没接入代理: ${endId}（先让它在对话里连上代理）`);
  const name = rec.name || endId;
  const agent = guessAgent(endId, name);
  const defs = agentDefaults(agent);
  const token = await ensureBridgeToken(endId);
  const { bridgePort, mobilePort } = await ensureAgentPorts(endId);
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
    connection: { adapter: agent === 'hermes' ? 'hermes' : '', configPath: '' },
  };
  const cfg = getConfig();
  const lan = lanAddress();
  const proxyPort = Number(cfg.port) || 18787;
  const remoteHost = await tailnetRemoteHost();
  const mobileBinPath = tsnetMobileBinaryPath();
  const hasMobileBinary = existsSync(mobileBinPath);
  const tsnetMobile = {
    enabled: Boolean(remoteHost),
    binary: './tsnet-mobile',
    hostname: `sp-${endId}`.slice(0, 63),
    remoteHost,
    remotePort: proxyPort,
    localHost: '127.0.0.1',
    localPort: mobilePort,
    stateDir: './.tsnet-mobile',
  };
  config.tsnetMobile = tsnetMobile;
  const publicBundleUrl = `http://${lan}:${proxyPort}/v1/mcp-bridge/bundle?end=${encodeURIComponent(endId)}&token=${encodeURIComponent(token)}`;
  const suggestedUrl = `http://${lan}:${bridgePort}/mcp`;
  const localhostUrl = `http://127.0.0.1:${bridgePort}/mcp`;
  const mobileTutorials = [];
  if (tsnetMobile.enabled) {
    mobileTutorials.push(
      `压缩包附带手机侧内置 tailnet 助手 tsnet-mobile，会随桥接自动启动（桥接停它停），手机不用安装 Tailscale App；首次启动需按桥接输出里的 AUTH_URL 链接登录 Tailscale 授权一次。`,
      `手机侧助手就绪后，手机上 agent 的模型接口可改为 http://127.0.0.1:${mobilePort}/v1（口令仍是各 agent 自己的专属口令）；电脑端 tailnet 节点为 ${remoteHost}:${proxyPort}。`,
    );
  } else {
    mobileTutorials.push(
      '压缩包预留了 tsnetMobile 配置，但电脑端内置 Tailscale 尚未就绪，手机助手暂不启用；先到管理端「远程访问」启用 Tailscale，再重新生成桥接引导与压缩包。',
    );
  }
  if (!hasMobileBinary) {
    mobileTutorials.push('电脑端还没有编译手机侧 tsnet 助手：运行 npm run build:tsnet-mobile 后重新生成压缩包才会包含 tsnet-mobile。');
  }
  const tutorial = [
    `确认 ${name} 已经连过代理（能正常和它对话）。`,
    `点「复制给它的提示词」发给 ${name}，让它自己下载并装好桥接；或者下载桥接压缩包手动交给它（里面是 bridge.mjs + config.json + 说明${hasMobileBinary ? ' + tsnet-mobile' : ''}）。`,
    agent === 'operit'
      ? 'Operit 会把它加成本地 MCP 插件并常驻；如果是手动装，把文件放到 /sdcard/Download/Operit/bridge/，在 Operit 的 MCP 页面导入本地插件并部署。'
      : agent === 'hermes'
        ? `${name} 会把文件解压到 ${defs.installDir} 并后台常驻运行；技能目录要先确认：若环境变量 HERMES_HOME 存在，把 config.json 的 skillsDir 改成 $HERMES_HOME/skills（并把该目录加进 roots），否则保持 ~/.hermes/skills。`
        : `${name} 会把文件解压到 ${defs.installDir} 并后台常驻运行；手动装就在该目录运行 node bridge.mjs --config config.json。`,
    `桥接跑起来后，连接地址用 ${suggestedUrl}（和代理同一台电脑就用 ${localhostUrl}），令牌已经在压缩包的 config.json 里。`,
    ...mobileTutorials,
    '回到本页点「填入 API 地址与令牌」，确认地址后点「保存并连接」：显示「桥接已连接」就能直接派工具和发技能了，之前排队的技能传送也会自动补发。',
  ];
  const mobilePromptNote = tsnetMobile.enabled
    ? [
        `压缩包含手机侧内置 tailnet 助手 tsnet-mobile，config.json 的 tsnetMobile 已启用；不要删除它。桥接启动会自动拉起并看守该助手（桥接退出它跟着退出），手机无需安装 Tailscale App。首次启动如需登录，把桥接日志输出的 AUTH_URL 链接发给用户点开授权一次；就绪后手机 agent 的模型接口可改填 http://127.0.0.1:${mobilePort}/v1。`,
      ]
    : [
        '电脑端 Tailscale 尚未就绪：本次 config.json 的 tsnetMobile.enabled=false；先让用户在电脑端启用内置 Tailscale 后重新生成桥接安装包，手机才能免装 Tailscale App。',
      ];
  if (!hasMobileBinary) {
    mobilePromptNote.push('（注意：压缩包当前缺少 tsnet-mobile 二进制，需在电脑端运行 npm run build:tsnet-mobile 后重新生成压缩包。）');
  }
  const prompt =
    agent === 'operit'
      ? [
          `你是运行在 Operit 中的 agent。请在这台手机上帮用户安装并常驻「秘书阁桥接程序」（一个本地 MCP 插件，同时对外监听 ${bridgePort} 供秘书阁连接）。`,
          `1) 建目录 ${defs.installDir}；下载安装包：curl -fsSL "${publicBundleUrl}" -o sp-bridge.zip（失败就让用户从秘书阁管理端下载 zip 并放到手机后告诉你路径），解压到该目录，应得到 bridge.mjs、config.json${hasMobileBinary ? '、tsnet-mobile' : ''}。`,
          `2) 在 Operit 的 MCP 页面用“配置导入”加入本地插件并启用/部署：`,
          JSON.stringify({ mcpServers: { 'sp-bridge': { command: 'node', args: [`${defs.installDir}/bridge.mjs`, '--config', `${defs.installDir}/config.json`, '--stdio'] } } }, null, 2),
          `3) 确认插件显示运行中；不要改 config.json 的 id/token/skillsDir（除非目录不存在，改后要说明）。${bridgePort} 被占用就改 config.json 的 port。`,
          ...mobilePromptNote,
          `4) 完成后回复用户：桥接已运行、监听地址 http://<手机局域网IP>:<port>/mcp、技能目录 ${defs.skillsDir}。`,
        ].join('\n')
      : [
          `你是运行在 ${name} 上的 agent。请在这台机器上帮用户安装并常驻「秘书阁桥接程序」（MCP server），让秘书阁可以无对话调用本机工具、读写文件、执行命令并接收技能。`,
          `1) 下载安装包：curl -fsSL "${publicBundleUrl}" -o sp-bridge.zip（Windows 用 Invoke-WebRequest -Uri "${publicBundleUrl}" -OutFile sp-bridge.zip；下载失败就让用户从秘书阁管理端下载 zip 后告诉你 zip 路径），解压到 ${defs.installDir}，应得到 bridge.mjs、config.json${hasMobileBinary ? '、tsnet-mobile' : ''}。`,
          `2) 先确认 Hermes 实际技能目录：如果环境变量 HERMES_HOME 存在，把 config.json 的 skillsDir 改成 $HERMES_HOME/skills（并把该目录加进 roots），否则保持 ~/.hermes/skills；在 ${defs.installDir} 运行 node bridge.mjs --config config.json；确认输出出现 listening 后让它继续在后台运行，并配置开机自启（Linux/macOS 用 nohup/systemd，Windows 用计划任务或后台进程）。`,
          `3) 不要修改 config.json 的 id/token（除非技能目录按上一步需要调整并说明）；${bridgePort} 端口被占用就改 config.json 的 port。这个 token 就是这个 agent 的专属口令（和普通连接用的是同一个）。`,
          ...mobilePromptNote,
          `4) 完成后回复用户：桥接已运行、监听地址 http://<本机局域网IP>:<port>/mcp、技能目录 ${defs.skillsDir}。`,
        ].join('\n');
  return { endId, name, agent, config, tsnetMobile, installDir: defs.installDir, suggestedUrl, localhostUrl, publicBundleUrl, tutorial, prompt };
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
    '## 手机侧内置 tailnet 助手（tsnet-mobile）',
    tm.enabled
      ? `本包含 tsnet-mobile；桥接启动时会自动拉起并跟随桥接退出，崩了自动重启。首次启动按输出里的 AUTH_URL 登录一次 Tailscale；就绪后手机 agent 模型接口可填 http://127.0.0.1:${tm.localPort}/v1。`
      : '电脑端内置 Tailscale 尚未就绪，tsnetMobile 未启用；在电脑端启用 Tailscale 后重新生成安装包即可。',
    '',
  ].join('\n');
  const entries = [
    { name: 'bridge.mjs', data: Buffer.from(bridgeSrc, 'utf8') },
    { name: 'config.json', data: Buffer.from(configText, 'utf8') },
    { name: 'README.txt', data: Buffer.from(readme, 'utf8') },
  ];
  const binPath = tsnetMobileBinaryPath();
  if (existsSync(binPath)) {
    entries.push({ name: 'tsnet-mobile', data: await fs.readFile(binPath) });
  }
  return entries;
}

export async function buildGuide(endId) {
  const guide = await coreGuide(endId);
  const entries = await bundleEntries(guide);
  return {
    ok: true,
    ...guide,
    files: entries.map((e) => ({ path: e.name, size: e.data.length })),
    bundleUrl: `/v1/admin/mcp-hands/bundle?endId=${encodeURIComponent(guide.endId)}`,
    bundleFilename: `sp-bridge-${guide.endId}.zip`,
  };
}

export async function buildBundle(endId) {
  const guide = await coreGuide(endId);
  const entries = await bundleEntries(guide);
  return { filename: `sp-bridge-${guide.endId}.zip`, buffer: makeZip(entries) };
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

/** 公开下载（免代理 authToken，用每端独立的一次性桥接 token 校验）。 */
export async function handlePublicBundle(req, res, url) {
  try {
    const endId = url.searchParams.get('end') || '';
    const token = url.searchParams.get('token') || '';
    if (!(await verifyBridgeToken(endId, token))) {
      res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'invalid bundle token' }));
      return;
    }
    const { filename, buffer } = await buildBundle(endId);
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
