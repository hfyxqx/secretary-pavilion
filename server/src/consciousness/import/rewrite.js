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
    if (!['drop', 'rewrite', 'reference'].includes(r.action)) throw new Error(`规则动作非法: ${r.id}`);
  }
  return rules;
}

export function applyRulesToText(text, rules) {
  const active = rules.filter((r) => r.type !== 'budget');
  const hits = new Set();
  const out = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    let cur = line;
    let dropped = false;
    for (const r of active) {
      const re = new RegExp(r.match, r.flags || '');
      if (!re.test(cur)) continue;
      hits.add(r.id);
      if (r.action === 'drop') {
        dropped = true;
        break;
      }
      if (r.action === 'rewrite') cur = cur.replace(new RegExp(r.match, r.flags || ''), r.to ?? '');
    }
    if (!dropped) out.push(cur);
  }
  return { text: out.join('\n'), hits: [...hits] };
}

/** grep -i openclaw 的等价断言：返回仍含 openclaw 的行（reference 白名单由调用方核对）。 */
export function hostTraceLines(text) {
  return String(text ?? '')
    .split(/\r?\n/)
    .filter((l) => /openclaw/i.test(l));
}
