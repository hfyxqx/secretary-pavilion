import path from 'node:path';
import { promises as fs } from 'node:fs';
import { getConfig } from '../config.js';
import { atomicWrite, createLogger, ensureDir, readFileIfExists } from '../util.js';
import * as identity from '../identity.js';
import * as db from './db.js';
import * as store from './store.js';
import * as vec from './vec.js';
import { ensureVectorExtension } from './vecEnsure.js';
import * as vaultAdapters from '../vaultAdapters/index.js';

const log = createLogger('bootstrap');

export const KB_RULES = {
  '00-规则/_index.md': `# 知识库规则总目（权威层）

> 版本 v2 · 2026-12-20 · 本层由人维护；代理只读，不写入。

加载顺序：本文件 → 权限 → 触发 → 命名 → 分区规则 → synthesis-rules → retention。

- 权限.md：谁能写哪里
- 触发.md：事件 → 动作映射
- 命名.md：文件命名、frontmatter 与 Obsidian 写法规范
- 分区规则.md：每个主文件夹放什么、谁写、与邻居的边界
- synthesis-rules.md：派生层建页门槛
- retention.md：保留与归档（含会话归档门槛）

各分区 README 仅为指针（放什么 / 谁能写 / 完整规则在哪 / 关联哪份），不承载权威规则。
`,
  '00-规则/权限.md': `# 权限：谁能写哪里

| 位置 | 写入方 | 方式 |
|---|---|---|
| 20-对话/ | 代理（唯一网关 kbGateway） | 会话归档导出，自动 |
| 50-派生/Synthesis/ | 代理主题派生任务 | 自动，每轮限 2 页 |
| 10-素材/技能书架/ | 管理端 | 技能 zip 导入/删除，自动（删除前备份） |
| 40-知识/html书架/ | 代理（聊天入口拦截） | 单发 .html 附件自动入库；带标准 #sp-xl-md 载荷时同步抽出同名 .md 入索引；同名覆盖前备份 |
| 文本/ | 代理（聊天入口拦截） | 单发 Word/PDF 等文档附件自动入库，同名覆盖前备份 |
| 40-知识/智能体学习/ | 代理 / 人 | 学习记录笔记，手工或经确认写入 |
| 10-素材/ 30-背景/ 40-知识/ 60-文献（其余位置） | 人（Obsidian / 编辑器） | 手工沉淀；代理不直写 |
| 00-规则/ | 人 | 规则变更唯一入口 |
| 70-系统/ | 脚本 | 注册表/事件/日志/健康，可全量重建 |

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
| 客户端单发 .html 附件（无文字） | 不入会话、不调模型；存入 40-知识/html书架/（同名先备份）；内嵌 #sp-xl-md 时抽出同名 .md 并触发索引 |
| 客户端单发 Word/PDF 等文档附件（无文字） | 不入会话、不调模型；存入 文本/（同名先备份） |
| 每日 23:15 | 知识库六步维护 + 结构 lint（只报告） |
| 每日 08:30 | 健康巡检（只读，仅出报告） |
| 每周日 22:00 | 画像回顾（USER.md 候选） |
| 每 3 天 | 备份（SQLite + md）+ data 本地 Git 提交 |
`,
  '00-规则/命名.md': `# 命名与 frontmatter

## 20-对话 会话导出
- 文件名：YYYY-MM-DD-<会话id前8位>.md；日期是**导出日**，不是会话开始日；扁平存放，不建子目录。
- frontmatter 必填：uid、type: conversation、source: session、title、created、session_id、archived: true、exported_at。
- 正文首行：> 已整理：只保留用户消息与智能体正式回复（不含工具调用与原始数据）。
- 只保留用户消息和智能体正式回复；工具调用/工具结果、系统提醒、思考过程不入库；历史 JSON 包裹消息自动解包。
- 每条消息用 "## 🧑 用户 *(ISO 时间)*" 或 "## 🌙 智能体 *(ISO 时间)*"，消息之间用 --- 分隔。

## 50-派生 派生页
- 路径：Synthesis/<主题>.md；frontmatter：uid、type: derived、source: derived、sources（逗号分隔的源 uid）、needs_review。

## 40-知识/html书架 自动入库
- 文件名取 HTML 的 <title>（清洗非法字符）；没有 title 用附件原名；再没有用时间戳；扩展名 .html。
- 同名覆盖，覆盖前旧版备份到 40-知识/html书架/.backups/。
- 若 HTML 内嵌标准双版本载荷 <script type="application/json" id="sp-xl-md">（title + 双版本 markdown），同步抽出同名 .md（带 uid frontmatter，旧版先备份到 .backups/）并自动进入知识索引。

## 文本 自动入库
- 支持 .docx/.doc/.rtf/.wps/.pdf/.txt；文件名用附件原名（清洗非法字符），没有原名用时间戳。
- 同名覆盖，覆盖前旧版备份到 文本/.backups/。

## 通用约束
- 经网关写入的 md 必带 uid；注册表以文件内 uid 为准，不一致时按文件校正。
- 分区 README 只写四行指针，不写正文规则。

## Obsidian 写法（知识库笔记通用）
- 正文引用库内其他笔记用 wikilink：[[笔记名]] 或 [[目录/笔记名|显示文字]]（重命名时 Obsidian 会自动跟着改）；外部网址才用普通 Markdown 链接。
- 派生页正文提到来源素材时用 wikilink 连回；frontmatter 的 sources（源 uid）照旧保留。
- frontmatter 属性值含冒号、井号、引号等特殊字符时加引号（经网关写入会自动处理）；可按需加 tags（标签）、aliases（别名）。
- 强调结论或风险可用提示框：> [!note]、> [!warning] 标题；普通正文不必用。
`,
  '00-规则/分区规则.md': `# 分区规则（每个主文件夹放什么、谁写、与邻居的边界）

| 分区 | 放什么 | 自动生成 | 谁维护 | 边界 |
|---|---|---|---|---|
| 00-规则 | agent 必读的规矩 | 否 | 人 | 权威规则唯一处；分区 README 只做指针 |
| 10-素材 | 外部投递入口，先落这里再归置；技能书架/ 放 Skill 书架的 zip 技能包与元数据 | 否 | 人投放，人工确认后转正；技能书架/ 由管理端维护 | 未归置的原始素材；技能书架/ 不自动清理 |
| 20-对话 | 已归档会话的全量 md，扁平存放 | 是 | 代理会话整理 | 只放已归档；主会话/保护端不导出；不存 jsonl |
| 30-背景 | 关于「人」的档案（理解用户、他人、关系网） | 否 | 人 / 周日画像回顾 | 学习笔记先进 Inbox/，审后转正 |
| 40-知识 | 学科知识，成篇笔记；智能体学习/ 放用户让智能体学习后记录的知识；html书架/ 放 HTML 教学文件 | 否 | 人 / 人工确认后的代理提炼；智能体学习/ 由智能体记录；html书架/ 由代理自动入库 | 成篇、可独立阅读；碎片放 50-派生 |
| 文本 | Word/PDF 等文档书架文件（.docx/.doc/.rtf/.wps/.pdf/.txt） | 否 | 代理单发附件自动入库；人工可整理 | 文档原件；笔记与知识正文放 40-知识 |
| 50-派生 | 跨素材综合出的结论页，分子目录 | 是 | 代理主题派生 + 人工审 | Synthesis/ 跨素材；Memory/ 对话沉淀（预留） |
| 60-文献 | 论文提炼，概念层解析 | 否 | 人 / 代理提炼后人工确认 | 外部文献的二次加工，不搬原文 |
| 70-系统 | 注册表/事件/日志/健康/报告/空 Vectors | 是 | 脚本 | 一切可重建，永不作唯一数据源 |

一句话原则：会自动生长的目录（20、50、70）和需要人判断的目录（00、10、30、40、60）分开；前者删了能重建，后者是判断后的沉淀。
`,
  '00-规则/synthesis-rules.md': `# 派生层（50-派生）建页门槛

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
| 70-系统/Events | 长期保留，可重放 |
| 70-系统/Logs/components 与 llm | 滚动 90 天 |
| 70-系统/Logs/failed | 处理后清理 |
| 70-系统/Health | 滚动 180 天 |
| 70-系统/reports | 每轮一份，保留 |
| 向量索引（SQLite memory_index_*） | 派生物，可全量重建 |
| data/backups | 每 3 天全量，保留 5 份 |

## 会话归档门槛（tidy）
- 助理型（默认）：一次性普通会话闲置满 12 小时 → 归档；连续多天续聊的长期会话闲置满 7 天 → 归档；cron/subagent 闲置满 2 小时 → 归档；永不自动删除。
- 项目型（archive-30d）：普通会话闲置满 30 天 → 归档，不删除。
- 旧分档（legacy）：按 tokens×idle 分档，仅 allowDelete=true 时才会删除（先压缩进归档，可恢复）。
- 关闭（off）：不自动处理会话。
- 归档 = 导出 20-对话 + 标记结束，原文与索引保留、可搜可恢复；续聊收到新消息自动回到活跃。
- 永不处理：pinned、main 会话、保护键；cron/subagent 只归档不删。
`,
  '10-素材/README.md': `# 10-素材
- 放什么：外部投递入口，文件先落这里再归置；技能书架/ 放 Skill 书架的 zip 技能包与元数据
- 谁能写：人投放（归置经人工确认）；技能书架/ 由管理端导入/删除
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
- 放什么：学科知识，成篇笔记；智能体学习/ 放用户让智能体学习后记录的知识；html书架/ 放 HTML 教学文件（聊天里单发 .html 附件自动入库）
- 谁能写：人；代理提炼稿经人工确认后转入；智能体学习/ 可由智能体记录；html书架/ 由代理自动写入
- 完整规则：见 00-规则/分区规则.md
- 关联：00-规则/synthesis-rules.md（碎片综合到 50-派生）
`,
  '50-派生/README.md': `# 50-派生
- 放什么：跨素材综合出的结论页（Synthesis/）与对话沉淀（Memory/）
- 谁能写：代理主题派生任务；人工可审改
- 完整规则：见 00-规则/synthesis-rules.md
- 关联：00-规则/命名.md（sources 用源 uid）
`,
  '60-文献/README.md': `# 60-文献
- 放什么：论文提炼，概念层解析
- 谁能写：人 / 代理提炼后人工确认
- 完整规则：见 00-规则/分区规则.md
- 关联：00-规则/synthesis-rules.md
`,
  '70-系统/README.md': `# 70-系统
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

const LAYER_RENAME_ORDER = [
  ['50-文献', '60-文献'],
  ['45-派生', '50-派生'],
  ['90-系统', '70-系统'],
];
const LEGACY_LAYER_NAME_RE = /(45-派生|50-文献|90-系统|html知识点)/g;
const LAYER_NAME_MAP = { '45-派生': '50-派生', '50-文献': '60-文献', '90-系统': '70-系统', html知识点: 'html书架' };

function rewriteLegacyLayerNames(text) {
  return String(text ?? '').replace(LEGACY_LAYER_NAME_RE, (m) => LAYER_NAME_MAP[m]);
}

/** 目标目录已存在时递归合并；同名文件不覆盖，旧文件转到目标 .backups/ 留底。 */
async function mergeDirInto(src, dst) {
  await ensureDir(dst);
  const entries = await fs.readdir(src, { withFileTypes: true }).catch(() => []);
  for (const ent of entries) {
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    const dOk = await fs.stat(d).then(() => true).catch(() => false);
    if (!dOk) {
      try {
        await fs.rename(s, d);
      } catch {
        await fs.cp(s, d, { recursive: true });
        await fs.rm(s, { recursive: true, force: true });
      }
    } else if (ent.isDirectory()) {
      await mergeDirInto(s, d);
    } else {
      const backupDir = path.join(dst, '.backups');
      await ensureDir(backupDir);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      await fs.rename(s, path.join(backupDir, `migrated-${stamp}-${ent.name}`)).catch(() => {});
    }
  }
  await fs.rm(src, { recursive: true, force: true }).catch(() => {});
}

/**
 * 旧版一级目录编号迁移（幂等）：45-派生→50-派生、50-文献→60-文献、90-系统→70-系统，
 * 并同步规则/README、注册表路径与 Obsidian 附件目录配置里的层名。
 */
export async function migrateLegacyVaultLayout(vaultDir) {
  const renamed = [];
  for (const [from, to] of LAYER_RENAME_ORDER) {
    const src = path.join(vaultDir, from);
    const dst = path.join(vaultDir, to);
    const srcOk = await fs.stat(src).then((st) => st.isDirectory()).catch(() => false);
    if (!srcOk) continue;
    const dstOk = await fs.stat(dst).then(() => true).catch(() => false);
    if (dstOk) continue;
    try {
      await fs.rename(src, dst);
    } catch {
      await fs.cp(src, dst, { recursive: true });
      await fs.rm(src, { recursive: true, force: true });
    }
    renamed.push(`${from}→${to}`);
  }
  const oldHtmlDir = path.join(vaultDir, '40-知识', 'html知识点');
  const newHtmlDir = path.join(vaultDir, '40-知识', 'html书架');
  const oldHtmlOk = await fs.stat(oldHtmlDir).then((st) => st.isDirectory()).catch(() => false);
  if (oldHtmlOk) {
    const newHtmlOk = await fs.stat(newHtmlDir).then(() => true).catch(() => false);
    if (!newHtmlOk) {
      try {
        await fs.rename(oldHtmlDir, newHtmlDir);
      } catch {
        await fs.cp(oldHtmlDir, newHtmlDir, { recursive: true });
        await fs.rm(oldHtmlDir, { recursive: true, force: true });
      }
    } else {
      await mergeDirInto(oldHtmlDir, newHtmlDir);
    }
    renamed.push('40-知识/html知识点→40-知识/html书架');
  }
  const touched = [];
  const rewriteFile = async (rel, fn) => {
    const full = path.join(vaultDir, rel);
    const text = await readFileIfExists(full).catch(() => null);
    if (text === null) return;
    const next = fn(text);
    if (next === null || next === text) return;
    await atomicWrite(full, next);
    touched.push(rel.replace(/\\/g, '/'));
  };
  const ruleDir = path.join(vaultDir, '00-规则');
  const ruleFiles = await fs.readdir(ruleDir).catch(() => []);
  for (const name of ruleFiles) {
    if (name.toLowerCase().endsWith('.md')) await rewriteFile(path.join('00-规则', name), rewriteLegacyLayerNames);
  }
  for (const layer of store.KB_LAYERS) {
    await rewriteFile(path.join(layer, 'README.md'), rewriteLegacyLayerNames);
  }
  await rewriteFile(path.join('70-系统', 'Registry', 'objects.jsonl'), (text) => {
    let changed = false;
    const lines = text.split(/\r?\n/).map((line) => {
      if (!line.trim()) return line;
      try {
        const obj = JSON.parse(line);
        if (obj && typeof obj.path === 'string') {
          const next = rewriteLegacyLayerNames(obj.path);
          if (next !== obj.path) {
            obj.path = next;
            changed = true;
            return JSON.stringify(obj);
          }
        }
      } catch {
        // 坏行原样保留
      }
      return line;
    });
    return changed ? `${lines.join('\n')}${text.endsWith('\n') ? '\n' : ''}` : null;
  });
  await rewriteFile(path.join('.obsidian', 'app.json'), (text) => {
    try {
      const cfg = JSON.parse(text);
      if (cfg && typeof cfg.attachmentFolderPath === 'string') {
        const next = rewriteLegacyLayerNames(cfg.attachmentFolderPath);
        if (next !== cfg.attachmentFolderPath) {
          cfg.attachmentFolderPath = next;
          return `${JSON.stringify(cfg, null, 2)}\n`;
        }
      }
    } catch {
      // ignore
    }
    return null;
  });
  if (renamed.length || touched.length) {
    log.info(`知识库目录编号迁移：${renamed.join('、') || '无重命名'}；同步引用 ${touched.length} 处`);
  }
  return { renamed, touched };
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
  await migrateLegacyVaultLayout(vaultDir);
  for (const layer of store.KB_LAYERS) await ensureDir(path.join(vaultDir, layer));
  // 分区子目录（30 的 Inbox、50 的 Synthesis/Memory，以及技能书架 / 智能体学习 / html书架 / 文本）
  await ensureDir(path.join(vaultDir, '30-背景', 'Inbox'));
  await ensureDir(path.join(vaultDir, '50-派生', 'Synthesis'));
  await ensureDir(path.join(vaultDir, '50-派生', 'Memory'));
  await ensureDir(path.join(vaultDir, '10-素材', '技能书架'));
  await ensureDir(path.join(vaultDir, '40-知识', '智能体学习'));
  await ensureDir(path.join(vaultDir, '40-知识', 'html书架'));
  await ensureDir(path.join(vaultDir, '文本'));
  const systemDir = path.join(vaultDir, '70-系统');
  const systemSubdirs = ['Registry', 'Events', 'Health', 'Logs/components', 'Logs/llm', 'Logs/failed', 'Vectors', 'reports'];
  for (const sub of systemSubdirs) await ensureDir(path.join(systemDir, sub));
  for (const [rel, content] of Object.entries(KB_RULES)) {
    await ensureFile(path.join(vaultDir, rel), content);
  }
  try {
    await vaultAdapters.initActiveVault(vaultAdapters.adapterContext({ vaultDir }));
  } catch (e) {
    log.warn('知识库编辑器预设初始化失败（不影响骨架）:', e.message);
  }

  const dbState = await db.open();
  if (dbState.ready) {
    await vec.init(Number(getConfig().consciousness?.embedding?.dims) || 1024);
    // 向量扩展缺失时后台自动准备（不阻塞启动；失败 24h 内不重试，期间继续内置余弦回退）
    void ensureVectorExtension().catch(() => {});
  }
  if (dbState.ready) {
    // 旧版会话导出照抄了 SQLite 原文；启动时幂等重写为「只保留用户消息与智能体正式回复」
    void import('./kbGateway.js')
      .then((gw) => gw.rebuildConversationExports())
      .catch((e) => log.warn('会话导出整理失败（不影响启动）:', e.message));
  }
  log.info(
    `意识骨架就绪 root=${root} vault=${vaultDir} db=${dbState.ready ? `ready(${vec.vectorBackend()})` : `unavailable(${dbState.reason})`}`,
  );
  return { root, vault: vaultDir, db: dbState, vector: vec.vectorBackend() };
}
