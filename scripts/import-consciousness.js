#!/usr/bin/env node
// 一次性意识迁移：把外部意识层内容搬进本项目（只读源）。
// 默认只迁「人格 + 记忆（每日/项目）+ 参考文档」；知识库保持项目自己的空结构，
// 由内置维护机制（会话导出 / 手工笔记）逐步生长。确需把旧知识库一并搬入时加 --include-kb。
// 用法：
//   node scripts/import-consciousness.js --source "X:\path\to\意识层"            # dry-run，只出报告
//   node scripts/import-consciousness.js --source "X:\path\to\意识层" --apply    # 实际复制
//   node scripts/import-consciousness.js --source ... --apply --backfill-sessions
//   node scripts/import-consciousness.js --source ... --apply --force --include-scripts --include-kb
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { loadConfig, REPO_ROOT } from '../server/src/config.js';
import { ensureSkeleton } from '../server/src/consciousness/bootstrap.js';
import * as store from '../server/src/consciousness/store.js';
import * as identity from '../server/src/identity.js';
import { backfillSessions } from '../server/src/consciousness/transcript.js';
import * as db from '../server/src/consciousness/db.js';
import { atomicWrite, ensureDir, readFileIfExists, sha256 } from '../server/src/util.js';
import * as migrationPlan from '../server/src/consciousness/import/plan.js';
import * as migrationApply from '../server/src/consciousness/import/apply.js';
import * as migrationSources from '../server/src/consciousness/import/sources/index.js';
import { loadRules, applyPronounRules } from '../server/src/consciousness/import/rewrite.js';

const SKIP_DIR_NAMES = new Set(['__pycache__', '.git', '.obsidian', 'node_modules']);
const PLACEHOLDER_RE =
  /（空。由秘书阁在运行时整理。）|（空。由整理流程维护。）|（空。整理日志记录于此。）|（空。由智能体在运行时按自己的方式整理。）|（空。由记忆整理流程自动维护。）|（空。整理过程记录于此。）/;

function parseArgs(argv) {
  const args = { source: '', apply: false, force: false, includeScripts: false, includeKb: false, backfillSessions: false, report: '', plan: false, applyPlan: '', ids: '', rollback: '', agent: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--source') args.source = argv[++i] || '';
    else if (a === '--apply') args.apply = true;
    else if (a === '--force') args.force = true;
    else if (a === '--include-scripts') args.includeScripts = true;
    else if (a === '--include-kb') args.includeKb = true;
    else if (a === '--backfill-sessions') args.backfillSessions = true;
    else if (a === '--report') args.report = argv[++i] || '';
    else if (a === '--plan') args.plan = true;
    else if (a === '--apply-plan') args.applyPlan = argv[++i] || '';
    else if (a === '--ids') args.ids = argv[++i] || '';
    else if (a === '--rollback') args.rollback = argv[++i] || '';
    else if (a === '--agent') args.agent = argv[++i] || '';
  }
  return args;
}

async function walkFiles(dir, { includeScripts }) {
  const out = [];
  let entries = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const ent of entries) {
    if (SKIP_DIR_NAMES.has(ent.name)) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      if (!includeScripts && /(^|[\\/])(Scripts|scripts)([\\/]|$)/.test(full)) continue;
      out.push(...(await walkFiles(full, { includeScripts })));
    } else if (ent.isFile()) {
      out.push(full);
    }
  }
  return out;
}

async function exists(file) {
  try {
    await fs.stat(file);
    return true;
  } catch {
    return false;
  }
}

function relPosix(from, to) {
  return path.relative(from, to).replace(/\\/g, '/');
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  await loadConfig();

  if (args.rollback) {
    const out = await migrationApply.rollback(args.rollback);
    console.log(JSON.stringify({ mode: 'rollback', ts: args.rollback, ...out }, null, 2));
    return;
  }
  if (args.plan) {
    let root = args.source ? path.resolve(args.source) : '';
    if (!root) {
      const found = await migrationSources.detectAll({});
      root = found[0]?.root || '';
    }
    if (!root || !(await exists(root))) {
      console.error('未找到迁移来源；用 --source <目录> 指定（OpenClaw workspace 或打包导出目录）');
      process.exit(2);
    }
    const adapter = await migrationSources.adapterFor(root);
    const plan = await migrationPlan.buildPlan({ app: adapter.id, root, agent: args.agent || undefined, includeKb: args.includeKb });
    const invalid = migrationPlan.validatePlan(plan);
    if (!invalid.ok) {
      console.error('计划校验失败:', invalid.errors);
      process.exit(1);
    }
    const { planId, file } = await migrationPlan.savePlan(plan);
    console.log(JSON.stringify({ mode: 'plan', planId, file, stats: plan.stats, budget: plan.budget, truncated: plan.truncated }, null, 2));
    return;
  }
  if (args.applyPlan) {
    const ids = args.ids ? args.ids.split(',').map((s) => s.trim()).filter(Boolean) : 'all';
    const out = await migrationApply.applyPlan({ planId: args.applyPlan, ids, force: args.force });
    console.log(JSON.stringify({ mode: 'apply-plan', planId: args.applyPlan, ...out }, null, 2));
    return;
  }

  const source = args.source ? path.resolve(args.source) : '';
  if (!source || !(await exists(source))) {
    console.error('用法: node scripts/import-consciousness.js --source <意识层目录> [--apply] [--force] [--include-scripts] [--backfill-sessions] [--report <path>]');
    process.exit(2);
  }
  await ensureSkeleton();

  const root = store.consciousnessRoot();
  const vault = store.vaultRoot();
  const base = args.report ? path.resolve(args.report) : path.join(REPO_ROOT, 'data', 'migrate-report.md');

  const plan = [];
  const skippedDirs = ['_internal/', '管线/', '脚本/', '服务/', '<根>/*.exe', '<根>/config.json', '<根>/selfcheck.py', '<根>/启动.bat'];
  if (!args.includeScripts) skippedDirs.push('知识库/90-系统/Scripts/');

  // 1) 人格 → consciousness 根（IDENTITY.md 不再独立存在，内容并入 SOUL.md）
  const personaDir = path.join(source, '人格');
  const identitySrc = path.join(personaDir, 'IDENTITY.md');
  const soulSrc = path.join(personaDir, 'SOUL.md');
  const hasIdentity = await exists(identitySrc);
  const hasSoul = await exists(soulSrc);
  if (hasIdentity) {
    plan.push({
      src: identitySrc,
      dst: path.join(root, 'SOUL.md'),
      category: 'core',
      mergeWith: hasSoul ? soulSrc : '',
    });
  }
  for (const file of ['USER.md', 'MEMORY.md', 'AGENTS.md', 'DREAMS.md']) {
    const src = path.join(personaDir, file);
    if (await exists(src)) plan.push({ src, dst: path.join(root, file), category: 'core' });
  }
  if (hasSoul && !hasIdentity) {
    plan.push({ src: soulSrc, dst: path.join(root, 'SOUL.md'), category: 'core' });
  }

  // 2) 记忆/每日 → consciousness/memory
  for (const f of await walkFiles(path.join(source, '记忆', '每日'), args)) {
    plan.push({ src: f, dst: path.join(root, 'memory', path.basename(f)), category: 'daily' });
  }

  // 3) 记忆/项目 → consciousness/projects
  for (const f of await walkFiles(path.join(source, '记忆', '项目'), args)) {
    plan.push({ src: f, dst: path.join(root, 'projects', path.basename(f)), category: 'projects' });
  }

  // 4) 知识库：默认不迁入（项目知识库从空结构开始，由维护机制生长）；--include-kb 才搬
  if (args.includeKb) {
    for (const layer of store.KB_LAYERS) {
      const layerDir = path.join(source, '知识库', layer);
      for (const f of await walkFiles(layerDir, args)) {
        const rel = relPosix(layerDir, f);
        plan.push({ src: f, dst: path.join(vault, layer, rel), category: 'kb' });
      }
    }
  }

  // 5) 源根目录文档 → consciousness/_imported（仅参考）
  for (const name of ['README.md', '使用说明.md', '接入指南.md', '点子原文.md']) {
    const src = path.join(source, name);
    if (await exists(src)) plan.push({ src, dst: path.join(root, '_imported', name), category: 'reference' });
  }

  const counts = { core: 0, daily: 0, projects: 0, kb: 0, reference: 0 };
  const copied = [];
  const conflicts = [];
  const hashes = {};
  const pronounRules = args.apply ? await loadRules() : [];

  for (const item of plan) {
    counts[item.category] += 1;
    if (!args.apply) continue;
    const destExists = await exists(item.dst);
    if (destExists) {
      const isCore = item.category === 'core';
      const prev = isCore ? (await readFileIfExists(item.dst)) ?? '' : null;
      const replaceable = isCore && PLACEHOLDER_RE.test(prev);
      if (!replaceable && !args.force) {
        conflicts.push({ ...item, reason: '已存在，未覆盖（--force 可强制）' });
        continue;
      }
    }
    await ensureDir(path.dirname(item.dst));
    if (item.mergeWith) {
      const soul = (await readFileIfExists(item.mergeWith)) ?? '';
      const ident = (await readFileIfExists(item.src)) ?? '';
      await atomicWrite(item.dst, identity.mergeSoulIdentity(soul, ident));
    } else if (item.mergeWith === '') {
      const ident = (await readFileIfExists(item.src)) ?? '';
      await atomicWrite(item.dst, identity.mergeSoulIdentity('', ident));
    } else if (item.category === 'core' && path.basename(item.dst) === 'AGENTS.md') {
      const raw = (await readFileIfExists(item.src)) ?? '';
      await atomicWrite(item.dst, applyPronounRules(raw, pronounRules).text);
    } else {
      await fs.copyFile(item.src, item.dst);
    }
    copied.push(item);
    if (item.category === 'core') {
      const text = (await readFileIfExists(item.dst)) ?? '';
      hashes[path.basename(item.dst)] = sha256(text).slice(0, 16);
    }
  }

  let backfill = null;
  if (args.apply && args.backfillSessions) {
    const opened = db.status();
    if (!opened.ready) await db.open();
    backfill = await backfillSessions(path.join(REPO_ROOT, 'data', 'sessions'));
  }

  const lines = [
    '# 意识迁移报告',
    '',
    `- 时间：${new Date().toISOString()}`,
    `- 源：\`${source}\``,
    `- 模式：${args.apply ? 'apply（已写入）' : 'dry-run（未写入）'}${args.force ? ' + force' : ''}${args.includeScripts ? ' + include-scripts' : ''}${args.includeKb ? ' + include-kb' : ''}`,
    `- 目标：\`${root}\` + \`${vault}\``,
    '',
    '## 计数',
    '',
    '| 类别 | 计划文件数 |',
    '| --- | --- |',
    `| 人格核心文档 | ${counts.core} |`,
    `| 每日记忆 | ${counts.daily} |`,
    `| 项目档案 | ${counts.projects} |`,
    `| 知识库 | ${counts.kb} |`,
    `| 参考文档 | ${counts.reference} |`,
    '',
    `- 已复制：${args.apply ? copied.length : '（dry-run 不写入）'}`,
    `- 冲突跳过：${conflicts.length}`,
  ];
  if (args.backfillSessions) {
    lines.push(`- 会话回填：${JSON.stringify(backfill)}`);
  }
  lines.push(
    '',
    '## 默认跳过（样本运行时工具，不属于意识内容）',
    '',
    ...skippedDirs.map((s) => `- ${s}`),
    '',
    '## 知识库',
    '',
    args.includeKb ? '- 已按 --include-kb 迁移知识库内容到 data/wiki 同名层' : '- 未迁移：项目知识库保持七层空结构，由内置维护机制逐步写入（需要时用 --include-kb）',
    '',
    '## 核心文档 hash（sha256 前16位）',
    '',
    ...Object.entries(hashes).map(([f, h]) => `- ${f}: ${h}`),
  );
  if (conflicts.length) {
    lines.push('', '## 冲突明细', '', ...conflicts.map((c) => `- ${c.category}: \`${relPosix(REPO_ROOT, c.dst)}\`（${c.reason}）`));
  }
  await atomicWrite(base, `${lines.join('\n')}\n`);

  console.log(`\n迁移${args.apply ? '完成' : '预演（dry-run）'}`);
  console.log(JSON.stringify({ counts, copied: args.apply ? copied.length : 0, conflicts: conflicts.length, backfill, report: base }, null, 2));
  console.log(`报告：${base}`);
}

main().catch((e) => {
  console.error('迁移失败:', e);
  process.exit(1);
});
