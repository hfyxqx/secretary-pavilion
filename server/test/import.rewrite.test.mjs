import { test } from 'node:test';
import assert from 'node:assert/strict';

test('loadRules：读 6 条规则且 id 唯一、上限 60', async () => {
  const { loadRules, MAX_RULES } = await import('../src/consciousness/import/rewrite.js');
  const rules = await loadRules();
  assert.ok(rules.length >= 6 && rules.length <= MAX_RULES);
  assert.equal(new Set(rules.map((r) => r.id)).size, rules.length);
  assert.ok(rules.some((r) => r.id === 'paths.openclaw' && r.action === 'rewrite'));
  assert.ok(rules.some((r) => r.id === 'budget.cut'));
});

test('applyRulesToText：路径改写、命令删除、渠道删除、心跳保留（reference）', async () => {
  const { loadRules, applyRulesToText, hostTraceLines } = await import('../src/consciousness/import/rewrite.js');
  const rules = await loadRules();
  const src = [
    '成员目录：C:\\Users\\me\\.openclaw\\workspace\\memory 存放每日记忆',
    '- 用 openclaw gateway call 重启通道',
    '- 每周向微信群发周报',
    '- heartbeat:main 每 2 小时跑一次',
    '无关的一行',
  ].join('\n');
  const out = applyRulesToText(src, rules);
  assert.ok(out.text.includes('data/consciousness'));
  assert.ok(!out.text.includes('C:\\Users\\me\\.openclaw'), '旧路径必须被换掉');
  assert.ok(!out.text.includes('openclaw gateway call'), '宿主命令必须删除');
  assert.ok(!out.text.includes('微信群'), '渠道行必须删除');
  assert.ok(out.text.includes('heartbeat:main'), 'reference 规则保留原句');
  assert.ok(out.hits.includes('paths.openclaw') && out.hits.includes('cmd.host'));
  assert.ok(out.hits.includes('chan.qqwx') && out.hits.includes('sched.heartbeat'));
  // 改写/删除后不应残留 openclaw 字样（reference 行本身不含该词）
  assert.deepEqual(hostTraceLines(out.text), []);
});
