import { watch } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { MCP_TOOL_DEFINITIONS, McpKnowledgeServer } from "./mcp-server.mjs";
import { MODEL_PROVIDER_PRESETS, testModelProfile } from "./models.mjs";
import {
  embedDocument,
  embedKnowledgeBase,
  formatSearchHitsMarkdown,
  searchKnowledgeBases,
} from "./retrieval.mjs";
import {
  findRoomInListByThreadId,
  getGroupRoom,
  listGroupRooms,
  resolveHostDataDir,
} from "./rooms.mjs";
import { SessionAssistManager } from "./session-assist.mjs";
import { buildStdioBridgeScript } from "./stdio-bridge-template.mjs";
import { atomicWriteText, KnowledgeBaseStore, toJsonSafe } from "./store.mjs";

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

export async function activate(ctx) {
  const hostDataDir = resolveHostDataDir(ctx.dataDir);
  const store = new KnowledgeBaseStore(ctx.dataDir);
  const mcp = new McpKnowledgeServer({ store, hostDataDir });
  const assist = new SessionAssistManager({ dataDir: ctx.dataDir, codexHostDataDir: hostDataDir });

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
      return await fn(params);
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
    const openGaps = store.listSearchGaps({ status: "open", limit: 30 });

    return toJsonSafe({
      mode: defaultEmbedding ? "hybrid" : "index_only",
      defaultEmbedding,
      defaultRerank,
      kbs,
      rooms,
      models,
      modelPresets: MODEL_PROVIDER_PRESETS,
      assist: assistInfo,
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
        roomCount: rooms.length,
        docCount: totalDocs,
        embeddedCount: totalEmbedded,
        openGapCount: openGaps.length,
      },
      tools: MCP_TOOL_DEFINITIONS.map((t) => ({
        name: t.name,
        description: t.description,
        readOnly: t.annotations?.readOnlyHint === true,
      })),
    });
  });

  registerHandler("room.resolve", async (rawParams) => {
    const params = rawParams && typeof rawParams === "object" ? rawParams : {};
    const sessionId = String(params.sessionId ?? params.roomId ?? "").trim();
    const rooms = await listGroupRooms(hostDataDir).catch(() => []);
    let room = null;
    if (sessionId) {
      room =
        rooms.find((r) => r.roomId === sessionId.toLowerCase()) ||
        findRoomInListByThreadId(rooms, sessionId)?.room ||
        (await getGroupRoom(hostDataDir, sessionId).catch(() => null));
    }
    const roomId = room?.roomId || null;
    const allKbs = store.listKnowledgeBases();
    const mountedKbs = roomId ? store.getEffectiveKnowledgeBasesForRoom(roomId) : allKbs;
    const defaultEmbedding = store.getDefaultModelProfile("embedding");
    const openGaps = store.listSearchGaps({ status: "open", roomId: roomId || null, limit: 8 });
    return toJsonSafe({
      room,
      roomId,
      rooms: rooms.map((r) => ({ roomId: r.roomId, title: r.title })),
      mode: defaultEmbedding ? "hybrid" : "index_only",
      defaultEmbedding,
      allKbs,
      mountedKbs,
      mountedKbIds: mountedKbs.map((k) => k.id),
      openGaps,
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

  // Room Mounting
  registerHandler("room.bindKb", async (params) => {
    const p = params || {};
    return toJsonSafe({
      mounted: store.setRoomBinding(p.roomId, p.kbId || p.kbSlug, {
        enabled: p.enabled !== false,
        priority: p.priority,
        topK: p.topK,
        minScore: p.minScore,
      }),
    });
  });
  registerHandler("room.unbindKb", async (params) => {
    const p = params || {};
    const kb = store.getKnowledgeBase(p.kbId || p.kbSlug);
    if (kb && (kb.scope === "global" || kb.ownerRoomId === String(p.roomId || "").toLowerCase())) {
      // Explicitly disable global/owner KB for this room instead of deleting row
      return toJsonSafe({
        mounted: store.setRoomBinding(p.roomId, kb.id, { enabled: false }),
      });
    }
    return toJsonSafe({
      mounted: store.removeRoomBinding(p.roomId, p.kbId || p.kbSlug),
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
    let kbIds = Array.isArray(p.kbIds) ? p.kbIds.filter(Boolean) : [];
    if (!kbIds.length && p.kbId) kbIds = [p.kbId];
    if (!kbIds.length && p.roomId) {
      kbIds = store.getEffectiveKnowledgeBasesForRoom(p.roomId).map((k) => k.id);
    }
    const result = await searchKnowledgeBases(store, {
      query: p.query || "",
      kbIds,
      roomId: p.roomId || "",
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
    });
    return toJsonSafe({
      ...result,
      mcpPreviewText: formatSearchHitsMarkdown(result),
    });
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
    if (watchDebounce) clearTimeout(watchDebounce);
    try {
      settingsWatcher?.close();
    } catch {
      // ignore
    }
    await readyPromise.catch(() => {});
    await assist.dispose();
    await enqueueConfig(async () => {
      await mcp.stop();
      await writeRuntimeArtifacts();
    });
    store.close();
  };
}
