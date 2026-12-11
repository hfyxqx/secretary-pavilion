# 秘书阁 · Secretary Pavilion

一个智能体意识，在手机和电脑两端同步使用。做法：在模型 API 中间放一个「代理」，两端的模型端点都指向它。代理把没有智能的基座模型变成「智能体的大脑」——**默认自带一整套意识机制**（人格文档、每日记忆、项目档案、知识库、夜间整理回路），会话、记忆、身份、工具路由全部由代理掌管。

意识采用双层结构：**SQLite 是权威层，Obsidian 知识库是镜像层**，夜间任务维持两边同步——与 OpenClaw 的机制同构，但完全自持、无需外部 App。

## 结构

```
根目录
├── server/      代理服务（零依赖，Node.js ≥ 24 + node:sqlite，ESM）
├── desktop/     Electron 独立管理端（配置 / 测试 / 管理，不跳浏览器）
├── scripts/     启动与工具链：mock、迁移、独立 Obsidian、收尾改名
├── docs/        协议（PROTOCOL.md）、设计文档与历史归档
├── tools/       构建产物与便携工具（tsnet、独立 Obsidian 副本；不入库）
└── data/        运行时数据（意识根、知识库 vault、状态库、会话、提示词；不入库）
```

## 快速开始

### 一键启动（推荐）

双击桌面快捷方式「秘书阁」（或仓库根目录 `start-all.bat`）：

- 启动：代理（18787）→ 管理端窗口；首次打开进入分步引导（接入模型 → 确认意识 → 连设备 → 保存自我介绍 → 收手 → 第二台设备 → 远程访问）
- 已运行的服务会自动跳过，不会重复启动；开发调试需要 mock 时用 `start-all.bat --with-mock`
- 日志写入 `logs/`；停止全部服务运行 `stop-all.bat`
- 首次使用若管理端依赖缺失会自动安装（npmmirror 镜像）

### 手动启动（本地闭环，无需真实模型与真实双端）

```bash
# 1. 启动 mock 上游（OpenAI 兼容、规则化）
node scripts/mock-upstream.js

# 2. 启动代理（默认 http://127.0.0.1:18787）
node server/src/server.js

# 3. 启动一个模拟端（长轮询领取工具调用）
node scripts/mock-end.js --end desktop

# 4. 用 CLI 客户端模拟 OpenAI 客户端对话（口令见 server/config.json 的 authToken）
node scripts/chat.js --message "你好"
node scripts/chat.js --message "run:desktop 帮我回声"
node scripts/chat.js --message "run:desktop 流式测试" --stream
```

mock 上游触发词：`run:desktop`、`run:phone`、`run:both`。

### 独立知识库（Obsidian，与系统实例隔离）

```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup-obsidian.ps1   # 复制应用副本 + 生成独立档案
scripts\open-vault.bat                                                # 打开 data\wiki
```

- 应用副本在 `tools\obsidian\`，独立配置档案在 `data\obsidian\User\`（启动器重定向 USERPROFILE/APPDATA/TEMP）
- 不读写系统 `%APPDATA%\obsidian`，不登记、不触碰你已有的 vault，可与系统 Obsidian 同时运行
- Obsidian 升级：用新版来源重跑 `setup-obsidian.ps1 -Force`

## 管理端（Electron）

```bash
cd desktop
npm install
npm run dev
```

页面：连接、概览、配置、端与工具、会话、意识机制（人格/记忆/项目/知识库/同步回路）、提示词（截取记录/统一稿）、测试台（流式对话 + 工具事件时间线）。

## 接真实模型

编辑 `server/config.json`（首次保存配置时自动生成），或在管理端「配置」页填写：

```json
{
  "upstream": {
    "baseUrl": "https://api.deepseek.com/v1",
    "model": "deepseek-chat",
    "apiKeyEnv": "UPSTREAM_API_KEY"
  }
}
```

API Key 建议走环境变量（`UPSTREAM_API_KEY`），也可在配置页直接填写。

## 远程访问（出门也能用）

管理台侧边栏「远程访问」，或引导第 7 步「出门也能连上」：

- **内置 Tailscale（默认推荐）**：代理内置 tsnet 节点（首次自动下载便携 Go 并编译，约几分钟），登录一次 Tailscale 后，手机/平板用 Tailscale（或 NovaScale 这类内置客户端）同账号即可访问 `http://100.x.x.x:18787/v1/chat/completions`。电脑无需安装系统级 Tailscale 客户端。
- **Cloudflare 临时地址**：一键开启 `https://xxx.trycloudflare.com` 公网隧道（自动下载 cloudflared），每次启动地址会变，用完请关闭；也支持命名隧道 Token。
- 任一方式启用前会要求生成访问口令；客户端连接远程地址时须携带 `Authorization: Bearer <口令>`。
- 排障：个别网络会拦截 `*.trycloudflare.com` 的本机 DNS 解析，这不影响手机/其他网络访问；内置 Tailscale 无需公网 DNS。

## 核心机制

- **意识根 `data/consciousness/`**：`SOUL / IDENTITY / AGENTS / USER / MEMORY / DREAMS` 六份核心文档 + `memory/YYYY-MM-DD.md` 每日记忆 + `projects/` 项目档案 + `memory/dreaming/` 整理中间产物；OpenClaw 同款空骨架（`HEARTBEAT.md`、`skills/`、`tools/`、`notes/`、`cron/jobs.json`、`channels.json`、`mcp.json`）一并就位。
- **知识库 `data/wiki/`**：Obsidian vault，七层结构（00-规则 / 10-素材 / 20-对话 / 30-背景 / 40-知识 / 45-派生 / 50-文献 / 90-系统）。**新知识库从空结构开始，由维护机制逐步生长**（会话整理写入 20-对话，其余层供手工沉淀）；旧知识库内容默认不迁入。
- **SQLite 权威层 `data/state/consciousness.sqlite`**（node:sqlite，WAL）：会话与对话事件、记忆分块索引、任务状态。
- **同步回路**：回合结束 → 每日记忆 + transcript 入库；夜间 23:00 会话整理（导出知识库 20-对话）/ 23:15 重建索引 / 23:30 整理提升（按规则**改写** MEMORY、USER，写 DREAMS 与 dreaming 产物），时间可在设置页调整，也可在「意识机制 → 控制」手动触发。
- **检索**：SQLite 索引检索 + 每日笔记词频检索合并注入上下文。
- **会话**：代理全量保存；`X-Session-Id` 头延续会话，缺失时按首条 user 消息指纹兜底。
- **工具路由**：各端注册的工具以 `端__工具名` 注入模型，模型按前缀选择执行端；同轮可多端并行。
- **系统提示词自组织**：客户端请求里的 system 消息被截取存档，代理运行时合并「各端截取稿 + 人格核心文档」生成统一提示词，输入变化自动重建，失败沿用旧稿。
- **进度回传**：手机控制电脑时，端执行进度经 `POST /v1/end/progress` 实时注入手机侧 SSE。

## 迁入已有意识层

把旧意识层（人格 / 记忆 / 知识库）搬进本项目：

```bash
node scripts/import-consciousness.js --source "X:\path\to\意识层"            # dry-run，只出报告
node scripts/import-consciousness.js --source "X:\path\to\意识层" --apply    # 实际复制
node scripts/import-consciousness.js --source ... --apply --backfill-sessions # 同时回填历史会话
```

- 源目录只读；人格 → 意识根、每日记忆 → `memory/`、项目 → `projects/`、源根参考文档 → `consciousness/_imported/`
- **知识库默认不迁入**：`data/wiki` 保持七层空结构，由内置维护机制逐步写入；确需搬旧知识库时加 `--include-kb`
- 默认跳过样本自带的运行时工具（`_internal`、exe、管线/脚本/服务、`__pycache__`、`90-系统/Scripts`）
- 已存在同名文件默认不覆盖（`--force` 强制）；报告写入 `data/migrate-report.md`

## 数据与仓库

`data/`、`tools/`、`logs/`、`server/config.json` 均不入库：意识内容与私人数据只在本机。仓库只带机制代码、空骨架与构建/迁移脚本。**开发期间 `data/` 保持空态（不放个人资料）**；正式启用时用迁入脚本导入个人意识数据。

## 验证状态

本地闭环已通过：无工具对话、工具调用→执行→回填→终答、流式帧与进度事件、意识骨架 bootstrap、迁移与历史会话回填演练、tidy/index/dream 夜间回路、跨层检索、独立 Obsidian 隔离（系统实例零触碰）。**开发期间本地数据保持空态**：六件套为占位，记忆 / 项目 / 参考 / 会话 / 索引全空，不放个人资料；正式启用时用迁入脚本导入。知识库为空结构，由机制按对话逐步写入。真实双端联调与 Mem0 接入按计划留待下一阶段。
