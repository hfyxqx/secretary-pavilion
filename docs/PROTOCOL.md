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
| `POST /v1/admin/setup/probe` | 探测候选连接（设置页保存前验证地址与口令） |
| `POST /v1/admin/consciousness/test` | 测试候选意识 provider（builtin / mem0） |
| `POST /v1/admin/prompts/analyze/stream` | 系统提示词分段标注（SSE `:evt` 流式） |
| `GET /v1/admin/migration/sources` | 扫描可迁移的意识源（OpenClaw / packed） |
| `POST /v1/admin/migration/plan` | 生成迁移计划（返回 planId） |
| `POST /v1/admin/migration/apply` | 按计划应用迁移 `{planId, ids}` |
| `GET /v1/admin/prompts` | 各端截取的系统提示词 + 统一提示词 + 输入快照 |
| `POST /v1/admin/prompts/unify` | 手动触发统一提示词重新整理 |
| `GET/PUT /v1/admin/identity/:file` | 核心文档读写（白名单：SOUL/IDENTITY/AGENTS/USER/MEMORY/DREAMS.md） |
| `GET /v1/admin/identity` | 核心文档 token 统计 |
| `GET /v1/admin/memory/notes` | 每日笔记日期列表 |
| `GET /v1/admin/memory/notes/:date` | 某日笔记内容 |
| `GET /v1/admin/memory/search?q=` | 跨层检索（每日笔记 + 知识库索引） |
| `POST /v1/admin/memory/consolidate` | 手动触发整理提升（dreaming） |
| `GET /v1/admin/consciousness` | 意识机制状态（引擎、统计、同步回路） |
| `GET /v1/admin/consciousness/status` | 同步回路明细（任务时间、上次运行、SQLite、索引/FTS/向量） |
| `POST /v1/admin/consciousness/maintenance` | 手动执行任务 `{task: events\|tidy\|knowledge\|dream\|health\|profile\|backup}` |
| `GET /v1/admin/consciousness/health[?generate=1&date=]` | 最新健康巡检报告，或生成一份（只读巡检） |
| `GET /v1/admin/consciousness/archives?reason=` | 会话归档列表（deleted/archived） |
| `POST /v1/admin/consciousness/archives/restore` | 从归档恢复会话 `{sessionId}` |
| `GET /v1/admin/consciousness/recall?q=&topK=&open=1` | 召回（向量→FTS→MEMORY）+ 命中回原文/归档标注 |
| `GET /v1/admin/consciousness/kb/objects` | 知识库注册表对象列表 |
| `DELETE /v1/admin/sessions/:id` | 删除会话（先压缩进归档，可恢复） |
| `POST /v1/admin/sessions/:id/archive\|restore\|pin` | 归档 / 恢复 / 固定会话 |
| `POST /v1/admin/memory/remember` | 手动写入长期记忆（统一写入规则） |
| `POST /v1/admin/consciousness/rebuild-index` | 重建记忆分块索引（增量；`{full:true}` 全量） |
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

## 6. 意识机制、系统提示词与核心文档

**数据层（A）**：`transcript_events` 只追加（`{"type":"user"|"assistant","content"}`）；`session_nodes` 记录逻辑会话（归档/固定/闲置）；`session_transcript_archives`（zstd+sha256，reason=deleted|archived）与 `session_transcript_cold_archives`（大会话分片）承载归档；`session_transcript_index_state` 支撑增量索引。删除 = 压档后移除事件（可恢复）；归档 ≠ 删除；cron/subagent 会话只归档不删。

**注入层（B）**：意识根 `data/consciousness/` 的五份核心文档（`SOUL/AGENTS/USER/MEMORY/IDENTITY`）按固定顺序**每轮无条件注入**，每份有字符上限；统一提示词仅承载各端“手/环境”（meta v3）。MEMORY/USER 唯一写入口遵守五条硬约束：一条一事、不写推导、写入前查重、超上限淘汰最旧、核心文件不加日期。

**蒸馏层（C）**：每日记忆为原日志；`.dreams/session-corpus/` 抽近两天 user/assistant 语料 → **Light/REM/Deep 三段**分别落盘 `memory/dreaming/*`，候选带 confidence 与证据（文件:行号）；证据不可解析或低于阈值不晋级；空跑（Promoted 0）是正常表现，且**不调模型**。

**检索层（D）**：索引源 = `transcript_events`（sessions）+ 知识库独有分区（10/30/40/45/50）；20-对话、每日记忆、dreaming 产物、corpus、核心文档一律不入索引。400/80 token 分块；FTS5(trigram) + 向量（sqlite-vec vec0，缺失回退 BLOB+余弦；默认 Ollama bge-m3，可配 OpenAI 兼容）；meta 变化即全量重建；召回顺序 **向量 → FTS → MEMORY 判断 → 回原文**；已归档/已删明确标注；孤儿向量行清理。

**知识库与双向维护（E）**：唯一写入网关（uid → 校验 → 落盘 → 注册表 `90-系统/Registry` → 事件 `90-系统/Events`）；`00-规则/` 为权威规则层（7 个文件，bootstrap 播种），各分区 README 仅四行指针（两者不入索引/注册表/lint）；20-对话 按规则导出（导出日命名、`archived: true` frontmatter、`🧑/🌙` 正文）；45-派生分 `Synthesis/` 与 `Memory/`，派生页需 ≥2 个可解析源 uid。每日维护链：事件消费 → 补漏 → 双向对齐（外部删 `20-对话` md → 会话压档后从原文移除）→ 注册表自愈 → 去空段 → 索引去尸 → 主题派生（限 N 页）→ 结构 lint（只报告）。

**运维层（F）**：事件消费每 15 分钟（失败死信）；23:00 会话整理（token×idle 分档，pinned/main/指定键永不处理）；23:15 知识库维护；23:30 梦境；08:30 健康巡检（只读，仅生成报告；含规则查重）；周日 22:00 画像；每 3 天备份（SQLite + md + 本地 Git）。

provider：默认 `builtin`（以上全部）；`mem0` 可选（人格与知识库仍本地，记忆读写走 Mem0，本地夜间回路不启动）。

## 7. 远程访问

两种远程通道，均须先设置访问口令（authToken），远程接口与本地完全一致，只是地址不同：

- **内置 Tailscale（默认）**：代理托管 `tools/secretary-pavilion-tsnet.exe`（Go + tsnet），把 `127.0.0.1:18787` 桥接进 tailnet（节点名默认 `secretary-pavilion`）。
  - 首次需在弹出/复制出的 Tailscale 登录链接里授权一次（或提供 `tskey-` 授权密钥免交互），状态目录 `data/tsnet/` 持久化。
  - 就绪后远程接口形如 `http://100.x.x.x:18787/v1/chat/completions`，客户端携带 `Authorization: Bearer <口令>` 即可。
- **Cloudflare 隧道**：代理自动下载官方 cloudflared 并托管。
  - Quick：`https://<随机>.trycloudflare.com` 公网临时地址，重启即变，用完请关闭；
  - 命名隧道：粘贴 Cloudflare 后台生成的隧道 Token，`cloudflared tunnel run --token` 运行。
- 安全：任一通道启用前校验口令；Cloudflare 为公网地址，务必保管口令、用完关闭。
