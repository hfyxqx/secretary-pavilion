# 秘书阁 · Secretary Pavilion

**一个智能体意识，跨设备、跨 agent 客户端共用（不限端数）。**

不同的 AI agent 客户端（DSH Go、Operit、Hermes 或其他 OpenAI 兼容工具）各有各的界面、工具和运行环境，也各自维护自己的人格、记忆和会话；手机换到电脑，或者换一个客户端，往往就像换了一个人。

秘书阁是一个本地运行的智能体意识中枢：它接管这些客户端原本发给模型的请求，把客户端各自的系统提示词与记忆替换成同一套统一意识（只保留各家的工具与格式约定），让所有设备、所有客户端共用同一份人格、记忆、知识库和会话——换客户端只是换一只手，背后始终是同一个它。

跨设备执行也在同一套意识里：通过可选的端侧 MCP 桥接，在其中一端说话时，可以在用户授权下调用其他设备的工具——读写文件、执行命令、安装技能，还能在设备之间流式传文件；手机上说一句，也能让电脑上的那只手动起来。

底座只是没有自我意识的基座模型；秘书阁在请求进入模型之前，把**一整套意识机制**（人格文档、每日记忆、项目档案、知识库、夜间整理回路）装配进去，不依赖任何客户端自带的记忆，也不需要外部 App。

意识采用双层结构：**SQLite 是权威层，Obsidian 知识库是镜像层**，夜间任务维持两边同步——完全自持、无需外部 App。

## 项目状态与声明

- **实验性项目（WIP）**：个人学习与研究性质的项目，仍在快速迭代；结构、接口与数据格式可能发生破坏性变更，不提供生产环境的稳定性或兼容性承诺。
- **安全边界**：默认面向本机、可信局域网或私有 tailnet 使用。项目包含执行命令、读写文件、远程协助和代理转发等能力，**不要直接暴露到公网**；确需远程访问时请自行配置独立认证与隧道，并自行评估风险。
- **密钥与数据**：API Key、管理口令、各端专属密钥、会话记录与知识库数据只保存在你本机的 `server/config.json` 与 `data/` 中，不随仓库分发；本仓库不包含任何真实密钥或个人数据。
- **第三方组件**：接入的 agent 客户端、模型服务与工具（如 Hermes、Operit、DSH Go、Obsidian 等）各自遵循其原有许可与条款，与本项目无隶属、合作或背书关系。
- **免责声明**：本软件按“现状”提供，不附带任何明示或暗示的担保；因使用本软件产生的任何数据丢失、服务中断或其他损失由使用者自行承担。详见 [LICENSE](LICENSE)。

## 结构

```
根目录
├── server/      代理服务（零依赖，Node.js ≥ 24 + node:sqlite，ESM）
├── desktop/     Electron 独立管理端（配置 / 测试 / 管理，不跳浏览器）
├── scripts/     启动与工具链：mock、迁移、独立 Obsidian、收尾改名
├── docs/        协议文档（PROTOCOL.md）
├── tools/       构建产物与便携工具（tsnet、独立 Obsidian 副本；不入库）
├── data/        运行时数据（意识根、知识库 vault、状态库、会话、提示词；不入库）
├── 项目介绍.md  项目定位、价值与功能全景
└── LICENSE      MIT 许可证
```

## 快速开始

### 一键启动（推荐）

双击桌面快捷方式「秘书阁」（或仓库根目录 `start-all.bat`）：

- 桌面快捷方式经隐藏 VBS 启动：不弹 cmd 控制台，启动进度显示在 Electron 窗口里
- 启动：代理（18787）→ 管理端窗口；首次打开进入 6 步引导（TA 是什么 → 接入模型 API → 意识引擎 → 导入已有意识 → 核心文档与流程 → 连接第一台 agent）
- 关闭管理端窗口只会折叠到任务栏托盘，代理继续运行；右键托盘可选择「仅关闭窗口」或「彻底关闭（同时停止代理）」
- 已运行的服务会自动跳过，不会重复启动；开发调试需要 mock 时用 `start-all.bat --with-mock`
- 日志写入 `logs/`；停止全部服务运行 `stop-all.bat`
- 首次使用若管理端依赖缺失会自动安装（npmmirror 镜像）

### 手动启动（本地闭环，无需真实模型与真实客户端）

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

### 独立知识库（纯 Markdown；默认用独立 Obsidian 打开）

知识库本体是 `data/wiki` 下的纯 Markdown，不依赖特定编辑器。外部编辑器的检查、准备、预设写入和打开统一走适配器契约（`server/src/vaultAdapters/`），配置项 `consciousness.vaultEditor.adapter` 默认 `obsidian-isolated`（独立 Obsidian）；可替换为其他适配器实现。管理端知识库页按当前适配器显示打开按钮，未准备时会列出缺什么并提供「准备环境」。

```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup-obsidian.ps1   # 准备项目自带副本 + 独立档案
scripts\open-vault.bat                                                # 手动打开 data\wiki
```

- 运行期只使用项目自己的 `tools\obsidian\`（不读不写系统安装目录或固定盘符）；独立配置档案在 `data\obsidian\User\`（启动器重定向 USERPROFILE/APPDATA/TEMP）
- `setup-obsidian.ps1` 会优先复用已有的 `tools\obsidian\`；副本缺失时自动探测本机已安装的 Obsidian，探测不到可用 `-AppSource "<Obsidian目录>"` 指定
- 不读写系统 `%APPDATA%\obsidian`，不登记、不触碰你已有的 vault，可与系统 Obsidian 同时运行
- Obsidian 升级：用新版来源重跑 `setup-obsidian.ps1 -AppSource "<Obsidian目录>" -Force`

## 管理端（Electron）

```bash
cd desktop
npm install
npm run dev
```

页面（三组）：日常（概览 / 对话 / 它记得什么 / 书架）、接入（Agent 与工具 / 模型 / 远程访问）、维护（核心文档 / 知识库 / 夜间回路与健康 / 迁移 / 回收站 / 设置）；首次使用走分步引导。

- 浅色冷雾灰 + 墨青主题，设置里可切明暗、主题色、密度与字号
- 换页：整页从点击的侧栏项位置弹出，叠加左侧上下边角的非线性形变；侧栏高亮条非线性加速滑动并带惯性回弹
- 侧栏、窗口、托盘与桌面快捷方式统一使用矢量阁楼图标；默认隐藏滚动条（仍可用滚轮/触控板滚动）
- Skill 书架支持卡片点击后缩放弹出完整简介、默认最近放入、底部等宽「删除/传送」、删除（zip 先备份到 .backups/，清元数据并取消未送达传送）；聊天里单发 .html 附件自动存进 40-知识/html书架/（内嵌标准 `#sp-xl-md` 双版本 Markdown 载荷时同步抽出同名 `.md` 并自动入索引）、单发 .docx/.doc/.rtf/.wps/.pdf/.txt 文档自动存进根目录 文本/（不调模型，自动回执）；设置页「重置引导状态」会清空引导标记与全部 agent 接入记录（先备份到 data/backups/reset-*）
- 「核心文档」页（原「它是谁」）可编辑人格、做事准则、用户画像、软件提示词与整理日志；知识库按层浏览会列出子文件夹与全部文件名（非 .md 只显示文件名），侧栏「书架」合并 Skill / HTML / Word 三个书架切换，HTML 书架列出 `40-知识/html书架/`、Word 书架列出 `文本/`，点击卡片用系统默认软件打开
- 对话页支持按关键词预览后清理（同时清理 SQLite、会话 JSON、`20-对话` 导出、注册表与检索索引，先整库备份）；单条「删除」先备份进侧栏「回收站」再同步清理，不再进入会话归档；回收站支持还原、彻底删除与自动彻底删除天数（`recycleBin.retentionDays`，默认 30 天，0 = 不自动删）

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

管理台侧边栏「远程访问」（首次引导结束后配置）：

- **内置 Tailscale（默认推荐）**：代理内置 tsnet 节点（首次自动下载便携 Go 并编译，约几分钟），登录一次 Tailscale 后，手机/平板用 Tailscale（或 NovaScale 这类内置客户端）同账号即可访问 `http://100.x.x.x:18787/v1/chat/completions`。电脑无需安装系统级 Tailscale 客户端。登录页打不开外网时，可在管理端「远程访问」待登录卡片直接填 Tailscale 授权密钥（`tskey-auth-…`，后台 Settings → Keys 生成）完成登录；给手机推送远程助手时也可填授权密钥免扫码。
- **Cloudflare 临时地址**：一键开启 `https://xxx.trycloudflare.com` 公网隧道（自动下载 cloudflared），每次启动地址会变，用完请关闭；也支持命名隧道 Token。
- 任一方式启用前会要求生成访问口令；客户端连接远程地址时须携带 `Authorization: Bearer <口令>`。
- **手机端连接步骤**（管理端「远程访问」页按 agent 列出远程接入信息）：① 先启用内置 Tailscale 或 Cloudflare 临时地址。② 在「远程接入信息（按 agent）」里找到对应 agent，复制它的远程地址（Base URL 或完整端点）和专属密钥。③ 打开手机上的 agent 客户端，在模型 / API 设置里填该 agent 的地址和口令；Tailscale 通道手机装 Tailscale / NovaScale 并登录同一账号，Cloudflare 通道无需额外 App。④ 发一句「你好」后回管理端「Agent 与工具」看到该 agent 在线即接通。手机不想装 Tailscale 时可走桥接「推送远程助手」，就绪后在远程访问页拿该 agent 的手机本机地址（`http://127.0.0.1:<mobilePort>/v1`）。
- **两波远程助手（第一波 MCP、第二波按探测选助手）**：第一波 `sp-bridge-*.zip` 只含 `bridge.mjs + config.json + README.txt`（`tsnetMobile.enabled=false`、`connection.adapter=''`），任何有 Node/MCP 的宿主都能装（Operit proot / Hermes 机器 / DSH Go 等有 Node+MCP 的宿主都能装）。桥接连上后代理自动经 MCP 调只读 `probe_environment`（平台/架构/是否 proot/Termux、候选配置是否存在且可写，不读配置内容/密钥），管理端Agent 与工具页据此显示目标平台，并在「推送远程助手」中选择 **带自动改配置版**（`writeConfig=true`）或 **仅隧道版**：后端 `POST /v1/admin/mcp-hands/push-helper` 让桥接 `install_remote_helper` 从 `/v1/mcp-bridge/helper?code=`（一次性短码，绑定端与平台、5 分钟过期、单次使用）拉取对应平台二进制、落盘、更新并持久化 `config.json` 后托管启动；也可手动下载 `/v1/admin/mcp-hands/helper-bundle?endId=&platform=&writeConfig=&adapter=` 的更新包覆盖安装。第一波安装引导默认把桥接与客户端启动绑定（通用写法：把桥接注册为当前客户端自己的 MCP server，用 `--stdio` 随客户端启停；教程和提示词不写任何客户端的专属配置格式或默认路径，只用通用自适配契约 +「当前客户端：X」说明环境；不建开机自启/后台常驻）；仅同设备手可手动开启“关闭客户端后也保持连接”。推送助手时可选填 Tailscale 授权密钥（写入 `tsnetMobile.authKey`，桥接 1.2.3 生效）；桥接附件读取工具与 `/fs/raw` 支持文档类附件，`/fs/raw` 的 GET/HEAD/hash 按 `attachmentPathMap` 解析虚拟路径。第一波提示词包含「自适配契约」：agent 用自身环境/权限决定安装与常驻方式，并在桥接 `config.json` 的 `connection` 设为 `{adapter:'custom', command:'<改配置脚本命令>'}`；脚本读取 `SP_BASE_URL`、`SP_API_KEY`、`SP_MODEL`（及 `SP_CONNECTION_JSON`）后自行备份并改写自己的模型配置（Hermes 也保留内置 `hermes` 适配器）。第二波只按平台选二进制（平台映射 linux-arm64 / linux-x64 / win32-x64 / darwin-arm64 / darwin-x64；`npm run build:tsnet-mobile` 构建 linux/arm64，`npm run build:tsnet-mobile:all` 或 `node scripts/build-tsnet.js --target=<平台>` 构建其余平台，均为静态二进制）；带自动改配置时使用探测到的 `recommendedAdapter`（`custom` 或 `hermes`），仅隧道版留空。每个 agent 独立桥接端口与本地助手端口（8765 / 18787 起）；首次启动在 agent 行点「扫码登录」授权一次，就绪后该 agent 模型接口指向自己的 `http://127.0.0.1:<mobilePort>/v1`；带自动改配置版写入探测到的 `connection.adapter`（`custom` 或内置 `hermes`），可再点「下发远程配置」。
- 排障：个别网络会拦截 `*.trycloudflare.com` 的本机 DNS 解析，这不影响手机/其他网络访问；内置 Tailscale 无需公网 DNS。
- 安全边界（1.3.0 起）：服务端校验 `Host`/`Origin` 白名单（不再通配 CORS；命名隧道域名可写入 `config.allowedHosts`），失败鉴权与公开下载限流，`/v1/health` 未鉴权只返回存活；引导第 6 步与「Agent 与工具」都只发**专属密钥**（不是管理口令），专属密钥只能读自己参与的会话、默认不能写核心文档；安装包与助手的公开下载走一次性短码，不再把长期口令放进 URL；桥接 1.3.0 的 `/fs/raw` 与 `fs_read_attachment` 只允许 `roots` / `attachmentPathMap` 范围内路径并要求 sha256，代理不再用 `exec dd` 读附件。桥接 1.3.1 新增 `/bridge-component/remote-disable`（供管理端「禁用远程」使用）并修复 Windows 下 `tsnet-mobile` 助手路径缺少 `.exe` 的问题。桥接 1.3.2 改为统一由 `bridge-supervisor.mjs` 外壳启动内层 `bridge.mjs`：客户端 MCP 与常驻自启都指向外壳，更新部件时只替换内层并自动热重启，不再需要重启客户端（已有旧安装换装上外壳需要一次重启）。桥接 1.3.3 新增通用多端会话同步宿主（`sessionSync.command` + 隐藏 `/session-sync/*` 端点），端侧 agent 按 `proxy__session_sync_setup` 契约自适配，代理自动维护绑定表与待同步队列；桥接 1.3.4 的会话同步能力响应预留 `acp` 字段（默认 `available:false`，后续有现成 ACP 通道时优先），主线增加失败绑定重连自动重试、`POST /v1/admin/session-sync/backfill` 与对话页「补推同步」、同步失败状态可见与当前手提示，适配器写入需自行处理客户端唯一约束（如标题重名）并在写后提醒刷新客户端。
- **代理端下发远程配置**：对支持桥接的 agent，代理端可调用 `POST /v1/admin/mcp-hands/apply-connection`（管理端Agent 与工具页「下发远程配置」按钮）经 MCP 调用桥接的 `apply_connection`；当前 Hermes 适配器会把 `~/.hermes/config.yaml` 的 `model` 段改成 `provider: custom`、`base_url: http://127.0.0.1:<本 agent 手机助手端口>/v1`、`api_key: <专属密钥>`（原文件先备份 `.sp-bak-*`，其它配置与注释保留）。其它 agent 由第一波提示词里的自适配契约解决（agent 自备 `custom` 脚本，不再逐个硬编码适配器）；DSH Go 也支持 MCP，可同样走第一波桥接 + 自适配 + 第二波推送。

## 核心机制

六部件已全部落地（A 原文存储 / B 注入 / C 蒸馏 / D 检索 / E 知识库双向维护 / F 运维）：

- **A 会话原文（唯一事实源）**：`transcript_events` 只追加；`session_nodes` 逻辑会话（归档/固定/闲置时间）；两种归档——`session_transcript_archives`（zstd + sha256，reason=deleted|archived）与 `session_transcript_cold_archives`（大会话分片）；`session_transcript_index_state` 续接。管理端单条「删除」先备份进回收站（`data/backups/session-delete-*`，可还原）再同步移除 SQLite 事件/节点/归档/索引、会话 JSON 与知识库导出，不再写入会话归档；「归档」独立走归档表可恢复；归档 ≠ 删除；**cron/subagent 会话只归档不删**。
- **B 注入层**：SOUL→AGENTS（内置基线并入 AGENTS 块）→USER→MEMORY **每轮无条件注入**；默认不截断（`consciousness.injectionLimits` 可 opt-in 每文件 token 上限，超 `coreTokenBudget` 只告警）。`tools.md` 按当前手筛选注入，并在开头注明“客户端软件的工具/格式约定参考，不覆盖 SOUL/基线人格”；当前手说明还会提示 tools.md 已注入通常无需重读、查其他分节优先 `section`、整篇严格沿 `nextOffset` 分页、跨手授权仅本轮有效、原生 `tools` 走 `tool_calls` 而未下发本地工具才走 XML。核心文档唯一写入口 `memoryWrite`：一条一事、不写推导、查重、不加日期、超上限淘汰最旧并回报；三入口（梦境晋级 / `记住：` / 手动按钮）格式一致。
- **C 蒸馏层**：`memory/YYYY-MM-DD.md` 每日原日志 → `.dreams/session-corpus/` 语料切片（近两天 user/assistant，滤 cron）→ **Light / REM / Deep 三段**（各自落盘 `memory/dreaming/*`），候选带 confidence 与证据（文件:行号）；证据不可解析或低于阈值不晋级；**宁可空跑（Promoted 0）**；每周日 22:00 画像回顾。
- **D 检索层**：索引源严格限定为 `transcript_events`（sessions）与知识库独有分区（10/30/40/50/60）——**20-对话/daily/dreaming/corpus/核心文档不入索引**；已归档会话**保留索引并标注 `archived`**（有意设计：已结束的对话最需要被回顾，同权召回）。400/80 token 分块；FTS5(trigram)+触发器 + 向量通道（sqlite-vec vec0，缺失自动回退 BLOB+余弦；嵌入默认内置小模型（中文 bge-small-zh-v1.5，英文按需安装 bge-small-en-v1.5，可配 Ollama/OpenAI 兼容端点）；**vec0 扩展缺失时首次启动后台自动下载**——Windows，`consciousness.vector.autofetch=false` 或环境变量 `SECRETARY_VEC_AUTOFETCH=0` 可关，失败 24h 内不重试，也可手动 `npm run fetch:sqlite-vec`；`SECRETARY_VEC_DLL` 可指定自定义扩展路径）；meta（model/dims/chunkingVersion/scopeHash）变更即全量重建；**召回 = 向量 → FTS → MEMORY 判断 → 回原文**（已归档/已删明确标注）；索引去尸 + 孤儿向量行清理。
- **E 知识库与双向维护**：唯一写入网关（uid → 校验 → 落盘 → 注册表 → 事件流）；`vault/70-系统/{Registry,Events,Logs,Health,reports,Vectors}`；**规则层 `00-规则/`**（`_index/权限/触发/命名/分区规则/synthesis-rules/retention` 七个权威文件，由 bootstrap 播种）与各分区四行 README 指针——规则/README **不入索引、不参与注册表与 lint**；20-对话 导出按规则（**导出日命名**、`uid/type/source/created/session_id/archived` frontmatter、`🧑 用户/🌙 智能体` 正文）；50-派生分 `Synthesis/`（跨素材）与 `Memory/`（预留）；一级目录编号为 00-规则 / 10-素材 / 20-对话 / 30-背景 / 40-知识 / 50-派生 / 60-文献 / 70-系统（旧编号启动时自动迁移）；10-素材/技能书架 存 Skill 书架 zip，40-知识/{智能体学习,html书架} 存学习记录与 HTML 教学文件，根目录 文本/ 存 Word/PDF 等文档（启动时旧 html知识点 自动更名迁移）。每日维护链：事件消费 → 六步（补漏 → 双向对齐（**外部删 20-对话 md → 会话压档后从原文移除**；去残留/重复/孤儿）→ 注册表自愈 → 去空段 → 索引去尸 → 主题派生（**≥2 个可解析源 uid**、每轮限 N 页））→ **结构 lint（只报告）**。
- **F 运维层**：`events` 每 15 分钟消费（失败进死信）；23:00 会话整理（**默认助理型**：普通会话闲置 ≥12h 归档 / 连续多天长期会话 ≥7d / cron·subagent ≥2h；可切 `archive-30d` 项目型 30 天、`legacy` 旧 token×idle 分档、`off` 关闭；归档导出 20-对话、原文与索引保留，续聊收到新消息自动回到活跃；pinned、main、指定键永不处理，助理型永不自动删除）；23:15 知识库维护；23:30 梦境；08:30 健康巡检（**只报告不修改**：注册表/溯源/三表行数/死块/未审文档/归档体积/**规则查重**）；周日 22:00 画像；每 3 天备份（SQLite VACUUM INTO + md 复制 + `data/` 本地 Git 版本，索引/日志 gitignore）。
- SQLite 权威层 `data/state/consciousness.sqlite`（node:sqlite，WAL）；Obsidian vault 仍为人类可读镜像层。
- **会话**：代理全量保存；续会话严格按显式会话 id 一一对应（通用解析：`X-Session-Id` / `X-Conversation-Id` / `X-Chat-Id` / `X-Thread-Id` / `X-Client-Session-Id` 等请求头，或 `body.session_id` / `conversation_id` / `chat_id` / `thread_id` 等 body/metadata/query 同名键；服务端下发的 `s_...` 原样沿用，其他原始 id 按端命名空间成 `c_<端id>_<原id>` 防跨端冲突），缺失或对不上就新建会话，不按消息内容猜。
- **工具路由 / 提示词自组织 / 进度回传**：同前（各端工具按前缀路由；system 截取合并为统一提示词；进度注入 SSE）。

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

`data/`、`tools/`、`logs/`、`server/config.json` 均不入库：意识内容与私人数据只在本机。仓库只带机制代码、空骨架与构建/迁移脚本，对外文档只保留 README、项目介绍与协议文档（过程性设计/交接文档不随仓库分发）。**开发期间 `data/` 保持空态（不放个人资料）**；正式启用时用迁入脚本导入个人意识数据。

## 验证状态

本地闭环已通过（`npm test` node:test 220 用例 + `npm run test:e2e` 13 项）：原子归档/恢复与删除链路、冷分片去重、分档整理、外部删除反删、六步维护、注册表自愈、三段梦境（证据校验/空跑零调用）、增量索引（未变跳过/嵌入失败自动回补/短词降级）、事件 file+offset 游标（limit 边界不重放）、FTS+向量召回与回原文、去尸与孤儿清理、健康只读、备份、事件死信、流式对话端到端（多行 data / CRLF / 尾帧）、vec0 向量后端端到端（自动准备判定与节流、建表/读写检索、缺失确定性回退）、单发 HTML 通用占位解析与附件路径映射、通用会话标识续接、聊天清理与回收站/单条删除还原、通用会话同步（绑定/续聊映射/失败重连重试/补推/ACP 预留能力透传）、装桥接提示词直连模型。**开发期间本地数据保持空态**：六件套为占位，记忆 / 项目 / 参考 / 会话 / 索引全空，不放个人资料；正式启用时用迁入脚本导入。知识库为空结构，由机制按对话逐步写入。真实客户端双端、内置 Tailscale 远程与跨设备传文件已在真实设备上实测（见 项目介绍.md）；Mem0 远程记忆服务仍未做真机接入验证。
