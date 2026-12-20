#!/usr/bin/env node
// 端到端自测：在临时 data 目录跑通「对话→整理→知识库维护→梦境→检索→恢复→健康→备份」。
// 用法：node scripts/e2e-memory.js
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'secretary-pavilion-e2e-'));
process.env.INTELLIGENT_PROXY_DATA = tmp;

function detVec(text, dims) {
  const hash = crypto.createHash('sha256').update(String(text)).digest();
  let seed = hash.readUInt32LE(0) || 1;
  const vec = [];
  let norm = 0;
  for (let i = 0; i < dims; i += 1) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    const v = (seed / 4294967296) * 2 - 1;
    vec.push(v);
    norm += v * v;
  }
  const n = Math.sqrt(norm) || 1;
  return vec.map((v) => v / n);
}

function startMock() {
  let corpusRel = '';
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const c of req) raw += c;
    let body = {};
    try {
      body = JSON.parse(raw || '{}');
    } catch {
      body = {};
    }
    const send = (obj) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(obj));
    };
    if (req.url === '/api/embed') {
      send({ embeddings: (body.input || []).map((t) => detVec(t, 8)) });
      return;
    }
    if (req.url.startsWith('/v1/embeddings')) {
      send({ data: (body.input || []).map((t, index) => ({ index, embedding: detVec(t, 8) })) });
      return;
    }
    const sys = body.messages?.find((m) => m.role === 'system')?.content || '';
    const user = body.messages?.find((m) => m.role === 'user')?.content || '';
    let content = '{}';
    if (sys.includes('梦境整理器·Light')) {
      corpusRel = (/路径：(.+)/.exec(user) || [])[1] || 'missing.txt';
      content = JSON.stringify({
        candidates: [{ text: '用户偏好本地部署', confidence: 0.9, kind: 'memory', evidence: [{ file: corpusRel.trim(), line: 4 }] }],
      });
    } else if (sys.includes('梦境整理器·REM')) {
      content = JSON.stringify({ patterns: ['本地优先'], repeatedThemes: ['本地部署'], contradictions: [] });
    } else if (sys.includes('梦境整理器·Deep')) {
      content = JSON.stringify({
        scored: [
          {
            text: '用户偏好本地部署',
            score: 0.9,
            confidence: 0.9,
            kind: 'memory',
            evidence: [{ file: corpusRel.trim(), line: 4 }],
            promote: true,
          },
        ],
      });
    } else if (sys.includes('主题派生器')) {
      const paths = [...String(user).matchAll(/路径：(.+)/g)].map((m) => m[1].trim()).slice(0, 3);
      content = JSON.stringify({ pages: [{ title: 'E2E 派生页', content: '# E2E 派生页\n\n结论先行。', sources: paths }] });
    } else if (sys.includes('画像回顾器')) {
      content = JSON.stringify({ user: [{ text: '用户重视可恢复性', confidence: 0.9, evidence: [{ file: 'memory/x.md', line: 1 }] }] });
    }
    send({ choices: [{ index: 0, message: { role: 'assistant', content } }] });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, url: `http://127.0.0.1:${server.address().port}` }));
  });
}

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? '✔' : '✖'} ${name}${detail ? ` — ${detail}` : ''}`);
}

async function main() {
  const { loadConfig, getConfig } = await import('../server/src/config.js');
  await loadConfig();
  const cfg = getConfig();
  cfg.consciousness.root = path.join(tmp, 'consciousness');
  cfg.consciousness.vault = path.join(tmp, 'wiki');
  cfg.consciousness.db = path.join(tmp, 'state', 'consciousness.sqlite');
  cfg.consciousness.schedule.enabled = false;
  cfg.consciousness.embedding = { provider: 'ollama', baseUrl: '', model: 'mock', dims: 8, apiKey: '', batch: 8 };
  cfg.consciousness.knowledge.themesPerRun = 1;
  cfg.consciousness.dreaming = { corpusDays: 2, minPromoteConfidence: 0.6, maxCandidates: 10 };
  cfg.consciousness.tidy = {
    policy: 'legacy',
    allowDelete: true,
    deleteBelowTokens: 100,
    deleteIdleHours: 2,
    archiveMidIdleHours: 6,
    archiveHighIdleHours: 24,
    highTokens: 1000,
    protectEnds: ['main'],
    protectedSessionKeys: [],
    coldEvents: 50000,
    coldBytes: 8388608,
  };

  const mock = await startMock();
  cfg.upstream.baseUrl = mock.url;
  cfg.consciousness.embedding.baseUrl = mock.url;

  try {
    const { ensureSkeleton } = await import('../server/src/consciousness/bootstrap.js');
    const { appendEvent } = await import('../server/src/consciousness/transcript.js');
    const transcript = await import('../server/src/consciousness/transcript.js');
    const tidy = await import('../server/src/consciousness/tidy.js');
    const maintenance = await import('../server/src/consciousness/maintenance.js');
    const dreaming = await import('../server/src/consciousness/dreaming.js');
    const { recallSearch, openOriginal } = await import('../server/src/consciousness/indexSearch.js');
    const archive = await import('../server/src/consciousness/archive.js');
    const health = await import('../server/src/consciousness/health.js');
    const backup = await import('../server/src/consciousness/backup.js');
    const identity = await import('../server/src/identity.js');
    const { todayStr } = await import('../server/src/util.js');

    await ensureSkeleton();
    check('bootstrap 骨架', fs.existsSync(path.join(tmp, 'consciousness', 'SOUL.md')));

    const now = Date.now();
    const H = 3600000;
    appendEvent({ sessionId: 'e2eDel', endId: 'desktop', type: 'user', content: '本地部署更合适（可删除会话）', at: now - 3 * H });
    appendEvent({ sessionId: 'e2eArc', endId: 'desktop', type: 'user', content: `本地部署更合适。${'字'.repeat(150)}`, at: now - 7 * H });
    appendEvent({ sessionId: 'e2eArc', endId: 'desktop', type: 'assistant', content: '记录完毕', at: now - 7 * H });
    appendEvent({ sessionId: 'e2eMain', endId: 'main', type: 'user', content: '主会话不应被动', at: now - 5 * H });

    const t = await tidy.tidy({ now });
    check('tidy 分档删除', t.deleted.some((x) => x.sessionId === 'e2eDel'));
    check('tidy 分档归档', t.archived.some((x) => x.sessionId === 'e2eArc'));
    check('tidy 保护 main', t.protected.some((x) => x.sessionId === 'e2eMain'));

    const gateway = await import('../server/src/consciousness/kbGateway.js');
    await gateway.writeObject({ layer: '40-知识', name: 'E2E 素材', content: '# E2E 素材\n\n用于主题派生的背景资料。', type: 'note' });
    await gateway.writeObject({ layer: '40-知识', name: 'E2E 素材二', content: '# E2E 素材二\n\n第二份背景资料。', type: 'note' });

    const k = await maintenance.runDailyMaintenance();
    check('知识库六步维护', k.ok, k.failedSteps?.join(',') || '');
    check('主题派生写入', fs.existsSync(path.join(tmp, 'wiki', '50-派生', 'Synthesis', 'E2E 派生页.md')));

    const d = await dreaming.runDreamPipeline({ date: todayStr() });
    check('梦境三段晋级', d.promoted >= 1, `promoted=${d.promoted}`);
    check('MEMORY 得到晋级', (await identity.readDoc('MEMORY.md')).includes('用户偏好本地部署'));

    const recall = await recallSearch('本地部署', { topK: 5 });
    const hit = recall.hits.find((h) => h.sessionId === 'e2eArc') || recall.hits[0];
    check('检索命中', Boolean(hit), hit ? `${hit.source} ${hit.path}` : '');
    if (hit) {
      const original = await openOriginal(hit);
      check('命中回原文', Boolean(original), original?.kind || '');
    }

    const restored = await archive.restoreSession('e2eDel');
    check('归档恢复', restored.ok && transcript.eventsFor('e2eDel').length > 0);

    const h = await health.healthReport();
    check('健康巡检', Array.isArray(h.checks) && h.checks.length >= 6, `异常 ${h.checks.filter((c) => !c.ok).length} 项`);

    const bk = await backup.backupNow({ reason: 'e2e' });
    check('备份', bk.ok && fs.existsSync(path.join(bk.path, 'consciousness.sqlite')));
  } finally {
    await new Promise((resolve) => mock.server.close(resolve));
  }

  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} 项通过；临时数据：${tmp}`);
  if (failed.length) process.exitCode = 1;
}

main().catch((e) => {
  console.error('e2e 失败:', e);
  process.exit(1);
});
