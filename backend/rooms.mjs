import { readdir, readFile } from "node:fs/promises";
import path from "node:path";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

/**
 * Derive shared Host data directory from extension dataDir:
 * `$CODEXHOST_DATA_DIR/host-extension-data/<extensionId>` -> `$CODEXHOST_DATA_DIR`.
 */
export function resolveHostDataDir(extensionDataDir) {
  return path.resolve(extensionDataDir, "..", "..");
}

function normalizeMember(raw) {
  if (!raw || typeof raw !== "object") return null;
  const memberId = typeof raw.memberId === "string" ? raw.memberId.trim() : "";
  const handle = typeof raw.handle === "string" ? raw.handle.trim() : "";
  const threadId = typeof raw.threadId === "string" ? raw.threadId.trim() : "";
  if (!memberId || !handle || !threadId) return null;
  const displayName =
    typeof raw.displayName === "string" && raw.displayName.trim()
      ? raw.displayName.trim()
      : handle;
  const status =
    raw.status === "muted" || raw.status === "removed" ? raw.status : "active";
  const roleName =
    typeof raw.roleName === "string" && raw.roleName.trim()
      ? raw.roleName.trim()
      : typeof raw.roleSnapshot?.name === "string" && raw.roleSnapshot.name.trim()
        ? raw.roleSnapshot.name.trim()
        : null;
  return {
    memberId,
    handle,
    displayName,
    threadId,
    harnessId: typeof raw.harnessId === "string" ? raw.harnessId : null,
    status,
    roleSlug: typeof raw.roleSlug === "string" ? raw.roleSlug : null,
    roleName,
  };
}

function normalizeRoom(raw, expectedId) {
  if (!raw || typeof raw !== "object") return null;
  const rawRoomId = typeof raw.roomId === "string" ? raw.roomId.trim() : "";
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
    ? raw.members.map(normalizeMember).filter((item) => item !== null)
    : [];
  return {
    roomId,
    title,
    defaultCwd: typeof raw.defaultCwd === "string" ? raw.defaultCwd : null,
    pinned: raw.pinned === true,
    relayPaused: raw.relayPaused === true,
    lastSeq: Number.isInteger(raw.lastSeq) && raw.lastSeq >= 0 ? raw.lastSeq : 0,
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
          return normalizeRoom(JSON.parse(text), canonicalId);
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
  if (typeof roomId !== "string" || !UUID_RE.test(roomId.trim())) return null;
  const rawTrimmed = roomId.trim();
  const canonicalId = rawTrimmed.toLowerCase();
  const candidateFiles =
    rawTrimmed === canonicalId ? [`${canonicalId}.json`] : [`${canonicalId}.json`, `${rawTrimmed}.json`];
  const dirs = resolveGroupsDirectories(hostDataDir);
  for (const groupsDir of dirs) {
    for (const fileName of candidateFiles) {
      try {
        const text = await readFile(path.join(groupsDir, fileName), "utf8");
        const room = normalizeRoom(JSON.parse(text), canonicalId);
        if (room) return room;
      } catch {
        // Try next candidate or directory.
      }
    }
  }
  return null;
}

export function findRoomInListByThreadId(rooms, threadId) {
  if (!Array.isArray(rooms) || typeof threadId !== "string" || !threadId.trim()) return null;
  const target = threadId.trim();
  let fallback = null;
  for (const room of rooms) {
    const member = (room.members ?? []).find((m) => m.threadId === target);
    if (!member) continue;
    if (member.status !== "removed") {
      return { room, member };
    }
    if (!fallback) fallback = { room, member };
  }
  return fallback;
}

export async function findGroupRoomByThreadId(hostDataDir, threadId) {
  if (typeof threadId !== "string" || !threadId.trim()) return null;
  const rooms = await listGroupRooms(hostDataDir);
  return findRoomInListByThreadId(rooms, threadId);
}
