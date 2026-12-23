import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { deflateRawSync, gzipSync } from "node:zlib";
import { parseArchiveBuffer } from "../backend/archive.mjs";
import {
  buildAdaptiveKbNavCard,
  buildKbNavigationCardBody,
  formatDocAsGroupMemoryLine,
  GroupMemoryBridge,
  projectKbNavCard,
} from "../backend/group-memory-bridge.mjs";
import { activate, guardIpcResponse } from "../backend/index.mjs";
import { McpKnowledgeServer } from "../backend/mcp-server.mjs";
import { embedDocument, formatSearchHitsMarkdown, searchKnowledgeBases } from "../backend/retrieval.mjs";
import {
  extractGroupRoomId,
  extractThreadId,
  findGroupRoomByThreadId,
  getGroupRoom,
  listGroupRooms,
} from "../backend/rooms.mjs";
import { formatHarnessLabel, KNOWN_HARNESS_LABELS, SessionAssistManager } from "../backend/session-assist.mjs";
import { KnowledgeBaseStore, toJsonSafe } from "../backend/store.mjs";
import {
  GROUP_TASK_BOARD_MARKER_END,
  GROUP_TASK_BOARD_MARKER_START,
  TaskBoardBridge,
  stripLeadingAt,
} from "../backend/task-board-bridge.mjs";
import { buildGroupBrainProtocol, buildMcpSnippets } from "../shared/format.mjs";

async function createTempEnv() {
  const root = await mkdtemp(path.join(os.tmpdir(), "ekb-test-"));
  const hostDataDir = path.join(root, "codexhost-data");
  const extDataDir = path.join(hostDataDir, "host-extension-data", "group-knowledge-base");
  const groupsDir = path.join(hostDataDir, "mapping-store", "groups");
  const docsDir = path.join(root, "docs");
  await mkdir(extDataDir, { recursive: true });
  await mkdir(groupsDir, { recursive: true });
  await mkdir(docsDir, { recursive: true });
  return {
    root,
    hostDataDir,
    extDataDir,
    groupsDir,
    docsDir,
    async cleanup() {
      await rm(root, { recursive: true, force: true });
    },
  };
}

async function startMockJsonServer(handler) {
  const srv = createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    const body = bodyText ? JSON.parse(bodyText) : {};
    await handler(req, res, body);
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const { port } = srv.address();
  return {
    url: `http://127.0.0.1:${port}`,
    async close() {
      await new Promise((resolve) => srv.close(resolve));
    },
  };
}

test("Zero-config External Brain mode: PDF zero-parse index, Markdown outline, .index.md mirror & health check", async () => {
  const env = await createTempEnv();
  try {
    const pdfPath = path.join(env.docsDir, "gateway-manual.pdf");
    const mdPath = path.join(env.docsDir, "auth-spec.md");
    await writeFile(pdfPath, Buffer.from("%PDF-1.7\n% binary placeholder\n%%EOF\n"));
    await writeFile(
      mdPath,
      "# OAuth 令牌续期规范\n\n介绍自动续期流程。\n\n## 401 重试策略\n遇到 401 自动调用 refresh_token。\n",
    );

    const store = await new KnowledgeBaseStore(env.extDataDir).init();
    const defaultKb = store.listKnowledgeBases()[0];
    assert.equal(defaultKb.slug, "default-brain");

    // 1. Index a PDF without parsing
    const pdfDoc = await store.createDocumentIndex({
      kbId: defaultKb.id,
      sourceType: "file_ref",
      filePath: pdfPath,
      title: "支付网关手册",
      summary: "说明聚合支付下单、异步通知与验签错误码。",
      outline: [
        { title: "回调签名算法", level: 1, hint: "P12-P18" },
        { title: "错误码对照表", level: 1, hint: "P19-P25" },
      ],
      problems: ["支付回调签名怎么校验？", "40012 错误码是什么意思？"],
      tags: ["pdf", "支付"],
    });

    assert.equal(pdfDoc.parseMode, "index_only");
    assert.equal(pdfDoc.status, "index_only");
    assert.equal(pdfDoc.filePath, pdfPath);
    assert.equal(pdfDoc.problems.length, 2);

    // Verify human-readable .index.md mirror exists
    const cardMirrorPath = path.join(store.indexesDir, defaultKb.slug, `${pdfDoc.shortId}.index.md`);
    const mirrorContent = await readFile(cardMirrorPath, "utf8");
    assert.match(mirrorContent, /支付网关手册/u);
    assert.match(mirrorContent, /P12-P18/u);
    assert.match(mirrorContent, /支付回调签名怎么校验/u);

    // Verify kb_read_content does NOT parse PDF and returns filePath hint
    const pdfExcerpt = await store.readDocumentExcerpt(pdfDoc.id);
    assert.equal(pdfExcerpt.readableAsText, false);
    assert.equal(pdfExcerpt.filePath, pdfPath);
    assert.match(pdfExcerpt.hint, /Zero-Parse External Brain/u);

    // 2. Index a Markdown file with automatic heading outline prefill
    const mdDoc = await store.createDocumentIndex({
      kbId: defaultKb.id,
      sourceType: "file_ref",
      filePath: mdPath,
      problems: ["令牌过期怎么刷新？"],
      tags: ["oauth"],
    });
    assert.equal(mdDoc.title, "OAuth 令牌续期规范");
    assert.ok(mdDoc.outline.some((o) => o.title.includes("401 重试策略")));

    const mdExcerpt = await store.readDocumentExcerpt(mdDoc.id, { heading: "401 重试" });
    assert.equal(mdExcerpt.readableAsText, true);
    assert.match(mdExcerpt.content, /refresh_token/u);

    // 3. Zero-config retrieval hits unparsed PDF via 2-char CJK query and MaxKB related problem
    const hitShort = await searchKnowledgeBases(store, { query: "支付" });
    assert.equal(hitShort.effectiveMode, "index");
    assert.equal(hitShort.hits[0].docId, pdfDoc.id);

    const hitProblem = await searchKnowledgeBases(store, { query: "40012 错误码" });
    assert.equal(hitProblem.hits[0].docId, pdfDoc.id);
    assert.ok(hitProblem.hits[0].reasons.includes("problem"));

    // 4. Web drag-and-drop upload goes into vault/ and preserves real filePath
    const uploadedDoc = await store.createDocumentIndex({
      kbId: defaultKb.id,
      upload: {
        fileName: "architecture.pdf",
        base64Data: Buffer.from("%PDF-1.4\n%%EOF").toString("base64"),
      },
      summary: "系统总体架构 PDF",
    });
    assert.equal(uploadedDoc.sourceType, "vault_file");
    assert.ok(uploadedDoc.filePath.startsWith(store.vaultDir));

    // 5. Health check detects stale & missing source files
    await writeFile(mdPath, "# OAuth 令牌续期规范 v2\n新增更多内容。\n");
    await unlink(pdfPath);
    const health = await store.checkDocumentsHealth(defaultKb.id);
    assert.ok(health.changes.some((c) => c.docId === pdfDoc.id && c.to === "missing"));
    assert.ok(health.changes.some((c) => c.docId === mdDoc.id && c.to === "stale"));

    store.close();
  } finally {
    await env.cleanup();
  }
});

test("Optional Vector Embedding + Rerank upgrade: hybrid RRF search over index cards & Markdown chunks", async () => {
  const env = await createTempEnv();
  // Deterministic mock embedding + rerank server
  const mockAi = await startMockJsonServer((req, res, body) => {
    if (req.url.endsWith("/embeddings")) {
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      const data = inputs.map((text, index) => {
        const s = String(text).toLowerCase();
        // 4D toy embedding: [auth, payment, deploy, noise]
        const vec = [
          s.includes("oauth") || s.includes("令牌") || s.includes("登录") ? 0.95 : 0.05,
          s.includes("支付") || s.includes("回调") || s.includes("账单") ? 0.95 : 0.05,
          s.includes("部署") || s.includes("docker") ? 0.95 : 0.05,
          0.1,
        ];
        return { index, embedding: vec };
      });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data }));
      return;
    }
    if (req.url.endsWith("/rerank")) {
      const docs = body.documents || [];
      const results = docs
        .map((d, index) => ({
          index,
          relevance_score: String(d).includes("支付") ? 0.96 : 0.21,
        }))
        .sort((a, b) => b.relevance_score - a.relevance_score);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ results }));
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });

  try {
    const store = await new KnowledgeBaseStore(env.extDataDir).init();
    const kb = store.listKnowledgeBases()[0];

    const embProfile = store.upsertModelProfile({
      kind: "embedding",
      name: "Mock Embed",
      provider: "openai-compatible",
      baseUrl: `${mockAi.url}/v1`,
      apiKey: "sk-test-secret-1234",
      modelName: "mock-bge-m3",
      isDefault: true,
    });
    assert.equal(embProfile.hasApiKey, true);
    assert.ok(!embProfile.apiKeyMasked.includes("test-secret"));

    const pdfDoc = await store.createDocumentIndex({
      kbId: kb.id,
      sourceType: "file_ref",
      filePath: path.join(env.docsDir, "billing.pdf"),
      title: "财务结算与支付回调说明",
      summary: "讲解账单结算和回调机制。",
    });
    const noteDoc = await store.createDocumentIndex({
      kbId: kb.id,
      sourceType: "note",
      title: "容器部署手册",
      notes: "# Docker 部署\n使用 docker compose 启动服务。\n\n## 健康检查\n访问 /health 接口。",
    });

    // Chunk Markdown/note and embed both documents (including unparsed PDF index card!)
    await store.buildTextChunksForDocument(noteDoc.id, { maxChunkChars: 200 });
    const e1 = await embedDocument(store, pdfDoc.id);
    const e2 = await embedDocument(store, noteDoc.id);
    assert.equal(e1.dim, 4);
    assert.equal(e1.status, "embedded");
    assert.ok(e2.embeddedCount >= 2);

    // Hybrid search matches PDF semantically even with synonym '账单'
    const hybridRes = await searchKnowledgeBases(store, { query: "账单", mode: "auto" });
    assert.equal(hybridRes.effectiveMode, "hybrid");
    assert.equal(hybridRes.hits[0].docId, pdfDoc.id);
    assert.ok(hybridRes.hits[0].vectorScore > 0.8);

    // Add rerank model and confirm rerankScore is applied
    store.upsertModelProfile({
      kind: "rerank",
      name: "Mock Rerank",
      provider: "siliconflow",
      baseUrl: `${mockAi.url}/v1`,
      apiKey: "sk-rerank",
      modelName: "mock-reranker",
      isDefault: true,
    });
    const rerankRes = await searchKnowledgeBases(store, { query: "部署和账单", mode: "hybrid", useRerank: true });
    assert.ok(rerankRes.usedRerankModel);
    assert.equal(rerankRes.hits[0].docId, pdfDoc.id);
    assert.equal(rerankRes.hits[0].rerankScore, 0.96);

    store.close();
  } finally {
    await mockAi.close();
    await env.cleanup();
  }
});

test("Zero-config CodexHost Session-Assisted Import: discovery, draft extraction & follow-up revision", async () => {
  const env = await createTempEnv();
  let lastTaskPrompt = "";
  let cancelledThread = "";

  const mockHost = await startMockJsonServer((req, res, body) => {
    if (req.headers.authorization !== "Bearer test-host-token") {
      res.writeHead(401);
      res.end(JSON.stringify({ error: { message: "bad token" } }));
      return;
    }
    if (req.url === "/v1/harness/list") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ harnesses: ["codex", "claude"] }));
      return;
    }
    if (req.url === "/v1/delegate/start") {
      lastTaskPrompt = body.task || "";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          threadId: "thr-assist-001",
          harnessId: body.harnessId,
          status: "running",
          deepLink: "codex://threads/thr-assist-001",
        }),
      );
      return;
    }
    if (req.url === "/v1/thread/read") {
      const isRevision = lastTaskPrompt.includes("User follow-up revision instruction");
      const jsonReply = {
        assistantNote: isRevision ? "已按要求拆分为精简索引" : "已通读 PDF 并提取关键章节与关联问题",
        entries: [
          {
            title: isRevision ? "支付错误码速查 (精简版)" : "支付网关技术手册",
            filePath: "/tmp/demo.pdf",
            sourceType: "file_ref",
            recommendedKbSlug: "default-brain",
            summary: "覆盖签名规则与 40xxx 错误码。",
            outline: [{ title: "错误码速查", level: 1, hint: "P15-P20" }],
            problems: ["40012 错误码如何排查？"],
            tags: ["pdf", "错误码"],
            notes: "重点看 P15。",
          },
        ],
      };
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          status: "completed",
          result: {
            availability: "available",
            text: `\`\`\`json\n${JSON.stringify(jsonReply, null, 2)}\n\`\`\``,
          },
        }),
      );
      return;
    }
    if (req.url === "/v1/thread/cancel") {
      cancelledThread = body.threadId;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404);
    res.end("{}");
  });

  try {
    const credsPath = path.join(env.hostDataDir, "cli-credentials.json");
    await writeFile(
      credsPath,
      JSON.stringify({
        schemaVersion: 1,
        endpoint: mockHost.url,
        token: "test-host-token",
        pid: process.pid,
      }),
    );
    await chmod(credsPath, 0o600);

    const mgr = new SessionAssistManager({
      dataDir: env.extDataDir,
      codexHostDataDir: env.hostDataDir,
    });
    const info = await mgr.getInfo({ forceRefresh: true });
    assert.equal(info.available, true);
    assert.equal(info.harnesses.length, 2);

    const started = await mgr.start({
      files: [{ filePath: "/tmp/demo.pdf", sourceType: "file_ref", ext: ".pdf", fileSize: 12000 }],
      knowledgeBases: [{ slug: "default-brain", name: "全局默认外脑", scope: "global", description: "" }],
      targetKbSlug: "default-brain",
      userPrompt: "提取支付错误码索引",
      harnessId: "claude",
    });
    assert.equal(started.harnessId, "claude");

    const polled = await mgr.poll({ jobId: started.jobId });
    assert.equal(polled.state, "completed");
    assert.equal(polled.result.entries[0].title, "支付网关技术手册");

    // Follow-up revision carries previous draft and new instruction
    const revised = await mgr.start({
      files: [{ filePath: "/tmp/demo.pdf", sourceType: "file_ref", ext: ".pdf" }],
      targetKbSlug: "default-brain",
      previousDraft: polled.result,
      followUpInstruction: "请精简标题为错误码速查",
    });
    const polled2 = await mgr.poll({ jobId: revised.jobId });
    assert.equal(polled2.state, "completed");
    assert.equal(polled2.result.entries[0].title, "支付错误码速查 (精简版)");

    // Cancel path
    const job3 = await mgr.start({
      files: [{ filePath: "/tmp/demo.pdf", sourceType: "file_ref" }],
      userPrompt: "test cancel",
    });
    await mgr.cancel({ jobId: job3.jobId });
    assert.equal(cancelledThread, "thr-assist-001");

    await mgr.dispose();
  } finally {
    await mockHost.close();
    await env.cleanup();
  }
});

test("Standalone MCP Server: Streamable HTTP, room/kb isolation, threadId resolution, auth & resources", async () => {
  const env = await createTempEnv();
  const roomId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  await writeFile(
    path.join(env.groupsDir, `${roomId}.json`),
    JSON.stringify({
      roomId,
      title: "研发架构群",
      members: [
        { memberId: "m1", handle: "dev", displayName: "Dev", threadId: "thr-dev-99", status: "active" },
      ],
    }),
  );

  const store = await new KnowledgeBaseStore(env.extDataDir).init();
  const globalKb = store.listKnowledgeBases()[0];
  const privateKb = await store.createKnowledgeBase({
    name: "财务机密库",
    scope: "shared",
    allowAgentWrite: false,
  });
  const archKb = await store.createKnowledgeBase({
    name: "后端架构外脑",
    scope: "shared",
    allowAgentWrite: true,
  });
  store.setRoomBinding(roomId, archKb.id, { enabled: true });

  await store.createDocumentIndex({
    kbId: archKb.id,
    sourceType: "note",
    title: "微服务熔断策略",
    summary: "核心服务超时与降级规范。",
    problems: ["下游超时怎么熔断？"],
    notes: "超时阈值 800ms，连续失败 5 次打开熔断器。",
  });
  const secretDoc = await store.createDocumentIndex({
    kbId: privateKb.id,
    sourceType: "note",
    title: "年度薪酬方案",
    summary: "未挂载给研发群的私有资料。",
    notes: "机密",
  });

  const mcp = new McpKnowledgeServer({ store, hostDataDir: env.hostDataDir });
  const status = await mcp.start({ port: 0, token: "secret-mcp-tok" });
  assert.equal(status.running, true);

  async function rpc(urlPath, body, { token = "secret-mcp-tok", headers = {} } = {}) {
    const res = await fetch(`http://127.0.0.1:${status.port}${urlPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(token ? { authorization: `Bearer ${token}` } : {}),
        ...headers,
      },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  }

  try {
    // 1. Auth & DNS Rebinding protection
    const unauth = await rpc("/mcp", { jsonrpc: "2.0", id: 1, method: "ping" }, { token: "" });
    assert.equal(unauth.status, 401);
    const badOrigin = await rpc(
      "/mcp",
      { jsonrpc: "2.0", id: 1, method: "ping" },
      { headers: { origin: "https://evil.example.com" } },
    );
    assert.equal(badOrigin.status, 403);

    // 2. Initialize & tools/list
    const initRes = await rpc("/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26", clientInfo: { name: "test", version: "1.0" } },
    });
    assert.equal(initRes.status, 200);
    assert.equal(initRes.json.result.serverInfo.name, "codexhost-group-knowledge-base");

    const toolsRes = await rpc("/mcp", { jsonrpc: "2.0", id: 2, method: "tools/list" });
    assert.equal(toolsRes.json.result.tools.length, 9);
    const searchTool = toolsRes.json.result.tools.find((t) => t.name === "kb_search");
    const upsertTool = toolsRes.json.result.tools.find((t) => t.name === "kb_upsert_index");
    assert.equal(searchTool?.annotations?.readOnlyHint, true);
    assert.equal(searchTool?.annotations?.destructiveHint, false);
    assert.equal(upsertTool?.annotations?.readOnlyHint, false);

    // 3. Auto-resolve room by threadId and verify mounted KBs exclude unmounted privateKb
    const listRes = await rpc("/mcp", {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "kb_list", arguments: { threadId: "thr-dev-99" } },
    });
    const kbSlugs = listRes.json.result.structuredContent.knowledgeBases.map((k) => k.slug);
    assert.ok(kbSlugs.includes(globalKb.slug));
    assert.ok(kbSlugs.includes(archKb.slug));
    assert.ok(!kbSlugs.includes(privateKb.slug));

    // 4. Hard-scoped room endpoint `/mcp/room/<roomId>` blocks reading unmounted private doc
    const blockedDoc = await rpc(`/mcp/room/${roomId}`, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "kb_get_doc_index", arguments: { doc: secretDoc.shortId } },
    });
    assert.equal(blockedDoc.json.result.isError, true);

    // 5. Hard-scoped room search finds mounted arch doc
    const searchRes = await rpc(`/mcp/room/${roomId}`, {
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "kb_search", arguments: { query: "下游超时熔断" } },
    });
    assert.equal(searchRes.json.result.isError, undefined);
    assert.equal(searchRes.json.result.structuredContent.hits[0].title, "微服务熔断策略");

    // 6. Agent upsert index works on writable KB, rejected on read-only KB
    const upsertOk = await rpc(`/mcp/kb/${archKb.slug}`, {
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: {
        name: "kb_upsert_index",
        arguments: {
          title: "限流降级复盘",
          summary: "大促压测总结",
          problems: ["网关限流阈值设多少？"],
          actor: "@dev",
        },
      },
    });
    assert.equal(upsertOk.json.result.isError, undefined);
    assert.equal(upsertOk.json.result.structuredContent.action, "created");

    const upsertDenied = await rpc(`/mcp/kb/${privateKb.slug}`, {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "kb_upsert_index", arguments: { title: "禁止写入测试" } },
    });
    assert.equal(upsertDenied.json.result.isError, true);

    // 7. MCP Resources read
    const resRead = await rpc("/mcp", {
      jsonrpc: "2.0",
      id: 8,
      method: "resources/read",
      params: { uri: `external-brain://room/${roomId}/catalog` },
    });
    assert.match(resRead.json.result.contents[0].text, /微服务熔断策略/u);
  } finally {
    await mcp.stop();
    store.close();
    await env.cleanup();
  }
});

test("Backend activate lifecycle: hot port switch & clean disposal", async () => {
  const env = await createTempEnv();
  const handlers = new Map();
  let savedSettings = { mcpEnabled: true, mcpPort: 39811, mcpToken: "", mirrorIndexMarkdown: true };
  const dispose = await activate({
    dataDir: env.extDataDir,
    handle: (m, fn) => handlers.set(m, fn),
    readSettings: async () => savedSettings,
    writeSettings: async (next) => {
      savedSettings = { ...next };
    },
  });

  try {
    const ov = await handlers.get("overview.get")();
    assert.equal(ov.mcp.running, true);
    assert.equal(ov.mcp.port, 39811);
    assert.equal(ov.mode, "index_only");

    const switched = await handlers.get("settings.apply")({ mcpPort: 39812, mcpToken: "tok123" });
    assert.equal(switched.mcp.port, 39812);
    assert.equal(switched.mcp.hasToken, true);
  } finally {
    await dispose();
    await env.cleanup();
  }
});

test("v1.1.0 Retrieval: FTS5 BM25 ranking, metadata filters (tags/ext), intent disambiguation & KB agentContext", async () => {
  const env = await createTempEnv();
  try {
    const store = await new KnowledgeBaseStore(env.extDataDir).init();
    const kb = await store.createKnowledgeBase({
      name: "平台架构规范库",
      scope: "shared",
      agentContext: "所有架构评审以本库最新版本号为准，优先引用 PDF 页码。",
      keywordWeight: 0.6,
      defaultMinScore: 0.05,
    });

    const pdfDoc = await store.createDocumentIndex({
      kbId: kb.id,
      sourceType: "file_ref",
      filePath: path.join(env.docsDir, "gateway.pdf"),
      ext: ".pdf",
      title: "网关限流与鉴权规范",
      summary: "讲解网关限流阈值、令牌桶配置与签名校验。",
      tags: ["gateway", "backend"],
    });
    const mdDoc = await store.createDocumentIndex({
      kbId: kb.id,
      sourceType: "file_ref",
      filePath: path.join(env.docsDir, "frontend-auth.md"),
      ext: ".md",
      title: "前端网关登录页设计",
      summary: "前端单点登录页面与网关跳转路由说明。",
      tags: ["frontend", "ui"],
    });

    // Metadata filter: ext=.pdf excludes mdDoc
    const pdfOnly = await searchKnowledgeBases(store, {
      query: "网关",
      kbIds: [kb.id],
      ext: ".pdf",
    });
    assert.equal(pdfOnly.hits.length, 1);
    assert.equal(pdfOnly.hits[0].docId, pdfDoc.id);
    assert.equal(pdfOnly.kbContexts.length, 1);
    assert.match(pdfOnly.kbContexts[0].context, /最新版本号/u);

    // Metadata filter: tags=["frontend"] matches only mdDoc
    const tagFiltered = await searchKnowledgeBases(store, {
      query: "网关",
      kbIds: [kb.id],
      tags: ["frontend"],
    });
    assert.equal(tagFiltered.hits.length, 1);
    assert.equal(tagFiltered.hits[0].docId, mdDoc.id);

    // Intent disambiguation boosts matching domain on 2-char CJK query
    const intentRes = await searchKnowledgeBases(store, {
      query: "网关",
      kbIds: [kb.id],
      intent: "后端令牌桶限流与签名校验",
    });
    assert.equal(intentRes.hits[0].docId, pdfDoc.id);
    assert.ok(intentRes.hits[0].reasons.includes("intent"));

    // FTS5 trigram BM25 scoring activates on >=3-char queries
    const bm25Res = await searchKnowledgeBases(store, {
      query: "网关限流",
      kbIds: [kb.id],
    });
    assert.equal(bm25Res.hits[0].docId, pdfDoc.id);
    assert.ok(bm25Res.hits[0].bm25Score > 0);
    assert.ok(bm25Res.hits[0].reasons.includes("bm25"));

    store.close();
  } finally {
    await env.cleanup();
  }
});

test("v1.1.0 Graph, Revisions & Backup: [[wikilinks]] backlinks, version rollback & portable JSON export/import", async () => {
  const env = await createTempEnv();
  try {
    const store = await new KnowledgeBaseStore(env.extDataDir).init();
    const kb = store.listKnowledgeBases()[0];

    const docA = await store.createDocumentIndex({
      kbId: kb.id,
      sourceType: "note",
      title: "部署架构总览",
      summary: "第一版摘要",
      tags: ["devops", "k8s"],
      notes: "基础部署文档。",
    });
    const docB = await store.createDocumentIndex({
      kbId: kb.id,
      sourceType: "note",
      title: "故障回滚手册",
      summary: "线上回滚步骤",
      tags: ["devops", "oncall"],
      notes: `回滚前先阅读 [[${docA.shortId}]] 并核对发布清单。`,
    });

    // Update docA twice to create revisions and add outgoing link to docB
    await store.updateDocumentIndex(docA.id, {
      summary: "第二版摘要：已补充灰度策略",
      notes: `详见 [[${docB.shortId}]] 的回滚步骤。`,
      actor: "@architect",
      revisionNote: "补充回滚互链",
    });
    const updatedA = store.getDocument(docA.id);
    assert.equal(updatedA.version, 2);
    assert.ok(updatedA.links.includes(docB.shortId));

    // Verify bidirectional link graph
    const graphA = store.getRelatedDocuments(docA.id, { kbIds: [kb.id] });
    assert.ok(graphA.outgoing.some((x) => x.docId === docB.id));
    assert.ok(graphA.backlinks.some((x) => x.docId === docB.id));
    assert.ok(graphA.related.some((x) => x.docId === docB.id && x.sharedTags.includes("devops")));

    // Verify revision history & restore to v1
    const revs = store.listDocumentRevisions(docA.id);
    assert.equal(revs.length, 1);
    assert.equal(revs[0].version, 1);
    const restored = await store.restoreDocumentRevision(docA.id, revs[0].id, { actor: "human" });
    assert.equal(restored.version, 3);
    assert.equal(restored.summary, "第一版摘要");
    assert.equal(store.listDocumentRevisions(docA.id).length, 2);

    // Portable JSON export (no secrets) & import with deduplication
    const exported = store.exportKnowledgeBaseJson(kb.id);
    assert.equal(exported.format, "codexhost-external-brain-kb-v1");
    assert.equal(exported.documents.length, 2);
    assert.ok(!JSON.stringify(exported).includes("apiKey"));

    // Import into same KB skips duplicates
    const dupImport = await store.importKnowledgeBaseJson({ kbId: kb.id, payload: exported, dedupe: true });
    assert.equal(dupImport.importedCount, 0);
    assert.equal(dupImport.skippedCount, 2);

    // Import as new KB creates fresh documents
    const newKbImport = await store.importKnowledgeBaseJson({ kbId: null, payload: exported, dedupe: true });
    assert.equal(newKbImport.importedCount, 2);
    assert.equal(newKbImport.skippedCount, 0);

    store.close();
  } finally {
    await env.cleanup();
  }
});

test("v1.1.0 MCP & HTTP /query: batch_get, line numbers, duplicate guard, gap lifecycle & direct query endpoint", async () => {
  const env = await createTempEnv();
  const roomId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  await writeFile(
    path.join(env.groupsDir, `${roomId}.json`),
    JSON.stringify({
      roomId,
      title: "运维值班群",
      members: [{ memberId: "m1", handle: "sre", displayName: "SRE", threadId: "thr-sre-1", status: "active" }],
    }),
  );

  const store = await new KnowledgeBaseStore(env.extDataDir).init();
  const kb = await store.createKnowledgeBase({
    name: "值班手册外脑",
    scope: "shared",
    agentContext: "紧急故障处理请先执行止损步骤。",
    allowAgentWrite: true,
  });
  store.setRoomBinding(roomId, kb.id, { enabled: true });

  const mdPath = path.join(env.docsDir, "oncall.md");
  await writeFile(mdPath, "# 值班指南\n第2行内容\n第3行关键阈值 99.9%\n第4行结尾\n");

  const doc1 = await store.createDocumentIndex({
    kbId: kb.id,
    sourceType: "file_ref",
    filePath: mdPath,
    title: "线上值班止损指南",
    summary: "介绍 P0 告警响应流程。",
    tags: ["oncall"],
  });
  const doc2 = await store.createDocumentIndex({
    kbId: kb.id,
    sourceType: "note",
    title: "告警升级联系人表",
    summary: "核心值班电话与升级路径。",
    tags: ["oncall"],
    notes: "详见值班表。",
  });

  const mcp = new McpKnowledgeServer({ store, hostDataDir: env.hostDataDir });
  const status = await mcp.start({ port: 0, token: "" });

  async function mcpCall(urlPath, method, params) {
    const res = await fetch(`http://127.0.0.1:${status.port}${urlPath}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    return { status: res.status, json: await res.json() };
  }

  try {
    // 1. kb_batch_get fetches multiple cards in one call
    const batch = await mcpCall(`/mcp/room/${roomId}`, "tools/call", {
      name: "kb_batch_get",
      arguments: { docs: [doc1.shortId, doc2.shortId, "doc-nonexistent"] },
    });
    assert.equal(batch.json.result.structuredContent.count, 2);
    assert.deepEqual(batch.json.result.structuredContent.missing, ["doc-nonexistent"]);

    // 2. kb_read_content supports `doc:start:max` shorthand & line numbers
    const readRes = await mcpCall(`/mcp/room/${roomId}`, "tools/call", {
      name: "kb_read_content",
      arguments: { doc: `${doc1.shortId}:2:2`, lineNumbers: true },
    });
    assert.equal(readRes.json.result.isError, undefined);
    assert.match(readRes.json.result.content[0].text, /2 \| 第2行内容/u);
    assert.match(readRes.json.result.content[0].text, /3 \| 第3行关键阈值/u);

    // 3. Knowledge gap loop: zero-hit kb_search -> kb_get_gaps -> kb_upsert_index(resolveGapId)
    const missSearch = await mcpCall(`/mcp/room/${roomId}`, "tools/call", {
      name: "kb_search",
      arguments: { query: "数据库连接池耗尽如何扩容" },
    });
    assert.equal(missSearch.json.result.structuredContent.hits.length, 0);
    assert.equal(missSearch.json.result.structuredContent.gapRecorded, true);

    const gapsRes = await mcpCall(`/mcp/room/${roomId}`, "tools/call", {
      name: "kb_get_gaps",
      arguments: { status: "open" },
    });
    const gap = gapsRes.json.result.structuredContent.gaps.find((g) => g.query.includes("数据库连接池"));
    assert.ok(gap);

    const filled = await mcpCall(`/mcp/kb/${kb.slug}`, "tools/call", {
      name: "kb_upsert_index",
      arguments: {
        title: "数据库连接池扩容手册",
        summary: "连接池耗尽时的紧急扩容与慢查询定位。",
        problems: ["数据库连接池耗尽如何扩容？"],
        resolveGapId: gap.id,
      },
    });
    assert.equal(filled.json.result.structuredContent.action, "created");
    const gapsAfter = await mcpCall(`/mcp/room/${roomId}`, "tools/call", {
      name: "kb_get_gaps",
      arguments: { status: "open" },
    });
    assert.ok(!gapsAfter.json.result.structuredContent.gaps.some((g) => g.id === gap.id));

    // 4. Duplicate guard blocks creating identical title without force, allows with force=true
    const dupBlocked = await mcpCall(`/mcp/kb/${kb.slug}`, "tools/call", {
      name: "kb_upsert_index",
      arguments: { title: "数据库连接池扩容手册", summary: "重复提交" },
    });
    assert.equal(dupBlocked.json.result.structuredContent.action, "duplicate_blocked");

    const forced = await mcpCall(`/mcp/kb/${kb.slug}`, "tools/call", {
      name: "kb_upsert_index",
      arguments: { title: "数据库连接池扩容手册", summary: "强制新建副本", force: true },
    });
    assert.equal(forced.json.result.structuredContent.action, "created");

    // 5. Feedback with comment persists on card
    const fbRes = await mcpCall(`/mcp/room/${roomId}`, "tools/call", {
      name: "kb_feedback",
      arguments: { doc: doc1.shortId, kind: "helpful", comment: "P0 止损流程很清晰" },
    });
    assert.equal(fbRes.json.result.structuredContent.helpfulCount, 1);
    assert.match(store.getDocument(doc1.id).lastFeedbackNote, /P0 止损流程很清晰/u);

    // 6. Lightweight direct HTTP POST /query/room/:roomId (no MCP handshake)
    const directRes = await fetch(`http://127.0.0.1:${status.port}/query/room/${roomId}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ query: "数据库连接池耗尽", topK: 3 }),
    });
    assert.equal(directRes.status, 200);
    const directJson = await directRes.json();
    assert.ok(directJson.hits.length >= 1);
    assert.equal(directJson.hits[0].title, "数据库连接池扩容手册");
    assert.equal(directJson.kbContexts[0].context, "紧急故障处理请先执行止损步骤。");
  } finally {
    await mcp.stop();
    store.close();
    await env.cleanup();
  }
});

test("v1.1.0 Non-blocking activate(ctx): returns immediately under slow IPC & hardens runtime file mode 0600", async () => {
  const env = await createTempEnv();
  const handlers = new Map();
  const t0 = Date.now();
  const dispose = await activate({
    dataDir: env.extDataDir,
    handle: (m, fn) => handlers.set(m, fn),
    readSettings: async () => {
      await new Promise((r) => setTimeout(r, 320));
      return { mcpEnabled: true, mcpPort: 39819, mcpToken: "", mirrorIndexMarkdown: true };
    },
    writeSettings: async () => {},
  });
  const elapsed = Date.now() - t0;

  try {
    // activate() must not block on slow readSettings() IPC (prevents CodexHost Backend activate timed out)
    assert.ok(elapsed < 120, `Expected non-blocking activate() < 120ms, got ${elapsed}ms`);
    assert.ok(handlers.has("overview.get"));

    // Calling an RPC transparently awaits background hydration
    const ov = await handlers.get("overview.get")();
    assert.equal(ov.mcp.running, true);
    assert.equal(ov.mcp.port, 39819);
    assert.equal(ov.tools.length, 9);

    // Verify 0600 permission hardening on runtime metadata
    const runtimeStat = await stat(path.join(env.extDataDir, "mcp-runtime.json"));
    assert.equal(runtimeStat.mode & 0o777, 0o600);
  } finally {
    await dispose();
    await env.cleanup();
  }
});

// -------------------- v1.2.0 Test Helpers --------------------

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function buildTestZip(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, "utf8");
    const rawBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data || ""), "utf8");
    const method = entry.deflate ? 8 : 0;
    const compBuf = method === 8 ? deflateRawSync(rawBuf) : rawBuf;
    const crc = crc32(rawBuf);
    const flags = 0x0800; // UTF-8 filename flag

    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(flags, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compBuf.length, 18);
    local.writeUInt32LE(rawBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    localParts.push(local, compBuf);

    const central = Buffer.alloc(46 + nameBuf.length);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(flags, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(compBuf.length, 20);
    central.writeUInt32LE(rawBuf.length, 24);
    central.writeUInt16LE(nameBuf.length, 28);
    central.writeUInt32LE(offset, 42);
    nameBuf.copy(central, 46);
    centralParts.push(central);

    offset += local.length + compBuf.length;
  }

  const centralBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);

  return Buffer.concat([...localParts, centralBuf, eocd]);
}

function buildTestTarGz(entries) {
  const blocks = [];
  for (const entry of entries) {
    const dataBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data || ""), "utf8");
    const header = Buffer.alloc(512, 0);
    Buffer.from(entry.name, "utf8").copy(header, 0, 0, 100);
    Buffer.from("0000644\0", "ascii").copy(header, 100);
    Buffer.from("0000000\0", "ascii").copy(header, 108);
    Buffer.from("0000000\0", "ascii").copy(header, 116);
    Buffer.from(`${dataBuf.length.toString(8).padStart(11, "0")}\0`, "ascii").copy(header, 124);
    Buffer.from(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, "0")}\0`, "ascii").copy(header, 136);
    header.fill(0x20, 148, 156);
    header[156] = "0".charCodeAt(0);
    Buffer.from("ustar\0", "ascii").copy(header, 257);
    Buffer.from("00", "ascii").copy(header, 263);

    let checksum = 0;
    for (let i = 0; i < 512; i += 1) checksum += header[i];
    Buffer.from(`${checksum.toString(8).padStart(6, "0")}\0 `, "ascii").copy(header, 148);

    blocks.push(header, dataBuf);
    const rem = dataBuf.length % 512;
    if (rem > 0) blocks.push(Buffer.alloc(512 - rem, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return gzipSync(Buffer.concat(blocks));
}

function createMockGroupMemoryDb(hostDataDir, snapshots) {
  const gmDir = path.join(hostDataDir, "host-extension-data", "group-memory");
  return mkdir(gmDir, { recursive: true }).then(() => {
    const dbPath = path.join(gmDir, "memory.sqlite");
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE IF NOT EXISTS snapshots (
        scope TEXT NOT NULL,
        version INTEGER NOT NULL,
        title TEXT NOT NULL,
        updated INTEGER NOT NULL,
        action TEXT NOT NULL,
        items TEXT NOT NULL,
        PRIMARY KEY (scope, version)
      );
      CREATE VIEW IF NOT EXISTS latest AS
        SELECT s.* FROM snapshots s
        JOIN (SELECT scope, MAX(version) AS version FROM snapshots GROUP BY scope) m
        ON s.scope = m.scope AND s.version = m.version;
    `);
    const ins = db.prepare(
      "INSERT INTO snapshots (scope, version, title, updated, action, items) VALUES (?, ?, ?, ?, ?, ?)",
    );
    for (const snap of snapshots) {
      ins.run(
        snap.scope,
        snap.version ?? 1,
        snap.title,
        snap.updated ?? Date.now(),
        snap.action ?? "seed",
        JSON.stringify(snap.items || []),
      );
    }
    db.close();
    return dbPath;
  });
}

// -------------------- v1.2.0 Tests --------------------

test("v1.2.0 Archives & Folder Bundle: zero-dep .zip/.tar.gz unpack, Zip Slip guard, junk filter & auto Folder MOC", async () => {
  const env = await createTempEnv();
  try {
    const store = await new KnowledgeBaseStore(env.extDataDir).init();
    const kb = store.listKnowledgeBases()[0];

    // 1. Zip Slip traversal entries are safely ignored / never escape destination
    const zipBuf = buildTestZip([
      {
        name: "docs-pack/guides/支付架构说明.md",
        data: "# 支付架构说明\n\n介绍多活支付网关。\n\n## 签名校验\n使用 HMAC-SHA256。",
        deflate: true,
      },
      {
        name: "docs-pack/specs/merchant-v3.pdf",
        data: Buffer.from("%PDF-1.4\n% unparsed pdf in zip\n%%EOF\n"),
        deflate: false,
      },
      { name: "docs-pack/.DS_Store", data: Buffer.from([1, 2, 3]), deflate: false },
      { name: "__MACOSX/docs-pack/._junk.md", data: "mac junk", deflate: false },
      { name: "../../evil-escape.md", data: "traversal attempt", deflate: false },
    ]);

    const parsedZip = parseArchiveBuffer(zipBuf, "docs-pack.zip", { extractData: false });
    assert.equal(parsedZip.format, "zip");
    assert.equal(parsedZip.fileCount, 2);
    assert.ok(parsedZip.ignoredCount >= 3);
    assert.ok(!parsedZip.entries.some((e) => e.relPath.includes("evil-escape")));

    const zipRes = await store.importArchiveUpload({
      kbId: kb.id,
      fileName: "docs-pack.zip",
      base64Data: zipBuf.toString("base64"),
      autoMoc: true,
      tags: ["资料包"],
    });
    assert.equal(zipRes.createdCount, 2);
    assert.equal(zipRes.pdfPaths.length, 1);
    assert.ok(zipRes.mocDocId);

    const mocDoc = store.getDocument(zipRes.mocDocId);
    assert.equal(mocDoc.sourceType, "dir_ref");
    assert.ok(mocDoc.links.length >= 2, "Folder MOC card should contain [[doc-xxxxxx]] wikilinks to children");

    // 2. .tar.gz archive unpack & auto-index
    const tgzBuf = buildTestTarGz([
      { name: "ops-kit/deploy.md", data: "# 部署清单\n\n## 回滚检查\n验证健康探针。" },
      { name: "ops-kit/manual.pdf", data: "%PDF-1.4\n%%EOF\n" },
    ]);
    const tgzRes = await store.importArchiveUpload({
      kbId: kb.id,
      fileName: "ops-kit.tar.gz",
      base64Data: tgzBuf.toString("base64"),
      autoMoc: true,
    });
    assert.equal(tgzRes.createdCount, 2);
    assert.equal(tgzRes.source.kind, "archive");
    assert.ok(tgzRes.mocDocId);

    // 3. Browser uploaded folder bundle (webkitdirectory / drag-drop)
    const bundleRes = await store.importUploadedFolderBundle({
      kbId: kb.id,
      folderName: "前端组件库文档",
      files: [
        {
          relPath: "ui-docs/buttons/primary.md",
          textContent: "# 主按钮规范\n\n用于核心 CTA 动作。",
        },
        {
          relPath: "ui-docs/.DS_Store",
          textContent: "junk",
        },
      ],
      autoMoc: true,
    });
    assert.equal(bundleRes.createdCount, 1);
    assert.equal(bundleRes.source.kind, "uploaded_bundle");
    assert.ok(bundleRes.source.rootPath.startsWith(store.vaultDir));

    store.close();
  } finally {
    await env.cleanup();
  }
});

test("v1.2.0 Local Folder Mount & Incremental Sync: zero-copy index, preserves human notes, marks missing & MCP folderChildren", async () => {
  const env = await createTempEnv();
  try {
    const localFolder = path.join(env.docsDir, "team-wiki");
    await mkdir(path.join(localFolder, "backend"), { recursive: true });
    await mkdir(path.join(localFolder, "specs"), { recursive: true });

    const authFile = path.join(localFolder, "backend", "auth.md");
    const oldFile = path.join(localFolder, "backend", "legacy.md");
    const pdfFile = path.join(localFolder, "specs", "payment.pdf");
    await writeFile(authFile, "# 认证规范\n\n## Token 结构\nJWT RS256。\n");
    await writeFile(oldFile, "# 废弃接口\n\n旧版 V1 接口说明。\n");
    await writeFile(pdfFile, Buffer.from("%PDF-1.4\n%%EOF\n"));
    await writeFile(path.join(localFolder, ".DS_Store"), Buffer.from([0, 1]));

    const store = await new KnowledgeBaseStore(env.extDataDir).init();
    const kb = store.listKnowledgeBases()[0];

    const mounted = await store.importLocalFolder({
      kbId: kb.id,
      dirPath: localFolder,
      name: "团队技术 Wiki",
      autoMoc: true,
      tags: ["wiki"],
    });
    assert.equal(mounted.createdCount, 3);
    assert.equal(mounted.source.kind, "local_dir");
    assert.equal(mounted.pdfPaths.length, 1);
    assert.ok(mounted.mocDocId);

    // Human edits notes & problems on auth.md card — must be preserved across sync
    const childrenBefore = store.listDocumentsByFolderSource(mounted.source.id);
    const authDoc = childrenBefore.find((d) => d.relPath === "backend/auth.md");
    assert.ok(authDoc);
    assert.equal(authDoc.sourceType, "file_ref");
    await store.updateDocumentIndex(authDoc.id, {
      notes: "人工补充：生产密钥每 90 天轮换一次。",
      problems: ["JWT 密钥多久轮换一次？"],
    });

    // Mutate folder: update auth.md (bump mtime), delete legacy.md, add new-guide.md
    await writeFile(authFile, "# 认证规范 v2\n\n## Token 结构\nJWT RS256。\n\n## 刷新机制\n支持静默续期。\n");
    const future = new Date(Date.now() + 10_000);
    await utimes(authFile, future, future);
    await unlink(oldFile);
    await writeFile(path.join(localFolder, "backend", "new-guide.md"), "# 新接入指南\n\n## 第一步\n申请 AppID。\n");

    const synced = await store.syncFolderSource(mounted.source.id);
    assert.equal(synced.createdCount, 1);
    assert.equal(synced.updatedCount, 1);
    assert.equal(synced.missingCount, 1);

    const authAfter = store.getDocument(authDoc.id);
    assert.equal(authAfter.notes, "人工补充：生产密钥每 90 天轮换一次。");
    assert.ok(authAfter.problems.some((p) => p.question.includes("90") || p.question.includes("轮换")));
    assert.ok(authAfter.outline.some((o) => o.title.includes("刷新机制")));

    const legacyAfter = store
      .listDocumentsByFolderSource(mounted.source.id)
      .find((d) => d.relPath === "backend/legacy.md");
    assert.equal(legacyAfter.status, "missing");

    // Verify MCP kb_get_doc_index returns folderChildren for the MOC card
    const mcp = new McpKnowledgeServer({ store, hostDataDir: env.hostDataDir });
    const status = await mcp.start({ port: 0, token: "" });
    try {
      const mocDoc = store.getDocument(mounted.mocDocId);
      const res = await fetch(`http://127.0.0.1:${status.port}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "kb_get_doc_index", arguments: { doc: mocDoc.shortId } },
        }),
      });
      const json = await res.json();
      const children = json.result.structuredContent.folderChildren || [];
      assert.equal(children.length, 3);
      assert.ok(children.some((c) => c.relPath === "backend/new-guide.md"));
    } finally {
      await mcp.stop();
    }

    store.close();
  } finally {
    await env.cleanup();
  }
});

test("v1.2.0 GroupMemoryBridge: read-only recall, override alert, room isolation, gap clue promotion & rule formatting", async () => {
  const env = await createTempEnv();
  const roomA = "11111111-aaaa-4111-8111-111111111111";
  const roomB = "22222222-bbbb-4222-8222-222222222222";
  const now = Date.now();

  // Build enough extra entries in roomA to trigger 4 KiB overflow estimation
  const fillerEntries = Array.from({ length: 24 }, (_, idx) => ({
    id: `fill-${idx}`,
    kind: "pattern",
    text: `常规排障记录 #${idx}：检查微服务指标、日志采样与链路追踪标签配置，确保可观测性完整且不超出配额上限。`,
    helpful: 0,
    harmful: 0,
    pinned: false,
    archived: false,
    updated: now - (idx + 10) * 86_400_000,
    seq: idx + 1,
  }));

  await createMockGroupMemoryDb(env.hostDataDir, [
    {
      scope: `group:${roomA}`,
      title: "核心后端群",
      items: [
        {
          id: "corr-1",
          kind: "correction",
          text: "支付回调签名验证已升级为 HMAC-SHA256，原文档 v2 中的 MD5 签名已废弃禁止使用",
          helpful: 4,
          harmful: 0,
          pinned: true,
          archived: false,
          updated: now,
          seq: 50,
        },
        {
          id: "pat-gap",
          kind: "pattern",
          text: "灰度发布回滚操作步骤：先将 canary 流量切回 0%，再执行 helm rollback pay-api",
          helpful: 3,
          harmful: 0,
          pinned: false,
          archived: false,
          updated: now - 3600_000,
          seq: 48,
        },
        ...fillerEntries,
      ],
    },
    {
      scope: `group:${roomB}`,
      title: "保密产品群",
      items: [
        {
          id: "secret-b",
          kind: "correction",
          text: "支付回调签名绝密测试方案仅限保密产品群内部可见",
          helpful: 5,
          harmful: 0,
          pinned: true,
          archived: false,
          updated: now,
          seq: 10,
        },
      ],
    },
    {
      scope: "global",
      title: "全局规则",
      items: [
        {
          id: "rule-global",
          kind: "rule",
          text: "禁止在任何外脑索引卡中明文保存生产密钥",
          helpful: 5,
          harmful: 0,
          pinned: true,
          archived: false,
          updated: now,
          seq: 60,
        },
      ],
    },
  ]);

  const handlers = new Map();
  let savedSettings = { mcpEnabled: true, mcpPort: 39831, mcpToken: "", mirrorIndexMarkdown: true };
  const dispose = await activate({
    dataDir: env.extDataDir,
    handle: (m, fn) => handlers.set(m, fn),
    readSettings: async () => savedSettings,
    writeSettings: async (next) => {
      savedSettings = { ...next };
    },
  });

  try {
    const ov = await handlers.get("overview.get")();
    assert.equal(ov.memoryBridge.available, true);
    assert.equal(ov.memoryBridge.libraryCount, 3);
    const defaultKbId = ov.kbs[0].id;

    // Verify 4 KiB overflow detection on roomA
    const memList = await handlers.get("memory.list")({ scope: `group:${roomA}`, limit: 100 });
    assert.ok(memList.entries.some((e) => e.isOverflow), "Should detect 4 KiB overflow items");

    // Seed an older KB doc on payment signature
    const docRes = await handlers.get("doc.create")({
      kbId: defaultKbId,
      sourceType: "note",
      title: "支付回调签名验证规范 v2",
      summary: "旧版说明使用 MD5 验签，上线前务必核对最新规则。",
      problems: ["支付回调签名怎么验证？"],
      tags: ["支付"],
    });

    // 1. Unified search in roomA returns override alert from roomA and NEVER leaks roomB
    const hitRes = await handlers.get("search.hitTest")({
      query: "支付回调签名验证",
      roomId: roomA,
      includeGroupMemory: true,
    });
    assert.ok(hitRes.hits.length >= 1);
    assert.ok(hitRes.memoryOverrides.length >= 1);
    assert.ok(hitRes.memoryOverrides.some((m) => m.text.includes("HMAC-SHA256")));
    assert.ok(!hitRes.memoryHits.some((m) => m.scope === `group:${roomB}`), "Must strictly isolate other rooms");
    assert.match(hitRes.mcpPreviewText, /Group Memory Latest Rules\/Corrections/u);

    // 2. Knowledge gap records miss and surfaces `memoryClues` from group-memory, then promotes & resolves gap
    await handlers.get("search.hitTest")({
      query: "灰度发布回滚操作步骤",
      roomId: roomA,
      recordGaps: true,
    });
    const ovWithGap = await handlers.get("overview.get")();
    const gap = ovWithGap.openGaps.find((g) => g.query.includes("灰度发布回滚"));
    assert.ok(gap);
    assert.ok(gap.memoryClues.length >= 1);
    assert.match(gap.memoryClues[0].text, /helm rollback/u);

    const promoted = await handlers.get("memory.promote")({
      kbId: defaultKbId,
      entries: gap.memoryClues,
      title: gap.query,
      resolveGapId: gap.id,
      resolveGapQuery: gap.query,
    });
    assert.equal(promoted.document.createdBy, "group-memory-promote");
    const ovAfterPromote = await handlers.get("overview.get")();
    assert.ok(!ovAfterPromote.openGaps.some((g) => g.id === gap.id), "Gap should be resolved after promotion");

    // 3. Cold-to-warm rule line strictly matches group-memory `extract()` regex
    const ruleRes = await handlers.get("doc.formatMemoryRule")({
      docId: docRes.document.id,
      kind: "rule",
      locale: "zh-CN",
    });
    assert.match(ruleRes.line, /^规则：.+（详见外脑 \[doc-[a-f0-9]{6}\] .+）$/u);

    const ruleEn = formatDocAsGroupMemoryLine(docRes.document, { kind: "decision", locale: "en" });
    assert.match(ruleEn, /^Decision: .+\(see External Brain \[doc-[a-f0-9]{6}\] .+\)$/u);
  } finally {
    await dispose();
    await env.cleanup();
  }
});

test("v1.2.0 Shared Memory Nav Card Projection: coexists cleanly with group-memory marker, handles remove, edited & full guards", () => {
  const roomId = "33333333-cccc-4333-8333-333333333333";
  const gmBody = "### 群聊记忆\n- [规则] 严禁明文保存私钥\n";
  const gmHash = createHash("sha256").update(`group:${roomId}${gmBody}`).digest("hex");
  const gmBlock = `<!-- group-memory:v1:2:${gmHash} -->\n${gmBody}<!-- group-memory:end -->`;
  const initialSharedMemory = `团队手写置顶说明：请先读外脑再提问。\n\n${gmBlock}`;

  const navBody1 = buildKbNavigationCardBody({
    roomId,
    mountedKbs: [{ name: "后端外脑", slug: "backend", docCount: 12, agentContext: "优先查最新架构规范" }],
    topDocs: [{ shortId: "doc-112233", title: "支付网关接口规范 v2" }],
    openGapCount: 1,
    locale: "zh-CN",
  });

  // 1. Insert alongside existing group-memory block
  const p1 = projectKbNavCard({ roomId, currentContent: initialSharedMemory, sectionBody: navBody1, limit: 4096 });
  assert.equal(p1.ok, true);
  assert.equal(p1.hasGroupMemorySection, true);
  assert.equal(p1.hasExistingKbSection, false);
  assert.ok(p1.next.includes(gmBlock), "Must preserve group-memory block byte-for-byte");
  assert.ok(p1.next.includes("<!-- group-kb:v1:"));
  assert.ok(p1.next.includes("<!-- group-kb:end -->"));
  assert.ok(p1.next.includes("团队手写置顶说明"));

  // 2. Idempotent in-place update without duplicating markers or disturbing group-memory
  const navBody2 = buildKbNavigationCardBody({
    roomId,
    mountedKbs: [{ name: "后端外脑", slug: "backend", docCount: 15 }],
    topDocs: [{ shortId: "doc-aabbcc", title: "目录总览：架构文档" }],
    openGapCount: 0,
    locale: "zh-CN",
  });
  const p2 = projectKbNavCard({ roomId, currentContent: p1.next, sectionBody: navBody2, limit: 4096 });
  assert.equal(p2.ok, true);
  assert.equal(p2.hasExistingKbSection, true);
  assert.ok(p2.next.includes(gmBlock));
  assert.equal(p2.next.split("<!-- group-kb:end -->").length - 1, 1);
  assert.ok(p2.next.includes("目录总览：架构文档"));

  // 3. Clean removal restores exact original content
  const pRemove = projectKbNavCard({ roomId, currentContent: p2.next, remove: true, limit: 4096 });
  assert.equal(pRemove.ok, true);
  assert.equal(pRemove.next, initialSharedMemory);

  // 4. Tampering with the group-kb section triggers `edited` guard
  const tampered = p2.next.replace("目录总览：架构文档", "手工篡改后的文本");
  const pEdited = projectKbNavCard({ roomId, currentContent: tampered, sectionBody: navBody2, limit: 4096 });
  assert.equal(pEdited.ok, false);
  assert.equal(pEdited.error, "edited");

  // 5. Exceeding byte budget triggers `full` guard
  const hugePrefix = `${"甲".repeat(360)}\n\n${gmBlock}`;
  const pFull = projectKbNavCard({ roomId, currentContent: hugePrefix, sectionBody: navBody2, limit: 1024 });
  assert.equal(pFull.ok, false);
  assert.equal(pFull.error, "full");
});

// -------------------- v1.2.1 Regression Tests --------------------

function buildPaxTarHeader(name, size, typeFlag) {
  const header = Buffer.alloc(512, 0);
  Buffer.from(name, "utf8").copy(header, 0, 0, 100);
  Buffer.from("0000644\0", "ascii").copy(header, 100);
  Buffer.from("0000000\0", "ascii").copy(header, 108);
  Buffer.from("0000000\0", "ascii").copy(header, 116);
  Buffer.from(`${size.toString(8).padStart(11, "0")}\0`, "ascii").copy(header, 124);
  Buffer.from(`${Math.floor(Date.now() / 1000).toString(8).padStart(11, "0")}\0`, "ascii").copy(header, 136);
  header.fill(0x20, 148, 156);
  header[156] = typeFlag.charCodeAt(0);
  Buffer.from("ustar\0", "ascii").copy(header, 257);
  Buffer.from("00", "ascii").copy(header, 263);
  let checksum = 0;
  for (let i = 0; i < 512; i += 1) checksum += header[i];
  Buffer.from(`${checksum.toString(8).padStart(6, "0")}\0 `, "ascii").copy(header, 148);
  return header;
}

function encodePaxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let totalLen = Buffer.byteLength(body, "utf8") + 1;
  while (true) {
    const line = `${totalLen}${body}`;
    const byteLen = Buffer.byteLength(line, "utf8");
    if (byteLen === totalLen) return Buffer.from(line, "utf8");
    totalLen = byteLen;
  }
}

function padTarData(buf) {
  const rem = buf.length % 512;
  return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(512 - rem, 0)]);
}

test("v1.2.1 Archive hardening: UTF-8 multibyte PAX x/g tar.gz, forged Zip Bomb rejection & duplicate relPath dedupe", () => {
  // 1. Long Chinese path (>100 UTF-8 bytes) via PAX x header + global PAX g header
  const longChinesePath =
    "支付网关架构文档合集/核心微服务与异步回调安全规范目录/第二章_多活边缘网关签名验证与防重放详细设计说明手册.md";
  assert.ok(Buffer.byteLength(longChinesePath, "utf8") > 120);
  const mdBody = Buffer.from("# 多活边缘网关签名验证\n\n使用 HMAC-SHA256。", "utf8");
  const globalPax = encodePaxRecord("comment", "global-pax-metadata");
  const localPax = Buffer.concat([
    encodePaxRecord("path", longChinesePath),
    encodePaxRecord("size", String(mdBody.length)),
  ]);
  const tarBuf = Buffer.concat([
    buildPaxTarHeader("pax_global_header", globalPax.length, "g"),
    padTarData(globalPax),
    buildPaxTarHeader("PaxHeader/doc", localPax.length, "x"),
    padTarData(localPax),
    buildPaxTarHeader("truncated_fallback.md", 0, "0"),
    padTarData(mdBody),
    Buffer.alloc(1024, 0),
  ]);
  const parsedTar = parseArchiveBuffer(gzipSync(tarBuf), "cn-long.tar.gz", { extractData: true });
  assert.equal(parsedTar.fileCount, 1);
  assert.equal(
    parsedTar.entries[0].relPath,
    "核心微服务与异步回调安全规范目录/第二章_多活边缘网关签名验证与防重放详细设计说明手册.md",
  );
  assert.equal(parsedTar.entries[0].data.toString("utf8"), mdBody.toString("utf8"));

  // 2. Duplicate relPath deduplication (last entry wins)
  const dupZip = buildTestZip([
    { name: "pack/guide.md", data: "old version", deflate: true },
    { name: "pack/guide.md", data: "latest version", deflate: true },
  ]);
  const parsedDup = parseArchiveBuffer(dupZip, "dup.zip", { extractData: true });
  assert.equal(parsedDup.fileCount, 1);
  assert.equal(parsedDup.entries[0].data.toString("utf8"), "latest version");

  // 3. Forged small uncompSize Zip Bomb is caught by real inflateRawSync output limit / ratio guard
  const bombRaw = Buffer.alloc(256 * 1024, 0x41); // 256 KiB of 'A' compresses to ~300 bytes
  const bombZip = buildTestZip([{ name: "pack/bomb.txt", data: bombRaw, deflate: true }]);
  // Tamper both local header uncompSize (offset 22) and central dir uncompSize to claim 12 bytes
  bombZip.writeUInt32LE(12, 22);
  const cdPos = bombZip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
  assert.ok(cdPos > 0);
  bombZip.writeUInt32LE(12, cdPos + 24);
  assert.throws(
    () => parseArchiveBuffer(bombZip, "bomb.zip", { extractData: true, maxFileBytes: 64 * 1024 }),
    /exceeds|Zip Bomb|compression ratio|maxOutputLength|length/iu,
  );
});

test("v1.2.1 Code extensions alignment & Store consistency: .vue/.cpp/.kt reading, sync stale/rechunk, MOC & vault cleanup, manual room bindings", async () => {
  const env = await createTempEnv();
  try {
    const folderDir = path.join(env.root, "code-repo");
    await mkdir(path.join(folderDir, "src"), { recursive: true });
    const vuePath = path.join(folderDir, "src", "App.vue");
    const cppPath = path.join(folderDir, "src", "engine.cpp");
    const ktPath = path.join(folderDir, "src", "Auth.kt");
    const guidePath = path.join(folderDir, "guide.md");

    await writeFile(vuePath, "<template><div>Hello Vue</div></template>\n<script setup>\nconst ok = true;\n</script>\n");
    await writeFile(cppPath, "#include <iostream>\nint main() { return 0; }\n");
    await writeFile(ktPath, "package auth\nfun verifyToken(t: String): Boolean = t.isNotEmpty()\n");
    await writeFile(guidePath, "# 初始化指南\n\n## 第一节\n旧版内容段落说明。\n");

    const handlers = new Map();
    let savedSettings = { mcpEnabled: false, mcpPort: 39841, mcpToken: "", mirrorIndexMarkdown: true };
    const dispose = await activate({
      dataDir: env.extDataDir,
      handle: (m, fn) => handlers.set(m, fn),
      readSettings: async () => savedSettings,
      writeSettings: async (next) => {
        savedSettings = { ...next };
      },
    });

    try {
      const ov0 = await handlers.get("overview.get")();
      assert.ok(Array.isArray(ov0.textExtensions));
      assert.ok(ov0.textExtensions.includes(".vue"));
      assert.ok(ov0.textExtensions.includes(".cpp"));
      assert.ok(ov0.textExtensions.includes(".kt"));

      // Manual room binding survives overview.get via roomBindingsByRoom
      const sharedKb = await handlers.get("kb.create")({ name: "研发共享库", scope: "shared" });
      const manualRoomId = "99999999-9999-4999-8999-999999999999";
      await handlers.get("room.bindKb")({ roomId: manualRoomId, kbId: sharedKb.id, enabled: true });
      const ovBound = await handlers.get("overview.get")();
      assert.ok(ovBound.roomBindingsByRoom?.[manualRoomId]?.mountedKbIds?.includes(sharedKb.id));

      // Import local folder with includeCode: true
      const imp = await handlers.get("folder.importLocal")({
        kbId: sharedKb.id,
        dirPath: folderDir,
        includeCode: true,
        autoMoc: true,
      });
      assert.equal(imp.createdCount, 4);
      assert.ok(imp.mocDocId);

      // Verify .vue / .cpp / .kt are readable as text & chunkable
      const docsList = (await handlers.get("doc.list")({ kbId: sharedKb.id })).documents;
      const vueDoc = docsList.find((d) => d.ext === ".vue");
      const cppDoc = docsList.find((d) => d.ext === ".cpp");
      const ktDoc = docsList.find((d) => d.ext === ".kt");
      const guideDoc = docsList.find((d) => d.ext === ".md");
      assert.ok(vueDoc && cppDoc && ktDoc && guideDoc);

      for (const codeDoc of [vueDoc, cppDoc, ktDoc]) {
        const content = await handlers.get("doc.readContent")({ docId: codeDoc.id, maxLines: 20 });
        assert.equal(content.readableAsText, true);
        const chunked = await handlers.get("doc.buildChunks")({ docId: codeDoc.id });
        assert.ok(chunked.document.segments.length >= 1);
      }

      // Chunk & mark guideDoc as embedded, then modify disk file and sync -> must rechunk & mark status = stale
      await handlers.get("doc.buildChunks")({ docId: guideDoc.id });
      const rawStore = await new KnowledgeBaseStore(env.extDataDir).init();
      const loadedGuide = rawStore.getDocument(guideDoc.id, { includeSegments: true });
      for (const s of loadedGuide.segments) {
        rawStore.saveSegmentEmbedding({
          segmentId: s.id,
          kbId: sharedKb.id,
          docId: guideDoc.id,
          modelFingerprint: "mock-embed",
          vector: new Float32Array([1, 0, 0, 0]),
        });
      }
      rawStore.markDocumentEmbeddedStatus(guideDoc.id, "mock-embed");
      assert.equal(rawStore.getDocument(guideDoc.id).status, "embedded");
      rawStore.close();

      await writeFile(guidePath, "# 初始化指南\n\n## 新版章节\n这是更新后的关键配置说明，包含全新的参数。\n");
      const futureTime = new Date(Date.now() + 5000);
      await utimes(guidePath, futureTime, futureTime);
      const syncRes = await handlers.get("folder.sync")({ sourceId: imp.source.id });
      assert.equal(syncRes.updatedCount, 1);

      const guideAfterSync = (await handlers.get("doc.get")({ docId: guideDoc.id })).document;
      assert.equal(guideAfterSync.status, "stale", "Modified embedded doc should transition to stale");
      assert.ok(
        guideAfterSync.segments.some((s) => s.content.includes("新版章节")),
        "Parsed chunks should automatically rebuild on incremental sync",
      );

      // Deleting MOC doc clears dangling folder_sources.moc_doc_id
      await handlers.get("doc.delete")({ docId: imp.mocDocId });
      const ovAfterMocDel = await handlers.get("overview.get")();
      const srcAfterMocDel = ovAfterMocDel.folderSources.find((s) => s.id === imp.source.id);
      assert.equal(srcAfterMocDel.mocDocId, "");

      // Upload a file into a disposable KB then delete KB -> vault/<slug> dir must be removed
      const disposableKb = await handlers.get("kb.create")({ name: "临时测试库", scope: "shared" });
      await handlers.get("doc.upload")({
        kbId: disposableKb.id,
        fileName: "temp.md",
        base64Data: Buffer.from("# Temp\n").toString("base64"),
      });
      const vaultKbDir = path.join(env.extDataDir, "vault", disposableKb.slug);
      assert.ok((await stat(vaultKbDir)).isDirectory());
      await handlers.get("kb.delete")({ kbId: disposableKb.id });
      await assert.rejects(() => stat(vaultKbDir), /ENOENT/u);
    } finally {
      await dispose();
    }
  } finally {
    await env.cleanup();
  }
});

test("v1.2.1 GroupMemory isolation, adaptive 4 KiB nav card, logit rerank normalization & missing doc penalty", async () => {
  const env = await createTempEnv();
  const roomA = "aaaaaaaa-1111-4111-8111-111111111111";
  const now = Date.now();
  await createMockGroupMemoryDb(env.hostDataDir, [
    {
      scope: `group:${roomA}`,
      title: "支付网关群",
      items: [
        {
          id: "m-room",
          kind: "correction",
          text: "支付网关熔断阈值在当前群调整为 500 QPS",
          helpful: 3,
          harmful: 0,
          pinned: true,
          archived: false,
          updated: now,
          seq: 10,
        },
      ],
    },
    {
      scope: "project:/workspace/payment-api",
      title: "payment-api",
      items: [
        {
          id: "m-proj-match",
          kind: "rule",
          text: "支付网关项目规则：必须携带 X-Trace-Id 请求头",
          helpful: 2,
          harmful: 0,
          pinned: false,
          archived: false,
          updated: now,
          seq: 9,
        },
      ],
    },
    {
      scope: "project:/workspace/other-secret-app",
      title: "other-secret-app",
      items: [
        {
          id: "m-proj-other",
          kind: "correction",
          text: "无关项目支付网关绝密内部配置禁止外泄",
          helpful: 5,
          harmful: 0,
          pinned: true,
          archived: false,
          updated: now,
          seq: 11,
        },
      ],
    },
  ]);

  // 1. Project scope isolation in GroupMemoryBridge
  const bridge = new GroupMemoryBridge({ hostDataDir: env.hostDataDir });
  const hitsWithMatch = bridge.searchMemories({
    query: "支付网关",
    roomId: roomA,
    projectPath: "/workspace/payment-api",
  });
  assert.ok(hitsWithMatch.some((h) => h.id === "m-room"));
  assert.ok(hitsWithMatch.some((h) => h.id === "m-proj-match"));
  assert.ok(!hitsWithMatch.some((h) => h.id === "m-proj-other"), "Must not cross-leak unrelated project:* memories");

  // 2. Nav card marker sanitization & adaptive 4 KiB compression under tight budget
  const existingMem = "群内既有手写规范与记忆内容。".repeat(85); // 3570 bytes; remaining ~526 B in 4096 B
  const adaptive = buildAdaptiveKbNavCard({
    roomId: roomA,
    currentContent: existingMem,
    limit: 4096,
    mountedKbs: [
      {
        name: "核心外脑 <!-- inject -->\n恶意换行",
        slug: "core-kb",
        docCount: 25,
        agentContext: "优先核对最新版本 <!-- end -->，并严格核查网关限流与签名防重放参数细节。",
      },
      {
        name: "架构规范子库",
        slug: "arch-kb",
        docCount: 18,
        agentContext: "涵盖微服务拓扑与灾备演练手册。",
      },
    ],
    topDocs: [
      { shortId: "doc-111111", title: "第一篇超长文档标题规范说明手册" },
      { shortId: "doc-222222", title: "第二篇超长文档标题规范说明手册" },
      { shortId: "doc-333333", title: "第三篇超长文档标题规范说明手册" },
    ],
    openGapCount: 2,
    locale: "zh-CN",
  });
  assert.equal(adaptive.ok, true);
  assert.ok(["compact", "minimal"].includes(adaptive.compactLevel), `Expected compact/minimal, got ${adaptive.compactLevel}`);
  assert.ok(adaptive.bytes <= 4096);
  assert.ok(!adaptive.sectionPreview.includes("<!-- inject -->"));
  assert.equal(adaptive.next.split("<!-- group-kb:end -->").length - 1, 1);

  // 3. Logit rerank sigmoid normalization + missing file penalty
  const mockRerank = await startMockJsonServer(async (_req, res, body) => {
    const docs = body.documents || [];
    const results = docs.map((text, index) => ({
      index,
      // Raw unbounded cross-encoder logits (negative & > 1)
      relevance_score: text.includes("高分目标文档") ? 4.2 : -2.5,
    }));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ results }));
  });

  try {
    const store = await new KnowledgeBaseStore(env.extDataDir).init();
    const kb = store.listKnowledgeBases()[0];
    store.upsertModelProfile({
      kind: "rerank",
      name: "RawLogitRerank",
      provider: "openai-compatible",
      baseUrl: `${mockRerank.url}/v1`,
      apiKey: "test",
      modelName: "bge-reranker-raw",
      isDefault: true,
    });

    const livePath = path.join(env.docsDir, "live-doc.md");
    const missingPath = path.join(env.docsDir, "gone-doc.md");
    await writeFile(livePath, "# 高分目标文档\n\n支付网关限流配置指南。");
    await writeFile(missingPath, "# 缺失文档测试\n\n支付网关限流配置指南。");

    await store.createDocumentIndex({
      kbId: kb.id,
      sourceType: "file_ref",
      filePath: livePath,
      title: "高分目标文档",
      summary: "支付网关限流配置指南",
    });
    const missDoc = await store.createDocumentIndex({
      kbId: kb.id,
      sourceType: "file_ref",
      filePath: missingPath,
      title: "缺失文档测试",
      summary: "支付网关限流配置指南",
    });
    await unlink(missingPath);
    await store.checkDocumentsHealth(kb.id);
    assert.equal(store.getDocument(missDoc.id).status, "missing");

    const res = await searchKnowledgeBases(store, {
      query: "支付网关限流配置指南",
      kbIds: [kb.id],
      useRerank: true,
      topK: 5,
      minScore: 0,
    });
    assert.equal(res.hits.length, 2);
    for (const h of res.hits) {
      assert.ok(h.score >= 0 && h.score <= 1, `Normalized score must stay in [0,1], got ${h.score}`);
    }
    assert.equal(res.hits[0].title, "高分目标文档");
    const missHit = res.hits.find((h) => h.docId === missDoc.id);
    assert.ok(missHit.reasons.includes("file_missing"));
    assert.ok(missHit.score < res.hits[0].score);
    assert.match(formatSearchHitsMarkdown(res), /\[FILE MISSING\]/u);
    store.close();
  } finally {
    await mockRerank.close();
    await env.cleanup();
  }
});

test("v1.2.1 MCP Server security & shutdown: scoped kb_feedback/resources isolation, malformed URI 400, /query/kb/<slug> & SSE stop", async () => {
  const env = await createTempEnv();
  const roomA = "11111111-2222-4333-8444-555555555555";
  const roomB = "66666666-7777-4888-8999-aaaaaaaaaaaa";
  try {
    const store = await new KnowledgeBaseStore(env.extDataDir).init();
    const kbA = await store.createKnowledgeBase({ name: "隔离库A", scope: "shared" });
    const kbB = await store.createKnowledgeBase({ name: "隔离库B", scope: "shared" });
    store.setRoomBinding(roomA, kbA.id, { enabled: true });

    const docA = await store.createDocumentIndex({
      kbId: kbA.id,
      sourceType: "note",
      title: "隔离测试文档A",
      summary: "仅属于库A的私有内容 alpha-secret-token",
    });
    const docB = await store.createDocumentIndex({
      kbId: kbB.id,
      sourceType: "note",
      title: "隔离测试文档B",
      summary: "仅属于库B的私有内容 alpha-secret-token",
    });

    const mcp = new McpKnowledgeServer({ store });
    await mcp.start({ port: 0 });
    const baseUrl = `http://127.0.0.1:${mcp.getStatus().port}`;

    try {
      // 1. Malformed percent encoding returns 400 (not 500 URIError)
      const badRes = await fetch(`${baseUrl}/mcp/kb/%E0%A4%A`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      });
      assert.equal(badRes.status, 400);

      // 2. Scoped /mcp/room/roomA blocks kb_feedback on docB (outside roomA)
      const fbBlocked = await fetch(`${baseUrl}/mcp/room/${roomA}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "kb_feedback", arguments: { docId: docB.id, outcome: "stale", comment: "tamper" } },
        }),
      }).then((r) => r.json());
      assert.equal(fbBlocked.result.isError, true);

      // 3. Scoped /mcp/kb/<kbA.slug> blocks resources/read for kbB index and room catalog
      const resBlockedKb = await fetch(`${baseUrl}/mcp/kb/${kbA.slug}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "resources/read",
          params: { uri: `external-brain://kb/${kbB.slug}/index` },
        }),
      }).then((r) => r.json());
      assert.ok(resBlockedKb.error);

      const resBlockedRoom = await fetch(`${baseUrl}/mcp/room/${roomA}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 4,
          method: "resources/read",
          params: { uri: `external-brain://room/${roomB}/catalog` },
        }),
      }).then((r) => r.json());
      assert.ok(resBlockedRoom.error);

      // 4. POST /query/kb/<kbA.slug> strictly returns only kbA hits
      const qRes = await fetch(`${baseUrl}/query/kb/${kbA.slug}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ query: "alpha-secret-token", topK: 5 }),
      }).then((r) => r.json());
      assert.ok(Array.isArray(qRes.hits));
      assert.equal(qRes.hits.length, 1);
      assert.equal(qRes.hits[0].docId, docA.id);

      // 5. Open live SSE stream on /sse/kb/<slug> then stop() -> closes cleanly without hanging
      const sseController = new AbortController();
      const sseRes = await fetch(`${baseUrl}/sse/kb/${kbA.slug}`, {
        headers: { accept: "text/event-stream" },
        signal: sseController.signal,
      });
      assert.equal(sseRes.status, 200);
      const t0 = Date.now();
      await mcp.stop();
      sseController.abort();
      assert.ok(Date.now() - t0 < 2000, "mcp.stop() should terminate active SSE connections promptly");
    } finally {
      await mcp.stop();
    }
    store.close();
  } finally {
    await env.cleanup();
  }
});

test("Solo install without group-task-board degrades cleanly with zero overhead or UI/protocol drift", async () => {
  const env = await createTempEnv();
  try {
    const roomId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    await writeFile(
      path.join(env.groupsDir, `${roomId}.json`),
      JSON.stringify({ roomId, title: "单装验证群", members: [] }),
    );

    const handlers = new Map();
    const dispose = await activate({
      dataDir: env.extDataDir,
      handle(method, fn) {
        handlers.set(method, fn);
      },
      async readSettings() {
        return { mcpEnabled: false, mcpPort: 45891, mcpToken: "", mirrorIndexMarkdown: true };
      },
      async writeSettings() {},
    });

    try {
      const applied = await handlers.get("settings.apply")({
        mcpEnabled: true,
        mcpPort: 45891,
        persist: false,
      });
      assert.equal(applied.mcp.running, true);
      const ov = await handlers.get("overview.get")();
      assert.equal(ov.taskBoardBridge.available, false);
      assert.equal(ov.taskBoardBridge.mcpRunning, false);
      assert.equal(ov.taskBoardBridge.pendingDeliverableCount, 0);
      assert.equal(ov.taskBoardBridge.stagingFileCount, 0);
      assert.equal(ov.tools.length, 9, "Solo mode must expose exactly 9 tools without kb_task_staging");
      assert.ok(!ov.tools.some((t) => t.name === "kb_task_staging"));
      assert.equal(
        existsSync(path.join(env.extDataDir, "staging", "task-board")),
        false,
        "Solo mode must never create staging/task-board directory",
      );

      const resolved = await handlers.get("room.resolve")({ sessionId: roomId });
      assert.equal(resolved.taskBoard.available, false);
      assert.deepEqual(resolved.taskBoard.pendingDeliverables, []);
      assert.deepEqual(resolved.taskBoard.stagingItems, []);

      const stagingSolo = await handlers.get("taskBoard.stagingList")({ roomId });
      assert.equal(stagingSolo.available, false);
      assert.deepEqual(stagingSolo.items, []);

      const deliv = await handlers.get("taskBoard.listDeliverables")({ roomId });
      assert.equal(deliv.status.available, false);
      assert.deepEqual(deliv.tasks, []);

      // Create one doc & test search + MCP kb_search / kb_get_gaps without task board
      const defaultKb = ov.kbs[0];
      await handlers.get("doc.create")({
        kbId: defaultKb.id,
        sourceType: "note",
        title: "单装支付规范",
        summary: "说明聚合支付回调流程与超时重试间隔",
        problems: ["支付回调超时怎么处理"],
      });

      const hitRes = await handlers.get("search.hitTest")({
        query: "支付回调超时",
        roomId,
        includeTaskBoard: true,
      });
      assert.ok(hitRes.hits.length >= 1);
      assert.deepEqual(hitRes.taskHits, []);
      assert.ok(!hitRes.mcpPreviewText.includes("Related Group Task Board Context"));

      // Verify MCP kb_search & kb_get_gaps output in solo mode
      const mcpBase = `http://127.0.0.1:${ov.mcp.port}`;
      const initRes = await fetch(`${mcpBase}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      }).then((r) => r.json());
      assert.ok(!initRes.result.instructions.includes("group-task-board"));
      assert.ok(!initRes.result.instructions.includes("kb_task_staging"));

      const toolsSoloRes = await fetch(`${mcpBase}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/list", params: {} }),
      }).then((r) => r.json());
      assert.equal(toolsSoloRes.result.tools.length, 9);
      assert.ok(!toolsSoloRes.result.tools.some((t) => t.name === "kb_task_staging"));

      const searchRpc = await fetch(`${mcpBase}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "kb_search", arguments: { query: "支付回调超时", roomId } },
        }),
      }).then((r) => r.json());
      assert.deepEqual(searchRpc.result.structuredContent.taskHits, []);
      assert.ok(!searchRpc.result.content[0].text.includes("Related Group Task Board Context"));

      const gapsRpc = await fetch(`${mcpBase}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "kb_get_gaps", arguments: { roomId } },
        }),
      }).then((r) => r.json());
      assert.equal(gapsRpc.result.structuredContent.taskBoardAvailable, false);
      assert.ok(!gapsRpc.result.content[0].text.includes("group_task_create"));

      // Protocol text stays unchanged in solo mode (no item 5)
      const soloProto = buildGroupBrainProtocol({ roomId, roomTitle: "单装验证群", taskBoardAvailable: false });
      assert.ok(!soloProto.includes("协同闭环"));
      assert.ok(!soloProto.includes("group-task-board"));
      const dualProto = buildGroupBrainProtocol({ roomId, roomTitle: "单装验证群", taskBoardAvailable: true });
      assert.ok(dualProto.includes("协同闭环"));
      assert.ok(dualProto.includes("group-task-board"));
      const soloSnip = buildMcpSnippets({ url: `${mcpBase}/mcp`, roomId, taskBoardAvailable: false });
      const dualSnip = buildMcpSnippets({ url: `${mcpBase}/mcp`, roomId, taskBoardAvailable: true });
      assert.ok(!soloSnip.protocol.includes("group-task-board"));
      assert.ok(dualSnip.protocol.includes("group-task-board"));
    } finally {
      await dispose();
    }
  } finally {
    await env.cleanup();
  }
});

test("Co-installed group-task-board: read-only deliverable promotion, wikilinks, dedupe, and zero file mutation", async () => {
  const env = await createTempEnv();
  try {
    const roomId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
    await writeFile(
      path.join(env.groupsDir, `${roomId}.json`),
      JSON.stringify({ roomId, title: "架构协同群", members: [] }),
    );

    const designMd = path.join(env.docsDir, "idempotency-design.md");
    const reportPdf = path.join(env.docsDir, "load-test-report.pdf");
    await writeFile(
      designMd,
      "# 幂等网关设计\n\n核心设计说明。\n\n## 1. 幂等键\n采用商户号加单号。\n\n## 2. 灾备切换\n30 秒无损切换。\n",
    );
    await writeFile(reportPdf, Buffer.from("%PDF-1.4\n% unparsed binary report\n%%EOF\n"));

    const tbBoardsDir = path.join(env.hostDataDir, "host-extension-data", "group-task-board", "boards");
    await mkdir(tbBoardsDir, { recursive: true });
    const boardPath = path.join(tbBoardsDir, `${roomId}.json`);
    const boardJson = JSON.stringify(
      {
        scopeId: roomId,
        boardVersion: 7,
        updatedAt: "2026-12-17T09:00:00.000Z",
        tasks: [
          {
            id: "t-101",
            shortId: 11,
            title: "支付网关幂等与多活改造",
            status: "done",
            priority: "high",
            assignee: "@架构师",
            progressNote: "已交付设计稿与压测报告",
            detail: "完整评审结论：采用组合幂等键，双活切流耗时小于 30 秒，压测 1500 QPS 零异常。",
            artifacts: [
              { path: designMd, label: "幂等设计文档", kind: "file" },
              { path: reportPdf, label: "压测报告 PDF", kind: "file" },
              { path: "docs/relative-spec.md", label: "相对路径规范", kind: "file" },
              { path: "https://example.com/specs/gateway-v3", label: "在线接口规范", kind: "file" },
            ],
            createdAt: "2026-12-16T08:00:00.000Z",
            updatedAt: "2026-12-17T09:00:00.000Z",
            completedAt: "2026-12-17T09:00:00.000Z",
          },
          {
            id: "t-102",
            shortId: 12,
            title: "已取消的旧任务",
            status: "cancelled",
            assignee: "开发",
            detail: "不应该出现在可沉淀列表",
            artifacts: [],
          },
        ],
      },
      null,
      2,
    );
    await writeFile(boardPath, boardJson);
    const statBefore = await stat(boardPath);

    const handlers = new Map();
    const dispose = await activate({
      dataDir: env.extDataDir,
      handle(method, fn) {
        handlers.set(method, fn);
      },
      async readSettings() {
        return { mcpEnabled: false, mcpPort: 0, mcpToken: "", mirrorIndexMarkdown: true };
      },
      async writeSettings() {},
    });

    try {
      const ov = await handlers.get("overview.get")();
      assert.equal(ov.taskBoardBridge.available, true);
      assert.equal(ov.taskBoardBridge.boardCount, 1);
      assert.equal(ov.taskBoardBridge.doneTaskCount, 1);
      assert.equal(ov.taskBoardBridge.pendingDeliverableCount, 1);

      const listBefore = await handlers.get("taskBoard.listDeliverables")({ roomId, statusFilter: "deliverable" });
      assert.equal(listBefore.tasks.length, 1);
      const task11 = listBefore.tasks[0];
      assert.equal(task11.shortId, 11);
      assert.equal(task11.assignee, "架构师", "leading @ must be stripped");
      assert.equal(task11.alreadyInKb, false);
      assert.equal(task11.artifacts.length, 4);
      assert.equal(task11.artifacts[0].existsLocal, true);
      assert.equal(task11.artifacts[2].existsLocal, false);
      assert.equal(task11.artifacts[3].isUrl, true);

      // Promote deliverables into default KB
      const promoteRes = await handlers.get("taskBoard.promoteDeliverables")({
        kbId: ov.kbs[0].id,
        items: [task11],
        includeTaskSummary: true,
      });
      // 4 artifacts + 1 task summary note card = 5 docs
      assert.equal(promoteRes.createdCount, 5);
      assert.equal(promoteRes.skippedCount, 0);

      const mdCard = promoteRes.documents.find((d) => d.filePath === designMd);
      assert.ok(mdCard);
      assert.equal(mdCard.sourceType, "file_ref");
      assert.ok(mdCard.outline.length >= 2, "local markdown deliverable should auto-extract headings");

      const pdfCard = promoteRes.documents.find((d) => d.filePath === reportPdf);
      assert.ok(pdfCard);
      assert.equal(pdfCard.sourceType, "file_ref");

      const relCard = promoteRes.documents.find((d) => d.filePath === "docs/relative-spec.md");
      assert.ok(relCard, "relative path deliverable should be preserved verbatim without joining cwd");

      const urlCard = promoteRes.documents.find((d) => d.filePath === "https://example.com/specs/gateway-v3");
      assert.ok(urlCard);
      assert.equal(urlCard.sourceType, "url");

      const summaryCard = promoteRes.documents.find((d) => d.sourceType === "note");
      assert.ok(summaryCard);
      assert.ok(summaryCard.notes.includes(`[[${mdCard.shortId}]]`), "summary card must wikilink artifact cards");
      assert.ok(summaryCard.notes.includes(`[[${pdfCard.shortId}]]`));

      // Re-list should mark task11 & all artifacts as alreadyInKb
      const listAfter = await handlers.get("taskBoard.listDeliverables")({ roomId, statusFilter: "deliverable" });
      assert.equal(listAfter.tasks[0].alreadyInKb, true);
      assert.ok(listAfter.tasks[0].artifacts.every((a) => a.alreadyInKb));
      assert.equal(listAfter.status.pendingDeliverableCount, 0);

      // Promoting again must skip duplicates idempotently
      const dupRes = await handlers.get("taskBoard.promoteDeliverables")({
        kbId: ov.kbs[0].id,
        items: [task11],
        includeTaskSummary: true,
      });
      assert.equal(dupRes.createdCount, 0);
      assert.equal(dupRes.skippedCount, 4);

      // Strict read-only invariant: sibling board JSON bytes and mtime must remain untouched
      const rawAfter = await readFile(boardPath, "utf8");
      const statAfter = await stat(boardPath);
      assert.equal(rawAfter, boardJson);
      assert.equal(statAfter.mtimeMs, statBefore.mtimeMs);
    } finally {
      await dispose();
    }
  } finally {
    await env.cleanup();
  }
});

test("Joint retrieval recalls same-room task board context (@-free), enforces strict room isolation, and respects includeTaskBoard=false", async () => {
  const env = await createTempEnv();
  try {
    const roomA = "11111111-aaaa-4aaa-8aaa-111111111111";
    const roomB = "22222222-bbbb-4bbb-8bbb-222222222222";
    const tbBoardsDir = path.join(env.hostDataDir, "host-extension-data", "group-task-board", "boards");
    await mkdir(tbBoardsDir, { recursive: true });
    await writeFile(
      path.join(tbBoardsDir, `${roomA}.json`),
      JSON.stringify({
        scopeId: roomA,
        boardVersion: 2,
        updatedAt: "2026-12-17T10:00:00.000Z",
        tasks: [
          {
            id: "ta-1",
            shortId: 21,
            title: "支付回调签名验签改造 @后端组",
            status: "in_progress",
            priority: "high",
            assignee: "@审查官",
            progressNote: "请 @运维 核对防重放时间窗口",
            detail: "全面升级支付回调签名算法到 HMAC-SHA256",
            artifacts: [{ path: "/tmp/callback-sig-v2.md", label: "验签方案", kind: "file" }],
            updatedAt: "2026-12-17T10:00:00.000Z",
          },
        ],
      }),
    );
    await writeFile(
      path.join(tbBoardsDir, `${roomB}.json`),
      JSON.stringify({
        scopeId: roomB,
        boardVersion: 1,
        updatedAt: "2026-12-17T10:00:00.000Z",
        tasks: [
          {
            id: "tb-1",
            shortId: 99,
            title: "支付回调签名B群机密任务",
            status: "in_progress",
            assignee: "@产品B",
            progressNote: "仅B群可见的私密进度",
            detail: "roomB-secret-task-content",
            artifacts: [],
            updatedAt: "2026-12-17T10:00:00.000Z",
          },
        ],
      }),
    );

    const store = await new KnowledgeBaseStore(env.extDataDir).init();
    const kb = store.listKnowledgeBases()[0];
    await store.createDocumentIndex({
      kbId: kb.id,
      sourceType: "note",
      title: "支付回调历史文档",
      summary: "介绍支付回调签名验签的基础接口字段",
    });
    const tbBridge = new TaskBoardBridge({ hostDataDir: env.hostDataDir });

    // 1. Search in roomA gets roomA task hit, never roomB, and strips leading @ mentions
    const resA = await searchKnowledgeBases(store, {
      query: "支付回调签名",
      roomId: roomA,
      roomTitle: "核心研发群",
      taskBoardBridge: tbBridge,
    });
    assert.equal(resA.taskHits.length, 1);
    assert.equal(resA.taskHits[0].shortId, 21);
    assert.equal(resA.taskHits[0].assignee, "审查官");
    assert.ok(!resA.taskHits[0].title.includes("@后端组"));
    assert.ok(!resA.taskHits[0].progressNote.includes("@运维"));

    const mdA = formatSearchHitsMarkdown(resA);
    assert.ok(mdA.includes("Related Group Task Board Context"));
    assert.ok(mdA.includes("#21"));
    assert.ok(!mdA.includes("roomB-secret-task-content"));
    assert.ok(!mdA.includes("#99"));
    assert.ok(!/(^|\s)@[\w\u4e00-\u9fff]/u.test(mdA), "rendered markdown must be strictly @-free");

    // 2. Explicit opt-out via includeTaskBoard: false
    const resNoTb = await searchKnowledgeBases(store, {
      query: "支付回调签名",
      roomId: roomA,
      taskBoardBridge: tbBridge,
      includeTaskBoard: false,
    });
    assert.deepEqual(resNoTb.taskHits, []);

    // 3. No roomId -> never leaks any room's task board
    const resGlobal = await searchKnowledgeBases(store, {
      query: "支付回调签名",
      taskBoardBridge: tbBridge,
    });
    assert.deepEqual(resGlobal.taskHits, []);

    // 4. MCP kb_search integrates taskHits for roomA and isolates roomB
    const mcp = new McpKnowledgeServer({ store, hostDataDir: env.hostDataDir, taskBoardBridge: tbBridge });
    await mcp.start({ port: 0 });
    try {
      const baseUrl = `http://127.0.0.1:${mcp.getStatus().port}`;
      const rpcA = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "kb_search", arguments: { query: "支付回调签名", roomId: roomA } },
        }),
      }).then((r) => r.json());
      assert.equal(rpcA.result.structuredContent.taskHits.length, 1);
      assert.equal(rpcA.result.structuredContent.taskHits[0].shortId, 21);
      assert.ok(!rpcA.result.content[0].text.includes("roomB-secret-task-content"));
    } finally {
      await mcp.stop();
    }

    assert.equal(stripLeadingAt("@@架构师"), "架构师");
    store.close();
  } finally {
    await env.cleanup();
  }
});

test("Knowledge gap dispatch to group-task-board: live MCP creation + graceful degrade on 401 auth and offline", async () => {
  const env = await createTempEnv();
  try {
    const roomId = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
    await writeFile(
      path.join(env.groupsDir, `${roomId}.json`),
      JSON.stringify({ roomId, title: "应急排障群", members: [] }),
    );
    const tbDir = path.join(env.hostDataDir, "host-extension-data", "group-task-board");
    await mkdir(path.join(tbDir, "boards"), { recursive: true });
    await writeFile(
      path.join(tbDir, "boards", `${roomId}.json`),
      JSON.stringify({ scopeId: roomId, boardVersion: 1, updatedAt: new Date().toISOString(), tasks: [] }),
    );

    let mockMode = "ok";
    const capturedCalls = [];
    const mockMcp = await startMockJsonServer((req, res, body) => {
      if (mockMode === "auth401") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized" }));
        return;
      }
      capturedCalls.push(body);
      const args = body?.params?.arguments || {};
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            content: [{ type: "text", text: "created" }],
            structuredContent: {
              scopeId: args.roomId || roomId,
              boardVersion: 2,
              task: {
                id: "tb-created-1",
                shortId: 42,
                title: args.title,
                status: args.status,
                priority: args.priority,
              },
            },
          },
        }),
      );
    });

    const runtimeFile = path.join(tbDir, "mcp-runtime.json");
    await writeFile(
      runtimeFile,
      JSON.stringify({
        running: true,
        url: `${mockMcp.url}/mcp`,
        port: Number(new URL(mockMcp.url).port),
        pid: process.pid,
        updatedAt: new Date().toISOString(),
      }),
    );

    const handlers = new Map();
    const dispose = await activate({
      dataDir: env.extDataDir,
      handle(method, fn) {
        handlers.set(method, fn);
      },
      async readSettings() {
        return { mcpEnabled: false, mcpPort: 0, mcpToken: "", mirrorIndexMarkdown: true };
      },
      async writeSettings() {},
    });

    try {
      // Seed a real open gap
      await handlers.get("search.hitTest")({
        query: "数据库分库分表扩容操作步骤",
        roomId,
        recordGaps: true,
      });
      const ov = await handlers.get("overview.get")();
      const gap = ov.openGaps.find((g) => g.query.includes("分库分表"));
      assert.ok(gap);

      // 1. Live MCP dispatch succeeds and sends strict schema-compliant fields
      const okRes = await handlers.get("taskBoard.dispatchGap")({ gapId: gap.id, roomId });
      assert.equal(okRes.ok, true);
      assert.equal(okRes.degraded, false);
      assert.equal(okRes.shortId, 42);
      assert.equal(capturedCalls.length, 1);
      assert.equal(capturedCalls[0].params.name, "group_task_create");
      assert.equal(capturedCalls[0].params.arguments.roomId, roomId);
      assert.ok(capturedCalls[0].params.arguments.detail.includes(gap.id));

      // 2. Bearer token protection (HTTP 401) -> graceful degrade with fallbackPrompt
      mockMode = "auth401";
      const authRes = await handlers.get("taskBoard.dispatchGap")({ gapId: gap.id, roomId });
      assert.equal(authRes.ok, false);
      assert.equal(authRes.degraded, true);
      assert.equal(authRes.reason, "auth_required");
      assert.ok(authRes.fallbackPrompt.includes("数据库分库分表扩容操作步骤"));
      assert.ok(!/(^|\s)@[\w\u4e00-\u9fff]/u.test(authRes.fallbackPrompt));

      // 3. Offline MCP (runtime running=false) -> graceful degrade with mcp_offline
      await writeFile(runtimeFile, JSON.stringify({ running: false, url: null, port: null, pid: null }));
      const offRes = await handlers.get("taskBoard.dispatchGap")({ gapId: gap.id, roomId });
      assert.equal(offRes.ok, false);
      assert.equal(offRes.degraded, true);
      assert.equal(offRes.reason, "mcp_offline");
      assert.ok(offRes.fallbackPrompt.includes("group-task-board"));
    } finally {
      await dispose();
      await mockMcp.close();
    }
  } finally {
    await env.cleanup();
  }
});

test("Three-way Group Shared Memory coexistence: manual notes + group-memory + group-task-board + group-kb", () => {
  const roomId = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
  const manualHeader = "本群用于支付核心架构评审与线上排障。";
  const gmBody = "### 群记忆\n- [纠错] 回调验签改用 HMAC-SHA256\n";
  const gmHash = createHash("sha256").update(`group:${roomId}${gmBody}`).digest("hex");
  const gmBlock = `<!-- group-memory:v1:3:${gmHash} -->\n${gmBody}<!-- group-memory:end -->`;
  const tbBlock = [
    GROUP_TASK_BOARD_MARKER_START,
    "### 群聊任务看板规范",
    "- 所有交付产物路径登记到任务看板，完成后同步沉淀入外脑",
    GROUP_TASK_BOARD_MARKER_END,
  ].join("\n");
  const originalContent = `${manualHeader}\n\n${gmBlock}\n\n${tbBlock}`;

  const kbs = [{ id: "kb1", name: "核心研发外脑", slug: "core-dev", stats: { docCount: 12 } }];
  const topDocs = [
    { shortId: "doc-aaa111", title: "支付网关接口规范 v2", sourceType: "file_ref" },
    { shortId: "doc-bbb222", title: "支付多活目录总览", sourceType: "dir_ref" },
  ];

  // 1. Insert group-kb card alongside both sibling blocks
  const inserted = buildAdaptiveKbNavCard({
    roomId,
    currentContent: originalContent,
    mountedKbs: kbs,
    topDocs,
    openGapCount: 2,
    locale: "zh-CN",
    limit: 4096,
  });
  assert.equal(inserted.ok, true);
  assert.equal(inserted.hasGroupMemorySection, true);
  assert.equal(inserted.hasTaskBoardSection, true);
  assert.ok(inserted.next.includes(manualHeader));
  assert.ok(inserted.next.includes(gmBlock), "group-memory block must remain byte-for-byte intact");
  assert.ok(inserted.next.includes(tbBlock), "group-task-board block must remain byte-for-byte intact");
  assert.ok(inserted.next.includes("<!-- group-kb:v1:"));
  assert.ok(inserted.next.includes("<!-- group-kb:end -->"));

  // 2. Remove group-kb card -> restores manual + group-memory + group-task-board intact
  const removed = projectKbNavCard({
    roomId,
    currentContent: inserted.next,
    remove: true,
    limit: 4096,
  });
  assert.equal(removed.ok, true);
  assert.equal(removed.hasGroupMemorySection, true);
  assert.equal(removed.hasTaskBoardSection, true);
  assert.ok(!removed.next.includes("<!-- group-kb:"));
  assert.ok(removed.next.includes(gmBlock));
  assert.ok(removed.next.includes(tbBlock));
  assert.ok(removed.next.includes(manualHeader));

  // 3. Tight 1024-byte budget auto-downgrades group-kb level to compact/minimal without touching sibling sections
  const paddedOriginal = `${manualHeader}\n${"补充团队长期约定说明。".repeat(12)}\n\n${gmBlock}\n\n${tbBlock}`;
  const tightLimit = Math.max(1024, Buffer.byteLength(paddedOriginal, "utf8") + 320);
  const tight = buildAdaptiveKbNavCard({
    roomId,
    currentContent: paddedOriginal,
    mountedKbs: kbs,
    topDocs,
    openGapCount: 2,
    locale: "zh-CN",
    limit: tightLimit,
  });
  assert.equal(tight.ok, true);
  assert.ok(
    tight.compactLevel === "compact" || tight.compactLevel === "minimal",
    `expected compact/minimal, got ${tight.compactLevel}`,
  );
  assert.ok(tight.bytes <= tightLimit);
  assert.ok(tight.next.includes(gmBlock));
  assert.ok(tight.next.includes(tbBlock));
});

test("v1.3.0 Task staging workspace: lazy creation, write/append, path guard, zero formal-KB pollution, stagingHits & cross-room isolation", async () => {
  const env = await createTempEnv();
  try {
    const roomA = "11111111-1234-4111-8111-111111111111";
    const roomB = "22222222-1234-4222-8222-222222222222";
    await writeFile(
      path.join(env.groupsDir, `${roomA}.json`),
      JSON.stringify({ roomId: roomA, title: "架构协同群A", members: [] }),
    );
    await writeFile(
      path.join(env.groupsDir, `${roomB}.json`),
      JSON.stringify({ roomId: roomB, title: "产品评审群B", members: [] }),
    );

    const tbBoardsDir = path.join(env.hostDataDir, "host-extension-data", "group-task-board", "boards");
    await mkdir(tbBoardsDir, { recursive: true });
    await writeFile(
      path.join(tbBoardsDir, `${roomA}.json`),
      JSON.stringify({
        scopeId: roomA,
        boardVersion: 1,
        updatedAt: new Date().toISOString(),
        tasks: [{ id: "ta-12", shortId: 12, title: "回调签名灰度", status: "in_progress", artifacts: [] }],
      }),
    );
    await writeFile(
      path.join(tbBoardsDir, `${roomB}.json`),
      JSON.stringify({
        scopeId: roomB,
        boardVersion: 1,
        updatedAt: new Date().toISOString(),
        tasks: [{ id: "tb-1", shortId: 1, title: "产品排期", status: "in_progress", artifacts: [] }],
      }),
    );

    const store = await new KnowledgeBaseStore(env.extDataDir).init();
    const tbBridge = new TaskBoardBridge({ hostDataDir: env.hostDataDir });
    const formalKb = store.listKnowledgeBases()[0];
    const mcp = new McpKnowledgeServer({ store, hostDataDir: env.hostDataDir, taskBoardBridge: tbBridge });
    await mcp.start({ port: 0 });

    const callRpc = async (endpoint, method, params = {}) =>
      fetch(`http://127.0.0.1:${mcp.getStatus().port}${endpoint}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }).then((r) => r.json());

    try {
      // 1. Dynamic tool exposure: 10 tools on global & room endpoints, 9 tools on single-KB endpoint
      const globalTools = (await callRpc("/mcp", "tools/list")).result.tools;
      const roomATools = (await callRpc(`/mcp/room/${roomA}`, "tools/list")).result.tools;
      const kbTools = (await callRpc(`/mcp/kb/${formalKb.slug}`, "tools/list")).result.tools;
      assert.equal(globalTools.length, 10);
      assert.ok(globalTools.some((t) => t.name === "kb_task_staging"));
      assert.equal(roomATools.length, 10);
      assert.ok(roomATools.some((t) => t.name === "kb_task_staging"));
      assert.equal(kbTools.length, 9, "Single-KB endpoint must not expose kb_task_staging");
      assert.ok(!kbTools.some((t) => t.name === "kb_task_staging"));

      // 2. Lazy info query must NOT create staging dir on disk
      const infoBefore = await callRpc(`/mcp/room/${roomA}`, "tools/call", {
        name: "kb_task_staging",
        arguments: { action: "info" },
      });
      assert.equal(infoBefore.result.isError, undefined);
      assert.equal(infoBefore.result.structuredContent.fileCount, 0);
      assert.equal(infoBefore.result.structuredContent.totalBytes, 0);
      assert.ok(infoBefore.result.structuredContent.stagingDir.includes(roomA));
      assert.equal(existsSync(store.stagingRootDir), false, "staging root must stay absent before first write");

      // 3. Path traversal filenames must be rejected
      for (const badName of ["../escape.md", "sub/nested.md", "..\\win.md"]) {
        const badRes = await callRpc(`/mcp/room/${roomA}`, "tools/call", {
          name: "kb_task_staging",
          arguments: { action: "write", taskShortId: 12, fileName: badName, content: "evil" },
        });
        assert.equal(badRes.result.isError, true, `Should reject traversal fileName=${badName}`);
      }
      assert.equal(existsSync(store.stagingRootDir), false);

      // 4. Write & append staging draft in roomA
      const writeRes = await callRpc(`/mcp/room/${roomA}`, "tools/call", {
        name: "kb_task_staging",
        arguments: {
          action: "write",
          taskShortId: 12,
          fileName: "rollout-plan.md",
          title: "回调签名阶梯灰度方案",
          content: "# 回调签名阶梯灰度方案\n\n第一阶段先放量 10% 白名单商户。\n",
        },
      });
      assert.equal(writeRes.result.isError, undefined);
      const written = writeRes.result.structuredContent;
      assert.equal(written.action, "created");
      assert.equal(written.taskShortId, 12);
      assert.ok(existsSync(written.filePath));
      if (process.platform !== "win32") {
        const fileMode = (await stat(written.filePath)).mode & 0o777;
        assert.equal(fileMode, 0o600, "Staging file should be written with 0o600 permissions");
      }

      const tailMarker = "独有尾部压测暗号-ZETA-9081";
      const appendRes = await callRpc(`/mcp/room/${roomA}`, "tools/call", {
        name: "kb_task_staging",
        arguments: {
          action: "write",
          taskShortId: 12,
          fileName: "rollout-plan.md",
          content: `${"中间补充压测日志记录。\n".repeat(40)}\n## 尾段验收指标\n${tailMarker}：异常拒绝率需低于 0.05%。\n`,
          append: true,
        },
      });
      assert.equal(appendRes.result.structuredContent.action, "updated");
      const stagingDocId = appendRes.result.structuredContent.document.id;

      // 5. Zero formal-KB pollution: formal KB list, global doc list, and indexes/ mirror exclude staging
      assert.equal(store.listKnowledgeBases().length, 1);
      assert.equal(store.listKnowledgeBases().some((k) => k.isStaging), false);
      assert.equal(store.listDocuments(null).some((d) => d.id === stagingDocId), false);
      assert.equal(existsSync(path.join(store.indexesDir, `task-staging-${roomA.slice(0, 8)}`)), false);

      // 6. Room-isolated search recalls tail segment in stagingHits without polluting formal hits or suppressing gaps
      const searchA = await callRpc(`/mcp/room/${roomA}`, "tools/call", {
        name: "kb_search",
        arguments: { query: tailMarker, includeStaging: true },
      });
      assert.equal(searchA.result.structuredContent.hits.length, 0);
      assert.equal(searchA.result.structuredContent.stagingHits.length, 1);
      assert.equal(searchA.result.structuredContent.stagingHits[0].docId, stagingDocId);
      assert.equal(searchA.result.structuredContent.gapRecorded, true, "Staging hit must not suppress formal gap radar");
      assert.ok(searchA.result.content[0].text.includes("Group Task Staging Workspace (WIP · Ephemeral)"));
      assert.ok(searchA.result.content[0].text.includes("WIP · #12"));

      // Opt-out includeStaging: false
      const searchANoStaging = await callRpc(`/mcp/room/${roomA}`, "tools/call", {
        name: "kb_search",
        arguments: { query: tailMarker, includeStaging: false },
      });
      assert.equal(searchANoStaging.result.structuredContent.stagingHits.length, 0);

      // 7. Strict cross-room isolation: roomB cannot search, read, get, batch-get, or touch roomA staging docs
      const searchB = await callRpc(`/mcp/room/${roomB}`, "tools/call", {
        name: "kb_search",
        arguments: { query: tailMarker, includeStaging: true },
      });
      assert.equal(searchB.result.structuredContent.stagingHits.length, 0);

      const readB = await callRpc(`/mcp/room/${roomB}`, "tools/call", {
        name: "kb_read_content",
        arguments: { doc: stagingDocId },
      });
      assert.equal(readB.result.isError, true, "roomB must not read roomA staging content");
      assert.match(readB.result.content[0].text, /outside|scope|denied/iu);

      const getB = await callRpc(`/mcp/room/${roomB}`, "tools/call", {
        name: "kb_get_doc_index",
        arguments: { doc: stagingDocId },
      });
      assert.equal(getB.result.isError, true, "roomB must not inspect roomA staging card");
      assert.match(getB.result.content[0].text, /outside|scope|denied/iu);

      const batchB = await callRpc(`/mcp/room/${roomB}`, "tools/call", {
        name: "kb_batch_get",
        arguments: { docs: [stagingDocId] },
      });
      assert.equal(batchB.result.structuredContent.count, 0);
      assert.equal(batchB.result.structuredContent.items.length, 0);
      assert.ok(batchB.result.structuredContent.missing.some((m) => m.includes(stagingDocId)));

      const crossWriteB = await callRpc(`/mcp/room/${roomB}`, "tools/call", {
        name: "kb_task_staging",
        arguments: { action: "list", roomId: roomA },
      });
      assert.equal(crossWriteB.result.isError, true, "Scoped roomB endpoint must reject cross-room roomId override");

      // Same-room read succeeds
      const readA = await callRpc(`/mcp/room/${roomA}`, "tools/call", {
        name: "kb_read_content",
        arguments: { doc: stagingDocId, maxLines: 20 },
      });
      assert.equal(readA.result.isError, undefined);
      assert.ok(readA.result.content[0].text.includes("回调签名阶梯灰度方案"));

      // kb_upsert_index must refuse directly mutating staging cards
      const upsertStaging = await callRpc(`/mcp/room/${roomA}`, "tools/call", {
        name: "kb_upsert_index",
        arguments: { doc: stagingDocId, title: "非法篡改暂存卡" },
      });
      assert.equal(upsertStaging.result.isError, true);
    } finally {
      await mcp.stop();
      store.close();
    }
  } finally {
    await env.cleanup();
  }
});

test("v1.3.0 Task staging lifecycle: real-copy promote into formal vault/, resolveGapId, per-room cleanupCompleted safety & empty dir prune", async () => {
  const env = await createTempEnv();
  try {
    const roomA = "aaaaaaaa-2222-4111-8111-aaaaaaaaaaaa";
    const roomB = "bbbbbbbb-2222-4222-8222-bbbbbbbbbbbb";
    await writeFile(
      path.join(env.groupsDir, `${roomA}.json`),
      JSON.stringify({ roomId: roomA, title: "架构群A", members: [] }),
    );
    await writeFile(
      path.join(env.groupsDir, `${roomB}.json`),
      JSON.stringify({ roomId: roomB, title: "数据群B", members: [] }),
    );

    const tbBoardsDir = path.join(env.hostDataDir, "host-extension-data", "group-task-board", "boards");
    await mkdir(tbBoardsDir, { recursive: true });
    // Both roomA and roomB have task #1, but roomA #1 is done while roomB #1 is still in_progress
    await writeFile(
      path.join(tbBoardsDir, `${roomA}.json`),
      JSON.stringify({
        scopeId: roomA,
        boardVersion: 2,
        updatedAt: new Date().toISOString(),
        tasks: [{ id: "ra-1", shortId: 1, title: "双活容灾架构定稿", status: "done", artifacts: [] }],
      }),
    );
    await writeFile(
      path.join(tbBoardsDir, `${roomB}.json`),
      JSON.stringify({
        scopeId: roomB,
        boardVersion: 2,
        updatedAt: new Date().toISOString(),
        tasks: [{ id: "rb-1", shortId: 1, title: "数据仓库离线调度设计", status: "in_progress", artifacts: [] }],
      }),
    );

    const handlers = new Map();
    const dispose = await activate({
      dataDir: env.extDataDir,
      handle(method, fn) {
        handlers.set(method, fn);
      },
      async readSettings() {
        return { mcpEnabled: false, mcpPort: 0, mcpToken: "", mirrorIndexMarkdown: true };
      },
      async writeSettings() {},
    });

    try {
      const ov0 = await handlers.get("overview.get")();
      const formalKb = ov0.kbs[0];
      assert.equal(ov0.tools.length, 10);
      assert.ok(ov0.tools.some((t) => t.name === "kb_task_staging"));

      // Record an open gap to verify resolveGapId on promote
      await handlers.get("search.hitTest")({
        query: "双活容灾架构定稿切流方案",
        roomId: roomA,
        recordGaps: true,
      });
      const openGap = (await handlers.get("gaps.list")({ status: "open" })).gaps[0];
      assert.ok(openGap);

      // Write staging files in roomA #1 (done) and roomB #1 (in_progress)
      const draftA = await handlers.get("taskBoard.stagingWrite")({
        roomId: roomA,
        taskShortId: 1,
        fileName: "failover-final.md",
        title: "双活容灾切流定稿",
        content: "# 双活容灾切流定稿\n\n核心结论：跨区切流耗时 24 秒，零数据丢失。\n",
        notes: "已完成评审，准备转正",
      });
      const draftB = await handlers.get("taskBoard.stagingWrite")({
        roomId: roomB,
        taskShortId: 1,
        fileName: "dw-wip.md",
        title: "数仓调度草稿",
        content: "# 数仓调度草稿\n\n仍在编写 DAG 依赖。\n",
      });
      assert.ok(existsSync(draftA.filePath));
      assert.ok(existsSync(draftB.filePath));

      // Promote draftA into formal KB (must copy into formal vault/<slug>/... and resolve gap)
      const promoteRes = await handlers.get("taskBoard.stagingPromote")({
        docIds: [draftA.document.id],
        kbId: formalKb.id,
        tags: ["双活定稿"],
        resolveGapId: openGap.id,
        removeStaging: false,
      });
      assert.equal(promoteRes.promotedCount, 1);
      const formalDoc = promoteRes.documents[0];
      assert.equal(formalDoc.sourceType, "vault_file");
      assert.ok(formalDoc.filePath.includes(path.join("vault", formalKb.slug)));
      assert.notEqual(formalDoc.filePath, draftA.filePath, "Promoted doc must be an independent copy in formal vault/");
      assert.ok(!formalDoc.tags.includes("task-staging"), "Temporary staging tag must be stripped");
      assert.ok(formalDoc.notes.includes(`staging-origin:${draftA.document.id}`));
      assert.ok(formalDoc.notes.includes(`task-board:${roomA}:#1`));

      // Gap must be resolved
      const remainingOpenGaps = (await handlers.get("gaps.list")({ status: "open" })).gaps;
      assert.equal(remainingOpenGaps.some((g) => g.id === openGap.id), false);

      // Staging list should mark draftA as alreadyPromoted=true
      const listedBeforeCleanup = await handlers.get("taskBoard.stagingList")({});
      const itemA = listedBeforeCleanup.items.find((i) => i.docId === draftA.document.id);
      const itemB = listedBeforeCleanup.items.find((i) => i.docId === draftB.document.id);
      assert.equal(itemA.alreadyPromoted, true);
      assert.equal(itemA.taskCompleted, true);
      assert.equal(itemB.alreadyPromoted, false);
      assert.equal(itemB.taskCompleted, false);

      // Global cleanupCompleted=true must remove roomA #1 (done), prune roomA empty dir, and NEVER touch roomB #1 (in_progress)!
      const cleanRes = await handlers.get("taskBoard.stagingCleanup")({ cleanupCompleted: true });
      assert.equal(cleanRes.removedCount, 1);
      assert.deepEqual(cleanRes.removedDocIds, [draftA.document.id]);
      assert.equal(existsSync(draftA.filePath), false, "roomA staging file must be deleted");
      assert.equal(existsSync(draftA.stagingDir), false, "roomA empty staging dir must be pruned");
      assert.equal(existsSync(draftB.filePath), true, "roomB in-progress #1 staging file must remain intact!");

      // Critical safety check: promoted formal document in vault/ must remain 100% readable after staging cleanup
      assert.equal(existsSync(formalDoc.filePath), true);
      const formalContent = await handlers.get("doc.readContent")({ docId: formalDoc.id, maxLines: 20 });
      assert.equal(formalContent.readableAsText, true);
      assert.ok(formalContent.content.includes("跨区切流耗时 24 秒"));
    } finally {
      await dispose();
    }
  } finally {
    await env.cleanup();
  }
});

test("v1.3.2 Web main sidebar panel stylesheet sync & cascade guard", async () => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const pageCss = (await readFile(path.join(repoRoot, "page/style.css"), "utf8")).trim();
  const webCss = await readFile(path.join(repoRoot, "web/style.css"), "utf8");
  const webJs = await readFile(path.join(repoRoot, "web/index.mjs"), "utf8");

  const marker = "/* === SYNCED PAGE WORKBENCH STYLES (from page/style.css) === */";
  const markerIdx = webCss.indexOf(marker);
  assert.notEqual(markerIdx, -1, "web/style.css must embed page/style.css so CH Web left-sidebar panel is styled");
  assert.equal(
    webCss.slice(markerIdx + marker.length).trim(),
    pageCss,
    "Embedded workbench styles in web/style.css must match page/style.css verbatim",
  );
  assert.equal(/@import\b/iu.test(pageCss), false);
  assert.equal(/@import\b/iu.test(webCss), false);
  assert.ok(pageCss.includes(".ekb-root .ekb-btn.ekb-btn-indigo:hover:not(:disabled)"));
  assert.ok(webJs.includes("ensurePageStyles(container)"));
});

test("CodexHost v0.49+ rooms: 4-tier formerThreadIds resolution, remote room/peer isolation & prefixed refs", async () => {
  const env = await createTempEnv();
  try {
    const localRoomId = "11111111-4949-4111-8111-111111111111";
    const remoteRoomId = "22222222-4949-4222-8222-222222222222";
    const removedRoomId = "33333333-4949-4333-8333-333333333333";

    await writeFile(
      path.join(env.groupsDir, `${localRoomId}.json`),
      JSON.stringify({
        roomId: localRoomId,
        title: "本地研发群",
        memoryMaxBytes: 8192,
        leaderMemberId: "m-lead",
        formerSeatHistoryVersion: 2,
        members: [
          {
            memberId: "m-lead",
            handle: "architect",
            threadId: "thr-new-lead",
            formerThreadIds: ["thr-old-lead-1", "thr-shared-collision"],
            status: "active",
          },
          {
            memberId: "m-remote-peer",
            handle: "peer_agent",
            threadId: "thr-remote-peer-only",
            hostId: "remote-host-abc",
            status: "active",
          },
        ],
      }),
    );

    await writeFile(
      path.join(env.groupsDir, `${remoteRoomId}.json`),
      JSON.stringify({
        roomId: remoteRoomId,
        title: "远端镜像群（必须隔离）",
        remote: { hostId: "remote-host-abc" },
        members: [
          {
            memberId: "m-rem",
            handle: "rem",
            threadId: "thr-new-lead",
            status: "active",
          },
        ],
      }),
    );

    await writeFile(
      path.join(env.groupsDir, `${removedRoomId}.json`),
      JSON.stringify({
        roomId: removedRoomId,
        title: "历史成员群",
        members: [
          {
            memberId: "m-gone",
            handle: "ex_member",
            threadId: "thr-shared-collision",
            formerThreadIds: ["thr-removed-former-only"],
            status: "removed",
          },
        ],
      }),
    );

    // 1. Prefixed ref parsers
    assert.equal(extractGroupRoomId(`group:${localRoomId.toUpperCase()}`), localRoomId);
    assert.equal(extractGroupRoomId(`group-room:${localRoomId}`), localRoomId);
    assert.equal(extractGroupRoomId(`codex://groups/${localRoomId}?tab=kb`), localRoomId);
    assert.equal(extractThreadId("codex://threads/thr-old-lead-1?focus=1"), "thr-old-lead-1");

    // 2. Remote mirrored rooms and remote peer members are excluded
    const rooms = await listGroupRooms(env.hostDataDir);
    assert.equal(rooms.some((r) => r.roomId === remoteRoomId), false, "Remote mirrored room must be ignored");
    const local = rooms.find((r) => r.roomId === localRoomId);
    assert.ok(local);
    assert.equal(local.memoryMaxBytes, 8192);
    assert.equal(local.leaderMemberId, "m-lead");
    assert.equal(local.formerSeatHistoryVersion, 2);
    assert.equal(local.members.length, 1, "Remote peer seat must be filtered out");
    assert.equal(await getGroupRoom(env.hostDataDir, remoteRoomId), null);
    assert.equal(await findGroupRoomByThreadId(env.hostDataDir, "thr-remote-peer-only"), null);

    // 3. Direct getGroupRoom accepts prefixed group refs
    const byPrefixed = await getGroupRoom(env.hostDataDir, `group:${localRoomId}`);
    assert.equal(byPrefixed?.roomId, localRoomId);

    // 4. 4-tier priority threadId matching
    // Tier 1: active current
    const t1 = await findGroupRoomByThreadId(env.hostDataDir, "codex://threads/thr-new-lead");
    assert.equal(t1?.room.roomId, localRoomId);
    assert.equal(t1?.matchedFormerThread, false);

    // Tier 2 beats Tier 3: active formerThreadIds wins over removed current threadId
    const t2 = await findGroupRoomByThreadId(env.hostDataDir, "thr-shared-collision");
    assert.equal(t2?.room.roomId, localRoomId);
    assert.equal(t2?.matchedFormerThread, true);

    // Tier 4: removed historical formerThreadIds fallback
    const t4 = await findGroupRoomByThreadId(env.hostDataDir, "thr-removed-former-only");
    assert.equal(t4?.room.roomId, removedRoomId);
    assert.equal(t4?.matchedFormerThread, true);

    // 5. MCP & backend room.resolve honor formerThreadIds and prefixed roomId
    const store = await new KnowledgeBaseStore(env.extDataDir).init();
    const kb = store.listKnowledgeBases()[0];
    await store.createDocumentIndex({ kbId: kb.id, sourceType: "note", title: "重置会话检索测试", summary: "历史会话仍可查外脑" });
    const mcp = new McpKnowledgeServer({ store, hostDataDir: env.hostDataDir });
    await mcp.start({ port: 0 });
    try {
      const base = `http://127.0.0.1:${mcp.getStatus().port}`;
      const listRpc = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "kb_list", arguments: { threadId: "codex://threads/thr-old-lead-1" } },
        }),
      }).then((r) => r.json());
      assert.equal(listRpc.result.structuredContent.roomId, localRoomId);
      assert.equal(listRpc.result.structuredContent.matchedFormerThread, true);
    } finally {
      await mcp.stop();
      store.close();
    }
  } finally {
    await env.cleanup();
  }
});

test("CodexHost v0.49+ harnesses: 23+ built-in labels & bounded ctx.harnesses.describe concurrency (<= 6)", async () => {
  const env = await createTempEnv();
  try {
    // Verify newly added CodexHost v0.46-v0.49 harnesses have clean labels
    for (const id of [
      "codex",
      "claude",
      "opencode",
      "gemini",
      "antigravity",
      "cursor-cli",
      "kimi-code",
      "kiro-cli",
      "minimax-code",
      "doubao",
      "dsh",
      "workbuddy",
      "workbuddy-cn",
      "qoder",
      "qwen-code",
      "copilot",
      "grok",
      "roo",
    ]) {
      assert.ok(KNOWN_HARNESS_LABELS[id], `Expected built-in harness label for "${id}"`);
      assert.ok(formatHarnessLabel(id).length > 0);
    }

    // Create a mock CodexHost External Listener returning 14 harnesses
    const harnessIds = [
      "codex",
      "claude",
      "antigravity",
      "cursor-cli",
      "kimi-code",
      "kiro-cli",
      "minimax-code",
      "doubao",
      "dsh",
      "workbuddy",
      "workbuddy-cn",
      "qoder",
      "qwen-code",
      "custom-agent-x",
    ];
    const mockHost = await startMockJsonServer((req, res) => {
      if (req.url === "/v1/harness/list") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ harnesses: harnessIds }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    try {
      const credPath = path.join(env.hostDataDir, "cli-credentials.json");
      await writeFile(
        credPath,
        JSON.stringify({
          schemaVersion: 1,
          endpoint: mockHost.url,
          token: "test-token",
          pid: process.pid,
          startedAt: new Date().toISOString(),
        }),
        { mode: 0o600 },
      );

      let inFlight = 0;
      let peakInFlight = 0;
      const assist = new SessionAssistManager({
        dataDir: env.extDataDir,
        codexHostDataDir: env.hostDataDir,
        describeHarness: async (id) => {
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 15));
          inFlight -= 1;
          if (id === "custom-agent-x") return { id, name: "Custom Agent Official" };
          if (id === "qoder") throw new Error("Simulated describe error");
          return { id, name: KNOWN_HARNESS_LABELS[id] || id };
        },
      });

      const info = await assist.getInfo({ forceRefresh: true });
      assert.equal(info.available, true);
      assert.equal(info.harnesses.length, harnessIds.length);
      assert.ok(peakInFlight <= 6, `describeHarness concurrency must stay <= 6 (saw ${peakInFlight})`);
      assert.equal(info.harnesses.find((h) => h.id === "custom-agent-x")?.name, "Custom Agent Official");
      assert.equal(info.harnesses.find((h) => h.id === "qoder")?.name, "Qoder", "Failed describe must fall back gracefully");
      await assist.dispose();
    } finally {
      await mockHost.close();
    }
  } finally {
    await env.cleanup();
  }
});

test("CodexHost v0.49+ strict IPC contract: toJsonSafe sanitization, 2 MiB guard & fast dispose (< 1s)", async () => {
  // 1. Strict JSON safety for nested arrays/NaN/Infinity/functions/Buffer/Date/circular
  const circular = { a: 1, badNum: Number.NaN, inf: Number.POSITIVE_INFINITY, fn: () => {}, sym: Symbol("x") };
  circular.self = circular;
  const cleaned = toJsonSafe({
    arr: [1, undefined, Number.NaN, Buffer.from("bin"), () => {}, new Date("2026-12-18T00:00:00.000Z")],
    circular,
  });
  const serialized = JSON.stringify(cleaned);
  assert.ok(!serialized.includes("undefined"));
  assert.deepEqual(cleaned.arr, [1, null, null, null, null, "2026-12-18T00:00:00.000Z"]);
  assert.equal(cleaned.circular.badNum, null);
  assert.equal(cleaned.circular.inf, null);
  assert.equal(cleaned.circular.self, null);
  assert.equal("fn" in cleaned.circular, false);
  assert.equal("sym" in cleaned.circular, false);

  // 2. 2 MiB IPC payload guard trims oversized doc content & rejects unshrinkable >2 MiB payloads cleanly
  const hugeContent = "A".repeat(2_200_000);
  const trimmed = guardIpcResponse("doc.readContent", { content: hugeContent, title: "big.md" });
  assert.equal(trimmed.ipcTruncated, true);
  assert.ok(Buffer.byteLength(JSON.stringify(trimmed), "utf8") < 1_850_000);
  assert.ok(trimmed.content.includes("Truncated to fit CodexHost 2 MiB IPC limit"));

  assert.throws(
    () => guardIpcResponse("kb.export", { blob: "X".repeat(2_100_000) }),
    /exceeds CodexHost 2 MiB transport limit/u,
  );

  // 3. Backend dispose finishes well within CodexHost's strict 1000ms budget
  const env = await createTempEnv();
  try {
    const handlers = new Map();
    const dispose = await activate({
      dataDir: env.extDataDir,
      handle(method, fn) {
        handlers.set(method, fn);
      },
      async readSettings() {
        return { mcpEnabled: true, mcpPort: 0, mcpToken: "", mirrorIndexMarkdown: true };
      },
      async writeSettings() {},
    });
    await handlers.get("overview.get")();
    const t0 = Date.now();
    await dispose();
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 900, `dispose() must complete under 900ms (took ${elapsed}ms)`);
  } finally {
    await env.cleanup();
  }
});

test("CodexHost v0.49+ Web & Page contract checks: watchGroups, openMain, openThread, color-scheme & Escape stopPropagation", async () => {
  const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const webJs = await readFile(path.join(repoRoot, "web/index.mjs"), "utf8");
  const pageJs = await readFile(path.join(repoRoot, "page/index.mjs"), "utf8");
  const pageCss = await readFile(path.join(repoRoot, "page/style.css"), "utf8");

  assert.ok(webJs.includes("api.threads?.watchGroups"), "web/index.mjs should subscribe to api.threads.watchGroups");
  assert.ok(webJs.includes("api.panels?.openMain"), "web/index.mjs should support api.panels.openMain");
  assert.ok(webJs.includes("data-cx-color-scheme"), "web/index.mjs should observe data-cx-color-scheme");
  assert.ok(webJs.includes("data-color-scheme"), "web/index.mjs should observe data-color-scheme");
  assert.ok(webJs.includes("navigate: api.navigate"), "web/index.mjs should pass navigate API to full page");
  assert.ok(webJs.includes("storage: api.storage"), "web/index.mjs should pass storage API to full page");
  assert.ok(webJs.includes("data-cx-web-ext-right-strip-action"), "web/index.mjs should fallback to strip button for sibling task board");

  assert.ok(pageJs.includes("e.stopPropagation()"), "page/index.mjs must stop Escape propagation when closing inner drawers");
  assert.ok(pageJs.includes("resolveOpenThread("), "page/index.mjs should open sessions via shared/host-navigation.mjs");
  assert.ok(pageJs.includes('setAttribute("data-color-scheme"'), "page/index.mjs should sync data-color-scheme");
  assert.ok(pageJs.includes('setAttribute("data-host-target"'), "page/index.mjs should sync data-host-target");

  assert.ok(pageCss.includes("--cx-page-bg"), "page/style.css should integrate --cx-page-* host tokens");
  assert.ok(pageCss.includes("--dsh-frame-top-clearance"), "page/style.css should respect top frame safe clearance");
  assert.ok(pageCss.includes("color-scheme: inherit"), "page/style.css should set color-scheme: inherit on form controls");
});
