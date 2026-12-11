import path from 'node:path';
import { promises as fs } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { DATA_DIR, getConfig } from '../config.js';
import { atomicWrite, createLogger, ensureDir } from '../util.js';
import * as db from './db.js';
import * as index from './indexRebuild.js';
import * as store from './store.js';

const log = createLogger('consciousness:backup');

function stamp() {
  return new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
}

async function copyMdTree(src, dst) {
  let count = 0;
  async function walk(dir, outDir) {
    let entries = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    await ensureDir(outDir);
    for (const ent of entries) {
      if (ent.name === '.git' || ent.name === '.obsidian' || ent.name === 'node_modules') continue;
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(full, path.join(outDir, ent.name));
      } else if (ent.isFile() && ent.name.endsWith('.md')) {
        await fs.copyFile(full, path.join(outDir, ent.name));
        count += 1;
      }
    }
  }
  await walk(src, dst);
  return count;
}

async function gitVersionMd() {
  const dataDir = DATA_DIR;
  try {
    const gitDir = path.join(dataDir, '.git');
    let initialized = true;
    try {
      await fs.access(gitDir);
    } catch {
      initialized = false;
    }
    if (!initialized) {
      const init = spawnSync('git', ['-C', dataDir, 'init', '-q'], { stdio: 'ignore' });
      if (init.status !== 0) return { ok: false, error: 'git init 失败' };
      await writeGitignore(dataDir);
    }
    spawnSync('git', ['-C', dataDir, 'add', '-A'], { stdio: 'ignore' });
    const commit = spawnSync(
      'git',
      ['-C', dataDir, '-c', 'user.name=secretary-pavilion', '-c', 'user.email=local@s-p', 'commit', '-q', '-m', `backup ${stamp()}`],
      { stdio: 'ignore' },
    );
    return { ok: commit.status === 0, status: commit.status };
  } catch (e) {
    return { ok: false, error: e.message };
  }
}

async function writeGitignore(dataDir) {
  const file = path.join(dataDir, '.gitignore');
  const lines = [
    '# 备份与运行态不入版本（清单 6.4：索引/日志 gitignore，md 进版本）',
    'state/',
    'backups/',
    'obsidian/',
    'run/',
    'tsnet/',
    'sessions/',
    'prompts/',
    'registry.json',
    'access.json',
    'pending.json',
    'setup.json',
    '',
  ].join('\n');
  await fs.writeFile(file, lines, 'utf8');
}

/**
 * 清单 6.4 备份：每 3 天全量（SQLite 全量原文 + md）；索引删改前元数据导出由 rebuild 负责。
 */
export async function backupNow({ reason = 'scheduled' } = {}) {
  if (!db.isReady()) return { skipped: 'db-unavailable' };
  const backupsRoot = path.join(DATA_DIR, 'backups');
  const baseStamp = stamp();
  let dir = path.join(backupsRoot, baseStamp);
  for (let i = 2; ; i += 1) {
    let exists = true;
    try {
      await fs.access(dir);
    } catch {
      exists = false;
    }
    if (!exists) break;
    dir = path.join(backupsRoot, `${baseStamp}-${i}`);
  }
  await ensureDir(dir);

  const sqlitePath = path.join(dir, 'consciousness.sqlite');
  db.getDb().exec(`VACUUM INTO '${sqlitePath.replace(/'/g, "''").replace(/\\/g, '/')}'`);

  const consciousnessCount = await copyMdTree(store.consciousnessRoot(), path.join(dir, 'consciousness'));
  const wikiCount = await copyMdTree(store.vaultRoot(), path.join(dir, 'wiki'));

  await atomicWrite(
    path.join(dir, 'index-meta.json'),
    JSON.stringify(
      {
        takenAt: new Date().toISOString(),
        reason,
        scopeHash: index.scopeHash(),
        meta: index.readMeta(),
        counts: index.verifyCounts(),
      },
      null,
      2,
    ),
  );

  // 保留最近 N 份
  const keep = Math.max(1, Number(getConfig().consciousness?.backup?.keep) || 5);
  const dirs = (await fs.readdir(backupsRoot).catch(() => []))
    .filter((d) => /^\d{4}-\d{2}-\d{2}[-T]/.test(d))
    .sort();
  const removed = [];
  for (const old of dirs.slice(0, Math.max(0, dirs.length - keep))) {
    await fs.rm(path.join(backupsRoot, old), { recursive: true, force: true });
    removed.push(old);
  }

  const git = await gitVersionMd();
  log.info(`备份完成 ${dir} md=${consciousnessCount}+${wikiCount} git=${git.ok ? 'ok' : 'skip'}`);
  return {
    ok: true,
    path: dir,
    sqlite: sqlitePath,
    mdFiles: consciousnessCount + wikiCount,
    removedBackups: removed,
    git,
  };
}
