import path from 'node:path';
import { getConfig } from '../config.js';
import { atomicWrite, createLogger, ensureDir, readFileIfExists } from '../util.js';
import * as identity from '../identity.js';
import * as db from './db.js';
import * as store from './store.js';
import * as vec from './vec.js';
import { ensureVectorExtension } from './vecEnsure.js';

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

const KB_RULES = {
  '00-规则/_index.md': `# 知识库规则总目（权威层）

> 版本 v1 · 2026-12-11 · 本层由人维护；代理只读，不写入。

加载顺序：本文件 → 权限 → 触发 → 命名 → 分区规则 → synthesis-rules → retention。

- 权限.md：谁能写哪里
- 触发.md：事件 → 动作映射
- 命名.md：文件命名与 frontmatter 规范
- 分区规则.md：每个主文件夹放什么、谁写、与邻居的边界
- synthesis-rules.md：派生层建页门槛
- retention.md：保留与归档（含会话归档门槛）

各分区 README 仅为指针（放什么 / 谁能写 / 完整规则在哪 / 关联哪份），不承载权威规则。
`,
  '00-规则/权限.md': `# 权限：谁能写哪里

| 位置 | 写入方 | 方式 |
|---|---|---|
| 20-对话/ | 代理（唯一网关 kbGateway） | 会话归档导出，自动 |
| 45-派生/Synthesis/ | 代理主题派生任务 | 自动，每轮限 2 页 |
| 10-素材/ 30-背景/ 40-知识/ 50-文献 | 人（Obsidian / 编辑器） | 手工沉淀；代理不直写 |
| 00-规则/ | 人 | 规则变更唯一入口 |
| 90-系统/ | 脚本 | 注册表/事件/日志/健康，可全量重建 |

代理对非授权位置只读。删除、移动、重命名需明确同意；会话删除先压缩进归档（可恢复），文件删除走回收站。
跨区（桌面、其他盘）写入需一次性授权。
`,
  '00-规则/触发.md': `# 触发：事件 → 动作

| 事件 | 动作 |
|---|---|
| 会话达归档/闲置判定（23:00 tidy） | 导出 20-对话 + 写归档（archived），原文保留 |
| 会话达删除判定（低 token + 闲置） | 压档（reason=deleted）后移除原文，可恢复 |
| 外部删除 20-对话 md | 注册表发现缺失 → 会话压档删除 |
| 归档会话缺 md 且从未导出 | 补漏导出 |
| md 只剩 frontmatter | 删除（prune） |
| 索引块指向已删会话 | 去尸 + 清孤儿向量 |
| 每日 23:15 | 知识库六步维护 + 结构 lint（只报告） |
| 每日 08:30 | 健康巡检（只读，仅出报告） |
| 每周日 22:00 | 画像回顾（USER.md 候选） |
| 每 3 天 | 备份（SQLite + md）+ data 本地 Git 提交 |
`,
  '00-规则/命名.md': `# 命名与 frontmatter

## 20-对话 会话导出
- 文件名：YYYY-MM-DD-<会话id前8位>.md；日期是**导出日**，不是会话开始日；扁平存放，不建子目录。
- frontmatter 必填：uid、type: conversation、source: session、title、created、session_id、archived: true、exported_at。
- 正文首行：> 原始存档：代理会话 SQLite（完整原文，未加工）。
- 每条消息用 "## 🧑 用户 *(ISO 时间)*" 或 "## 🌙 智能体 *(ISO 时间)*"，消息之间用 --- 分隔。

## 45-派生 派生页
- 路径：Synthesis/<主题>.md；frontmatter：uid、type: derived、source: derived、sources（逗号分隔的源 uid）、needs_review。

## 通用约束
- 经网关写入的 md 必带 uid；注册表以文件内 uid 为准，不一致时按文件校正。
- 分区 README 只写四行指针，不写正文规则。
`,
  '00-规则/分区规则.md': `# 分区规则（每个主文件夹放什么、谁写、与邻居的边界）

| 分区 | 放什么 | 自动生成 | 谁维护 | 边界 |
|---|---|---|---|---|
| 00-规则 | agent 必读的规矩 | 否 | 人 | 权威规则唯一处；分区 README 只做指针 |
| 10-素材 | 外部投递入口，先落这里再归置 | 否 | 人投放，人工确认后转正 | 未归置的原始素材；不自动清理 |
| 20-对话 | 已归档会话的全量 md，扁平存放 | 是 | 代理会话整理 | 只放已归档；主会话/保护端不导出；不存 jsonl |
| 30-背景 | 关于「人」的档案（理解用户、他人、关系网） | 否 | 人 / 周日画像回顾 | 学习笔记先进 Inbox/，审后转正 |
| 40-知识 | 学科知识，成篇笔记 | 否 | 人 / 人工确认后的代理提炼 | 成篇、可独立阅读；碎片放 45-派生 |
| 45-派生 | 跨素材综合出的结论页，分子目录 | 是 | 代理主题派生 + 人工审 | Synthesis/ 跨素材；Memory/ 对话沉淀（预留） |
| 50-文献 | 论文提炼，概念层解析 | 否 | 人 / 代理提炼后人工确认 | 外部文献的二次加工，不搬原文 |
| 90-系统 | 注册表/事件/日志/健康/报告/空 Vectors | 是 | 脚本 | 一切可重建，永不作唯一数据源 |

一句话原则：会自动生长的目录（20、45、90）和需要人判断的目录（00、10、30、40、50）分开；前者删了能重建，后者是判断后的沉淀。
`,
  '00-规则/synthesis-rules.md': `# 派生层（45-派生）建页门槛

1. 每页至少 2 个来源；sources 填源文件 uid，逗号分隔；来源不可解析则不建页。
2. 每轮最多 2 页（配置 knowledge.themesPerRun 控制）。
3. needs_review: true 超过 30 天 → 健康巡检提示。
4. 被证伪不删除：追加「已过时」并下调 confidence，保留演进痕迹。
5. 子目录分工：Synthesis/ 跨素材综合；Memory/ 预留对话沉淀结论。
`,
  '00-规则/retention.md': `# 保留与归档

| 内容 | 保留 |
|---|---|
| 20-对话 | 全量，不衰减 |
| 90-系统/Events | 长期保留，可重放 |
| 90-系统/Logs/components 与 llm | 滚动 90 天 |
| 90-系统/Logs/failed | 处理后清理 |
| 90-系统/Health | 滚动 180 天 |
| 90-系统/reports | 每轮一份，保留 |
| 向量索引（SQLite memory_index_*） | 派生物，可全量重建 |
| data/backups | 每 3 天全量，保留 5 份 |

## 会话归档门槛（tidy）
- 伙伴型（默认）：一次性普通会话闲置满 6 小时 → 归档；连续多天续聊的长期会话闲置满 7 天 → 归档；cron/subagent 闲置满 2 小时 → 归档；永不自动删除。
- 项目型（archive-30d）：普通会话闲置满 30 天 → 归档，不删除。
- 旧分档（legacy）：按 tokens×idle 分档，仅 allowDelete=true 时才会删除（先压缩进归档，可恢复）。
- 关闭（off）：不自动处理会话。
- 归档 = 导出 20-对话 + 标记结束，原文与索引保留、可搜可恢复；续聊收到新消息自动回到活跃。
- 永不处理：pinned、main 会话、保护键；cron/subagent 只归档不删。
`,
  '10-素材/README.md': `# 10-素材
- 放什么：外部投递入口，文件先落这里再归置
- 谁能写：人投放；归置经人工确认
- 完整规则：见 00-规则/分区规则.md
- 关联：00-规则/权限.md
`,
  '20-对话/README.md': `# 20-对话
- 放什么：已归档会话的全量 md（扁平存放）
- 谁能写：代理自动导出（唯一网关）
- 完整规则：见 00-规则/命名.md 与 00-规则/分区规则.md
- 关联：00-规则/retention.md（归档门槛）
`,
  '30-背景/README.md': `# 30-背景
- 放什么：关于「人」的档案（理解用户、他人、关系网）
- 谁能写：人 / 周日画像回顾；学习笔记先进 Inbox/
- 完整规则：见 00-规则/分区规则.md
- 关联：00-规则/触发.md（画像回顾）
`,
  '40-知识/README.md': `# 40-知识
- 放什么：学科知识，成篇笔记
- 谁能写：人；代理提炼稿经人工确认后转入
- 完整规则：见 00-规则/分区规则.md
- 关联：00-规则/synthesis-rules.md（碎片综合到 45-派生）
`,
  '45-派生/README.md': `# 45-派生
- 放什么：跨素材综合出的结论页（Synthesis/）与对话沉淀（Memory/）
- 谁能写：代理主题派生任务；人工可审改
- 完整规则：见 00-规则/synthesis-rules.md
- 关联：00-规则/命名.md（sources 用源 uid）
`,
  '50-文献/README.md': `# 50-文献
- 放什么：论文提炼，概念层解析
- 谁能写：人 / 代理提炼后人工确认
- 完整规则：见 00-规则/分区规则.md
- 关联：00-规则/synthesis-rules.md
`,
  '90-系统/README.md': `# 90-系统
- 放什么：Registry / Events / Logs / Health / reports / Vectors（空目录）
- 谁能写：脚本自动；人工只读
- 完整规则：见 00-规则/分区规则.md
- 关联：本目录可全量重建；Vectors/ 为空不代表没建索引，索引在 SQLite memory_index_*
`,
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
  // 分区子目录（清单：30 的 Inbox、45 的 Synthesis/Memory）
  await ensureDir(path.join(vaultDir, '30-背景', 'Inbox'));
  await ensureDir(path.join(vaultDir, '45-派生', 'Synthesis'));
  await ensureDir(path.join(vaultDir, '45-派生', 'Memory'));
  const systemDir = path.join(vaultDir, '90-系统');
  const systemSubdirs = ['Registry', 'Events', 'Health', 'Logs/components', 'Logs/llm', 'Logs/failed', 'Vectors', 'reports'];
  for (const sub of systemSubdirs) await ensureDir(path.join(systemDir, sub));
  for (const [rel, content] of Object.entries(KB_RULES)) {
    await ensureFile(path.join(vaultDir, rel), content);
  }
  const obsidianDir = path.join(vaultDir, '.obsidian');
  await ensureDir(obsidianDir);
  for (const [name, content] of Object.entries(OBSIDIAN_FILES)) {
    await ensureFile(path.join(obsidianDir, name), `${JSON.stringify(content, null, 2)}\n`);
  }

  const dbState = await db.open();
  if (dbState.ready) {
    await vec.init(Number(getConfig().consciousness?.embedding?.dims) || 1024);
    // 向量扩展缺失时后台自动准备（不阻塞启动；失败 24h 内不重试，期间继续内置余弦回退）
    void ensureVectorExtension().catch(() => {});
  }
  log.info(
    `意识骨架就绪 root=${root} vault=${vaultDir} db=${dbState.ready ? `ready(${vec.vectorBackend()})` : `unavailable(${dbState.reason})`}`,
  );
  return { root, vault: vaultDir, db: dbState, vector: vec.vectorBackend() };
}
