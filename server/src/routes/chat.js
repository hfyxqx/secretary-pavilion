import { getConfig } from '../config.js';
import { handleChat } from '../loop.js';
import { createLogger, readJSON, sendError, sendJSON } from '../util.js';

const log = createLogger('chat');

// 兼容常见客户端把路径重复拼接的情况：
//   /v1/chat/completions/chat/completions、/v1/v1/chat/completions、/chat/completions 等
function normalizePath(pathname) {
  let p = pathname.replace(/\/{2,}/g, '/').replace(/(\/v1)+/g, '/v1');
  p = p.replace(/(\/chat\/completions)+$/g, '/chat/completions');
  return p;
}

export async function chatRoutes(req, res, url) {
  const pathname = normalizePath(url.pathname);
  if (pathname !== url.pathname && /completions|models/.test(pathname)) {
    log.warn(`路径已容错归一：${url.pathname} → ${pathname}`);
  }

  if ((pathname === '/v1/models' || pathname === '/models') && req.method === 'GET') {
    const { proxyModelObject } = await import('../modelCatalog.js');
    const model = await proxyModelObject();
    sendJSON(res, 200, { object: 'list', data: [model] });
    return true;
  }
  const modelDetail = /^\/(?:v1\/)?models\/([^/]+)$/.exec(pathname);
  if (modelDetail && req.method === 'GET') {
    const wanted = decodeURIComponent(modelDetail[1]);
    const { isActiveModelId, proxyModelObject } = await import('../modelCatalog.js');
    if (!(await isActiveModelId(wanted))) {
      sendError(res, 404, `模型不存在: ${wanted}`, 'not_found');
      return true;
    }
    sendJSON(res, 200, await proxyModelObject());
    return true;
  }
  if ((pathname === '/v1/chat/completions' || pathname === '/chat/completions') && req.method === 'POST') {
    let body;
    try {
      body = await readJSON(req);
    } catch (e) {
      sendError(res, 400, `请求体不是合法 JSON: ${e.message}`);
      return true;
    }
    await handleChat(req, res, body);
    return true;
  }
  return false;
}
