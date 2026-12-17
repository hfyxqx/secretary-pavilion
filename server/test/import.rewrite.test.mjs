import { test } from 'node:test';
import assert from 'node:assert/strict';

test('loadRules：读 6 条规则且 id 唯一、上限 60', async () => {
  const { loadRules, MAX_RULES } = await import('../src/consciousness/import/rewrite.js');
  const rules = await loadRules();
  assert.ok(rules.length >= 6 && rules.length <= MAX_RULES);
  assert.equal(new Set(rules.map((r) => r.id)).size, rules.length);
  assert.ok(rules.some((r) => r.id === 'paths.openclaw' && r.action === 'rewrite' && !r.coreAction));
  assert.ok(rules.some((r) => r.id === 'paths.host' && r.action === 'note'));
  assert.ok(rules.some((r) => r.id === 'cmd.host' && r.coreAction === 'note'));
  assert.ok(rules.some((r) => r.id === 'skill.whitelist' && r.coreAction === 'note'));
  assert.ok(rules.some((r) => r.id === 'pronoun.zh.single' && r.type === 'pronoun' && r.action === 'rewrite'));
  assert.ok(rules.some((r) => r.id === 'pronoun.en.i.cap' && r.type === 'pronoun'));
  assert.ok(rules.some((r) => r.id === 'budget.cut'));
});

test('applyPronounRules：中英文各种第一人称写法改第二人称，保护非代词用法/代码/路径', async () => {
  const { loadRules, applyPronounRules } = await import('../src/consciousness/import/rewrite.js');
  const rules = await loadRules();
  const src = [
    '我是助手，我的工作区在 G:\\workspace\\小墨，请告诉我结果。',
    '我们自己决定，但咱们要先问铭；本人不擅自操作；我们保持一致；我方确认。',
    '自我纠偏；自我介绍要简短；忘我工作；我行我素不可取；你死我活。',
    '示例 `I am my own` 原样保留；路径 C:\\Users\\me\\my\\... 不改；I/O 不换算；AI 不动。',
    "I'm ready. I've checked, I'll go, I'd agree. My duty is to help; me, mine, myself.",
    "We follow our rules; us, ours, ourselves; we're sure.",
    '- 路径 https://example.com/my/page 不改。',
  ].join('\n');
  const out = applyPronounRules(src, rules);
  const lines = out.text.split('\n');
  assert.equal(lines[0], '你是助手，你的工作区在 G:\\workspace\\小墨，请告诉你结果。');
  assert.equal(lines[1], '你自己决定，但你要先问铭；你不擅自操作；你保持一致；你确认。');
  assert.equal(lines[2], '自我纠偏；自我介绍要简短；忘我工作；我行我素不可取；你死我活。');
  assert.equal(lines[3], '示例 `I am my own` 原样保留；路径 C:\\Users\\me\\my\\... 不改；I/O 不换算；AI 不动。');
  assert.equal(lines[4], "You're ready. You've checked, You'll go, You'd agree. Your duty is to help; you, yours, yourself.");
  assert.equal(lines[5], "You follow your rules; you, yours, yourselves; you're sure.");
  assert.equal(lines[6], '- 路径 https://example.com/my/page 不改。');
  assert.ok(out.hits.includes('pronoun.zh.single') && out.hits.includes('pronoun.en.im.cap'));
  assert.equal(applyPronounRules(out.text, rules).text, out.text, '二次运行应幂等');
});

test('applyRulesToText core scope：workspace 原地改写；非意识根路径行/命令/白名单移入 notes，渠道仍删除', async () => {
  const { loadRules, applyRulesToText } = await import('../src/consciousness/import/rewrite.js');
  const rules = await loadRules();
  const src = [
    '成员目录：C:\\Users\\me\\.openclaw\\workspace\\memory 存放每日记忆',
    '- 技能目录：C:\\Users\\me\\.openclaw\\skills\\demo',
    '- 用 openclaw gateway call 重启通道',
    '- 每周向微信群发周报',
    '- skills 白名单：新 skill 必须追加，否则 skills check 报 not allowed',
    '- heartbeat:main 每 2 小时跑一次',
    '无关的一行',
  ].join('\n');
  const out = applyRulesToText(src, rules, { scope: 'core' });
  assert.ok(out.text.includes('data/consciousness\\memory'), '旧 workspace 路径应原地换成意识根');
  assert.ok(!out.text.includes('.openclaw'), '非意识根路径行应移出核心文档');
  assert.ok(!out.text.includes('openclaw gateway call'), '命令行应移出核心文档');
  assert.ok(!out.text.includes('skills check'), '白名单行应移出核心文档');
  assert.ok(!out.text.includes('微信群'), '渠道行仍删除');
  assert.ok(out.text.includes('heartbeat:main'), 'reference 规则保留原句');
  assert.deepEqual(out.notes.map((n) => n.ruleId), ['paths.host', 'cmd.host', 'skill.whitelist']);
  assert.ok(out.notes[0].text.includes('C:\\Users\\me\\.openclaw\\skills\\demo'), 'notes 保留原始路径');
  assert.equal(out.changes.filter((c) => c.action === 'note').length, 3);
  assert.ok(out.changes.some((c) => c.ruleId === 'paths.openclaw' && c.action === 'rewrite'));
});

test('applyRulesToText：只改写 workspace 路径；非意识根 .openclaw 路径原样保留、不改不删', async () => {
  const { loadRules, applyRulesToText } = await import('../src/consciousness/import/rewrite.js');
  const rules = await loadRules();
  const src = [
    '成员目录：C:\\Users\\me\\.openclaw\\workspace\\memory 存放每日记忆',
    '- 技能目录：C:\\Users\\me\\.openclaw\\skills\\demo',
    '- 备份在 C:\\Users\\me\\.openclaw\\',
    '- 用 openclaw gateway call 重启通道',
    '- 每周向微信群发周报',
    '- heartbeat:main 每 2 小时跑一次',
    '无关的一行',
  ].join('\n');
  const out = applyRulesToText(src, rules);
  assert.ok(out.text.includes('data/consciousness\\memory'));
  assert.ok(!out.text.includes('.openclaw\\workspace'), '旧 workspace 路径必须被换掉');
  assert.ok(out.text.includes('C:\\Users\\me\\.openclaw\\skills\\demo'), '非意识根路径必须原样保留');
  assert.ok(out.text.includes('C:\\Users\\me\\.openclaw\\'));
  assert.ok(!out.text.includes('openclaw gateway call'), '宿主命令必须删除');
  assert.ok(!out.text.includes('微信群'), '渠道行必须删除');
  assert.ok(out.text.includes('heartbeat:main'), 'reference 规则保留原句');
  assert.ok(out.hits.includes('paths.openclaw') && out.hits.includes('cmd.host'));
  assert.ok(out.hits.includes('chan.qqwx') && out.hits.includes('sched.heartbeat'));
  assert.ok(!out.hits.includes('paths.host'), 'paths.host 只在核心文档生效');
  assert.equal(out.notes.length, 0);
});
