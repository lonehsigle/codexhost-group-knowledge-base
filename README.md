# 外脑知识库 (MCP) — External Brain Knowledge Base for CodexHost

面向 [CodexHost](https://github.com/BytePioneer-AI/codex-host) 多 Agent 群聊与单聊的独立外接知识库插件（`manifestVersion: 2`，支持 **Codex Desktop** 与 **CH Web**），纯 Node 22.5+ 原生 `node:sqlite`（含 FTS5 `trigram`）实现，**零第三方依赖、零外部数据库运维、零侵入 Host 主干**。

借鉴 [MaxKB](https://github.com/1Panel-dev/MaxKB) 的**知识库 → 文档 → 分段/索引 → 关联问题（Problem）**体系、**模型供应商管理**与**命中测试（Hit Test）**体验，同时针对 Coding Agent 群聊场景打造了「**零配置索引优先、PDF 零解析、按图索骥直读、CodexHost 会话协助导入**」的外脑架构。

## 核心特性

- **零配置外脑索引模式（默认开箱即用，无需向量模型）**
  - 不配置任何 Embedding 模型即可直接导入 **PDF、Markdown、TXT、本地目录、URL 或笔记**；
  - 对 PDF 等二进制文件**不做重解析**，以结构化**「外脑索引卡（Index Card）」**形式新建保存（标题、核心摘要、章节/页码大纲、MaxKB 风格关联问题、标签、使用备注、真实本地文件路径），并自动同步生成人类可读的 `indexes/<kbSlug>/<shortId>.index.md` 与 `INDEX.md` 索引文件；
  - **双轨文件保存**：本机路径导入默认只存路径引用（`file_ref`，不复制原文件，并带 `stale`/`missing` 原文件健康检测）；Web 拖拽上传自动落盘至扩展托管目录 `vault/`（`vault_file`）获得真实本机路径，保证群聊 Agent 同样可直接查阅原件。
- **CodexHost 会话协助导入（免填第三方 LLM API Key）**
  - 自动通过 `<CODEXHOST_DATA_DIR>/cli-credentials.json` 纯 HTTP 桥接本机已就绪的 CodexHost 会话 Agent（支持下拉切换 Codex / Claude Code / Gemini 等 Harness）；
  - 选定一个或多个本地 PDF / Markdown / 目录（或直接拖拽上传）即可发起只读协助会话，由 Agent 通读文件后生成候选索引卡草案，并支持在抽屉内**追加微调指令多轮迭代**与跳转原生会话深链，确认后一键批量入库。
- **可选向量与重排模型平滑升级（Hybrid RAG）**
  - 在插件「模型设置」页可按需配置 OpenAI 兼容、Ollama 本地（如 `bge-m3`）、硅基流动 SiliconFlow、阿里云百炼 DashScope、Jina Rerank 等模型，支持一键连通性测试与向量维度自动探测；
  - 向量以 `Float32Array` BLOB 存入本地 SQLite，对未解析 PDF 的索引卡同样生效；对 Markdown / 纯文本支持按标题智能分段，检索自动升级为 **FTS5 + 向量 RRF 混合排序 + 可选 Rerank**，并内置 MaxKB 风格**命中测试**调试面板。
- **独立本地 MCP 服务 + 群聊按需挂载与一键接入**
  - 监听 `127.0.0.1:39745`（支持热切端口与可选 Bearer Token，校验 `Host`/`Origin` 防 DNS Rebinding），同时兼容 **Streamable HTTP**、**Legacy SSE** 与零依赖 `mcp-stdio-bridge.mjs`；
  - 支持总入口 `/mcp`（传 `roomId` 或 `threadId` 自动反查当前群挂载的知识库）、单群硬隔离端点 `/mcp/room/<roomId>` 与单库直连端点 `/mcp/kb/<slug>`；
  - 恒定暴露 7 个精炼外脑 MCP 工具（`kb_list`、`kb_search`、`kb_list_docs`、`kb_get_doc_index`、`kb_read_content`、`kb_upsert_index`、`kb_feedback`）与 MCP Resources，不撑爆群聊上下文；
  - 同时提供 **CH Web 群聊右侧栏常驻 Tab**（原地勾选本群挂载库、快速查外脑、快捷建索引、一键复制配置）与 **Desktop & Web 通用完整管理台**。

## MCP 一键接入示例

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

## 本地开发、测试与打包

需要 Node.js 22.5+（内置 `node:sqlite`），无第三方依赖：

```bash
npm test      # 运行零配置外脑索引、向量/重排混合检索、会话协助导入、MCP 协议与隔离全套单测
npm run pack  # 校验版本与静态安全扫描，打包 dist/group-knowledge-base-v1.0.0.zip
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
