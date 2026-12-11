import http from 'node:http';
import { resumeAccessOnBoot } from './access.js';
import { getConfig, loadConfig } from './config.js';
import { getAuthFails, initData, loadRegistry, recordAuthFail } from './store.js';
import { setCoreChangeListener } from './identity.js';
import { ensureSkeleton } from './consciousness/bootstrap.js';
import * as prompt from './prompt.js';
import { recoverPending } from './inbound.js';
import { startConsolidateSchedule } from './memory/engine.js';
import { adminRoutes } from './routes/admin.js';
import { chatRoutes } from './routes/chat.js';
import { endRoutes } from './routes/end.js';
import { sessionRoutes } from './routes/sessions.js';
import { createLogger, sendError } from './util.js';

const log = createLogger('server');

function authorized(req, cfg) {
  const token = cfg.authToken;
  if (!token) return true;
  const auth = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  return Boolean(m && m[1] === token);
}

const server = http.createServer(async (req, res) => {
  const cfg = getConfig();
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-End-Id, X-Session-Id');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Expose-Headers', 'X-Session-Id');
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  try {
    if (url.pathname === '/v1/health' && req.method === 'GET') {
      await sessionRoutes(req, res, url);
      return;
    }
    if (!authorized(req, cfg)) {
      const endHeader = String(req.headers['x-end-id'] || '').toLowerCase();
      recordAuthFail(endHeader);
      log.warn(`401 ${req.method} ${url.pathname} end=${endHeader || '-'}`);
      sendError(res, 401, '鉴权失败：缺少或错误的 Bearer token', 'authentication_error');
      return;
    }
    log.info(`${req.method} ${url.pathname} end=${req.headers['x-end-id'] || '-'}`);
    if (url.pathname.startsWith('/v1/admin')) {
      if (await adminRoutes(req, res, url)) return;
    } else if (url.pathname.startsWith('/v1/end/')) {
      if (await endRoutes(req, res, url)) return;
    } else if (await chatRoutes(req, res, url)) {
      return;
    } else if (await sessionRoutes(req, res, url)) {
      return;
    }
    sendError(res, 404, `未知接口: ${req.method} ${url.pathname}`, 'not_found');
  } catch (e) {
    log.error('请求处理异常:', e.stack || e.message);
    if (!res.headersSent) sendError(res, 500, e.message);
    else {
      try {
        res.end();
      } catch {
        // ignore
      }
    }
  }
});

async function main() {
  await loadConfig();
  await initData();
  await loadRegistry();
  await ensureSkeleton();
  setCoreChangeListener(() => prompt.scheduleUnify());
  const aborted = await recoverPending();
  startConsolidateSchedule();

  // 如果已有截取稿或核心文档内容但没有统一稿，启动时触发一次整理
  prompt.scheduleUnify();

  const cfg = getConfig();
  let bindHost = cfg.host;
  if (!cfg.authToken && !['127.0.0.1', 'localhost', '::1'].includes(String(cfg.host || '').toLowerCase())) {
    bindHost = '127.0.0.1';
    log.warn('未设置 authToken：为安全起见仅绑定本机 127.0.0.1（局域网不可直连；设置口令后可用原 host）');
  }
  server.listen(cfg.port, bindHost, () => {
    log.info(`代理已启动 http://${bindHost}:${cfg.port}`);
    log.info(`上游: ${cfg.upstream.baseUrl}  模型: ${cfg.upstream.model}`);
    if (aborted.length) log.info(`上次遗留未完结调用 ${aborted.length} 个，将在相关会话装配时补配对`);
    if (!cfg.authToken) log.warn('未设置 authToken，局域网内任何设备可访问（调试模式）');
    resumeAccessOnBoot().catch((e) => log.warn('恢复远程访问失败:', e.message));
  });
}

main().catch((e) => {
  console.error('启动失败:', e);
  process.exit(1);
});
