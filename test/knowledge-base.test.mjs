import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { deflateRawSync, gzipSync } from "node:zlib";
import { parseArchiveBuffer } from "../backend/archive.mjs";
import {
  buildKbNavigationCardBody,
  formatDocAsGroupMemoryLine,
  GroupMemoryBridge,
  projectKbNavCard,
} from "../backend/group-memory-bridge.mjs";
import { activate } from "../backend/index.mjs";
import { McpKnowledgeServer } from "../backend/mcp-server.mjs";
import { embedDocument, searchKnowledgeBases } from "../backend/retrieval.mjs";
import { SessionAssistManager } from "../backend/session-assist.mjs";
import { KnowledgeBaseStore } from "../backend/store.mjs";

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
