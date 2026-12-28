/**
 * Friendly read-only + optional safe MCP bridge to sibling CodexHost extension `group-task-board`.
 *
 * Design principles (Coexist, Boost When Both Installed, Zero-Loss Degrade When Solo):
 * - Strictly READ-ONLY access to `$CODEXHOST_DATA_DIR/host-extension-data/group-task-board/`
 *   (`boards/*.json` and `mcp-runtime.json`). Never writes or mutates task-board files directly.
 * - Optional task creation (e.g., dispatching an External Brain knowledge gap to a group's task board)
 *   ONLY goes through `group-task-board`'s official local loopback MCP endpoint (`group_task_create`),
 *   and gracefully degrades to a copyable `@`-free delegation prompt whenever the sibling MCP is offline,
 *   unreachable, or protected by a Bearer token.
 * - Never emits leading `@` before teammate names so quotes/recalls cannot trigger accidental group mentions.
 * - Strictly room-isolated during joint recall so tasks from Room B never leak into Room A.
 */

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import {
  artifactOriginKey,
  normalizeComparablePath,
  readArtifactOriginKeys,
} from "./artifact-paths.mjs";

export const GROUP_TASK_BOARD_MARKER_START = "<!-- group-task-board:start -->";
export const GROUP_TASK_BOARD_MARKER_END = "<!-- group-task-board:end -->";

const MAX_BOARD_FILE_BYTES = 4 * 1024 * 1024;
const TASK_STATUSES = new Set(["todo", "in_progress", "blocked", "done", "cancelled"]);
const SAFE_SCOPE_RE = /^[a-z0-9._-]{1,120}$/iu;

export const TASK_STATUS_LABELS = {
  "zh-CN": {
    todo: "待办",
    in_progress: "进行中",
    blocked: "阻塞",
    done: "已完成",
    cancelled: "已取消",
  },
  en: {
    todo: "Todo",
    in_progress: "In Progress",
    blocked: "Blocked",
    done: "Done",
    cancelled: "Cancelled",
  },
};

export function stripLeadingAt(value) {
  return String(value ?? "")
    .trim()
    .replace(/^[@＠]+!?/u, "")
    .trim();
}

/**
 * Remove everything that could address a teammate once this text reaches Group Chat:
 * `group-member://` links, `@Name`, fullwidth `＠Name`, and the urgent `@!Name` steer.
 * The lookbehind mirrors CodexHost's mention parser, so e-mails stay intact; npm scopes
 * such as `@types/node` are kept as well.
 */
export function stripAtMentionsInText(value) {
  return String(value ?? "")
    .replace(/\[@!?([^\]\n]+)\]\(group-member:\/\/[^)\s]+\)/gu, "$1")
    .replace(/(?<![A-Za-z0-9_+./@＠-])[@＠](?![a-z0-9][a-z0-9._-]*\/[a-z0-9])!?(?=[\p{L}\p{N}_])/gu, "")
    .trim();
}

function tokenizeQueryText(raw) {
  const cleaned = String(raw ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_#.-]+/gu, " ")
    .trim();
  if (!cleaned) return [];
  const words = cleaned.split(/\s+/u).filter(Boolean);
  const terms = new Set();
  for (const w of words) {
    if (w.length >= 2) terms.add(w);
    if (/[\u4e00-\u9fff]/u.test(w)) {
      const cjk = w.replace(/[^\u4e00-\u9fff]/gu, "");
      if (cjk.length >= 2) {
        if (cjk.length <= 4) terms.add(cjk);
        for (let i = 0; i < cjk.length - 1; i += 1) {
          terms.add(cjk.slice(i, i + 2));
        }
      }
    }
  }
  return [...terms].slice(0, 32);
}

function isLoopbackHttpUrl(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== "http:") return false;
    return (
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "::1" ||
      parsed.hostname === "[::1]"
    );
  } catch {
    return false;
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function sanitizeReadOnlyArtifact(raw) {
  if (!raw || typeof raw !== "object") return null;
  const p = typeof raw.path === "string" ? raw.path.trim() : "";
  if (!p) return null;
  const label = typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : "";
  const kind =
    raw.kind === "image" || raw.kind === "video" || raw.kind === "audio" ? raw.kind : "file";
  const isUrl = /^https?:\/\//iu.test(p);
  const existsLocal = !isUrl && path.isAbsolute(p) ? existsSync(p) : false;
  return {
    path: p,
    label,
    kind,
    isUrl,
    existsLocal,
    ext: isUrl ? "" : path.extname(p).toLowerCase(),
  };
}

const ACTIVE_BACKGROUND_STATES = new Set(["queued", "starting", "running", "waiting"]);
const BACKGROUND_STATES = new Set([
  "queued",
  "starting",
  "running",
  "waiting",
  "completed",
  "failed",
  "cancelled",
]);

function sanitizeReadOnlyBackground(raw) {
  if (!raw || typeof raw !== "object") return null;
  const state = typeof raw.state === "string" && BACKGROUND_STATES.has(raw.state) ? raw.state : "";
  if (!state) return null;
  return {
    state,
    readOnly: raw.readOnly === true,
    outcome: raw.outcome === "done" || raw.outcome === "blocked" ? raw.outcome : null,
    attempt: Number.isInteger(raw.attempt) && raw.attempt > 0 ? raw.attempt : 1,
    reportPath: typeof raw.reportPath === "string" && raw.reportPath.trim() ? raw.reportPath.trim() : "",
    threadId: typeof raw.threadId === "string" && raw.threadId.trim() ? raw.threadId.trim() : "",
    finishedAt: typeof raw.finishedAt === "string" ? raw.finishedAt : "",
  };
}

function isBackgroundRunning(task) {
  return Boolean(task?.background?.state && ACTIVE_BACKGROUND_STATES.has(task.background.state));
}

function sanitizeReadOnlyTask(raw, scopeId) {
  if (!raw || typeof raw !== "object") return null;
  const id = typeof raw.id === "string" ? raw.id.trim() : "";
  const shortId = Number.isInteger(raw.shortId) && raw.shortId > 0 ? raw.shortId : 0;
  const title = typeof raw.title === "string" ? raw.title.trim() : "";
  if (!id || !shortId || !title) return null;

  const status = TASK_STATUSES.has(raw.status) ? raw.status : "todo";
  const priority = raw.priority === "high" || raw.priority === "low" ? raw.priority : "normal";
  const assignee = stripLeadingAt(raw.assignee || "");
  const progressNote = stripAtMentionsInText(raw.progressNote || "");
  const detail = typeof raw.detail === "string" ? raw.detail.trim() : "";
  const artifacts = Array.isArray(raw.artifacts)
    ? raw.artifacts.map(sanitizeReadOnlyArtifact).filter(Boolean)
    : [];
  const background = sanitizeReadOnlyBackground(raw.background);

  return {
    id,
    shortId,
    scopeId,
    roomId: scopeId,
    title: stripAtMentionsInText(title),
    status,
    priority,
    assignee,
    assigneeMemberId: typeof raw.assigneeMemberId === "string" ? raw.assigneeMemberId.trim() : "",
    progressNote,
    detail,
    artifacts,
    background,
    createdAt: typeof raw.createdAt === "string" ? raw.createdAt : "",
    updatedAt: typeof raw.updatedAt === "string" ? raw.updatedAt : "",
    completedAt: typeof raw.completedAt === "string" ? raw.completedAt : "",
  };
}

export function buildTaskOriginMarker(roomId, shortId) {
  return `task-board:${String(roomId || "").trim().toLowerCase()}:#${Number(shortId) || 0}`;
}

/**
 * Collects normalized file paths and task-origin markers already indexed in the External Brain store,
 * so the task-board promotion drawer accurately marks already-promoted deliverables.
 */
export function collectExistingKbTaskIndex(store) {
  const existingPaths = new Set();
  const existingTaskKeys = new Set();
  if (!store) return { existingPaths, existingTaskKeys };

  const kbs = store.listKnowledgeBases();
  for (const kb of kbs) {
    const docs = store.listDocuments(kb.id, { includeDisabled: true });
    for (const d of docs) {
      if (d.filePath) {
        const norm = normalizeComparablePath(d.filePath);
        if (norm) existingPaths.add(norm);
      }
      const notes = String(d.notes || "");
      for (const key of readArtifactOriginKeys(notes)) existingPaths.add(key);
      const matches = notes.matchAll(/task-board:([a-z0-9._-]+):#(\d+)/giu);
      for (const m of matches) {
        existingTaskKeys.add(buildTaskOriginMarker(m[1], Number(m[2])));
      }
    }
  }
  return { existingPaths, existingTaskKeys };
}

/**
 * Builds a clean, `@`-free fallback prompt for creating a knowledge-gap follow-up task
 * when `group-task-board` MCP is offline or protected by a Bearer token.
 */
export function buildTaskBoardGapFallbackPrompt({
  query = "",
  missCount = 1,
  roomId = "",
  roomTitle = "",
  kbName = "",
  gapId = "",
  memoryClues = [],
} = {}) {
  const lines = [
    `请在任务看板（group-task-board）新建一条待办任务：`,
    `- 标题：补齐外脑知识缺口：${String(query || "").trim()}`,
    ...(roomTitle || roomId ? [`- 所属群聊：${roomTitle || roomId}${roomId ? ` (${roomId})` : ""}`] : []),
    `- 背景：群聊外脑检索「${String(query || "").trim()}」累计未命中 ${Math.max(1, Number(missCount) || 1)} 次${kbName ? `（目标知识库：${kbName}）` : ""}。`,
    ...(memoryClues?.length
      ? [`- 参考群记忆线索：${memoryClues.slice(0, 2).map((c) => c.text.slice(0, 80)).join("；")}`]
      : []),
    `- 验收标准：补充对应文档或梳理要点后，调用外脑 MCP \`kb_upsert_index(${gapId ? `..., resolveGapId: "${gapId}"` : "..."})\` 入库并标记缺口已解决。`,
  ];
  // Users paste this into Group Chat, where a quoted mention would wake (or steer) a member.
  return stripAtMentionsInText(lines.join("\n"));
}

export class TaskBoardBridge {
  constructor({ hostDataDir = "", boardDataDir = "", fetchImpl = fetch } = {}) {
    this.hostDataDir = hostDataDir ? path.resolve(hostDataDir) : "";
    this.boardDataDir = boardDataDir
      ? path.resolve(boardDataDir)
      : this.hostDataDir
        ? path.join(this.hostDataDir, "host-extension-data", "group-task-board")
        : "";
    this.boardsDir = this.boardDataDir ? path.join(this.boardDataDir, "boards") : "";
    this.runtimePath = this.boardDataDir ? path.join(this.boardDataDir, "mcp-runtime.json") : "";
    this.fetchImpl = fetchImpl;
  }

  /**
   * Checks whether sibling `group-task-board` data or runtime metadata exists on this machine.
   * Zero-cost fast path when only `group-knowledge-base` is installed.
   */
  isAvailable() {
    if (!this.boardDataDir) return false;
    return existsSync(this.boardsDir) || existsSync(this.runtimePath);
  }

  readRuntimeInfo() {
    if (!this.runtimePath || !existsSync(this.runtimePath)) {
      return { running: false, url: null, sseUrl: null, port: null, pid: null, updatedAt: null };
    }
    try {
      const raw = JSON.parse(readFileSync(this.runtimePath, "utf8"));
      const url = typeof raw?.url === "string" && isLoopbackHttpUrl(raw.url) ? raw.url.trim() : null;
      const sseUrl =
        typeof raw?.sseUrl === "string" && isLoopbackHttpUrl(raw.sseUrl) ? raw.sseUrl.trim() : null;
      const port = Number.isInteger(raw?.port) && raw.port >= 1 && raw.port <= 65535 ? raw.port : null;
      const pid = Number.isInteger(raw?.pid) && raw.pid > 0 ? raw.pid : null;
      const pidOk = pid === null ? true : isPidAlive(pid);
      const running = Boolean(raw?.running && url && pidOk);
      return {
        running,
        url: running ? url : null,
        sseUrl: running ? sseUrl : null,
        port: running ? port : null,
        pid,
        updatedAt: typeof raw?.updatedAt === "string" ? raw.updatedAt : null,
      };
    } catch {
      return { running: false, url: null, sseUrl: null, port: null, pid: null, updatedAt: null };
    }
  }

  #readBoardFileSync(filePath, fallbackScopeId = "") {
    try {
      const st = statSync(filePath);
      if (!st.isFile() || st.size > MAX_BOARD_FILE_BYTES) return null;
      const parsed = JSON.parse(readFileSync(filePath, "utf8"));
      if (!parsed || typeof parsed !== "object" || !Array.isArray(parsed.tasks)) return null;
      const scopeId =
        typeof parsed.scopeId === "string" && parsed.scopeId.trim()
          ? parsed.scopeId.trim().toLowerCase()
          : fallbackScopeId.toLowerCase();
      const tasks = parsed.tasks.map((t) => sanitizeReadOnlyTask(t, scopeId)).filter(Boolean);
      return {
        scopeId,
        boardVersion:
          Number.isInteger(parsed.boardVersion) && parsed.boardVersion >= 0 ? parsed.boardVersion : 0,
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : "",
        tasks,
      };
    } catch {
      return null;
    }
  }

  listAllBoards() {
    if (!this.boardsDir || !existsSync(this.boardsDir)) return [];
    let names;
    try {
      names = readdirSync(this.boardsDir);
    } catch {
      return [];
    }
    const boards = [];
    for (const name of names) {
      if (!name.endsWith(".json") || name.includes(".tmp-")) continue;
      const fallbackScope = name.slice(0, -".json".length);
      const board = this.#readBoardFileSync(path.join(this.boardsDir, name), fallbackScope);
      if (board) boards.push(board);
    }
    boards.sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
    return boards;
  }

  readRoomBoard(roomId) {
    const clean = String(roomId ?? "").trim().toLowerCase();
    if (!clean || !SAFE_SCOPE_RE.test(clean) || !this.boardsDir || !existsSync(this.boardsDir)) {
      return null;
    }
    const filePath = path.join(this.boardsDir, `${clean}.json`);
    if (!existsSync(filePath)) return null;
    return this.#readBoardFileSync(filePath, clean);
  }

  #annotateDeliverableTask(task, { roomTitleMap = null, existingPaths = new Set(), existingTaskKeys = new Set() } = {}) {
    const taskOriginKey = buildTaskOriginMarker(task.scopeId, task.shortId);
    const artifacts = task.artifacts.map((art) => {
      const norm = normalizeComparablePath(art.path);
      return {
        ...art,
        alreadyInKb: Boolean(
          norm && (existingPaths.has(norm) || existingPaths.has(artifactOriginKey(task.scopeId, art.path))),
        ),
      };
    });
    const hasArtifacts = artifacts.length > 0;
    const hasSummaryContent = Boolean(task.detail || task.progressNote);
    const backgroundRunning = isBackgroundRunning(task);
    // Avoid promoting half-finished artifacts while a background delegation run is still active.
    const isDeliverable = !backgroundRunning && (hasArtifacts || (task.status === "done" && hasSummaryContent));
    const allArtifactsInKb = hasArtifacts && artifacts.every((a) => a.alreadyInKb);
    const taskMarkerInKb = existingTaskKeys.has(taskOriginKey);
    const alreadyInKb = hasArtifacts ? allArtifactsInKb && (taskMarkerInKb || !task.detail) : taskMarkerInKb;
    const unpromotedArtifactCount = artifacts.filter((a) => !a.alreadyInKb).length;

    return {
      ...task,
      taskOriginKey,
      roomTitle: roomTitleMap?.get(task.scopeId) || task.scopeId.slice(0, 8),
      artifacts,
      hasArtifacts,
      backgroundState: task.background?.state || "",
      backgroundRunning,
      isDeliverable,
      alreadyInKb,
      unpromotedArtifactCount,
      detailExcerpt: task.detail ? stripAtMentionsInText(task.detail).slice(0, 260) : "",
    };
  }

  getStatus({ existingPaths = new Set(), existingTaskKeys = new Set() } = {}) {
    if (!this.isAvailable()) {
      return {
        available: false,
        boardDataDir: this.boardDataDir,
        mcpRunning: false,
        mcpUrl: null,
        mcpPort: null,
        boardCount: 0,
        totalTaskCount: 0,
        activeTaskCount: 0,
        backgroundRunningCount: 0,
        doneTaskCount: 0,
        deliverableCandidateCount: 0,
        pendingDeliverableCount: 0,
      };
    }

    const runtime = this.readRuntimeInfo();
    const boards = this.listAllBoards();
    let totalTaskCount = 0;
    let activeTaskCount = 0;
    let backgroundRunningCount = 0;
    let doneTaskCount = 0;
    let deliverableCandidateCount = 0;
    let pendingDeliverableCount = 0;

    for (const board of boards) {
      for (const task of board.tasks) {
        totalTaskCount += 1;
        if (isBackgroundRunning(task)) backgroundRunningCount += 1;
        if (task.status === "todo" || task.status === "in_progress" || task.status === "blocked") {
          activeTaskCount += 1;
        } else if (task.status === "done") {
          doneTaskCount += 1;
        }
        const annotated = this.#annotateDeliverableTask(task, { existingPaths, existingTaskKeys });
        if (annotated.isDeliverable && task.status !== "cancelled") {
          deliverableCandidateCount += 1;
          if (!annotated.alreadyInKb) {
            pendingDeliverableCount += 1;
          }
        }
      }
    }

    return {
      available: true,
      boardDataDir: this.boardDataDir,
      mcpRunning: runtime.running,
      mcpUrl: runtime.url,
      mcpPort: runtime.port,
      boardCount: boards.length,
      totalTaskCount,
      activeTaskCount,
      backgroundRunningCount,
      doneTaskCount,
      deliverableCandidateCount,
      pendingDeliverableCount,
    };
  }

  getRoomSummary(roomId, { roomTitle = "", existingPaths = new Set(), existingTaskKeys = new Set(), limit = 4 } = {}) {
    if (!this.isAvailable()) {
      return {
        available: false,
        mcpRunning: false,
        activeCount: 0,
        doneCount: 0,
        pendingDeliverableCount: 0,
        pendingDeliverables: [],
      };
    }
    const runtime = this.readRuntimeInfo();
    const cleanRoomId = String(roomId || "").trim().toLowerCase();
    if (!cleanRoomId) {
      return {
        available: true,
        mcpRunning: runtime.running,
        activeCount: 0,
        doneCount: 0,
        pendingDeliverableCount: 0,
        pendingDeliverables: [],
      };
    }
    const board = this.readRoomBoard(cleanRoomId);
    if (!board) {
      return {
        available: true,
        mcpRunning: runtime.running,
        activeCount: 0,
        doneCount: 0,
        pendingDeliverableCount: 0,
        pendingDeliverables: [],
      };
    }
    const roomTitleMap = new Map([[cleanRoomId, roomTitle || cleanRoomId.slice(0, 8)]]);
    let activeCount = 0;
    let doneCount = 0;
    const pending = [];
    for (const task of board.tasks) {
      if (task.status === "todo" || task.status === "in_progress" || task.status === "blocked") {
        activeCount += 1;
      } else if (task.status === "done") {
        doneCount += 1;
      }
      if (task.status === "cancelled") continue;
      const annotated = this.#annotateDeliverableTask(task, { roomTitleMap, existingPaths, existingTaskKeys });
      if (annotated.isDeliverable && !annotated.alreadyInKb) {
        pending.push(annotated);
      }
    }
    pending.sort(
      (a, b) =>
        Number(b.status === "done") - Number(a.status === "done") ||
        b.artifacts.length - a.artifacts.length ||
        (Date.parse(b.completedAt || b.updatedAt) || 0) - (Date.parse(a.completedAt || a.updatedAt) || 0),
    );
    return {
      available: true,
      mcpRunning: runtime.running,
      activeCount,
      doneCount,
      pendingDeliverableCount: pending.length,
      pendingDeliverables: pending.slice(0, Math.max(1, Number(limit) || 4)),
    };
  }

  listDeliverables({
    roomId = "",
    statusFilter = "deliverable", // deliverable | done | active | all
    query = "",
    onlyUnpromoted = false,
    roomTitleMap = null,
    existingPaths = new Set(),
    existingTaskKeys = new Set(),
    limit = 80,
  } = {}) {
    if (!this.isAvailable()) return [];
    const cleanRoomId = String(roomId || "").trim().toLowerCase();
    const boards = cleanRoomId
      ? [this.readRoomBoard(cleanRoomId)].filter(Boolean)
      : this.listAllBoards();
    const terms = tokenizeQueryText(query);

    const out = [];
    for (const board of boards) {
      for (const task of board.tasks) {
        if (task.status === "cancelled") continue;
        const annotated = this.#annotateDeliverableTask(task, {
          roomTitleMap,
          existingPaths,
          existingTaskKeys,
        });
        if (statusFilter === "deliverable" && !annotated.isDeliverable) continue;
        if (statusFilter === "done" && task.status !== "done") continue;
        if (
          statusFilter === "active" &&
          task.status !== "todo" &&
          task.status !== "in_progress" &&
          task.status !== "blocked"
        ) {
          continue;
        }
        if (onlyUnpromoted && annotated.alreadyInKb) continue;

        if (terms.length > 0) {
          const hay = [
            `#${task.shortId}`,
            task.title,
            task.assignee,
            task.progressNote,
            task.detail,
            annotated.roomTitle,
            ...task.artifacts.map((a) => `${a.label} ${a.path}`),
          ]
            .join(" ")
            .toLowerCase();
          if (!terms.some((t) => hay.includes(t))) continue;
        }
        out.push(annotated);
      }
    }

    out.sort(
      (a, b) =>
        Number(a.alreadyInKb) - Number(b.alreadyInKb) ||
        Number(b.status === "done") - Number(a.status === "done") ||
        b.artifacts.length - a.artifacts.length ||
        (Date.parse(b.completedAt || b.updatedAt) || 0) - (Date.parse(a.completedAt || a.updatedAt) || 0),
    );
    return out.slice(0, Math.min(200, Math.max(1, Number(limit) || 80)));
  }

  /**
   * Read-only search across the current group room's task board for joint retrieval context.
   * Strictly room-scoped (returns [] when roomId is omitted) to prevent cross-room leaks.
   */
  searchTasks({ query = "", roomId = "", roomTitle = "", topK = 4, minScore = 0.16 } = {}) {
    const cleanQuery = String(query || "").trim();
    const cleanRoomId = String(roomId || "").trim().toLowerCase();
    if (!cleanQuery || !cleanRoomId || !this.isAvailable()) return [];

    const board = this.readRoomBoard(cleanRoomId);
    if (!board || !board.tasks.length) return [];

    const qLower = cleanQuery.toLowerCase();
    const terms = tokenizeQueryText(cleanQuery);
    if (!terms.length) return [];

    const scored = [];
    for (const task of board.tasks) {
      if (task.status === "cancelled") continue;
      const titleHay = `#${task.shortId} ${task.title}`.toLowerCase();
      const bodyHay = [
        task.progressNote,
        task.detail,
        task.assignee,
        ...task.artifacts.map((a) => `${a.label} ${a.path}`),
      ]
        .join(" ")
        .toLowerCase();
      const fullHay = `${titleHay} ${bodyHay}`;

      let titleMatched = 0;
      let fullMatched = 0;
      for (const term of terms) {
        if (titleHay.includes(term)) titleMatched += 1;
        if (fullHay.includes(term)) fullMatched += 1;
      }
      if (fullMatched === 0) continue;

      const overlap = fullMatched / terms.length;
      const titleRatio = titleMatched / terms.length;
      const exactBonus = titleHay.includes(qLower) ? 0.28 : fullHay.includes(qLower) ? 0.16 : 0;
      const statusBoost =
        task.status === "in_progress" || task.status === "blocked"
          ? 1.15
          : task.status === "done" && task.artifacts.length > 0
            ? 1.1
            : 0.95;
      const score = Number(
        Math.min(1, (overlap * 0.55 + titleRatio * 0.28 + exactBonus) * statusBoost).toFixed(4),
      );
      if (score < minScore) continue;

      scored.push({
        id: task.id,
        shortId: task.shortId,
        roomId: cleanRoomId,
        roomTitle: roomTitle || cleanRoomId.slice(0, 8),
        title: task.title,
        status: task.status,
        priority: task.priority,
        assignee: task.assignee,
        assigneeMemberId: task.assigneeMemberId,
        progressNote: task.progressNote,
        detailExcerpt: task.detail ? stripAtMentionsInText(task.detail).slice(0, 220) : "",
        artifacts: task.artifacts,
        backgroundState: task.background?.state || "",
        backgroundReadOnly: task.background?.readOnly === true,
        backgroundReportPath: task.background?.reportPath || "",
        updatedAt: task.updatedAt,
        isActive: task.status === "in_progress" || task.status === "blocked" || task.status === "todo",
        score,
      });
    }

    scored.sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.isActive) - Number(a.isActive) ||
        (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0),
    );
    return scored.slice(0, Math.min(8, Math.max(1, Number(topK) || 4)));
  }

  /**
   * Dispatches a task creation request to sibling `group-task-board`'s official local MCP endpoint.
   * Never mutates board JSON directly; gracefully degrades with a copyable fallback prompt if offline or auth-protected.
   */
  async createTaskViaMcp({
    roomId = "",
    roomTitle = "",
    title = "",
    status = "todo",
    priority = "normal",
    progressNote = "",
    detail = "",
    artifacts = [],
    actor = "external-brain-kb",
    fallbackPrompt = "",
  } = {}) {
    const cleanTitle = stripAtMentionsInText(title).slice(0, 200);
    if (!cleanTitle) {
      throw new Error("Task title is required");
    }
    const cleanFallback =
      fallbackPrompt ||
      buildTaskBoardGapFallbackPrompt({ query: cleanTitle, roomId, roomTitle });

    const runtime = this.readRuntimeInfo();
    if (!runtime.running || !runtime.url) {
      return {
        ok: false,
        degraded: true,
        reason: "mcp_offline",
        message: "任务看板本地 MCP 当前未运行，已降级生成委派建单文案（可直接复制发到群聊）",
        fallbackPrompt: cleanFallback,
      };
    }

    const toolArgs = {
      title: cleanTitle,
      status: TASK_STATUSES.has(status) ? status : "todo",
      priority: priority === "high" || priority === "low" ? priority : "normal",
      actor: stripLeadingAt(actor) || "external-brain-kb",
    };
    if (roomId && SAFE_SCOPE_RE.test(String(roomId).trim())) {
      toolArgs.roomId = String(roomId).trim().toLowerCase();
    } else if (roomTitle && String(roomTitle).trim()) {
      toolArgs.roomTitle = String(roomTitle).trim();
    }
    if (progressNote && String(progressNote).trim()) {
      toolArgs.progressNote = stripAtMentionsInText(progressNote).slice(0, 300);
    }
    if (detail && String(detail).trim()) {
      toolArgs.detail = stripAtMentionsInText(detail).slice(0, 6000);
    }
    if (Array.isArray(artifacts) && artifacts.length > 0) {
      toolArgs.artifacts = artifacts
        .filter((a) => a && typeof a.path === "string" && a.path.trim())
        .slice(0, 10)
        .map((a) => ({
          path: a.path.trim(),
          ...(a.label ? { label: String(a.label).trim() } : {}),
          ...(a.kind ? { kind: a.kind } : {}),
        }));
    }

    try {
      const signal =
        typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
          ? AbortSignal.timeout(4000)
          : undefined;
      const res = await this.fetchImpl(runtime.url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: `ekb-tb-${Date.now()}`,
          method: "tools/call",
          params: {
            name: "group_task_create",
            arguments: toolArgs,
          },
        }),
        ...(signal ? { signal } : {}),
      });

      if (res.status === 401 || res.status === 403) {
        return {
          ok: false,
          degraded: true,
          reason: "auth_required",
          message: "任务看板 MCP 开启了访问令牌保护，已自动降级为复制委派建单文案",
          fallbackPrompt: cleanFallback,
        };
      }
      if (!res.ok) {
        return {
          ok: false,
          degraded: true,
          reason: "http_error",
          message: `任务看板 MCP 返回 HTTP ${res.status}，已自动降级为复制委派建单文案`,
          fallbackPrompt: cleanFallback,
        };
      }

      const payload = await res.json().catch(() => null);
      if (payload?.error) {
        return {
          ok: false,
          degraded: true,
          reason: "rpc_error",
          message: `${payload.error.message || "任务看板返回 RPC 错误"}，已降级为复制建单文案`,
          fallbackPrompt: cleanFallback,
        };
      }
      if (payload?.result?.isError) {
        const errText = payload.result?.content?.[0]?.text || "任务看板拒绝创建任务";
        return {
          ok: false,
          degraded: true,
          reason: "tool_error",
          message: `${errText}，已降级为复制建单文案`,
          fallbackPrompt: cleanFallback,
        };
      }

      const structured = payload?.result?.structuredContent || {};
      const task = structured.task || null;
      return {
        ok: true,
        degraded: false,
        scopeId: structured.scopeId || toolArgs.roomId || "",
        boardVersion: structured.boardVersion ?? null,
        task,
        shortId: task?.shortId ?? null,
        taskId: task?.id ?? null,
        message: task?.shortId
          ? `已在任务看板创建 #${task.shortId}「${task.title || cleanTitle}」`
          : `已在任务看板创建任务「${cleanTitle}」`,
      };
    } catch {
      return {
        ok: false,
        degraded: true,
        reason: "unreachable",
        message: "无法连接本地任务看板 MCP，已自动降级为复制委派建单文案",
        fallbackPrompt: cleanFallback,
      };
    }
  }
}
