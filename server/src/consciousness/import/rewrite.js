import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promises as fs } from 'node:fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const MAX_RULES = 60;

export async function loadRules() {
  const dir = path.join(__dirname, 'rules');
  const files = (await fs.readdir(dir)).filter((f) => f.endsWith('.json')).sort();
  const rules = [];
  for (const f of files) {
    const raw = JSON.parse(await fs.readFile(path.join(dir, f), 'utf8'));
    const list = Array.isArray(raw) ? raw : raw.rules || [];
    rules.push(...list);
  }
  if (rules.length > MAX_RULES) throw new Error(`规则超过上限 ${MAX_RULES}（当前 ${rules.length}），先删再跑`);
  const seen = new Set();
  for (const r of rules) {
    if (!r.id || seen.has(r.id)) throw new Error(`规则 id 缺失或重复: ${r.id}`);
    seen.add(r.id);
    if (!['drop', 'rewrite', 'reference', 'note'].includes(r.action)) throw new Error(`规则动作非法: ${r.id}`);
  }
  return rules;
}

export function applyRulesToText(text, rules, { scope = 'default' } = {}) {
  const active = rules.filter((r) => r.type !== 'budget' && r.type !== 'pronoun');
  const hits = new Set();
  const changes = [];
  const notes = [];
  const out = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    let cur = line;
    let dropped = false;
    for (const r of active) {
      if (r.action === 'note' && scope !== 'core') continue;
      const re = new RegExp(r.match, r.flags || '');
      if (!re.test(cur)) continue;
      hits.add(r.id);
      if (r.action === 'note' || (scope === 'core' && r.coreAction === 'note')) {
        changes.push({ ruleId: r.id, action: 'note', before: line, after: '' });
        notes.push({ ruleId: r.id, text: line });
        dropped = true;
        break;
      }
      if (r.action === 'drop') {
        changes.push({ ruleId: r.id, action: 'drop', before: cur, after: '' });
        dropped = true;
        break;
      }
      if (r.action === 'rewrite') {
        const next = cur.replace(new RegExp(r.match, r.flags || ''), r.to ?? '');
        if (next !== cur) changes.push({ ruleId: r.id, action: 'rewrite', before: cur, after: next });
        cur = next;
      }
    }
    if (!dropped) out.push(cur);
  }
  return { text: out.join('\n'), hits: [...hits], changes, notes };
}

const PROTECT_RE = /`[^`]*`|[A-Za-z]:[\\\/][^\s，。；;、)）"'’”`]*|~[\\\/][^\s，。；;、)）"'’”`]*|https?:\/\/[^\s，。；;、)）"'’”`]*|(?:^|\s)[\/.][^\s，。；;、)）"'’”`]*|\b[A-Za-z]+\/[A-Za-z]+\b/g;

function rewriteUnprotected(line, regex, replacement) {
  const run = (seg) => {
    if (!seg) return { text: seg, hit: false };
    const probe = new RegExp(regex.source, regex.flags);
    if (!probe.test(seg)) return { text: seg, hit: false };
    return { text: seg.replace(new RegExp(regex.source, regex.flags), replacement), hit: true };
  };
  let out = '';
  let last = 0;
  let hit = false;
  let m;
  PROTECT_RE.lastIndex = 0;
  while ((m = PROTECT_RE.exec(line))) {
    const head = run(line.slice(last, m.index));
    if (head.hit) hit = true;
    out += head.text + m[0];
    last = m.index + m[0].length;
  }
  const tail = run(line.slice(last));
  if (tail.hit) hit = true;
  out += tail.text;
  return { text: out, hit };
}

/**
 * 代词清理：仅用于迁移产物 AGENTS.md / tools.md，把第一人称改成第二人称。
 * 不碰代码围栏、行内代码、含 / 或 \ 的路径/URL token，避免误改路径与命令。
 */
export function applyPronounRules(text, rules) {
  const active = rules.filter((r) => r.type === 'pronoun');
  const hits = new Set();
  const changes = [];
  const out = [];
  let fence = false;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^(```|~~~)/.test(trimmed)) {
      fence = !fence;
      out.push(line);
      continue;
    }
    if (fence) {
      out.push(line);
      continue;
    }
    let cur = line;
    for (const r of active) {
      const res = rewriteUnprotected(cur, new RegExp(r.match, r.flags || 'g'), r.to ?? '');
      if (!res.hit || res.text === cur) continue;
      hits.add(r.id);
      changes.push({ ruleId: r.id, action: 'rewrite', before: cur, after: res.text });
      cur = res.text;
    }
    out.push(cur);
  }
  return { text: out.join('\n'), hits: [...hits], changes };
}

/** 对 tools.md 的 note 分组逐条清理第一人称，返回清理后的分组与改动记录。 */
export function applyPronounRulesToGroups(groups, rules) {
  const hits = new Set();
  const changes = [];
  const out = [];
  for (const g of groups || []) {
    const notes = [];
    for (const n of g.notes || []) {
      const res = applyPronounRules(n.text, rules);
      res.hits.forEach((h) => hits.add(h));
      changes.push(...res.changes);
      notes.push({ ...n, text: res.text });
    }
    out.push({ ...g, notes });
  }
  return { groups: out, hits: [...hits], changes };
}

/** grep -i openclaw 的等价断言：返回仍含 openclaw 的行（reference 白名单由调用方核对）。 */
export function hostTraceLines(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .filter((l) => /openclaw/i.test(l));
}
