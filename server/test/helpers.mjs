import os from 'node:os';
import path from 'node:path';
import { mkdtempSync } from 'node:fs';

/** 在 test 文件顶部、任何 src 模块动态 import 之前调用。 */
export function useTempData() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'secretary-pavilion-test-'));
  process.env.INTELLIGENT_PROXY_DATA = dir;
  // 测试的 updateConfig 只能写临时配置，绝不能覆盖真实 server/config.json
  process.env.SECRETARY_CONFIG_FILE = path.join(dir, 'config.json');
  process.env.SECRETARY_VEC_AUTOFETCH = '0'; // 测试期间不触发向量扩展的网络下载
  return dir;
}

export async function loadTempConfig(dataDir) {
  const { loadConfig, getConfig } = await import('../src/config.js');
  await loadConfig();
  const cfg = getConfig();
  cfg.consciousness.root = path.join(dataDir, 'consciousness');
  cfg.consciousness.vault = path.join(dataDir, 'wiki');
  cfg.consciousness.db = path.join(dataDir, 'state', 'consciousness.sqlite');
  // 测试默认不拉起内置小模型 worker；需要嵌入的用例自行设置 provider
  if (cfg.consciousness.embedding) cfg.consciousness.embedding.provider = 'none';
  return cfg;
}

/** 起一个本地 mock HTTP 服务，返回 {url, close, calls}。 */
export async function startMockServer(handler) {
  const http = await import('node:http');
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    let body = {};
    try {
      body = raw ? JSON.parse(raw) : {};
    } catch {
      body = {};
    }
    calls.push({ url: req.url, body });
    await handler(req, res, body);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  return {
    url: `http://127.0.0.1:${addr.port}`,
    calls,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}
