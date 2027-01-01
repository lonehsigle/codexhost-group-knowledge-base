import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  resolveCodexHostArtifactWorkspaceRoot,
  resolveRelativeArtifact,
} from "../backend/artifact-paths.mjs";
import { getGroupRoom, parseRolesSummaryMarkdown } from "../backend/rooms.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");

test("manifest.json v1.8.0 fits CodexHost v0.71+ summary constraints", async () => {
  const manifest = JSON.parse(await readFile(path.join(rootDir, "manifest.json"), "utf8"));
  assert.equal(manifest.version, "1.8.0");
  assert.equal("permissions" in manifest, false);
  assert.ok(manifest.description["zh-CN"].length <= 160);
});

test("rooms.mjs enriches role names from v0.71.0 cache/roles-summary.md and isolates peer: seats", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "gkb-v18-"));
  const groupsDir = path.join(tmpRoot, "mapping-store", "groups");
  const cacheDir = path.join(tmpRoot, "cache");
  await mkdir(groupsDir, { recursive: true });
  await mkdir(cacheDir, { recursive: true });

  const summary = [
    "# Roles summary (read-only)",
    "",
    "- **知识库研究员** (researcher) | harness: claude-code | status: 已安装 | 负责检索与归纳资料",
  ].join("\n");
  await writeFile(path.join(cacheDir, "roles-summary.md"), summary, "utf8");
  assert.equal(parseRolesSummaryMarkdown(summary).get("researcher")?.name, "知识库研究员");

  const roomId = "33333333-4444-4555-8666-777777777777";
  await writeFile(
    path.join(groupsDir, `${roomId}.json`),
    JSON.stringify({
      roomId,
      title: "v0.71 KB Room",
      leaderMemberId: "m-1",
      lastSeq: 3,
      members: [
        { memberId: "m-1", handle: "res", displayName: "Res", threadId: "thr-1", status: "active", roleSlug: "researcher" },
        { memberId: "m-peer", handle: "peer-1", displayName: "Peer", threadId: "peer:remote-box:thr-2", status: "active", roleSlug: "researcher" },
      ],
    }),
    "utf8",
  );

  try {
    const room = await getGroupRoom(tmpRoot, roomId);
    assert.ok(room);
    assert.equal(room.members.length, 1);
    assert.equal(room.members[0].memberId, "m-1");
    assert.equal(room.members[0].roleName, "知识库研究员");
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});

test("artifact-paths.mjs prefers CodexHost v0.71+ workspaceRoot over moved projectPath", async () => {
  const tmpRoot = await mkdtemp(path.join(os.tmpdir(), "gkb-v18-art-"));
  const originalWs = path.join(tmpRoot, "orig-workspace");
  const movedProj = path.join(tmpRoot, "moved-project");
  await mkdir(originalWs, { recursive: true });
  await mkdir(movedProj, { recursive: true });
  const targetFile = path.join(originalWs, "report.md");
  await writeFile(targetFile, "# Moved Project Artifact\n", "utf8");

  try {
    assert.equal(
      resolveCodexHostArtifactWorkspaceRoot({ workspaceRoot: originalWs, projectPath: movedProj }),
      originalWs,
    );
    assert.equal(
      resolveCodexHostArtifactWorkspaceRoot({ projectPath: movedProj }),
      movedProj,
    );

    const resolved = resolveRelativeArtifact(
      "report.md",
      { defaultCwd: movedProj, members: [] },
      "",
      { workspaceRoot: originalWs, projectPath: movedProj },
    );
    assert.equal(resolved, targetFile);
  } finally {
    await rm(tmpRoot, { recursive: true, force: true });
  }
});
