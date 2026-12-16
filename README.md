# 外脑知识库 (MCP) — External Brain Knowledge Base for CodexHost

面向 [CodexHost](https://github.com/BytePioneer-AI/codex-host) 多 Agent 群聊与单聊的独立外接知识库插件（`manifestVersion: 2`，支持 **Codex Desktop** 与 **CH Web**），纯 Node 22.5+ 原生 `node:sqlite`（含 FTS5 `trigram` + 真实 `bm25()`）实现，**零第三方依赖、零外部数据库运维、零侵入 Host 主干**。

结合多个社区标杆开源项目的架构经验深度打磨：

- 借鉴 [MaxKB](https://github.com/1Panel-dev/MaxKB)：**知识库 → 文档 → 分段/索引 → 关联问题（Problem）** 数据模型、多供应商模型管理与**命中测试（Hit Test）**；
- 借鉴 [QMD](https://github.com/tobi/qmd)：SQLite FTS5 真实 `bm25()` 排序、知识库级 **Agent Context** 检索上下文、`intent` 消歧意图、批量拉取 `kb_batch_get`、带行号按需直读与 MCP 工具 `readOnlyHint`/`destructiveHint` 语义标注；
- 借鉴 [OpenViking](https://github.com/volcengine/OpenViking) 与 [Basic Memory](https://github.com/basicmachines-co/basic-memory)：分层外脑按需展开（L0 摘要 → L1 大纲目录 → L2 原文行段）、**`[[wikilinks]]` 双向知识图谱**（正向引用 / 反向链接 / 相关文档）与**修订历史无损回滚**；
- 借鉴 [mcp-memory-service](https://github.com/doobidoo/mcp-memory-service)：**知识缺口雷达（Search Gaps）自动闭环**、写入防重保护与无密钥便携 JSON 备份。

## 核心特性（v1.1.0）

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
| `kb_search` | `Read-Only` | 外脑混合检索（BM25 / 向量 RRF / 可选 Rerank），支持 `intent`、`tags`、`ext`、`minScore` 过滤 |
| `kb_list_docs` | `Read-Only` | 浏览知识库中的外脑索引卡目录、版本、命中数与源文件健康状态 |
| `kb_get_doc_index` | `Read-Only` | 读取单篇完整索引卡（摘要、大纲、关联问题、双向 `[[wikilinks]]` 图谱与路径指针） |
| `kb_batch_get` | `Read-Only` | 单次批量读取多篇索引卡（最多 20 篇），显著降低群聊 Agent 往返轮次 |
| `kb_read_content` | `Read-Only` | 按需读取原文片段/分段；纯文本支持 `startLine` + `maxLines` 行号或 `docId:start:max` 简写，PDF 返回路径与页码提示 |
| `kb_get_gaps` | `Read-Only` | 拉取当前知识库高频未命中/低分知识缺口列表，便于 Agent 主动协助补齐 |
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
npm test        # 运行零配置外脑索引、BM25+向量/重排、图谱/修订/备份、MCP 9 工具、非阻塞启动全套单测
npm run pack    # 校验版本与静态安全扫描，打包 dist/group-knowledge-base-v1.1.0.zip
npm run preview # 启动本地交互预览（同时展示完整管理页与模拟群聊右侧栏）
```

## 界面预览

| 知识库索引卡与群聊右侧栏 | MaxKB 风格命中测试与 MCP 召回透视 |
| --- | --- |
| ![知识库与群聊右侧栏](assets/screenshot-main.png) | ![命中测试](assets/screenshot-hittest.png) |

## 开源协议

本项目基于 **GNU Lesser General Public License v3.0 only (`LGPL-3.0-only`)** 开源：

- 协议正文见 [LICENSE](LICENSE)
- LGPL-3.0 补充引用的 GPL-3.0 条款全文见 [COPYING.GPL-3.0.txt](COPYING.GPL-3.0.txt)
