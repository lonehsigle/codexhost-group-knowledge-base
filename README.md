# 外脑知识库 (MCP) — External Brain Knowledge Base for CodexHost

面向 [CodexHost](https://github.com/BytePioneer-AI/codex-host) 多 Agent 群聊与单聊的独立外接知识库插件（`manifestVersion: 2`，支持 **Codex Desktop** 与 **CH Web**），纯 Node 22.5+ 原生 `node:sqlite`（含 FTS5 `trigram` + 真实 `bm25()`）实现，**零第三方依赖、零外部数据库运维、零侵入 Host 主干**。

结合多个社区标杆开源项目的架构经验深度打磨：

- 借鉴 [MaxKB](https://github.com/1Panel-dev/MaxKB)：**知识库 → 文档 → 分段/索引 → 关联问题（Problem）** 数据模型、多供应商模型管理与**命中测试（Hit Test）**；
- 借鉴 [QMD](https://github.com/tobi/qmd)：SQLite FTS5 真实 `bm25()` 排序、知识库级 **Agent Context** 检索上下文、`intent` 消歧意图、批量拉取 `kb_batch_get`、带行号按需直读与 MCP 工具 `readOnlyHint`/`destructiveHint` 语义标注；
- 借鉴 [OpenViking](https://github.com/volcengine/OpenViking) 与 [Basic Memory](https://github.com/basicmachines-co/basic-memory)：分层外脑按需展开（L0 摘要 → L1 大纲目录 → L2 原文行段）、**`[[wikilinks]]` 双向知识图谱**（正向引用 / 反向链接 / 相关文档）与**修订历史无损回滚**；
- 借鉴 [mcp-memory-service](https://github.com/doobidoo/mcp-memory-service)：**知识缺口雷达（Search Gaps）自动闭环**、写入防重保护与无密钥便携 JSON 备份。

## 核心特性（v1.6.0）

> **v1.6.0 适配 CodexHost `v0.57`–`v0.65+` 与 `group-task-board` v1.9.0 后台委派联动**
>
> - **适配轻量协作模式与 v0.65+ 群聊元数据**：`backend/rooms.mjs` 完整解析 PR `#2901`/`#2902` 的 `lightweightMode` / `lightweightActive`、`custom:<filename>` 群头像、`createdByThreadId` 与已变为可选的 `formerSeatHistoryVersion`；MCP `kb_list` 输出与结构化响应同步呈现轻量协作状态。
> - **无缝承接 `group-task-board` v1.9.0 后台委派完整报告**：`kb_task_staging(action="write")` 接收后台委派自动写入的完整研究/执行报告并建立全文暂存索引（供同群 `kb_search` 以 `stagingHits` 分层检索、并支持一键独立拷贝转正入正式外脑库）；`kb_task_staging(action="list")` 同步回传对应任务的 `taskBackgroundState`。
> - **只读看板桥接感知后台运行态**：`TaskBoardBridge` 新增只读解析 `task.background` 状态，自动跳过仍在后台排队/运行/待回答中的任务（避免中途半成品误入「待沉淀交付」抽屉），并在同群任务联查（`searchTasks`）与状态统计中透出 `backgroundState`、`backgroundReadOnly`、`backgroundReportPath` 与 `backgroundRunningCount`。

> **v1.5.0 适配 CodexHost `v0.50`–`v0.56.0`（仍兼容更早版本）**
>
> - **沉淀的交付物不再随 worktree 清理丢失**：`v0.56` 支持一键清理托管 Git worktree。任务产物若位于托管 worktree 中，沉淀时会拷贝一份存入外脑；超过 50 MiB 的文件和目录仍为路径引用，并在卡片备注中提示。Agent 通过 `kb_upsert_index` 登记 worktree 内的路径时会收到提醒。
> - **相对路径产物可以定位**：按负责人工作目录、群工作目录、其他成员工作目录的顺序查找；找不到时原样保留。
> - **会话协助会提示待答问题**：会话向你提问时，管理台显示问题和选项，并可打开该会话作答。等待期间不计入 10 分钟超时，总时长上限为 60 分钟。
> - **「在 CodexHost 中打开会话」在所有入口可用**：手机或其他电脑上的 CH Web 在当前浏览器内跳转，桌面端由 CodexHost 独立客户端打开。
> - **派单与建单文案不再误唤醒群成员**：除 `@成员` 外，`@!成员`（插话）、全角 `＠成员` 和成员链接也会转为普通文字；邮箱和 `@types/node` 这类包名保持原样。
> - **主题跟随宿主**：修正了引用不存在的宿主颜色变量的问题，CH Web 主面板和右侧栏现在使用宿主当前的背景、文字和边框颜色。
> - **补齐 Harness 名称**：CodeBuddy、Command Code、Devin、Qoder CN、DeepSeek Harness。
> - **未使用 `ctx.notifications`**：它要求在清单中声明 `permissions`，而 `v0.50` 之前的宿主会因此拒绝安装整个插件。

> **v1.4.0 全面适配 CodexHost `v0.49.0`（兼容 `v0.45–v0.49+` 及更早版本平滑降级）**：后端接入严格 JSON 清洗、2 MiB IPC 载荷保护与 `<1s` 快速关停；群聊模型升级支持 `formerThreadIds` 四级历史席位反查、前缀 `roomId`/`threadId` 解析与远端镜像群/Peer 隔离；会话协助内置 23+ 款最新 Harness 并接入有界并发 `ctx.harnesses.describe`；CH Web 全面支持 `watchGroups` 热刷新、`openMain` 快捷进管理台、`openThread` 原生跳转、`data-cx-color-scheme`/`--cx-page-*` 亮暗主题同步、右侧栏动态缺口标题、`v0.49` 独立主面板 `Escape` 捕获防误关，以及兄弟插件单扩展隔离下的右侧 Strip 兜底跳转；打包门禁与官方 `hostExtensionManifestV2Schema` 完全对齐。

> **v1.3.0 与群聊任务看板（[`codexhost-group-task-board`](https://github.com/lonehsigle/codexhost-group-task-board)）友好协同、按群临时协作暂存区与单装无损降级**：同时安装本插件与任务看板时自动打通「任务执行 WIP 暂存 → 独立拷贝转正/交付沉淀入外脑 → 群聊上下文分层联查 → 知识缺口一键派单」完整闭环，并与 `group-memory` / `group-task-board` 三方群共享记忆逐字节零冲突共存；**仅安装本插件时自动无损降级**，零创建暂存目录、隐藏所有联动入口，检索、MCP 与协议保持纯净零额外开销。

- **与群聊任务看板（`group-task-board`）协同提效 & 单装无损降级（新增）**
  - **群任务临时协作暂存区（按群懒创建隔离目录 & `kb_task_staging`）**：在扩展数据目录下为任务协作预备物理与逻辑双隔离的临时目录 `staging/task-board/<roomId>/`（`0o700`/`0o600` 权限、单文件 2 MiB / 单群 50 MiB 配额、严格防路径穿越）及 `is_staging = 1` 独立暂存库——**仅在双装且首次写入草稿时按群懒创建**，日常零污染正式 `vault/` 与知识缺口统计；支持覆写/追加写入、全文自动分块供同群 `kb_search` 以独立 `stagingHits` 分层召回（不挤占正式 Top-K、不抑制缺口雷达）、一键**独立拷贝转正**至正式外脑库（保留 `staging-origin:` 溯源，清理暂存不影响正式资产），以及按已完成任务一键安全清理并自动回收空目录；
  - **任务交付产物一键沉淀（严格只读，绝不改动看板文件）**：自动探测同机 `<CODEXHOST_DATA_DIR>/host-extension-data/group-task-board/boards/*.json`，在管理台顶栏（`📋 从任务看板沉淀` 抽屉双子标签「已完成交付沉淀 / 临时协作暂存区」）与 CH Web 群聊右侧栏展示待沉淀任务与暂存草稿；一键将已完成/含产物任务的交付文件按 `file_ref`/`url` 零复制建卡（Markdown 自动提取大纲、PDF 零解析直挂；托管 worktree 内的文件改为独立拷贝），同时生成自动 `[[doc-xxxxxx]]` 双向互链的任务总结卡，并自动标记/去重已入库项；
  - **群聊检索只读联查同群任务（严格按群隔离、无 `@` 误唤醒）**：`kb_search`、`POST /query`、命中测试与群聊右侧栏在同群上下文中自动附带相关进行中/已完成任务及产物路径，自动剥离负责人和文本中的前导 `@` 避免误唤醒群成员；支持传 `includeTaskBoard: false` / `includeStaging: false` 显式关闭，且不传 `roomId` 或跨群时绝不泄露其他群任务与暂存稿；
  - **知识缺口一键派发看板任务（MCP 直建 + 优雅降级）**：在管理台「知识缺口雷达」与右侧栏缺口列表中，一键通过 `group-task-board` 官方本地 MCP（`group_task_create`）将高频未命中缺口派发为本群待办任务（自动附带 `gapId` 与群记忆线索）；当任务看板 MCP 离线或开启 Bearer Token 保护时，自动优雅降级为复制无 `@` 的委派建单文案；
  - **三方群共享记忆零冲突共存 & 右侧栏深链跳转**：外脑导航卡（`<!-- group-kb:... -->`）自动识别并逐字节保留人工笔记、`<!-- group-memory:... -->` 与 `<!-- group-task-board:start -->` 协议段，按 4 KiB 剩余预算自适应压缩；群聊右侧栏支持点击任务直达 `task-board` 标签（`rightSidebar.openTab("task-board", { params: { roomId, taskId } })`）并响应 `context.params` / `onParamsChange` 跨插件深链检索；
  - **单装 100% 无损降级**：未安装 `group-task-board` 时，不创建任何 `staging/` 目录或暂存库、MCP `tools/list` 仅暴露原 9 工具（不注册 `kb_task_staging`）、所有任务看板与暂存区 UI 完全不渲染，群协议、MCP `instructions` 与检索输出保持原样、零额外 IO 开销。

> **v1.2.1 稳定性、安全加固与体验打磨**：修复中文长路径 POSIX PAX `x`/`g` `.tar.gz` 字节偏移截断与伪造 `uncompSize` Zip Bomb 防护；消除批量导入 `O(N²)` 索引镜像重写与列表查询 N+1；补全 18 种代码后缀全文直读与分段对齐；强化 MCP Scoped 端点（`kb_feedback` / `resources/read`）硬隔离、畸形 URI `400` 容错、`/query/kb/<slug>` 与 SSE 优雅关停；群记忆联查按项目路径精准隔离、导航卡自动清洗标记并按 4 KiB 剩余预算自适应压缩；修复 Rerank 原始 logit 归一化、缺失文件检索降权，以及前端草稿防丢、手动 Room ID 勾选保活、暗黑模式对比度与移动端布局适配。

- **文件夹目录与压缩包开箱即用（新增）**
  - **本机文件夹零复制挂载 & 增量同步**：输入本地目录路径即可递归扫描建索引（不复制原文件），自动跳过 `.DS_Store`、`__MACOSX`、`.git`、依赖目录及符号链接；随时点击 **「增量同步」** 即可自动为新增文件建卡、刷新变更文件大纲（完整保留人工撰写的备注与关联问题）并将已删文件标为 `missing`；
  - **浏览器选择 / 拖拽整个文件夹**：支持 `<input webkitdirectory>` 与拖放区递归读取文件夹，按原始相对目录层级落盘 `vault/<kbSlug>/bundles/...` 并批量建索引；
  - **拖拽 / 上传 `.zip` / `.tar.gz` / `.tgz` / `.tar` 压缩包**：纯 Node 22 原生 `Buffer + node:zlib` 零依赖解包（内置防 Zip Slip 路径穿越、防 Zip Bomb 解压上限与中文文件名容错），自动落盘托管并一键批量入库；
  - **自动生成目录总览图谱卡（Folder MOC）**：每次目录/压缩包入库自动维护一张 `dir_ref` 总览索引卡，包含子目录结构与全部子文件的 `[[doc-xxxxxx]]` 双向互链，MCP `kb_get_doc_index` 读取 MOC 卡时一并返回 `folderChildren` 子文件清单；含 PDF 时提供一键 **「✦ 交给会话补全 PDF 摘要与页码」**。
- **与群记忆（`group-memory` / 群共享记忆）三层脑深度联动（新增）**
  - **外脑导航卡零冲突同步**：在「群聊挂载」页和群聊右侧栏一键将本群已挂载外脑目录同步进 CodexHost 原生群共享记忆，采用独立标记段 `<!-- group-kb:v1:<gap>:<sha256> --> ... <!-- group-kb:end -->`，逐字节保留人工笔记与 `group-memory` 的 `<!-- group-memory:... -->` 段落，内置 4 KiB 字节预算可视化、手工修改防覆盖保护与一键撤回；
  - **只读联合召回与纠错覆盖预警**：`kb_search`、轻量 `POST /query`、管理台命中测试与群聊右侧栏默认只读桥接同机 `group-memory` SQLite（严格 `readOnly: true` 短句柄，严格按群隔离绝不跨群泄露），当命中最新 `[correction]` / `[rule]` / `[decision]` 时在结果顶部醒目预警 **「⚠️ 群记忆最新校正/规则优先于较旧外脑文档」**；
  - **温记忆 ↔ 冷外脑双向流转**：
    - *温 → 冷*：顶栏 **「🧠 从群记忆沉淀」** 抽屉复刻 `group-memory` 权重与半衰期衰减公式，自动识别高赞、置顶、4 KiB 溢出与衰减预警条目一键升格归档；知识缺口雷达同步反查 `group-memory` 线索并支持 **「✦ 用群记忆补齐」** 一键闭环消除缺口；
    - *冷 → 温*：任意外脑索引卡支持点击 **「提炼红线」**，一键生成严格匹配 `group-memory` 提取正则的单行规则（`规则：...（详见外脑 [doc-xxxx]）`），发到群聊即可被自动收录。

- **零配置外脑索引模式 + 真实 FTS5 BM25 检索（默认开箱即用）**
  - 不配置任何 Embedding 模型即可直接导入 **PDF、Markdown、TXT、本地目录、URL 或笔记**；
  - 对 PDF 等二进制文件**不做重解析**，以结构化**「外脑索引卡（Index Card）」**形式新建保存（标题、核心摘要、章节/页码大纲、MaxKB 风格关联问题、标签、使用备注、真实本地文件路径），并自动同步生成人类可读的 `indexes/<kbSlug>/<shortId>.index.md` 与 `INDEX.md` 索引文件；
  - **SQLite FTS5 真实 `bm25()` + 消歧意图 + 元数据过滤**：支持按 `tags`、`ext`（如 `.pdf`/`.md`）、`parseMode` 过滤，支持 `intent` 场景消歧与单库可调 `keywordWeight` / `defaultMinScore`，并自动随搜索结果回传知识库级 `agentContext` 协作指南；
  - **双轨文件保存**：本机路径导入默认只存路径引用（`file_ref`，不复制原文件，带 `stale`/`missing` 原文件健康检测）；Web 拖拽上传自动落盘至扩展托管目录 `vault/`（`vault_file`）获得真实本机路径，保证群聊 Agent 同样可直接查阅原件。
- **知识缺口雷达（Knowledge Gap Radar）与自动闭环**
  - 群聊 MCP 搜索、右侧栏检索或命中测试出现 0 命中或低分（`< 0.22`）时，自动按查询去重沉淀为「待补齐知识缺口」并统计高频次数；
  - 管理台「命中测试」页与群聊右侧栏均可直接查看缺口，一键点击 **「+ 补建索引卡」** 或 **「✦ 会话补齐」**，新索引卡保存后自动将对应缺口标记为已闭环解决。
- **双向 `[[wikilinks]]` 知识图谱与修订历史回滚**
  - 在索引卡摘要或备注中写入 `[[文档标题]]` 或 `[[docId]]` 即可自动建立双向引用，详情抽屉「关联图谱」标签展示**正向引用 / 反向链接 / 共享标签与问题推荐**并支持一键无缝跨卡跳转；
  - 每次更新自动留存快照（每卡保留最近 20 个版本），可在「修订历史」标签随时一键无损恢复到任意历史版本；
  - Agent 或接口写入时内置相似度防重检测（默认拦截疑似重复并提示候选 `docId`，传 `force: true` 可强制新建）。
- **CodexHost 会话协助导入（免填第三方 LLM API Key）**
  - 自动通过 `<CODEXHOST_DATA_DIR>/cli-credentials.json` 纯 HTTP 桥接本机已就绪的 CodexHost 会话 Agent（支持下拉切换 Codex / Claude Code / Gemini 等 Harness）；
  - 选定一个或多个本地 PDF / Markdown / 目录（或直接拖拽上传）即可发起只读协助会话，由 Agent 通读文件后生成候选索引卡草案，支持在抽屉内**追加微调指令多轮迭代**与跳转原生会话深链，确认后一键批量入库。
- **可选向量与重排模型平滑升级 + 便携 JSON 备份**
  - 在「模型设置」页按需配置 OpenAI 兼容、Ollama 本地（如 `bge-m3`）、硅基流动 SiliconFlow、阿里云百炼 DashScope、Jina Rerank 等模型，支持连通性测试与向量维度自动探测；
  - 向量以 `Float32Array` BLOB 存入本地 SQLite，对未解析 PDF 索引卡同样生效；对 Markdown / 纯文本支持按标题智能分段，自动升级为 **FTS5 BM25 + 向量 RRF 混合排序 + 可选 Rerank**；
  - 支持一键导出/导入**不含任何 API 密钥的便携 JSON 备份**，轻松跨机迁移或团队共享知识库。
- **独立本地 MCP 服务、直调 HTTP `/query` 与加固架构**
  - **非阻塞启动与本地权限加固**：`activate(ctx)` 毫秒级同步返回避免 Host 启动超时；SQLite 数据库与 `mcp-runtime.json` 自动设置 `0o600` 权限；
  - 监听 `127.0.0.1:39745`（支持热切端口与可选 Bearer Token，校验 `Host`/`Origin` 防 DNS Rebinding），同时兼容 **Streamable HTTP**、**Legacy SSE**、零依赖 `mcp-stdio-bridge.mjs` 以及轻量 HTTP 直调接口 `POST /query`；
  - 支持总入口 `/mcp`（传 `roomId` 或 `threadId` 自动反查当前群挂载的知识库）、单群硬隔离端点 `/mcp/room/<roomId>` 与单库直连端点 `/mcp/kb/<slug>`；
  - 同时提供 **CH Web 群聊右侧栏常驻 Tab**（自动同步宿主深色主题与中英文，支持原地挂载、快速查外脑、缺口补建与快捷建卡）与 **Desktop & Web 通用完整管理台**（支持 `/` 快捷聚焦搜索、`Esc` 关闭抽屉）。

## MCP 工具清单（单装 9 个，协同任务看板时动态扩展为 10 个，含标准 Annotations）

| 工具名 | 权限标注 | 说明 |
| --- | --- | --- |
| `kb_list` | `Read-Only` | 列出当前群聊或全局可用知识库、索引模式、文档数及 `agentContext` 指南 |
| `kb_search` | `Read-Only` | 外脑混合检索（BM25 / 向量 RRF / 可选 Rerank），支持 `intent`、`tags`、`ext`、`minScore`、`includeTaskBoard`、`includeStaging` 过滤，自动只读联查群记忆返回纠错覆盖预警，双装任务看板时同步附带同群相关任务与独立分层 WIP 暂存稿（`stagingHits`，无 `@`） |
| `kb_list_docs` | `Read-Only` | 浏览知识库中的外脑索引卡目录、版本、命中数与源文件健康状态 |
| `kb_get_doc_index` | `Read-Only` | 读取单篇完整索引卡（摘要、大纲、关联问题、双向 `[[wikilinks]]` 图谱、路径指针；Folder MOC 卡同时返回 `folderChildren`） |
| `kb_batch_get` | `Read-Only` | 单次批量读取多篇索引卡（最多 20 篇），显著降低群聊 Agent 往返轮次 |
| `kb_read_content` | `Read-Only` | 按需读取原文片段/分段；纯文本支持 `startLine` + `maxLines` 行号或 `docId:start:max` 简写，PDF 返回路径与页码提示 |
| `kb_get_gaps` | `Read-Only` | 拉取当前知识库高频未命中/低分知识缺口列表（自动附带 `group-memory` 关联线索 `memoryClues`），便于一键补齐 |
| `kb_upsert_index` | `Write` | 沉淀群聊结论或新建/更新索引卡；内置防重保护（`force: true` 跳过），支持 `resolveGapId` 自动闭环知识缺口 |
| `kb_feedback` | `Write` | 标记检索结果 `helpful` / `stale` 并可附加改进 `comment`，沉淀人工或 Agent 校准线索 |
| `kb_task_staging` | `Write`（双装按需启用） | 群任务临时协作暂存区专用工具（仅检测到 `group-task-board` 且非单库端点时注册）：支持 `info`、`write`（覆写/追加并自动建全文索引）、`list`、`promote`（独立拷贝转正进正式外脑库并支持 `resolveGapId`）与 `cleanup`（按任务/已完成状态安全清理） |

## MCP 与轻量 HTTP 直调示例

- **Codex CLI (`~/.codex/config.toml`)**：
  ```toml
  [mcp_servers.external-brain-kb]
  url = "http://127.0.0.1:39745/mcp"
  ```
- **按群聊硬隔离接入**：
  ```toml
  [mcp_servers.external-brain-kb]
  url = "http://127.0.0.1:39745/mcp/room/<roomId>"
  ```
- **Claude Code**：
  ```bash
  claude mcp add --transport http external-brain-kb "http://127.0.0.1:39745/mcp"
  ```
- **轻量直调 `POST /query`（脚本 / Hook / Webhook 无需 MCP 握手）**：
  ```bash
  curl -X POST "http://127.0.0.1:39745/query" \
    -H "Content-Type: application/json" \
    -d '{"query":"支付回调验签","intent":"后端错误码排查","ext":".pdf","topK":5}'
  ```
  同样支持群聊隔离路径 `POST /query/room/<roomId>` 与单库路径 `POST /query/kb/<slug>`。

## 本地开发、测试与打包

需要 Node.js 22.5+（内置 `node:sqlite`），无第三方依赖：

```bash
npm test        # 运行零配置索引、文件夹/压缩包、群记忆与任务看板双装/单装降级、暂存区全链路、CodexHost v0.49–v0.56 专项适配、BM25+向量/重排与 MCP 隔离全套测试
npm run pack    # 校验 v0.56 Manifest Schema、样式同步守卫、体积上限与静态安全扫描，打包 dist/group-knowledge-base-v1.5.0.zip
npm run preview # 启动本地交互预览（内置模拟 group-memory、group-task-board 看板与本地 mock MCP、示例文件夹与三方群共享记忆）
```

## 界面预览

| 知识库索引卡与群聊右侧栏 | MaxKB 风格命中测试与 MCP 召回透视 |
| --- | --- |
| ![知识库与群聊右侧栏](assets/screenshot-main.png) | ![命中测试](assets/screenshot-hittest.png) |

## 开源协议

本项目基于 **GNU Lesser General Public License v3.0 only (`LGPL-3.0-only`)** 开源：

- 协议正文见 [LICENSE](LICENSE)
- LGPL-3.0 补充引用的 GPL-3.0 条款全文见 [COPYING.GPL-3.0.txt](COPYING.GPL-3.0.txt)
