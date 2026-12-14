import path from 'node:path';
import { promises as fs } from 'node:fs';
import * as apply from '../consciousness/import/apply.js';
import * as planMod from '../consciousness/import/plan.js';
import * as sources from '../consciousness/import/sources/index.js';
import { readJSON, sendError, sendJSON } from '../util.js';

export async function migrationRoutes(req, res, url) {
  if (!url.pathname.startsWith('/v1/admin/migration/')) return false;

  if (url.pathname === '/v1/admin/migration/sources' && req.method === 'GET') {
    sendJSON(res, 200, { ok: true, sources: await sources.detectAll({}) });
    return true;
  }

  if (url.pathname === '/v1/admin/migration/plan' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const root = String(body.root || '');
    const stat = await fs.stat(root).catch(() => null);
    if (!stat?.isDirectory()) {
      sendError(res, 400, `来源目录不存在: ${root}`, 'invalid_request_error');
      return true;
    }
    const adapter = await sources.adapterFor(root);
    const plan = await planMod.buildPlan({
      app: String(body.app || adapter.id),
      root: path.resolve(root),
      agent: body.agent ? String(body.agent) : undefined,
      includeKb: Boolean(body.includeKb),
    });
    const invalid = planMod.validatePlan(plan);
    if (!invalid.ok) {
      sendError(res, 400, `计划校验失败: ${invalid.errors.join('; ')}`, 'invalid_request_error');
      return true;
    }
    const { planId, file } = await planMod.savePlan(plan);
    sendJSON(res, 200, { ok: true, planId, file, plan, counts: plan.stats });
    return true;
  }

  if (url.pathname === '/v1/admin/migration/apply' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const planId = String(body.planId || '');
    const ids = body.ids === 'all' || body.ids === undefined ? 'all' : body.ids;
    if (ids !== 'all' && (!Array.isArray(ids) || ids.some((x) => typeof x !== 'string'))) {
      sendError(res, 400, 'ids 必须是 "all" 或字符串数组', 'invalid_request_error');
      return true;
    }
    try {
      const out = await apply.applyPlan({ planId, ids, force: Boolean(body.force) });
      sendJSON(res, 200, out);
    } catch (e) {
      sendError(res, 400, e.message, 'invalid_request_error');
    }
    return true;
  }

  sendError(res, 404, `未知迁移接口: ${req.method} ${url.pathname}`, 'not_found');
  return true;
}
