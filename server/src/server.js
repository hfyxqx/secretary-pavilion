import http from 'node:http';
import { resumeAccessOnBoot } from './access.js';
import { getConfig, loadConfig } from './config.js';
import { getRegistry, initData, loadRegistry, recordAuthFail, renameEnd } from './store.js';
import { setCoreChangeListener } from './identity.js';
import { ensureSkeleton } from './consciousness/bootstrap.js';
import * as prompt from './prompt.js';
import { recoverPending } from './inbound.js';
import { authorizeRequest } from './agentAuth.js';
import { initMcpHs } from './mcpHands.js';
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
    if (url.pathname === '/v1/mcp-bridge/bundle' && req.method === 'GET') {
      const mcpSetup = await import('./mcpSetup.js');
      await mcpSetup.handlePublicBundle(req, res, url);
      return;
    }
    if (url.pathname === '/v1/mcp-bridge/helper' && req.method === 'GET') {
      const mcpSetup = await import('./mcpSetup.js');
      await mcpSetup.handlePublicHelper(req, res, url);
      return;
    }
    const authz = await authorizeRequest(req, cfg, url);
    if (!authz.ok) {
      const endHeader = String(req.headers['x-end-id'] || '').toLowerCase();
      if (authz.status === 403) {
        log.warn(`403 ${req.method} ${url.pathname} agent=${authz.agentId || '-'}`);
        sendError(res, 403, authz.error, 'permission_error');
        return;
      }
      recordAuthFail(endHeader);
      log.warn(`401 ${req.method} ${url.pathname} end=${endHeader || '-'}`);
      sendError(res, 401, `鉴权失败：${authz.error || '缺少或错误的 Bearer token'}`, 'authentication_error');
      return;
    }
    req.agentAuth = authz.agentId || '';
    const endHeader = String(req.headers['x-end-id'] || '').toLowerCase();
    const inferredEnd = authz.agentId || endHeader || prompt.endIdForSoftware(prompt.guessSoftware(req.headers['user-agent'], [])) || '-';
    log.info(`${req.method} ${url.pathname} end=${inferredEnd}`);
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
  try {
    // 旧数据修正：早期不带 X-End-Id 的请求都挤在 desktop 名下；把可识别出软件名的截取稿
    // 和客户端记录改挂到独立端 id（如 operit / hermes），desktop 只留给真正没标识的请求。
    await prompt.migrateLegacyDesktopCaptures();
    const reg = getRegistry();
    const legacy = reg.clients?.desktop;
    if (legacy?.lastRequest) {
      const sys = (legacy.lastRequest.messages || [])
        .filter((m) => m.role === 'system')
        .map((m) => m.content)
        .join('\n');
      const sw = prompt.guessSoftware('', [sys]);
      const id = prompt.endIdForSoftware(sw);
      if (id && id !== 'desktop') {
        const ok = await renameEnd('desktop', id, { name: sw });
        if (ok) log.info(`旧数据迁移：desktop → ${id}（${sw}）`);
      }
    }
    if (!reg.ends?.desktop && !reg.clients?.desktop) {
      const toolsDoc = await import('./toolsDoc.js');
      const migrated = await toolsDoc.migrateLegacyEndSection('desktop');
      if (migrated.moved) log.info(`tools.md 旧分节迁移：end:${migrated.from} → end:${migrated.to}（${migrated.software}）`);
    }
  } catch (e) {
    log.warn('旧端数据迁移失败:', e.message);
  }
  setCoreChangeListener(() => prompt.scheduleUnify());
  const aborted = await recoverPending();
  await initMcpHs().catch((e) => log.warn('MCP 手初始化失败:', e.message));
  try {
    const onboarding = await import('./agentOnboarding.js');
    const bf = await onboarding.backfillAgentConnections();
    if (bf.created.length || bf.confirmed.length) {
      log.info(`连接口令统一：补建 ${bf.created.length} 个（${bf.created.join('、') || '-'}），自动确认 ${bf.confirmed.length} 个（${bf.confirmed.join('、') || '-'}）`);
    }
  } catch (e) {
    log.warn('连接口令统一失败:', e.message);
  }
  try {
    const deliver = await import('./skills/deliver.js');
    const drained = await deliver.drainPendingDeliveries();
    if (drained.length) log.info(`MCP 技能传送补发 ${drained.length} 条：`, drained.map((d) => `${d.skill}→${d.end}:${d.status}`).join(' '));
  } catch (e) {
    log.warn('MCP 技能传送补发失败:', e.message);
  }
  startConsolidateSchedule();
  void import('./recycleBin.js')
    .then((m) => m.startRecycleAutoPurge())
    .catch((e) => log.warn('回收站定时清理启动失败:', e.message));
  void import('./consciousness/embedding.js')
    .then(async (emb) => {
      if (emb.embeddingConfig().provider !== 'embedded') return;
      if (emb.embeddingStatus().ready) return;
      const local = await import('./consciousness/embedLocal.js');
      if (local.getEmbedInstallJob()?.running) return;
      const c = emb.embeddingConfig();
      log.info(`内置嵌入未就绪，后台准备模型 ${c.model}…`);
      local.startEmbedInstall(c.modelKey || 'zh');
    })
    .catch((e) => log.warn('内置嵌入自动准备失败:', e.message));
  void import('./consciousness/indexRebuild.js')
    .then((m) => m.ensureIndexScope())
    .then((r) => {
      if (r && !r.skipped) {
        log.info(
          `启动索引对齐完成：reason=${r.reason || 'scope-change'} full=${r.full} changed=${r.changed ?? 0} chunks=${r.chunks ?? 0} vectors=${r.vectors}${r.embedError ? ` embedError=${r.embedError}` : ''}`,
        );
      }
    })
    .catch((e) => log.warn('启动索引对齐失败:', e.message));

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
    setTimeout(() => {
      import('./proxyTools.js')
        .then((p) => p.resumeTransferJobs())
        .catch((e) => log.warn('恢复传输任务失败:', e.message));
    }, 3000).unref?.();
  });
}

main().catch((e) => {
  console.error('启动失败:', e);
  process.exit(1);
});
