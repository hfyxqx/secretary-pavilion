import path from 'node:path';
import { promises as fs } from 'node:fs';
import * as identity from '../identity.js';
import * as toolsDoc from '../toolsDoc.js';
import * as prompt from '../prompt.js';
import { callUpstreamOnce } from '../upstream.js';
import * as apply from '../consciousness/import/apply.js';
import * as planMod from '../consciousness/import/plan.js';
import * as sources from '../consciousness/import/sources/index.js';
import { readJSON, sendError, sendJSON } from '../util.js';

const ASSIST_INSTRUCTION = [
  '你是「秘书阁代理」里统一智能体的核心文档写作助手。',
  '用户会让你帮他撰写或改写某一份核心文档的正文。你需要根据用户给出的需求与当前文档内容，写出可以直接保存的 Markdown 正文。',
  '要求：',
  '- 只输出文档正文（Markdown），不要任何解释、前言或代码围栏；',
  '- 保留当前文档中仍然有效的内容；用户只要求局部修改时不要重写无关部分；',
  '- 不编造用户没有提供的事实；不确定的信息简洁省略或用占位说明；',
  '- 不要写入密码、密钥、令牌等任何敏感信息；',
  '- 内置的代理环境描述由系统自动注入，不属于文档内容，不要提及或复述它；',
  '- 使用简体中文（除非用户明确要求其他语言）。',
].join('\n');

const DOC_LABELS = {
  'SOUL.md': '人格（SOUL.md）',
  'AGENTS.md': '做事准则（AGENTS.md）',
  'USER.md': '关于用户（USER.md）',
  'MEMORY.md': '长期记忆（MEMORY.md）',
  'DREAMS.md': '整理日志（DREAMS.md）',
  'tools.md': '工具软件提示词（tools.md）',
};

function publicSource(s) {
  return {
    id: s.id,
    app: s.app,
    kind: s.kind,
    label: s.label,
    name: s.name,
    folder: s.folder || '',
    root: s.root || '',
    files: s.files || [],
    hasCoreDocs: s.hasCoreDocs !== false,
  };
}

async function customSource(body) {
  const app = String(body.app || 'custom').trim().slice(0, 40) || 'custom';
  const label = String(body.label || (body.file ? '自定义偏好文件' : '自定义目录')).trim().slice(0, 60);
  if (body.root) {
    const root = path.resolve(String(body.root));
    const st = await fs.stat(root).catch(() => null);
    if (!st?.isDirectory()) throw new Error(`目录不存在: ${root}`);
    return {
      app,
      kind: 'agent',
      label,
      name: path.basename(root) || root,
      agentId: String(body.agent || 'main'),
      folder: root,
      root,
      files: [],
      coreMap: [],
      hasCoreDocs: true,
      skillSpec: {
        kind: 'dirs',
        dirs: [{ dir: path.join(root, 'skills'), depth: 2 }],
        skipNames: [],
        originPrefix: 'skills/',
      },
    };
  }
  if (body.file) {
    const file = path.resolve(String(body.file));
    const st = await fs.stat(file).catch(() => null);
    if (!st?.isFile()) throw new Error(`文件不存在: ${file}`);
    return {
      app,
      kind: 'preference',
      label,
      name: path.basename(file),
      agentId: '',
      folder: '',
      root: path.dirname(file),
      files: [file],
      coreMap: [],
      hasCoreDocs: true,
      skillSpec: null,
    };
  }
  return null;
}

async function resolveSourceInput(body) {
  if (body.sourceId) return sources.resolveOnboardingSource(body.sourceId);
  return customSource(body);
}

export async function onboardingRoutes(req, res, url) {
  if (!url.pathname.startsWith('/v1/admin/onboarding/')) return false;

  if (url.pathname === '/v1/admin/onboarding/agents' && req.method === 'GET') {
    const catalog = await sources.detectSoftwareCatalog({});
    sendJSON(res, 200, {
      ok: true,
      sources: catalog.sources.map(publicSource),
      software: catalog.software,
      residuals: catalog.residuals || [],
    });
    return true;
  }

  if (url.pathname === '/v1/admin/onboarding/import/plan' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    let source;
    try {
      source = await resolveSourceInput(body);
    } catch (e) {
      sendError(res, 400, e.message, 'invalid_request_error');
      return true;
    }
    if (!source) {
      sendError(res, 404, `找不到来源: ${body.sourceId || body.root || body.file || ''}`, 'not_found');
      return true;
    }
    const includeSkills = Boolean(body.withSkills);
    const plan = await planMod.buildPlan({ source, includeSkills, skillsOnly: false });
    const docs = plan.items.filter((i) => i.group === 'comes' || i.group === 'changed');
    const skills = plan.items.filter((i) => i.group === 'skills');
    const stays = plan.items.filter((i) => i.group === 'stays');
    if (!plan.items.length) {
      sendJSON(res, 200, { ok: true, planId: null, plan, docs: [], skills: [], stays: [] });
      return true;
    }
    const invalid = planMod.validatePlan(plan);
    if (!invalid.ok) {
      sendError(res, 400, `计划校验失败: ${invalid.errors.join('; ')}`, 'invalid_request_error');
      return true;
    }
    const { planId, file } = await planMod.savePlan(plan);
    sendJSON(res, 200, { ok: true, planId, file, plan, docs, skills, stays });
    return true;
  }

  if (url.pathname === '/v1/admin/onboarding/import/skills' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    let source;
    try {
      source = await resolveSourceInput(body);
    } catch (e) {
      sendError(res, 400, e.message, 'invalid_request_error');
      return true;
    }
    if (!source) {
      sendError(res, 404, `找不到来源: ${body.sourceId || body.root || body.file || ''}`, 'not_found');
      return true;
    }
    if (source.kind === 'preference' && !source.skillSpec) {
      sendJSON(res, 200, { ok: true, planId: null, skills: [], stays: [] });
      return true;
    }
    const plan = await planMod.buildPlan({ source, includeSkills: true, skillsOnly: true });
    const skills = plan.items.filter((i) => i.group === 'skills');
    const stays = plan.items.filter((i) => i.group === 'stays');
    if (!plan.items.length) {
      sendJSON(res, 200, { ok: true, planId: null, skills: [], stays: [] });
      return true;
    }
    const invalid = planMod.validatePlan(plan);
    if (!invalid.ok) {
      sendError(res, 400, `计划校验失败: ${invalid.errors.join('; ')}`, 'invalid_request_error');
      return true;
    }
    const { planId } = await planMod.savePlan(plan);
    sendJSON(res, 200, { ok: true, planId, skills, stays });
    return true;
  }

  if (url.pathname === '/v1/admin/onboarding/import/apply' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const planId = String(body.planId || '');
    const ids = body.ids === 'all' || body.ids === undefined ? 'all' : body.ids;
    if (ids !== 'all' && (!Array.isArray(ids) || ids.some((x) => typeof x !== 'string'))) {
      sendError(res, 400, 'ids 必须是 "all" 或字符串数组', 'invalid_request_error');
      return true;
    }
    try {
      const out = await apply.applyPlan({ planId, ids, force: Boolean(body.force) });
      sendJSON(res, 200, out);
    } catch (e) {
      sendError(res, 400, e.message, 'invalid_request_error');
    }
    return true;
  }

  if (url.pathname === '/v1/admin/onboarding/assist' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const file = String(body.file || '');
    if (!identity.isCoreFile(file)) {
      sendError(res, 400, `核心文档不在白名单: ${file}`, 'invalid_request_error');
      return true;
    }
    const instruction = String(body.instruction || '').trim();
    if (!instruction) {
      sendError(res, 400, '请填写帮写需求', 'invalid_request_error');
      return true;
    }
    const current = body.content !== undefined && body.content !== null ? String(body.content) : await identity.readDoc(file);
    const label = DOC_LABELS[file] || file;
    try {
      const text = await callUpstreamOnce(
        [
          { role: 'system', content: ASSIST_INSTRUCTION },
          {
            role: 'user',
            content: `【要写的文档】${label}\n\n【当前内容】\n${current.trim() || '（空）'}\n\n【用户的需求】\n${instruction}`,
          },
        ],
        { maxTokens: 4096, timeoutMs: 120000 },
      );
      if (!text || !text.trim()) {
        sendJSON(res, 200, { ok: false, error: '模型返回为空' });
        return true;
      }
      sendJSON(res, 200, { ok: true, file, text: text.trim() });
    } catch (e) {
      sendJSON(res, 200, { ok: false, error: e.message || '帮写失败' });
    }
    return true;
  }

  if (url.pathname === '/v1/admin/onboarding/prompts/save' && req.method === 'POST') {
    const body = await readJSON(req).catch(() => ({}));
    const end = String(body.end || '').trim();
    if (!end) {
      sendError(res, 400, '缺少 end', 'invalid_request_error');
      return true;
    }
    const captures = await prompt.latestCaptures();
    const cap = captures[end];
    const content = body.content !== undefined && body.content !== null ? String(body.content) : cap?.content;
    if (!content || !content.trim()) {
      sendError(res, 400, '还没有截取到该端的系统提示词', 'invalid_request_error');
      return true;
    }
    const software = String(body.software || cap?.software || end).trim() || end;
    const title = `${software}（${end}）`;
    try {
      const up = await toolsDoc.upsertSection({ key: `end:${end}`, title, content });
      sendJSON(res, 200, { ok: true, file: 'tools.md', title: up.title, chars: up.chars });
    } catch (e) {
      sendError(res, 400, e.message, 'invalid_request_error');
    }
    return true;
  }

  sendError(res, 404, `未知引导接口: ${req.method} ${url.pathname}`, 'not_found');
  return true;
}
