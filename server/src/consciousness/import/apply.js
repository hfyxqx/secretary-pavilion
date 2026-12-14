import path from 'node:path';
import { promises as fs } from 'node:fs';
import { REPO_ROOT } from '../../config.js';
import { atomicWrite, ensureDir, readFileIfExists, sha256 } from '../../util.js';
import * as store from '../store.js';
import * as identity from '../../identity.js';
import { readForImport } from './read.js';
import { loadRules, applyRulesToText } from './rewrite.js';
import { migrateRoot, loadPlan } from './plan.js';

function ledgerFile() {
  return path.join(migrateRoot(), 'applied.json');
}

async function readLedger() {
  const text = await readFileIfExists(ledgerFile());
  if (!text) return { version: 1, entries: [] };
  try {
    return JSON.parse(text);
  } catch {
    return { version: 1, entries: [] };
  }
}

function posixRel(from, to) {
  return path.relative(from, to).replace(/\\/g, '/');
}

function safeDst(dstRel) {
  const rel = String(dstRel || '').replace(/\\/g, '/');
  if (path.posix.isAbsolute(rel) || rel.split('/').includes('..')) return false;
  if (rel.includes('/')) {
    const [head] = rel.split('/');
    return head === 'memory' || head === 'projects';
  }
  return identity.isCoreFile(rel);
}

export async function applyPlan({ planId, ids = 'all', force = false } = {}) {
  const plan = await loadPlan(planId);
  const rules = await loadRules();
  const root = store.consciousnessRoot();
  const backupDir = path.join(migrateRoot(), planId, 'backup');
  const manifest = [];
  const applied = [];
  const skipped = [];
  const conflicts = [];
  const reference = [];
  const ledger = await readLedger();
  const ledgerIndex = new Map(ledger.entries.map((e) => [e.path, e]));

  const chosen = plan.items.filter((i) => {
    if (!['comes', 'changed'].includes(i.group)) return false;
    return ids === 'all' ? true : ids.includes(i.id);
  });

  for (const item of chosen) {
    if (item.proposed) {
      conflicts.push({ dst: item.what, reason: '模型建议条目（proposed）不允许直接落盘' });
      continue;
    }
    if (!item.files.length) {
      reference.push({ what: item.what, why: item.why });
      continue;
    }
    for (let n = 0; n < item.files.length; n += 1) {
      const srcRel = item.files[n];
      const dstRel = item.dst[n];
      if (!safeDst(dstRel)) {
        skipped.push({ dst: dstRel, reason: '目标不在 core/memory/projects 白名单' });
        continue;
      }
      const src = path.join(plan.source.folder, srcRel);
      const read = await readForImport(src);
      if (!read.ok) {
        skipped.push({ dst: dstRel, reason: `拒读: ${read.reason}` });
        continue;
      }
      let text = read.text;
      if (item.group === 'changed') text = applyRulesToText(text, rules).text;
      const dst = path.join(root, dstRel);
      const existing = await readFileIfExists(dst);
      const existingHash = existing === null ? null : sha256(existing);
      const ledgerHit = ledgerIndex.get(posixRel(REPO_ROOT, dst));
      if (existing !== null) {
        const replaceable = identity.isPlaceholderDoc(existing) || (ledgerHit && ledgerHit.sha256 === existingHash) || force;
        if (!replaceable) {
          conflicts.push({ dst: posixRel(root, dst), reason: '已存在且非占位（hash 不在账上），--force 可强制' });
          continue;
        }
        const bak = path.join(backupDir, dstRel);
        await ensureDir(path.dirname(bak));
        await fs.copyFile(dst, bak);
        manifest.push({ dst: dstRel, existed: true, backup: posixRel(backupDir, bak) });
      } else {
        manifest.push({ dst: dstRel, existed: false });
      }
      await ensureDir(path.dirname(dst));
      await atomicWrite(dst, text);
      const sha = sha256(text);
      const entry = {
        path: posixRel(REPO_ROOT, dst),
        sha256: sha,
        ruleIds: item.rules || [],
        at: new Date().toISOString(),
        migrateId: planId,
      };
      ledger.entries = ledger.entries.filter((e) => e.path !== entry.path);
      ledger.entries.push(entry);
      ledgerIndex.set(entry.path, entry);
      applied.push({ dst: dstRel, sha256: sha.slice(0, 16) });
    }
  }

  await atomicWrite(path.join(migrateRoot(), planId, 'backup.json'), `${JSON.stringify({ items: manifest }, null, 2)}\n`);
  await atomicWrite(ledgerFile(), `${JSON.stringify(ledger, null, 2)}\n`);

  const report = [
    `# 迁移报告 ${planId}`,
    '',
    `- 源：${plan.source.root}（${plan.source.label || plan.source.app} · ${plan.source.agent}）`,
    `- 勾选：${ids === 'all' ? '全部' : ids.join(', ')}`,
    `- 已写：${applied.length} · 跳过：${skipped.length} · 冲突：${conflicts.length} · 仅参考：${reference.length}`,
    ...applied.map((a) => `- 写入 ${a.dst} (${a.sha256})`),
    ...conflicts.map((c) => `- 冲突 ${c.dst}：${c.reason}`),
    ...reference.map((r) => `- 参考 ${r.what}：${r.why}`),
    '',
  ].join('\n');
  const reportPath = path.join(migrateRoot(), planId, 'report.md');
  await atomicWrite(reportPath, report);

  return { ok: true, applied, skipped, conflicts, reference, backupDir, reportPath };
}

export async function rollback(ts) {
  if (!/^[0-9A-Za-z-]+$/.test(String(ts || ''))) throw new Error(`非法回滚时间戳: ${ts}`);
  const manifestText = await readFileIfExists(path.join(migrateRoot(), ts, 'backup.json'));
  if (manifestText === null) throw new Error(`没有可回滚的备份: ${ts}`);
  const { items } = JSON.parse(manifestText);
  const root = store.consciousnessRoot();
  let restored = 0;
  let removed = 0;
  for (const item of items) {
    const dst = path.join(root, item.dst);
    if (item.existed && item.backup) {
      const bak = path.join(migrateRoot(), ts, 'backup', item.backup);
      await ensureDir(path.dirname(dst));
      await fs.copyFile(bak, dst);
      restored += 1;
    } else if (!item.existed) {
      await fs.rm(dst, { force: true });
      removed += 1;
    }
  }
  const ledger = await readLedger();
  const before = ledger.entries.length;
  ledger.entries = ledger.entries.filter((e) => e.migrateId !== ts);
  await atomicWrite(ledgerFile(), `${JSON.stringify(ledger, null, 2)}\n`);
  return { restored, removed, ledgerDropped: before - ledger.entries.length };
}
