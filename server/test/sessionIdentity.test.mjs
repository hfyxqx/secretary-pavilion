import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveClientSessionId } from '../src/sessionIdentity.js';

test('通用会话标识解析：常见请求头/body/metadata/query 都能识别并按端命名空间', () => {
  assert.equal(resolveClientSessionId({ headers: {} }, {}, 'operit'), null);
  assert.equal(resolveClientSessionId({ headers: { 'x-session-id': 's_abc' } }, {}, 'operit').id, 's_abc');
  assert.equal(resolveClientSessionId({ headers: { 'x-session-id': 's_abc' } }, {}, 'operit').via, 'header');
  assert.equal(resolveClientSessionId({ headers: { 'x-conversation-id': 'chat-1' } }, {}, 'operit').id, 'c_operit_chat-1');
  assert.equal(resolveClientSessionId({ headers: {} }, { chatId: 'chat-1' }, 'operit').id, 'c_operit_chat-1');
  assert.equal(resolveClientSessionId({ headers: {} }, { metadata: { conversation_id: 'abc' } }, 'hermes').id, 'c_hermes_abc');
  assert.equal(resolveClientSessionId({ headers: {}, url: '/v1/chat/completions?session_id=vid' }, {}, 'operit').id, 'c_operit_vid');
  // 同原始 id 不同端互不干扰
  assert.notEqual(
    resolveClientSessionId({ headers: { 'x-chat-id': 'same' } }, {}, 'operit').id,
    resolveClientSessionId({ headers: { 'x-chat-id': 'same' } }, {}, 'hermes').id,
  );
  // 无效/占位值忽略
  assert.equal(resolveClientSessionId({ headers: { 'x-session-id': 'null' } }, {}, 'operit'), null);
  assert.equal(resolveClientSessionId({ headers: { 'x-session-id': 'undefined' } }, {}, 'operit'), null);
  // 客户端回传服务端下发的命名空间 id 不会再次加前缀
  assert.equal(resolveClientSessionId({ headers: { 'x-session-id': 'c_operit_chat-1' } }, {}, 'operit').id, 'c_operit_chat-1');
});
