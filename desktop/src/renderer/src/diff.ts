import { el } from './shared.js';

export interface DiffRow {
  kind: 'ctx' | 'del' | 'add' | 'hidden';
  text: string;
}

/** 行级 LCS diff：先剥公共首尾；中间乘积超过阈值时退化为整段替换（避免 DP 爆内存）。 */
export function lineDiff(base: string, target: string): DiffRow[] {
  const a = String(base ?? '').replace(/\r\n/g, '\n').split('\n');
  const b = String(target ?? '').replace(/\r\n/g, '\n').split('\n');

  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start += 1;
  let endA = a.length - 1;
  let endB = b.length - 1;
  while (endA >= start && endB >= start && a[endA] === b[endB]) {
    endA -= 1;
    endB -= 1;
  }

  const rows: DiffRow[] = [];
  for (let i = 0; i < start; i += 1) rows.push({ kind: 'ctx', text: a[i] });

  const midA = a.slice(start, endA + 1);
  const midB = b.slice(start, endB + 1);
  if (midA.length * midB.length > 250000) {
    for (const line of midA) rows.push({ kind: 'del', text: line });
    for (const line of midB) rows.push({ kind: 'add', text: line });
  } else {
    const n = midA.length;
    const m = midB.length;
    const w = m + 1;
    const dp = new Int32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        dp[i * w + j] = midA[i] === midB[j] ? dp[(i + 1) * w + j + 1] + 1 : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (midA[i] === midB[j]) {
        rows.push({ kind: 'ctx', text: midA[i] });
        i += 1;
        j += 1;
      } else if (dp[(i + 1) * w + j] >= dp[i * w + j + 1]) {
        rows.push({ kind: 'del', text: midA[i] });
        i += 1;
      } else {
        rows.push({ kind: 'add', text: midB[j] });
        j += 1;
      }
    }
    while (i < n) {
      rows.push({ kind: 'del', text: midA[i] });
      i += 1;
    }
    while (j < m) {
      rows.push({ kind: 'add', text: midB[j] });
      j += 1;
    }
  }

  for (let i = endA + 1; i < a.length; i += 1) rows.push({ kind: 'ctx', text: a[i] });
  return rows;
}

/** 未变的行只留头尾各 keep 行，中间折叠成一行提示。 */
export function collapseContext(rows: DiffRow[], keep = 2): DiffRow[] {
  const out: DiffRow[] = [];
  let i = 0;
  while (i < rows.length) {
    if (rows[i].kind !== 'ctx') {
      out.push(rows[i]);
      i += 1;
      continue;
    }
    let j = i;
    while (j < rows.length && rows[j].kind === 'ctx') j += 1;
    const run = j - i;
    if (run <= keep * 2 + 1) {
      for (let k = i; k < j; k += 1) out.push(rows[k]);
    } else {
      for (let k = i; k < i + keep; k += 1) out.push(rows[k]);
      out.push({ kind: 'hidden', text: `… 中间 ${run - keep * 2} 行没变` });
      for (let k = j - keep; k < j; k += 1) out.push(rows[k]);
    }
    i = j;
  }
  return out;
}

/** 统一 diff 渲染：三色行（- / + / 上下文）+ 折叠提示行。 */
export function renderDiff(rows: DiffRow[]): HTMLElement {
  const box = el('div', {
    style: 'max-height:52vh;overflow-y:auto;border:1px solid var(--line);border-radius:8px;padding:6px;margin-top:8px',
  });
  for (const r of rows) {
    const cls =
      r.kind === 'del' ? 'd-line d-del' : r.kind === 'add' ? 'd-line d-add' : r.kind === 'hidden' ? 'd-line d-hidden' : 'd-line d-ctx';
    const line = el('div', { class: cls });
    const mark = el('span', { class: 'd-mark' });
    mark.textContent = r.kind === 'del' ? '-' : r.kind === 'add' ? '+' : ' ';
    const text = el('span');
    text.textContent = r.text;
    line.append(mark, text);
    box.appendChild(line);
  }
  return box;
}
