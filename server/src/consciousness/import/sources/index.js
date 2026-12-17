import os from 'node:os';
import path from 'node:path';
import * as openclaw from './openclaw.js';
import * as packed from './packed.js';
import * as hermes from './hermes.js';
import * as openbot from './openbot.js';
import * as orca from './orca.js';
import * as preferences from './preferences.js';
import * as generic from './generic.js';

export const ADAPTERS = [openclaw, packed];

/** 迁移页只列 OpenClaw（历史行为与测试不变）。 */
export async function detectAll({ home = os.homedir(), env = process.env } = {}) {
  const out = [];
  const found = await openclaw.detect(home, env);
  if (found) {
    const { agents } = await openclaw.scan(found);
    if (agents.length) out.push({ ...found, agents });
  }
  return out;
}

async function onboardingCatalogDetailed({ home = os.homedir(), env = process.env } = {}) {
  const out = [];
  const found = await openclaw.detect(home, env);
  if (found) {
    const { agents } = await openclaw.scan(found);
    for (const a of agents) {
      out.push({
        id: `openclaw:${a.id}`,
        app: 'openclaw',
        kind: 'agent',
        label: 'OpenClaw',
        name: a.name,
        agentId: a.id,
        folder: a.folder,
        root: found.root,
        files: [],
        coreMap: [],
        hasCoreDocs: a.hasCoreDocs !== false,
        skillSpec: { kind: 'openclaw', root: a.folder, agent: a.id },
      });
    }
  }
  const hFound = await hermes.detect(home, env);
  if (hFound) {
    const { agents } = await hermes.scan(hFound);
    for (const a of agents) {
      out.push({
        id: `hermes:${a.id}`,
        app: 'hermes',
        kind: 'agent',
        label: 'Hermes',
        name: a.name,
        agentId: a.id,
        folder: a.folder,
        root: hFound.root,
        files: [],
        coreMap: a.coreMap || [],
        hasCoreDocs: true,
        skillSpec: a.skillSpec,
      });
    }
  }
  const oFound = await openbot.detect(home, env);
  if (oFound) {
    const { agents } = await openbot.scan(oFound, { home });
    for (const a of agents) {
      out.push({
        id: `openbot:${a.id}`,
        app: 'openbot',
        kind: 'agent',
        label: 'OpenBot',
        name: a.name,
        agentId: a.id,
        folder: a.folder,
        root: oFound.dataRoot || oFound.root,
        files: [],
        coreMap: a.coreMap || [],
        hasCoreDocs: true,
        skillSpec: a.skillSpec,
      });
    }
  }
  const orcaFound = await orca.detect(home, env);
  if (orcaFound) {
    const { agents } = await orca.scan(orcaFound);
    for (const a of agents) {
      out.push({
        id: `orca:${a.id}`,
        app: 'orca',
        kind: 'agent',
        label: 'Orca',
        name: a.name,
        agentId: a.id,
        folder: a.folder,
        root: orcaFound.root,
        files: [],
        coreMap: a.coreMap || [],
        hasCoreDocs: a.hasCoreDocs !== false,
        skillSpec: a.skillSpec,
      });
    }
  }
  out.push(...(await preferences.detect(home)));
  // 通用未知来源发现：不依赖具体软件名，按目录结构与提示词特征扫描；已知来源已覆盖的根跳过。
  const excludeRoots = [];
  for (const s of out) {
    if (s.root) excludeRoots.push(s.root);
    if (s.folder) excludeRoots.push(s.folder);
    for (const f of s.files || []) {
      const dir = path.dirname(f);
      excludeRoots.push(dir);
      // memory/xxx.md 这类文件：把上一级应用根也排除，避免通用扫描再识别出同名软件
      const appRoot = path.dirname(dir);
      if (appRoot && appRoot !== home) excludeRoots.push(appRoot);
    }
  }
  const genericResult = generic.discover({ home, env, excludeRoots });
  out.push(...genericResult.sources);
  return { sources: out, residuals: genericResult.residuals };
}

export async function detectOnboarding(opts = {}) {
  const { sources } = await onboardingCatalogDetailed(opts);
  return sources;
}

function softwareStatus(sw) {
  if (sw.kind === 'agent') {
    if (sw.agents.some((a) => a.hasCoreDocs)) return 'ready';
    return sw.agents.length ? 'runtime-only' : 'no-agents';
  }
  return sw.agents.some((a) => (a.files || []).length) ? 'ready' : 'no-files';
}

/**
 * 引导第 5 步软件级扫描：先列软件，再在弹窗里列软件内的智能体 / 个人偏好文件。
 * 已安装但没找到可导入文件的软件也会列出（status=no-files），供用户自定义路径。
 */
export async function detectSoftwareCatalog(opts = {}) {
  const home = opts.home || os.homedir();
  const { sources: flat, residuals } = await onboardingCatalogDetailed(opts);
  const map = new Map();
  const ensure = (app, label, kind, root) => {
    if (!map.has(app)) {
      map.set(app, { id: app, app, label: label || app, kind, root: root || '', status: 'no-agents', agents: [] });
    }
    const sw = map.get(app);
    if (root && !sw.root) sw.root = root;
    if (label) sw.label = label;
    if (kind) sw.kind = kind;
    return sw;
  };
  for (const s of flat) {
    const root = s.root || s.folder || (s.files?.[0] ? path.dirname(s.files[0]) : '');
    const sw = ensure(s.app, s.label, s.kind, root);
    sw.agents.push({
      id: s.id,
      name: s.name,
      agentId: s.agentId || '',
      folder: s.folder || '',
      files: s.files || [],
      sourceId: s.id,
      hasCoreDocs: s.hasCoreDocs !== false,
    });
  }
  for (const p of await preferences.detectSoftware(home)) {
    if (!map.has(p.app)) {
      map.set(p.app, {
        id: p.app,
        app: p.app,
        label: p.label,
        kind: 'preference',
        root: p.root,
        status: p.status,
        agents: [],
      });
    }
  }
  const software = [...map.values()];
  for (const sw of software) {
    sw.agents.sort((a, b) => Number(b.hasCoreDocs) - Number(a.hasCoreDocs) || a.name.localeCompare(b.name, 'zh-CN'));
    const counts = new Map();
    for (const a of sw.agents) counts.set(a.name, (counts.get(a.name) || 0) + 1);
    for (const a of sw.agents) {
      if ((counts.get(a.name) || 0) <= 1) continue;
      const raw = path.basename(String(a.folder || '')) || a.id;
      const tag = /^[0-9a-f-]{24,}$/i.test(raw) ? raw.slice(0, 8) : raw;
      a.name = `${a.name}（${tag}）`;
    }
    sw.status = softwareStatus(sw);
  }
  software.sort((a, b) => {
    const rank = (x) => (x.status === 'ready' ? 0 : x.status === 'runtime-only' ? 1 : 2);
    return rank(a) - rank(b) || a.label.localeCompare(b.label, 'zh-CN');
  });
  return { sources: flat, software, residuals };
}

export async function resolveOnboardingSource(id, opts = {}) {
  const want = String(id || '').trim();
  if (!want) return null;
  const { sources } = await onboardingCatalogDetailed(opts);
  return sources.find((s) => s.id === want) || null;
}

export async function adapterFor(dir) {
  return (await packed.matchesDir(dir)) ? packed : openclaw;
}

export { openclaw, packed };
