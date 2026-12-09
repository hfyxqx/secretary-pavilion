import { getConfig } from '../config.js';
import { handlePoll, handleProgress, handleResult } from '../inbound.js';
import { getRegistry, registerEnd, setEndTools, touchEnd } from '../store.js';
import { readJSON, sendError, sendJSON } from '../util.js';

export async function endRoutes(req, res, url) {
  const endId = String(req.headers['x-end-id'] || url.searchParams.get('end') || '').toLowerCase();

  if (url.pathname === '/v1/end/register' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    if (!endId) return sendError(res, 400, '缺少 X-End-Id'), true;
    await registerEnd(endId, body.name);
    sendJSON(res, 200, {
      ok: true,
      end: endId,
      toolPrefix: `${endId}__`,
      pollWaitSec: getConfig().pollWaitSec,
    });
    return true;
  }

  if (url.pathname === '/v1/end/tools' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    if (!endId) return sendError(res, 400, '缺少 X-End-Id'), true;
    const tools = Array.isArray(body.tools) ? body.tools : [];
    await registerEnd(endId, body.name);
    await setEndTools(endId, tools);
    sendJSON(res, 200, { ok: true, end: endId, count: tools.length, toolPrefix: `${endId}__` });
    return true;
  }

  if (url.pathname === '/v1/end/poll' && req.method === 'GET') {
    if (!endId) return sendError(res, 400, '缺少 X-End-Id'), true;
    touchEnd(endId);
    const wait = Number(url.searchParams.get('wait'));
    handlePoll(endId, res, Number.isFinite(wait) ? wait : getConfig().pollWaitSec);
    return true;
  }

  if (url.pathname === '/v1/end/result' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const out = handleResult(body);
    sendJSON(res, out.status, out.body);
    return true;
  }

  if (url.pathname === '/v1/end/progress' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const out = handleProgress(body);
    sendJSON(res, out.status, out.body);
    return true;
  }

  return false;
}
