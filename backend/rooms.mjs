import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const GROUP_REF_RE = /^(?:codex:\/\/groups\/|group-room:|group:)(.+)$/iu;
const THREAD_REF_RE = /^codex:\/\/threads\/(.+)$/iu;
const MAX_FORMER_THREAD_IDS = 32;
const ROLES_SUMMARY_RELATIVE_PATH = path.join("cache", "roles-summary.md");
const ROLES_SUMMARY_MAX_BYTES = 256 * 1024;
const ROLES_SUMMARY_CACHE_TTL_MS = 3_000;
const rolesSummaryCache = new Map();
const ROLE_SUMMARY_LINE_RE =
  /^-\s+\*\*([^*\n]+)\*\*\s+\(([a-z0-9][a-z0-9._-]{0,63})\)\s*\|\s*harness:\s*([^|\n]+)\|\s*status:\s*([^|\n]+)(?:\|\s*(.*))?$/iu;

/** Parse CodexHost v0.71.0+ `cache/roles-summary.md` (PR #3661) into a slug -> role summary map. */
export function parseRolesSummaryMarkdown(rawText) {
  const map = new Map();
  if (typeof rawText !== "string" || !rawText.trim()) return map;
  for (const line of rawText.split(/\r?\n/u)) {
    const match = ROLE_SUMMARY_LINE_RE.exec(line.trim());
    if (!match) continue;
    const name = match[1].trim();
    const slug = match[2].trim().toLowerCase();
    const rawHarness = match[3].trim();
    const status = match[4].trim();
    const description = (match[5] || "").trim();
    if (!slug || !name) continue;
    map.set(slug, {
      slug,
      name,
      harnessId: rawHarness && rawHarness !== "-" ? rawHarness : null,
      status,
      description,
    });
  }
  return map;
}

/** Read-only, best-effort loader for CodexHost v0.71.0+ `<hostDataDir>/cache/roles-summary.md`. */
export async function readRolesSummaryMap(hostDataDir) {
  if (typeof hostDataDir !== "string" || !hostDataDir.trim()) return new Map();
  const filePath = path.join(hostDataDir, ROLES_SUMMARY_RELATIVE_PATH);
  const now = Date.now();
  const cached = rolesSummaryCache.get(filePath);
  if (cached && now - cached.checkedAt < ROLES_SUMMARY_CACHE_TTL_MS) {
    return cached.map;
  }
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size <= 0 || info.size > ROLES_SUMMARY_MAX_BYTES) {
      const empty = new Map();
      rolesSummaryCache.set(filePath, { checkedAt: now, mtimeMs: 0, size: 0, map: empty });
      return empty;
    }
    if (cached && cached.mtimeMs === info.mtimeMs && cached.size === info.size) {
      cached.checkedAt = now;
      return cached.map;
    }
    const text = await readFile(filePath, "utf8");
    const map = parseRolesSummaryMarkdown(text);
    rolesSummaryCache.set(filePath, { checkedAt: now, mtimeMs: info.mtimeMs, size: info.size, map });
    return map;
  } catch {
    const empty = new Map();
    rolesSummaryCache.set(filePath, { checkedAt: now, mtimeMs: 0, size: 0, map: empty });
    return empty;
  }
}

/**
 * Extract a canonical room ID from bare UUID or CodexHost prefixed references
 * (`group:<uuid>`, `group-room:<uuid>`, `codex://groups/<uuid>`).
 */
export function extractGroupRoomId(raw) {
  if (typeof raw !== "string") return "";
  let text = raw.trim();
  if (!text) return "";
  const match = GROUP_REF_RE.exec(text);
  if (match) {
    text = match[1].trim().replace(/[/?#].*$/u, "");
  }
  return UUID_RE.test(text) ? text.toLowerCase() : text;
}

/**
 * Extract a bare thread ID from raw input or `codex://threads/<threadId>` deep links.
 */
export function extractThreadId(raw) {
  if (typeof raw !== "string") return "";
  let text = raw.trim();
  if (!text) return "";
  const match = THREAD_REF_RE.exec(text);
  if (match) {
    text = match[1].trim().replace(/[/?#].*$/u, "");
  }
  return text;
}

/**
 * Derive shared Host data directory from extension dataDir:
 * `$CODEXHOST_DATA_DIR/host-extension-data/<extensionId>` -> `$CODEXHOST_DATA_DIR`.
 */
export function resolveHostDataDir(extensionDataDir) {
  return path.resolve(extensionDataDir, "..", "..");
}

function isRemoteMirroredRecord(raw) {
  if (!raw || typeof raw !== "object") return false;
  if (raw.remote === true) return true;
  if (raw.remote && typeof raw.remote === "object") return true;
  if (typeof raw.hostId === "string" && raw.hostId.trim()) return true;
  if (typeof raw.remoteHostId === "string" && raw.remoteHostId.trim()) return true;
  return false;
}

function normalizeFormerThreadIds(rawList, currentThreadId) {
  if (!Array.isArray(rawList) || rawList.length === 0) return [];
  const seen = new Set();
  if (currentThreadId) seen.add(currentThreadId);
  const out = [];
  for (const item of rawList) {
    const id = extractThreadId(typeof item === "string" ? item : "");
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_FORMER_THREAD_IDS) break;
  }
  return out;
}

function normalizeMember(raw, rolesSummaryMap = null) {
  if (!raw || typeof raw !== "object") return null;
  // Isolate remote peer seats so shared-host mirrored members cannot collide with local threadIds
  if (isRemoteMirroredRecord(raw)) return null;
  const memberId = typeof raw.memberId === "string" ? raw.memberId.trim() : "";
  const handle = typeof raw.handle === "string" ? raw.handle.trim() : "";
  const threadId = extractThreadId(typeof raw.threadId === "string" ? raw.threadId : "");
  if (threadId.startsWith("peer:")) return null;
  const formerThreadIds = normalizeFormerThreadIds(raw.formerThreadIds, threadId).filter(
    (id) => !id.startsWith("peer:"),
  );
  if (!memberId || !handle || (!threadId && formerThreadIds.length === 0)) return null;
  const displayName =
    typeof raw.displayName === "string" && raw.displayName.trim()
      ? raw.displayName.trim()
      : handle;
  const status =
    raw.status === "muted" || raw.status === "removed" ? raw.status : "active";
  const roleSlug =
    typeof raw.roleSlug === "string" && raw.roleSlug.trim()
      ? raw.roleSlug.trim()
      : typeof raw.roleSnapshot?.slug === "string" && raw.roleSnapshot.slug.trim()
        ? raw.roleSnapshot.slug.trim()
        : null;
  const summaryRole = roleSlug && rolesSummaryMap ? rolesSummaryMap.get(roleSlug.toLowerCase()) ?? null : null;
  const roleName =
    typeof raw.roleName === "string" && raw.roleName.trim()
      ? raw.roleName.trim()
      : typeof raw.roleSnapshot?.name === "string" && raw.roleSnapshot.name.trim()
        ? raw.roleSnapshot.name.trim()
        : summaryRole?.name ?? null;
  // CodexHost v0.70.0 PR #3556: persisted consecutive public-reply failure state
  const rawFailure =
    raw.replyFailure && typeof raw.replyFailure === "object" ? raw.replyFailure : null;
  const replyFailureCount =
    Number.isInteger(rawFailure?.count) && rawFailure.count > 0 ? rawFailure.count : 0;
  const replyFailureTriggerSeq =
    replyFailureCount > 0 &&
    Number.isInteger(rawFailure?.triggerSeq) &&
    rawFailure.triggerSeq > 0
      ? rawFailure.triggerSeq
      : null;
  return {
    memberId,
    handle,
    displayName,
    threadId,
    formerThreadIds,
    harnessId: typeof raw.harnessId === "string" ? raw.harnessId : null,
    status,
    replyFailureCount,
    replyFailureTriggerSeq,
    cwd: typeof raw.cwd === "string" && raw.cwd.trim() ? raw.cwd.trim() : null,
    roleSlug,
    roleName,
  };
}

function normalizeRoom(raw, expectedId, rolesSummaryMap = null) {
  if (!raw || typeof raw !== "object") return null;
  // Exclude read-only remote mirrored group rooms from local room discovery
  if (isRemoteMirroredRecord(raw)) return null;
  const rawRoomId = extractGroupRoomId(typeof raw.roomId === "string" ? raw.roomId : "");
  if (!rawRoomId) return null;
  const roomId = UUID_RE.test(rawRoomId) ? rawRoomId.toLowerCase() : rawRoomId;
  const normalizedExpected =
    typeof expectedId === "string" && UUID_RE.test(expectedId)
      ? expectedId.toLowerCase()
      : expectedId;
  if (normalizedExpected && roomId !== normalizedExpected) return null;
  const title =
    typeof raw.title === "string" && raw.title.trim() ? raw.title.trim() : roomId.slice(0, 8);
  const members = Array.isArray(raw.members)
    ? raw.members.map((item) => normalizeMember(item, rolesSummaryMap)).filter((item) => item !== null)
    : [];
  const memoryMaxBytes =
    Number.isInteger(raw.memoryMaxBytes) && raw.memoryMaxBytes > 0 ? raw.memoryMaxBytes : null;
  const leaderMemberId =
    typeof raw.leaderMemberId === "string" && raw.leaderMemberId.trim()
      ? raw.leaderMemberId.trim()
      : null;
  const lightweightMode = raw.lightweightMode === true;
  const lightweightActive = Boolean(
    lightweightMode &&
      leaderMemberId &&
      members.some((m) => m.memberId === leaderMemberId && m.status !== "removed"),
  );
  const avatar = typeof raw.avatar === "string" && raw.avatar.trim() ? raw.avatar.trim() : null;
  const createdByThreadId =
    extractThreadId(typeof raw.createdByThreadId === "string" ? raw.createdByThreadId : "") || null;
  const formerSeatHistoryVersion =
    Number.isInteger(raw.formerSeatHistoryVersion) && raw.formerSeatHistoryVersion >= 0
      ? raw.formerSeatHistoryVersion
      : null;
  return {
    roomId,
    title,
    avatar,
    defaultCwd: typeof raw.defaultCwd === "string" ? raw.defaultCwd : null,
    workspaceDirs: [
      raw.projectlessWorkspace?.outputDirectory,
      raw.projectlessWorkspace?.workspaceRoot,
    ].filter((dir) => typeof dir === "string" && dir.trim()),
    pinned: raw.pinned === true,
    relayPaused: raw.relayPaused === true,
    lastSeq: Number.isInteger(raw.lastSeq) && raw.lastSeq >= 0 ? raw.lastSeq : 0,
    memoryMaxBytes,
    leaderMemberId,
    lightweightMode,
    lightweightActive,
    createdByThreadId,
    formerSeatHistoryVersion,
    updatedAt:
      typeof raw.updatedAt === "string"
        ? raw.updatedAt
        : typeof raw.createdAt === "string"
          ? raw.createdAt
          : "",
    members,
  };
}

function resolveGroupsDirectories(hostDataDir) {
  return [
    path.join(hostDataDir, "mapping-store", "groups"),
    path.join(hostDataDir, "groups"),
  ];
}

/** Read-only discovery of local Group Chat rooms under `$CODEXHOST_DATA_DIR/mapping-store/groups/`. */
export async function listGroupRooms(hostDataDir) {
  const dirs = resolveGroupsDirectories(hostDataDir);
  const rolesSummaryMap = await readRolesSummaryMap(hostDataDir);
  const byId = new Map();

  for (const groupsDir of dirs) {
    let names;
    try {
      names = await readdir(groupsDir);
    } catch {
      continue;
    }
    const entries = names
      .filter((name) => name.endsWith(".json"))
      .map((name) => ({ fileName: name, roomId: name.slice(0, -".json".length) }))
      .filter(({ roomId }) => UUID_RE.test(roomId));

    const rooms = await Promise.all(
      entries.map(async ({ fileName, roomId }) => {
        const canonicalId = roomId.toLowerCase();
        if (byId.has(canonicalId)) return null;
        try {
          const text = await readFile(path.join(groupsDir, fileName), "utf8");
          return normalizeRoom(JSON.parse(text), canonicalId, rolesSummaryMap);
        } catch {
          return null;
        }
      }),
    );
    for (const room of rooms) {
      if (room && !byId.has(room.roomId)) byId.set(room.roomId, room);
    }
  }

  return [...byId.values()].sort(
    (a, b) =>
      Number(b.pinned) - Number(a.pinned) ||
      (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0) ||
      a.roomId.localeCompare(b.roomId),
  );
}

export async function getGroupRoom(hostDataDir, roomId) {
  const extracted = extractGroupRoomId(roomId);
  if (!extracted || !UUID_RE.test(extracted)) return null;
  const canonicalId = extracted.toLowerCase();
  const rawTrimmed = typeof roomId === "string" ? roomId.trim() : canonicalId;
  const candidateFiles =
    rawTrimmed === canonicalId || !UUID_RE.test(rawTrimmed)
      ? [`${canonicalId}.json`]
      : [`${canonicalId}.json`, `${rawTrimmed}.json`];
  const dirs = resolveGroupsDirectories(hostDataDir);
  const rolesSummaryMap = await readRolesSummaryMap(hostDataDir);
  for (const groupsDir of dirs) {
    for (const fileName of candidateFiles) {
      try {
        const text = await readFile(path.join(groupsDir, fileName), "utf8");
        const room = normalizeRoom(JSON.parse(text), canonicalId, rolesSummaryMap);
        if (room) return room;
      } catch {
        // Try next candidate or directory.
      }
    }
  }
  return null;
}

/**
 * 4-tier priority resolution for member seat threadId (supports CodexHost v0.40–v0.49+
 * `groups/member/reset` and `groups/member/rebind` `formerThreadIds` history):
 * 1. Active member current `threadId`
 * 2. Active member historical `formerThreadIds`
 * 3. Removed member current `threadId`
 * 4. Removed member historical `formerThreadIds`
 */
export function findRoomInListByThreadId(rooms, threadId) {
  if (!Array.isArray(rooms)) return null;
  const target = extractThreadId(threadId);
  if (!target) return null;

  let activeFormer = null;
  let removedCurrent = null;
  let removedFormer = null;

  for (const room of rooms) {
    for (const member of room.members ?? []) {
      const isRemoved = member.status === "removed";
      if (member.threadId === target) {
        if (!isRemoved) {
          return { room, member, matchedFormerThread: false };
        }
        if (!removedCurrent) {
          removedCurrent = { room, member, matchedFormerThread: false };
        }
        continue;
      }
      if (Array.isArray(member.formerThreadIds) && member.formerThreadIds.includes(target)) {
        if (!isRemoved) {
          if (!activeFormer) {
            activeFormer = { room, member, matchedFormerThread: true };
          }
        } else if (!removedFormer) {
          removedFormer = { room, member, matchedFormerThread: true };
        }
      }
    }
  }

  return activeFormer || removedCurrent || removedFormer || null;
}

export async function findGroupRoomByThreadId(hostDataDir, threadId) {
  const target = extractThreadId(threadId);
  if (!target) return null;
  const rooms = await listGroupRooms(hostDataDir);
  return findRoomInListByThreadId(rooms, target);
}
