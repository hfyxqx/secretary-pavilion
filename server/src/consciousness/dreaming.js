import path from 'node:path';
import { promises as fs } from 'node:fs';
import { getConfig } from '../config.js';
import * as identity from '../identity.js';
import * as notes from '../memory/notes.js';
import { callUpstreamOnce } from '../upstream.js';
import { atomicWrite, createLogger, ensureDir, readFileIfExists, todayStr, timeStr } from '../util.js';
import * as corpus from './corpus.js';
import * as db from './db.js';
import * as events from './events.js';
import * as memoryWrite from './memoryWrite.js';
import * as store from './store.js';

const log = createLogger('consciousness:dreaming');

const GEN_START = '<!-- secretary-pavilion:dreaming:diary:start -->';
const GEN_END = '<!-- secretary-pavilion:dreaming:diary:end -->';

const LIGHT_INSTRUCTION = [
  '你是梦境整理器·Light 阶段。',
  '输入是最近两天的会话语料（每行 [会话#序号] 正文）。',
  '任务：挑出可能值得进入长期记忆的候选，每条必须给出：',
  '- text：一句话结论（只记一件事，不写原因）',
  '- confidence：0–1',
  '- kind：memory（事实/决定）或 user（关于用户的偏好/画像）',
  '- evidence：数组，元素 {"file":"<语料路径>","line":<行号>}，必须能在输入中找到',
  '只输出 JSON：{"candidates":[{"text":"...","confidence":0.8,"kind":"memory","evidence":[{"file":"...","line":3}]}]}',
  '没有候选就输出 {"candidates":[]}。不要解释，不要代码块。',
].join('\n');

const REM_INSTRUCTION = [
  '你是梦境整理器·REM 阶段。',
  '输入是 Light 阶段的候选列表。任务：串联模式、找重复主题、找相互矛盾之处。',
  '只输出 JSON：{"patterns":["..."],"repeatedThemes":["..."],"contradictions":["..."]}。不要解释。',
].join('\n');

const DEEP_INSTRUCTION = [
  '你是梦境整理器·Deep 阶段。',
  '输入是 REM 阶段结论 + 当前 MEMORY.md 与 USER.md。',
  '任务：对候选打分并决定是否晋级。宁可空跑，也不灌垃圾；同一事实已在长期记忆里的不要重复晋级。',
  '每条输出：{"text":"...","score":0–1,"confidence":0–1,"evidence":[{"file":"...","line":n}],"promote":true|false,"kind":"memory"|"user"}',
  '只输出 JSON：{"scored":[...]}。',
].join('\n');

let dreaming = false;

function parseJsonBlock(text) {
  const m = /\{[\s\S]*\}/.exec(String(text || ''));
  if (!m) return null;
  try {
    return JSON.parse(m[0]);
  } catch {
    return null;
  }
}

function normalizeCandidate(raw) {
  const text = String(raw?.text || '').trim();
  if (!text) return null;
  const confidence = Number(raw?.confidence);
  const evidence = Array.isArray(raw?.evidence)
    ? raw.evidence
        .filter((e) => e && typeof e.file === 'string' && Number.isFinite(Number(e.line)))
        .map((e) => ({ file: String(e.file), line: Number(e.line) }))
    : [];
  return {
    text,
    confidence: Number.isFinite(confidence) ? Math.max(0, Math.min(1, confidence)) : 0,
    kind: raw?.kind === 'user' ? 'user' : 'memory',
    evidence,
  };
}

async function writeStage(date, stage, markdown) {
  const rel = `memory/dreaming/${stage}/${date}.md`;
  const file = path.join(store.consciousnessRoot(), rel);
  await ensureDir(path.dirname(file));
  await atomicWrite(file, markdown);
  return rel;
}

function renderLight(date, candidates) {
  const body = candidates.length
    ? candidates
        .map(
          (c, i) =>
            `## 候选 ${i + 1}\n- 内容：${c.text}\n- 置信度：${c.confidence}\n- 类别：${c.kind}\n- 证据：${JSON.stringify(c.evidence)}`,
        )
        .join('\n\n')
    : '（无候选：宁可空跑，也不往长期记忆里灌垃圾）';
  return `# Light ${date}\n\n${body}\n`;
}

function renderRem(date, rem) {
  const list = (arr) => (arr?.length ? arr.map((x) => `- ${x}`).join('\n') : '- （无）');
  return [
    `# REM ${date}`,
    '',
    '## 重复主题',
    list(rem.repeatedThemes),
    '',
    '## 模式',
    list(rem.patterns),
    '',
    '## 矛盾',
    list(rem.contradictions),
    '',
  ].join('\n');
}

function renderDeep(date, scored) {
  const body = scored.length
    ? scored
        .map(
          (s) =>
            `## ${s.promote ? '晋级' : '不晋级'}：${s.text}\n- score=${s.score} confidence=${s.confidence} kind=${s.kind}\n- evidence=${JSON.stringify(s.evidence)}\n${s.reason ? `- 原因：${s.reason}` : ''}`,
        )
        .join('\n\n')
    : '（无打分结果）';
  return `# Deep ${date}\n\n${body}\n`;
}

function setGeneratedRegion(text, inner) {
  const startIdx = text.indexOf(GEN_START);
  const endIdx = text.indexOf(GEN_END);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    return `${text.slice(0, startIdx + GEN_START.length)}\n${inner}\n${text.slice(endIdx)}`;
  }
  return `${text.replace(/\s+$/, '')}\n\n${GEN_START}\n${inner}\n${GEN_END}\n`;
}

function generatedInner(text) {
  const startIdx = text.indexOf(GEN_START);
  const endIdx = text.indexOf(GEN_END);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) return '';
  return text.slice(startIdx + GEN_START.length, endIdx).trim();
}

export async function appendDreamDiary(line) {
  const file = path.join(store.consciousnessRoot(), 'DREAMS.md');
  const current = (await readFileIfExists(file)) ?? '# 整理日志\n';
  const prev = generatedInner(current);
  const lines = prev ? prev.split(/\r?\n/).filter(Boolean) : [];
  lines.push(line);
  const trimmed = lines.slice(-80).join('\n');
  await atomicWrite(file, setGeneratedRegion(current, trimmed));
}

export async function snapshotCore() {
  if (!db.isReady()) return null;
  const dir = path.join(store.snapshotDir(), new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19));
  await ensureDir(dir);
  for (const file of store.coreDocFiles()) {
    const src = path.join(store.consciousnessRoot(), file);
    const text = await readFileIfExists(src);
    if (text !== null) await fs.writeFile(path.join(dir, file), text);
  }
  return dir;
}

/**
 * 清单 C 层：Light → REM → Deep 三段蒸馏。
 * 空语料 0 次模型调用；证据不可解析/置信度不足不晋级；宁可空跑。
 */
export async function runDreamPipeline({ date = todayStr(), dryRun = false } = {}) {
  if (!db.isReady()) return { skipped: 'db-unavailable' };
  if (dreaming) return { skipped: 'running' };
  dreaming = true;
  try {
    const cfg = getConfig().consciousness?.dreaming || {};
    const maxCandidates = Math.max(1, Number(cfg.maxCandidates) || 40);
    const minConfidence = Number.isFinite(Number(cfg.minPromoteConfidence)) ? Number(cfg.minPromoteConfidence) : 0.6;

    const corpusCursor = Number(db.kvGet('corpus.cursorTs')) || 0;
    const slice = await corpus.buildCorpusSlice({ date, sinceTs: corpusCursor });
    if (!slice || !slice.file) {
      if (slice && Number(slice.maxTs) > corpusCursor) db.kvSet('corpus.cursorTs', String(slice.maxTs));
      log.info('梦境：无新语料，空跑（不调模型）');
      return { ok: true, skipped: 'empty', corpus: { lines: 0 } };
    }
    const corpusText = (await readFileIfExists(slice.file)) ?? '';
    // 清单/规格：整理前快照核心文档，便于回溯
    await snapshotCore();

    let stage = 'light';
    // ---- Light ----
    let t0 = Date.now();
    const lightText = await callUpstreamOnce(
      [
        { role: 'system', content: LIGHT_INSTRUCTION },
        { role: 'user', content: `路径：${slice.path}\n\n${corpusText}` },
      ],
      { maxTokens: 1400, timeoutMs: 120000, sessionKey: `sp-task:dream:light:${date}` },
    );
    const lightObj = parseJsonBlock(lightText);
    const candidates = (Array.isArray(lightObj?.candidates) ? lightObj.candidates : [])
      .map(normalizeCandidate)
      .filter(Boolean)
      .slice(0, maxCandidates);
    await writeStage(date, 'light', renderLight(date, candidates));
    await events.appendLlmLog({ task: 'dream', stage, model: getConfig().upstream?.model, ms: Date.now() - t0, ok: true });

    if (!candidates.length) {
      await writeStage(date, 'rem', renderRem(date, {}));
      await writeStage(date, 'deep', renderDeep(date, []));
      await appendDreamDiary(`- ${todayStr()} ${timeStr()} 梦境：Light 无候选，Promoted 0（空跑）`);
      // 完整跑完（含空跑）才推进语料游标
      db.kvSet('corpus.cursorTs', String(slice.maxTs || corpusCursor));
      return { ok: true, promoted: 0, candidates: 0, skipped: 'no-candidates' };
    }

    // ---- REM ----
    stage = 'rem';
    t0 = Date.now();
    const remText = await callUpstreamOnce(
      [{ role: 'system', content: REM_INSTRUCTION }, { role: 'user', content: renderLight(date, candidates) }],
      { maxTokens: 900, timeoutMs: 120000, sessionKey: `sp-task:dream:rem:${date}` },
    );
    await events.appendLlmLog({ task: 'dream', stage, model: getConfig().upstream?.model, ms: Date.now() - t0, ok: true });
    const remObj = parseJsonBlock(remText) || {};
    const rem = {
      patterns: Array.isArray(remObj.patterns) ? remObj.patterns.map(String) : [],
      repeatedThemes: Array.isArray(remObj.repeatedThemes) ? remObj.repeatedThemes.map(String) : [],
      contradictions: Array.isArray(remObj.contradictions) ? remObj.contradictions.map(String) : [],
    };
    await writeStage(date, 'rem', renderRem(date, rem));

    // ---- Deep ----
    stage = 'deep';
    t0 = Date.now();
    const deepText = await callUpstreamOnce(
      [
        { role: 'system', content: DEEP_INSTRUCTION },
        {
          role: 'user',
          content: [
            renderRem(date, rem),
            '',
            `# 当前 MEMORY.md\n${(await identity.readDoc('MEMORY.md')) || '（空）'}`,
            `# 当前 USER.md\n${(await identity.readDoc('USER.md')) || '（空）'}`,
          ].join('\n'),
        },
      ],
      { maxTokens: 1400, timeoutMs: 120000, sessionKey: `sp-task:dream:deep:${date}` },
    );
    await events.appendLlmLog({ task: 'dream', stage, model: getConfig().upstream?.model, ms: Date.now() - t0, ok: true });
    const deepObj = parseJsonBlock(deepText);
    const rawScored = Array.isArray(deepObj?.scored) ? deepObj.scored : [];

    const scored = [];
    let promoted = 0;
    let deduped = 0;
    for (const raw of rawScored.slice(0, maxCandidates)) {
      const candidate = normalizeCandidate(raw);
      if (!candidate) continue;
      const score = Number.isFinite(Number(raw?.score)) ? Number(raw.score) : candidate.confidence;
      let evidenceOk = candidate.evidence.length > 0;
      if (evidenceOk) {
        for (const ev of candidate.evidence) {
          if (!(await memoryWrite.resolveEvidence(ev, candidate.text))) {
            evidenceOk = false;
            break;
          }
        }
      }
      const confidenceOk = candidate.confidence >= minConfidence;
      const wantsPromote = raw?.promote !== false;
      const promote = wantsPromote && evidenceOk && confidenceOk && !dryRun;
      let reason = '';
      if (!wantsPromote) reason = '模型判定不晋级';
      else if (!evidenceOk) reason = '证据不可解析，不晋级';
      else if (!confidenceOk) reason = `置信度 ${candidate.confidence} < 阈值 ${minConfidence}`;

      let writeResult = null;
      if (promote) {
        writeResult = await memoryWrite.appendMemory({
          file: candidate.kind === 'user' ? 'USER.md' : 'MEMORY.md',
          text: candidate.text,
          entry: 'deep',
          evidence: candidate.evidence,
          confidence: candidate.confidence,
        });
        if (writeResult.ok && writeResult.deduped) {
          deduped += 1;
          reason = '长期记忆已有相同条目';
        } else if (writeResult.ok) {
          promoted += 1;
        } else {
          reason = writeResult.error || '写入失败';
        }
      }
      scored.push({ ...candidate, score, promote: promote && writeResult?.ok && !writeResult?.deduped, reason });
    }

    await writeStage(date, 'deep', renderDeep(date, scored));
    await appendDreamDiary(
      `- ${todayStr()} ${timeStr()} 梦境：Light ${candidates.length} 候选 / REM ${rem.patterns.length + rem.repeatedThemes.length} 主题 / Deep 晋级 ${promoted}${deduped ? `（重复 ${deduped}）` : ''}（阈值 ${minConfidence}）`,
    );
    log.info(`梦境完成 candidates=${candidates.length} promoted=${promoted} deduped=${deduped}`);
    // 三段全部成功（含写盘/DREAMS）后才推进游标；REM/Deep 失败则保留语料次日重试
    db.kvSet('corpus.cursorTs', String(slice.maxTs || corpusCursor));
    return { ok: true, candidates: candidates.length, promoted, deduped, scored, corpus: { lines: slice.lines, sessions: slice.sessions }, dryRun };
  } catch (e) {
    log.warn('梦境失败:', e.message);
    try {
      await events.appendLlmLog({ task: 'dream', stage: 'error', ok: false, error: e.message });
    } catch {
      // ignore
    }
    return { error: e.message };
  } finally {
    dreaming = false;
  }
}

/** 兼容旧调用：engines/builtin.consolidate / schedule 的 dream。 */
export async function dream(opts = {}) {
  return runDreamPipeline(opts);
}

/** 兼容旧调用：tidy 已迁移到 tidy.js。 */
export async function tidy() {
  return (await import('./tidy.js')).tidy();
}
