import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs';
import { useTempData, loadTempConfig, startMockServer } from './helpers.mjs';

const dataDir = useTempData();

test('知识库网关 + 六步维护 + 健康只读 + 备份 + 事件死信', async () => {
  const cfg = await loadTempConfig(dataDir);
  cfg.consciousness.embedding.provider = 'none';
  cfg.consciousness.knowledge.themesPerRun = 1;
  const mock = await startMockServer(async (req, res, body) => {
    const sys = body.messages?.find((m) => m.role === 'system')?.content || '';
    if (sys.includes('主题派生器')) {
      const paths = [...String(body.messages?.find((m) => m.role === 'user')?.content || '').matchAll(/路径：(.+)/g)]
        .map((m) => m[1].trim())
        .slice(0, 3);
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              index: 0,
              message: {
                role: 'assistant',
                content: JSON.stringify({ pages: [{ title: '主题甲', content: '# 主题甲\n\n结论先行。', sources: paths }] }),
              },
            },
          ],
        }),
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ index: 0, message: { role: 'assistant', content: '{}' } }] }));
  });
  cfg.upstream.baseUrl = mock.url;

  try {
    const { ensureSkeleton } = await import('../src/consciousness/bootstrap.js');
    await ensureSkeleton();
    const db = await import('../src/consciousness/db.js');
    const transcript = await import('../src/consciousness/transcript.js');
    const nodes = await import('../src/consciousness/sessionNodes.js');
    const vault = await import('../src/consciousness/vault.js');
    const gateway = await import('../src/consciousness/kbGateway.js');
    const registry = await import('../src/consciousness/registry.js');
    const maintenance = await import('../src/consciousness/maintenance.js');
    const health = await import('../src/consciousness/health.js');
    const backup = await import('../src/consciousness/backup.js');
    const eventsMod = await import('../src/consciousness/events.js');
    const root = path.join(dataDir, 'consciousness');
    const vaultRoot = path.join(dataDir, 'wiki');

    const convMd = () => {
      const dir = path.join(vaultRoot, '20-对话');
      if (!fs.existsSync(dir)) return [];
      return fs
        .readdirSync(dir)
        .filter((f) => f.endsWith('.md'))
        .map((f) => ({ file: path.join(dir, f), text: fs.readFileSync(path.join(dir, f), 'utf8') }));
    };

    // a) 补漏：sA 已归档但从未导出 → 维护后出现 md
    transcript.appendEvent({ sessionId: 'sA', endId: 'desktop', type: 'user', content: '补漏会话内容' });
    nodes.markNodeArchived(nodes.nodeBySessionId('sA').session_key);

    // b) 外部删除：sB 导出过（注册表有记录）后文件被删 → 维护后库内删除并归档
    transcript.appendEvent({ sessionId: 'sB', endId: 'desktop', type: 'user', content: '外部删除会话内容' });
    const nodeB = nodes.nodeBySessionId('sB');
    nodes.markNodeArchived(nodeB.session_key);
    const relB = await vault.exportSession({ sessionId: 'sB', endId: 'desktop', events: transcript.eventsFor('sB') });
    fs.rmSync(path.join(vaultRoot, relB));

    // c) 未归档残留：sC 活跃但有导出 md → 维护后 md 被删、事件保留
    transcript.appendEvent({ sessionId: 'sC', endId: 'desktop', type: 'user', content: '活跃会话残留' });
    await gateway.writeObject({
      relPath: '20-对话/residue-c.md',
      content: '# 残留',
      type: 'conversation',
      source: 'session',
      extra: { session_id: 'sC' },
    });

    // d) 冗余快照：sD 导出两份 → 保留一份
    transcript.appendEvent({ sessionId: 'sD', endId: 'desktop', type: 'user', content: '重复快照' });
    nodes.markNodeArchived(nodes.nodeBySessionId('sD').session_key);
    await vault.exportSession({ sessionId: 'sD', endId: 'desktop', events: transcript.eventsFor('sD') });
    await vault.exportSession({ sessionId: 'sD', endId: 'desktop', events: transcript.eventsFor('sD') });

    // e) 空段：只有 frontmatter 的 md
    const emptyRes = await gateway.writeObject({ layer: '40-知识', name: '空段', content: '', type: 'note' });

    // g-输入：主题派生素材（需 ≥2 个可解析来源）
    await gateway.writeObject({ layer: '40-知识', name: '素材甲', content: '# 素材甲\n\n可用于派生的知识。', type: 'note' });
    await gateway.writeObject({ layer: '40-知识', name: '素材乙', content: '# 素材乙\n\n另一份背景资料。', type: 'note' });

    const result = await maintenance.runDailyMaintenance();
    assert.equal(result.ok, true, JSON.stringify(result.steps));
    assert.ok(result.steps.exportMissing.exported >= 1, '补漏应导出 sA');
    assert.ok(result.steps.alignExternal.externalDeleted >= 1, '外部删除应反向删库');

    const mdNow = convMd();
    const hasSession = (sid) => mdNow.some((m) => m.text.includes(`session_id: ${sid}`));
    assert.ok(hasSession('sA'), 'sA 应被补漏导出');
    assert.ok(!hasSession('sB'), 'sB md 应已外部删除');
    assert.equal(transcript.hasEvents('sB'), false, '外部删除后事件应移除');
    assert.equal(transcript.isDeadSession('sB'), true);
    assert.ok(!mdNow.some((m) => m.file.includes('residue-c')), 'sC 残留 md 应删除');
    assert.ok(transcript.hasEvents('sC'), 'sC 事件保留');
    assert.equal(mdNow.filter((m) => m.text.includes('session_id: sD')).length, 1, 'sD 冗余快照只留一份');
    assert.equal(fs.existsSync(path.join(vaultRoot, emptyRes.path)), false, '空段应删除');

    // f) 注册表自愈：灌一条同 uid 的错误路径
    const regMap = await registry.loadRegistry();
    const anyObj = [...regMap.values()][0];
    await registry.appendObject({ ...anyObj, path: '99-错误/错误.md' });
    const healed = await registry.reconcileFromFiles({ write: true });
    assert.ok(healed.updated + healed.inserted + healed.removed >= 0);
    const after = await registry.loadRegistry();
    assert.equal(after.get(anyObj.uid).path, anyObj.path, '注册表应以文件 uid 为准恢复');

    // g) 主题派生（mock；规则：≥2 来源、写入 Synthesis/）
    const derivedFile = path.join(vaultRoot, '50-派生', 'Synthesis', '主题甲.md');
    assert.ok(fs.existsSync(derivedFile), '主题派生应写入 50-派生/Synthesis');
    const derivedText = fs.readFileSync(derivedFile, 'utf8');
    assert.match(derivedText, /uid: obj_/);
    assert.match(derivedText, /sources: obj_[^,\n]+, ?obj_/, '派生页需挂 ≥2 个源 uid');
    assert.match(derivedText, /## 来源/);
    assert.match(derivedText, /- \[\[40-知识\/[^\]|]+\|[^\]]+\]\]/, '派生页来源应为 Obsidian wikilink');

    // h) 健康巡检只读：DB total_changes 与 md 集合不变（仅新增 Health 报告）
    const mdBefore = new Set(
      [...fs.readdirSync(vaultRoot, { recursive: true })].filter((f) => String(f).endsWith('.md') && !String(f).includes('70-系统')),
    );
    const changesBefore = Number(db.getDb().prepare('SELECT total_changes() AS n').get().n);
    const report = await health.healthReport();
    const changesAfter = Number(db.getDb().prepare('SELECT total_changes() AS n').get().n);
    assert.equal(changesAfter, changesBefore, '健康巡检不得修改数据库（规则7）');
    const mdAfter = new Set(
      [...fs.readdirSync(vaultRoot, { recursive: true })].filter((f) => String(f).endsWith('.md') && !String(f).includes('70-系统')),
    );
    assert.deepEqual([...mdAfter].sort(), [...mdBefore].sort(), '健康巡检不得修改 md');
    assert.ok(fs.existsSync(path.join(vaultRoot, report.path)));
    assert.ok(Array.isArray(report.checks) && report.checks.length >= 5);

    // i) 事件消费与死信
    await gateway.writeObject({ layer: '40-知识', name: '事件测试', content: '# 事件\n\n正文', type: 'note' });
    let hooked = 0;
    const consumed = await eventsMod.consumeEvents({ handler: async () => { hooked += 1; throw new Error('boom'); } });
    assert.ok(consumed.failed >= 1);
    const failedDir = path.join(vaultRoot, '70-系统', 'Logs', 'failed');
    assert.ok(fs.existsSync(failedDir) && fs.readdirSync(failedDir).length >= 1, '失败应进死信');
    const consumed2 = await eventsMod.consumeEvents({ handler: async () => { hooked += 1; } });
    assert.equal(consumed2.processed, 0, 'cursor 生效，不重复消费');

    // j) 备份
    const bk = await backup.backupNow({ reason: 'test' });
    assert.equal(bk.ok, true);
    assert.ok(fs.existsSync(path.join(bk.path, 'consciousness.sqlite')));
    assert.ok(fs.existsSync(path.join(bk.path, 'index-meta.json')));
    assert.ok(bk.mdFiles >= 1);
  } finally {
    await mock.close();
  }
});
