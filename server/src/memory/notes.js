import path from 'node:path';
import { consciousnessRoot } from '../consciousness/store.js';
import { atomicWrite, readFileIfExists, todayStr, timeStr } from '../util.js';

/** 每日笔记目录跟随 consciousness.root/memory。 */
export function notesDir() {
  return path.join(consciousnessRoot(), 'memory');
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function notePath(date) {
  const day = DATE_RE.test(String(date)) ? String(date) : todayStr();
  return path.join(notesDir(), `${day}.md`);
}

export async function appendNote(text, { date = todayStr(), source = '' } = {}) {
  const clean = String(text || '').trim();
  if (!clean) return false;
  const file = notePath(date);
  const prev = (await readFileIfExists(file)) ?? `# ${date}\n`;
  const prefix = source ? `[${source}] ` : '';
  const line = `- [${timeStr()}] ${prefix}${clean.replace(/\r?\n/g, ' ')}`;
  await atomicWrite(file, `${prev.replace(/\s+$/, '')}\n${line}\n`);
  return true;
}

export async function readNote(date) {
  if (!DATE_RE.test(String(date))) return '';
  return (await readFileIfExists(notePath(date))) ?? '';
}

export async function listDates() {
  const { promises: fs } = await import('node:fs');
  try {
    return (await fs.readdir(notesDir()))
      .filter((f) => /^\d{4}-\d{2}-\d{2}\.md$/.test(f))
      .map((f) => f.replace(/\.md$/, ''))
      .sort()
      .reverse();
  } catch {
    return [];
  }
}

function tokenize(q) {
  return String(q || '')
    .toLowerCase()
    .split(/[\s,，。;；:：!！?？]+/)
    .filter((w) => w.length > 0);
}

export async function searchNotes(query, limit = 10) {
  const terms = tokenize(query);
  if (!terms.length) return [];
  const dates = await listDates();
  const hits = [];
  for (const date of dates) {
    const text = await readNote(date);
    const lines = text.split(/\r?\n/).filter((l) => l.startsWith('- '));
    for (const line of lines) {
      const lower = line.toLowerCase();
      let score = 0;
      for (const t of terms) {
        let idx = 0;
        while ((idx = lower.indexOf(t, idx)) !== -1) {
          score += 1;
          idx += t.length;
        }
      }
      if (score > 0) hits.push({ date, line: line.slice(2), score });
    }
  }
  hits.sort((a, b) => b.score - a.score);
  return hits.slice(0, limit);
}

export async function recentNotes(days = 2, maxLines = 200) {
  const dates = (await listDates()).slice(0, days);
  const out = [];
  for (const date of dates) {
    const text = await readNote(date);
    for (const line of text.split(/\r?\n/)) {
      if (line.startsWith('- ')) out.push(`[${date}] ${line.slice(2)}`);
    }
  }
  return out.slice(-maxLines);
}
