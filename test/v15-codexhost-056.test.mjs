import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  isManagedWorktreePath,
  managedWorktreeRoots,
  resolveRelativeArtifact,
} from "../backend/artifact-paths.mjs";
import { activate, buildHostSessionRoute } from "../backend/index.mjs";
import { McpKnowledgeServer } from "../backend/mcp-server.mjs";
import { SessionAssistManager } from "../backend/session-assist.mjs";
import {
  buildTaskBoardGapFallbackPrompt,
  stripAtMentionsInText,
  stripLeadingAt,
} from "../backend/task-board-bridge.mjs";
import { publishWebNavigation, resolveOpenThread } from "../shared/host-navigation.mjs";

const ROOM = "66666666-6666-4666-8666-666666666666";

async function withEnv(run) {
  const root = await mkdtemp(path.join(os.tmpdir(), "ekb-v15-"));
  const hostDataDir = path.join(root, ".codexhost");
  const dataDir = path.join(hostDataDir, "host-extension-data", "group-knowledge-base");
  const groupsDir = path.join(hostDataDir, "mapping-store", "groups");
  const boardsDir = path.join(hostDataDir, "host-extension-data", "group-task-board", "boards");
  for (const dir of [dataDir, groupsDir, boardsDir]) await mkdir(dir, { recursive: true });
  try {
    await run({ root, hostDataDir, dataDir, groupsDir, boardsDir });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

async function startBackend(dataDir, extra = {}) {
  const handlers = new Map();
  const dispose = await activate({
    dataDir,
    handle: (method, fn) => handlers.set(method, fn),
    readSettings: async () => ({ mcpEnabled: false }),
    writeSettings: async () => {},
    ...extra,
  });
  return { call: (method, params) => handlers.get(method)(params), dispose };
}

test("managed worktree roots follow CodexHost v0.56 and legacy layouts", async () => {
  await withEnv(async ({ root, hostDataDir }) => {
    const custom = path.join(root, "custom-pool");
    await writeFile(
      path.join(hostDataDir, "worktree-storage-v1.json"),
      JSON.stringify({ version: 1, worktreesDir: custom }),
    );
    const roots = managedWorktreeRoots(hostDataDir, {});
    const managed = (...parts) => isManagedWorktreePath(path.join(...parts), roots);
    assert.equal(managed(`${hostDataDir}-worktrees`, "repo-1", "feat", "a.md"), true);
    assert.equal(managed(hostDataDir, "worktrees", "repo-1", "feat", "a.md"), true);
    assert.equal(managed(custom, "repo-1", "feat", "a.md"), true);
    assert.equal(managed("/Volumes/ext/.codexhost-worktrees/repo-1/feat/a.md"), true);
    assert.equal(managed(root, "repo", "worktrees", "a.md"), false);
    assert.equal(managed(hostDataDir, "worktrees-notes.md"), false);
    assert.equal(isManagedWorktreePath("docs/a.md", roots), false);
  });
});

test("relative artifacts prefer the assignee workspace and never leave it", async () => {
  await withEnv(async ({ root }) => {
    const shared = path.join(root, "shared");
    const own = path.join(root, "own");
    await mkdir(shared);
    await mkdir(own);
    await writeFile(path.join(shared, "a.md"), "shared");
    await writeFile(path.join(own, "a.md"), "own");
    await writeFile(path.join(root, "secret.md"), "secret");
    await symlink(path.join(root, "secret.md"), path.join(own, "link.md"));
    const room = {
      defaultCwd: shared,
      members: [
        { memberId: "m1", status: "active", cwd: own },
        { memberId: "m2", status: "removed", cwd: root },
      ],
    };
    assert.equal(resolveRelativeArtifact("a.md", room, "m1"), path.join(own, "a.md"));
    assert.equal(resolveRelativeArtifact("a.md", room), path.join(shared, "a.md"));
    assert.equal(resolveRelativeArtifact("../secret.md", room, "m1"), "");
    assert.equal(resolveRelativeArtifact("link.md", room, "m1"), "");
    assert.equal(resolveRelativeArtifact("missing.md", room, "m1"), "");
  });
});

test("promoted worktree deliverables survive worktree cleanup and stay deduplicated", async () => {
  await withEnv(async ({ root, hostDataDir, dataDir, groupsDir, boardsDir }) => {
    const repo = path.join(root, "repo");
    const worktree = path.join(`${hostDataDir}-worktrees`, "repo-abc", "feat");
    await mkdir(path.join(repo, "docs"), { recursive: true });
    await mkdir(path.join(worktree, "docs"), { recursive: true });
    await writeFile(path.join(worktree, "docs", "design.md"), "# Worktree design\n\nbody");
    await writeFile(path.join(repo, "docs", "main.md"), "# Main doc");
    await writeFile(
      path.join(groupsDir, `${ROOM}.json`),
      JSON.stringify({
        roomId: ROOM,
        title: "Room",
        defaultCwd: repo,
        members: [{ memberId: "m1", handle: "dev", displayName: "Dev", threadId: "t1", status: "active", cwd: worktree }],
      }),
    );
    await writeFile(
      path.join(boardsDir, `${ROOM}.json`),
      JSON.stringify({
        scopeId: ROOM,
        tasks: [
          {
            id: "task-1",
            shortId: 1,
            title: "Ship design",
            status: "done",
            assignee: "@Dev",
            assigneeMemberId: "m1",
            artifacts: [
              { path: "docs/design.md" },
              { path: path.join(repo, "docs", "main.md") },
              { path: path.join(worktree, "docs") },
            ],
          },
        ],
      }),
    );
    const { call, dispose } = await startBackend(dataDir);
    try {
      const before = await call("taskBoard.listDeliverables", { roomId: ROOM });
      const promoted = await call("taskBoard.promoteDeliverables", { items: before.tasks });
      assert.equal(promoted.createdCount, 3);
      const [copied, referenced, directory] = promoted.documents;

      assert.equal(copied.sourceType, "vault_file");
      assert.ok(copied.outline.length > 0);
      assert.equal(referenced.sourceType, "file_ref");
      assert.equal(referenced.filePath, path.join(repo, "docs", "main.md"));
      assert.equal(directory.filePath, path.join(worktree, "docs"));
      assert.match(directory.notes, /清理 worktree 后此引用会失效/u);

      const after = await call("taskBoard.listDeliverables", { roomId: ROOM });
      assert.ok(after.tasks[0].artifacts.every((artifact) => artifact.alreadyInKb));
      const again = await call("taskBoard.promoteDeliverables", { items: before.tasks });
      assert.equal(again.createdCount, 0);

      await rm(`${hostDataDir}-worktrees`, { recursive: true });
      assert.equal(await readFile(copied.filePath, "utf8"), "# Worktree design\n\nbody");
    } finally {
      await dispose();
    }
  });
});

test("kb_upsert_index warns about paths inside managed worktrees", async () => {
  await withEnv(async ({ hostDataDir, dataDir }) => {
    const { KnowledgeBaseStore } = await import("../backend/store.mjs");
    const store = new KnowledgeBaseStore(dataDir);
    await store.init();
    const mcp = new McpKnowledgeServer({ store, hostDataDir });
    await mcp.start({ port: 0, token: "" }).catch(() => mcp.start({ port: 39991, token: "" }));
    const upsert = async (title, filePath) => {
      const res = await fetch(mcp.getStatus().url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "kb_upsert_index", arguments: { title, filePath } },
        }),
      });
      return (await res.json()).result.content[0].text;
    };
    try {
      assert.match(await upsert("In worktree", path.join(`${hostDataDir}-worktrees`, "r", "b", "x.md")), /managed Git worktree/u);
      assert.doesNotMatch(await upsert("Elsewhere", "/srv/docs/y.md"), /managed Git worktree/u);
    } finally {
      await mcp.stop();
      store.close();
    }
  });
});

test("text bound for Group Chat cannot wake or steer members", () => {
  assert.equal(stripAtMentionsInText("请@!架构师看，＠后端组 跟进"), "请架构师看，后端组 跟进");
  assert.equal(stripAtMentionsInText("[@!Bob](group-member://abc-1) 与 @Claude Code"), "Bob 与 Claude Code");
  assert.equal(stripAtMentionsInText("a@b.com @types/node"), "a@b.com @types/node");
  assert.equal(stripLeadingAt("＠!Bob"), "Bob");
  const prompt = buildTaskBoardGapFallbackPrompt({ query: "@!Bob 的部署文档", memoryClues: [{ text: "问 @Bob" }] });
  assert.doesNotMatch(prompt, /[@＠]/u);
});

test("session assist surfaces pending questions and pauses its timeout", async () => {
  await withEnv(async ({ hostDataDir, dataDir }) => {
    let snapshot = {};
    let cancelled = 0;
    const server = createServer((req, res) => {
      const reply = {
        "/v1/harness/list": { harnesses: ["codex"] },
        "/v1/delegate/start": { threadId: "thr-1", harnessId: "codex", status: "running" },
        "/v1/thread/read": snapshot,
      }[req.url];
      if (req.url === "/v1/thread/cancel") cancelled += 1;
      req.resume();
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(reply ?? {}));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const credentials = path.join(hostDataDir, "cli-credentials.json");
    await writeFile(
      credentials,
      JSON.stringify({ schemaVersion: 1, endpoint: `http://127.0.0.1:${server.address().port}`, token: "t", pid: process.pid }),
    );
    await chmod(credentials, 0o600);
    const realNow = Date.now;
    let offset = 0;
    Date.now = () => realNow() + offset;
    try {
      const assist = new SessionAssistManager({ dataDir, codexHostDataDir: hostDataDir, home: hostDataDir, env: {} });
      const { jobId } = await assist.start({ userPrompt: "index" });
      snapshot = {
        status: "running",
        pendingQuestions: [
          { kind: "requestUserInput", request: { questions: [{ question: "哪个目录？", options: [{ label: "docs" }] }] } },
          { kind: "requestUserInputAsync", request: { title: "要包含附录吗？" } },
        ],
      };
      offset = 9 * 60_000;
      let job = await assist.poll({ jobId });
      assert.equal(job.needsInput, true);
      assert.deepEqual(job.pendingQuestions, [
        { prompt: "哪个目录？", options: ["docs"] },
        { prompt: "要包含附录吗？", options: [] },
      ]);

      // Past the original 10 minutes, but the clock restarted while waiting for the user.
      offset = 18 * 60_000;
      snapshot = { status: "running", pendingQuestions: [] };
      job = await assist.poll({ jobId });
      assert.equal(job.state, "running");
      assert.equal(job.needsInput, false);

      offset = 30 * 60_000;
      job = await assist.poll({ jobId });
      assert.equal(job.state, "error");
      assert.equal(cancelled, 1);
      await assist.dispose();
    } finally {
      Date.now = realNow;
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

test("sessions open in the viewer's own CodexHost", async () => {
  const calls = [];
  const invoke = async (method, params) => calls.push([method, params]);
  const makeWindow = (extra = {}) => ({
    location: { href: "https://relay.example/base/?room=r1&x=1", assign: (url) => calls.push(["assign", url]) },
    ...extra,
  });

  // CH Web management page: reuse the web entry when it is active, otherwise deep-link.
  const win = makeWindow();
  const web = { hostTarget: "web" };
  await resolveOpenThread({ api: web, invoke, canOpenHostSession: true, win })("t1");
  const unpublish = publishWebNavigation(win, (id) => calls.push(["native", id]));
  await resolveOpenThread({ api: web, invoke, win })("t2");
  unpublish();
  await resolveOpenThread({ api: web, invoke, win })("t3");

  // Desktop Shell and Codex Desktop go through the backend.
  const shell = makeWindow({ __codexhostHostNavigation: { onRoute() {} } });
  await resolveOpenThread({ api: web, invoke, canOpenHostSession: true, win: shell })("t4");
  await resolveOpenThread({ api: { hostTarget: "desktop" }, invoke, canOpenHostSession: true, win })("t5");
  assert.equal(resolveOpenThread({ api: { hostTarget: "desktop" }, invoke, win }), null);

  assert.deepEqual(calls, [
    ["assign", "https://relay.example/base/?x=1&session=t1"],
    ["native", "t2"],
    ["assign", "https://relay.example/base/?x=1&session=t3"],
    ["host.openSession", { threadId: "t4" }],
    ["host.openSession", { threadId: "t5" }],
  ]);
});

test("host.openSession only builds safe session routes and degrades on older hosts", async () => {
  assert.equal(buildHostSessionRoute("codex://threads/abc-1"), "/?session=abc-1");
  for (const bad of ["", "a b", "a\\b", "x".repeat(3000)]) assert.throws(() => buildHostSessionRoute(bad));
  await withEnv(async ({ dataDir }) => {
    const routes = [];
    const modern = await startBackend(dataDir, {
      windows: { available: true, showHost: async (route) => routes.push(route) },
    });
    assert.equal((await modern.call("overview.get")).canOpenHostSession, true);
    await modern.call("host.openSession", { threadId: "thr-9" });
    assert.deepEqual(routes, ["/?session=thr-9"]);
    await modern.dispose();

    const legacy = await startBackend(dataDir);
    assert.equal((await legacy.call("overview.get")).canOpenHostSession, false);
    await assert.rejects(legacy.call("host.openSession", { threadId: "thr-9" }));
    await legacy.dispose();
  });
});
