import path from 'node:path';
import { promises as fs } from 'node:fs';
import { REPO_ROOT } from '../../config.js';
import { atomicWrite, ensureDir, readFileIfExists, sha256 } from '../../util.js';
import * as store from '../store.js';
import * as identity from '../../identity.js';
import { readForImport } from './read.js';
import { loadRules, applyRulesToText, applyPronounRules, applyPronounRulesToGroups } from './rewrite.js';
import { coreScopeFor, loadPlan, migrateRoot } from './plan.js';
import { renderToolsNotes } from './toolsNotes.js';
import {
  copySkillTree,
  readShelfMeta,
  writeShelfMeta,
  resolveShelfSkillDir,
  treeFingerprint,
} from '../../skills/shelf.js';
import * as toolsDoc from '../../toolsDoc.js';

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
  const shelfMeta = await readShelfMeta();
  let shelfMetaDirty = false;

  const writeDstFile = async (dstRel, text, item) => {
    const dst = path.join(root, dstRel);
    const existing = await readFileIfExists(dst);
    const existingHash = existing === null ? null : sha256(existing);
    const ledgerHit = ledgerIndex.get(posixRel(REPO_ROOT, dst));
    if (existing !== null) {
      const replaceable = identity.isPlaceholderDoc(existing) || (ledgerHit && ledgerHit.sha256 === existingHash) || force;
      if (!replaceable) {
        conflicts.push({ dst: posixRel(root, dst), reason: '已存在且非占位（hash 不在账上），--force 可强制' });
        return false;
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
    return true;
  };

  const chosen = plan.items.filter((i) => {
    if (!['comes', 'changed', 'skills'].includes(i.group)) return false;
    return ids === 'all' ? true : ids.includes(i.id);
  });

  for (const item of chosen) {
    if (item.proposed) {
      conflicts.push({ dst: item.what, reason: '模型建议条目（proposed）不允许直接落盘' });
      continue;
    }
    if (item.group === 'skills') {
      const sk = item.skill || {};
      const name = String(sk.name || '');
      const dstDir = resolveShelfSkillDir(name);
      if (!dstDir || path.basename(dstDir) !== name) {
        skipped.push({ dst: `skills/${name}`, reason: '技能名非法' });
        continue;
      }
      const srcDir = path.resolve(String(sk.srcDir || ''));
      const srcMd = await fs.stat(path.join(srcDir, 'SKILL.md')).catch(() => null);
      if (!srcMd?.isFile()) {
        skipped.push({ dst: `skills/${name}/`, reason: '源技能目录不存在或缺 SKILL.md' });
        continue;
      }
      const certain = await fs.stat(dstDir).catch(() => null);
      const ledgerPath = posixRel(REPO_ROOT, dstDir);
      const ledgerHit = ledgerIndex.get(ledgerPath);
      if (certain) {
        const isDirExisting = certain.isDirectory();
        const fp = isDirExisting ? await treeFingerprint(dstDir) : { hash: '' };
        const sameAsLedger = Boolean(isDirExisting && ledgerHit && ledgerHit.kind === 'skill' && ledgerHit.sha256 === fp.hash);
        if (!sameAsLedger && !force) {
          conflicts.push({ dst: `skills/${name}/`, reason: '书架上已有同名技能且不是上次迁移写入的那份（--force 可覆盖）' });
          continue;
        }
        const bak = path.join(backupDir, 'skills', name);
        await fs.rm(bak, { recursive: true, force: true });
        await ensureDir(path.dirname(bak));
        if (isDirExisting) await fs.cp(dstDir, bak, { recursive: true });
        else await fs.copyFile(dstDir, bak);
        manifest.push({ dst: `skills/${name}`, kind: 'skill', existed: true, backup: posixRel(backupDir, bak) });
      } else {
        manifest.push({ dst: `skills/${name}`, kind: 'skill', existed: false });
      }
      await fs.rm(dstDir, { recursive: true, force: true });
      const copied = await copySkillTree(srcDir, dstDir);
      const fp = await treeFingerprint(dstDir);
      shelfMeta.skills[name] = {
        displayName: String(sk.displayName || name).slice(0, 120),
        descriptionZh: String(sk.descriptionZh || '').slice(0, 400),
        descriptionOriginal: String(sk.descriptionOriginal || '').slice(0, 800),
        importedAt: new Date().toISOString(),
        source: {
          app: plan.source.app || '',
          label: plan.source.label || '',
          agent: plan.source.agent || '',
          root: plan.source.root || '',
        },
        planId,
      };
      shelfMetaDirty = true;
      const entry = {
        path: ledgerPath,
        kind: 'skill',
        sha256: fp.hash,
        ruleIds: item.rules || [],
        at: new Date().toISOString(),
        migrateId: planId,
      };
      ledger.entries = ledger.entries.filter((e) => e.path !== entry.path);
      ledger.entries.push(entry);
      ledgerIndex.set(entry.path, entry);
      applied.push({
        dst: `skills/${name}/`,
        kind: 'skill',
        files: copied.files,
        bytes: copied.bytes,
        skipped: copied.skipped,
        sha256: fp.hash.slice(0, 16),
      });
      continue;
    }
    if (item.section) {
      const section = item.section;
      if (!section?.key) {
        skipped.push({ dst: 'tools.md', reason: '分节条目缺少 key' });
        continue;
      }
      let content = '';
      if (section.mode === 'notes') {
        if (!Array.isArray(item.files) || !item.files.length) {
          skipped.push({ dst: 'tools.md', reason: '分节条目缺少源文件' });
          continue;
        }
        const groups = [];
        for (const srcFile of item.files) {
          const src = path.isAbsolute(srcFile) ? srcFile : path.join(plan.source.folder || '', srcFile);
          const read = await readForImport(src);
          if (!read.ok) {
            skipped.push({ dst: 'tools.md', reason: `拒读: ${read.reason}` });
            continue;
          }
          const out = applyRulesToText(read.text, rules, { scope: 'core' });
          if (out.notes.length) groups.push({ file: srcFile, notes: out.notes });
        }
        if (!groups.length) {
          skipped.push({ dst: 'tools.md', reason: '源文件已没有可移入 tools.md 的规则行' });
          continue;
        }
        const pro = applyPronounRulesToGroups(groups, rules);
        content = renderToolsNotes({
          device: section.device,
          source: plan.source,
          groups: pro.groups,
          date: String(plan.generatedAt || '').slice(0, 10),
        });
      } else {
        const srcFile = item.files?.[0];
        if (!srcFile) {
          skipped.push({ dst: 'tools.md', reason: '分节条目缺少源文件' });
          continue;
        }
        const src = path.isAbsolute(srcFile) ? srcFile : path.join(plan.source.folder || '', srcFile);
        const read = await readForImport(src);
        if (!read.ok) {
          skipped.push({ dst: 'tools.md', reason: `拒读: ${read.reason}` });
          continue;
        }
        content = read.text;
        if (item.group === 'changed') content = applyRulesToText(content, rules).text;
        content = applyPronounRules(content, rules).text;
      }
      const toolsPath = path.join(root, 'tools.md');
      if (!manifest.some((m) => m.dst === 'tools.md')) {
        const existingTools = await readFileIfExists(toolsPath);
        if (existingTools !== null) {
          const bak = path.join(backupDir, 'tools.md');
          await ensureDir(path.dirname(bak));
          await fs.copyFile(toolsPath, bak);
          manifest.push({ dst: 'tools.md', kind: 'tools-section', existed: true, backup: 'tools.md' });
        } else {
          manifest.push({ dst: 'tools.md', kind: 'tools-section', existed: false });
        }
      }
      const up = await toolsDoc.upsertSection({
        key: section.key,
        title: section.title || section.key,
        content,
      });
      const current = (await readFileIfExists(toolsPath)) || '';
      const sha = sha256(current);
      const entry = {
        path: posixRel(REPO_ROOT, toolsPath),
        kind: 'tools-section',
        sha256: sha,
        ruleIds: item.rules || [],
        at: new Date().toISOString(),
        migrateId: planId,
      };
      ledger.entries = ledger.entries.filter((e) => e.path !== entry.path);
      ledger.entries.push(entry);
      ledgerIndex.set(entry.path, entry);
      applied.push({ dst: 'tools.md', kind: 'tools-section', section: up.title, sha256: sha.slice(0, 16) });
      continue;
    }
    if (!item.files.length) {
      reference.push({ what: item.what, why: item.why });
      continue;
    }
    if (item.merge) {
      const merge = item.merge;
      const dstRel = item.dst?.[0];
      if (!safeDst(dstRel)) {
        skipped.push({ dst: dstRel || '', reason: '目标不在 core/memory/projects 白名单' });
        continue;
      }
      const readSource = async (rel) => {
        const src = path.isAbsolute(rel) ? rel : path.join(plan.source.folder || '', rel);
        const read = await readForImport(src);
        if (!read.ok) return { ok: false, reason: read.reason };
        const text =
          item.group === 'changed' ? applyRulesToText(read.text, rules, { scope: coreScopeFor(dstRel) }).text : read.text;
        return { ok: true, text };
      };
      let soulText = '';
      if (merge.soul) {
        const r = await readSource(merge.soul);
        if (!r.ok) {
          skipped.push({ dst: dstRel, reason: `拒读: ${r.reason}` });
          continue;
        }
        soulText = r.text;
      }
      const identTexts = [];
      let refused = null;
      for (const rel of merge.identity || []) {
        const r = await readSource(rel);
        if (!r.ok) {
          refused = r.reason;
          break;
        }
        identTexts.push(r.text);
      }
      if (refused) {
        skipped.push({ dst: dstRel, reason: `拒读: ${refused}` });
        continue;
      }
      const text = identity.mergeSoulIdentity(soulText, identTexts.join('\n\n'));
      await writeDstFile(dstRel, text, item);
      continue;
    }
    for (let n = 0; n < item.files.length; n += 1) {
      const srcRel = item.files[n];
      const dstRel = item.dst[n];
      if (!safeDst(dstRel)) {
        skipped.push({ dst: dstRel, reason: '目标不在 core/memory/projects 白名单' });
        continue;
      }
      const src = path.isAbsolute(srcRel) ? srcRel : path.join(plan.source.folder || '', srcRel);
      const read = await readForImport(src);
      if (!read.ok) {
        skipped.push({ dst: dstRel, reason: `拒读: ${read.reason}` });
        continue;
      }
      let text = read.text;
      if (item.group === 'changed') text = applyRulesToText(text, rules, { scope: coreScopeFor(dstRel) }).text;
      if (dstRel === 'AGENTS.md') text = applyPronounRules(text, rules).text;
      await writeDstFile(dstRel, text, item);
    }
  }

  await atomicWrite(path.join(migrateRoot(), planId, 'backup.json'), `${JSON.stringify({ items: manifest }, null, 2)}\n`);
  await atomicWrite(ledgerFile(), `${JSON.stringify(ledger, null, 2)}\n`);
  if (shelfMetaDirty) await writeShelfMeta(shelfMeta);

  const report = [
    `# 迁移报告 ${planId}`,
    '',
    `- 源：${plan.source.root}（${plan.source.label || plan.source.app} · ${plan.source.agent}）`,
    `- 勾选：${ids === 'all' ? '全部' : ids.join(', ')}`,
    `- 已写：${applied.length} · 跳过：${skipped.length} · 冲突：${conflicts.length} · 仅参考：${reference.length}`,
    ...applied.map((a) =>
      a.kind === 'skill'
        ? `- 技能 ${a.dst}：${a.files} 个文件（${a.bytes} 字节，跳过敏感/垃圾 ${a.skipped || 0} 项）`
        : a.kind === 'tools-section'
          ? `- 写入 tools.md 分节「${a.section}」`
          : `- 写入 ${a.dst} (${a.sha256})`,
    ),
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
  let shelfMeta = null;
  let shelfMetaDirty = false;
  for (const item of items) {
    if (item.kind === 'skill') {
      const folderName = path.basename(String(item.dst || ''));
      const dst = resolveShelfSkillDir(folderName);
      if (!dst) continue;
      await fs.rm(dst, { recursive: true, force: true });
      if (item.existed && item.backup) {
        const bak = path.join(migrateRoot(), ts, 'backup', item.backup);
        const st = await fs.stat(bak).catch(() => null);
        if (st?.isDirectory()) {
          await ensureDir(path.dirname(dst));
          await fs.cp(bak, dst, { recursive: true });
          restored += 1;
        } else if (st?.isFile()) {
          await ensureDir(path.dirname(dst));
          await fs.copyFile(bak, dst);
          restored += 1;
        }
      } else {
        removed += 1;
      }
      if (!shelfMeta) shelfMeta = await readShelfMeta();
      if (shelfMeta.skills?.[folderName]?.planId === ts) {
        delete shelfMeta.skills[folderName];
        shelfMetaDirty = true;
      }
      continue;
    }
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
  if (shelfMetaDirty) await writeShelfMeta(shelfMeta);
  return { restored, removed, ledgerDropped: before - ledger.entries.length };
}
