// 书架删除归档：删除技能/HTML/文档时把文件收进 data/backups/shelf-* 并写清单，进入回收站统一管理与还原。
import path from 'node:path';
import crypto from 'node:crypto';
import { promises as fs } from 'node:fs';
import { DATA_DIR } from './config.js';

const KINDS = {
  'shelf-skill': { prefix: 'shelf-skill-', label: '删除技能书架条目' },
  'shelf-html': { prefix: 'shelf-html-', label: '删除 HTML 书架条目' },
  'shelf-word': { prefix: 'shelf-word-', label: '删除文档书架条目' },
  'shelf-old-skill': { prefix: 'shelf-old-skill-', label: '技能旧版备份（覆盖前）' },
  'shelf-old-html': { prefix: 'shelf-old-html-', label: 'HTML 旧版备份（覆盖前）' },
  'shelf-old-word': { prefix: 'shelf-old-word-', label: '文档旧版备份（覆盖前）' },
};

function backupsRoot() {
  return path.join(DATA_DIR, 'backups');
}

export function shelfBackupMeta(name) {
  const n = String(name || '');
  // 先匹配更长的旧版前缀，避免被基础前缀误判
  const order = ['shelf-old-skill', 'shelf-old-html', 'shelf-old-word', 'shelf-skill', 'shelf-html', 'shelf-word'];
  for (const kind of order) {
    const meta = KINDS[kind];
    if (meta && n.startsWith(meta.prefix)) return { kind, label: meta.label, restorable: true };
  }
  return null;
}

function safeRelPath(raw) {
  const s = String(raw || '').trim().replace(/\\/g, '/');
  if (!s || s.startsWith('/') || /^[A-Za-z]:/.test(s)) return '';
  const segs = s.split('/');
  if (segs.some((seg) => !seg || seg === '.' || seg === '..')) return '';
  return segs.join('/');
}

/** 创建一个书架删除归档目录；addFile 可在删除前逐个写入文件，finish 落 manifest.json。 */
export async function openShelfBackup(kind, extra = {}) {
  const meta = KINDS[kind];
  if (!meta) throw new Error(`未知书架归档类型: ${kind}`);
  const root = backupsRoot();
  await fs.mkdir(root, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const rand = crypto.randomBytes(3).toString('hex');
  const name = `${meta.prefix}${stamp}-${rand}`;
  const dir = path.join(root, name);
  const filesDir = path.join(dir, 'files');
  await fs.mkdir(filesDir, { recursive: true });
  const manifest = { createdAt: new Date().toISOString(), kind, items: [], ...extra };
  let seq = 0;
  return {
    name,
    dir,
    manifest,
    async addFile({ rel, src }) {
      const safe = safeRelPath(rel);
      if (!safe) throw new Error('文件相对路径非法');
      const storage = `${seq}-${crypto.randomBytes(3).toString('hex')}.dat`;
      seq += 1;
      await fs.copyFile(src, path.join(filesDir, storage));
      const item = { rel: safe, storage, bytes: (await fs.stat(path.join(filesDir, storage))).size };
      manifest.items.push(item);
      return item;
    },
    async finish() {
      if (!manifest.items.length) {
        await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
        return null;
      }
      await fs.writeFile(path.join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
      return { name, dir, manifest, backup: `backups/${name}` };
    },
  };
}

export async function restoreShelfBackup(dir, manifest) {
  const kind = String(manifest?.kind || '');
  const overwrite = kind.startsWith('shelf-old-');
  const baseKind = overwrite ? `shelf-${kind.slice('shelf-old-'.length)}` : kind;
  const items = Array.isArray(manifest?.items) ? manifest.items : [];
  let baseDir = '';
  if (baseKind === 'shelf-skill') {
    const shelf = await import('./skills/shelf.js');
    baseDir = path.resolve(shelf.shelfRoot());
  } else if (baseKind === 'shelf-html') {
    const kb = await import('./kbHtml.js');
    baseDir = path.resolve(kb.htmlKnowledgeDir());
  } else if (baseKind === 'shelf-word') {
    const kb = await import('./kbWord.js');
    baseDir = path.resolve(kb.wordShelfDir());
  } else {
    return { ok: false, error: '未知书架备份类型' };
  }
  const filesDir = path.resolve(dir, 'files');
  const rootLower = process.platform === 'win32' ? baseDir.toLowerCase() : baseDir;
  let restored = 0;
  let overwrote = 0;
  let skipped = 0;
  for (const item of items) {
    const rel = safeRelPath(item?.rel);
    if (!rel) continue;
    const dst = path.resolve(baseDir, ...rel.split('/'));
    const dstCheck = process.platform === 'win32' ? dst.toLowerCase() : dst;
    if (!dstCheck.startsWith(rootLower + path.sep)) continue;
    const storage = path.basename(String(item?.storage || ''));
    const src = path.resolve(filesDir, storage);
    if (!storage || !src.startsWith(filesDir + path.sep)) continue;
    const st = await fs.stat(src).catch(() => null);
    if (!st || !st.isFile()) continue;
    const exists = await fs.stat(dst).then((s) => s.isFile()).catch(() => false);
    if (exists && !overwrite) {
      skipped += 1;
      continue;
    }
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.copyFile(src, dst);
    if (exists) overwrote += 1;
    restored += 1;
  }
  if (baseKind === 'shelf-skill' && manifest.skillName && manifest.skillMeta) {
    const shelf = await import('./skills/shelf.js');
    const meta = await shelf.readShelfMeta();
    meta.skills ||= {};
    if (overwrite || !meta.skills[manifest.skillName]) {
      meta.skills[manifest.skillName] = manifest.skillMeta;
      await shelf.writeShelfMeta(meta);
    }
  }
  if (baseKind === 'shelf-html' && restored > 0) {
    try {
      const kb = await import('./kbHtml.js');
      kb.triggerShelfIndexRebuild?.('recycle-restore');
    } catch {
      // ignore
    }
  }
  return { files: restored, filesSkipped: skipped, filesOverwritten: overwrote };
}
