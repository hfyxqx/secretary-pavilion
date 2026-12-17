import os from 'node:os';
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { DATA_DIR, getConfig } from '../../config.js';
import { atomicWrite, estimateTokens, readFileIfExists } from '../../util.js';
import { mergeSoulIdentity } from '../../identity.js';
import { readForImport } from './read.js';
import { loadRules, applyRulesToText, applyPronounRules, applyPronounRulesToGroups } from './rewrite.js';
import { renderToolsNotes } from './toolsNotes.js';
import * as sources from './sources/index.js';
import { scanSourceSkills, scanSkillSpec } from './skills.js';

export const MAX_ITEMS = 40;
export const MAX_SKILLS = 200;
const SKIP_DIR = new Set(['__pycache__', '.git', '.obsidian', 'node_modules', '.venv', 'dreaming']);
export const CORE_DOCS = ['SOUL.md', 'AGENTS.md', 'USER.md', 'MEMORY.md', 'DREAMS.md'];

export function coreScopeFor(dst) {
  return CORE_DOCS.includes(dst) ? 'core' : 'default';
}

/** why 里展示规则命中：把大量 pronoun.* 收成一条，避免超过 240 字校验上限。 */
function hitSummary(hits) {
  const list = Array.isArray(hits) ? hits : [];
  const pronouns = list.filter((h) => String(h).startsWith('pronoun.'));
  const others = list.filter((h) => !String(h).startsWith('pronoun.'));
  const parts = [];
  if (others.length) parts.push(others.join(', '));
  if (pronouns.length) parts.push(`第一人称代词改写 ${pronouns.length} 条规则`);
  const text = parts.join('；') || '无';
  return text.length > 160 ? `${text.slice(0, 159)}…` : text;
}

export function migrateRoot() {
  return path.join(DATA_DIR, 'migrate');
}

export function planFile(planId) {
  return path.join(migrateRoot(), planId, 'plan.json');
}

function rel(base, file) {
  return path.relative(base, file).replace(/\\/g, '/');
}

function fmtSize(bytes) {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

const PREVIEW_MAX = 8000;

function clipPreview(t) {
  const s = String(t ?? '');
  return s.length > PREVIEW_MAX ? s.slice(0, PREVIEW_MAX) : s;
}

function makePreview(before, after, changes, redactedLines) {
  const b = String(before ?? '');
  const a = String(after ?? '');
  const list = Array.isArray(changes) ? changes : [];
  return {
    before: clipPreview(b),
    after: clipPreview(a),
    changes: list.slice(0, 60).map((c) => ({
      ruleId: c.ruleId,
      action: c.action,
      before: String(c.before ?? '').slice(0, 240),
      after: String(c.after ?? '').slice(0, 240),
    })),
    redactedLines: Number(redactedLines) || 0,
    truncated: b.length > PREVIEW_MAX || a.length > PREVIEW_MAX || list.length > 60,
  };
}

function skillOriginLabel(origin, sourceFolder) {
  if (origin === 'workspace') return `skills/${sourceFolder}/`;
  if (origin === 'plugin') return `.openclaw/plugin-skills/${sourceFolder}/`;
  return `.openclaw/skills/${sourceFolder}/`;
}

async function walk(dir, base, readable, refused, depth = 0) {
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
      // 顶层 skills/ 交给技能扫描单独处理（整目录复制进 skill 书架，不走文本改写）
      if (depth === 0 && ent.name === 'skills') continue;
      await walk(full, base, readable, refused, depth + 1);
    } else if (ent.isFile()) {
      const res = await readForImport(full);
      if (!res.ok) refused.push({ file: rel(base, full), reason: res.reason });
      else readable.push({ file: full, rel: rel(base, full) });
    }
  }
}

export async function buildPlan({ app, root, agent, includeKb = false, source = null, includeSkills = true, skillsOnly = false } = {}) {
  let adapter;
  let picked;
  let folder;
  let sourceKind = 'agent';
  let coreMap = [];
  let planSource;
  if (source) {
    adapter = { id: source.app, label: source.label || source.app };
    picked = { id: source.agentId || 'main', folder: source.folder || '' };
    folder = source.folder || '';
    sourceKind = source.kind === 'preference' ? 'preference' : 'agent';
    coreMap = Array.isArray(source.coreMap) ? source.coreMap : [];
    planSource = {
      app: source.app,
      label: source.label || source.app,
      root: source.folder || (source.files && source.files[0]) || source.app,
      agent: source.agentId || '',
      folder,
      kind: sourceKind,
    };
  } else {
    adapter = await sources.adapterFor(root);
    const scan = await adapter.scan({ app, root });
    picked = scan.agents.find((a) => a.id === agent) || scan.agents[0];
    folder = picked?.folder || root;
    planSource = { app: app || adapter.id, label: adapter.label, root: folder, agent: picked?.id || 'main', folder, kind: 'agent' };
  }

  const readable = [];
  const refused = [];
  if (sourceKind !== 'preference' && !skillsOnly) {
    await walk(folder, folder, readable, refused);
  }
  const byRel = new Map(readable.map((f) => [f.rel, f.file]));

  const items = [];
  let seq = 0;
  const nextId = (p) => `${p}-${++seq}`;
  const rules = await loadRules();
  const budget = [];
  const generatedAt = new Date().toISOString();
  const collectedNotes = [];
  let coreMerge = null;

  if (sourceKind === 'preference' && !skillsOnly) {
    const label = planSource.label || planSource.app;
    for (const file of source?.files || []) {
      const res = await readForImport(file);
      if (!res.ok) {
        refused.push({ file, reason: res.reason });
        continue;
      }
      const out = applyRulesToText(res.text, rules);
      const pro = applyPronounRules(out.text, rules);
      const hits = [...new Set([...out.hits, ...pro.hits])];
      const changes = [...out.changes, ...pro.changes];
      const base = path.basename(file);
      const multi = (source.files || []).length > 1;
      items.push({
        id: nextId('P'),
        group: hits.length || res.linesLeftOut ? 'changed' : 'comes',
        what: `${label} 个人偏好：${base}`.slice(0, 120),
        from: file,
        to: 'tools.md',
        why: (
          hits.length
            ? `命中规则 ${hitSummary(hits)}；按软件分节写入 tools.md`
            : '按软件分节写入 tools.md，供模型区分该软件的使用偏好'
        ).slice(0, 240),
        files: [file],
        dst: ['tools.md'],
        rules: hits,
        size: 1,
        section: multi ? { key: `${planSource.app}:${base}`, title: `${label} · ${base}` } : { key: planSource.app, title: label },
        preview: makePreview(res.text, pro.text, changes, res.linesLeftOut),
      });
    }
  }

  let coreFiles = [];
  let corePairs = [];
  if (sourceKind !== 'preference' && !skillsOnly) {
    // comes：核心文档 / 每日记忆 / 项目档案
    coreFiles = CORE_DOCS.filter((n) => byRel.has(n));
    const usedDst = new Set(coreFiles);
    const mapped = [];
    const identityRels = [];
    const addIdentity = (rel) => {
      if (byRel.has(rel) && !identityRels.includes(rel)) identityRels.push(rel);
    };
    for (const relName of byRel.keys()) {
      if (!relName.includes('/') && /^identity\.md$/i.test(relName)) addIdentity(relName);
    }
    for (const m of coreMap) {
      if (!m?.from || !m?.to) continue;
      if (!byRel.has(m.from)) continue;
      const isIdentity = m.merge === true || /(^|\/)identity\.md$/i.test(m.from) || m.to === 'IDENTITY.md';
      if (isIdentity) {
        addIdentity(m.from);
        continue;
      }
      if (usedDst.has(m.to)) continue;
      usedDst.add(m.to);
      mapped.push({ rel: m.from, dst: m.to });
    }
    corePairs = [...coreFiles.map((n) => ({ rel: n, dst: n })), ...mapped];
    const soulPair = identityRels.length ? corePairs.find((p) => p.dst === 'SOUL.md') : null;
    if (identityRels.length) corePairs = corePairs.filter((p) => p.dst !== 'SOUL.md');
    if (corePairs.length) {
      items.push({
        id: nextId('C'),
        group: 'comes',
        what: `核心人格与记忆文档（${corePairs.length} 份）`,
        from: '核心文档',
        to: '意识根',
        why: '新旧目录同构，原样搬入即可生效',
        files: corePairs.map((p) => p.rel),
        dst: corePairs.map((p) => p.dst),
        rules: [],
        size: corePairs.length,
      });
    }
    if (identityRels.length) {
      const mergeFiles = [...(soulPair ? [soulPair.rel] : []), ...identityRels];
      const mergeRules = new Set();
      const mergeChanges = [];
      let mergeRedacted = 0;
      const texts = [];
      for (const srcRel of mergeFiles) {
        const res = await readForImport(byRel.get(srcRel));
        if (!res.ok) continue;
        const out = applyRulesToText(res.text, rules, { scope: 'core' });
        out.hits.forEach((h) => mergeRules.add(h));
        mergeChanges.push(...out.changes);
        mergeRedacted += res.linesLeftOut || 0;
        for (const note of out.notes) collectedNotes.push({ file: srcRel, ruleId: note.ruleId, text: note.text });
        texts.push({ rel: srcRel, raw: res.text, rewritten: out.text });
      }
      const isSoul = (rel) => Boolean(soulPair) && rel === soulPair.rel;
      const soulOf = (key) => texts.filter((t) => isSoul(t.rel)).map((t) => t[key]).join('\n\n');
      const identityOf = (key) => texts.filter((t) => !isSoul(t.rel)).map((t) => t[key]).join('\n\n');
      const before = mergeSoulIdentity(soulOf('raw'), identityOf('raw'));
      const after = mergeSoulIdentity(soulOf('rewritten'), identityOf('rewritten'));
      const hits = [...mergeRules];
      const group = hits.length ? 'changed' : 'comes';
      const hasNotes = mergeChanges.some((c) => c.action === 'note');
      coreMerge = {
        id: nextId(group === 'changed' ? 'A' : 'C'),
        group,
        what: '人格（SOUL.md · 并入身份文档）',
        from: mergeFiles.join(' + '),
        to: 'SOUL.md',
        why: (
          group === 'changed'
            ? `身份文档并入 SOUL.md；命中规则 ${hitSummary(hits)}${hasNotes ? '（路径/环境规则移入 tools.md）' : ''}；改写后才能在新宿主生效`
            : '身份不再单独作为核心文档，内容并入 SOUL.md 原样搬入'
        ).slice(0, 240),
        files: mergeFiles,
        dst: ['SOUL.md'],
        merge: { kind: 'soul-identity', soul: soulPair ? soulPair.rel : null, identity: identityRels },
        rules: hits,
        size: mergeFiles.length,
        preview: { file: 'SOUL.md', ...makePreview(before, after, mergeChanges, mergeRedacted) },
      };
      items.push(coreMerge);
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
    for (const item of [...items].filter((i) => i.group === 'comes' && !i.section && !i.merge && i.files.every((f) => byRel.has(f)))) {
      const keepFiles = [];
      const keepDst = [];
      for (let n = 0; n < item.files.length; n += 1) {
        const srcRel = item.files[n];
        const dstRel = item.dst[n];
        const res = await readForImport(byRel.get(srcRel));
        if (!res.ok) continue;
        const scope = coreScopeFor(dstRel);
        const out = applyRulesToText(res.text, rules, { scope });
        let hits = out.hits;
        if (dstRel === 'AGENTS.md' && out.text) {
          const pro = applyPronounRules(out.text, rules);
          hits = [...new Set([...hits, ...pro.hits])];
        }
        if (!hits.length) {
          keepFiles.push(srcRel);
          keepDst.push(dstRel);
          continue;
        }
        if (scope === 'core' && out.notes.length) {
          for (const note of out.notes) collectedNotes.push({ file: srcRel, ruleId: note.ruleId, text: note.text });
        }
        const hasNotes = scope === 'core' && out.notes.length > 0;
        items.push({
          id: nextId('A'),
          group: 'changed',
          what: `改写字：${srcRel}`,
          from: srcRel,
          to: dstRel,
          why: `命中规则 ${hitSummary(hits)}；${hasNotes ? '路径/环境规则移入 tools.md，其余改写后在新宿主生效' : '改写后才能在新宿主生效'}`.slice(0, 240),
          files: [srcRel],
          dst: [dstRel],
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

    if (collectedNotes.length) {
      const noteFiles = [];
      for (const note of collectedNotes) if (!noteFiles.includes(note.file)) noteFiles.push(note.file);
      const device = os.hostname() || '未知设备';
      const label = planSource.label || planSource.app || '未知来源';
      const agent = planSource.agent || 'main';
      const rawGroups = noteFiles.map((file) => ({ file, notes: collectedNotes.filter((n) => n.file === file) }));
      const date = generatedAt.slice(0, 10);
      const rawContent = renderToolsNotes({ device, source: planSource, groups: rawGroups, date });
      const pro = applyPronounRulesToGroups(rawGroups, rules);
      const content = renderToolsNotes({ device, source: planSource, groups: pro.groups, date });
      const changes = [
        ...collectedNotes.map((n) => ({ ruleId: n.ruleId, action: 'note', before: n.text, after: '' })),
        ...pro.changes,
      ];
      const ruleIds = [...new Set([...collectedNotes.map((n) => n.ruleId), ...pro.hits])];
      items.push({
        id: nextId('T'),
        group: 'changed',
        what: `工具路径与环境规则 → tools.md（${collectedNotes.length} 条）`,
        from: noteFiles.join('、'),
        to: 'tools.md',
        why: '工具路径/环境规则是人为设置的 agent 软件专属规则，按设备与来源记入 tools.md，不随核心文档改写丢失',
        files: noteFiles,
        dst: ['tools.md'],
        rules: ruleIds,
        size: collectedNotes.length,
        section: {
          key: `${planSource.app || 'agent'}:${agent}:env`,
          title: `${label} · ${agent} · 工具路径与环境规则（设备：${device}）`,
          mode: 'notes',
          device,
        },
        preview: { file: 'tools.md', ...makePreview(rawContent, content, changes, 0) },
      });
    }

    // budget：仅当用户配置了注入上限时报告（默认已无上限，机制 opt-in）
    const limits = getConfig().consciousness?.injectionLimits || {};
    const budgetPairs = [...corePairs];
    if (coreMerge) {
      const rel = coreMerge.merge.soul || coreMerge.files[0];
      if (rel) budgetPairs.push({ rel, dst: 'SOUL.md' });
    }
    for (const pair of budgetPairs) {
      const limit = Number(limits[pair.dst]) || 0;
      if (!limit) continue;
      const txt = (await readFileIfExists(byRel.get(pair.rel))) ?? '';
      const tokens = estimateTokens(txt);
      if (tokens > limit) budget.push({ file: pair.dst, chars: txt.length, tokens, limit, over: tokens - limit });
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
  }

  // skills：智能体启用的技能逐个成条，整份复制进 skill 书架（默认勾选，可逐项改）
  if (includeSkills || skillsOnly) {
    const skillScan = source?.skillSpec
      ? await scanSkillSpec(source.skillSpec)
      : await scanSourceSkills({ root: folder, agent: picked?.id || agent || 'main' });
    for (const s of skillScan.skills) {
      const zh = s.descriptionZh || '（没有描述）';
      const agentOnly = Boolean(s.agentOnly);
      const flagText = agentOnly ? `；agent 专用（默认不勾选）：${s.agentOnlyReason || '依赖原 agent 软件'}` : '';
      const suffix = `；${s.files} 个文件，${fmtSize(s.bytes)}${flagText}`;
      const room = Math.max(20, 240 - suffix.length);
      const desc = zh.length > room ? `${zh.slice(0, room - 1)}…` : zh;
      items.push({
        id: nextId('K'),
        group: 'skills',
        what: `技能：${s.displayName}`.slice(0, 120),
        from: s.originLabel || skillOriginLabel(s.origin, s.sourceFolder),
        to: 'skill 书架',
        why: `${desc}${suffix}`.slice(0, 240),
        files: [],
        dst: [],
        rules: [],
        size: s.files,
        skill: {
          name: s.folder,
          srcDir: s.srcDir,
          displayName: s.displayName,
          descriptionZh: s.descriptionZh,
          descriptionOriginal: s.descriptionOriginal,
          files: s.files,
          bytes: s.bytes,
          agentOnly,
          agentOnlyReason: agentOnly ? String(s.agentOnlyReason || '') : '',
        },
      });
    }
    if (skillScan.unresolved.length) {
      items.push({
        id: nextId('S'),
        group: 'stays',
        what: `找不到文件夹的启用技能（${skillScan.unresolved.length}）`,
        from: '启用清单',
        to: '—',
        why: `启用清单里有、但没找到技能目录：${skillScan.unresolved.join('、')}`.slice(0, 240),
        files: [],
        dst: [],
        rules: ['skill.missing'],
        size: 0,
      });
    }
  }

  // stays：拒读 / 知识库 / 宿主配置（只列不写）
  if (refused.length) {
    items.push({
      id: nextId('S'),
      group: 'stays',
      what: `拒读文件与目录（${refused.length} 项）`,
      from: '—',
      to: '—',
      why: `密钥/状态类文件先拒读：${refused.slice(0, 5).map((r) => r.file).join('、')}${refused.length > 5 ? ' 等' : ''}`.slice(0, 240),
      files: [],
      dst: [],
      rules: ['gate.refuse'],
      size: 0,
    });
  }
  if (sourceKind !== 'preference' && !skillsOnly && !includeKb && (await fs.stat(path.join(folder, '知识库')).catch(() => null))?.isDirectory()) {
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
  if (sourceKind !== 'preference' && !skillsOnly && hostConfigFiles.some((f) => byRel.has(f) || refused.some((r) => r.file === f))) {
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
  if (sourceKind !== 'preference' && !skillsOnly && !corePairs.length && !coreMerge) {
    items.push({
      id: nextId('S'),
      group: 'stays',
      what: '该目录不是人格工作区',
      from: folder,
      to: '—',
      why: '没有 SOUL.md / AGENTS.md 等核心文档，可能指向了运行时目录；换一个来源目录再试',
      files: [],
      dst: [],
      rules: ['source.empty'],
      size: 0,
    });
  }

  // 预览：前端展示「被修改的部分」（规则改写前后 + 脱敏行数；密钥原文不进 preview）
  for (const item of items) {
    if (item.section || item.merge || !Array.isArray(item.files) || !item.files.length) continue;
    if (!['comes', 'changed'].includes(item.group)) continue;
    const previews = [];
    for (let i = 0; i < item.files.length && i < 20; i += 1) {
      const srcRel = item.files[i];
      const dstRel = item.dst[i] ?? item.dst[0] ?? '';
      const abs = path.isAbsolute(srcRel) ? srcRel : path.join(folder, srcRel);
      const r = await readForImport(abs);
      if (!r.ok) continue;
      const ap = applyRulesToText(r.text, rules, { scope: coreScopeFor(dstRel) });
      let after = ap.text;
      let changes = ap.changes;
      if (dstRel === 'AGENTS.md') {
        const pro = applyPronounRules(after, rules);
        after = pro.text;
        changes = [...changes, ...pro.changes];
      }
      previews.push({ file: srcRel, ...makePreview(r.text, after, changes, r.linesLeftOut) });
    }
    if (previews.length) {
      item.previews = previews;
      if (item.files.length === 1) item.preview = previews[0];
    }
  }

  // 上限：普通条目 40 条（按体量倒序保留），技能条目单独按 MAX_SKILLS 截断，砍掉的进 truncated
  let truncated = [];
  const nonSkill = items.filter((i) => i.group !== 'skills');
  const skillItems = items.filter((i) => i.group === 'skills');
  const kept = new Set();
  if (nonSkill.length > MAX_ITEMS) {
    const keep = [...nonSkill].sort((a, b) => b.size - a.size).slice(0, MAX_ITEMS);
    for (const k of keep) kept.add(k);
    truncated.push(...nonSkill.filter((i) => !kept.has(i)).map((i) => ({ what: i.what, why: i.why })));
  } else {
    for (const i of nonSkill) kept.add(i);
  }
  if (skillItems.length > MAX_SKILLS) {
    for (const k of skillItems.slice(0, MAX_SKILLS)) kept.add(k);
    truncated.push(...skillItems.slice(MAX_SKILLS).map((i) => ({ what: i.what, why: i.why })));
  } else {
    for (const i of skillItems) kept.add(i);
  }
  items.splice(0, items.length, ...items.filter((i) => kept.has(i)));

  const stats = { comes: 0, changed: 0, stays: 0, skills: 0 };
  for (const i of items) stats[i.group] += 1;
  return {
    source: planSource,
    generatedAt,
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
  const nonSkillCount = items.filter((i) => i?.group !== 'skills').length;
  const skillCount = items.filter((i) => i?.group === 'skills').length;
  if (nonSkillCount > MAX_ITEMS) errors.push(`items 超过上限 ${MAX_ITEMS}`);
  if (skillCount > MAX_SKILLS) errors.push(`技能条目超过上限 ${MAX_SKILLS}`);
  const seen = new Set();
  for (const [n, it] of items.entries()) {
    const tag = `items[${n}]`;
    if (!it || typeof it !== 'object') {
      errors.push(`${tag} 不是对象`);
      continue;
    }
    if (!it.id || seen.has(it.id)) errors.push(`${tag} id 缺失或重复`);
    seen.add(it.id);
    if (!['comes', 'changed', 'stays', 'skills'].includes(it.group)) errors.push(`${tag} group 非法: ${it.group}`);
    if (!it.what || typeof it.what !== 'string' || it.what.length > 120) errors.push(`${tag} what 缺失或超 120 字`);
    if (!it.why || !String(it.why).trim() || String(it.why).length > 240) errors.push(`${tag} why 缺失或超 240 字`);
    if (!Array.isArray(it.files) || !Array.isArray(it.dst)) errors.push(`${tag} files/dst 必须是数组`);
    if (
      (it.group === 'comes' || it.group === 'changed') &&
      !it.section &&
      !it.merge &&
      it.files?.length &&
      it.files.length !== it.dst?.length
    ) {
      errors.push(`${tag} files 与 dst 数量不一致`);
    }
    for (const d of it.dst || []) {
      if (path.isAbsolute(d) || String(d).split(/[\\/]/).includes('..')) errors.push(`${tag} dst 越界: ${d}`);
    }
    if (it.merge) {
      if (it.dst?.length !== 1) errors.push(`${tag} merge 条目 dst 必须只有一个`);
      if (it.merge.kind !== 'soul-identity') errors.push(`${tag} merge.kind 非法: ${it.merge.kind}`);
      if (!Array.isArray(it.merge.identity) || !it.merge.identity.length) errors.push(`${tag} merge.identity 缺失`);
      if (it.merge.soul != null && typeof it.merge.soul !== 'string') errors.push(`${tag} merge.soul 非法`);
    }
    if (it.group === 'skills') {
      const sk = it.skill;
      if (!sk || typeof sk !== 'object') {
        errors.push(`${tag} 技能条目缺少 skill 对象`);
        continue;
      }
      const name = String(sk.name || '');
      if (!name || name.length > 100 || /[\\/]/.test(name) || name.startsWith('.')) errors.push(`${tag} skill.name 非法`);
      if (!sk.srcDir || typeof sk.srcDir !== 'string') errors.push(`${tag} skill.srcDir 缺失`);
      if (sk.displayName != null && String(sk.displayName).length > 120) errors.push(`${tag} skill.displayName 超 120 字`);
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
