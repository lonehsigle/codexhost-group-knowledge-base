import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { activate as activateBackend } from "../backend/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const port = Number(process.env.PREVIEW_PORT || 41789);

const tempRoot = await mkdtemp(path.join(os.tmpdir(), "ekb-preview-"));
const hostDataDir = path.join(tempRoot, "codexhost-data");
const extDataDir = path.join(hostDataDir, "host-extension-data", "group-knowledge-base");
const groupsDir = path.join(hostDataDir, "mapping-store", "groups");
const sampleDocsDir = path.join(tempRoot, "sample-docs");

await mkdir(extDataDir, { recursive: true });
await mkdir(groupsDir, { recursive: true });
await mkdir(sampleDocsDir, { recursive: true });

// Seed sample local PDF (binary placeholder) & Markdown files
const samplePdfPath = path.join(sampleDocsDir, "payment-gateway-v2.pdf");
const sampleMdPath = path.join(sampleDocsDir, "oauth-refresh-guide.md");
await writeFile(samplePdfPath, Buffer.from("%PDF-1.4\n% Sample unparsed PDF placeholder\n%%EOF\n"));
await writeFile(
  sampleMdPath,
  [
    "# OAuth 2.1 令牌自动续期指南",
    "",
    "本指南说明 CodexHost 远程服务在遇到 HTTP 401 时的自动刷新策略。",
    "",
    "## 1. 触发时机",
    "当请求返回 HTTP 401 或距离访问令牌过期不足 120 秒时触发静默刷新。",
    "",
    "## 2. 并发锁与降级",
    "同一连接仅允许一个并发续期请求，避免重复失效；若刷新凭据失效则提示重新授权。",
  ].join("\n"),
);

// Seed two mock CodexHost group rooms
const room1Id = "11111111-1111-4111-8111-111111111111";
const room2Id = "22222222-2222-4222-8222-222222222222";
await writeFile(
  path.join(groupsDir, `${room1Id}.json`),
  JSON.stringify({
    roomId: room1Id,
    title: "核心后端架构群",
    pinned: true,
    updatedAt: new Date().toISOString(),
    members: [
      { memberId: "m1", handle: "architect", displayName: "架构师", threadId: "thr-arch-1", status: "active" },
      { memberId: "m2", handle: "reviewer", displayName: "审查官", threadId: "thr-rev-1", status: "active" },
    ],
  }),
);
await writeFile(
  path.join(groupsDir, `${room2Id}.json`),
  JSON.stringify({
    roomId: room2Id,
    title: "产品需求评审群",
    pinned: false,
    updatedAt: new Date().toISOString(),
    members: [
      { memberId: "m3", handle: "pm", displayName: "产品经理", threadId: "thr-pm-1", status: "active" },
    ],
  }),
);

// Wire mock Host RPC context for backend
const handlers = new Map();
let storedSettings = { mcpEnabled: true, mcpPort: 39746, mcpToken: "", mirrorIndexMarkdown: true };
const disposeBackend = await activateBackend({
  dataDir: extDataDir,
  handle(method, fn) {
    handlers.set(method, fn);
  },
  async readSettings() {
    return storedSettings;
  },
  async writeSettings(next) {
    storedSettings = { ...next };
  },
});

// Seed initial sample docs & v1.1.0 features (Agent Context, [[wikilinks]], revisions, knowledge gaps) via real RPC
const ov0 = await handlers.get("overview.get")();
const defaultKbId = ov0.kbs[0].id;
await handlers.get("kb.update")({
  kbId: defaultKbId,
  agentContext: "本库为研发团队默认外脑，回答接口、鉴权与错误码问题时优先引用具体页码或章节，并以最新版本号为准。",
});
const createdPdf = await handlers.get("doc.create")({
  kbId: defaultKbId,
  sourceType: "file_ref",
  filePath: samplePdfPath,
  title: "支付网关接口规范 v2 (PDF)",
  summary: "包含聚合支付下单、回调验签、异步通知重试机制与错误码对照表，PDF 不做解析，按页码大纲直读。",
  outline: [
    { title: "架构与接入准备", level: 1, hint: "P1-P6" },
    { title: "回调签名校验与防重放", level: 1, hint: "P7-P14" },
    { title: "错误码速查表 (40001-40999)", level: 1, hint: "P15-P24" },
  ],
  problems: ["支付回调签名怎么验证？", "错误码 40012 代表什么意思？", "异步通知重试间隔是多久？"],
  tags: ["pdf", "支付", "接口规范"],
  notes: "以 v2.3 为准，重点看 P7-P14 验签规则。",
});
const createdMd = await handlers.get("doc.create")({
  kbId: defaultKbId,
  sourceType: "file_ref",
  filePath: sampleMdPath,
  problems: ["OAuth 令牌过期如何自动续期？", "并发刷新令牌会冲突吗？"],
  tags: ["oauth", "鉴权", "markdown", "接口规范"],
  notes: `接口鉴权与支付回调验签说明互补，详见 [[${createdPdf.document.shortId}]]。`,
});
// Create a second revision on PDF card linking back to the OAuth guide
await handlers.get("doc.update")({
  docId: createdPdf.document.id,
  notes: `以 v2.3 为准，重点看 P7-P14 验签规则；令牌续期参见 [[${createdMd.document.shortId}]]。`,
});
// Seed an example open knowledge gap via hitTest
await handlers.get("search.hitTest")({
  query: "灰度发布回滚操作步骤",
  roomId: room1Id,
  recordGaps: true,
});

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".png": "image/png",
  ".json": "application/json; charset=utf-8",
};

const htmlShell = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>外脑知识库插件 · 本地交互预览</title>
  <link rel="stylesheet" href="/page/style.css" />
  <link rel="stylesheet" href="/web/style.css" />
  <style>
    body { margin: 0; background: #eef2f6; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    .preview-layout { display: grid; grid-template-columns: minmax(0, 1fr) 320px; min-height: 100vh; }
    .preview-side { border-left: 1px solid #cbd5e1; background: #ffffff; color: #0f172a; overflow-y: auto; }
    .preview-side-bar { padding: 8px 10px; font-size: 11.5px; background: #f1f5f9; border-bottom: 1px solid #cbd5e1; color: #475569; font-weight: 600; display:flex; justify-content:space-between; align-items:center; }
    @media (max-width: 980px) { .preview-layout { grid-template-columns: 1fr; } .preview-side { border-left: none; border-top: 1px solid #cbd5e1; } }
  </style>
</head>
<body>
  <div class="preview-layout">
    <div id="page-root"></div>
    <aside class="preview-side">
      <div class="preview-side-bar">
        <span>CH Web 群聊右侧栏模拟</span>
        <select id="room-switcher" style="font-size:11px">
          <option value="${room1Id}">核心后端架构群</option>
          <option value="${room2Id}">产品需求评审群</option>
        </select>
      </div>
      <div id="sidebar-root"></div>
    </aside>
  </div>
  <script type="module">
    import { mount } from "/page/index.mjs";
    import { activate as activateWeb } from "/web/index.mjs";

    const backend = {
      async invoke(method, params) {
        const res = await fetch("/rpc", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ method, params }),
        });
        const data = await res.json();
        if (!res.ok || data.error) throw new Error(data.error || "RPC error");
        return data.result;
      }
    };

    await mount(document.getElementById("page-root"), {
      id: "group-knowledge-base",
      locale: "zh-CN",
      colorScheme: "light",
      backend,
    });

    const sessionListeners = new Set();
    let currentSessionId = "${room1Id}";
    const switcher = document.getElementById("room-switcher");
    switcher.addEventListener("change", () => {
      currentSessionId = switcher.value;
      for (const fn of sessionListeners) fn({ id: currentSessionId });
    });

    activateWeb({
      backend,
      storage: { onChange: () => () => {} },
      track: () => {},
      rightSidebar: {
        registerTab(tab) {
          tab.render(document.getElementById("sidebar-root"), {
            sessionId: currentSessionId,
            signal: new AbortController().signal,
            onSessionChange(cb) {
              sessionListeners.add(cb);
              return () => sessionListeners.delete(cb);
            },
          });
          return () => {};
        },
      },
      panels: { register: () => () => {} },
    });
  </script>
</body>
</html>`;

const server = createServer(async (req, res) => {
  const u = new URL(req.url || "/", `http://127.0.0.1:${port}`);
  if (u.pathname === "/" || u.pathname === "/index.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(htmlShell);
    return;
  }
  if (u.pathname === "/rpc" && req.method === "POST") {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    try {
      const { method, params } = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      const fn = handlers.get(method);
      if (!fn) throw new Error(`Unknown RPC method: ${method}`);
      const result = await fn(params);
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ result }));
    } catch (err) {
      res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
    return;
  }

  const safePath = path.resolve(rootDir, `.${u.pathname}`);
  if (!safePath.startsWith(rootDir + path.sep)) {
    res.writeHead(403);
    res.end("Forbidden");
    return;
  }
  try {
    const data = await readFile(safePath);
    res.writeHead(200, { "content-type": MIME[path.extname(safePath)] || "application/octet-stream" });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end("Not Found");
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Preview server running at http://127.0.0.1:${port}/`);
  console.log(`Sample PDF: ${samplePdfPath}`);
  console.log(`Sample MD:  ${sampleMdPath}`);
});

async function shutdown() {
  server.close();
  await disposeBackend().catch(() => {});
  await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
