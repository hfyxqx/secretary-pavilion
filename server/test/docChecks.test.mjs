import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { useTempData, loadTempConfig, startMockServer } from './helpers.mjs';

const dataDir = useTempData();

test('extractWindowsPaths / extractToolRefs：占位符截断、路径清洗、工具名识别', async () => {
  const { extractWindowsPaths, extractToolRefs } = await import('../src/docChecks.js');
  const paths = extractWindowsPaths('- 交付在 `G:\\workspace\\文件\\<任务名>\\_work\\` 下；源码在 `G:\\secretary-pavilion\\server`。');
  assert.ok(paths.some((p) => p.path === 'G:\\workspace\\文件' && p.template), JSON.stringify(paths));
  assert.ok(paths.some((p) => p.path === 'G:\\secretary-pavilion\\server'));

  const spaced = extractWindowsPaths('- `E:\\weixin  data\\xwechat_files\\<wxid>\\db_storage` 源库');
  assert.ok(spaced.some((p) => p.path === 'E:\\weixin  data\\xwechat_files' && p.template), JSON.stringify(spaced));

  const refs = extractToolRefs('先跑 `session.maintenance` 与 `memory_search`，文件 `wx-fresh.py` 不算');
  assert.deepEqual(refs, ['session.maintenance', 'memory_search']);
});

test('runDocChecks：缺失路径与未知工具被记录，不改原文档', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
  await ensureSkeleton();
  const identity = await import('../src/identity.js');
  const toolsDocMod = await import('../src/toolsDoc.js');

  const existingFile = path.join(dataDir, 'exists.txt');
  fs.writeFileSync(existingFile, 'ok');
  const missing = path.join(dataDir, 'no-such-dir', 'x.txt');
  const sample = [
    '# AGENTS.md',
    `- 现有证据：\`${existingFile}\`。`,
    `- 过期路径：\`${missing}\`。`,
    '- 用 `list_files` 看目录，废弃工具 `ghost_tool` 不要用。',
    '- 密钥行 api_key = sk-abcdefghijklmnop123456 在 `Z:\\secret\\k.txt`（跳过）。',
  ].join('\n');
  await identity.writeDoc('AGENTS.md', sample, 'replace');
  await toolsDocMod.upsertSection({ key: 'end:operit', title: 'Operit（operit）', content: '### list_files\n读取目录' });
  const promptMod = await import('../src/prompt.js');
  await promptMod.capture('operit', ['### list_files\n读取目录（截取到的 Operit 系统提示词）'], { software: 'Operit' });

  const { runDocChecks, readChecks } = await import('../src/docChecks.js');
  const res = await runDocChecks();
  assert.equal(res.ok, true);
  assert.ok(res.findings.some((f) => f.kind === 'path-missing' && f.value === missing), JSON.stringify(res.findings));
  assert.ok(!res.findings.some((f) => f.kind === 'path-missing' && f.value === existingFile));
  assert.ok(res.findings.some((f) => f.kind === 'tool-unknown' && f.value === 'ghost_tool'));
  assert.ok(!res.findings.some((f) => f.kind === 'tool-unknown' && f.value === 'list_files'));
  assert.ok(!res.findings.some((f) => String(f.value).includes('secret\\k.txt')), '密钥行应跳过');
  const saved = await readChecks();
  assert.equal(saved.findings.length, res.findings.length);
  assert.ok((await identity.readDoc('AGENTS.md')).includes(missing), '原文档不得被改写');
});

test('runSuggestionReview：模型批量判断疑点只写建议文件，不改文档；同批不重复调用', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  cfg.consciousness.knowledge.suggestionsPerRun = 8;
  let calls = 0;
  let lastUser = '';
  const mock = await startMockServer(async (req, res, body) => {
    calls += 1;
    lastUser = body.messages?.find((m) => m.role === 'user')?.content || '';
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: JSON.stringify({
                suggestions: [
                  {
                    file: 'AGENTS.md',
                    quote: '过期路径',
                    issue: '路径在磁盘上不存在',
                    suggestion: '核实后删除或更新该路径',
                    kind: 'stale',
                    confidence: 0.9,
                  },
                ],
              }),
            },
          },
        ],
      }),
    );
  });
  cfg.upstream.baseUrl = mock.url;
  cfg.upstream.model = 'mock-model';
  try {
    const identity = await import('../src/identity.js');
    const before = await identity.readDoc('AGENTS.md');
    const notesDir = path.join(dataDir, 'consciousness', 'notes');
    fs.mkdirSync(notesDir, { recursive: true });
    fs.writeFileSync(
      path.join(notesDir, 'ownership-deferred.jsonl'),
      `${[
        JSON.stringify({
          date: '2026-12-16',
          endId: 'operit',
          file: 'AGENTS.md',
          owner: 'windows',
          line: '- 交付文件放 `G:\\workspace\\文件\\<任务名>\\`',
        }),
        JSON.stringify({
          date: '2026-12-16',
          endId: 'operit',
          file: 'AGENTS.md',
          owner: 'windows',
          line: '- Authorization: Bearer abcdefghijklmnop123456',
        }),
      ].join('\n')}\n`,
    );

    const { runSuggestionReview, suggestionsJsonFile, suggestionsMdFile } = await import(
      '../src/consciousness/docSuggestions.js'
    );
    const out = await runSuggestionReview({ date: '2026-12-16' });
    assert.equal(out.ok, true, JSON.stringify(out));
    assert.ok(out.suggestions >= 1);
    assert.equal(calls, 1);
    assert.ok(!lastUser.includes('abcdefghijklmnop'), '密钥行不得送入模型');
    assert.ok(lastUser.includes('workspace'), '普通疑点应送入模型');

    const saved = JSON.parse(fs.readFileSync(suggestionsJsonFile(), 'utf8'));
    assert.ok(saved.suggestions.some((s) => s.kind === 'stale' && s.suggestion.includes('核实')));
    assert.equal(await identity.readDoc('AGENTS.md'), before, '原文档不得被改写');
    assert.ok(fs.existsSync(suggestionsMdFile()));
    assert.ok(fs.readFileSync(suggestionsMdFile(), 'utf8').includes('未改动任何原文档'));

    const again = await runSuggestionReview({ date: '2026-12-16' });
    assert.equal(again.skipped, 'unchanged');
    assert.equal(calls, 1, '同一批疑点不重复调用模型');
  } finally {
    await mock.close();
  }
});
