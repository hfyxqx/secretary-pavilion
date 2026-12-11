import path from 'node:path';
import { promises as fs } from 'node:fs';
import { getConfig } from '../config.js';
import { atomicWrite, createLogger, ensureDir, readFileIfExists, todayStr } from '../util.js';
import * as db from './db.js';
import * as index from './index.js';
import * as registry from './registry.js';
import * as store from './store.js';
import * as transcript from './transcript.js';
import * as vault from './vault.js';

const log = createLogger('consciousness:health');

async function scanLayers(layers) {
  const root = store.vaultRoot();
  const items = [];
  for (const layer of layers) {
    for (const full of await vault.listMd(path.join(root, layer))) {
      const text = await readFileIfExists(full);
      if (text === null) continue;
      const st = await fs.stat(full).catch(() => null);
      items.push({
        rel: path.relative(root, full).replace(/\\/g, '/'),
        text,
        fm: registry.parseFrontmatter(text),
        mtime: st?.mtimeMs || 0,
      });
    }
  }
  return items;
}

/**
 * 清单 6.3 健康巡检：只读（除写 Health/<date>.md），只报告不修改。
 */
export async function healthReport({ date = todayStr() } = {}) {
  if (!db.isReady()) return { skipped: 'db-unavailable' };
  const safeDate = /^\d{4}-\d{2}-\d{2}$/.test(String(date)) ? String(date) : todayStr();
  const h = db.getDb();
  const checks = [];

  // 1) 注册表 vs 磁盘
  try {
    const reg = await registry.reconcileFromFiles({ write: false });
    checks.push({
      name: '注册表与磁盘一致',
      ok: reg.inserted === 0 && reg.updated === 0 && reg.removed === 0 && reg.missingUid.length === 0,
      detail: `inserted=${reg.inserted} updated=${reg.updated} removed=${reg.removed} missingUid=${reg.missingUid.length}`,
    });
  } catch (e) {
    checks.push({ name: '注册表与磁盘一致', ok: false, detail: e.message });
  }

  // 2) 派生页溯源覆盖
  try {
    const derived = await scanLayers(['45-派生']);
    const regMap = await registry.loadRegistry();
    let total = 0;
    let resolved = 0;
    const broken = [];
    for (const item of derived) {
      const sources = String(item.fm.sources || '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      for (const uid of sources) {
        total += 1;
        if (regMap.has(uid)) resolved += 1;
        else broken.push(uid);
      }
    }
    checks.push({
      name: '派生页溯源覆盖',
      ok: total === 0 || resolved === total,
      detail: `${resolved}/${total}${broken.length ? ` 断链=${broken.slice(0, 3).join(',')}` : ''}`,
    });
  } catch (e) {
    checks.push({ name: '派生页溯源覆盖', ok: false, detail: e.message });
  }

  // 3) 索引三表
  const counts = index.verifyCounts();
  checks.push({
    name: '索引三表行数一致',
    ok: Boolean(counts.equal),
    detail: JSON.stringify(counts),
  });

  // 4) 索引死块
  try {
    let deadSources = 0;
    let deadChunks = 0;
    const rows = h.prepare("SELECT id, path, source FROM memory_index_sources WHERE path LIKE 'sessions:%'").all();
    for (const row of rows) {
      const sid = String(row.path).slice('sessions:'.length);
      if (transcript.isDeadSession(sid)) {
        deadSources += 1;
        deadChunks += Number(
          h
            .prepare('SELECT COUNT(*) AS n FROM memory_index_chunks WHERE path = ? AND source = ?')
            .get(row.path, row.source || 'sessions').n,
        );
      }
    }
    checks.push({ name: '索引死块', ok: deadChunks === 0, detail: `死源=${deadSources} 死块=${deadChunks}` });
  } catch (e) {
    checks.push({ name: '索引死块', ok: false, detail: e.message });
  }

  // 5) 长期未审页面（needs_review: true 超 30 天）
  try {
    const all = await scanLayers(store.KB_LAYERS);
    const cutoff = Date.now() - 30 * 86400000;
    const stale = all.filter((item) => String(item.fm.needs_review) === 'true' && item.mtime < cutoff);
    checks.push({ name: '长期未审页面', ok: stale.length === 0, detail: `${stale.length} 页超 30 天${stale.length ? `（如 ${stale[0].rel}）` : ''}` });
  } catch (e) {
    checks.push({ name: '长期未审页面', ok: false, detail: e.message });
  }

  // 6) 归档体积
  try {
    const single = h.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(source_bytes),0) AS b FROM session_transcript_archives').get();
    const cold = h.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(raw_bytes),0) AS b FROM session_transcript_cold_archives').get();
    checks.push({
      name: '归档体积',
      ok: true,
      detail: `单档 ${single.n} 份/${(Number(single.b) / 1048576).toFixed(1)}MB；冷分片 ${cold.n} 片/${(Number(cold.b) / 1048576).toFixed(1)}MB`,
    });
  } catch (e) {
    checks.push({ name: '归档体积', ok: false, detail: e.message });
  }

  // 7) 规则查重（清单第 9 条）：核心文档与 00-规则 中同一判据不得写两处
  try {
    const normalize = (line) => String(line).replace(/^[-*#>\d.\s]+/, '').replace(/\s+/g, ' ').trim();
    const seen = new Map();
    const dups = [];
    const collect = (src, text) => {
      for (const line of String(text).split(/\r?\n/)) {
        if (!line.trim()) continue;
        if (!(line.startsWith('- ') || /^\d+\./.test(line.trim()) || /^#{2,4}\s/.test(line))) continue;
        const norm = normalize(line);
        if (norm.length < 6) continue;
        if (seen.has(norm)) dups.push(`${seen.get(norm)} ↔ ${src}`);
        else seen.set(norm, src);
      }
    };
    const identityMod = await import('../identity.js');
    for (const file of ['SOUL.md', 'IDENTITY.md', 'AGENTS.md', 'USER.md', 'MEMORY.md']) {
      collect(file, await identityMod.readDoc(file));
    }
    for (const item of await scanLayers(['00-规则'])) collect(item.rel, item.text);
    checks.push({
      name: '规则查重',
      ok: dups.length === 0,
      detail: dups.length ? `${dups.length} 处重复；如 ${dups[0]}` : '核心文档与规则层无重复判据',
    });
  } catch (e) {
    checks.push({ name: '规则查重', ok: false, detail: e.message });
  }

  // 8) 结构 lint（只读，规则层要求）
  try {
    const maintenanceMod = await import('./maintenance.js');
    const lint = await maintenanceMod.lintStructure();
    checks.push({
      name: '结构 lint',
      ok: lint.error === 0 && lint.warn === 0,
      detail: `warn=${lint.warn} error=${lint.error} info=${lint.info}`,
    });
  } catch (e) {
    checks.push({ name: '结构 lint', ok: false, detail: e.message });
  }

  // 9) 组件日志滚动状态
  try {
    const dir = path.join(store.vaultRoot(), '90-系统', 'Logs', 'components');
    const files = await fs.readdir(dir).catch(() => []);
    checks.push({ name: '组件日志', ok: true, detail: `${files.length} 个文件` });
  } catch (e) {
    checks.push({ name: '组件日志', ok: false, detail: e.message });
  }

  const rel = `90-系统/Health/${safeDate}.md`;
  const file = path.join(store.vaultRoot(), rel);
  await ensureDir(path.dirname(file));
  const markdown = [
    `# 健康巡检 ${safeDate}`,
    '',
    '> 只读巡检：只生成本报告，不修改任何库内容。',
    '',
    '| 检查 | 状态 | 明细 |',
    '|---|---|---|',
    ...checks.map((c) => `| ${c.name} | ${c.ok ? '✅' : '❌'} | ${String(c.detail).replace(/\|/g, '\\|')} |`),
    '',
    `- 模型：${getConfig().consciousness?.embedding?.model || '-'}（${getConfig().consciousness?.embedding?.provider || '-'}）`,
    `- 向量后端：${index.indexStats().backend}`,
  ].join('\n');
  await atomicWrite(file, `${markdown}\n`);
  const ok = checks.every((c) => c.ok);
  log.info(`健康巡检 ${ok ? '全部通过' : '存在异常'}（${checks.filter((c) => !c.ok).length} 项）→ ${rel}`);
  return { ok, checks, path: rel };
}
