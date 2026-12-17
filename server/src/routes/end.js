import { getConfig } from '../config.js';
import { handlePoll, handleProgress, handleResult } from '../inbound.js';
import { getRegistry, registerEnd, setEndTools, touchEnd } from '../store.js';
import * as skillDeliver from '../skills/deliver.js';
import { readJSON, sendError, sendJSON } from '../util.js';

async function handleEndSkills(req, res, url, endId) {
  if (!endId) {
    sendError(res, 400, '缺少 X-End-Id');
    return true;
  }
  if (url.pathname === '/v1/end/skills' && req.method === 'GET') {
    const list = await skillDeliver.listPendingForEnd(endId);
    sendJSON(res, 200, {
      ok: true,
      end: endId,
      deliveries: list.map((d) => ({
        id: d.id,
        skill: d.skill,
        displayName: d.displayName,
        files: Array.isArray(d.files) ? d.files.length : 0,
        bytes: d.bytes || 0,
        createdAt: d.createdAt,
        status: d.status,
      })),
    });
    return true;
  }
  let m = /^\/v1\/end\/skills\/([^/]+)$/.exec(url.pathname);
  if (m && req.method === 'GET') {
    const d = await skillDeliver.openManifest(decodeURIComponent(m[1]), endId);
    if (!d) {
      sendError(res, 404, '没有这条传送', 'not_found');
      return true;
    }
    sendJSON(res, 200, {
      ok: true,
      delivery: {
        id: d.id,
        skill: d.skill,
        displayName: d.displayName,
        descriptionZh: d.descriptionZh || '',
        bytes: d.bytes || 0,
        createdAt: d.createdAt,
        files: d.files,
      },
    });
    return true;
  }
  m = /^\/v1\/end\/skills\/([^/]+)\/file$/.exec(url.pathname);
  if (m && req.method === 'GET') {
    const rel = String(url.searchParams.get('path') || '');
    if (!rel) {
      sendError(res, 400, '缺少 path');
      return true;
    }
    const f = await skillDeliver.readDeliveryFile(decodeURIComponent(m[1]), endId, rel);
    if (!f) {
      sendError(res, 404, '文件不存在或不在清单里', 'not_found');
      return true;
    }
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': f.size,
      'Cache-Control': 'no-store',
    });
    res.end(f.buffer);
    return true;
  }
  m = /^\/v1\/end\/skills\/([^/]+)\/ack$/.exec(url.pathname);
  if (m && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const d = await skillDeliver.ackDelivery(decodeURIComponent(m[1]), endId, {
      ok: body.ok !== false,
      error: body.error,
    });
    if (!d) {
      sendError(res, 404, '没有这条传送', 'not_found');
      return true;
    }
    sendJSON(res, 200, { ok: true, id: d.id, status: d.status });
    return true;
  }
  sendError(res, 404, `未知端技能接口: ${req.method} ${url.pathname}`, 'not_found');
  return true;
}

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

  if (url.pathname === '/v1/end/skills' || url.pathname.startsWith('/v1/end/skills/')) {
    return handleEndSkills(req, res, url, endId);
  }

  return false;
}
