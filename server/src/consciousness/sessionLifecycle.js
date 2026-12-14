import { createLogger } from '../util.js';
import * as store from '../store.js';
import * as archive from './archive.js';
import * as nodes from './sessionNodes.js';

const log = createLogger('consciousness:lifecycle');

/**
 * 删除会话的唯一链路：归档 →（成功才）删事件 → 标记节点归档 → 删 sessions JSON。
 * 归档未成功时一律不动后续破坏性步骤（DB 不可用时宁可不删）。
 */
export async function deleteWithArchive({ sessionId, sessionKey, at = Date.now() } = {}) {
  const sid = String(sessionId || '');
  if (!sid) return { ok: false, error: 'missing-session-id' };
  let key = sessionKey;
  if (!key) {
    const node = nodes.nodeBySessionId(sid);
    const stored = await store.getSession(sid).catch(() => null);
    const endId = node?.end_id || Object.keys(stored?.ends || {})[0];
    key = node?.session_key || nodes.sessionKeyFor({ sessionId: sid, endId });
  }
  const res = archive.archiveSession({ sessionId: sid, sessionKey: key, reason: 'deleted', at });
  if (!res.ok) {
    log.warn(`删除会话中止（归档失败）${sid}: ${res.error || 'unknown'}`);
    return res;
  }
  archive.removeEvents(sid);
  nodes.markNodeArchived(key, at);
  await store.removeSessionJson(sid).catch(() => {});
  return res;
}
