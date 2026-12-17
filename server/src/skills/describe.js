import path from 'node:path';
import { DATA_DIR, getConfig } from '../config.js';
import { atomicWrite, readFileIfExists, sha256 } from '../util.js';
import { callUpstreamOnce } from '../upstream.js';

const CACHE_FILE = () => path.join(DATA_DIR, 'skills-zh-cache.json');

export function hasCjk(text) {
  return /[\u3400-\u9fff]/.test(String(text || ''));
}

export function cleanDescription(text) {
  return String(text || '')
    .replace(/^['"]|['"]$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function unquote(value) {
  const v = String(value || '').trim();
  if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) {
    return v.slice(1, -1).replace(/\\n/g, '\n').replace(/\\"/g, '"');
  }
  return v;
}

/** 解析 SKILL.md 的 YAML frontmatter 子集（标量、引号、| / > 块）。只取顶层字段。 */
export function parseFrontmatter(text) {
  const raw = String(text || '').replace(/^\uFEFF/, '');
  const lines = raw.split(/\r?\n/);
  if (lines[0]?.trim() !== '---') return { fields: {}, body: raw };
  let end = -1;
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i].trim() === '---') {
      end = i;
      break;
    }
  }
  if (end < 0) return { fields: {}, body: raw };
  const fields = {};
  const fm = lines.slice(1, end);
  for (let i = 0; i < fm.length; i += 1) {
    const m = /^([A-Za-z_][\w-]*):\s*(.*)$/.exec(fm[i]);
    if (!m) continue;
    const key = m[1];
    const rest = m[2].trim();
    if (/^[|>][+-]?\d*$/.test(rest)) {
      const folded = rest.startsWith('>');
      const block = [];
      let j = i + 1;
      for (; j < fm.length; j += 1) {
        const line = fm[j];
        if (line.trim() === '' || /^\s/.test(line)) block.push(line);
        else break;
      }
      const indents = block.filter((l) => l.trim()).map((l) => /^\s*/.exec(l)[0].length);
      const cut = indents.length ? Math.min(...indents) : 0;
      const stripped = block.map((l) => l.slice(Math.min(cut, l.length)));
      fields[key] = (folded ? stripped.join(' ').replace(/\s+/g, ' ') : stripped.join('\n')).trim();
      i = j - 1;
      continue;
    }
    if (rest === '') {
      fields[key] = '';
      continue;
    }
    let value = rest;
    // 无引号的多行续行（少量 skill 会这样写）
    if (!/^['"]/.test(value)) {
      let j = i + 1;
      for (; j < fm.length; j += 1) {
        if (fm[j].trim() === '') continue;
        if (/^\s/.test(fm[j])) value += ` ${fm[j].trim()}`;
        else break;
      }
      i = j - 1;
    }
    fields[key] = unquote(value);
  }
  return { fields, body: lines.slice(end + 1).join('\n') };
}

export function parseSkillMd(text) {
  return parseFrontmatter(text);
}

async function readCache() {
  const text = await readFileIfExists(CACHE_FILE());
  if (!text) return { version: 1, entries: {} };
  try {
    const parsed = JSON.parse(text);
    return { version: 1, entries: parsed && typeof parsed.entries === 'object' ? parsed.entries : {} };
  } catch {
    return { version: 1, entries: {} };
  }
}

async function translateBatch(items) {
  const cfg = getConfig();
  if (!cfg.upstream?.baseUrl || !items.length) return {};
  const messages = [
    {
      role: 'system',
      content:
        '你是翻译器。把每个技能描述翻译成一句简体中文（不超过 60 字），保留专有名词与命令名。只输出一个 JSON 对象，键是给定的 id，值是对应的中文描述；不要解释，不要代码围栏。',
    },
    {
      role: 'user',
      content: JSON.stringify(items.map((it) => ({ id: it.key, text: String(it.text).slice(0, 600) }))),
    },
  ];
  try {
    const reply = await callUpstreamOnce(messages, {
      maxTokens: Math.min(2048, 200 + items.length * 140),
      timeoutMs: 30000,
    });
    const cleaned = String(reply || '')
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/```\s*$/i, '')
      .trim();
    const start = cleaned.indexOf('{');
    const end = cleaned.lastIndexOf('}');
    if (start < 0 || end <= start) return {};
    const parsed = JSON.parse(cleaned.slice(start, end + 1));
    const out = {};
    for (const it of items) {
      const v = parsed?.[it.key];
      if (typeof v === 'string' && v.trim()) out[it.key] = cleanDescription(v).slice(0, 160);
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * 给技能清单补中文描述：description_zh > 自带中文 > 缓存 > 模型批量翻译 > 原文兜底。
 * entries: [{ key, description, descriptionZh }]
 * 返回 Map<key, { zh, original, translated }>
 */
export async function resolveChineseDescriptions(entries) {
  const result = new Map();
  const cache = await readCache();
  let cacheDirty = false;
  const pending = [];

  for (const ent of entries) {
    const original = cleanDescription(ent.description).slice(0, 800);
    const explicit = cleanDescription(ent.descriptionZh).slice(0, 800);
    if (explicit) {
      result.set(ent.key, { zh: explicit, original, translated: false });
      continue;
    }
    if (!original) {
      result.set(ent.key, { zh: '', original: '', translated: false });
      continue;
    }
    if (hasCjk(original)) {
      result.set(ent.key, { zh: original, original, translated: false });
      continue;
    }
    const cached = cache.entries[sha256(original)];
    if (typeof cached === 'string' && cached.trim()) {
      result.set(ent.key, { zh: cached, original, translated: true });
      continue;
    }
    pending.push({ key: ent.key, text: original, original });
  }

  if (pending.length) {
    const translated = await translateBatch(pending);
    for (const it of pending) {
      const zh = translated[it.key];
      if (zh) {
        cache.entries[sha256(it.original)] = zh;
        cacheDirty = true;
        result.set(it.key, { zh, original: it.original, translated: true });
      } else {
        result.set(it.key, { zh: it.original, original: it.original, translated: false });
      }
    }
  }
  if (cacheDirty) await atomicWrite(CACHE_FILE(), `${JSON.stringify(cache, null, 2)}\n`).catch(() => {});
  return result;
}
