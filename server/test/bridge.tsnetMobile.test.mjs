import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { useTempData } from './helpers.mjs';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

const dataDir = useTempData();

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.pid = Math.floor(Math.random() * 10000) + 1000;
  child.killCalls = [];
  child.kill = (sig) => {
    child.killCalls.push(sig || 'SIGTERM');
    setImmediate(() => child.emit('exit', null, sig || 'SIGTERM'));
    return true;
  };
  return child;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const noopLog = { info() {}, warn() {}, error() {} };
const binFile = process.platform === 'win32' ? 'tsnet-mobile.exe' : 'tsnet-mobile';

test('resolveConfig：tsnetMobile 默认关闭，启用时相对路径按配置文件目录解析', async () => {
  const { resolveConfig } = await import('../../bridge/bridge.mjs');
  const plain = resolveConfig({ id: 'phone', token: 't', agent: 'operit' });
  assert.equal(plain.tsnetMobile.enabled, false);

  const baseDir = path.join(dataDir, 'phone-bridge');
  const cfg = resolveConfig(
    {
      id: 'phone',
      token: 't',
      agent: 'operit',
      tsnetMobile: {
        enabled: true,
        binary: './tsnet-mobile',
        remoteHost: '100.64.1.2',
        stateDir: './.tsnet-mobile',
        hostname: '',
        localPort: 18787,
      },
    },
    { baseDir },
  );
  assert.equal(cfg.tsnetMobile.enabled, true);
  assert.equal(cfg.tsnetMobile.binary, path.join(baseDir, binFile));
  assert.equal(cfg.tsnetMobile.stateDir, path.join(baseDir, '.tsnet-mobile'));
  assert.equal(cfg.tsnetMobile.remoteHost, '100.64.1.2');
  assert.equal(cfg.tsnetMobile.hostname, 'sp-phone');
  assert.equal(cfg.tsnetMobile.localHost, '127.0.0.1');
});

test('手机侧 tsnet 助手托管：首次登录链接→就绪→退出自动重启→停止时清理', async () => {
  const { resolveConfig, createTsnetMobileSupervisor } = await import('../../bridge/bridge.mjs');
  const baseDir = path.join(dataDir, 'phone-run');
  const cfg = resolveConfig(
    {
      id: 'phone',
      token: 't',
      agent: 'operit',
      tsnetMobile: {
        enabled: true,
        binary: './tsnet-mobile',
        remoteHost: '100.64.1.2',
        stateDir: './.tsnet-mobile',
        localPort: 18787,
        remotePort: 18787,
      },
    },
    { baseDir },
  );
  fs.mkdirSync(baseDir, { recursive: true });
  fs.writeFileSync(path.join(baseDir, binFile), 'stub');
  const spawned = [];
  const children = [];
  const sup = createTsnetMobileSupervisor(cfg, {
    spawnImpl(cmd, args, opts) {
      const child = fakeChild();
      spawned.push({ cmd, args, opts });
      children.push(child);
      return child;
    },
    probePort: async () => false,
    restartDelayMs: 15,
    maxRestartDelayMs: 30,
    probeIntervalMs: 1000,
    logger: noopLog,
  });

  sup.start();
  await wait(15);
  assert.equal(spawned.length, 1, '应启动手机侧助手');
  assert.equal(spawned[0].cmd, cfg.tsnetMobile.binary);
  assert.deepEqual(spawned[0].args, []);
  const env = spawned[0].opts.env;
  assert.equal(env.TSNET_MODE, 'client');
  assert.equal(env.TSNET_HOSTNAME, 'sp-phone');
  assert.equal(env.TSNET_REMOTE_HOST, '100.64.1.2');
  assert.equal(env.TSNET_REMOTE_PORT, '18787');
  assert.equal(env.TSNET_LOCAL_HOST, '127.0.0.1');
  assert.equal(env.TSNET_LOCAL_PORT, '18787');
  assert.equal(env.TSNET_DIR, path.join(baseDir, '.tsnet-mobile'));
  assert.equal(env.TSNET_EXIT_ON_STDIN_EOF, '1');

  children[0].stdout.write('AUTH_URL:https://login.tailscale.com/a/test-link\n');
  await wait(10);
  let st = sup.status();
  assert.equal(st.state, 'auth_required');
  assert.equal(st.authUrl, 'https://login.tailscale.com/a/test-link');
  assert.equal(st.ready, false);

  children[0].stdout.write('READY:{"ip":"100.64.9.9","dnsName":"phone.tailnet.ts.net"}\n');
  await wait(10);
  st = sup.status();
  assert.equal(st.state, 'ready');
  assert.equal(st.ready, true);
  assert.equal(st.ip, '100.64.9.9');
  assert.equal(st.dnsName, 'phone.tailnet.ts.net');

  children[0].emit('exit', 1, null);
  await wait(50);
  assert.ok(spawned.length >= 2, '助手退出后应按退避自动重启');

  const latest = children[children.length - 1];
  sup.stop();
  assert.ok(latest.stdin.writableEnded || latest.killCalls.length > 0, '停止时应关闭 stdin 或结束子进程');
  assert.equal(sup.status().state, 'stopped');
  const countAfterStop = spawned.length;
  await wait(40);
  assert.equal(spawned.length, countAfterStop, '停止后不应再重启');
});

test('手机侧 tsnet 助手单例：本机端口已被占用时复用，不重复拉起；占用消失后接管', async () => {
  const { resolveConfig, createTsnetMobileSupervisor } = await import('../../bridge/bridge.mjs');
  const baseDir = path.join(dataDir, 'phone-singleton');
  const cfg = resolveConfig(
    {
      id: 'phone',
      token: 't',
      tsnetMobile: { enabled: true, binary: './tsnet-mobile', remoteHost: '100.64.1.2' },
    },
    { baseDir },
  );
  fs.mkdirSync(baseDir, { recursive: true });
  fs.writeFileSync(path.join(baseDir, binFile), 'stub');
  let portOpen = true;
  let spawnCount = 0;
  const sup = createTsnetMobileSupervisor(cfg, {
    spawnImpl() {
      spawnCount += 1;
      return fakeChild();
    },
    probePort: async () => portOpen,
    restartDelayMs: 15,
    probeIntervalMs: 15,
    logger: noopLog,
  });
  sup.start();
  await wait(40);
  assert.equal(spawnCount, 0);
  assert.equal(sup.status().state, 'reused');
  assert.equal(sup.status().ready, true);

  portOpen = false;
  await wait(60);
  assert.equal(spawnCount, 1, '已有助手消失后应自动接管拉起');
  sup.stop();
});

test('手机侧 tsnet 助手缺少 remoteHost 时报告错误且不拉起进程', async () => {
  const { resolveConfig, createTsnetMobileSupervisor } = await import('../../bridge/bridge.mjs');
  const cfg = resolveConfig({ id: 'phone', token: 't', tsnetMobile: { enabled: true, binary: './tsnet-mobile' } });
  let spawnCount = 0;
  const sup = createTsnetMobileSupervisor(cfg, {
    spawnImpl() {
      spawnCount += 1;
      return fakeChild();
    },
    probePort: async () => false,
    logger: noopLog,
  });
  sup.start();
  await wait(20);
  assert.equal(spawnCount, 0);
  assert.equal(sup.status().state, 'error');
  assert.match(sup.status().error, /remoteHost/);
  sup.stop();
});
