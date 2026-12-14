import path from 'node:path';
import { promises as fs } from 'node:fs';
import { DATA_DIR, getConfig } from '../../config.js';
import { atomicWrite, estimateTokens, readFileIfExists } from '../../util.js';
import { readForImport } from './read.js';
import { loadRules, applyRulesToText } from './rewrite.js';
import * as sources from './sources/index.js';

export const MAX_ITEMS = 40;
const SKIP_DIR = new Set(['__pycache__', '.git', '.obsidian', 'node_modules', '.venv', 'dreaming']);
const CORE_DOCS = ['SOUL.md', 'IDENTITY.md', 'AGENTS.md', 'USER.md', 'MEMORY.md', 'DREAMS.md'];

export function migrateRoot() {
  return path.join(DATA_DIR, 'migrate');
}

export function planFile(planId) {
  return path.join(migrateRoot(), planId, 'plan.json');
}

function rel(base, file) {
  return path.relative(base, file).replace(/\\/g, '/');
}

async function walk(dir, base, readable, refused) {
  let entries = [];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const ent of entries) {
    if (SKIP_DIR.has(ent.name) || ent.name.startsWith('.bak-')) continue;
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      await walk(full, base, readable, refused);
    } else if (ent.isFile()) {
      const res = await readForImport(full);
      if (!res.ok) refused.push({ file: rel(base, full), reason: res.reason });
      else readable.push({ file: full, rel: rel(base, full) });
    }
  }
}

export async function buildPlan({ app, root, agent, includeKb = false } = {}) {
  const adapter = await sources.adapterFor(root);
  const scan = await adapter.scan({ app, root });
  const picked = scan.agents.find((a) => a.id === agent) || scan.agents[0];
  const folder = picked?.folder || root;

  const readable = [];
  const refused = [];
  await walk(folder, folder, readable, refused);
  const byRel = new Map(readable.map((f) => [f.rel, f.file]));

  const items = [];
  let seq = 0;
  const nextId = (p) => `${p}-${++seq}`;

  // comes：核心文档 / 每日记忆 / 项目档案
  const coreFiles = CORE_DOCS.filter((n) => byRel.has(n));
  if (coreFiles.length) {
    items.push({
      id: nextId('C'),
      group: 'comes',
      what: `核心人格与记忆文档（${coreFiles.length} 份）`,
      from: '核心文档',
      to: '意识根',
      why: '新旧目录同构，原样搬入即可生效',
      files: [...coreFiles],
      dst: [...coreFiles],
      rules: [],
      size: coreFiles.length,
    });
  }
  const daily = readable.filter((f) => /^memory\/[^/]+\.md$/.test(f.rel));
  if (daily.length) {
    items.push({
      id: nextId('C'),
      group: 'comes',
      what: `每日记忆（${daily.length} 份）`,
      from: 'memory/',
      to: 'memory/',
      why: '每日笔记按日文件存储，格式一致直接可用',
      files: daily.map((f) => f.rel),
      dst: daily.map((f) => `memory/${path.basename(f.rel)}`),
      rules: [],
      size: daily.length,
    });
  }
  const projects = readable.filter((f) => /^projects\/[^/]+\.md$/.test(f.rel));
  if (projects.length) {
    items.push({
      id: nextId('C'),
      group: 'comes',
      what: `项目档案（${projects.length} 份）`,
      from: 'projects/',
      to: 'projects/',
      why: '项目档案格式一致，原样搬入',
      files: projects.map((f) => f.rel),
      dst: projects.map((f) => `projects/${path.basename(f.rel)}`),
      rules: [],
      size: projects.length,
    });
  }

  // changed：内容命中改写规则的文件，逐文件拆条
  const rules = await loadRules();
  for (const item of [...items]) {
    const keepFiles = [];
    const keepDst = [];
    for (let n = 0; n < item.files.length; n += 1) {
      const srcRel = item.files[n];
      const res = await readForImport(byRel.get(srcRel));
      if (!res.ok) continue;
      const { hits } = applyRulesToText(res.text, rules);
      if (!hits.length) {
        keepFiles.push(srcRel);
        keepDst.push(item.dst[n]);
        continue;
      }
      items.push({
        id: nextId('A'),
        group: 'changed',
        what: `改写字：${srcRel}`,
        from: srcRel,
        to: item.dst[n],
        why: `命中规则 ${hits.join(', ')}；改写后才能在新宿主生效`,
        files: [srcRel],
        dst: [item.dst[n]],
        rules: hits,
        size: 1,
      });
    }
    if (!keepFiles.length) {
      items.splice(items.indexOf(item), 1);
    } else {
      item.files = keepFiles;
      item.dst = keepDst;
      item.what = item.what.replace(/（\d+ 份）/, `（${keepFiles.length} 份）`);
      item.size = keepFiles.length;
    }
  }

  // budget：仅当用户配置了注入上限时报告（默认已无上限，机制 opt-in）
  const limits = getConfig().consciousness?.injectionLimits || {};
  const budget = [];
  for (const f of coreFiles) {
    const limit = Number(limits[f]) || 0;
    if (!limit) continue;
    const txt = (await readFileIfExists(byRel.get(f))) ?? '';
    const tokens = estimateTokens(txt);
    if (tokens > limit) budget.push({ file: f, chars: txt.length, tokens, limit, over: tokens - limit });
  }
  if (budget.length) {
    items.push({
      id: nextId('B'),
      group: 'changed',
      what: `注入预算超限（${budget.length} 份）`,
      from: '核心文档',
      to: '折叠建议',
      why: budget.map((b) => `${b.file} ${b.tokens}/${b.limit} tokens`).join('；'),
      files: [],
      dst: [],
      rules: ['budget.cut'],
      size: 0,
    });
  }

  // stays：技能 / 拒读 / 知识库 / 宿主配置（只列不写）
  if (readable.some((f) => f.rel.startsWith('skills/'))) {
    items.push({
      id: nextId('S'),
      group: 'stays',
      what: '技能目录（skills/）',
      from: 'skills/',
      to: '—',
      why: '技能目录在秘书阁没有运行时消费者（写进去等于写空气），需手工重构',
      files: [],
      dst: [],
      rules: ['ref.skills'],
      size: 0,
    });
  }
  if (refused.length) {
    items.push({
      id: nextId('S'),
      group: 'stays',
      what: `拒读文件与目录（${refused.length} 项）`,
      from: '—',
      to: '—',
      why: `密钥/状态类文件先拒读：${refused.slice(0, 5).map((r) => r.file).join('、')}${refused.length > 5 ? ' 等' : ''}`,
      files: [],
      dst: [],
      rules: ['gate.refuse'],
      size: 0,
    });
  }
  if (!includeKb && (await fs.stat(path.join(folder, '知识库')).catch(() => null))?.isDirectory()) {
    items.push({
      id: nextId('S'),
      group: 'stays',
      what: '知识库',
      from: '知识库/',
      to: '—',
      why: '知识库默认不迁（沿用 12-11 决定），需要时显式 --include-kb',
      files: [],
      dst: [],
      rules: ['kb.default-skip'],
      size: 0,
    });
  }
  const hostConfigFiles = ['openclaw.json', 'mcp.json', 'channels.json', 'cron/jobs.json'];
  if (hostConfigFiles.some((f) => byRel.has(f) || refused.some((r) => r.file === f))) {
    items.push({
      id: nextId('S'),
      group: 'stays',
      what: 'MCP / 渠道 / 定时配置',
      from: '宿主配置文件',
      to: '—',
      why: '需手工重构，未写入（mcp.json / channels.json / cron 骨架没有消费者）',
      files: [],
      dst: [],
      rules: ['ref.host-config'],
      size: 0,
    });
  }
  if (!coreFiles.length) {
    items.push({
      id: nextId('S'),
      group: 'stays',
      what: '该目录不是人格工作区',
      from: folder,
      to: '—',
      why: '没有 SOUL.md / IDENTITY.md 等核心文档，可能指向了运行时目录；换一个来源目录再试',
      files: [],
      dst: [],
      rules: ['source.empty'],
      size: 0,
    });
  }

  // 40 条上限：按体量倒序保留，砍掉的进 truncated
  let truncated = [];
  if (items.length > MAX_ITEMS) {
    const sorted = [...items].sort((a, b) => b.size - a.size);
    const kept = new Set(sorted.slice(0, MAX_ITEMS));
    truncated = items.filter((i) => !kept.has(i)).map((i) => ({ what: i.what, why: i.why }));
    items.length = 0;
    items.push(...sorted.slice(0, MAX_ITEMS));
  }

  const stats = { comes: 0, changed: 0, stays: 0 };
  for (const i of items) stats[i.group] += 1;
  return {
    source: { app: app || adapter.id, label: adapter.label, root: folder, agent: picked?.id || 'main', folder },
    generatedAt: new Date().toISOString(),
    items,
    budget,
    truncated,
    stats,
  };
}

export function validatePlan(plan) {
  const errors = [];
  if (!plan || typeof plan !== 'object') return { ok: false, errors: ['plan 不是对象'] };
  if (!plan.source?.root || typeof plan.source.root !== 'string') errors.push('source.root 缺失');
  const items = Array.isArray(plan.items) ? plan.items : [];
  if (!items.length) errors.push('items 为空');
  if (items.length > MAX_ITEMS) errors.push(`items 超过上限 ${MAX_ITEMS}`);
  const seen = new Set();
  for (const [n, it] of items.entries()) {
    const tag = `items[${n}]`;
    if (!it || typeof it !== 'object') {
      errors.push(`${tag} 不是对象`);
      continue;
    }
    if (!it.id || seen.has(it.id)) errors.push(`${tag} id 缺失或重复`);
    seen.add(it.id);
    if (!['comes', 'changed', 'stays'].includes(it.group)) errors.push(`${tag} group 非法: ${it.group}`);
    if (!it.what || typeof it.what !== 'string' || it.what.length > 120) errors.push(`${tag} what 缺失或超 120 字`);
    if (!it.why || !String(it.why).trim() || String(it.why).length > 240) errors.push(`${tag} why 缺失或超 240 字`);
    if (!Array.isArray(it.files) || !Array.isArray(it.dst)) errors.push(`${tag} files/dst 必须是数组`);
    if ((it.group === 'comes' || it.group === 'changed') && it.files?.length && it.files.length !== it.dst?.length) {
      errors.push(`${tag} files 与 dst 数量不一致`);
    }
    for (const d of it.dst || []) {
      if (path.isAbsolute(d) || String(d).split(/[\\/]/).includes('..')) errors.push(`${tag} dst 越界: ${d}`);
    }
  }
  return { ok: errors.length === 0, errors };
}

export async function savePlan(plan) {
  const base = new Date().toISOString().replace(/[:.]/g, '-');
  let planId = base;
  for (let n = 1; (await fs.stat(path.join(migrateRoot(), planId)).catch(() => null)) && n < 100; n += 1) {
    planId = `${base}-${n}`;
  }
  const file = path.join(migrateRoot(), planId, 'plan.json');
  await atomicWrite(file, `${JSON.stringify(plan, null, 2)}\n`);
  return { planId, file };
}

export async function loadPlan(planId) {
  if (!/^[0-9A-Za-z-]+$/.test(String(planId || ''))) throw new Error(`非法 planId: ${planId}`);
  const text = await readFileIfExists(planFile(planId));
  if (text === null) throw new Error(`计划不存在: ${planId}`);
  return JSON.parse(text);
}
