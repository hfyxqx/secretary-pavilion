import { findAgentByToken } from './agentTokens.js';
import { sha256Equal } from './util.js';

function isControlPath(pathname) {
  const p = String(pathname || '');
  return p.startsWith('/v1/admin') || p.startsWith('/v1/end');
}

/**
 * 请求鉴权：
 * - 全局 authToken（或未设置口令的本地调试模式）→ 管理端/所有接口都可用；
 * - 每个 agent 的专属口令 → 禁止访问管理控制面(/v1/admin、/v1/end)，其它请求放行并绑定 agentId；
 *   客户端探测的未知路径交给路由自然返回 404，不再刷 403 噪音。
 */
export async function authorizeRequest(req, cfg, url) {
  const auth = String(req.headers?.authorization || '');
  const m = /^Bearer\s+(.+)$/i.exec(auth);
  const token = m ? m[1].trim() : '';
  if (!cfg?.authToken) return { ok: true, kind: 'open', agentId: '' };
  if (token && sha256Equal(token, cfg.authToken)) return { ok: true, kind: 'global', agentId: '' };
  if (!token) return { ok: false, error: '缺少 Bearer token' };
  const agent = await findAgentByToken(token);
  if (!agent) return { ok: false, error: '缺少或错误的 Bearer token' };
  if (isControlPath(url?.pathname || '')) {
    return { ok: false, status: 403, error: `口令 ${agent.id} 不能访问管理/控制接口 ${url?.pathname || ''}` };
  }
  return { ok: true, kind: 'agent', agentId: agent.id };
}
