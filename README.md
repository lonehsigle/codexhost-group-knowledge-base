# 外脑知识库 (MCP) — External Brain Knowledge Base for CodexHost

面向 [CodexHost](https://github.com/BytePioneer-AI/codex-host) 多 Agent 群聊与单聊的独立外接知识库插件（`manifestVersion: 2`，支持 **Codex Desktop** 与 **CH Web**），纯 Node 22.5+ 原生 `node:sqlite`（含 FTS5 `trigram` + 真实 `bm25()`）实现，**零第三方依赖、零外部数据库运维、零侵入 Host 主干**。

结合多个社区标杆开源项目的架构经验深度打磨：

- 借鉴 [MaxKB](https://github.com/1Panel-dev/MaxKB)：**知识库 → 文档 → 分段/索引 → 关联问题（Problem）** 数据模型、多供应商模型管理与**命中测试（Hit Test）**；
- 借鉴 [QMD](https://github.com/tobi/qmd)：SQLite FTS5 真实 `bm25()` 排序、知识库级 **Agent Context** 检索上下文、`intent` 消歧意图、批量拉取 `kb_batch_get`、带行号按需直读与 MCP 工具 `readOnlyHint`/`destructiveHint` 语义标注；
- 借鉴 [OpenViking](https://github.com/volcengine/OpenViking) 与 [Basic Memory](https://github.com/basicmachines-co/basic-memory)：分层外脑按需展开（L0 摘要 → L1 大纲目录 → L2 原文行段）、**`[[wikilinks]]` 双向知识图谱**（正向引用 / 反向链接 / 相关文档）与**修订历史无损回滚**；
- 借鉴 [mcp-memory-service](https://github.com/doobidoo/mcp-memory-service)：**知识缺口雷达（Search Gaps）自动闭环**、写入防重保护与无密钥便携 JSON 备份。

## 核心特性（v1.2.1）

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

## MCP 工具清单（9 个，含标准 Annotations）

| 工具名 | 权限标注 | 说明 |
| --- | --- | --- |
| `kb_list` | `Read-Only` | 列出当前群聊或全局可用知识库、索引模式、文档数及 `agentContext` 指南 |
| `kb_search` | `Read-Only` | 外脑混合检索（BM25 / 向量 RRF / 可选 Rerank），支持 `intent`、`tags`、`ext`、`minScore` 过滤，并自动只读联查群记忆返回纠错覆盖预警 |
| `kb_list_docs` | `Read-Only` | 浏览知识库中的外脑索引卡目录、版本、命中数与源文件健康状态 |
| `kb_get_doc_index` | `Read-Only` | 读取单篇完整索引卡（摘要、大纲、关联问题、双向 `[[wikilinks]]` 图谱、路径指针；Folder MOC 卡同时返回 `folderChildren`） |
| `kb_batch_get` | `Read-Only` | 单次批量读取多篇索引卡（最多 20 篇），显著降低群聊 Agent 往返轮次 |
| `kb_read_content` | `Read-Only` | 按需读取原文片段/分段；纯文本支持 `startLine` + `maxLines` 行号或 `docId:start:max` 简写，PDF 返回路径与页码提示 |
| `kb_get_gaps` | `Read-Only` | 拉取当前知识库高频未命中/低分知识缺口列表（自动附带 `group-memory` 关联线索 `memoryClues`），便于一键补齐 |
| `kb_upsert_index` | `Write` | 沉淀群聊结论或新建/更新索引卡；内置防重保护（`force: true` 跳过），支持 `resolveGapId` 自动闭环知识缺口 |
| `kb_feedback` | `Write` | 标记检索结果 `helpful` / `stale` 并可附加改进 `comment`，沉淀人工或 Agent 校准线索 |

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
npm test        # 运行零配置索引、文件夹/压缩包、群记忆三层脑联动、BM25+向量/重排、MCP 隔离与回归全套 17 项测试
npm run pack    # 校验版本、市场体积上限与静态安全扫描，打包 dist/group-knowledge-base-v1.2.1.zip
npm run preview # 启动本地交互预览（内置模拟 group-memory 数据库、示例文件夹与群共享记忆接口）
```

## 界面预览

| 知识库索引卡与群聊右侧栏 | MaxKB 风格命中测试与 MCP 召回透视 |
| --- | --- |
| ![知识库与群聊右侧栏](assets/screenshot-main.png) | ![命中测试](assets/screenshot-hittest.png) |

## 开源协议

本项目基于 **GNU Lesser General Public License v3.0 only (`LGPL-3.0-only`)** 开源：

- 协议正文见 [LICENSE](LICENSE)
- LGPL-3.0 补充引用的 GPL-3.0 条款全文见 [COPYING.GPL-3.0.txt](COPYING.GPL-3.0.txt)
