# Intelligent Proxy · 智能体代理

一个智能体意识，在手机和电脑两端同步使用。做法：在模型 API 中间放一个「代理」，两端的模型端点都指向它。代理把没有智能的基座模型变成「智能体的大脑」——会话、记忆、核心身份文档、工具路由全部由代理掌管。

## 结构

```
根目录
├── server/      代理服务（零依赖 Node.js ≥ 22，ESM）
├── desktop/     Electron 独立管理端（配置 / 测试 / 管理，不跳浏览器）
├── scripts/     mock 工具链：mock 上游模型、mock 端、CLI 客户端
├── docs/        协议文档（PROTOCOL.md）
└── data/        运行时生成（会话、核心文档、每日笔记、提示词、注册表）
```

## 快速开始

### 一键启动（推荐）

双击桌面快捷方式「Intelligent Proxy」（或仓库根目录 `start-all.bat`）：

- 启动：代理（18787）→ 管理端窗口；首次打开进入分步引导（接入模型 → 连设备 → 保存自我介绍 → 生成底稿 → 第二台设备）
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

# 4. 用 CLI 客户端模拟 OpenAI 客户端对话
node scripts/chat.js --message "你好"
node scripts/chat.js --message "run:desktop 帮我回声"          # 触发工具链路
node scripts/chat.js --message "run:desktop 流式测试" --stream  # 观察 :evt 进度事件
```

mock 上游触发词：`run:desktop`、`run:phone`、`run:both`。

## 管理端（Electron）

```bash
cd desktop
npm install
npm run dev
```

页面：连接、概览、配置、端与工具、会话、身份（核心文档）、记忆（每日笔记/整理）、提示词（截取记录/统一稿）、测试台（流式对话 + 工具事件时间线）。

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

管理台侧边栏「远程访问」，或引导第 6 步「出门也能连上」：

- **内置 Tailscale（默认推荐）**：代理内置 tsnet 节点（首次自动下载便携 Go 并编译，约几分钟），登录一次 Tailscale 后，手机/平板用 Tailscale（或 NovaScale 这类内置客户端）同账号即可访问 `http://100.x.x.x:18787/v1/chat/completions`。电脑无需安装系统级 Tailscale 客户端。
- **Cloudflare 临时地址**：一键开启 `https://xxx.trycloudflare.com` 公网隧道（自动下载 cloudflared），每次启动地址会变，用完请关闭；也支持命名隧道 Token。
- 任一方式启用前会要求生成访问口令；客户端连接远程地址时须携带 `Authorization: Bearer <口令>`。
- 排障：个别网络会拦截 `*.trycloudflare.com` 的本机 DNS 解析，这不影响手机/其他网络访问；内置 Tailscale 无需公网 DNS。

## 核心机制

- **会话**：代理全量保存（不压缩，压缩归两端客户端）；`X-Session-Id` 头延续会话，缺失时按首条 user 消息指纹兜底。
- **工具路由**：各端注册的工具以 `端__工具名` 注入模型，模型按前缀选择执行端；回复首行目标标记 `[to:desktop]` 剥离后仅作默认端兜底。同轮可多端并行，全收齐再回填。
- **系统提示词自组织**：客户端请求里的 system 消息被截取存档，代理运行时调用模型合并「各端截取稿 + 人格核心文档」生成统一提示词，输入变化自动重建，失败沿用旧稿。
- **智能体身份（对齐 OpenClaw）**：`SOUL / IDENTITY / AGENTS / USER / MEMORY / DREAMS` 六份核心文档 + `memory/YYYY-MM-DD.md` 每日笔记。记忆流水线：回合结束固化笔记 → 定时整理提升进 MEMORY/USER → 自动触发统一提示词重建。
- **进度回传**：手机控制电脑时，端执行进度经 `POST /v1/end/progress` 实时注入手机侧 SSE（注释行事件，标准客户端无感）。

## 接入两端（下一阶段）

1. 择定两端的开源客户端，关闭其内置记忆处理，模型端点指向代理 `/v1/chat/completions`，请求头带 `X-End-Id`。
2. 在两端各实现一个端执行器（或改造客户端内嵌模块）：注册工具 → 长轮询 → 执行 → 回传，协议见 `docs/PROTOCOL.md`。
3. 会话同步：拉取 `/v1/sessions/:id` 作为本端副本，展示全量记录。

## 验证状态

本地闭环已通过：无工具对话、工具调用→执行→回填→终答、流式帧与进度事件、提示词截取与统一稿生成、记忆固化与整理提升、会话落盘。真实双端联调与 Mem0 接入按计划留待下一阶段。
