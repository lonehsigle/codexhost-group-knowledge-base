import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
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
    assert.equal(toolsRes.json.result.tools.length, 7);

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
