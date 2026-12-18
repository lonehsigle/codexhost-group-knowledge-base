import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { activate as activateBackend } from "../backend/index.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const port = Number(process.env.PREVIEW_PORT || 41789);

const tempRoot = await mkdtemp(path.join(os.tmpdir(), "ekb-preview-"));
const hostDataDir = path.join(tempRoot, "codexhost-data");
const extDataDir = path.join(hostDataDir, "host-extension-data", "group-knowledge-base");
const groupMemDir = path.join(hostDataDir, "host-extension-data", "group-memory");
const taskBoardDir = path.join(hostDataDir, "host-extension-data", "group-task-board");
const taskBoardBoardsDir = path.join(taskBoardDir, "boards");
const groupsDir = path.join(hostDataDir, "mapping-store", "groups");
const sampleDocsDir = path.join(tempRoot, "sample-docs");
const sampleFolderDir = path.join(tempRoot, "sample-folder");
const sampleDeliverablesDir = path.join(tempRoot, "task-deliverables");

await mkdir(extDataDir, { recursive: true });
await mkdir(groupMemDir, { recursive: true });
await mkdir(taskBoardBoardsDir, { recursive: true });
await mkdir(groupsDir, { recursive: true });
await mkdir(sampleDocsDir, { recursive: true });
await mkdir(sampleDeliverablesDir, { recursive: true });
await mkdir(path.join(sampleFolderDir, "architecture"), { recursive: true });
await mkdir(path.join(sampleFolderDir, "runbooks"), { recursive: true });
await mkdir(path.join(sampleFolderDir, "specs"), { recursive: true });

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

// Seed sample local folder with nested docs, PDF & macOS junk file (.DS_Store) for folder-mount testing
await writeFile(
  path.join(sampleFolderDir, "architecture", "gateway-design.md"),
  [
    "# 支付网关高可用架构设计",
    "",
    "采用多活边缘网关 + 幂等订单总线，保障回调投递至少一次。",
    "",
    "## 1. 幂等键策略",
    "使用 `merchant_id + out_trade_no` 组合幂等键，Redis 窗口期 24 小时。",
    "",
    "## 2. 限流与熔断",
    "单商户突发超过 800 QPS 自动切换降级队列并触发告警。",
  ].join("\n"),
);
await writeFile(
  path.join(sampleFolderDir, "runbooks", "incident-checklist.md"),
  [
    "# 线上支付告警应急排障手册",
    "",
    "用于值班同学在 5 分钟内定位回调超时与签名失败告警。",
    "",
    "## 1. 回调超时核查",
    "检查下游商户响应耗时与死信队列积压条数。",
    "",
    "## 2. 签名告警核查",
    "核对 X-Pay-Timestamp 是否超出 5 分钟防重放窗口。",
  ].join("\n"),
);
await writeFile(
  path.join(sampleFolderDir, "specs", "settlement-spec-v3.pdf"),
  Buffer.from("%PDF-1.4\n% Settlement v3 unparsed binary PDF\n%%EOF\n"),
);
await writeFile(
  path.join(sampleFolderDir, "architecture", "verify-signature.ts"),
  "export function verifyWebhookSig(payload: string, sig: string): boolean {\n  return payload.length > 0 && sig.startsWith('sha256=');\n}\n",
);
await writeFile(path.join(sampleFolderDir, ".DS_Store"), Buffer.from([0, 0, 0, 1]));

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

// Seed mock sibling `group-memory` SQLite database (exact schema compatibility)
function seedMockGroupMemoryDb(dbPath) {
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

  const now = Date.now();
  const daysAgo = (d) => now - d * 86_400_000;
  const ins = db.prepare(
    "INSERT INTO snapshots (scope, version, title, updated, action, items) VALUES (?, ?, ?, ?, ?, ?)",
  );

  ins.run(
    `group:${room1Id}`,
    3,
    "核心后端架构群",
    now,
    "seed",
    JSON.stringify([
      {
        id: "gm-101",
        kind: "correction",
        text: "支付回调签名验证已于 v2.4 改用 HMAC-SHA256 + X-Pay-Timestamp（5分钟防重放窗口），原文档 v2 中的 MD5 签名已废弃，切勿再使用 MD5",
        helpful: 4,
        harmful: 0,
        pinned: true,
        archived: false,
        updated: now - 3600_000,
        seq: 18,
        source: "group-chat",
      },
      {
        id: "gm-102",
        kind: "pattern",
        text: "灰度发布回滚操作步骤：先在网关将 canary 流量权重切回 0%，执行 helm rollback pay-api --wait，再核对错误率与回调积压队列",
        helpful: 3,
        harmful: 0,
        pinned: false,
        archived: false,
        updated: daysAgo(2),
        seq: 16,
        source: "group-chat",
      },
      {
        id: "gm-103",
        kind: "decision",
        text: "生产环境数据库 DDL 变更一律先在只读演练库核查执行计划，确认无全表锁后再走变更单灰度执行",
        helpful: 2,
        harmful: 0,
        pinned: false,
        archived: false,
        updated: daysAgo(5),
        seq: 14,
        source: "group-chat",
      },
      {
        id: "gm-104",
        kind: "error",
        text: "OAuth 刷新并发未加单飞锁会导致双端同时失效，修复方案已在网关层引入 per-client mutex",
        helpful: 1,
        harmful: 0,
        pinned: false,
        archived: false,
        updated: daysAgo(45),
        seq: 5,
        source: "group-chat",
      },
    ]),
  );

  ins.run(
    "global",
    2,
    "全局规则库",
    now,
    "seed",
    JSON.stringify([
      {
        id: "gm-201",
        kind: "rule",
        text: "严禁在代码、日志或外脑索引卡中明文记录生产环境 API Key、Webhook Secret 或签名私钥",
        helpful: 5,
        harmful: 0,
        pinned: true,
        archived: false,
        updated: daysAgo(1),
        seq: 20,
        source: "manual",
      },
    ]),
  );

  ins.run(
    `group:${room2Id}`,
    1,
    "产品需求评审群",
    now,
    "seed",
    JSON.stringify([
      {
        id: "gm-301",
        kind: "correction",
        text: "产品需求评审群专属内部结论：Q4 支付页面视觉改版延期一周发布",
        helpful: 2,
        harmful: 0,
        pinned: false,
        archived: false,
        updated: now,
        seq: 3,
        source: "group-chat",
      },
    ]),
  );

  db.close();
}

seedMockGroupMemoryDb(path.join(groupMemDir, "memory.sqlite"));

// Seed sample task-board deliverable files & sibling `group-task-board` boards + local mock MCP
const deliverableDesignPath = path.join(sampleDeliverablesDir, "sample-deliverable-design.md");
const deliverableReportPath = path.join(sampleDeliverablesDir, "sample-deliverable-report.pdf");
const deliverableSigPath = path.join(sampleDeliverablesDir, "webhook-sig-migration.md");
await writeFile(
  deliverableDesignPath,
  [
    "# 支付网关幂等与多活改造方案",
    "",
    "本方案用于核心支付链路双活容灾与回调幂等去重。",
    "",
    "## 1. 幂等表与索引设计",
    "以 `merchant_id + out_trade_no` 建立唯一索引并配合 Redis 24h 去重缓存。",
    "",
    "## 2. 双活切流演练清单",
    "跨区切流要求在 30 秒内完成，零重复扣款。",
  ].join("\n"),
);
await writeFile(
  deliverableReportPath,
  Buffer.from("%PDF-1.4\n% Sample task deliverable stress test report PDF\n%%EOF\n"),
);
await writeFile(
  deliverableSigPath,
  [
    "# 支付回调签名验签改造说明",
    "",
    "记录由 MD5 升级至 HMAC-SHA256 + X-Pay-Timestamp 的迁移步骤与灰度开关。",
    "",
    "## 1. 兼容期双签校验",
    "灰度期间允许老商户按白名单回退并输出告警日志。",
  ].join("\n"),
);

const tbNowIso = new Date().toISOString();
const room1BoardPath = path.join(taskBoardBoardsDir, `${room1Id}.json`);
const room2BoardPath = path.join(taskBoardBoardsDir, `${room2Id}.json`);
await writeFile(
  room1BoardPath,
  JSON.stringify(
    {
      scopeId: room1Id,
      boardVersion: 5,
      updatedAt: tbNowIso,
      tasks: [
        {
          id: "tb-task-11",
          shortId: 11,
          title: "支付网关幂等与多活改造方案",
          status: "done",
          priority: "high",
          assignee: "@架构师",
          progressNote: "已完成评审并交付设计稿与压测报告，建议沉淀入外脑长期归档",
          detail:
            "最终架构评审结论：全面启用 `merchant_id + out_trade_no` 组合幂等键，双活切流耗时控制在 30 秒以内，压测峰值 1500 QPS 零重复扣款。",
          artifacts: [
            { path: deliverableDesignPath, label: "多活与幂等设计文档", kind: "file" },
            { path: deliverableReportPath, label: "1500 QPS 压测验收报告 PDF", kind: "file" },
          ],
          createdAt: tbNowIso,
          updatedAt: tbNowIso,
          completedAt: tbNowIso,
        },
        {
          id: "tb-task-12",
          shortId: 12,
          title: "支付回调签名验签改造（HMAC-SHA256）",
          status: "in_progress",
          priority: "high",
          assignee: "@审查官",
          progressNote: "正在推进旧商户白名单灰度切换与 X-Pay-Timestamp 防重放告警联调",
          detail:
            "支付回调签名验签改造：全面弃用 MD5，统一使用 HMAC-SHA256 与 5 分钟防重放窗口，旧商户兼容期 14 天。",
          artifacts: [{ path: deliverableSigPath, label: "回调验签迁移说明", kind: "file" }],
          createdAt: tbNowIso,
          updatedAt: tbNowIso,
          completedAt: "",
        },
      ],
    },
    null,
    2,
  ),
);
await writeFile(
  room2BoardPath,
  JSON.stringify(
    {
      scopeId: room2Id,
      boardVersion: 2,
      updatedAt: tbNowIso,
      tasks: [
        {
          id: "tb-task-r2-1",
          shortId: 1,
          title: "Q4 支付页面改版需求冻结（仅产品群可见）",
          status: "done",
          priority: "normal",
          assignee: "产品经理",
          progressNote: "产品评审群已完成需求冻结",
          detail: "产品需求评审群内部结论：Q4 视觉改版延期一周，切勿泄露给其他群聊。",
          artifacts: [],
          createdAt: tbNowIso,
          updatedAt: tbNowIso,
          completedAt: tbNowIso,
        },
      ],
    },
    null,
    2,
  ),
);

// Lightweight local mock `group-task-board` MCP server for one-click knowledge-gap dispatch testing
const mockTaskBoardMcpServer = createServer(async (req, res) => {
  const reqUrl = new URL(req.url || "/", "http://127.0.0.1");
  if (reqUrl.pathname !== "/mcp" || req.method !== "POST") {
    res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: "Not Found" }));
    return;
  }
  try {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const rpc = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (rpc.method === "tools/call" && rpc.params?.name === "group_task_create") {
      const args = rpc.params.arguments || {};
      const targetScope = String(args.roomId || room1Id).trim().toLowerCase();
      const boardFile = path.join(taskBoardBoardsDir, `${targetScope}.json`);
      let board = { scopeId: targetScope, boardVersion: 0, updatedAt: new Date().toISOString(), tasks: [] };
      try {
        board = JSON.parse(await readFile(boardFile, "utf8"));
      } catch {
        // create new board
      }
      const nextShortId = board.tasks.reduce((max, t) => Math.max(max, Number(t.shortId) || 0), 0) + 1;
      const nowIso = new Date().toISOString();
      const newTask = {
        id: `tb-task-${targetScope.slice(0, 6)}-${nextShortId}`,
        shortId: nextShortId,
        title: String(args.title || "未命名任务"),
        status: args.status || "todo",
        priority: args.priority || "normal",
        assignee: args.assignee || "",
        progressNote: args.progressNote || "",
        detail: args.detail || "",
        artifacts: Array.isArray(args.artifacts) ? args.artifacts : [],
        createdAt: nowIso,
        updatedAt: nowIso,
        completedAt: "",
      };
      board.tasks.push(newTask);
      board.boardVersion = (Number(board.boardVersion) || 0) + 1;
      board.updatedAt = nowIso;
      await writeFile(boardFile, JSON.stringify(board, null, 2));
      res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: rpc.id ?? null,
          result: {
            content: [{ type: "text", text: `Created task #${newTask.shortId}: ${newTask.title}` }],
            structuredContent: {
              scopeId: targetScope,
              boardVersion: board.boardVersion,
              task: newTask,
            },
          },
        }),
      );
      return;
    }
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id ?? null, error: { code: -32601, message: "Method not found" } }));
  } catch (err) {
    res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
  }
});
await new Promise((resolve) => mockTaskBoardMcpServer.listen(0, "127.0.0.1", resolve));
const mockTaskBoardMcpPort = mockTaskBoardMcpServer.address().port;
const mockTaskBoardMcpUrl = `http://127.0.0.1:${mockTaskBoardMcpPort}/mcp`;
await writeFile(
  path.join(taskBoardDir, "mcp-runtime.json"),
  JSON.stringify(
    {
      running: true,
      url: mockTaskBoardMcpUrl,
      sseUrl: `http://127.0.0.1:${mockTaskBoardMcpPort}/sse`,
      port: mockTaskBoardMcpPort,
      pid: process.pid,
      updatedAt: tbNowIso,
    },
    null,
    2,
  ),
);

// Simulated CodexHost Group Shared Memory store (with pre-existing `group-memory` block for coexistence verification)
function makeFakeGroupMemoryBlock(scope, body) {
  const hash = createHash("sha256").update(scope + body).digest("hex");
  return `<!-- group-memory:v1:2:${hash} -->\n${body}<!-- group-memory:end -->`;
}

const room1GroupMemBody = [
  "### 群聊记忆（group-memory）",
  "- [纠错] 支付回调签名验证已于 v2.4 改用 HMAC-SHA256 + X-Pay-Timestamp，禁止再使用 MD5",
  "- [规则] 严禁明文记录生产私钥",
  "",
].join("\n");

const room1TaskBoardBlock = [
  "<!-- group-task-board:start -->",
  "### 群聊任务看板规范",
  "- 任务进展与交付产物路径请同步登记在 `group-task-board`",
  "<!-- group-task-board:end -->",
].join("\n");

const mockSharedMemories = new Map([
  [
    room1Id,
    {
      version: 2,
      maxBytes: 4096,
      content: `本群用于核心后端架构评审与线上排障。\n\n${makeFakeGroupMemoryBlock(`group:${room1Id}`, room1GroupMemBody)}\n\n${room1TaskBoardBlock}`,
    },
  ],
  [
    room2Id,
    {
      version: 1,
      maxBytes: 4096,
      content: "本群用于产品需求评审与排期同步。",
    },
  ],
]);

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

// Seed initial sample docs & features via real RPC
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
await handlers.get("doc.update")({
  docId: createdPdf.document.id,
  notes: `以 v2.3 为准，重点看 P7-P14 验签规则；令牌续期参见 [[${createdMd.document.shortId}]]。`,
});
// Seed an example open knowledge gap that has clues in `group-memory`
await handlers.get("search.hitTest")({
  query: "灰度发布回滚操作步骤",
  roomId: room1Id,
  recordGaps: true,
});
// Seed two ephemeral task-staging drafts for room1 (#11 done & #12 in_progress)
await handlers.get("taskBoard.stagingWrite")({
  roomId: room1Id,
  taskShortId: 11,
  fileName: "task-11-review-notes.md",
  title: "双活压测评审临时记录",
  content: [
    "# 双活压测评审临时记录",
    "",
    "记录任务 #11 压测过程中的临时指标与回放参数，供评审后决定是否转正入正式外脑。",
    "",
    "## 压测回放摘要",
    "1500 QPS 下跨区切流耗时 24 秒，幂等表无冲突锁等待。",
  ].join("\n"),
  notes: "任务 #11 已完成，评审确认后可转正并清理临时副本。",
  actor: "architect",
});
await handlers.get("taskBoard.stagingWrite")({
  roomId: room1Id,
  taskShortId: 12,
  fileName: "hmac-rollout-draft.md",
  title: "HMAC-SHA256 白名单阶梯灰度草案",
  content: [
    "# HMAC-SHA256 白名单阶梯灰度草案",
    "",
    "本稿为任务 #12 进行中的临时协作方案，记录阶梯灰度放量节奏与 X-Pay-Timestamp 告警阈值。",
    "",
    "## 阶梯放量节奏",
    "首日放量 10% 白名单商户，观察签名拒绝率低于 0.05% 后扩量至 50%。",
  ].join("\n"),
  notes: "仍在联调阶段（WIP），待全量切流完成后再转正。",
  actor: "reviewer",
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
        <div style="display:flex;gap:6px;align-items:center">
          <button id="theme-toggle" type="button" style="font-size:11px;cursor:pointer">切换暗黑</button>
          <select id="room-switcher" style="font-size:11px">
            <option value="${room1Id}">核心后端架构群</option>
            <option value="${room2Id}">产品需求评审群</option>
          </select>
        </div>
      </div>
      <div id="sidebar-opentab-banner" data-preview-opentab-banner style="display:none;padding:6px 10px;font-size:11px;background:#ecfdf5;color:#065f46;border-bottom:1px solid #a7f3d0;"></div>
      <div id="sidebar-title-bar" data-preview-sidebar-title style="padding:4px 10px;font-size:11px;color:#475569;border-bottom:1px solid #e2e8f0;background:#f8fafc;">Tab 标题：外脑知识库</div>
      <button type="button" data-cx-web-ext-right-strip-action="group-task-board:task-board" style="display:none" id="mock-taskboard-strip-btn"></button>
      <div id="sidebar-root" data-cx-color-scheme="light"></div>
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

    const schemeListeners = new Set();
    const storageListeners = new Set();
    const groupsListeners = new Set();
    let currentScheme = "light";
    const themeBtn = document.getElementById("theme-toggle");
    themeBtn.addEventListener("click", () => {
      currentScheme = currentScheme === "light" ? "dark" : "light";
      document.documentElement.setAttribute("data-color-scheme", currentScheme);
      document.documentElement.setAttribute("data-theme", currentScheme);
      document.getElementById("sidebar-root")?.setAttribute("data-cx-color-scheme", currentScheme);
      document.body.style.background = currentScheme === "dark" ? "#0b1117" : "#eef2f6";
      const side = document.querySelector(".preview-side");
      if (side) {
        side.style.background = currentScheme === "dark" ? "#121a23" : "#ffffff";
        side.style.color = currentScheme === "dark" ? "#e6edf5" : "#0f172a";
      }
      themeBtn.textContent = currentScheme === "dark" ? "切换浅色" : "切换暗黑";
      for (const fn of schemeListeners) fn(currentScheme);
    });

    window.__lastOpenedThread = null;
    window.__lastOpenedMainPanel = null;
    window.__lastOpenedRightTab = null;
    window.__mockTaskBoardStripClicks = 0;
    document.getElementById("mock-taskboard-strip-btn")?.addEventListener("click", () => {
      window.__mockTaskBoardStripClicks += 1;
      const banner = document.getElementById("sidebar-opentab-banner");
      if (banner) {
        banner.style.display = "block";
        banner.textContent = "已通过右侧栏 Strip 图标切换到兄弟插件 group-task-board";
      }
    });

    await mount(document.getElementById("page-root"), {
      id: "group-knowledge-base",
      hostTarget: "desktop",
      locale: "zh-CN",
      colorScheme: currentScheme,
      backend,
      storage: {
        onChange(cb) {
          storageListeners.add(cb);
          return () => storageListeners.delete(cb);
        },
      },
      navigate: {
        async openThread(threadId) {
          window.__lastOpenedThread = threadId;
        },
      },
      onColorSchemeChange(cb) {
        schemeListeners.add(cb);
        return () => schemeListeners.delete(cb);
      },
    });

    const sessionListeners = new Set();
    const paramsListeners = new Set();
    let currentSessionId = "${room1Id}";
    const switcher = document.getElementById("room-switcher");
    switcher.addEventListener("change", () => {
      currentSessionId = switcher.value;
      for (const fn of sessionListeners) fn({ id: currentSessionId });
    });
    window.__triggerSideParams = (nextParams) => {
      for (const fn of paramsListeners) fn(nextParams);
    };
    window.__triggerGroupsWatch = (snapshot = { revision: Date.now(), groups: [] }) => {
      for (const fn of groupsListeners) fn(snapshot);
    };

    activateWeb({
      backend,
      storage: {
        onChange(cb) {
          storageListeners.add(cb);
          return () => storageListeners.delete(cb);
        },
      },
      navigate: {
        async openThread(threadId) {
          window.__lastOpenedThread = threadId;
        },
      },
      threads: {
        watchGroups(cb) {
          groupsListeners.add(cb);
          cb({ revision: 1, groups: [] });
          return () => groupsListeners.delete(cb);
        },
      },
      track: () => {},
      rightSidebar: {
        openTab(tabId, opts) {
          window.__lastOpenedRightTab = { tabId, opts: opts || null };
          // Simulate CodexHost v0.47+ per-extension isolation: returning false for foreign tabId triggers strip fallback
          if (tabId !== "external-brain-kb") return false;
          return true;
        },
        registerTab(tab) {
          tab.render(document.getElementById("sidebar-root"), {
            sessionId: currentSessionId,
            signal: new AbortController().signal,
            setTitle(nextTitle) {
              const bar = document.getElementById("sidebar-title-bar");
              if (!bar) return;
              const text =
                nextTitle === null
                  ? "外脑知识库"
                  : typeof nextTitle === "string"
                    ? nextTitle
                    : nextTitle["zh-CN"] || nextTitle.en || "外脑知识库";
              bar.textContent = "Tab 标题：" + text;
            },
            onSessionChange(cb) {
              sessionListeners.add(cb);
              return () => sessionListeners.delete(cb);
            },
            onParamsChange(cb) {
              paramsListeners.add(cb);
              return () => paramsListeners.delete(cb);
            },
          });
          return () => {};
        },
      },
      panels: {
        register: () => () => {},
        openMain(panelId) {
          window.__lastOpenedMainPanel = panelId;
          const banner = document.getElementById("sidebar-opentab-banner");
          if (banner) {
            banner.style.display = "block";
            banner.textContent = "已通过 api.panels.openMain 打开主面板：" + panelId;
          }
          return true;
        },
      },
    });
  </script>
</body>
</html>`;

const webPanelHtmlShell = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>CH Web 左侧栏主面板模拟 — 外脑知识库 (仅加载 web/style.css)</title>
  <link rel="stylesheet" href="/web/style.css" />
  <style>
    /* Simulate CH Web host Tailwind/Preflight global resets */
    html, body { margin: 0; padding: 0; min-height: 100%; background: #ffffff; color: #0f172a; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    button { background: transparent; border: 0; padding: 0; color: inherit; }
    h1, h2, h3 { font-size: 2rem; font-weight: 800; margin: 14px 0; }
    input, select, textarea { border: 0; background: transparent; }
    .ch-shell { display: grid; grid-template-columns: 56px minmax(0, 1fr); min-height: 100vh; }
    .ch-left-rail { background: #f8fafc; border-right: 1px solid #e2e8f0; display: flex; flex-direction: column; align-items: center; padding: 12px 0; gap: 10px; }
    html[data-color-scheme="dark"] .ch-left-rail,
    html[data-theme="dark"] .ch-left-rail { background: #0f172a; border-color: #1e293b; color: #e2e8f0; }
    .ch-rail-btn { width: 36px; height: 36px; border-radius: 8px; border: 1px solid #cbd5e1; display: grid; place-items: center; cursor: pointer; font-size: 12px; }
    .ch-main-panel { min-width: 0; min-height: 100vh; overflow-y: auto; }
  </style>
</head>
<body>
  <div class="ch-shell">
    <nav class="ch-left-rail" aria-label="CH Web Left Rail">
      <button id="web-panel-theme-toggle" class="ch-rail-btn" type="button" title="切换暗黑/浅色">🌓</button>
    </nav>
    <main id="main-panel-root" class="ch-main-panel"></main>
  </div>
  <script type="module">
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

    // Simulate CodexHost v0.49.0 standalone main panel Escape dismiss listener (bubble phase on window)
    window.__hostEscDismissCount = 0;
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !e.defaultPrevented) {
        window.__hostEscDismissCount += 1;
      }
    });

    const webPanelGroupsListeners = new Set();
    window.__triggerWebPanelGroupsWatch = (snapshot = { revision: Date.now(), groups: [] }) => {
      for (const fn of webPanelGroupsListeners) fn(snapshot);
    };

    document.getElementById("web-panel-theme-toggle").addEventListener("click", () => {
      const next = document.documentElement.getAttribute("data-color-scheme") === "dark" ? "light" : "dark";
      document.documentElement.setAttribute("data-color-scheme", next);
      document.documentElement.setAttribute("data-theme", next);
    });

    activateWeb({
      backend,
      storage: { onChange: () => () => {} },
      threads: {
        watchGroups(cb) {
          webPanelGroupsListeners.add(cb);
          cb({ revision: 1, groups: [] });
          return () => webPanelGroupsListeners.delete(cb);
        },
      },
      navigate: {
        async openThread(threadId) {
          window.__lastOpenedThread = threadId;
        },
      },
      track: () => {},
      rightSidebar: { registerTab: () => () => {} },
      panels: {
        register(panel) {
          panel.render(document.getElementById("main-panel-root"), new AbortController().signal);
          return () => {};
        },
        openMain: () => true,
      },
    });
  </script>
</body>
</html>`;

async function readJsonBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
}

const server = createServer(async (req, res) => {
  const u = new URL(req.url || "/", `http://127.0.0.1:${port}`);
  if (u.pathname === "/" || u.pathname === "/index.html") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(htmlShell);
    return;
  }
  if (u.pathname === "/web-panel") {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(webPanelHtmlShell);
    return;
  }
  if (u.pathname === "/sample-info") {
    res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
    res.end(
      JSON.stringify({
        sampleFolderDir,
        samplePdfPath,
        sampleMdPath,
        sampleDeliverablesDir,
        taskBoardDir,
        mockTaskBoardMcpUrl,
        room1Id,
        room2Id,
      }),
    );
    return;
  }
  if (u.pathname === "/rpc" && req.method === "POST") {
    try {
      const { method, params } = await readJsonBody(req);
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

  // Mock CH Web Group Shared Memory HTTP bridge endpoints
  if (u.pathname.startsWith("/api/codexhost/") && req.method === "POST") {
    try {
      const body = await readJsonBody(req);
      const method = u.pathname.slice("/api/codexhost/".length);
      const args = body?.payload?.args || {};
      const groupId = String(args.groupId || "").trim().toLowerCase();
      const mem = mockSharedMemories.get(groupId) || { version: 1, maxBytes: 4096, content: "" };

      if (method === "groups/memory/read") {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            result: {
              ok: true,
              value: {
                groupId,
                content: mem.content,
                version: mem.version,
                maxBytes: mem.maxBytes,
              },
            },
          }),
        );
        return;
      }
      if (method === "groups/get") {
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            result: {
              ok: true,
              value: {
                groupId,
                memoryVersion: mem.version,
                memoryMaxBytes: mem.maxBytes,
              },
            },
          }),
        );
        return;
      }
      if (method === "groups/memory/update") {
        if (
          Number.isInteger(args.expectedVersion) &&
          args.expectedVersion > 0 &&
          args.expectedVersion !== mem.version
        ) {
          res.writeHead(409, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ result: { ok: false, error: "Version conflict" } }));
          return;
        }
        const nextContent = String(args.content ?? "");
        if (Buffer.byteLength(nextContent, "utf8") > mem.maxBytes) {
          res.writeHead(400, { "content-type": "application/json; charset=utf-8" });
          res.end(JSON.stringify({ result: { ok: false, error: "Memory exceeds limit" } }));
          return;
        }
        mem.content = nextContent;
        mem.version += 1;
        mockSharedMemories.set(groupId, mem);
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(
          JSON.stringify({
            result: {
              ok: true,
              value: {
                groupId,
                content: mem.content,
                version: mem.version,
                maxBytes: mem.maxBytes,
              },
            },
          }),
        );
        return;
      }
      res.writeHead(404, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ result: { ok: false, error: `Unknown group RPC: ${method}` } }));
    } catch (err) {
      res.writeHead(500, { "content-type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ result: { ok: false, error: err instanceof Error ? err.message : String(err) } }));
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
  console.log(`Sample Folder: ${sampleFolderDir}`);
  console.log(`Sample PDF:    ${samplePdfPath}`);
  console.log(`Sample MD:     ${sampleMdPath}`);
});

async function shutdown() {
  server.close();
  mockTaskBoardMcpServer.close();
  await disposeBackend().catch(() => {});
  await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  process.exit(0);
}
process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());
