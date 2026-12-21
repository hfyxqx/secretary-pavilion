/**
 * 通用客户端会话标识解析：不绑定具体软件，接受常见的请求头/请求体/metadata/查询参数命名。
 * 兼容服务端下发的 `s_...` 会话 ID；其他客户端原始 ID 按端命名空间，避免不同端撞车。
 */

const HEADER_KEYS = [
  'x-session-id',
  'x-conversation-id',
  'x-chat-id',
  'x-thread-id',
  'x-client-session-id',
  'x-hermes-session-id',
  'session-id',
  'conversation-id',
  'chat-id',
];

const BODY_KEYS = [
  'session_id',
  'sessionId',
  'conversation_id',
  'conversationId',
  'chat_id',
  'chatId',
  'thread_id',
  'threadId',
  'client_session_id',
  'clientSessionId',
];

const QUERY_KEYS = ['session_id', 'sessionId', 'conversation_id', 'conversationId', 'chat_id', 'chatId'];

function cleanValue(v) {
  let s = '';
  if (typeof v === 'string') s = v.trim();
  else if (typeof v === 'number' && Number.isFinite(v)) s = String(v);
  if (!s || s.length > 256) return '';
  if (/^(null|undefined|none|nan|false|true|0)$/i.test(s)) return '';
  return s;
}

function sanitizeId(raw) {
  return String(raw || '').replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128) || '';
}

function pick(obj, keys) {
  if (!obj || typeof obj !== 'object') return '';
  for (const key of keys) {
    const v = cleanValue(obj[key]);
    if (v) return v;
  }
  return '';
}

/**
 * 从请求中解析客户端会话标识。
 * @returns {{ id: string, raw: string, via: string } | null}
 *   id 为入库/续会话使用的稳定会话 id；via 说明来自哪里（便于排查）。
 */
export function resolveClientSessionId(req, body, endId = '') {
  const headers = req?.headers && typeof req.headers === 'object' ? req.headers : {};
  let raw = '';
  let via = '';
  const h = cleanValue(pick(headers, HEADER_KEYS));
  if (h) {
    raw = h;
    via = 'header';
  }
  if (!raw) {
    const b = cleanValue(pick(body, BODY_KEYS));
    if (b) {
      raw = b;
      via = 'body';
    }
  }
  if (!raw) {
    for (const container of [body?.metadata, body?.meta]) {
      const m = cleanValue(pick(container, BODY_KEYS));
      if (m) {
        raw = m;
        via = 'metadata';
        break;
      }
    }
  }
  if (!raw && typeof req?.url === 'string') {
    try {
      const u = new URL(req.url, 'http://localhost');
      const q = cleanValue(pick(Object.fromEntries(u.searchParams.entries()), QUERY_KEYS));
      if (q) {
        raw = q;
        via = 'query';
      }
    } catch {
      // ignore invalid url
    }
  }
  if (!raw) return null;

  const clean = sanitizeId(raw);
  if (!clean) return null;
  let id = clean;
  if (!clean.startsWith('s_')) {
    const safeEnd = sanitizeId(endId || 'client').slice(0, 32).toLowerCase() || 'client';
    const prefix = `c_${safeEnd}_`;
    id = clean.startsWith(prefix) ? clean : `${prefix}${clean}`.slice(0, 128);
  }
  return { id, raw: clean, via };
}
