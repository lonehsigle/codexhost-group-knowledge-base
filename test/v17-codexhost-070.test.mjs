import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { getGroupRoom } from "../backend/rooms.mjs";
import { formatHarnessLabel } from "../backend/session-assist.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

test("manifest.json v1.7.0 satisfies CodexHost v0.70.0 160-char summary budget", async () => {
  const manifest = JSON.parse(await readFile(path.join(rootDir, "manifest.json"), "utf8"));
  assert.equal(manifest.version, "1.7.0");
  assert.equal("permissions" in manifest, false);
  assert.ok(manifest.description["zh-CN"].length <= 160, `zh-CN description length=${manifest.description["zh-CN"].length}`);
});

test("session-assist.mjs recognizes CodexHost v0.70.0 built-in harnesses", () => {
  assert.equal(formatHarnessLabel("muse"), "Muse Code");
  assert.equal(formatHarnessLabel("muse-app"), "Meta Muse");
  assert.equal(formatHarnessLabel("grok-bot"), "Grok Bot");
  assert.equal(formatHarnessLabel("command-code"), "Command Code");
  assert.equal(formatHarnessLabel("codex-usage"), "Codex");
});

test("rooms.mjs parses v0.70.0 persisted replyFailure and isolates remote rooms with memberHostIds", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "gkb-v17-"));
  const groupsDir = path.join(tmpRoot, "mapping-store", "groups");
  await mkdir(groupsDir, { recursive: true });

  const localRoomId = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";
  const remoteRoomId = "ffffffff-bbbb-4ccc-8ddd-eeeeeeeeeeee";

  await writeFile(
    path.join(groupsDir, `${localRoomId}.json`),
    JSON.stringify({
      roomId: localRoomId,
      title: "Local KB Room",
      leaderMemberId: "mem-1",
      lightweightMode: true,
      lastSeq: 6,
      members: [
        {
          memberId: "mem-1",
          handle: "lead",
          displayName: "Lead",
          threadId: "thr-lead",
          status: "active",
          replyFailure: { count: 2, triggerSeq: 5 },
        },
      ],
    }),
    "utf8",
  );

  await writeFile(
    path.join(groupsDir, `${remoteRoomId}.json`),
    JSON.stringify({
      roomId: remoteRoomId,
      title: "Remote Mirrored Room",
      remote: {
        hostId: "peer-1",
        memberHostIds: { "mem-r1": "peer-1" },
      },
      members: [
        {
          memberId: "mem-r1",
          handle: "remote",
          displayName: "Remote",
          threadId: "thr-r1",
          status: "active",
        },
      ],
    }),
    "utf8",
  );

  try {
    const localRoom = await getGroupRoom(tmpRoot, localRoomId);
    assert.ok(localRoom);
    assert.equal(localRoom.members[0].replyFailureCount, 2);
    assert.equal(localRoom.members[0].replyFailureTriggerSeq, 5);

    const remoteRoom = await getGroupRoom(tmpRoot, remoteRoomId);
    assert.equal(remoteRoom, null, "remote room with memberHostIds remains isolated");
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});
