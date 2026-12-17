import path from 'node:path';
import { promises as fs } from 'node:fs';
import { activeUpstream, getConfig } from '../config.js';
import { callUpstreamOnce } from '../upstream.js';
import { atomicWrite, createLogger, extractJsonObject, readFileIfExists, sha256, todayStr } from '../util.js';
import { looksSecret } from '../docChecks.js';
import * as events from './events.js';
import { consciousnessRoot } from './store.js';

const log = createLogger('consciousness:suggestions');

const BATCH_SIZE = 10;

const SUGGESTION_INSTRUCTION = [
  '你是文档体检建议器，不是对话助手。',
  '输入是从长期文档中攒下的疑点清单（编号、来源文件、问题、原文片段）。',
  '任务：逐条判断是否真的需要人工整理，并给出最小改动建议。只输出建议，不要假设自己已经改了文件。',
  '常见情况：核心文档混入了特定设备/软件的路径或环境说明（建议移到 tools.md 对应分节）；路径或工具名可能过期（建议核实后更新或删除）；文档之间说法矛盾（指出矛盾双方）。',
  '规则：没把握就省略该条；不虚构输入里没有的事实；建议只写方向，不要整篇重写。',
  '只输出 JSON：{"suggestions":[{"file":"文件名","quote":"原文片段","issue":"问题","suggestion":"建议","kind":"ownership|stale|conflict|other","confidence":0到1}]}。不要解释，不要代码围栏。',
].join('\n');

function notesDir() {
  return path.join(consciousnessRoot(), 'notes');
}

export function suggestionsJsonFile() {
  return path.join(notesDir(), 'doc-suggestions.json');
}

export function suggestionsMdFile() {
  return path.join(notesDir(), 'doc-suggestions.md');
}

function deferredFile() {
  return path.join(notesDir(), 'ownership-deferred.jsonl');
}

function checksFile() {
  return path.join(notesDir(), 'doc-checks.json');
}

/** 送入模型前的脱敏：疑似密钥整行丢弃，常见 token 形态打码。 */
export function redactForModel(line) {
  const src = String(line ?? '');
  if (!src.trim() || looksSecret(src)) return '';
  return src
    .replace(/\b(?:sk|ghp|gho|xox[baprs])[-_][A-Za-z0-9_-]{10,}\b/g, '[已脱敏]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]{8,}/gi, '$1[已脱敏]');
}

/** 收集规则层攒下的疑点：归属略过记录 + 事实校验发现（脱敏、去重）。 */
export async function collectDoubts({ max = 20 } = {}) {
  const out = [];
  const seen = new Set();
  const add = (d) => {
    const line = redactForModel(d.line).trim().slice(0, 300);
    if (!line) return;
    const key = `${d.file || ''}|${line}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ ...d, line });
  };

  const text = await fs.readFile(deferredFile(), 'utf8').catch(() => '');
  for (const raw of text.split(/\r?\n/)) {
    if (!raw.trim()) continue;
    try {
      const rec = JSON.parse(raw);
      const line = String(rec.line || '').trim();
      if (line.length < 4) continue;
      add({
        source: 'deferred',
        file: rec.file || '',
        endId: rec.endId || '',
        owner: rec.owner || '',
        issue: `注入 ${rec.endId || '其他'} 手时按归属被略过（原文未改）`,
        line,
      });
    } catch {
      // skip
    }
  }

  const checksText = await readFileIfExists(checksFile()).catch(() => null);
  if (checksText) {
    try {
      const obj = JSON.parse(checksText);
      for (const f of obj.findings || []) {
        const value = String(f.value || '').trim();
        if (!value) continue;
        const issue =
          f.kind === 'path-missing'
            ? `路径不存在：${value}`
            : f.kind === 'tool-unknown'
              ? `工具名不在可用清单：${value}`
              : `${f.kind}：${value}`;
        add({ source: 'check', file: f.file || '', issue, line: `引用 ${value}` });
      }
    } catch {
      // skip
    }
  }
  return out.slice(0, Math.max(0, max));
}

function renderSuggestionsMd(report) {
  const lines = [
    `# 文档整理建议 ${report.date}`,
    '',
    '> 仅建议：本报告由模型对规则层攒下的疑点判断生成，**未改动任何原文档**；是否采纳由人工决定。',
    '',
    `- 模型：${report.model || '-'}`,
    `- 疑点：${report.candidates} 条 → 建议：${report.suggestions.length} 条`,
    '',
  ];
  if (!report.suggestions.length) {
    lines.push('（本轮无建议）', '');
    return lines.join('\n');
  }
  report.suggestions.forEach((s, i) => {
    lines.push(`## ${i + 1}. [${s.kind}] ${s.file || '（未指明文件）'}`);
    if (s.quote) lines.push(`- 原文：${s.quote}`);
    if (s.issue) lines.push(`- 问题：${s.issue}`);
    if (s.suggestion) lines.push(`- 建议：${s.suggestion}`);
    lines.push(`- 置信度：${s.confidence}`);
    lines.push('');
  });
  return lines.join('\n');
}

/**
 * 模型层建议：对规则层攒下的疑点批量让模型判断，只写 notes/doc-suggestions.{json,md}，绝不改文档。
 * 同一批疑点（hash 未变）不重复调用模型。
 */
export async function runSuggestionReview({ date = todayStr(), dryRun = false } = {}) {
  const cfg = getConfig();
  const max = Math.max(0, Number(cfg.consciousness?.knowledge?.suggestionsPerRun ?? 8) || 0);
  if (!max) return { ok: true, skipped: 'disabled', candidates: 0, suggestions: 0 };
  const doubts = await collectDoubts({ max });
  if (!doubts.length) return { ok: true, skipped: 'no-candidates', candidates: 0, suggestions: 0 };
  const up = activeUpstream();
  if (!up?.baseUrl || !up?.model) return { ok: true, skipped: 'no-model', candidates: doubts.length, suggestions: 0 };

  const candidatesHash = sha256(JSON.stringify(doubts));
  const prevText = await readFileIfExists(suggestionsJsonFile()).catch(() => null);
  let prev = null;
  if (prevText) {
    try {
      prev = JSON.parse(prevText);
    } catch {
      prev = null;
    }
  }
  if (prev && prev.candidatesHash === candidatesHash) {
    return {
      ok: true,
      skipped: 'unchanged',
      candidates: doubts.length,
      suggestions: (prev.suggestions || []).length,
      report: 'notes/doc-suggestions.md',
    };
  }

  const suggestions = [];
  const errors = [];
  for (let i = 0; i < doubts.length; i += BATCH_SIZE) {
    const batch = doubts.slice(i, i + BATCH_SIZE);
    const listing = batch
      .map((d, k) => `[${i + k}] file=${d.file || '-'} source=${d.source}\n问题：${d.issue}\n原文：${d.line}`)
      .join('\n\n');
    const t0 = Date.now();
    try {
      const text = await callUpstreamOnce(
        [
          { role: 'system', content: SUGGESTION_INSTRUCTION },
          { role: 'user', content: listing },
        ],
        { maxTokens: 1200, timeoutMs: 90000, sessionKey: `sp-task:doc-suggestions:${date}:${i}` },
      );
      events.appendLlmLog({ task: 'knowledge', stage: 'suggestions', model: up.model, ms: Date.now() - t0, ok: true }).catch(() => {});
      const obj = extractJsonObject(text);
      for (const s of Array.isArray(obj?.suggestions) ? obj.suggestions : []) {
        const issue = String(s?.issue || '').trim();
        const suggestion = String(s?.suggestion || '').trim();
        if (!issue && !suggestion) continue;
        suggestions.push({
          file: String(s?.file || '').trim(),
          quote: String(s?.quote || '').trim().slice(0, 300),
          issue: issue.slice(0, 500),
          suggestion: suggestion.slice(0, 500),
          kind: ['ownership', 'stale', 'conflict', 'other'].includes(s?.kind) ? s.kind : 'other',
          confidence: Math.max(0, Math.min(1, Number(s?.confidence) || 0)),
        });
      }
    } catch (e) {
      errors.push(e.message);
      log.warn(`建议判断失败（批 ${i}）:`, e.message);
      events
        .appendLlmLog({ task: 'knowledge', stage: 'suggestions', model: up.model, ms: Date.now() - t0, ok: false, error: e.message })
        .catch(() => {});
    }
  }

  if (dryRun) {
    return {
      ok: errors.length === 0,
      dryRun: true,
      candidates: doubts.length,
      suggestions: suggestions.length,
      items: suggestions,
      ...(errors.length ? { error: errors[0] } : {}),
    };
  }

  const report = {
    generatedAt: Date.now(),
    date,
    model: up.model,
    candidates: doubts.length,
    candidatesHash,
    suggestions,
  };
  await atomicWrite(suggestionsJsonFile(), JSON.stringify(report, null, 2));
  await atomicWrite(suggestionsMdFile(), renderSuggestionsMd(report));
  log.info(`文档整理建议：${doubts.length} 条疑点 → ${suggestions.length} 条建议（只写建议，不改文档）`);
  return {
    ok: errors.length === 0,
    candidates: doubts.length,
    suggestions: suggestions.length,
    report: 'notes/doc-suggestions.md',
    ...(errors.length ? { error: errors[0] } : {}),
  };
}
