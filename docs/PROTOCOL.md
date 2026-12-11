# 秘书阁协议（v1）

本文档是代理与两端客户端、端执行器之间的完整协议说明。

## 1. 角色与连接拓扑

```
手机客户端 ─┐                      ┌─ 上游模型（OpenAI 兼容）
            ├─► 代理（本服务） ────┤
电脑客户端 ─┘        │             └─ 记忆/整理调用（同一上游）
                     ▼
              端执行器（长轮询收任务）
```

- 客户端：改造过的开源客户端，把模型端点指向代理的 `/v1/chat/completions`。
- 端执行器：跑在手机/电脑上的小程序（或改造后的客户端内嵌模块），通过管理接口注册工具并长轮询领取工具调用。
- 代理：保存会话、核心文档、记忆；注入工具定义；路由工具调用；整理统一提示词。

## 2. 客户端接口（OpenAI 兼容）

### POST /v1/chat/completions

请求头：

| 头 | 说明 |
|---|---|
| `X-End-Id` | 端标识（`desktop` / `phone` / 任意新端）。缺省按 `desktop` |
| `X-Session-Id` | 会话 ID，可选。缺失时按 messages 中第一条 user 内容哈希匹配已有会话，匹配不到则新建 |
| `Authorization` | `Bearer <authToken>`（代理配置了 authToken 时必需） |

请求体（OpenAI 标准）：

```json
{
  "model": "deepseek-chat",
  "messages": [
    {"role": "system", "content": "客户端自带的系统提示词（会被代理截取，不直接进上游）"},
    {"role": "user", "content": "用户消息"}
  ],
  "stream": true
}
```

要点：

- 代理**只取最后一条 user 消息**，历史以代理存储为准；客户端传来的 system 消息被截取存档，不会原样转发上游。
- 客户端传来的 `tools` 被忽略，代理统一注入注册表中的两端工具 + 代理自执行工具。
- 响应头带 `X-Session-Id`，客户端应保存并在后续请求回传，以保证同一会话连续。

### 目标标记协议

模型回复的**第一行**必须写目标标记：

```
[to:desktop]
正文……
```

- 格式固定：`[to:<端ID>]`，ASCII、大小写不敏感、行首（允许前导空白）。
- 代理剥离标记后再把内容转发给客户端。
- 标记决定本轮“默认端”：未带端前缀的 tool_call 会被路由到标记指定的端；没有标记时路由到请求方端。

### 工具命名与路由

- 注入模型时，端 `desktop` 注册的 `echo` 会变成 `desktop__echo`；`phone` 的同名工具变成 `phone__echo`（同名不冲突）。
- 模型按前缀选择调用哪一端；同一条回复可以同时调用多端工具，代理并行派发、全部收齐后回填。
- 代理自执行工具：`proxy__core_read` / `proxy__core_write` / `proxy__memory_search` / `proxy__memory_append`，不会转发到任何端。

### 流式响应（SSE）

- 数据帧为标准 `chat.completion.chunk`；全流程同一 `id`；结束帧 `finish_reason:"stop"` 后发送 `data: [DONE]`。
- 工具循环期间，content 增量照常转发（模型对用户说的话），tool_calls 增量被代理拦截，不发给客户端。
- **进度事件**使用 SSE 注释行（标准客户端会自动忽略）：

```
:evt {"type":"tool_start","callId":"c_x","end":"desktop","tool":"echo"}
:evt {"type":"progress","callId":"c_x","end":"desktop","text":"执行中…"}
:evt {"type":"tool_result","callId":"c_x","end":"desktop","tool":"echo","status":"ok","preview":"…"}
```

- 静默期每 15 秒发送 `: ping`。
- 已发送首帧后发生错误时，错误文本会作为 content 追加，然后正常收尾。

### GET /v1/models

返回当前配置的模型（单一上游直通模型）。

## 3. 端执行器接口

所有请求需带 `Authorization` 与 `X-End-Id`。

### POST /v1/end/register

```json
{"name": "desktop-client"}
→ {"ok": true, "end": "desktop", "toolPrefix": "desktop__", "pollWaitSec": 55}
```

### POST /v1/end/tools

整体替换该端工具清单（OpenAI function 定义数组）：

```json
{"tools": [{"type":"function","function":{"name":"echo","description":"…","parameters":{...}}}]}
→ {"ok": true, "end": "desktop", "count": 1, "toolPrefix": "desktop__"}
```

### GET /v1/end/poll?wait=55

长轮询领取调用。超时返回空数组；**单端单挂起**（同一端发起新 poll 时旧连接被踢掉，返回空）。

```json
→ {"tasks": [{"callId":"c_...","sessionId":"s_...","tool":"echo","args":{"text":"hi"},"deadline":1730000000000}]}
```

### POST /v1/end/result

回传执行结果；同一 callId 重复回传会被忽略（409）。

```json
{"callId":"c_...","ok":true,"result":{"echo":"hi"}}
{"callId":"c_...","ok":false,"error":"执行失败原因"}
```

### POST /v1/end/progress

执行进度实时回传给发起对话的客户端（注入其 SSE 的 `:evt progress`）：

```json
{"callId":"c_...","text":"已下载 50%"}
```

### 超时与重启语义

- 单次调用默认超时 60 秒（config.toolTimeoutMs），超时后模型收到 `{"ok":false,"error":"timeout"}`，自行决定重试或告知用户。
- 代理重启时未完结的调用被标记 aborted；相关会话下一次装配上下文时自动补 `{"ok":false,"error":"proxy_restart"}` 的 tool 消息配对，不重放（端上可能有副作用）。

## 4. 会话同步与记忆

| 接口 | 说明 |
|---|---|
| `GET /v1/sessions` | 会话列表（id、时间、消息数、参与端） |
| `GET /v1/sessions/:id` | 全量会话记录（messages 含 tool_calls / tool 结果 / 来源端 / 目标端） |
| `GET /v1/health` | 健康与端在线状态（lastSeen < 90s） |

- 代理**不做上下文压缩**：全量保存；两端展示完整记录，压缩策略归客户端。

## 5. 管理接口（供 Electron 管理端）

| 接口 | 说明 |
|---|---|
| `GET/PUT /v1/admin/config` | 配置读写（敏感值掩码） |
| `GET /v1/admin/overview` | 总览（健康、端、工具、会话统计） |
| `GET /v1/admin/prompts` | 各端截取的系统提示词 + 统一提示词 + 输入快照 |
| `POST /v1/admin/prompts/unify` | 手动触发统一提示词重新整理 |
| `GET/PUT /v1/admin/identity/:file` | 核心文档读写（白名单：SOUL/IDENTITY/AGENTS/USER/MEMORY/DREAMS.md） |
| `GET /v1/admin/identity` | 核心文档 token 统计 |
| `GET /v1/admin/memory/notes` | 每日笔记日期列表 |
| `GET /v1/admin/memory/notes/:date` | 某日笔记内容 |
| `GET /v1/admin/memory/search?q=` | 跨层检索（每日笔记 + 知识库索引） |
| `POST /v1/admin/memory/consolidate` | 手动触发整理提升（dreaming） |
| `GET /v1/admin/consciousness` | 意识机制状态（引擎、统计、同步回路） |
| `GET /v1/admin/consciousness/status` | 同步回路明细（夜间任务时间、上次运行、SQLite、索引） |
| `POST /v1/admin/consciousness/maintenance` | 手动执行任务 `{task: tidy\|index\|dream}` |
| `POST /v1/admin/consciousness/rebuild-index` | 重建记忆分块索引 |
| `GET /v1/admin/consciousness/projects` | 项目档案列表 |
| `GET /v1/admin/consciousness/project?name=` | 项目档案内容 |
| `GET /v1/admin/consciousness/kb` | 知识库各层统计 |
| `GET /v1/admin/consciousness/kb/list?layer=` | 某层文件列表 |
| `GET /v1/admin/consciousness/kb/file?path=` | 知识库文件内容 |
| `GET/POST /v1/admin/setup` | 引导状态读取 / 步骤标记、完成态 |
| `POST /v1/admin/llm/test` | 用候选配置直连模型服务做连通性测试 |
| `GET /v1/admin/setup/client-config` | 客户端接入信息（局域网接口地址、访问口令） |
| `POST /v1/admin/prompts/analyze` | 系统提示词分段标注（哪些值得长期保存） |
| `GET/PUT /v1/admin/prompts/keep?end=` | 已确认保存段的读写（参与统一提示词） |
| `POST /v1/admin/prompts/replacement` | 生成替换用提示词，并自动备份原文 |
| `GET /v1/admin/clients/:end/last-request` | 该端最近一次对话请求的完整内容（消息、模型、系统提示词条数，用于引导页展示） |
| `GET /v1/admin/access` | 远程访问状态（Tailscale 内置节点 / Cloudflare 隧道 / 口令） |
| `POST /v1/admin/access/token/generate` | 生成远程访问口令（仅返回一次明文） |
| `POST /v1/admin/access/tsnet/enable` | 启用内置 Tailscale（可选 authKey；首次会自动编译助手） |
| `POST /v1/admin/access/tsnet/disable` | 停用内置 Tailscale |
| `POST /v1/admin/access/cloudflared/start` | 启动隧道（mode=quick 或 named+token；自动下载 cloudflared） |
| `POST /v1/admin/access/cloudflared/stop` | 关闭隧道 |

## 7. 远程访问

两种远程通道，均须先设置访问口令（authToken），远程接口与本地完全一致，只是地址不同：

- **内置 Tailscale（默认）**：代理托管 `tools/secretary-pavilion-tsnet.exe`（Go + tsnet），把 `127.0.0.1:18787` 桥接进 tailnet（节点名默认 `secretary-pavilion`）。
  - 首次需在弹出/复制出的 Tailscale 登录链接里授权一次（或提供 `tskey-` 授权密钥免交互），状态目录 `data/tsnet/` 持久化。
  - 就绪后远程接口形如 `http://100.x.x.x:18787/v1/chat/completions`，客户端携带 `Authorization: Bearer <口令>` 即可。
- **Cloudflare 隧道**：代理自动下载官方 cloudflared 并托管。
  - Quick：`https://<随机>.trycloudflare.com` 公网临时地址，重启即变，用完请关闭；
  - 命名隧道：粘贴 Cloudflare 后台生成的隧道 Token，`cloudflared tunnel run --token` 运行。
- 安全：任一通道启用前校验口令；Cloudflare 为公网地址，务必保管口令、用完关闭。

## 6. 意识机制、系统提示词与核心文档

- 意识根 `data/consciousness/`：`SOUL.md`（人格）、`IDENTITY.md`（身份）、`AGENTS.md`（运行准则）、`USER.md`（用户画像）、`MEMORY.md`（长期记忆）、`DREAMS.md`（整理日志）；`memory/YYYY-MM-DD.md` 每日记忆、`projects/` 项目档案、`memory/dreaming/{light,rem,deep}/` 整理中间产物；OpenClaw 同款空骨架（`HEARTBEAT.md`、`skills/`、`tools/`、`notes/`、`cron/jobs.json`、`channels.json`、`mcp.json`）。
- 知识库 `data/wiki/`：项目专用 Obsidian vault，七层结构（00-规则 / 10-素材 / 20-对话 / 30-背景 / 40-知识 / 45-派生 / 50-文献 / 90-系统）。项目提供独立便携 Obsidian（`tools/obsidian` + `data/obsidian` 档案），与系统实例完全隔离。
- SQLite 权威层 `data/state/consciousness.sqlite`（node:sqlite，WAL）：`sessions`、`transcript_events`、`memory_index_sources`、`memory_index_chunks`、`state_kv`。
- 同步回路：回合结束 → 每日记忆 + transcript 入库；夜间 23:00 会话整理（未归档会话导出为知识库 `20-对话/*.md`）→ 23:15 重建索引 → 23:30 整理提升（读最近 N 天每日记忆，按规则改写 `MEMORY.md` / `USER.md`，写 `DREAMS.md` 生成区与 dreaming 产物）。时间由 `consciousness.schedule` 配置，可在管理台手动触发。
- 代理截取各端 system 消息并按端存档；统一提示词由代理在运行时调用模型整理生成（输入 = 各端最新截取稿 + 核心文档），输入变化自动触发重建（防抖 + 串行），失败沿用旧版本。
- provider：默认 `builtin`（自持整套机制，本地意识根 + vault + SQLite）；`mem0` 可选（人格与知识库仍由本地提供，记忆读写走 Mem0 服务）。
