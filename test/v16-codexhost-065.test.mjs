import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { McpKnowledgeServer } from "../backend/mcp-server.mjs";
import { getGroupRoom } from "../backend/rooms.mjs";
import { KnowledgeBaseStore } from "../backend/store.mjs";
import { TaskBoardBridge } from "../backend/task-board-bridge.mjs";

const ROOM_ID = "33333333-3333-4333-8333-333333333333";
const LEADER_ID = "44444444-4444-4444-8444-444444444441";
const WORKER_ID = "44444444-4444-4444-8444-444444444442";

function setupFixture() {
  const hostDataDir = mkdtempSync(path.join(os.tmpdir(), "ekb-v16-"));
  const kbDataDir = path.join(hostDataDir, "host-extension-data", "group-knowledge-base");
  const tbDataDir = path.join(hostDataDir, "host-extension-data", "group-task-board");
  const groupsDir = path.join(hostDataDir, "mapping-store", "groups");
  mkdirSync(kbDataDir, { recursive: true });
  mkdirSync(path.join(tbDataDir, "boards"), { recursive: true });
  mkdirSync(groupsDir, { recursive: true });

  writeFileSync(
    path.join(groupsDir, `${ROOM_ID}.json`),
    JSON.stringify({
      roomId: ROOM_ID,
      title: "Lightweight External Brain Squad",
      avatar: "custom:brain.png",
      createdByThreadId: "codex://threads/thr-origin",
      defaultCwd: hostDataDir,
      leaderMemberId: LEADER_ID,
      lightweightMode: true,
      lastSeq: 8,
      members: [
        {
          memberId: LEADER_ID,
          handle: "lead",
          displayName: "Lead",
          threadId: "thr-lead",
          harnessId: "codex",
          status: "active",
        },
        {
          memberId: WORKER_ID,
          handle: "worker",
          displayName: "Worker",
          threadId: "thr-worker",
          harnessId: "claude-code",
          status: "active",
        },
      ],
    }),
    "utf8",
  );

  return { hostDataDir, kbDataDir, tbDataDir, groupsDir };
}

test("rooms.mjs parses v0.65+ lightweightMode, lightweightActive, custom avatar, createdByThreadId, and optional formerSeatHistoryVersion", async () => {
  const { hostDataDir, groupsDir } = setupFixture();
  try {
    const room = await getGroupRoom(hostDataDir, ROOM_ID);
    assert.equal(room.lightweightMode, true);
    assert.equal(room.lightweightActive, true);
    assert.equal(room.avatar, "custom:brain.png");
    assert.equal(room.createdByThreadId, "thr-origin");
    assert.equal(room.formerSeatHistoryVersion, null);

    // Without leaderMemberId, lightweightActive must be false
    const noLeaderId = "33333333-3333-4333-8333-333333333334";
    writeFileSync(
      path.join(groupsDir, `${noLeaderId}.json`),
      JSON.stringify({
        roomId: noLeaderId,
        title: "No Leader",
        lightweightMode: true,
        members: [
          {
            memberId: WORKER_ID,
            handle: "worker",
            displayName: "Worker",
            threadId: "thr-w2",
            status: "active",
          },
        ],
      }),
      "utf8",
    );
    const noLeaderRoom = await getGroupRoom(hostDataDir, noLeaderId);
    assert.equal(noLeaderRoom.lightweightMode, true);
    assert.equal(noLeaderRoom.lightweightActive, false);
  } finally {
    rmSync(hostDataDir, { recursive: true, force: true });
  }
});

test("TaskBoardBridge tracks background delegation state and skips active background runs from deliverables", () => {
  const { hostDataDir, tbDataDir } = setupFixture();
  try {
    const reportPath = path.join(tbDataDir, "reports", "done-report.md");
    mkdirSync(path.dirname(reportPath), { recursive: true });
    writeFileSync(reportPath, "# Final Report\nCompleted findings", "utf8");

    writeFileSync(
      path.join(tbDataDir, "boards", `${ROOM_ID}.json`),
      JSON.stringify({
        scopeId: ROOM_ID,
        boardVersion: 4,
        updatedAt: "2026-12-28T09:00:00.000Z",
        tasks: [
          {
            id: "task-running",
            shortId: 1,
            title: "Audit authentication boundary",
            status: "in_progress",
            priority: "high",
            assignee: "Worker",
            detail: "Inspect external client auth flow",
            artifacts: [{ path: reportPath, label: "WIP notes", kind: "file" }],
            background: {
              state: "running",
              readOnly: true,
              attempt: 1,
              threadId: "child-1",
            },
            updatedAt: "2026-12-28T09:00:00.000Z",
          },
          {
            id: "task-done",
            shortId: 2,
            title: "Audit authentication findings report",
            status: "done",
            priority: "normal",
            assignee: "Worker",
            progressNote: "Completed authentication review",
            artifacts: [{ path: reportPath, label: "#2 report 1", kind: "file" }],
            background: {
              state: "completed",
              readOnly: true,
              outcome: "done",
              attempt: 1,
              reportPath,
              threadId: "child-2",
              finishedAt: "2026-12-28T09:05:00.000Z",
            },
            updatedAt: "2026-12-28T09:05:00.000Z",
            completedAt: "2026-12-28T09:05:00.000Z",
          },
        ],
      }),
      "utf8",
    );

    const bridge = new TaskBoardBridge({ hostDataDir });
    const status = bridge.getStatus();
    assert.equal(status.backgroundRunningCount, 1);
    assert.equal(status.deliverableCandidateCount, 1, "active background run must not be queued as deliverable");

    const deliverables = bridge.listDeliverables({ roomId: ROOM_ID, statusFilter: "deliverable" });
    assert.equal(deliverables.length, 1);
    assert.equal(deliverables[0].shortId, 2);
    assert.equal(deliverables[0].backgroundState, "completed");

    const hits = bridge.searchTasks({ query: "authentication", roomId: ROOM_ID, topK: 4 });
    assert.equal(hits.length, 2);
    const runningHit = hits.find((h) => h.shortId === 1);
    assert.equal(runningHit.backgroundState, "running");
    assert.equal(runningHit.backgroundReadOnly, true);
    const doneHit = hits.find((h) => h.shortId === 2);
    assert.equal(doneHit.backgroundState, "completed");
    assert.equal(doneHit.backgroundReportPath, reportPath);
  } finally {
    rmSync(hostDataDir, { recursive: true, force: true });
  }
});

test("End-to-end kb_task_staging receives group-task-board background reports, surfaces them in kb_search, and promotes them", async () => {
  const { hostDataDir, kbDataDir, tbDataDir } = setupFixture();
  const store = new KnowledgeBaseStore(kbDataDir);
  store.setMirrorIndexMarkdown(false);
  await store.init();
  const taskBoardBridge = new TaskBoardBridge({ hostDataDir });
  const mcp = new McpKnowledgeServer({ store, hostDataDir, taskBoardBridge });
  try {
    const kb = store.createKnowledgeBase({
      name: "Architecture KB",
      slug: "arch",
      scope: "room",
      roomId: ROOM_ID,
      allowAgentWrite: true,
    });
    writeFileSync(
      path.join(tbDataDir, "boards", `${ROOM_ID}.json`),
      JSON.stringify({
        scopeId: ROOM_ID,
        boardVersion: 2,
        tasks: [
          {
            id: "task-7",
            shortId: 7,
            title: "Lightweight mode contract audit",
            status: "done",
            background: { state: "completed", outcome: "done", attempt: 1 },
          },
        ],
      }),
      "utf8",
    );

    const started = await mcp.start({ port: 0, token: "" });
    assert.equal(started.running, true);

    const callTool = async (name, args) => {
      const res = await fetch(started.url, {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        }),
      });
      assert.equal(res.status, 200);
      return (await res.json()).result;
    };

    // 1. kb_list reports Lightweight Mode
    const listRes = await callTool("kb_list", { roomId: ROOM_ID });
    assert.equal(listRes.isError ?? false, false);
    assert.equal(listRes.structuredContent.lightweightActive, true);
    assert.match(listRes.content[0].text, /\[Lightweight Mode\]/u);

    // 2. Write a background delegation report using the exact payload shape of group-task-board/backend/reports.mjs
    const writeRes = await callTool("kb_task_staging", {
      action: "write",
      roomId: ROOM_ID,
      taskShortId: 7,
      fileName: "background-report-1.md",
      title: "Lightweight mode contract audit",
      content: "# Lightweight Mode Audit\n\nVerified recipientMemberIds routing semantics in PR #2902.",
      summary: "Verified recipientMemberIds routing semantics.",
      actor: "group-task-board",
    });
    assert.equal(writeRes.isError ?? false, false);
    const stagedPath = writeRes.structuredContent.filePath;
    assert.ok(path.isAbsolute(stagedPath));
    assert.match(readFileSync(stagedPath, "utf8"), /recipientMemberIds/u);

    // 3. kb_task_staging(action="list") annotates taskBackgroundState
    const stageList = await callTool("kb_task_staging", { action: "list", roomId: ROOM_ID });
    assert.equal(stageList.structuredContent.count, 1);
    assert.equal(stageList.structuredContent.items[0].taskBackgroundState, "completed");

    // 4. kb_search retrieves the report via stagingHits
    const searchRes = await callTool("kb_search", {
      roomId: ROOM_ID,
      query: "recipientMemberIds routing",
    });
    assert.equal(searchRes.isError ?? false, false);
    assert.ok(searchRes.structuredContent.stagingHits.length >= 1);

    // 5. Promote staged report into formal External Brain KB
    const promoteRes = await callTool("kb_task_staging", {
      action: "promote",
      roomId: ROOM_ID,
      docIds: [writeRes.structuredContent.document.shortId],
      targetKb: kb.slug,
    });
    assert.equal(promoteRes.isError ?? false, false);
    assert.equal(promoteRes.structuredContent.promotedCount, 1);
  } finally {
    await mcp.stop();
    store.close();
    rmSync(hostDataDir, { recursive: true, force: true });
  }
});
