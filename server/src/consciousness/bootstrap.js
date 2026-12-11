import path from 'node:path';
import { getConfig } from '../config.js';
import { atomicWrite, createLogger, ensureDir, readFileIfExists } from '../util.js';
import * as identity from '../identity.js';
import * as db from './db.js';
import * as store from './store.js';
import * as vec from './vec.js';

const log = createLogger('bootstrap');

const OBSIDIAN_FILES = {
  'app.json': {
    alwaysUpdateLinks: true,
    newLinkFormat: 'shortest',
    useMarkdownLinks: false,
    attachmentFolderPath: '90-系统/Attachments',
  },
  'appearance.json': {},
  'core-plugins.json': {
    'file-explorer': true,
    'global-search': true,
    'switcher': true,
    graph: true,
    backlink: true,
    'outgoing-link': true,
    'tag-pane': true,
    'page-preview': true,
    'note-composer': true,
    'command-palette': true,
    bookmarks: true,
    outline: true,
    'word-count': true,
    'file-recovery': false,
  },
  'workspace.json': {},
};

async function ensureFile(file, content) {
  if ((await readFileIfExists(file)) !== null) return false;
  await atomicWrite(file, content);
  return true;
}

export async function ensureSkeleton() {
  const root = store.consciousnessRoot();
  await ensureDir(root);
  await identity.ensureIdentity();

  const dirs = [
    'memory',
    'memory/dreaming/light',
    'memory/dreaming/rem',
    'memory/dreaming/deep',
    '.dreams/session-corpus',
    'projects',
    'skills',
    'tools',
    'notes',
    'cron',
  ];
  for (const d of dirs) await ensureDir(path.join(root, d));

  await ensureFile(path.join(root, 'HEARTBEAT.md'), '');
  await ensureFile(path.join(root, 'cron', 'jobs.json'), `${JSON.stringify({ jobs: [] }, null, 2)}\n`);
  await ensureFile(path.join(root, 'channels.json'), '{}\n');
  await ensureFile(path.join(root, 'mcp.json'), '{}\n');

  const vaultDir = store.vaultRoot();
  await ensureDir(vaultDir);
  for (const layer of store.KB_LAYERS) await ensureDir(path.join(vaultDir, layer));
  const systemDir = path.join(vaultDir, '90-系统');
  const systemSubdirs = ['Registry', 'Events', 'Health', 'Logs/components', 'Logs/llm', 'Logs/failed'];
  for (const sub of systemSubdirs) await ensureDir(path.join(systemDir, sub));
  const obsidianDir = path.join(vaultDir, '.obsidian');
  await ensureDir(obsidianDir);
  for (const [name, content] of Object.entries(OBSIDIAN_FILES)) {
    await ensureFile(path.join(obsidianDir, name), `${JSON.stringify(content, null, 2)}\n`);
  }

  const dbState = await db.open();
  if (dbState.ready) {
    await vec.init(Number(getConfig().consciousness?.embedding?.dims) || 1024);
  }
  log.info(
    `意识骨架就绪 root=${root} vault=${vaultDir} db=${dbState.ready ? `ready(${vec.vectorBackend()})` : `unavailable(${dbState.reason})`}`,
  );
  return { root, vault: vaultDir, db: dbState, vector: vec.vectorBackend() };
}
