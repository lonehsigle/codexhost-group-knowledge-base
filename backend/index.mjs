import { watch } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import {
  artifactOriginKey,
  buildArtifactOriginMarker,
  isManagedWorktreePath,
  managedWorktreeRoots,
  normalizeComparablePath,
  regularFileSize,
  resolveRelativeArtifact,
} from "./artifact-paths.mjs";
import { TEXT_EXTENSIONS } from "./chunker.mjs";
import {
  MCP_TASK_STAGING_TOOL_DEFINITION,
  MCP_TOOL_DEFINITIONS,
  McpKnowledgeServer,
} from "./mcp-server.mjs";
import {
  buildAdaptiveKbNavCard,
  formatDocAsGroupMemoryLine,
  GroupMemoryBridge,
  MEMORY_KIND_LABELS,
} from "./group-memory-bridge.mjs";
import { MODEL_PROVIDER_PRESETS, testModelProfile } from "./models.mjs";
import {
  embedDocument,
  embedKnowledgeBase,
  formatSearchHitsMarkdown,
  searchKnowledgeBases,
} from "./retrieval.mjs";
import {
  extractGroupRoomId,
  extractThreadId,
  findRoomInListByThreadId,
  getGroupRoom,
  listGroupRooms,
  resolveHostDataDir,
} from "./rooms.mjs";
import { SessionAssistManager } from "./session-assist.mjs";
import { buildStdioBridgeScript } from "./stdio-bridge-template.mjs";
import { atomicWriteText, KnowledgeBaseStore, MAX_UPLOAD_BYTES, toJsonSafe } from "./store.mjs";
import {
  buildTaskBoardGapFallbackPrompt,
  buildTaskOriginMarker,
  collectExistingKbTaskIndex,
  TASK_STATUS_LABELS,
  TaskBoardBridge,
} from "./task-board-bridge.mjs";

// CodexHost backend subprocess IPC frame ceiling is 2 MiB (2,097,152 bytes); reserve envelope headroom
export const IPC_SAFE_MAX_BYTES = 1_850_000;

function jsonByteLength(value) {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

/**
 * Guarantee every backend RPC response obeys CodexHost v0.45–v0.49+ strict JSON IPC
 * serialization (no undefined/NaN/Infinity/function/symbol) and never breaches the 2 MiB frame limit.
 */
export function guardIpcResponse(method, rawValue, maxBytes = IPC_SAFE_MAX_BYTES) {
  const safe = toJsonSafe(rawValue);
  if (jsonByteLength(safe) <= maxBytes) return safe;

  // Attempt graceful payload trimming for known large read responses
  if (safe && typeof safe === "object" && !Array.isArray(safe)) {
    const trimmed = { ...safe, ipcTruncated: true };
    if (typeof trimmed.content === "string" && trimmed.content.length > 16_000) {
      trimmed.content = `${trimmed.content.slice(0, 120_000)}\n\n[Truncated to fit CodexHost 2 MiB IPC limit]`;
      if (jsonByteLength(trimmed) <= maxBytes) return trimmed;
    }
    if (typeof trimmed.indexMarkdown === "string" && trimmed.indexMarkdown.length > 60_000) {
      trimmed.indexMarkdown = `${trimmed.indexMarkdown.slice(0, 60_000)}\n\n<!-- truncated for IPC limit -->`;
    }
    if (trimmed.document && typeof trimmed.document === "object" && Array.isArray(trimmed.document.segments)) {
      trimmed.document = {
        ...trimmed.document,
        segments: trimmed.document.segments.slice(0, 40).map((s) =>
          s && typeof s === "object" && typeof s.content === "string" && s.content.length > 2000
            ? { ...s, content: `${s.content.slice(0, 2000)}…` }
            : s,
        ),
        segmentsTruncated: trimmed.document.segments.length > 40,
      };
      if (jsonByteLength(trimmed) <= maxBytes) return trimmed;
    }
    if (Array.isArray(trimmed.documents)) {
      trimmed.documents = trimmed.documents.map((d) =>
        d && typeof d === "object"
          ? {
              ...d,
              notes: typeof d.notes === "string" && d.notes.length > 400 ? `${d.notes.slice(0, 400)}…` : d.notes,
              summary:
                typeof d.summary === "string" && d.summary.length > 400 ? `${d.summary.slice(0, 400)}…` : d.summary,
            }
          : d,
      );
      if (jsonByteLength(trimmed) <= maxBytes) return trimmed;
    }
  }

  const actualBytes = jsonByteLength(safe);
  throw new Error(
    `IPC response for "${method}" (${actualBytes} bytes) exceeds CodexHost 2 MiB transport limit. Narrow the filter or split the knowledge base before exporting.`,
  );
}

const DEFAULT_SETTINGS = {
  mcpEnabled: true,
  mcpPort: 39745,
  mcpToken: "",
  mirrorIndexMarkdown: true,
};

function normalizeSettings(raw) {
  const input = raw && typeof raw === "object" ? raw : {};
  const mcpEnabled =
    typeof input.mcpEnabled === "boolean" ? input.mcpEnabled : DEFAULT_SETTINGS.mcpEnabled;
  const rawPort = Number(input.mcpPort);
  const mcpPort =
    Number.isInteger(rawPort) && rawPort >= 1024 && rawPort <= 65535
      ? rawPort
      : DEFAULT_SETTINGS.mcpPort;
  const mcpToken = typeof input.mcpToken === "string" ? input.mcpToken.trim() : "";
  const mirrorIndexMarkdown =
    typeof input.mirrorIndexMarkdown === "boolean"
      ? input.mirrorIndexMarkdown
      : DEFAULT_SETTINGS.mirrorIndexMarkdown;
  return { mcpEnabled, mcpPort, mcpToken, mirrorIndexMarkdown };
}

function settingsEqual(a, b) {
  return (
    a.mcpEnabled === b.mcpEnabled &&
    a.mcpPort === b.mcpPort &&
    a.mcpToken === b.mcpToken &&
    a.mirrorIndexMarkdown === b.mirrorIndexMarkdown
  );
}

function publicSettings(s) {
  return {
    mcpEnabled: s.mcpEnabled,
    mcpPort: s.mcpPort,
    hasToken: Boolean(s.mcpToken),
    mirrorIndexMarkdown: s.mirrorIndexMarkdown,
  };
}

/** Build the `ctx.windows.showHost` route that opens one session in the CodexHost Desktop Shell. */
export function buildHostSessionRoute(threadId) {
  const clean = extractThreadId(threadId);
  if (!clean || /[\x00-\x1f\x7f\s\\]/u.test(clean)) throw new Error("Invalid threadId for host navigation");
  const route = `/?session=${encodeURIComponent(clean)}`;
  if (route.length > 2048) throw new Error("Host navigation route exceeds maximum length");
  return route;
}

export async function activate(ctx) {
  const hostDataDir = resolveHostDataDir(ctx.dataDir);
  const store = new KnowledgeBaseStore(ctx.dataDir);
  const groupMemoryBridge = new GroupMemoryBridge({ hostDataDir });
  const taskBoardBridge = new TaskBoardBridge({ hostDataDir });
  const mcp = new McpKnowledgeServer({ store, hostDataDir, groupMemoryBridge, taskBoardBridge });
  const canOpenHostSession =
    ctx?.windows?.available === true && typeof ctx.windows.showHost === "function";
  const describeHarness =
    typeof ctx?.harnesses?.describe === "function" ? (id) => ctx.harnesses.describe(id) : null;
  const assist = new SessionAssistManager({
    dataDir: ctx.dataDir,
    codexHostDataDir: hostDataDir,
    describeHarness,
  });

  const stdioBridgePath = path.join(ctx.dataDir, "mcp-stdio-bridge.mjs");
  const runtimeInfoPath = path.join(ctx.dataDir, "mcp-runtime.json");

  let settings = { ...DEFAULT_SETTINGS };
  let appliedMcpPort = null;
  let appliedMcpEnabled = false;
  let configChain = Promise.resolve();
  let disposed = false;
  let settingsWatcher = null;
  let watchDebounce = null;
  let bridgeWritten = false;

  function enqueueConfig(fn) {
    const run = configChain.then(fn, fn);
    configChain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function writeRuntimeArtifacts({ forceBridge = false } = {}) {
    try {
      await mkdir(ctx.dataDir, { recursive: true });
      if (forceBridge || !bridgeWritten) {
        await atomicWriteText(stdioBridgePath, buildStdioBridgeScript(), 0o755);
        bridgeWritten = true;
      }
      const status = mcp.getStatus();
      await atomicWriteText(
        runtimeInfoPath,
        `${JSON.stringify(
          toJsonSafe({
            running: status.running,
            url: status.url,
            sseUrl: status.sseUrl,
            queryUrl: status.queryUrl,
            port: status.port,
            hasToken: status.hasToken,
            pid: process.pid,
            updatedAt: new Date().toISOString(),
          }),
          null,
          2,
        )}\n`,
        0o600,
      );
    } catch {
      // Non-fatal runtime metadata write error
    }
  }

  async function applyMcpConfigUnlocked(next, { forceRestart = false } = {}) {
    store.setMirrorIndexMarkdown(next.mirrorIndexMarkdown);
    let switched = false;
    let applyError = null;
    const prevPort = appliedMcpPort;
    const prevEnabled = appliedMcpEnabled;

    if (!next.mcpEnabled) {
      if (mcp.running) {
        await mcp.stop();
        switched = true;
      }
      mcp.setToken(next.mcpToken);
      settings = { ...next };
      appliedMcpEnabled = false;
      appliedMcpPort = null;
      await writeRuntimeArtifacts();
      return { status: mcp.getStatus(), switched, applyError, effectiveSettings: settings };
    }

    const needRestart = forceRestart || !mcp.running || prevPort !== next.mcpPort;
    if (!needRestart) {
      mcp.setToken(next.mcpToken);
      settings = { ...next };
      await writeRuntimeArtifacts();
      return { status: mcp.getStatus(), switched: false, applyError: null, effectiveSettings: settings };
    }

    try {
      await mcp.start({ port: next.mcpPort, token: next.mcpToken });
      settings = { ...next };
      appliedMcpEnabled = true;
      appliedMcpPort = mcp.port;
      switched = true;
    } catch (err) {
      applyError = err instanceof Error ? err.message : String(err);
      mcp.lastError = applyError;
      // Restore previous running port if port switch failed
      if (prevEnabled && prevPort && prevPort !== next.mcpPort) {
        try {
          await mcp.start({ port: prevPort, token: next.mcpToken });
          settings = { ...next, mcpPort: prevPort };
          appliedMcpEnabled = true;
          appliedMcpPort = prevPort;
        } catch {
          settings = { ...next };
          appliedMcpEnabled = false;
          appliedMcpPort = null;
        }
      } else {
        settings = { ...next };
        appliedMcpEnabled = false;
        appliedMcpPort = null;
      }
    }

    await writeRuntimeArtifacts();
    return { status: mcp.getStatus(), switched, applyError, effectiveSettings: settings };
  }

  // Non-blocking background hydration (prevents CodexHost "Backend activate timed out" under slow IPC)
  const readyPromise = (async () => {
    await store.init();
    if (disposed) return;
    await enqueueConfig(async () => {
      if (disposed) return;
      const raw = await ctx.readSettings?.().catch(() => ({}));
      const initial = normalizeSettings(raw);
      await applyMcpConfigUnlocked(initial);
    });
    if (disposed) return;
    // Watch settings.json if present for external Desktop settings changes
    try {
      settingsWatcher = watch(ctx.dataDir, { persistent: false }, (_evt, filename) => {
        if (disposed || filename !== "settings.json") return;
        if (watchDebounce) clearTimeout(watchDebounce);
        watchDebounce = setTimeout(() => {
          void enqueueConfig(async () => {
            if (disposed) return;
            const fresh = normalizeSettings(await ctx.readSettings?.().catch(() => ({})));
            if (!settingsEqual(fresh, settings)) {
              await applyMcpConfigUnlocked(fresh);
            }
          });
        }, 250);
      });
    } catch {
      // Watch is best-effort
    }
  })();
  // Prevent unhandled rejection before any RPC handler awaits readyPromise
  readyPromise.catch(() => {});

  async function ensureReady() {
    await readyPromise;
  }

  function registerHandler(method, fn) {
    ctx.handle(method, async (params) => {
      await ensureReady();
      const result = await fn(params);
      return guardIpcResponse(method, result);
    });
  }

  // -------------------- RPC Handlers --------------------

  registerHandler("overview.get", async () => {
    const roomsRaw = await listGroupRooms(hostDataDir).catch(() => []);
    const kbs = store.listKnowledgeBases();
    const models = store.listModelProfiles();
    const defaultEmbedding = store.getDefaultModelProfile("embedding");
    const defaultRerank = store.getDefaultModelProfile("rerank");
    const assistInfo = await assist.getInfo().catch(() => ({
      available: false,
      harnesses: [],
      defaultHarnessId: "",
      message: "Unavailable",
    }));

    const rooms = roomsRaw.map((room) => {
      const mounted = store.getEffectiveKnowledgeBasesForRoom(room.roomId);
      const explicitBindings = store.listRoomBindings(room.roomId);
      return {
        ...room,
        mountedKbIds: mounted.map((k) => k.id),
        mountedKbs: mounted.map((k) => ({
          id: k.id,
          slug: k.slug,
          name: k.name,
          scope: k.scope,
          mountSource: k.mountSource,
          docCount: k.stats.docCount,
          topK: k.topK,
          priority: k.priority,
        })),
        explicitBindings,
      };
    });

    const totalDocs = kbs.reduce((acc, k) => acc + (k.stats?.docCount || 0), 0);
    const totalEmbedded = kbs.reduce((acc, k) => acc + (k.stats?.embeddedCount || 0), 0);
    const memoryBridge = groupMemoryBridge.getStatus();
    const taskBoardAvailable = taskBoardBridge.isAvailable();
    const stagingOverview = taskBoardAvailable ? store.getTaskStagingSummary() : null;
    const taskBoardStatus = taskBoardAvailable
      ? {
          ...taskBoardBridge.getStatus(collectExistingKbTaskIndex(store)),
          stagingFileCount: stagingOverview?.fileCount || 0,
          stagingBytes: stagingOverview?.totalBytes || 0,
          stagingRoomCount: stagingOverview?.roomCount || 0,
          stagingRootDir: stagingOverview?.stagingRootDir || "",
        }
      : {
          ...taskBoardBridge.getStatus(),
          stagingFileCount: 0,
          stagingBytes: 0,
          stagingRoomCount: 0,
          stagingRootDir: "",
        };
    const activeToolDefs = taskBoardAvailable
      ? [...MCP_TOOL_DEFINITIONS, MCP_TASK_STAGING_TOOL_DEFINITION]
      : MCP_TOOL_DEFINITIONS;
    const folderSources = store.listFolderSources();
    const openGaps = store.listSearchGaps({ status: "open", limit: 30 }).map((g) => ({
      ...g,
      memoryClues: memoryBridge.available
        ? groupMemoryBridge.findCluesForGap({ query: g.query, roomId: g.roomId || "", limit: 3 })
        : [],
    }));

    // Build roomBindingsByRoom map so manual (unlisted) Room IDs reflect exact mounted KBs in UI
    const allBindings = store.listRoomBindings();
    const roomIdsWithBindings = new Set([
      ...rooms.map((r) => r.roomId),
      ...allBindings.map((b) => b.roomId),
    ]);
    const roomBindingsByRoom = {};
    for (const rid of roomIdsWithBindings) {
      const mounted = store.getEffectiveKnowledgeBasesForRoom(rid);
      roomBindingsByRoom[rid] = {
        mountedKbIds: mounted.map((k) => k.id),
      };
    }

    return toJsonSafe({
      mode: defaultEmbedding ? "hybrid" : "index_only",
      defaultEmbedding,
      defaultRerank,
      kbs,
      folderSources,
      rooms,
      roomBindingsByRoom,
      textExtensions: [...TEXT_EXTENSIONS],
      models,
      modelPresets: MODEL_PROVIDER_PRESETS,
      assist: assistInfo,
      canOpenHostSession,
      memoryBridge,
      taskBoardBridge: taskBoardStatus,
      mcp: mcp.getStatus(),
      settings: publicSettings(settings),
      openGaps,
      paths: {
        dataDir: ctx.dataDir,
        vaultDir: store.vaultDir,
        indexesDir: store.indexesDir,
        dbPath: store.dbPath,
        stdioBridgePath,
      },
      summary: {
        kbCount: kbs.length,
        folderSourceCount: folderSources.length,
        roomCount: rooms.length,
        docCount: totalDocs,
        embeddedCount: totalEmbedded,
        openGapCount: openGaps.length,
      },
      tools: activeToolDefs.map((t) => ({
        name: t.name,
        description: t.description,
        readOnly: t.annotations?.readOnlyHint === true,
      })),
    });
  });

  registerHandler("room.resolve", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const rawSession = String(params.sessionId ?? params.roomId ?? "").trim();
    const extractedRoomId = extractGroupRoomId(rawSession);
    const extractedThreadId = extractThreadId(rawSession);
    const rooms = await listGroupRooms(hostDataDir).catch(() => []);
    let room = null;
    let matchedFormerThread = false;
    if (rawSession) {
      room =
        rooms.find((r) => r.roomId === extractedRoomId.toLowerCase()) ||
        (await getGroupRoom(hostDataDir, extractedRoomId).catch(() => null));
      if (!room) {
        const byThread = findRoomInListByThreadId(rooms, extractedThreadId);
        if (byThread) {
          room = byThread.room;
          matchedFormerThread = byThread.matchedFormerThread === true;
        }
      }
    }
    const roomId = room?.roomId || null;
    const allKbs = store.listKnowledgeBases();
    const mountedKbs = roomId ? store.getEffectiveKnowledgeBasesForRoom(roomId) : allKbs;
    const defaultEmbedding = store.getDefaultModelProfile("embedding");
    const memoryBridge = groupMemoryBridge.getStatus();
    const taskBoardAvailable = taskBoardBridge.isAvailable();
    let taskBoard;
    if (taskBoardAvailable) {
      const tbSummary = taskBoardBridge.getRoomSummary(roomId || "", {
        roomTitle: room?.title || "",
        ...collectExistingKbTaskIndex(store),
        limit: 4,
      });
      const stagingSummary = roomId ? store.getTaskStagingSummary({ roomId }) : null;
      const roomBoard = roomId ? taskBoardBridge.readRoomBoard(roomId) : null;
      const taskByShortId = new Map((roomBoard?.tasks || []).map((t) => [t.shortId, t]));
      const stagingItems = roomId
        ? store.listTaskStagingItems({ roomId, limit: 4 }).map((it) => {
            const tk = it.taskShortId > 0 ? taskByShortId.get(it.taskShortId) : null;
            return {
              ...it,
              taskStatus: tk?.status || "",
              taskTitle: tk?.title || "",
            };
          })
        : [];
      taskBoard = {
        ...tbSummary,
        stagingDir: stagingSummary?.roomDir || "",
        stagingFileCount: stagingSummary?.fileCount || 0,
        stagingBytes: stagingSummary?.totalBytes || 0,
        stagingItems,
      };
    } else {
      taskBoard = {
        available: false,
        mcpRunning: false,
        activeCount: 0,
        doneCount: 0,
        pendingDeliverableCount: 0,
        pendingDeliverables: [],
        stagingDir: "",
        stagingFileCount: 0,
        stagingBytes: 0,
        stagingItems: [],
      };
    }
    const openGaps = store.listSearchGaps({ status: "open", roomId: roomId || null, limit: 8 }).map((g) => ({
      ...g,
      memoryClues: memoryBridge.available
        ? groupMemoryBridge.findCluesForGap({ query: g.query, roomId: roomId || g.roomId || "", limit: 2 })
        : [],
    }));
    return toJsonSafe({
      room,
      roomId,
      matchedFormerThread,
      rooms: rooms.map((r) => ({ roomId: r.roomId, title: r.title })),
      mode: defaultEmbedding ? "hybrid" : "index_only",
      defaultEmbedding,
      allKbs,
      mountedKbs,
      mountedKbIds: mountedKbs.map((k) => k.id),
      openGaps,
      memoryBridge,
      taskBoard,
      mcp: mcp.getStatus(),
      settings: publicSettings(settings),
      stdioBridgePath,
      assist: await assist.getInfo().catch(() => ({ available: false, harnesses: [], defaultHarnessId: "" })),
    });
  });

  // Knowledge Bases
  registerHandler("kb.create", async (params) => toJsonSafe(await store.createKnowledgeBase(params || {})));
  registerHandler("kb.update", async (params) => {
    const p = params || {};
    return toJsonSafe(await store.updateKnowledgeBase(p.kbId || p.id || p.slug, p.patch || p));
  });
  registerHandler("kb.delete", async (params) => {
    const p = params || {};
    return toJsonSafe(await store.deleteKnowledgeBase(p.kbId || p.id || p.slug));
  });
  registerHandler("kb.embed", async (params) => {
    const p = params || {};
    return toJsonSafe(await embedKnowledgeBase(store, p.kbId || p.id || p.slug));
  });
  registerHandler("kb.export", async (params) => {
    const p = params || {};
    return toJsonSafe(store.exportKnowledgeBaseJson(p.kbId || p.id || p.slug));
  });
  registerHandler("kb.import", async (params) => {
    const p = params || {};
    return toJsonSafe(
      await store.importKnowledgeBaseJson({
        kbId: p.kbId || null,
        payload: p.payload,
        dedupe: p.dedupe !== false,
      }),
    );
  });

  registerHandler("room.bindings", async (params) => {
    const rid = extractGroupRoomId(String(params?.roomId || "")).toLowerCase();
    const mounted = store.getEffectiveKnowledgeBasesForRoom(rid);
    return toJsonSafe({
      roomId: rid,
      mountedKbIds: mounted.map((k) => k.id),
      mounted,
      explicitBindings: rid ? store.listRoomBindings(rid) : [],
    });
  });

  // Room Mounting
  registerHandler("room.bindKb", async (params) => {
    const p = params || {};
    const rid = extractGroupRoomId(String(p.roomId || "")).toLowerCase();
    return toJsonSafe({
      mounted: store.setRoomBinding(rid, p.kbId || p.kbSlug, {
        enabled: p.enabled !== false,
        priority: p.priority,
        topK: p.topK,
        minScore: p.minScore,
      }),
    });
  });
  registerHandler("room.unbindKb", async (params) => {
    const p = params || {};
    const rid = extractGroupRoomId(String(p.roomId || "")).toLowerCase();
    const kb = store.getKnowledgeBase(p.kbId || p.kbSlug);
    if (kb && (kb.scope === "global" || kb.ownerRoomId === rid)) {
      // Explicitly disable global/owner KB for this room instead of deleting row
      return toJsonSafe({
        mounted: store.setRoomBinding(rid, kb.id, { enabled: false }),
      });
    }
    return toJsonSafe({
      mounted: store.removeRoomBinding(rid, p.kbId || p.kbSlug),
    });
  });

  // Documents (Index Cards)
  registerHandler("doc.list", async (params) => {
    const p = params || {};
    return toJsonSafe({
      documents: store.listDocuments(p.kbId || p.kbSlug || null, {
        query: p.query || "",
        tag: p.tag || "",
        ext: p.ext || "",
        status: p.status || "",
        includeDisabled: p.includeDisabled !== false,
      }),
    });
  });
  registerHandler("doc.get", async (params) => {
    const p = params || {};
    const doc = store.getDocument(p.docId || p.id || p.doc, { includeSegments: true });
    if (!doc) throw new Error("Document index not found");
    const mirror = store.getDocIndexMarkdownPreview(doc.id);
    const revisions = store.listDocumentRevisions(doc.id);
    const allKbIds = store.listKnowledgeBases().map((k) => k.id);
    const related = store.getRelatedDocuments(doc.id, { kbIds: allKbIds, limit: 8 });
    return toJsonSafe({
      document: doc,
      indexMarkdown: mirror.markdown,
      indexFilePath: mirror.filePath,
      revisions,
      related,
    });
  });
  registerHandler("doc.revisions", async (params) => {
    const p = params || {};
    return toJsonSafe({ revisions: store.listDocumentRevisions(p.docId || p.id || p.doc) });
  });
  registerHandler("doc.restoreRevision", async (params) => {
    const p = params || {};
    const doc = await store.restoreDocumentRevision(p.docId || p.id || p.doc, p.revisionId, {
      actor: p.actor || "human",
    });
    const mirror = store.getDocIndexMarkdownPreview(doc.id);
    const revisions = store.listDocumentRevisions(doc.id);
    return toJsonSafe({ document: doc, indexMarkdown: mirror.markdown, revisions });
  });
  registerHandler("doc.related", async (params) => {
    const p = params || {};
    const allKbIds = store.listKnowledgeBases().map((k) => k.id);
    return toJsonSafe(store.getRelatedDocuments(p.docId || p.id || p.doc, { kbIds: allKbIds, limit: p.limit || 8 }));
  });
  registerHandler("doc.checkDuplicates", async (params) => {
    const p = params || {};
    return toJsonSafe({
      duplicates: store.findPotentialDuplicates({
        kbId: p.kbId || p.kbSlug,
        title: p.title || "",
        filePath: p.filePath || "",
        excludeDocId: p.excludeDocId || null,
      }),
    });
  });
  registerHandler("doc.inspectPath", async (params) => {
    const p = params || {};
    return toJsonSafe(
      await store.inspectLocalPath(p.filePath || p.path, {
        extractOutline: p.extractOutline !== false,
      }),
    );
  });
  registerHandler("doc.upload", async (params) => {
    const p = params || {};
    return toJsonSafe(
      await store.saveUploadToVault(p.kbId || p.kbSlug, {
        fileName: p.fileName,
        base64Data: p.base64Data,
        textContent: p.textContent,
      }),
    );
  });
  registerHandler("doc.create", async (params) => {
    const p = params || {};
    const doc = await store.createDocumentIndex(p);
    if (p.resolveGapId) {
      try {
        store.updateSearchGapStatus(p.resolveGapId, { status: "resolved", resolvedDocId: doc.id });
      } catch {
        // ignore
      }
    }
    let embedInfo = null;
    if (p.autoEmbed && store.getDefaultModelProfile("embedding")) {
      embedInfo = await embedDocument(store, doc.id).catch((err) => ({
        error: err instanceof Error ? err.message : String(err),
      }));
    }
    return toJsonSafe({
      document: store.getDocument(doc.id, { includeSegments: true }),
      embedInfo,
    });
  });
  registerHandler("doc.createBatch", async (params) => {
    const p = params || {};
    const entries = Array.isArray(p.entries) ? p.entries : [];
    if (!entries.length) throw new Error("entries array is required");
    const created = [];
    for (const entry of entries) {
      const targetKbId = entry.kbId || entry.recommendedKbSlug || p.defaultKbId;
      const resolvedKb = store.getKnowledgeBase(targetKbId) || store.getKnowledgeBase(p.defaultKbId);
      if (!resolvedKb) throw new Error(`Target knowledge base not found for '${entry.title}'`);
      const doc = await store.createDocumentIndex({
        ...entry,
        kbId: resolvedKb.id,
        createdBy: entry.createdBy || "session-assist",
      });
      if (p.autoEmbed && store.getDefaultModelProfile("embedding")) {
        await embedDocument(store, doc.id).catch(() => {});
      }
      created.push(store.getDocument(doc.id));
    }
    if (p.resolveGapId && created[0]) {
      try {
        store.updateSearchGapStatus(p.resolveGapId, { status: "resolved", resolvedDocId: created[0].id });
      } catch {
        // ignore
      }
    }
    return toJsonSafe({ createdCount: created.length, documents: created });
  });
  registerHandler("doc.update", async (params) => {
    const p = params || {};
    return toJsonSafe({
      document: await store.updateDocumentIndex(p.docId || p.id || p.doc, p.patch || p),
    });
  });
  registerHandler("doc.delete", async (params) => {
    const p = params || {};
    return toJsonSafe(await store.deleteDocumentIndex(p.docId || p.id || p.doc));
  });
  registerHandler("doc.readContent", async (params) => {
    const p = params || {};
    return toJsonSafe(
      await store.readDocumentExcerpt(p.docId || p.id || p.doc, {
        heading: p.heading || "",
        startLine: p.startLine || 1,
        maxLines: p.maxLines || 120,
      }),
    );
  });
  registerHandler("doc.buildChunks", async (params) => {
    const p = params || {};
    const doc = await store.buildTextChunksForDocument(p.docId || p.id || p.doc, {
      maxChunkChars: p.maxChunkChars,
      overlapChars: p.overlapChars,
      customText: p.customText,
    });
    if (p.autoEmbed && store.getDefaultModelProfile("embedding")) {
      await embedDocument(store, doc.id).catch(() => {});
    }
    return toJsonSafe({ document: store.getDocument(doc.id, { includeSegments: true }) });
  });
  registerHandler("doc.embed", async (params) => {
    const p = params || {};
    return toJsonSafe(await embedDocument(store, p.docId || p.id || p.doc));
  });
  registerHandler("doc.checkHealth", async (params) => {
    const p = params || {};
    return toJsonSafe(await store.checkDocumentsHealth(p.kbId || p.kbSlug || null));
  });
  registerHandler("doc.feedback", async (params) => {
    const p = params || {};
    return toJsonSafe({
      document: store.recordDocumentFeedback(p.docId || p.doc, p.kind, p.comment || ""),
    });
  });

  // Knowledge Gaps
  registerHandler("gaps.list", async (params) => {
    const p = params || {};
    return toJsonSafe({
      gaps: store.listSearchGaps({
        status: p.status || "open",
        roomId: p.roomId || null,
        limit: p.limit || 30,
      }),
    });
  });
  registerHandler("gaps.resolve", async (params) => {
    const p = params || {};
    return toJsonSafe({
      gap: store.updateSearchGapStatus(p.gapId || p.id, {
        status: "resolved",
        resolvedDocId: p.resolvedDocId || null,
      }),
    });
  });
  registerHandler("gaps.dismiss", async (params) => {
    const p = params || {};
    return toJsonSafe({
      gap: store.updateSearchGapStatus(p.gapId || p.id, { status: "dismissed" }),
    });
  });
  registerHandler("gaps.clear", async (params) => {
    const p = params || {};
    return toJsonSafe(store.clearSearchGaps({ status: p.status || null }));
  });

  // Search & MaxKB-style Hit Test
  registerHandler("search.hitTest", async (params) => {
    const p = params || {};
    const normalizedRoomId = p.roomId ? extractGroupRoomId(String(p.roomId)).toLowerCase() : "";
    let kbIds = Array.isArray(p.kbIds) ? p.kbIds.filter(Boolean) : [];
    if (!kbIds.length && p.kbId) kbIds = [p.kbId];
    if (!kbIds.length && normalizedRoomId) {
      kbIds = store.getEffectiveKnowledgeBasesForRoom(normalizedRoomId).map((k) => k.id);
    }
    let roomProjectPath = "";
    let roomTitle = "";
    if (normalizedRoomId) {
      const room = await getGroupRoom(hostDataDir, normalizedRoomId).catch(() => null);
      roomProjectPath = room?.defaultCwd || "";
      roomTitle = room?.title || "";
    }
    const result = await searchKnowledgeBases(store, {
      query: p.query || "",
      kbIds,
      roomId: normalizedRoomId,
      roomTitle,
      roomProjectPath,
      mode: p.mode || "auto",
      topK: p.topK || 6,
      minScore: p.minScore ?? 0.05,
      useRerank: p.useRerank !== false,
      tags: p.tags || [],
      ext: p.ext || "",
      parseMode: p.parseMode || "",
      intent: p.intent || "",
      recordGaps: p.recordGaps === true,
      trackHits: false,
      groupMemoryBridge,
      includeGroupMemory: p.includeGroupMemory !== false,
      taskBoardBridge,
      includeTaskBoard: p.includeTaskBoard !== false,
      includeStaging: p.includeStaging !== false,
    });
    return toJsonSafe({
      ...result,
      mcpPreviewText: formatSearchHitsMarkdown(result),
    });
  });

  // Folder Sources & Archive Bulk Import
  registerHandler("folder.list", async (params) => {
    const p = params || {};
    return toJsonSafe({ folderSources: store.listFolderSources(p.kbId || p.kbSlug || null) });
  });
  registerHandler("folder.previewLocal", async (params) => {
    const p = params || {};
    return toJsonSafe(
      await store.previewLocalFolder({
        dirPath: p.dirPath || p.path || "",
        includeCode: p.includeCode === true,
        maxFiles: p.maxFiles || 500,
      }),
    );
  });
  registerHandler("folder.importLocal", async (params) => {
    const p = params || {};
    const result = await store.importLocalFolder({
      kbId: p.kbId || p.kbSlug,
      dirPath: p.dirPath || p.path || "",
      name: p.name || "",
      includeCode: p.includeCode === true,
      autoMoc: p.autoMoc !== false,
      tags: p.tags || [],
      selectedRelPaths: p.selectedRelPaths || null,
      existingSourceId: p.existingSourceId || "",
      actor: p.actor || "human",
    });
    if (p.autoEmbed && store.getDefaultModelProfile("embedding")) {
      for (const docId of result.createdDocIds || []) {
        await embedDocument(store, docId).catch(() => {});
      }
    }
    return toJsonSafe(result);
  });
  registerHandler("folder.sync", async (params) => {
    const p = params || {};
    const result = await store.syncFolderSource(p.sourceId || p.id, { actor: p.actor || "human" });
    if (p.autoEmbed && store.getDefaultModelProfile("embedding")) {
      for (const docId of result.createdDocIds || []) {
        await embedDocument(store, docId).catch(() => {});
      }
    }
    return toJsonSafe(result);
  });
  registerHandler("folder.delete", async (params) => {
    const p = params || {};
    return toJsonSafe(
      await store.deleteFolderSource(p.sourceId || p.id, { deleteDocs: p.deleteDocs === true }),
    );
  });
  registerHandler("archive.preview", async (params) => {
    const p = params || {};
    return toJsonSafe(
      store.previewArchiveUpload({
        fileName: p.fileName || "archive.zip",
        base64Data: p.base64Data || "",
        includeCode: p.includeCode === true,
      }),
    );
  });
  registerHandler("archive.import", async (params) => {
    const p = params || {};
    const result = await store.importArchiveUpload({
      kbId: p.kbId || p.kbSlug,
      fileName: p.fileName || "archive.zip",
      base64Data: p.base64Data || "",
      name: p.name || "",
      includeCode: p.includeCode === true,
      autoMoc: p.autoMoc !== false,
      tags: p.tags || [],
      selectedRelPaths: p.selectedRelPaths || null,
      actor: p.actor || "human",
    });
    if (p.autoEmbed && store.getDefaultModelProfile("embedding")) {
      for (const docId of result.createdDocIds || []) {
        await embedDocument(store, docId).catch(() => {});
      }
    }
    return toJsonSafe(result);
  });
  registerHandler("folder.importBundle", async (params) => {
    const p = params || {};
    const result = await store.importUploadedFolderBundle({
      kbId: p.kbId || p.kbSlug,
      folderName: p.folderName || p.name || "Folder",
      files: Array.isArray(p.files) ? p.files : [],
      includeCode: p.includeCode === true,
      autoMoc: p.autoMoc !== false,
      tags: p.tags || [],
      actor: p.actor || "human",
    });
    if (p.autoEmbed && store.getDefaultModelProfile("embedding")) {
      for (const docId of result.createdDocIds || []) {
        await embedDocument(store, docId).catch(() => {});
      }
    }
    return toJsonSafe(result);
  });

  // Group Memory Collaboration Bridge (Read-only `group-memory` + Conflict-Free Shared Memory Nav Card)
  registerHandler("memory.status", async () =>
    toJsonSafe({
      status: groupMemoryBridge.getStatus(),
      libraries: groupMemoryBridge.listLibraries(),
    }),
  );
  registerHandler("memory.list", async (params) => {
    const p = params || {};
    return toJsonSafe({
      status: groupMemoryBridge.getStatus(),
      libraries: groupMemoryBridge.listLibraries(),
      entries: groupMemoryBridge.listEntries({
        scope: p.scope || "",
        roomId: p.roomId || "",
        kind: p.kind || "",
        query: p.query || "",
        onlyCandidates: p.onlyCandidates === true,
        limit: p.limit || 100,
      }),
    });
  });
  registerHandler("memory.search", async (params) => {
    const p = params || {};
    return toJsonSafe({
      hits: groupMemoryBridge.searchMemories({
        query: p.query || "",
        roomId: p.roomId || "",
        includeGlobal: p.includeGlobal !== false,
        includeProjects: p.includeProjects !== false,
        topK: p.topK || 6,
      }),
    });
  });
  registerHandler("memory.promote", async (params) => {
    const p = params || {};
    const kb = store.getKnowledgeBase(p.kbId || p.kbSlug) || store.listKnowledgeBases()[0];
    if (!kb) throw new Error("Target knowledge base not found");
    const entries = Array.isArray(p.entries) ? p.entries.filter((e) => e && String(e.text || "").trim()) : [];
    if (!entries.length) throw new Error("Select at least one group memory entry to promote");

    const zhLabels = MEMORY_KIND_LABELS["zh-CN"];
    const first = entries[0];
    const autoTitle =
      entries.length === 1
        ? `[群记忆沉淀] ${String(first.text).slice(0, 48)}`
        : `[群记忆专题] ${String(first.scopeTitle || "团队共识")}（${entries.length} 条）`;
    const title = String(p.title || "").trim() || autoTitle;
    const summary =
      String(p.summary || "").trim() ||
      `从增强记忆库（group-memory）升格沉淀的 ${entries.length} 条长期共识：${entries
        .slice(0, 3)
        .map((e) => `[${zhLabels[e.kind] || e.kind}] ${e.text}`)
        .join("；")}`.slice(0, 600);

    const grouped = new Map();
    for (const e of entries) {
      const k = zhLabels[e.kind] || e.kind || "经验";
      let arr = grouped.get(k);
      if (!arr) {
        arr = [];
        grouped.set(k, arr);
      }
      arr.push(e);
    }
    const outline = [...grouped.entries()].map(([label, arr]) => ({
      title: `${label} (${arr.length})`,
      level: 1,
      hint: "group-memory",
    }));
    const noteLines = [
      "以下内容由增强记忆库（`group-memory`）高价值/溢出条目一键升格归档至外脑长期知识库：",
      "",
    ];
    for (const [label, arr] of grouped.entries()) {
      noteLines.push(`### ${label}`);
      for (const e of arr) {
        const meta = [e.scopeTitle, e.helpful ? `👍${e.helpful}` : "", e.pinned ? "置顶" : ""]
          .filter(Boolean)
          .join(" · ");
        noteLines.push(`- ${e.text}${meta ? ` _(${meta})_` : ""}`);
      }
      noteLines.push("");
    }
    const extraTags = Array.isArray(p.tags)
      ? p.tags
      : typeof p.tags === "string"
        ? p.tags.split(/[,，]/u)
        : [];
    const tags = [
      "群记忆沉淀",
      "from-group-memory",
      ...new Set(entries.map((e) => zhLabels[e.kind] || e.kind).filter(Boolean)),
      ...extraTags,
    ];
    const problems = Array.isArray(p.problems) && p.problems.length
      ? p.problems
      : p.resolveGapQuery
        ? [String(p.resolveGapQuery)]
        : [title.replace(/^\[.*?\]\s*/u, "")];

    const doc = await store.createDocumentIndex({
      kbId: kb.id,
      sourceType: "note",
      title,
      summary,
      outline,
      problems,
      tags,
      notes: noteLines.join("\n").trim(),
      createdBy: "group-memory-promote",
    });
    if (p.resolveGapId) {
      try {
        store.updateSearchGapStatus(p.resolveGapId, { status: "resolved", resolvedDocId: doc.id });
      } catch {
        // ignore
      }
    }
    if (p.autoEmbed && store.getDefaultModelProfile("embedding")) {
      await embedDocument(store, doc.id).catch(() => {});
    }
    return toJsonSafe({ document: store.getDocument(doc.id, { includeSegments: true }) });
  });
  registerHandler("doc.formatMemoryRule", async (params) => {
    const p = params || {};
    const doc = store.getDocument(p.docId || p.doc);
    if (!doc) throw new Error("Document index not found");
    return toJsonSafe({
      line: formatDocAsGroupMemoryLine(doc, {
        kind: p.kind || "rule",
        locale: p.locale || "zh-CN",
      }),
    });
  });
  registerHandler("room.previewNavCard", async (params) => {
    const p = params || {};
    const roomId = extractGroupRoomId(String(p.roomId || "")).toLowerCase();
    if (!roomId) throw new Error("roomId is required");
    const mountedKbs = store.getEffectiveKnowledgeBasesForRoom(roomId);
    const docs = [];
    for (const kb of mountedKbs) {
      for (const d of store.listDocuments(kb.id, { includeDisabled: false })) {
        docs.push(d);
      }
    }
    // Prioritize Folder MOCs and most-hit / most-helpful index cards
    docs.sort((a, b) => {
      const aMoc = a.sourceType === "dir_ref" ? 1 : 0;
      const bMoc = b.sourceType === "dir_ref" ? 1 : 0;
      return (
        bMoc - aMoc ||
        (b.hitCount || 0) - (a.hitCount || 0) ||
        (b.helpfulCount || 0) - (a.helpfulCount || 0) ||
        (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0)
      );
    });
    const openGapCount = store.listSearchGaps({ status: "open", roomId, limit: 50 }).length;
    const projection = buildAdaptiveKbNavCard({
      roomId,
      currentContent: String(p.currentContent ?? ""),
      mountedKbs,
      topDocs: docs.slice(0, 6),
      openGapCount,
      locale: p.locale || "zh-CN",
      maxBytes: Number(p.maxBytes) || 900,
      limit: Number(p.limit) || 4096,
      remove: p.remove === true,
    });
    return toJsonSafe({
      roomId,
      mountedKbCount: mountedKbs.length,
      docCount: docs.length,
      ...projection,
    });
  });

  // Group Task Board Collaboration Bridge (Read-only boards + Optional safe MCP task dispatch)
  registerHandler("taskBoard.status", async () => {
    const avail = taskBoardBridge.isAvailable();
    const idx = avail ? collectExistingKbTaskIndex(store) : undefined;
    const staging = avail ? store.getTaskStagingSummary() : null;
    return toJsonSafe({
      ...taskBoardBridge.getStatus(idx),
      stagingFileCount: staging?.fileCount || 0,
      stagingBytes: staging?.totalBytes || 0,
      stagingRoomCount: staging?.roomCount || 0,
      stagingRootDir: staging?.stagingRootDir || "",
    });
  });

  registerHandler("taskBoard.listDeliverables", async (params) => {
    const p = params || {};
    if (!taskBoardBridge.isAvailable()) {
      return toJsonSafe({
        status: taskBoardBridge.getStatus(),
        rooms: [],
        tasks: [],
      });
    }
    const roomsRaw = await listGroupRooms(hostDataDir).catch(() => []);
    const roomTitleMap = new Map(roomsRaw.map((r) => [r.roomId, r.title]));
    const idx = collectExistingKbTaskIndex(store);
    const status = taskBoardBridge.getStatus(idx);
    const tasks = taskBoardBridge.listDeliverables({
      roomId: p.roomId || "",
      statusFilter: p.statusFilter || "deliverable",
      query: p.query || "",
      onlyUnpromoted: p.onlyUnpromoted === true,
      roomTitleMap,
      existingPaths: idx.existingPaths,
      existingTaskKeys: idx.existingTaskKeys,
      limit: p.limit || 80,
    });
    const boardRoomIds = [...new Set(taskBoardBridge.listAllBoards().map((b) => b.scopeId))];
    const boardRooms = boardRoomIds.map((rid) => ({
      roomId: rid,
      title: roomTitleMap.get(rid) || rid.slice(0, 8),
    }));
    return toJsonSafe({ status, rooms: boardRooms, tasks });
  });

  registerHandler("taskBoard.promoteDeliverables", async (params) => {
    const p = params || {};
    const kb = store.getKnowledgeBase(p.kbId || p.kbSlug) || store.listKnowledgeBases()[0];
    if (!kb) throw new Error("Target knowledge base not found");
    const items = Array.isArray(p.items) ? p.items.filter((it) => it && (it.title || it.shortId)) : [];
    if (!items.length) throw new Error("Select at least one task deliverable to promote");

    const extraTags = Array.isArray(p.tags)
      ? p.tags
      : typeof p.tags === "string"
        ? p.tags.split(/[,，]/u)
        : [];
    const cleanExtraTags = extraTags.map((s) => String(s || "").trim()).filter(Boolean);
    const zhStatus = TASK_STATUS_LABELS["zh-CN"];
    const idx = collectExistingKbTaskIndex(store);
    const createdDocs = [];
    let skippedCount = 0;
    const worktreeRoots = managedWorktreeRoots(hostDataDir);
    const roomById = new Map((await listGroupRooms(hostDataDir).catch(() => [])).map((r) => [r.roomId, r]));

    for (const item of items) {
      const roomId = String(item.roomId || item.scopeId || "").trim().toLowerCase();
      const shortId = Number(item.shortId) || 0;
      const roomTitle = String(item.roomTitle || roomId.slice(0, 8) || "群聊").trim();
      const taskTitle = String(item.title || `任务 #${shortId}`).trim();
      const originMarker = shortId ? buildTaskOriginMarker(roomId || "unknown", shortId) : "";
      const baseTags = [
        "任务交付",
        "from-task-board",
        ...(shortId ? [`task-${shortId}`] : []),
        ...cleanExtraTags,
      ];
      const artifacts = Array.isArray(item.artifacts) ? item.artifacts.filter((a) => a && a.path) : [];
      const artifactDocsForTask = [];

      // 1. Index each deliverable artifact (skip duplicates): zero-copy file_ref / url card, or a real
      //    copy when the file sits in a managed worktree that CodexHost v0.56+ can delete in one click.
      for (const art of artifacts) {
        const artPath = String(art.path || "").trim();
        if (!artPath) continue;
        const isUrl = /^https?:\/\//iu.test(artPath);
        const isRelative = !isUrl && !path.isAbsolute(artPath);
        const sourcePath =
          (isRelative && resolveRelativeArtifact(artPath, roomById.get(roomId), item.assigneeMemberId)) || artPath;
        const originKey = artifactOriginKey(roomId, artPath);
        if (
          p.skipExisting !== false &&
          [originKey, normalizeComparablePath(artPath), normalizeComparablePath(sourcePath)].some((key) =>
            idx.existingPaths.has(key),
          )
        ) {
          skippedCount += 1;
          continue;
        }
        const inWorktree = !isUrl && isManagedWorktreePath(sourcePath, worktreeRoots);
        const fileSize = inWorktree ? regularFileSize(sourcePath) : -1;
        const copyToVault = fileSize >= 0 && fileSize <= MAX_UPLOAD_BYTES;
        const fileName = isUrl ? artPath : path.basename(artPath);
        const cardTitle = art.label ? `${art.label}（#${shortId}）` : `${fileName}${shortId ? `（#${shortId}）` : ""}`;
        const summary = [
          `来自群聊「${roomTitle}」任务 #${shortId}「${taskTitle}」的交付产物`,
          item.assignee ? `负责人：${item.assignee}` : "",
          item.progressNote ? `进展：${item.progressNote}` : "",
        ]
          .filter(Boolean)
          .join("；");
        const notes = [
          `来源任务：${originMarker}（${roomTitle} · ${zhStatus[item.status] || item.status || "已完成"}）`,
          `任务标题：${taskTitle}`,
          item.assignee ? `负责人：${item.assignee}` : "",
          item.progressNote ? `进展说明：${item.progressNote}` : "",
          copyToVault ? `原文件：${sourcePath}（位于 CodexHost 托管 worktree，已独立拷贝留存）` : "",
          inWorktree && !copyToVault
            ? "注意：原文件位于 CodexHost 托管 worktree，清理 worktree 后此引用会失效"
            : "",
          copyToVault || sourcePath !== artPath
            ? `产物来源：${buildArtifactOriginMarker(roomId, artPath)}`
            : "",
          item.detail ? `\n### 任务总结\n${String(item.detail).slice(0, 2000)}` : "",
        ]
          .filter(Boolean)
          .join("\n");

        const doc = await store.createDocumentIndex({
          kbId: kb.id,
          ...(copyToVault
            ? {
                upload: {
                  fileName: path.basename(sourcePath),
                  base64Data: (await readFile(sourcePath)).toString("base64"),
                },
              }
            : { sourceType: isUrl ? "url" : "file_ref", filePath: sourcePath }),
          title: cardTitle,
          summary: summary.slice(0, 500),
          problems: [taskTitle, `${taskTitle} 交付文档在哪里？`].filter(Boolean),
          tags: baseTags,
          notes,
          createdBy: "task-board-promote",
        });
        idx.existingPaths.add(originKey);
        artifactDocsForTask.push(doc);
        createdDocs.push(doc);
      }

      // 2. Create a structured task summary note card when task has rich detail or no artifacts
      const needSummaryNote =
        (artifacts.length === 0 || (Boolean(item.detail && item.detail.trim().length >= 20) && p.includeTaskSummary !== false)) &&
        !(p.skipExisting !== false && originMarker && idx.existingTaskKeys.has(originMarker));

      if (needSummaryNote) {
        const linkedArtifactsMd = artifactDocsForTask.length
          ? [
              "",
              "### 关联交付产物索引卡",
              ...artifactDocsForTask.map((ad) => `- [[${ad.shortId}]] ${ad.title}（\`${ad.filePath}\`）`),
            ].join("\n")
          : artifacts.length
            ? [
                "",
                "### 关联交付产物路径",
                ...artifacts.map((a) => `- ${a.label ? `${a.label}：` : ""}\`${a.path}\``),
              ].join("\n")
            : "";

        const noteBody = [
          `来源任务：${originMarker}（${roomTitle} · ${zhStatus[item.status] || item.status || "已完成"}）`,
          item.assignee ? `负责人：${item.assignee}` : "",
          item.progressNote ? `进展说明：${item.progressNote}` : "",
          item.detail ? `\n### 任务详情与结论\n${String(item.detail).trim()}` : "",
          linkedArtifactsMd,
        ]
          .filter(Boolean)
          .join("\n");

        const summary = [
          `群聊「${roomTitle}」任务 #${shortId} 交付沉淀：${taskTitle}`,
          item.progressNote || (item.detail ? String(item.detail).replace(/\s+/gu, " ").slice(0, 180) : ""),
        ]
          .filter(Boolean)
          .join(" — ")
          .slice(0, 500);

        const noteDoc = await store.createDocumentIndex({
          kbId: kb.id,
          sourceType: "note",
          title: `[任务交付 #${shortId}] ${taskTitle}`,
          summary,
          outline: [
            { title: "任务背景与结论", level: 1, hint: `#${shortId}` },
            ...(artifacts.length ? [{ title: `交付产物 (${artifacts.length})`, level: 1, hint: "artifacts" }] : []),
          ],
          problems: [taskTitle, `${taskTitle} 的最终结论是什么？`],
          tags: [...baseTags, "任务总结"],
          notes: noteBody,
          createdBy: "task-board-promote",
        });
        if (originMarker) idx.existingTaskKeys.add(originMarker);
        createdDocs.push(noteDoc);
      }
    }

    if (p.resolveGapId && createdDocs[0]) {
      try {
        store.updateSearchGapStatus(p.resolveGapId, { status: "resolved", resolvedDocId: createdDocs[0].id });
      } catch {
        // ignore
      }
    }
    if (p.autoEmbed && store.getDefaultModelProfile("embedding")) {
      for (const d of createdDocs) {
        await embedDocument(store, d.id).catch(() => {});
      }
    }

    return toJsonSafe({
      createdCount: createdDocs.length,
      skippedCount,
      documents: createdDocs.map((d) => store.getDocument(d.id)),
    });
  });

  registerHandler("taskBoard.dispatchGap", async (params) => {
    const p = params || {};
    const gap = p.gapId
      ? store.listSearchGaps({ status: "all", limit: 200 }).find((g) => g.id === p.gapId)
      : null;
    const query = String(p.query || gap?.query || "").trim();
    if (!query) throw new Error("Knowledge gap query is required");

    const roomsRaw = await listGroupRooms(hostDataDir).catch(() => []);
    const targetRoomId = String(p.roomId || gap?.roomId || roomsRaw[0]?.roomId || "")
      .trim()
      .toLowerCase();
    const targetRoom = roomsRaw.find((r) => r.roomId === targetRoomId) || null;
    const kb = store.getKnowledgeBase(p.kbId) || store.listKnowledgeBases()[0] || null;
    const missCount = Number(p.missCount ?? gap?.missCount ?? 1);
    const memoryClues = groupMemoryBridge.isAvailable()
      ? groupMemoryBridge.findCluesForGap({ query, roomId: targetRoomId, limit: 2 })
      : [];

    const fallbackPrompt = buildTaskBoardGapFallbackPrompt({
      query,
      missCount,
      roomId: targetRoomId,
      roomTitle: targetRoom?.title || "",
      kbName: kb?.name || "",
      gapId: gap?.id || p.gapId || "",
      memoryClues,
    });

    const detailLines = [
      `外脑知识库检索缺口自动派发任务：`,
      `- 高频未命中问题：「${query}」（累计未命中 ${missCount} 次，最高分 ${Math.round(Number(gap?.bestScore || 0) * 100)}%）`,
      ...(kb ? [`- 建议入库目标知识库：**${kb.name}** (\`/${kb.slug}\`)`] : []),
      ...(memoryClues.length
        ? [
            `- 群记忆相关线索：`,
            ...memoryClues.map((c) => `  - [${c.kind}] ${c.text.slice(0, 140)}`),
          ]
        : []),
      `- 验收标准：补齐资料或梳理说明后，调用外脑 MCP \`kb_upsert_index(${gap?.id ? `..., resolveGapId: "${gap.id}"` : "..."})\` 写入外脑并关闭此缺口。`,
    ];

    const res = await taskBoardBridge.createTaskViaMcp({
      roomId: targetRoomId,
      roomTitle: targetRoom?.title || "",
      title: `补齐外脑知识缺口：${query}`,
      status: "todo",
      priority: missCount >= 3 ? "high" : "normal",
      progressNote: `来自外脑知识缺口雷达（未命中 ${missCount} 次）`,
      detail: detailLines.join("\n"),
      actor: "external-brain-kb",
      fallbackPrompt,
    });

    return toJsonSafe({
      ...res,
      roomId: res.scopeId || targetRoomId,
      roomTitle: targetRoom?.title || "",
    });
  });

  // Group Task Board Ephemeral Staging Workspace RPCs (Lazy, Room-Isolated)
  registerHandler("taskBoard.stagingList", async (params) => {
    const p = params || {};
    if (!taskBoardBridge.isAvailable()) {
      return toJsonSafe({
        available: false,
        stagingRootDir: "",
        stagingDir: "",
        summary: { fileCount: 0, totalBytes: 0, roomCount: 0 },
        rooms: [],
        items: [],
      });
    }
    const roomsRaw = await listGroupRooms(hostDataDir).catch(() => []);
    const roomTitleMap = new Map(roomsRaw.map((r) => [r.roomId, r.title]));
    const filterRoomId = String(p.roomId || "").trim().toLowerCase();
    const rawItems = store.listTaskStagingItems({
      roomId: filterRoomId,
      taskShortId: p.taskShortId !== undefined && p.taskShortId !== "" ? p.taskShortId : null,
      query: p.query || "",
      limit: p.limit || 100,
    });
    const boardCache = new Map();
    const items = rawItems.map((it) => {
      if (it.roomId && !boardCache.has(it.roomId)) {
        boardCache.set(it.roomId, taskBoardBridge.readRoomBoard(it.roomId));
      }
      const board = it.roomId ? boardCache.get(it.roomId) : null;
      const tk = it.taskShortId > 0 ? board?.tasks?.find((t) => t.shortId === it.taskShortId) || null : null;
      return {
        ...it,
        roomTitle: roomTitleMap.get(it.roomId) || it.roomId.slice(0, 8),
        taskStatus: tk?.status || "",
        taskTitle: tk?.title || "",
        taskCompleted: tk?.status === "done" || tk?.status === "cancelled",
      };
    });

    const stagingRoomIds = new Set([
      ...taskBoardBridge.listAllBoards().map((b) => b.scopeId),
      ...store.listTaskStagingKbs().map((kb) => kb.ownerRoomId).filter(Boolean),
    ]);
    const rooms = [...stagingRoomIds].map((rid) => ({
      roomId: rid,
      title: roomTitleMap.get(rid) || rid.slice(0, 8),
    }));
    const summary = store.getTaskStagingSummary({ roomId: filterRoomId || null });
    const stagingDir = filterRoomId
      ? (() => {
          try {
            return store.getTaskStagingDir(filterRoomId);
          } catch {
            return summary.stagingRootDir;
          }
        })()
      : summary.stagingRootDir;

    return toJsonSafe({
      available: true,
      stagingRootDir: summary.stagingRootDir,
      stagingDir,
      summary,
      rooms,
      items,
    });
  });

  registerHandler("taskBoard.stagingWrite", async (params) => {
    const p = params || {};
    if (!taskBoardBridge.isAvailable()) {
      throw new Error("Task staging workspace requires sibling group-task-board to be installed");
    }
    const roomsRaw = await listGroupRooms(hostDataDir).catch(() => []);
    const targetRoomId = String(p.roomId || roomsRaw[0]?.roomId || "").trim().toLowerCase();
    const targetRoom = roomsRaw.find((r) => r.roomId === targetRoomId) || null;
    const written = await store.writeTaskStagingFile({
      roomId: targetRoomId,
      roomTitle: p.roomTitle || targetRoom?.title || "",
      taskShortId: p.taskShortId ?? 0,
      fileName: p.fileName || "",
      title: p.title || "",
      content: p.content,
      append: p.append === true,
      summary: p.summary || "",
      tags: p.tags || [],
      notes: p.notes || "",
      actor: p.actor || "human",
    });
    return toJsonSafe(written);
  });

  registerHandler("taskBoard.stagingPromote", async (params) => {
    const p = params || {};
    const targetKb =
      (p.kbId || p.kbSlug || p.targetKbId ? store.getKnowledgeBase(p.kbId || p.kbSlug || p.targetKbId) : null) ||
      store.listKnowledgeBases()[0];
    if (!targetKb || targetKb.isStaging) {
      throw new Error("Target knowledge base must be a formal knowledge base");
    }
    const roomsRaw = await listGroupRooms(hostDataDir).catch(() => []);
    const roomTitleMap = new Map(roomsRaw.map((r) => [r.roomId, r.title]));
    const res = await store.promoteTaskStagingItems({
      docIds: Array.isArray(p.docIds) ? p.docIds : p.docId ? [p.docId] : [],
      roomId: p.roomId || "",
      targetKbId: targetKb.id,
      tags: p.tags || [],
      resolveGapId: p.resolveGapId || "",
      removeStaging: p.removeStaging === true,
      actor: p.actor || "human",
      roomTitleMap,
    });
    if (p.autoEmbed && store.getDefaultModelProfile("embedding")) {
      for (const d of res.documents || []) {
        await embedDocument(store, d.id).catch(() => {});
      }
    }
    return toJsonSafe(res);
  });

  registerHandler("taskBoard.stagingCleanup", async (params) => {
    const p = params || {};
    if (!taskBoardBridge.isAvailable()) {
      return toJsonSafe({ removedCount: 0, freedBytes: 0, removedDocIds: [] });
    }
    const filterRoomId = String(p.roomId || "").trim().toLowerCase();
    let completedTaskShortIds = Array.isArray(p.completedTaskShortIds) ? p.completedTaskShortIds : [];
    if (p.cleanupCompleted === true) {
      const boards = filterRoomId
        ? [taskBoardBridge.readRoomBoard(filterRoomId)].filter(Boolean)
        : taskBoardBridge.listAllBoards();
      const completed = [];
      for (const b of boards) {
        for (const tk of b.tasks || []) {
          if (tk.status === "done" || tk.status === "cancelled") {
            completed.push(tk.shortId);
          }
        }
      }
      if (!completed.length && !(p.docIds?.length || p.taskShortId !== undefined || p.olderThanDays || p.clearAll)) {
        return toJsonSafe({ removedCount: 0, freedBytes: 0, removedDocIds: [] });
      }
      // Clean per room when no single roomId was locked so room A's #1 done doesn't touch room B's #1 active
      if (!filterRoomId) {
        let removedCount = 0;
        let freedBytes = 0;
        const removedDocIds = [];
        for (const b of boards) {
          const roomDoneIds = (b.tasks || [])
            .filter((tk) => tk.status === "done" || tk.status === "cancelled")
            .map((tk) => tk.shortId);
          if (!roomDoneIds.length) continue;
          const r = await store.cleanupTaskStaging({
            roomId: b.scopeId,
            completedTaskShortIds: roomDoneIds,
          });
          removedCount += r.removedCount;
          freedBytes += r.freedBytes;
          removedDocIds.push(...r.removedDocIds);
        }
        return toJsonSafe({ removedCount, freedBytes, removedDocIds });
      }
      completedTaskShortIds = completed;
    }

    const res = await store.cleanupTaskStaging({
      roomId: filterRoomId,
      docIds: Array.isArray(p.docIds) ? p.docIds : p.docId ? [p.docId] : [],
      taskShortId: p.taskShortId !== undefined && p.taskShortId !== "" ? p.taskShortId : null,
      completedTaskShortIds,
      olderThanDays: p.olderThanDays ?? null,
      clearAll: p.clearAll === true,
    });
    return toJsonSafe(res);
  });

  // Models (Optional Embedding & Rerank)
  registerHandler("model.list", async () =>
    toJsonSafe({
      models: store.listModelProfiles(),
      presets: MODEL_PROVIDER_PRESETS,
    }),
  );
  registerHandler("model.upsert", async (params) => toJsonSafe(store.upsertModelProfile(params || {})));
  registerHandler("model.delete", async (params) => {
    const p = params || {};
    return toJsonSafe(store.deleteModelProfile(p.id || p.modelId));
  });
  registerHandler("model.test", async (params) => {
    const p = params || {};
    const profile = p.id
      ? store.getModelProfile(p.id, { includeSecret: true })
      : {
          kind: p.kind === "rerank" ? "rerank" : "embedding",
          provider: p.provider || "openai-compatible",
          baseUrl: p.baseUrl,
          apiKey: p.apiKey || "",
          modelName: p.modelName,
        };
    if (!profile) throw new Error("Model profile not found");
    try {
      const res = await testModelProfile(profile);
      if (p.id) {
        store.updateModelTestResult(p.id, { ok: true, message: res.message, dim: res.dim });
      }
      return toJsonSafe({ ...res, model: p.id ? store.getModelProfile(p.id) : null });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (p.id) {
        store.updateModelTestResult(p.id, { ok: false, message: msg });
      }
      return toJsonSafe({
        ok: false,
        message: msg,
        model: p.id ? store.getModelProfile(p.id) : null,
      });
    }
  });

  // Session-Assisted Import (Zero-config CodexHost session bridge)
  registerHandler("assist.info", async (params) => {
    const p = params || {};
    return toJsonSafe(await assist.getInfo({ forceRefresh: p.forceRefresh === true }));
  });
  registerHandler("assist.start", async (params) => {
    const p = params || {};
    const kbs = store.listKnowledgeBases();
    const targetKb = store.getKnowledgeBase(p.targetKbId || p.kbId || p.kbSlug) || kbs[0] || null;
    const job = await assist.start({
      files: Array.isArray(p.files) ? p.files : [],
      knowledgeBases: kbs.map((k) => ({
        slug: k.slug,
        name: k.name,
        scope: k.scope,
        description: k.description,
      })),
      targetKbSlug: targetKb?.slug || "",
      userPrompt: p.userPrompt || "",
      harnessId: p.harnessId || "",
      previousDraft: p.previousDraft || null,
      followUpInstruction: p.followUpInstruction || "",
    });
    return toJsonSafe(job);
  });
  registerHandler("host.openSession", async (params) => {
    if (!canOpenHostSession) throw new Error("当前宿主不支持从插件打开会话");
    await ctx.windows.showHost(buildHostSessionRoute(params?.threadId));
    return { opened: true };
  });
  registerHandler("assist.poll", async (params) => toJsonSafe(await assist.poll({ jobId: params?.jobId })));
  registerHandler("assist.cancel", async (params) => toJsonSafe(await assist.cancel({ jobId: params?.jobId })));

  // Settings
  registerHandler("settings.sync", async (rawParams) => {
    return enqueueConfig(async () => {
      const input = rawParams && typeof rawParams === "object" ? rawParams : {};
      const currentStored = await ctx.readSettings?.().catch(() => ({}));
      const merged = normalizeSettings({ ...currentStored, ...input });
      const { status, switched, applyError } = await applyMcpConfigUnlocked(merged);
      return toJsonSafe({
        switched,
        applyError,
        settings: publicSettings(settings),
        mcp: status,
        stdioBridgePath,
      });
    });
  });

  registerHandler("settings.apply", async (rawParams) => {
    return enqueueConfig(async () => {
      const input = rawParams && typeof rawParams === "object" ? rawParams : {};
      const persist = input.persist !== false;
      const forceRestart = input.forceRestart === true;
      const currentRaw = await ctx.readSettings?.().catch(() => ({}));
      const currentStored = normalizeSettings(currentRaw);
      const merged = normalizeSettings({ ...currentStored, ...input });
      const { status, switched, applyError, effectiveSettings } = await applyMcpConfigUnlocked(merged, {
        forceRestart,
      });
      if (persist && typeof ctx.writeSettings === "function" && !settingsEqual(effectiveSettings, currentStored)) {
        await ctx.writeSettings(effectiveSettings);
      }
      return toJsonSafe({
        switched,
        applyError,
        settings: publicSettings(settings),
        mcp: status,
        stdioBridgePath,
      });
    });
  });

  return async () => {
    disposed = true;
    if (watchDebounce) {
      clearTimeout(watchDebounce);
      watchDebounce = null;
    }
    try {
      settingsWatcher?.close();
    } catch {
      // ignore
    }
    // CodexHost backend subprocess gives dispose() a strict 1s timeout; finish MCP & SQLite shutdown cleanly within budget.
    let budgetTimer;
    const shutdownWork = (async () => {
      await readyPromise.catch(() => {});
      await Promise.allSettled([
        assist.dispose({ timeoutMs: 350 }),
        enqueueConfig(async () => {
          await mcp.stop();
          await writeRuntimeArtifacts();
        }),
      ]);
    })();
    await Promise.race([
      shutdownWork,
      new Promise((resolve) => {
        budgetTimer = setTimeout(resolve, 750);
        budgetTimer.unref?.();
      }),
    ]);
    if (budgetTimer) clearTimeout(budgetTimer);
    try {
      store.close();
    } catch {
      // ignore
    }
  };
}
