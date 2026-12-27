（Bearer token）停止并持久化关闭远程助手（）。# 秘书阁协议（v1）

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
| `X-Session-Id` 等会话标识 | 可选。通用解析：请求头 `X-Session-Id` / `X-Conversation-Id` / `X-Chat-Id` / `X-Thread-Id` / `X-Client-Session-Id`，body `session_id`/`sessionId`/`conversation_id`/`conversationId`/`chat_id`/`chatId`/`thread_id`/`threadId`（或 `metadata.*`、查询参数同名键）。续会话必须显式回传（严格一一对应）；服务端下发的 `s_...` 原样使用，其它客户端原始 ID 按端命名空间成 `c_<端id>_<原id>` 防跨端冲突；缺失或对不上已有会话就新建 |
| `Authorization` | 两种口令：① 管理端全局 `authToken`；② 每个 agent 一个的**专属密钥**（管理端「基础连接」生成，`spa_…`，与 agent 一一对应）。用专属密钥时请求只能访问对话/模型接口，且端身份直接由口令绑定（忽略 `X-End-Id`）；管理接口仍必须用全局口令。专属密钥的 `/v1/sessions` 只看自己参与的会话、默认不暴露也不能执行 `proxy__core_write`（`config.agentCoreWrite=true` 才恢复）；跨手工具在没有本轮授权手集合时默认拒绝 |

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
- **单发 .html 附件自动入库**：最后一条 user 消息只含 `.html`/`.htm` 附件（OpenAI 兼容的 file/input_file/document part，或 mime 为 text/html）且没有任何文字时，代理不请求上游模型、不建会话、不写对话记录与记忆，直接把 HTML 原样存入 `data/wiki/40-知识/html书架/`（文件名取 `<title>`，无则附件原名，再则时间戳；同名覆盖前旧版备份到 `.backups/`），并直接按客户端要的流式/非流式格式回一条 `已收到文件并存入知识库：40-知识/html书架/<文件名>` 的助手消息；若 HTML 内嵌标准双版本载荷 `<script type="application/json" id="sp-xl-md">`（`{title, markdown}` 或 `{title, plain, rigorous}`），同步抽出同名 `.md`（frontmatter 含 uid/source: html-explainer/html 路径，旧版先备份 `.backups/`），回执追加 `已提取 Markdown 并存入知识库：…`，并后台触发知识索引增量重建；带文字的附件消息仍照常走模型流程。
- **单发 Word/PDF 等文档附件自动入库**：形态同上，支持 `.docx/.doc/.rtf/.wps/.pdf/.txt`，不设应用层大小上限；原样存入知识库根目录 `data/wiki/文本/`（文件名用附件原名，同名覆盖前备份到 `文本/.backups/`），回执 `已收到文件并存入知识库：文本/<文件名>`。本机路径占位描述优先经当前手桥接 `/fs/raw` GET 流式直写临时文件再原子落盘（与 5GB 大文件压测同一通路，不进内存、边下边算 sha256 并校验 size/sha256）；HTML 书架同样走这条流式通路（边下边截取头部提取 `<title>`）；虚拟路径由桥接按 `attachmentPathMap` 解析。老桥接无流式映射时回退 `fs_read_attachment` / `exec` 分块。
- **装桥接提示词直连模式（兼容保留）**：最后一条 user 消息以 `[SP-BRIDGE-SETUP]` 开头时（仅手动第二波更新包提示词仍首行带此标记），代理不注入意识/记忆/代理工具，不创建会话，也不写会话/提示词截取/记忆；剥离开头标记后，把客户端原始 `messages`（保留客户端自己的 system 与 `tools`）和采样参数直接转发上游模型，并回传流式/非流式响应（含上游状态码）。新安装引导只给一句口语（不带标记）：走普通对话链路，内置基线指引 agent 调用 `proxy__bridge_setup` 取最新安装说明。直连路径同样做纯思考保护：上游只返回思考内容（含 `<think>` 标记或仅 `reasoning_content`）且无正文/工具调用时，临时追加系统提示重问一次；仍为空则补一条非空正文兜底（主循环对仅 `<think>` 内容的判定同样按去除思考后是否为空处理），避免客户端判定「仅输出思考内容」并反复注入警告。
- 普通对话中客户端传来的 `tools` 被忽略，代理统一注入注册表中的两端工具 + 代理自执行工具。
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
- 代理自执行工具：`proxy__core_read` / `proxy__core_write` / `proxy__memory_search` / `proxy__memory_append` / `proxy__transfer_file` / `proxy__transfer_status` / `proxy__bridge_setup` / `proxy__session_sync_setup`，不会转发到任何端。`proxy__bridge_setup` 按当前这只手实时生成安装/更新秘书阁桥接与远程连接的最新说明（`steps/bundleUrl/suggestedUrl/config/withRemote` 等，不含口令），未装桥接也可调用；内置基线与安装口语据此让 agent 自己查最新步骤。`proxy__session_sync_setup` 返回通用多端会话同步适配契约，供端 agent 自己实现桥接 `sessionSync.command`。

### 流式响应（SSE）

- 数据帧为标准 `chat.completion.chunk`；全流程同一 `id`；结束帧 `finish_reason:"stop"` 后发送 `data: [DONE]`。
- 思考链增量（上游 `delta.reasoning_content` / `delta.reasoning`）以 `delta.reasoning_content`（原字段也保留）实时转发，不混入正文与记忆；非流式响应在 `message.reasoning_content` 返回。
- 工具循环期间，content 增量照常转发（模型对用户说的话）；代理自带工具、端执行器工具、MCP 工具的 tool_calls 增量被代理拦截，不发给客户端。
- **客户端原生工具透传**：聊天请求带 `tools` 时（如 Hermes Agent 的 terminal/文件/技能工具），这些工具定义会一并交给模型（描述加 `[当前客户端本机工具]` 前缀，排除 `proxy__` 前缀冲突）；模型调用它们时 `delta.tool_calls` 原样流式回传给客户端（不执行、不等待），本轮以 `finish_reason:"tool_calls"` 结束。客户端下一条请求带回的 `role:"tool"` 结果会按 `tool_call_id` 去重补进服务端会话后继续下一轮（不会重复追加 user 消息）；非流式请求返回 `message.tool_calls` + `finish_reason:"tool_calls"`。同一轮混用内部工具时内部照常执行并把结果留在会话里。
- 当前客户端（如 Operit）系统提示词里声明的本地工具只在正文里用 XML 执行：模型若误把这类本地工具发成原生 tool_calls，代理把它们还原成 `<tool name="…"><param …>…</param></tool>` 正文增量发回客户端并结束本轮（同时正常执行的代理工具结果留在服务端会话里，等客户端带回本地结果后的下一轮继续）；这类调用不再进入 `/v1/end/poll` 等待。
- **进度事件**使用 SSE 注释行（标准客户端会自动忽略）：

```
:evt {"type":"tool_start","callId":"c_x","end":"desktop","tool":"echo"}
:evt {"type":"progress","callId":"c_x","end":"desktop","text":"执行中…"}
:evt {"type":"tool_result","callId":"c_x","end":"desktop","tool":"echo","status":"ok","preview":"…"}
```

- 静默期每 15 秒发送 `: ping`。
- 已发送首帧后发生错误时，错误文本会作为 content 追加，然后正常收尾。

### GET /v1/models

返回当前配置的模型（单一上游直通模型）。对外身份：**提供商 `owned_by`/`provider` = 项目名「秘书阁」**；**模型 `id`/`name` = 从 SOUL.md 自动识别的智能体名字**（如 `- **名字：** 小墨` → `小墨`，取不到退回「秘书阁」）；真实上游模型名放在 `upstream_id`/`upstream_name` 里，聊天请求发往上游时仍用配置的真实模型。能力元数据按真实上游模型从 `/models` 同步（缓存 5 分钟，上游不可达时退回最小对象）：保留上游原始字段（`limit`/`modalities`/`capabilities` 等），并补常见客户端别名：`context_length`、`context_window`、`max_input_tokens`、`max_output_tokens`、`attachment`、`reasoning`、`tool_call`、`input_modalities`/`output_modalities`、`architecture`、`supported_parameters`、`reasoning_effort_levels`/`reasoning_efforts`。另支持 `GET /v1/models/:id` 取单个模型详情（接受智能体名或上游模型名）。流式/非流式聊天响应里的 `model` 同样返回智能体名。

聊天请求里的客户端能力参数（`reasoning_effort`、`reasoning`、`thinking`、`max_tokens`、`max_completion_tokens`、`top_p`、`top_k`、`stop`、`presence_penalty`、`frequency_penalty`、`seed`、`response_format`、`verbosity`）会原样透传给上游；多模态消息（`content` 为 parts 数组，如 `image_url`/`file`）原样保留转发，文本部分照常参与记忆注入与检索。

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

### 技能传送（skill 书架 → 接入的 agent 软件）

管理端把「Skill 书架」里的某个技能排给某个已接入的端（agent 软件）；端按下面的接口来领文件并确认。传送记录在管理端显示为 待领取 / 正在领取 / 已送达 / 失败。

- `GET /v1/end/skills` → 本端待领的传送列表 `{ok, end, deliveries: [{id, skill, displayName, files, bytes, createdAt, status}]}`（`status` 为 `pending` 或 `pulling`）。
- `GET /v1/end/skills/:id` → 取清单 `{ok, delivery: {id, skill, displayName, descriptionZh, bytes, files: [{path, size}]}}`；首次取清单会把状态标成 `pulling`。
- `GET /v1/end/skills/:id/file?path=<清单里的相对路径>` → 返回该文件原始字节（`application/octet-stream`）。只接受清单里出现过的路径，路径穿越或清单外路径一律 404。
- `POST /v1/end/skills/:id/ack` `{ok: true}` → 标记 `done`；`{ok: false, error: "原因"}` → 标记 `failed` 并在管理端显示原因。只有 `delivery.end` 等于请求头 `X-End-Id` 的端才能取清单、取文件与确认。

领取流程示例：`GET /v1/end/skills` 看有没有待领 → `GET /v1/end/skills/:id` 取清单 → 逐个 `GET .../file?path=` 落盘（保持清单里的相对路径，如 `SKILL.md`、`scripts/x.py`）→ `POST .../ack`。

> 若目标端配置为 MCP 手（见下节）且桥接提供 `install_skill`：管理端排传送时由秘书阁作为 MCP client 直接调 `install_skill` 把文件推进该端技能目录，传送记录直接变 `done`/`failed`（`via:"mcp"`）；启动或刷新 MCP 手时会自动补发该端遗留的 `pending` 传送。未配置 MCP 的端仍走上面的 `/v1/end/skills` 领取。

### MCP 手（无对话工具与文件通道）

秘书阁可作为 MCP client（Streamable HTTP，JSON-RPC 2.0 子集），连接各端本机运行的桥接程序 `bridge/bridge.mjs`（零依赖 Node 单文件），无对话即可调用该端工具、读写文件、安装技能。配置在 `config.json` 的 `mcpHands`：

```json
"mcpHands": [
  { "id": "operit", "name": "Operit", "url": "http://192.168.x.x:8765/mcp", "token": "和桥接配置一致", "enabled": true }
]
```

桥接程序在端侧运行（`node bridge-supervisor.mjs --config bridge.json`，外壳再拉起内层 `bridge.mjs`；客户端 stdio MCP 也指向外壳，更新部件时只换内层热重启，外壳与客户端管道不断），配置字段：`id/name/agent/host/port/token/skillsDir/roots/allowExec/allowArbitraryPaths/execTimeoutMs/cwd/attachmentPathMap/remoteOnly`，以及可选的 `tsnetMobile`（手机侧内置 tsnet 助手）、`connection` 与 `sessionSync`（通用会话同步适配器 `{adapter, command, timeoutMs}`；命令由端 agent 自备，stdin 一行 JSON 请求、stdout 一行 JSON 响应）（`{adapter, configPath, command}`，自动改写所属 agent 模型配置；内置 `hermes`；`custom` 时由 agent 自备脚本 `command`，脚本从环境变量 `SP_BASE_URL`/`SP_API_KEY`/`SP_MODEL`/`SP_CONNECTION_JSON` 取新连接并自行备份改写）。自适配契约由最新安装说明（`proxy__bridge_setup` 返回 steps）与压缩包 README 交给 agent，不要求代理硬编码各 agent 的配置格式；新安装引导只给一句口语（不带 `[SP-BRIDGE-SETUP]` 标记），仅手动第二波更新包提示词保留首行标记走直连模式。`token` 与该 agent 基础连接的专属密钥是同一个（一个 agent 一个口令，聊天与桥接共用）。鉴权用 `Authorization: Bearer <token>`（常量时间比较）；`GET /health` 返回身份、工具列表与 `tsnetMobile` 状态（`disabled/starting/auth_required/ready/reused/error/stopped`，含 `authUrl/ip/dnsName/error`），并带 `version`、`fsRawContained`（1.3.0+ 为 true）、`allowArbitraryPaths`；`POST /mcp` 实现 `initialize`、`tools/list`、`tools/call`：

| 桥接工具 | 作用 |
|---|---|
| `hand_info` | 返回端 id/名称/平台/skillsDir/roots 与 `tsnetMobile` 状态等 |
| `fs_list` / `fs_read` / `fs_write` | 在配置的 `roots` 内列目录/读文件/原子写文件（越界拒绝） |
| `exec` | 在桥接环境执行 shell 命令（可配置 `allowExec:false` 关闭，带超时与输出截断） |
| `install_skill` | `{skill, files:[{path, dataBase64}]}` 校验路径后写进 `skillsDir/<skill>/`（Operit 默认 `/sdcard/Download/Operit/skills`，Hermes 默认 `~/.hermes/skills`） |
| `probe_environment` | 只读探测宿主：`platform/arch/platformKey/node/shell/osRelease/android{isAndroid,termux,proot}`、`configAdapters[]`（存在/可写，不读内容）与 `recommendedAdapter` |
| `apply_connection` | 把当前 agent 的模型接口写为该桥接本机通道（`http://127.0.0.1:<tsnetMobile.localPort>/v1` + 专属密钥；`adapter=hermes` 改 `config.yaml` 的 model 段并备份；`adapter=custom` 执行 `connection.command`，通过环境变量 `SP_BASE_URL`/`SP_API_KEY`/`SP_MODEL`/`SP_CONNECTION_JSON` 交由 agent 自备脚本改写；返回不含口令） |
| `install_remote_helper` | `{url, remoteHost, remotePort?, localPort?, hostname?, adapter?}`：从代理下载对应平台 `tsnet-mobile`，落盘更新/持久化 `config.json`（`tsnetMobile.enabled=true`、`connection.adapter`），启动托管并返回二进制大小/状态 |

> **桥接 1.3.0 路径与附件约束**：隐藏只读工具 `fs_read_attachment`（不列入 `tools/list`、不暴露给模型）用于代理的单发附件入库拦截，**必须带占位描述里的 `size` 与 `sha256`（至少 8 位十六进制）**；路径只能是 `attachmentPathMap` 映射后的路径或落在 `roots` 内（显式 `allowArbitraryPaths:true` 才放开任意绝对路径，默认 false），映射剩余路径不得含 `..`。`/fs/raw` 的 GET/HEAD/PUT 同样只允许 `roots` 与 `attachmentPathMap` 目标目录内（同样由 `allowArbitraryPaths` 放开）。支持 HTML 与 .docx/.doc/.rtf/.wps/.pdf/.txt 附件（非 HTML 返回 `contentBase64`），`/fs/raw` 的 GET/HEAD/hash 按 `attachmentPathMap` 解析虚拟路径。代理对占位描述只做与客户端无关的**结构识别**（OpenAI 兼容 file/input_file/document part；或整条消息只是一段/多段 XML 元素或方括号描述块，含 filename/path/size/sha256）；**代理不再用 `exec dd` 等命令读附件**，旧桥接（`/health.version < 1.3.0` 且未声明 `fsRawContained`）不调用 `/fs/raw` 流式读取，只尝试 `fs_read_attachment`/`fs_read`，失败则按普通消息处理。若客户端发附件时消息里只有本机/虚拟路径（不是随消息带内容的文件块），必须由桥接配置 `attachmentPathMap`（`[{from,to}]` 路径前缀映射，agent 安装时按自身环境填写，同一路径也照写 from/to 相同）覆盖该客户端的附件目录；**即使桥接进程能直接读到该路径也必须写**，因为 1.3.0+ 的 `/fs/raw` 与 `fs_read_attachment` 只放行 `roots` 与 `attachmentPathMap` 目标，未映射会被拒绝且单发附件保存失败。换装覆盖 `config.json` 时需合并保留旧的 `attachmentPathMap`。

`tsnetMobile` 配置：`{ enabled, binary, hostname, remoteHost, remotePort, localHost, localPort, stateDir, authKey }`（相对路径按 config.json 所在目录解析；默认关闭）。**两波一次解决（先桥接后自动续装远程，不是同一个包同时安装）**：管理端弹窗只介绍五种单发消息，用户对 agent 只发对应编号即可：`msg1` 只装桥接（不推远程）；`msg2` 只装远程连接（先装桥接作宿主，连上推完助手后代理自动关闭桥接工具，只保留远程通道/消息/传文件）；`msg3` 两波一次解决（先装桥接，连上探测系统环境后再自动续装对应平台的远程助手，推荐）；`msg01` 桥接 + 常驻桥接（不装远程）；`msg02` 桥接 + 常驻桥接 + 远程（Windows 用启动目录 VBS/计划任务；安卓无 root 用独立 Termux + Termux:Boot + termux-wake-lock，有 root 用 Magisk/KernelSU `/data/adb/service.d` 脚本；客户端自带 proot 内 nohup 不算常驻）。agent 收到 msgX 后按内置基线调用 `proxy__bridge_setup {mode}` 取该模式最新步骤并执行。第一波桥接包 `/v1/mcp-bridge/bundle` / `sp-bridge-*.zip` 仍只含 `bridge.mjs + config.json + README.txt`（`tsnetMobile.enabled=false`、`connection.adapter=''`），远程助手在桥接连上后由代理自动补推：桥接连上即做只读 `probe_environment`，同时比较运行版本与仓库最新 `bridge.mjs` 版本：过旧时自动调用更新接口写新部件（外壳托管会热重启内层生效，状态 `autoUpdateState=updating/updated/restart_required/failed`；旧直启方式只写文件并提示需重启/换装外壳，同一旧→新组合不重复尝试），再按 `mcpHands[].autoRemote !== false`（msg1 外均开启）、电脑端内置 Tailscale 就绪且该平台助手二进制存在时，自动调 `push-helper` 逻辑经 `install_remote_helper` 下载并启动对应平台 `tsnet-mobile`，状态记入 `autoRemoteState`（`pending/pushing/pushed/failed`）与 `autoRemoteError/autoRemoteAt`；`installMode`/`remoteOnlyAfter` 记录模式（msg2 推送成功后自动执行桥接禁用）。只自动成功推送一次（重连不重复），Tailscale 未就绪或平台二进制缺失保持 `pending` 等后续定时重试；人全程只需完成最后那一次 Tailscale 登录。安装引导默认要求桥接与客户端启动绑定（注册为客户端自己的 MCP server，`--stdio` 随客户端启停；默认不建开机自启/计划任务/独立后台常驻）。仅当代理与客户端在同一台设备（配置 URL 为本机回环地址）时，可手动勾选“关闭客户端后也保持连接”，`guide?standalone=1` 才生成后台常驻/自启步骤，非本机端返回 400。`GET /v1/admin/mcp-hands/guide?endId=&withRemote=` 返回精简教程、一句口语（如「帮我把秘书阁的桥接和远程连接装上」）与 `withRemote`；`POST /v1/admin/mcp-hands/remote-pref {endId, enabled}` 可预先保存组合远程禁用偏好。`GET /v1/admin/mcp-hands` 只读缓存：桥接连上时已立即探测并带 `probe`，后台每 60 秒刷新健康与只读探测；`POST /v1/admin/mcp-hands/refresh` 重连并重探测；`POST /v1/admin/mcp-hands/probe` 可立即手动重探。仍保留手动兜底：`POST /v1/admin/mcp-hands/push-helper {endId, writeConfig, authKey?}` 按 `platformKey`/`recommendedAdapter` 选变体，经 MCP `install_remote_helper`（可选 `authKey` 写入 `tsnetMobile.authKey`）让桥接从 `/v1/mcp-bridge/helper?code=<一次性短码>` 下载（短码绑定端与平台、5 分钟过期、单次使用），更新并持久化 `config.json` 后启动；也可下载 `/v1/admin/mcp-hands/helper-bundle?endId=&platform=&writeConfig=&adapter=` 更新包覆盖安装。平台映射：linux-arm64、linux-x64、win32-x64、darwin-arm64、darwin-x64（`npm run build:tsnet-mobile:all` 或 `scripts/build-tsnet.js --target=<平台>` 构建）；带自动改配置版写入 `connection.adapter`（Hermes），仅隧道版留空。每个 agent 的桥接端口与 `tsnetMobile.localPort` 由 `agentTokens#ensureAgentPorts` 独立分配（首个 8765/18787，之后顺延），同设备多 agent 不共用助手/端口。启用后桥接托管手机侧 `tsnet-mobile` 子进程（`TSNET_MODE=client`，本机 `localHost:localPort` → 经 tailnet 拨号电脑端 `remoteHost:remotePort`；`TSNET_EXIT_ON_STDIN_EOF=1` 防孤儿），崩溃退避重启；本机端口已有同助手监听时 `reused` 复用、释放后接管。推送后代理短时间内主动轮询桥接 `/health` 让管理端尽快看到 `AUTH_URL`/就绪状态；`/v1/admin/mcp-hands` 返回的 `ends[].tsnetMobile`、`ends[].probe`、`autoRemote/autoRemoteState/autoRemoteError` 供管理端显示与打开首次 `AUTH_URL`。

**Skill 书架 zip 化与手动导入**：书架目录 `data/wiki/10-素材/技能书架/`（旧 `data/consciousness/skills/` 自动迁移） 统一保存为 `<技能名>.zip`（含 `SKILL.md` 与资源文件，UTF-8 文件名，deflate/store 标准 zip）；旧的 `<技能名>/` 目录在 `scanShelf` 时自动打包成 zip 并把原目录移入隐藏 `.legacy-dirs/`。`POST /v1/admin/skills/import` 接收 `{filename, dataBase64, overwrite?}`：校验 zip 路径安全、过滤密钥/垃圾文件、要求根目录或单个顶层文件夹内有 `SKILL.md`；同名返回 409 `{conflict:true,name}`，`overwrite:true` 时旧 zip 备份到隐藏 `.backups/` 后覆盖；返回 `{ok,name,displayName,files,bytes,overwritten}`。传送/端领取改为从 zip 按文件读取。`GET /v1/admin/skills` 的技能项增加 `category` 字段（`.shelf.json` 的 `category` > `SKILL.md` frontmatter 的 `category/categories` > 关键词自动分类，兜底「其他」），管理端据此做分类筛选、搜索与排序。
**桥接部件更新/禁用**：桥接新增 `remoteOnly` 配置（持久化到 config.json）。`POST /bridge-component/uninstall`（桥接侧，Bearer token）把 `remoteOnly=true`：`/mcp` 的 `tools/list` 返回空、`tools/call` 拒绝，`toolDefs` 为空；隧道（tsnet-mobile）与 `/fs/raw` 继续工作，因此远程仅保留发消息与传文件。`POST /bridge-component/remote-disable`（Bearer token）停掉并持久化关闭远程助手（`tsnetMobile.enabled=false`），保留桥接工具；代理端 `POST /v1/admin/mcp-hands/disable-remote {endId}` 调它并清掉远程转发/自动推送标记、切回局域网直连。`POST /bridge-component/update` 接收 `{content, supervisor?}`（最新 `bridge.mjs` / 可选 `bridge-supervisor.mjs`）原子写回自身脚本（保留 `.bak-*` 备份）并把 `remoteOnly=false` 恢复工具；若当前由外壳托管（存在 IPC `process.send`），响应 `restartRequested:true` 后通知外壳杀旧内层并拉起新内层，实现自动热重启；否则返回 `restartRequired:true` 需重启桥接/插件。`/health` 响应增加 `remoteOnly`。代理端 `POST /v1/admin/mcp-hands/update-bridge {endId}` / `POST /v1/admin/mcp-hands/uninstall-bridge {endId}` 经桥接控制端点执行禁用（不经 MCP 工具，禁用后仍可用），`GET /v1/admin/mcp-hands` 的 `ends[].mcpRemoteOnly` 与管理端设备行据此显示「桥接已禁用」。`proxy__transfer_file` 不再依赖 MCP 工具探测，只走 `/fs/raw`，卸载后传文件仍可用。

秘书阁把 MCP 手的工具以 `<手id>__<工具名>` 混入模型工具列表（与端执行器同前缀），工具调用经 MCP `tools/call` 直接派发并返回结果；SSE 仍向 `:evt tool_start/tool_result` 发同样的进度事件。管理接口：`GET /v1/admin/mcp-hands` 查看连接状态与工具，`POST /v1/admin/mcp-hands/refresh` 重连并补发 pending 传送。现有 `/v1/end/poll` 端执行器通道保留并存。

## 4. 会话同步与记忆

| 接口 | 说明 |
|---|---|
| `GET /v1/sessions` | 会话列表（id、时间、消息数、参与端） |
| `GET /v1/sessions/:id` | 全量会话记录（messages 含 tool_calls / tool 结果 / 来源端 / 目标端） |
| `GET /v1/health` | 健康与端在线状态（lastSeen < 90s） |

- 代理**不做上下文压缩**：全量保存；两端展示完整记录，压缩策略归客户端。
- **通用多端会话同步（桥接 1.3.3+）**：桥接新增隐藏端点 `POST /session-sync/{capabilities,list,read,write}`（Bearer 鉴权、不暴露给模型），只按 `config.json` 的 `sessionSync.command` 调端侧适配器；适配器自己负责把标准 `SyncConversation` 写进当前客户端聊天列表（`capabilities` 声明 `write/list/read/update/delete/useProxySessionId/supportsToolCalls/supportsImages/maxMessages`；`write` 请求 `{mode:'upsert', proxySessionId, localId?, conversation}` 返回 `{ok, localId, created, messageCount}`，消息带 `syncKey` 幂等）。代理保存 `data/session-sync.json` 绑定表（`sessionId ↔ endId ↔ localId/lastHash`）与每端待同步队列：每轮对话结束后自动入队并推给其他端，桥接连上会补推；管理接口 `GET /v1/admin/session-sync`（各端能力/待同步数/已绑定会话数）、`POST /v1/admin/session-sync/flush {endId?}`、`GET /v1/admin/sessions/:id/sync`（绑定）、`POST /v1/admin/sessions/:id/sync {endId?/endIds?, force?}`（立即写入选定或全部端）。客户端请求带显式本地会话 id 时先按绑定表映射回同一代理会话（新增解析 `X-Hermes-Session-Id` 等客户端自有头）；客户端本地 id 也会被观察记录为别名，后续回写更新同一会话而不是新建。端未配置适配器或声明 `write:false` 时该端只降级为不同步，不影响聊天；客户端存储格式不进代理/桥接主仓。管理接口补充 `POST /v1/admin/session-sync/backfill {endId?/endIds?, limit?}`（把最近没有成功绑定的会话补推入队并立即尝试，默认 20 条/端）；`GET /v1/admin/session-sync` 另返回各端 `failed/lastError/lastErrorAt/acp`；端重连且适配器可用时会把之前 `status:error` 的绑定自动重新入队重试；当前手上下文（currentHand）会提示该端最近一次同步失败原因，提醒端 agent 按契约自修。适配器写入要自行处理客户端唯一约束（如 title 唯一索引重名去重）与写后刷新/重启提示。**ACP 预留（桥接 1.3.4+）**：`/session-sync/capabilities` 可带 `acp: {available,list,read,write,prompt}`，代理归一化并写入状态 `acp` 字段，端声明 `available:true` 时后续优先走 ACP 通道再回落适配器；当前默认 `available:false`，现成 ACP 客户端/会话通道接入前仍以适配器为主。

## 5. 管理接口（供 Electron 管理端）

| 接口 | 说明 |
|---|---|
| `GET/PUT /v1/admin/config` | 配置读写（敏感值掩码）；`upstream` 与默认上游保持同步；PUT 白名单含 `upstreams`/`defaultUpstreamId`/`allowedHosts`，GET→改一项→PUT 不丢其它字段（星号掩码的密钥/token 会按 id 还原为原值） |
| `GET /v1/admin/vault-adapters` | 知识库外部编辑器适配器列表、当前适配器（`consciousness.vaultEditor.adapter`，默认 `obsidian-isolated`）与就绪状态 |
| `POST /v1/admin/vault-adapters/:id/prepare` | 准备指定适配器环境（独立 Obsidian：调用 `setup-obsidian.ps1` 复用副本/私有档案） |
| `POST /v1/admin/vault-adapters/:id/open` | 用指定适配器打开知识库（独立 Obsidian：带隔离环境变量拉起 `Obsidian.exe`） |
| `GET/PUT /v1/admin/upstreams` | 多上游 API 列表（掩码）/ 整表保存 `{upstreams, defaultId}`；第一条或 `defaultId` 为默认主 API，后续流程都用它；空/掩码 key 沿用已存密钥 |
| `GET /v1/admin/onboarding/agents` | 首次引导：扫描本机 agent 软件（OpenClaw/Hermes/OpenBot）与编码客户端个人偏好（Claude Code/Codex/Gemini CLI） |
| `POST /v1/admin/onboarding/import/plan` | 首次引导：为选中来源生成导入计划 `{sourceId, withSkills?}`；doc 条目带 `preview`（改写前后、规则明细、脱敏行数） |
| `POST /v1/admin/onboarding/import/skills` | 首次引导：仅扫描该来源已启用 skill 生成书架选择计划 `{sourceId}` |
| `POST /v1/admin/onboarding/import/apply` | 首次引导：按计划应用导入 `{planId, ids}`（复用迁移备份/台账；偏好文件按软件分节写入 tools.md） |
| `POST /v1/admin/onboarding/assist` | 首次引导 AI 帮写核心文档 `{file, instruction, content?}`（走默认主 API，独立帮写系统提示词，不落盘） |
| `POST /v1/admin/onboarding/prompts/save` | 首次引导保存截取的系统提示词到 tools.md 分节 `{end, content?, software?}` |
| `GET /v1/admin/overview` | 总览（健康、端、工具、会话统计） |
| `POST /v1/admin/setup/probe` | 首次引导连接步骤的本机自检（用当前局域网地址与口令探测 `/v1/health`） |
| `POST /v1/admin/consciousness/test` | 测试候选意识 provider（builtin / mem0）：mem0 会真实请求其 baseUrl（4 秒超时），不可达返回 `ready:false` 与原因 |
| `GET /v1/admin/migration/sources` | 扫描可迁移的意识源（OpenClaw / packed） |
| `POST /v1/admin/migration/plan` | 生成迁移计划（返回 planId） |
| `POST /v1/admin/migration/apply` | 按计划应用迁移 `{planId, ids}`（技能条目整份复制进 skill 书架） |
| `GET /v1/admin/skills` | Skill 书架列表（技能、已接入端、传送记录） |
| `POST /v1/admin/skills/import` | 手动导入技能 zip `{filename, dataBase64, overwrite?}`（路径安全校验、过滤密钥/垃圾文件、同名 409，覆盖先备份 `.backups/`） |
| `POST /v1/admin/skills/delete` | 批量删除技能 `{names}`（先备份到 `.backups/`、清元数据并取消未送达传送；返回 deleted/failed） |
| `POST /v1/admin/skills/deliver-batch` | 批量推送技能到同一端 `{skills, end}`（逐个建传送，返回 results：每项 ok/status/error） |
| `POST /v1/admin/skills/export` | 批量导出技能 `{names}` → 返回原格式文件列表 `{files:[{path:"<技能>.zip", size, dataBase64}]}`（管理端选文件夹逐个写入） |
| `POST /v1/admin/skills/translate` | 翻译技能简介 `{text, target:"zh"|"en"}`（调默认主 API，只返回译文，≤8000 字） |
| `POST /v1/admin/consciousness/kb/html/delete` | 批量删除 HTML 书架文件 `{names}`（先备份到 `40-知识/html书架/.backups/`；同名 `.md` 一起删并自动重建索引；拒绝越界路径） |
| `POST /v1/admin/consciousness/kb/html/upload` | 本地上传 HTML 到 HTML 书架 `{files:[{filename,dataBase64}]}`（与单发入库同逻辑：按 `<title>` 命名、同名先备份旧版、抽 `.md` 建索引；仅 `.html/.htm`，单个≤50MB） |
| `POST /v1/admin/consciousness/kb/html/export` | 批量导出 HTML 书架文件 `{names}` → 原格式文件列表 `{files:[{path, size, dataBase64}]}`（只导 `.html` 本身，不连带 `.md`；越界路径忽略） |
| `POST /v1/admin/consciousness/kb/word/delete` | 批量删除文档书架文件 `{names}`（先备份到 `文本/.backups/`；拒绝越界路径） |
| `POST /v1/admin/consciousness/kb/word/upload` | 本地上传文档到文档书架 `{files:[{filename,dataBase64}]}`（按原文件名入库、同名先备份旧版；仅 `.docx/.doc/.rtf/.wps/.pdf/.txt`，单个≤50MB） |
| `POST /v1/admin/consciousness/kb/word/export` | 批量导出文档书架文件 `{names}` → 原格式文件列表 `{files:[{path, size, dataBase64}]}`（按相对路径保留，越界路径忽略） |
| `GET /v1/admin/embedding/status` | 内置/远端嵌入模型与运行态状态 |
| `POST /v1/admin/embedding/install` | 触发内置嵌入模型下载安装 `{model?}` |
| `POST /v1/admin/skills/deliver` | 把书架技能排给某个已接入端传送 `{skill, end}`（目标为已连接 MCP 手时直接经 `install_skill` 送达） |
| `DELETE /v1/admin/skills/:name` | 删除书架技能：zip 先备份到隐藏 `.backups/`、清 `.shelf.json` 元数据、取消该技能未送达的传送记录（已送达历史保留） |
| `GET /v1/admin/session-sync` | 各端会话同步能力（configured/adapter/capabilities/acp/error）、待同步数、失败数与最近失败原因（failed/lastError/lastErrorAt）、已绑定会话数 |
| `POST /v1/admin/session-sync/flush` | 立即处理会话同步待办（可传 `{endId?}` 限定端） |
| `POST /v1/admin/session-sync/backfill` | 把最近未成功绑定的会话补推入队并立即尝试（`{endId?/endIds?, limit?}`，默认 20 条/端；未配置适配器或声明 `write:false` 的端跳过并返回原因） |
| `POST /v1/admin/sessions/:id/sync` | 把该会话写入指定端（`endId` 或 `endIds`）或全部已配置端的客户端列表；`GET` 同路径查看绑定 |
| `GET /v1/admin/mcp-hands` | MCP 手连接状态与工具清单 + 已接入端列表（只读缓存；桥接连上时立即做一次只读探测，后台每 60 秒刷新健康与只读探测，不再因轮询扫网段） |
| `POST /v1/admin/mcp-hands/refresh` | 重连全部 MCP 手（连上即重做只读环境探测）并补发其遗留的 pending 技能传送 |
| `POST /v1/admin/mcp-hands/probe` | 对已连接桥接立即执行只读 `probe_environment`，返回平台/架构/可写配置候选（管理端「推送手机助手」弹窗里的「重新探测」按钮） |
| `POST /v1/admin/mcp-hands/apply-connection` | 代理端触发已连接桥接的 `apply_connection`，自动把该 agent 模型接口切到本机通道 `{endId}` |
| `POST /v1/admin/mcp-hands/push-helper` | 手动兜底/重试：按探测结果推送远程助手 `{endId, writeConfig, authKey?}`（带自动改配置/仅隧道；缓存缺适配器会重新探测），桥接自行下载并启动；组合安装默认由连上后的自动流程完成，无需手动点 |
| `GET /v1/admin/mcp-hands/helper-bundle` | 第二波更新包 zip（`endId/platform/writeConfig/adapter`；覆盖安装用） |
| `GET /v1/mcp-bridge/helper?code=` | 公开助手二进制下载（免代理 authToken；一次性短码绑定端与平台，5 分钟过期、单次使用） |
| `GET /v1/admin/mcp-hands/guide?endId=&standalone=&withRemote=` | 桥接安装引导：返回精简教程、一句给 agent 的口语（不带长提示词/标记）、建议连接地址、稳定令牌、桥接包 URL 与 `withRemote`（默认 true；false 时口语为只装桥接）；详细步骤由 agent 调 `proxy__bridge_setup` 实时获取 |
| `GET /v1/admin/mcp-hands/bundle?endId=` | 下载该端的桥接打包 zip（bridge.mjs + config.json + README.txt；README 含组合远程说明与自适配契约） |
| `POST /v1/admin/mcp-hands/activate` | 安装引导完成后自动写入该端的桥接连接配置 `{endId, url?, withRemote?}`（复用专属密钥，保存 `mcpHands`（含 `autoRemote`）并立即重连） |
| `POST /v1/admin/mcp-hands/remote-pref` | 预先保存某端的组合远程禁用偏好 `{endId, enabled}`（`mcpHands[].autoRemote`；未激活时保留休眠条目） |
| `GET /v1/mcp-bridge/bundle?code=` | 供 agent 自行下载的打包 zip（免代理 authToken；一次性短码绑定端，5 分钟过期、单次使用；`proxy__bridge_setup` 返回的地址即使用该短码） |
| `GET /v1/admin/prompts` | 各端截取的系统提示词 + 统一提示词 + 输入快照 |
| `POST /v1/admin/prompts/unify` | 手动触发统一提示词重新整理 |
| `GET/PUT /v1/admin/identity/:file` | 核心文档读写（白名单：SOUL/AGENTS/USER/MEMORY/DREAMS.md/tools.md） |
| `GET /v1/admin/identity` | 核心文档 token 统计 + 内置代理环境描述 `environment` |
| `GET /v1/admin/memory/notes` | 每日笔记日期列表 |
| `GET /v1/admin/memory/notes/:date` | 某日笔记内容 |
| `GET /v1/admin/memory/search?q=` | 跨层检索（每日笔记 + 知识库索引） |
| `POST /v1/admin/memory/consolidate` | 兼容接口：手动触发记忆引擎整理（当前流程由夜间回路「梦境整理」覆盖，不再单独提供重复 UI 入口） |
| `GET /v1/admin/consciousness` | 意识机制状态（引擎、统计、同步回路） |
| `GET /v1/admin/consciousness/status` | 同步回路明细（任务时间、上次运行、SQLite、索引/FTS/向量） |
| `POST /v1/admin/consciousness/maintenance` | 手动执行任务 `{task: events\|tidy\|knowledge\|dream\|health\|profile\|backup}` |
| `GET /v1/admin/consciousness/docs/normalize` | 文档整理预览（只读）：待搬运到 tools.md 分节的环境节/路径行/软件专属行 + 待清理的失效项目索引行（敏感行脱敏） |
| `POST /v1/admin/consciousness/docs/normalize` | 执行文档整理 `{apply:true}`（先备份到 archive/normalize-*，写 notes/normalize-*.json 账本；`{apply:false}` 等同预览） |
| `GET /v1/admin/consciousness/health[?generate=1&date=]` | 最新健康巡检报告，或生成一份（只读巡检） |
| `GET /v1/admin/consciousness/archives?reason=` | 会话归档列表（deleted/archived） |
| `POST /v1/admin/consciousness/archives/restore` | 从归档恢复会话 `{sessionId}` |
| `GET /v1/admin/consciousness/recall?q=&topK=&open=1` | 召回（向量→FTS→MEMORY）+ 命中回原文/归档标注 |
| `GET /v1/admin/consciousness/kb/objects` | 知识库注册表对象列表 |
| `DELETE /v1/admin/sessions/:id` | 删除会话：先备份到回收站（`data/backups/session-delete-*`，可从回收站还原），再同步删除 SQLite 事件/节点/归档/索引、会话 JSON 和知识库导出；不再写入会话归档 |
| `POST /v1/admin/sessions/:id/archive\|restore\|pin` | 归档 / 恢复 / 固定会话 |
| `POST /v1/admin/sessions/cleanup` | 清理聊天记录 `{keyword?, keepPinned?, dryRun?}`：按关键词（匹配首句/标题/会话 ID，留空=全部）匹配会话，`dryRun:true` 预览；执行时先整库备份到 `data/backups/session-cleanup-*`，再同步删除 SQLite（事件/节点/归档/索引状态/检索索引）、`data/sessions` JSON、知识库 `20-对话` 导出 md 与注册表登记 |
| `GET /v1/admin/recycle-bin` | 回收站：列出 `data/backups` 下的删除备份（排除日期命名的常规全量备份）、大小、会话/文件数、过期时间与当前保留天数 `recycleBin.retentionDays`（0=不自动删） |
| `PUT /v1/admin/recycle-bin/settings` | 设置自动彻底删除天数 `{retentionDays: 0-3650}`，保存后立即清理已过期备份 |
| `POST /v1/admin/recycle-bin/restore` | 从删除备份还原 `{name}`：聊天清理/单条删除备份还原会话 JSON、`20-对话` 导出、SQLite 事件/节点/归档并同步注册表与索引；对话导出整理备份还原缺失的导出 md |
| `POST /v1/admin/recycle-bin/purge` | 彻底删除一份回收站备份 `{name}`（不可恢复；常规全量备份拒绝删除） |
| `POST /v1/admin/memory/remember` | 手动写入长期记忆（统一写入规则） |
| `POST /v1/admin/consciousness/rebuild-index` | 重建记忆分块索引（增量；`{full:true}` 全量） |
| `GET /v1/admin/consciousness/projects` | 项目档案列表 |
| `GET /v1/admin/consciousness/project?name=` | 项目档案内容 |
| `GET /v1/admin/consciousness/kb` | 知识库各层统计 |
| `GET /v1/admin/consciousness/kb/list?layer=&dir=` | 某层或子目录的一级内容：子文件夹 `dirs[]` + 全部文件 `files[]`（含非 .md，标 `ext`/`markdown`） |
| `GET /v1/admin/consciousness/kb/html` | HTML 书架：列出 `40-知识/html书架/` 下全部 HTML（带磁盘绝对路径与修改时间） |
| `GET /v1/admin/consciousness/kb/word` | Word 书架：列出知识库根目录 `文本/` 下全部文档（.docx/.doc/.rtf/.wps/.pdf/.txt，带磁盘绝对路径与修改时间） |
| `GET /v1/admin/consciousness/kb/file?path=` | 知识库文件内容（.md 原文） |
| `GET/POST /v1/admin/setup` | 引导状态读取 / 步骤标记、完成态 |
| `POST /v1/admin/setup/reset` | 重置引导状态 + 清空全部 agent 接入记录（口令/桥接/登记/截取/tools.md end:* 分节/传送记录/统一提示词），删前备份到 `data/backups/reset-<时间戳>/`；对话、记忆、知识库、核心文档、模型配置保留 |
| `POST /v1/admin/llm/test` | 用候选配置直连模型服务做连通性测试；支持 `{id}` 测已存上游或内联 `{baseUrl, model, apiKey?}` |
| `GET /v1/admin/setup/client-config` | 客户端接入信息（局域网接口地址、访问口令） |
| `GET /v1/admin/agent-connections` | 基础连接：每 agent 专属密钥列表 + API 地址/聊天接口（口令与 agent 一一对应） |
| `POST /v1/admin/agent-connections` | 为某个 agent 生成/复用专属密钥 `{id, name}`（`spa_…`，存 `data/agent-tokens.json`） |
| `POST /v1/admin/agent-connections/:id/confirm` | 新 agent「已连接并发送过测试」：确认已用口令发过消息，挑主系统提示词（忽略起标题等辅助提示词），纠正软件名，并把提示词保存进 tools.md `end:<id>` 分节（已有手改分节不覆盖） |
| `DELETE /v1/admin/agent-connections/:id` | 彻底移除该 agent：口令、桥接配置与转发表、设备登记、截取的提示词、tools.md `end:<id>` 分节、技能传送记录（聊天会话保留） |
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

**数据层（A）**：`transcript_events` 只追加（`{"type":"user"|"assistant","content"}`）；`session_nodes` 记录逻辑会话（归档/固定/闲置）；`session_transcript_archives`（zstd+sha256，reason=deleted|archived）与 `session_transcript_cold_archives`（大会话分片）承载归档；`session_transcript_index_state` 支撑增量索引。管理端单条删除先备份进回收站（`data/backups/session-delete-*`，可还原）再同步移除 SQLite 事件/节点/归档/索引、会话 JSON 与知识库导出，不写入会话归档；归档单独走归档表可恢复；归档 ≠ 删除；cron/subagent 会话只归档不删。

**注入层（B）**：意识根 `data/consciousness/` 的四份核心文档（`SOUL/AGENTS/USER/MEMORY`）按固定顺序**每轮无条件注入**；只读内置基线 `BASELINE_PROMPT` 并入 `AGENTS.md` 注入块，不落可编辑文件。默认不做每文件截断；`consciousness.injectionLimits` 可 opt-in 配置每文件 token 上限，未配置时仅在上限总量超过 `coreTokenBudget` 时告警。`tools.md` 按当前手筛选注入，`getSystemPrompt()` 优先返回它（有内容时旧 `unified.md` 仅作回退且 `unify` 不覆盖；`promptInfo.source='tools'`），返回前附加注入说明：这是客户端软件的工具/格式约定参考，其中“你是某 Agent/软件/模型”等身份描述不覆盖 SOUL 与基线人格。当前手信息块（`currentHandBlock`）明确：当前手那一节已注入通常无需重读，查其他分节优先 `proxy__core_read` 的 `section`，整篇分页严格沿 `nextOffset`（可同轮并发相邻多段）；其他手授权只对用户本轮明确点名有效；随请求 `tools` 下发的本地工具走原生 `tool_calls`，未下发的本地提示词工具才走正文 XML。统一提示词仅承载各端“手/环境”（meta v3）。MEMORY/USER 唯一写入口遵守五条硬约束：一条一事、不写推导、写入前查重、超上限淘汰最旧、核心文件不加日期。

**蒸馏层（C）**：每日记忆为原日志；`.dreams/session-corpus/` 抽近两天 user/assistant 语料 → **Light/REM/Deep 三段**分别落盘 `memory/dreaming/*`，候选带 confidence 与证据（文件:行号）；证据不可解析或低于阈值不晋级；空跑（Promoted 0）是正常表现，且**不调模型**。

**检索层（D）**：索引源 = `transcript_events`（sessions）+ 知识库独有分区（10/30/40/50/60）；20-对话、每日记忆、dreaming 产物、corpus、核心文档一律不入索引。400/80 token 分块；FTS5(trigram) + 向量（sqlite-vec vec0，缺失回退 BLOB+余弦；默认内置小模型（中文 bge-small-zh-v1.5、英文按需安装 bge-small-en-v1.5），可配 Ollama/OpenAI 兼容）；meta 变化即全量重建；召回顺序 **向量 → FTS → MEMORY 判断 → 回原文**；已归档/已删明确标注；孤儿向量行清理。

**知识库与双向维护（E）**：唯一写入网关（uid → 校验 → 落盘 → 注册表 `70-系统/Registry` → 事件 `70-系统/Events`）；`00-规则/` 为权威规则层（7 个文件，bootstrap 播种），各分区 README 仅四行指针（两者不入索引/注册表/lint）；20-对话 按规则导出（导出日命名、`archived: true` frontmatter、`🧑/🌙` 正文）；50-派生分 `Synthesis/` 与 `Memory/`，派生页需 ≥2 个可解析源 uid。每日维护链：事件消费 → 补漏 → 双向对齐（外部删 `20-对话` md → 会话压档后从原文移除）→ 注册表自愈 → 去空段 → 索引去尸 → 主题派生（限 N 页）→ 结构 lint（只报告）。

**运维层（F）**：事件消费每 15 分钟（失败死信）；23:00 会话整理（默认 `tidy.policy=assistant` 助理型：普通会话闲置 ≥12h 归档、长期会话 ≥7d、cron/subagent ≥2h；可选 `archive-30d` 项目型、`legacy` 旧分档、`off`；永不自动删除，pinned/main/指定键永不处理）；23:15 知识库维护；23:30 梦境；08:30 健康巡检（只读，仅生成报告；含规则查重）；周日 22:00 画像；每 3 天备份（SQLite + md + 本地 Git）。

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
- **请求边界（所有接口）**：服务端在路由前校验 `Host`，只接受回环/本机网卡地址、运行中的 tailnet（`100.x` / `*.ts.net`）与当前 cloudflared quick 隧道主机，以及 `config.allowedHosts` 里的命名隧道域名；其余 403（防 DNS 重绑定）。带 `Origin` 的浏览器跨源请求只允许来源主机在同一白名单内并回显该来源，不再下发通配 `Access-Control-Allow-Origin: *`；原生客户端与 Electron 主进程 IPC 请求没有 `Origin`，不受影响。失败鉴权按 IP+口令摘要限流（10 次/分钟，超限 429 + `Retry-After`），`/v1/mcp-bridge/*` 公开下载按 IP 限流（30 次/分钟）；`/v1/health` 未带有效口令只返回 `{ok, uptime}`，带有效口令才带 `ends` 设备列表。`/v1/admin/llm/test` 只在测试地址与已保存上游一致时使用已保存的 API Key，自定义地址必须本次显式提供 Key（或 `noKey:true`），并剔除 `extraHeaders` 里的鉴权头。
