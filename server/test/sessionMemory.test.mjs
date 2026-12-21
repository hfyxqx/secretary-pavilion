import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTempData, loadTempConfig, startMockServer } from './helpers.mjs';

const dataDir = useTempData();

test('记忆抽取跟着归档走：每轮只记事件不调模型，归档时批量抽取一次，msg 指令跳过', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  let extractCalls = 0;
  let lastExtractBody = null;
  const mock = await startMockServer(async (req, res, body) => {
    extractCalls += 1;
    lastExtractBody = body;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [{ index: 0, message: { role: 'assistant', content: JSON.stringify(['铭偏好本地部署', '铭在准备生物考试']) } }],
      }),
    );
  });
  cfg.upstream.baseUrl = mock.url;
  cfg.upstream.model = 'mock-model';

  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const memory = await import('../src/memory/engine.js');
  const transcript = await import('../src/consciousness/transcript.js');
  const notes = await import('../src/memory/notes.js');
  const { todayStr } = await import('../src/util.js');
  const now = Date.now();

  // 每轮对话后：只记录会话事件（和显式“记住：”），不调模型抽记忆
  await memory.flushTurn({
    userMsg: '我喜欢本地部署',
    assistantMsg: '好的，记住你喜欢本地部署',
    endId: 'dsh-go',
    sessionId: 'sMem',
  });
  assert.equal(extractCalls, 0, '每轮对话后不得调用模型抽取记忆');
  assert.ok(transcript.eventsFor('sMem').length >= 2, '会话事件照常写入 SQLite');

  // 纯 msg3 安装回合不进记忆
  transcript.appendEvent({ sessionId: 'sMsg', endId: 'dsh-go', type: 'user', content: 'msg3', at: now });
  transcript.appendEvent({ sessionId: 'sMsg', endId: 'dsh-go', type: 'assistant', content: '桥接已装好', at: now });
  const sessionMemory = await import('../src/consciousness/sessionMemory.js');
  const skipped = await sessionMemory.extractMemoriesForSession({
    sessionId: 'sMsg',
    endId: 'dsh-go',
    events: transcript.eventsFor('sMsg'),
    at: now,
  });
  assert.equal(skipped.notes, 0);
  assert.equal(extractCalls, 0, '纯 msg3 安装回合不应调模型');

  // 归档时批量抽取一次并写入每日笔记
  const events = transcript.eventsFor('sMem');
  const out = await sessionMemory.extractMemoriesForSession({ sessionId: 'sMem', endId: 'dsh-go', events, at: now });
  assert.equal(out.ok, true, JSON.stringify(out));
  assert.equal(extractCalls, 1, '归档时抽取一次');
  assert.ok(String(lastExtractBody.messages?.[1]?.content || '').includes('我喜欢本地部署'));
  const note = await notes.readNote(todayStr());
  assert.ok(note.includes('铭偏好本地部署') && note.includes('铭在准备生物考试'), note);
  const bullets = note.split(/\r?\n/).filter((l) => l.startsWith('- '));
  assert.equal(bullets.length, 1, '一条归档会话只写一条记录，不按一句一条拆开');
  assert.ok(bullets[0].includes('铭偏好本地部署') && bullets[0].includes('铭在准备生物考试'));

  // 同一批事件再次归档不重复抽取
  const again = await sessionMemory.extractMemoriesForSession({ sessionId: 'sMem', endId: 'dsh-go', events, at: now });
  assert.equal(again.skipped, 'no-new-events');
  assert.equal(extractCalls, 1, '游标避免恢复/再次归档时重复抽取');

  // 会话整理归档时真正触发抽取
  const { getConfig } = await import('../src/config.js');
  Object.assign(getConfig().consciousness.tidy, {
    policy: 'assistant',
    closeIdleHours: 6,
    longLivedMinDays: 3,
    longIdleDays: 7,
    cronIdleHours: 2,
    allowDelete: false,
  });
  transcript.appendEvent({ sessionId: 'sOld', endId: 'dsh-go', type: 'user', content: '旧会话聊了考试', at: now - 8 * 3600000 });
  transcript.appendEvent({ sessionId: 'sOld', endId: 'dsh-go', type: 'assistant', content: '好的', at: now - 8 * 3600000 });
  const tidy = await import('../src/consciousness/tidy.js');
  const tidyOut = await tidy.tidy({ now });
  assert.ok(tidyOut.archived.some((x) => x.sessionId === 'sOld'));
  assert.equal(extractCalls, 2, '会话整理归档旧会话时触发一次记忆抽取');

  await mock.close();
});
