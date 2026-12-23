import {
  buildMcpSnippets,
  callCodexHostGroupRpc,
  cleanJson,
  copyToClipboard,
  escapeHtml,
  formatBytes,
  formatRelativeTime,
  outlineToEditorText,
  parseOutlineEditorText,
  readGroupSharedMemory,
  writeGroupSharedMemory,
} from "../shared/format.mjs";
import { resolveOpenThread } from "../shared/host-navigation.mjs";
import { createTranslator } from "../shared/i18n.mjs";

const MEMORY_KIND_ZH = {
  rule: "规则",
  correction: "纠错",
  decision: "决策",
  error: "错误",
  pattern: "经验",
  state: "状态",
};

const TASK_STATUS_ZH = {
  todo: "待办",
  in_progress: "进行中",
  blocked: "阻塞",
  done: "已完成",
  cancelled: "已取消",
};

const CLIENT_MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
const CLIENT_MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const CLIENT_MAX_BUNDLE_BYTES = 64 * 1024 * 1024;
const CLIENT_MAX_BUNDLE_FILE_BYTES = 32 * 1024 * 1024;

const CLIENT_IGNORED_DIRS = new Set([
  ".git",
  ".svn",
  ".hg",
  ".idea",
  ".vscode",
  `${"node"}_modules`,
  "__macosx",
  "__pycache__",
  ".pytest_cache",
  ".venv",
  "venv",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".cache",
  "target",
  "coverage",
  ".turbo",
]);

const CLIENT_DOC_EXTS = new Set([
  ".pdf",
  ".md",
  ".markdown",
  ".mdx",
  ".txt",
  ".rst",
  ".adoc",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".csv",
  ".tsv",
  ".html",
  ".htm",
  ".xml",
  ".docx",
  ".pptx",
  ".xlsx",
  ".epub",
  ".rtf",
]);

const CLIENT_CODE_EXTS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".jsx",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".swift",
  ".c",
  ".cc",
  ".cpp",
  ".h",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".bash",
  ".zsh",
  ".sql",
  ".css",
  ".scss",
  ".vue",
  ".svelte",
  ".proto",
  ".graphql",
  ".tf",
]);

const DEFAULT_PLAIN_TEXT_EXTS = new Set([
  ".md",
  ".markdown",
  ".mdx",
  ".txt",
  ".rst",
  ".adoc",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".csv",
  ".tsv",
  ".html",
  ".htm",
  ".xml",
  ".sql",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".jsx",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".swift",
  ".c",
  ".cc",
  ".cpp",
  ".h",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".bash",
  ".zsh",
  ".css",
  ".scss",
  ".vue",
  ".svelte",
  ".proto",
  ".graphql",
  ".tf",
  ".ini",
  ".conf",
  ".log",
]);

function isPlainTextExt(ext, overview) {
  const norm = String(ext || "").toLowerCase();
  if (!norm) return false;
  if (Array.isArray(overview?.textExtensions) && overview.textExtensions.length > 0) {
    return overview.textExtensions.includes(norm);
  }
  return DEFAULT_PLAIN_TEXT_EXTS.has(norm);
}

function isSupportedClientExt(ext, includeCode) {
  const norm = String(ext || "").toLowerCase();
  if (!norm) return false;
  if (CLIENT_DOC_EXTS.has(norm)) return true;
  if (includeCode && CLIENT_CODE_EXTS.has(norm)) return true;
  return false;
}

function hasIgnoredPathSegment(relPath) {
  const parts = String(relPath || "")
    .replace(/\\/gu, "/")
    .split("/")
    .filter(Boolean);
  if (parts.length === 0) return true;
  const fileName = parts[parts.length - 1];
  if (!fileName || fileName.startsWith(".")) return true;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const seg = parts[i];
    if (seg.startsWith(".") || CLIENT_IGNORED_DIRS.has(seg.toLowerCase())) {
      return true;
    }
  }
  return false;
}

function isArchiveFilename(name) {
  return /\.(?:zip|tar\.gz|tgz|tar)$/iu.test(String(name || ""));
}

function folderKindLabel(kind) {
  if (kind === "archive") return "压缩包";
  if (kind === "uploaded_bundle") return "上传文件夹";
  return "本机目录";
}

function readAllDirectoryEntries(dirReader) {
  return new Promise((resolve) => {
    const out = [];
    const readBatch = () => {
      dirReader.readEntries(
        (entries) => {
          if (!entries || entries.length === 0) {
            resolve(out);
          } else {
            out.push(...entries);
            readBatch();
          }
        },
        () => resolve(out),
      );
    };
    readBatch();
  });
}

function readFileEntry(entry) {
  return new Promise((resolve) => {
    entry.file(
      (file) => resolve(file),
      () => resolve(null),
    );
  });
}

async function traverseEntry(entry, prefix, acc) {
  if (!entry || acc.length >= 600) return;
  if (entry.isFile) {
    const file = await readFileEntry(entry);
    if (file) {
      const relPath = prefix ? `${prefix}/${entry.name}` : entry.name;
      acc.push({ file, relPath });
    }
  } else if (entry.isDirectory) {
    const lowerDir = String(entry.name || "").toLowerCase();
    if (entry.name.startsWith(".") || CLIENT_IGNORED_DIRS.has(lowerDir)) return;
    const reader = entry.createReader();
    const children = await readAllDirectoryEntries(reader);
    const nextPrefix = prefix ? `${prefix}/${entry.name}` : entry.name;
    for (const child of children) {
      await traverseEntry(child, nextPrefix, acc);
      if (acc.length >= 600) break;
    }
  }
}

async function collectDroppedItems(dataTransfer) {
  const items = [...(dataTransfer?.items || [])];
  const entries = items
    .map((it) => (typeof it.webkitGetAsEntry === "function" ? it.webkitGetAsEntry() : null))
    .filter(Boolean);
  if (entries.length > 0 && entries.some((e) => e.isDirectory)) {
    const acc = [];
    const rootDir = entries.find((e) => e.isDirectory);
    for (const entry of entries) {
      await traverseEntry(entry, "", acc);
    }
    return { kind: "folder", folderName: rootDir?.name || "Folder", files: acc };
  }
  const files = [...(dataTransfer?.files || [])];
  if (files.length === 1 && isArchiveFilename(files[0].name)) {
    return { kind: "archive", file: files[0] };
  }
  return {
    kind: "folder",
    folderName: files[0]?.webkitRelativePath?.split("/")?.[0] || "Uploaded Files",
    files: files.map((file) => ({ file, relPath: file.webkitRelativePath || file.name })),
  };
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

function readFileAsText(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Failed to read file"));
    reader.readAsText(file, "utf-8");
  });
}

function downloadJsonFile(filename, data) {
  const jsonText = `${JSON.stringify(data, null, 2)}\n`;
  try {
    const blob = new Blob([jsonText], { type: "application/json;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return true;
  } catch {
    return false;
  }
}

function extBadgeClass(ext, sourceType) {
  if (sourceType === "dir_ref") return "ekb-ext-badge ekb-ext-moc";
  const e = String(ext || "").toLowerCase();
  if (e === ".pdf") return "ekb-ext-badge ekb-ext-pdf";
  if (e === ".md" || e === ".markdown" || sourceType === "note") return "ekb-ext-badge ekb-ext-md";
  return "ekb-ext-badge";
}

function statusPillClass(status) {
  if (status === "embedded") return "ekb-pill ekb-pill-indigo";
  if (status === "stale") return "ekb-pill ekb-pill-amber";
  if (status === "missing") return "ekb-pill ekb-pill-red";
  return "ekb-pill ekb-pill-teal";
}

function scopeLabel(scope, t) {
  if (scope === "global") return t("scope.global");
  if (scope === "room") return t("scope.room");
  return t("scope.shared");
}

export async function mount(root, api) {
  const invoke = (method, params) =>
    api.backend.invoke(method, params === undefined ? undefined : cleanJson(params));

  const getOpenThread = () =>
    resolveOpenThread({ api, invoke, canOpenHostSession: state.overview?.canOpenHostSession === true });

  const state = {
    locale: api.locale || "zh-CN",
    colorScheme: api.colorScheme === "dark" ? "dark" : "light",
    hostTarget: api.hostTarget || "desktop",
    tab: "kbs", // kbs | rooms | hitTest | models | mcp
    overview: null,
    selectedKbId: null,
    docs: [],
    docQuery: "",
    docExtFilter: "",
    docStatusFilter: "", // "" | moc | attention | chunked | embedded
    selectedRoomId: "",
    manualRoomId: "",
    roomSnippetTab: "codex",
    mcpSnippetTab: "codex",
    error: null,
    toast: null,
    busy: false,

    // New / edit KB inline form & JSON backup import
    showNewKbForm: false,
    editingKbId: null,
    importKbJsonOpen: false,
    importKbJsonTarget: "current", // current | new
    importKbJsonText: "",

    // Doc Detail Drawer
    detailDoc: null,
    detailEditDraft: null,
    detailIndexMd: "",
    detailIndexPath: "",
    detailRevisions: [],
    detailRelated: null,
    detailSubtab: "edit", // edit | related | revisions | markdown | segments
    detailExcerpt: null,

    // Import & Session Assist Drawer
    importOpen: false,
    importMode: "quick", // quick | folder | assist
    folderDraft: {
      kbId: "",
      sourceMode: "local_dir", // local_dir | archive | uploaded_bundle
      dirPath: "",
      name: "",
      includeCode: false,
      autoMoc: true,
      tagsText: "",
      archiveFileName: "",
      archiveBase64: "",
      bundleFolderName: "",
      bundleRawFiles: [], // [{ file, relPath }]
      bundleSourceItems: [], // original unfiltered items for live includeCode re-filter
      preview: null,
      busy: false,
      lastResult: null,
    },
    quickDraft: {
      kbId: "",
      sourceType: "file_ref",
      filePath: "",
      vaultRelPath: "",
      ext: "",
      title: "",
      summary: "",
      outlineText: "",
      problemsText: "",
      tagsText: "",
      notes: "",
      resolveGapId: "",
      resolveGapQuery: "",
    },
    assistFiles: [],
    assistHarnessId: "",
    assistPrompt: "",
    assistFollowUp: "",
    assistResolveGapId: "",
    assistResolveGapQuery: "",
    assistJob: null,
    assistDraftEntries: [],
    assistNote: "",

    // Hit Test
    hitScopeType: "all", // all | room | kb
    hitScopeId: "",
    hitMode: "auto",
    hitTopK: 6,
    hitUseRerank: true,
    hitIncludeGroupMemory: true,
    hitIncludeTaskBoard: true,
    hitQuery: "",
    hitIntent: "",
    hitTagsText: "",
    hitExt: "",
    hitMinScore: "0.05",
    hitRecordGaps: true,
    hitResult: null,
    hitShowMcpPreview: false,

    // Group Shared Memory Nav Card Sync
    navSyncRoomId: "",
    navSyncLoading: false,
    navSyncLiveAvailable: false,
    navSyncVersion: 0,
    navSyncPreview: null,

    // Promote from Group Memory Drawer
    memoryDrawerOpen: false,
    memoryLoading: false,
    memoryLibraries: [],
    memoryEntries: [],
    memoryScopeFilter: "",
    memoryKindFilter: "",
    memoryOnlyCandidates: true,
    memorySearch: "",
    memorySelectedKeys: [],
    memoryPromoteKbId: "",
    memoryPromoteTitle: "",
    memoryPromoteTags: "",

    // Promote from Group Task Board Drawer
    taskDrawerOpen: false,
    taskDrawerTab: "deliverables", // deliverables | staging
    taskLoading: false,
    taskBoardRooms: [],
    taskDeliverables: [],
    taskRoomFilter: "",
    taskStatusFilter: "deliverable",
    taskOnlyUnpromoted: true,
    taskSearch: "",
    taskSelectedKeys: [],
    taskPromoteKbId: "",
    taskPromoteTags: "",
    taskIncludeSummary: true,

    // Task Board Ephemeral Staging Workspace (Sub-tab inside Task Board Drawer)
    stagingLoading: false,
    stagingRooms: [],
    stagingItems: [],
    stagingDir: "",
    stagingSummary: { fileCount: 0, totalBytes: 0, roomCount: 0 },
    stagingRoomFilter: "",
    stagingSearch: "",
    stagingSelectedIds: [],
    stagingPromoteKbId: "",
    stagingPromoteTags: "",
    stagingRemoveAfterPromote: false,
    stagingNewOpen: false,
    stagingNewDraft: {
      roomId: "",
      taskShortId: "",
      fileName: "",
      title: "",
      content: "",
      notes: "",
    },

    // Model Form
    modelDraft: {
      id: "",
      kind: "embedding",
      name: "",
      provider: "ollama",
      baseUrl: "http://127.0.0.1:11434/v1",
      apiKey: "",
      modelName: "bge-m3",
      isDefault: true,
    },
  };

  let disposed = false;
  let toastTimer = null;
  let assistPollTimer = null;
  let hostRefreshTimer = null;

  const t = (key) => createTranslator(state.locale)(key);

  function syncHostAttributes() {
    const scheme = state.colorScheme === "dark" ? "dark" : "light";
    try {
      if (root instanceof HTMLElement) {
        root.setAttribute("data-color-scheme", scheme);
        root.setAttribute("data-host-target", state.hostTarget);
        root.style.colorScheme = scheme;
      } else if (root?.host instanceof HTMLElement) {
        root.host.setAttribute("data-color-scheme", scheme);
        root.host.setAttribute("data-host-target", state.hostTarget);
        root.host.style.colorScheme = scheme;
      }
    } catch {
      // ignore read-only host containers
    }
  }

  function scheduleSilentHostRefresh() {
    if (disposed) return;
    if (hostRefreshTimer) clearTimeout(hostRefreshTimer);
    hostRefreshTimer = setTimeout(() => {
      hostRefreshTimer = null;
      if (!disposed) void refreshOverview({ reloadDocs: false });
    }, 180);
  }

  function showToast(msg) {
    if (disposed) return;
    state.toast = msg;
    const el = root.querySelector("[data-ekb-toast]");
    if (el) {
      el.textContent = msg;
      el.hidden = false;
    }
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (disposed) return;
      state.toast = null;
      const cur = root.querySelector("[data-ekb-toast]");
      if (cur) cur.hidden = true;
    }, 2600);
  }

  function setError(err) {
    state.error = err ? (err instanceof Error ? err.message : String(err)) : null;
    render();
  }

  function stopAssistPolling() {
    if (assistPollTimer) {
      clearTimeout(assistPollTimer);
      assistPollTimer = null;
    }
  }

  async function refreshOverview({ reloadDocs = true } = {}) {
    try {
      const ov = await invoke("overview.get");
      if (disposed) return;
      state.overview = ov;
      if (!state.selectedKbId || !ov.kbs.some((k) => k.id === state.selectedKbId)) {
        state.selectedKbId = ov.kbs[0]?.id || null;
      }
      if (!state.quickDraft.kbId && state.selectedKbId) {
        state.quickDraft.kbId = state.selectedKbId;
      }
      if (!state.selectedRoomId && !state.manualRoomId.trim() && ov.rooms?.length) {
        state.selectedRoomId = ov.rooms[0].roomId;
      }
      if (!state.assistHarnessId && ov.assist?.defaultHarnessId) {
        state.assistHarnessId = ov.assist.defaultHarnessId;
      }
      if (reloadDocs && state.selectedKbId) {
        await loadDocs(state.selectedKbId);
      } else {
        render();
      }
    } catch (err) {
      setError(err);
    }
  }

  async function loadDocs(kbId) {
    if (!kbId) {
      state.docs = [];
      render();
      return;
    }
    try {
      const res = await invoke("doc.list", {
        kbId,
        query: state.docQuery,
        ext: state.docExtFilter,
      });
      if (disposed) return;
      state.docs = res.documents || [];
      render();
    } catch (err) {
      setError(err);
    }
  }

  async function openDetailDrawer(docId, subtab = "edit") {
    try {
      const res = await invoke("doc.get", { docId });
      if (disposed) return;
      state.detailDoc = res.document;
      state.detailEditDraft = null;
      state.detailIndexMd = res.indexMarkdown || "";
      state.detailIndexPath = res.indexFilePath || "";
      state.detailRevisions = res.revisions || [];
      state.detailRelated = res.related || null;
      state.detailSubtab = subtab;
      state.detailExcerpt = null;
      render();
    } catch (err) {
      setError(err);
    }
  }

  function syncQuickDraftFromDom() {
    const form = root.querySelector("form[data-form='create-doc-quick']");
    if (!form) return;
    const getVal = (name, fallback) => {
      const el = form.elements?.namedItem?.(name);
      return el && "value" in el ? String(el.value) : fallback;
    };
    state.quickDraft = {
      ...state.quickDraft,
      kbId: getVal("kbId", state.quickDraft.kbId),
      sourceType: getVal("sourceType", state.quickDraft.sourceType),
      filePath: getVal("filePath", state.quickDraft.filePath),
      title: getVal("title", state.quickDraft.title),
      summary: getVal("summary", state.quickDraft.summary),
      outlineText: getVal("outlineText", state.quickDraft.outlineText),
      problemsText: getVal("problemsText", state.quickDraft.problemsText),
      tagsText: getVal("tagsText", state.quickDraft.tagsText),
      notes: getVal("notes", state.quickDraft.notes),
    };
  }

  function syncDetailDraftFromDom() {
    const form = root.querySelector("form[data-form='update-doc']");
    if (!form || !state.detailDoc) return;
    const getVal = (name, fallback) => {
      const el = form.elements?.namedItem?.(name);
      return el && "value" in el ? String(el.value) : fallback;
    };
    const base = state.detailEditDraft || {
      title: state.detailDoc.title || "",
      filePath: state.detailDoc.filePath || "",
      summary: state.detailDoc.summary || "",
      outlineText: outlineToEditorText(state.detailDoc.outline),
      problemsText: (state.detailDoc.problems || []).map((p) => p.question).join("\n"),
      tagsText: (state.detailDoc.tags || []).join(", "),
      notes: state.detailDoc.notes || "",
    };
    state.detailEditDraft = {
      title: getVal("title", base.title),
      filePath: getVal("filePath", base.filePath),
      summary: getVal("summary", base.summary),
      outlineText: getVal("outlineText", base.outlineText),
      problemsText: getVal("problemsText", base.problemsText),
      tagsText: getVal("tagsText", base.tagsText),
      notes: getVal("notes", base.notes),
    };
  }

  function openImportForGap(gap, mode = "quick") {
    if (!gap) return;
    if (mode === "quick") {
      state.quickDraft = {
        ...state.quickDraft,
        kbId: state.selectedKbId || state.overview?.kbs?.[0]?.id || "",
        sourceType: "note",
        title: gap.query,
        problemsText: gap.query,
        resolveGapId: gap.id,
        resolveGapQuery: gap.query,
      };
    } else {
      state.assistResolveGapId = gap.id;
      state.assistResolveGapQuery = gap.query;
      state.assistPrompt = `群聊高频缺失问题：「${gap.query}」。请结合所选资料提取相关章节大纲与直接回答该问题的外脑索引卡。`;
    }
    openImportDrawer(mode);
  }

  function openImportDrawer(mode = "quick") {
    state.importOpen = true;
    state.importMode = mode;
    const defaultKb = state.selectedKbId || state.overview?.kbs?.[0]?.id || "";
    state.quickDraft.kbId = defaultKb;
    state.folderDraft.kbId = state.folderDraft.kbId || defaultKb;
    render();
    if (mode === "assist") {
      void invoke("assist.info", { forceRefresh: true })
        .then((info) => {
          if (disposed || !state.overview) return;
          state.overview.assist = info;
          if (!state.assistHarnessId && info.defaultHarnessId) {
            state.assistHarnessId = info.defaultHarnessId;
          }
          render();
        })
        .catch(() => {});
    }
  }

  async function loadMemoryEntries() {
    state.memoryLoading = true;
    render();
    try {
      const res = await invoke("memory.list", {
        scope: state.memoryScopeFilter || "",
        kind: state.memoryKindFilter || "",
        query: state.memorySearch || "",
        onlyCandidates: state.memoryOnlyCandidates,
        limit: 120,
      });
      if (disposed) return;
      state.memoryLibraries = res.libraries || [];
      state.memoryEntries = res.entries || [];
    } catch (err) {
      setError(err);
    } finally {
      state.memoryLoading = false;
      render();
    }
  }

  function openMemoryDrawer() {
    state.memoryDrawerOpen = true;
    state.memoryPromoteKbId = state.selectedKbId || state.overview?.kbs?.[0]?.id || "";
    state.memorySelectedKeys = [];
    state.memoryPromoteTitle = "";
    state.memoryPromoteTags = "";
    void loadMemoryEntries();
  }

  async function loadTaskDeliverables() {
    state.taskLoading = true;
    render();
    try {
      const res = await invoke("taskBoard.listDeliverables", {
        roomId: state.taskRoomFilter || "",
        statusFilter: state.taskStatusFilter || "deliverable",
        query: state.taskSearch || "",
        onlyUnpromoted: state.taskOnlyUnpromoted,
        limit: 100,
      });
      if (disposed) return;
      state.taskBoardRooms = res.rooms || [];
      state.taskDeliverables = res.tasks || [];
    } catch (err) {
      setError(err);
    } finally {
      state.taskLoading = false;
      render();
    }
  }

  async function loadTaskStagingItems() {
    state.stagingLoading = true;
    render();
    try {
      const res = await invoke("taskBoard.stagingList", {
        roomId: state.stagingRoomFilter || "",
        query: state.stagingSearch || "",
        limit: 120,
      });
      if (disposed) return;
      state.stagingRooms = res.rooms || [];
      state.stagingItems = res.items || [];
      state.stagingDir = res.stagingDir || res.stagingRootDir || "";
      state.stagingSummary = res.summary || { fileCount: 0, totalBytes: 0, roomCount: 0 };
      const existingIds = new Set(state.stagingItems.map((it) => it.docId));
      state.stagingSelectedIds = state.stagingSelectedIds.filter((id) => existingIds.has(id));
      if (!state.stagingNewDraft.roomId && (state.stagingRooms.length || state.overview?.rooms?.length)) {
        state.stagingNewDraft.roomId = state.stagingRooms[0]?.roomId || state.overview.rooms[0]?.roomId || "";
      }
    } catch (err) {
      setError(err);
    } finally {
      state.stagingLoading = false;
      render();
    }
  }

  function openTaskBoardDrawer(initialTab = "deliverables") {
    state.taskDrawerOpen = true;
    state.taskDrawerTab = initialTab === "staging" ? "staging" : "deliverables";
    const defaultKb = state.selectedKbId || state.overview?.kbs?.[0]?.id || "";
    state.taskPromoteKbId = defaultKb;
    state.stagingPromoteKbId = defaultKb;
    state.taskSelectedKeys = [];
    state.stagingSelectedIds = [];
    state.taskPromoteTags = "";
    state.stagingPromoteTags = "";
    state.stagingNewOpen = false;
    if (!state.stagingNewDraft.roomId && state.overview?.rooms?.length) {
      state.stagingNewDraft.roomId = state.overview.rooms[0].roomId;
    }
    if (state.taskDrawerTab === "staging") {
      void loadTaskStagingItems();
    } else {
      void loadTaskDeliverables();
    }
  }

  async function loadNavCardPreview(roomId, { remove = false } = {}) {
    if (!roomId) return;
    state.navSyncRoomId = roomId;
    state.navSyncLoading = true;
    render();
    try {
      const mem = await readGroupSharedMemory(roomId);
      const preview = await invoke("room.previewNavCard", {
        roomId,
        currentContent: mem.content,
        limit: mem.maxBytes,
        locale: state.locale,
        remove,
      });
      if (disposed) return;
      state.navSyncLiveAvailable = mem.liveAvailable;
      state.navSyncVersion = mem.version;
      state.navSyncPreview = preview;
    } catch (err) {
      setError(err);
    } finally {
      state.navSyncLoading = false;
      render();
    }
  }

  async function applyNavCardSync(roomId, { remove = false } = {}) {
    if (!roomId) return;
    state.navSyncLoading = true;
    render();
    try {
      const mem = await readGroupSharedMemory(roomId);
      const preview = await invoke("room.previewNavCard", {
        roomId,
        currentContent: mem.content,
        limit: mem.maxBytes,
        locale: state.locale,
        remove,
      });
      state.navSyncRoomId = roomId;
      state.navSyncLiveAvailable = mem.liveAvailable;
      state.navSyncVersion = mem.version;
      state.navSyncPreview = preview;
      if (!preview.ok) {
        setError(preview.message || "无法写入群共享记忆");
        return;
      }
      if (!mem.liveAvailable) {
        await copyToClipboard(preview.sectionPreview || preview.next || "");
        showToast("当前宿主不支持直写群共享记忆，已复制导航卡段落");
        return;
      }
      const updated = await writeGroupSharedMemory(roomId, {
        content: preview.next,
        expectedVersion: mem.version,
      });
      const freshPreview = await invoke("room.previewNavCard", {
        roomId,
        currentContent: updated?.content ?? preview.next,
        limit: mem.maxBytes,
        locale: state.locale,
        remove: false,
      });
      if (disposed) return;
      state.navSyncVersion = Number(updated?.version ?? mem.version + 1);
      state.navSyncPreview = freshPreview;
      const preservedTargets = [
        preview.hasGroupMemorySection ? "group-memory" : "",
        preview.hasTaskBoardSection ? "group-task-board" : "",
      ].filter(Boolean);
      showToast(
        remove
          ? "已从群共享记忆撤回外脑导航卡（其他段落不受影响）"
          : preservedTargets.length > 0
            ? `已同步外脑导航卡到群共享记忆（完整保留 ${preservedTargets.join(" 与 ")} 段落）`
            : "已同步外脑导航卡到群共享记忆",
      );
    } catch (err) {
      setError(err);
    } finally {
      state.navSyncLoading = false;
      render();
    }
  }

  async function previewLocalFolderDraft() {
    const dirPath = String(state.folderDraft.dirPath || "").trim();
    if (!dirPath) {
      setError("请先输入本机文件夹路径");
      return;
    }
    state.folderDraft.busy = true;
    state.folderDraft.lastResult = null;
    render();
    try {
      const res = await invoke("folder.previewLocal", {
        dirPath,
        includeCode: state.folderDraft.includeCode,
      });
      if (disposed) return;
      state.folderDraft.sourceMode = "local_dir";
      state.folderDraft.name = state.folderDraft.name || res.folderName || "";
      state.folderDraft.preview = {
        kind: "local_dir",
        suggestedName: res.folderName || "Folder",
        fileCount: res.fileCount,
        totalBytes: res.totalBytes,
        extCounts: res.extCounts || {},
        ignoredCount: res.ignoredCount || 0,
        files: (res.files || []).map((f) => ({ ...f, _selected: true })),
      };
      showToast(`扫描到 ${res.fileCount} 份知识文件${res.ignoredCount ? `（自动跳过 ${res.ignoredCount} 个系统/忽略项）` : ""}`);
    } catch (err) {
      setError(err);
    } finally {
      state.folderDraft.busy = false;
      render();
    }
  }

  async function previewArchiveFileDraft(file) {
    if (!file) return;
    if (file.size > CLIENT_MAX_ARCHIVE_BYTES) {
      setError(`压缩包体积 ${formatBytes(file.size)} 超过上限（64 MiB），请拆分后导入或改用本机目录挂载`);
      return;
    }
    state.folderDraft.busy = true;
    state.folderDraft.lastResult = null;
    render();
    try {
      const base64Data = await readFileAsBase64(file);
      const res = await invoke("archive.preview", {
        fileName: file.name,
        base64Data,
        includeCode: state.folderDraft.includeCode,
      });
      if (disposed) return;
      state.folderDraft.sourceMode = "archive";
      state.folderDraft.archiveFileName = file.name;
      state.folderDraft.archiveBase64 = base64Data;
      state.folderDraft.bundleRawFiles = [];
      state.folderDraft.bundleSourceItems = [];
      state.folderDraft.name = res.suggestedName || file.name;
      state.folderDraft.preview = {
        kind: "archive",
        format: res.format,
        suggestedName: res.suggestedName,
        fileCount: res.fileCount,
        totalBytes: res.totalBytes,
        extCounts: res.extCounts || {},
        ignoredCount: (res.ignoredCount || 0) + (res.unsupportedCount || 0),
        files: (res.files || []).map((f) => ({ ...f, _selected: true })),
      };
      showToast(`压缩包解析成功：包含 ${res.fileCount} 份可导入文件`);
    } catch (err) {
      setError(err);
    } finally {
      state.folderDraft.busy = false;
      render();
    }
  }

  function previewBrowserFolderBundle(rawItems, folderName) {
    const extCounts = {};
    let totalBytes = 0;
    const files = [];
    let ignoredCount = 0;
    const includeCode = Boolean(state.folderDraft.includeCode);
    for (const item of rawItems || []) {
      const f = item.file;
      const relPath = String(item.relPath || f?.webkitRelativePath || f?.name || "").replace(/\\/gu, "/");
      const base = relPath.split("/").pop() || "";
      if (!base || hasIgnoredPathSegment(relPath)) {
        ignoredCount += 1;
        continue;
      }
      const dotIdx = base.lastIndexOf(".");
      const ext = dotIdx >= 0 ? base.slice(dotIdx).toLowerCase() : "";
      if (!isSupportedClientExt(ext, includeCode)) {
        ignoredCount += 1;
        continue;
      }
      const size = Number(f?.size || 0);
      totalBytes += size;
      extCounts[ext || "(none)"] = (extCounts[ext || "(none)"] || 0) + 1;
      files.push({
        relPath,
        fileName: base,
        ext,
        size,
        isPlainText: isPlainTextExt(ext, state.overview),
        _selected: true,
        _fileObj: f,
      });
    }
    state.folderDraft.sourceMode = "uploaded_bundle";
    state.folderDraft.archiveBase64 = "";
    state.folderDraft.archiveFileName = "";
    state.folderDraft.bundleFolderName = folderName || "Uploaded Folder";
    state.folderDraft.bundleSourceItems = rawItems || [];
    state.folderDraft.bundleRawFiles = files;
    state.folderDraft.name = state.folderDraft.name || folderName || "Uploaded Folder";
    state.folderDraft.lastResult = null;
    state.folderDraft.preview = {
      kind: "uploaded_bundle",
      suggestedName: folderName || "Uploaded Folder",
      fileCount: files.length,
      totalBytes,
      extCounts,
      ignoredCount,
      files,
    };
    showToast(
      `已读取文件夹「${state.folderDraft.bundleFolderName}」共 ${files.length} 份可导入文件${ignoredCount ? `（跳过 ${ignoredCount} 项）` : ""}`,
    );
    render();
  }

  async function commitFolderImportDraft() {
    const d = state.folderDraft;
    const kbId = d.kbId || state.selectedKbId || state.overview?.kbs?.[0]?.id;
    if (!kbId) {
      setError("请先选择目标知识库");
      return;
    }
    const selectedFiles = (d.preview?.files || []).filter((f) => f._selected);
    if (!selectedFiles.length) {
      setError("请至少勾选 1 份文件后再导入");
      return;
    }
    const tags = String(d.tagsText || "")
      .split(/[,，]/u)
      .map((s) => s.trim())
      .filter(Boolean);
    const autoEmbed = Boolean(state.overview?.defaultEmbedding);

    d.busy = true;
    render();
    try {
      let res;
      if (d.sourceMode === "local_dir") {
        const allSelected = selectedFiles.length === (d.preview?.files?.length || 0);
        res = await invoke("folder.importLocal", {
          kbId,
          dirPath: d.dirPath,
          name: d.name,
          includeCode: d.includeCode,
          autoMoc: d.autoMoc,
          tags,
          selectedRelPaths: allSelected ? null : selectedFiles.map((f) => f.relPath),
          autoEmbed,
        });
      } else if (d.sourceMode === "archive") {
        res = await invoke("archive.import", {
          kbId,
          fileName: d.archiveFileName,
          base64Data: d.archiveBase64,
          name: d.name,
          includeCode: d.includeCode,
          autoMoc: d.autoMoc,
          tags,
          selectedRelPaths: selectedFiles.map((f) => f.relPath),
          autoEmbed,
        });
      } else {
        let totalBundleBytes = 0;
        for (const f of selectedFiles) {
          const sz = Number(f.size || f._fileObj?.size || 0);
          if (sz > CLIENT_MAX_BUNDLE_FILE_BYTES) {
            throw new Error(`文件 ${f.relPath}（${formatBytes(sz)}）超过单文件 32 MiB 上限，请取消勾选或改用本机目录挂载`);
          }
          totalBundleBytes += sz;
        }
        if (totalBundleBytes > CLIENT_MAX_BUNDLE_BYTES) {
          throw new Error(
            `已选文件总大小 ${formatBytes(totalBundleBytes)} 超过单次上传上限（64 MiB），请减少勾选或改用本机目录挂载`,
          );
        }
        const payloadFiles = [];
        for (const f of selectedFiles) {
          if (!f._fileObj) continue;
          const base64Data = await readFileAsBase64(f._fileObj);
          payloadFiles.push({ relPath: f.relPath, fileName: f.fileName, base64Data });
        }
        res = await invoke("folder.importBundle", {
          kbId,
          folderName: d.name || d.bundleFolderName || "Folder",
          files: payloadFiles,
          includeCode: d.includeCode,
          autoMoc: d.autoMoc,
          tags,
          autoEmbed,
        });
      }
      if (disposed) return;
      d.lastResult = res;
      d.archiveBase64 = "";
      d.bundleRawFiles = [];
      d.bundleSourceItems = [];
      d.preview = null;
      state.selectedKbId = kbId;
      await refreshOverview();
      showToast(`导入完成：${res.summary || `新增 ${res.createdCount} 条索引`}`);
    } catch (err) {
      setError(err);
    } finally {
      d.busy = false;
      render();
    }
  }

  function scheduleAssistPoll(jobId) {
    stopAssistPolling();
    assistPollTimer = setTimeout(async () => {
      if (disposed || !state.assistJob || state.assistJob.jobId !== jobId) return;
      try {
        const updated = await invoke("assist.poll", { jobId });
        if (disposed) return;
        state.assistJob = updated;
        if (updated.state === "running") {
          render();
          scheduleAssistPoll(jobId);
        } else if (updated.state === "completed") {
          state.assistNote = updated.result?.assistantNote || "";
          state.assistDraftEntries = (updated.result?.entries || []).map((e) => ({
            ...e,
            _selected: true,
            outlineText: outlineToEditorText(e.outline),
            problemsText: (e.problems || []).join("\n"),
            tagsText: (e.tags || []).join(", "),
          }));
          showToast(`会话协助完成，生成 ${state.assistDraftEntries.length} 张索引草案`);
          render();
        } else {
          render();
        }
      } catch (err) {
        state.assistJob = { ...(state.assistJob || {}), state: "error", error: String(err.message || err) };
        render();
      }
    }, 1400);
  }

  // -------------------- Rendering Helpers --------------------

  function renderAssistQuestions(job) {
    const questions = (job.pendingQuestions || []).filter((q) => q.prompt);
    return `
      <div data-assist-needs-input>
        <div>${escapeHtml(t("assist.needsInput"))}</div>
        ${questions
          .map(
            (q) =>
              `<div class="ekb-hint">• ${escapeHtml(q.prompt)}${q.options?.length ? `（${escapeHtml(q.options.join(" / "))}）` : ""}</div>`,
          )
          .join("")}
      </div>`;
  }

  function renderTopBar() {
    const ov = state.overview;
    const isHybrid = ov?.mode === "hybrid";
    const mcpRunning = Boolean(ov?.mcp?.running);
    return `
      <header class="ekb-topbar">
        <div class="ekb-brand">
          <div class="ekb-brand-row">
            <h1 class="ekb-title">${escapeHtml(t("app.title"))}</h1>
            <span class="ekb-pill ${isHybrid ? "ekb-pill-indigo" : "ekb-pill-teal"}" data-ekb-mode-pill>
              <span class="ekb-dot"></span>
              ${
                isHybrid
                  ? `${escapeHtml(t("mode.hybrid"))} · ${escapeHtml(ov.defaultEmbedding?.modelName || "")}`
                  : escapeHtml(t("mode.indexOnly"))
              }
            </span>
            <span class="ekb-pill ${mcpRunning ? "ekb-pill-green" : "ekb-pill-amber"}" data-ekb-mcp-pill>
              <span class="ekb-dot"></span>
              MCP ${mcpRunning ? `:${ov.mcp.port}` : "已停止"}
            </span>
          </div>
          <p class="ekb-subtitle">${escapeHtml(t("app.subtitle"))}</p>
        </div>
        <div class="ekb-actions">
          <button type="button" class="ekb-btn ekb-btn-primary" data-action="open-import-quick">+ 新建索引</button>
          <button type="button" class="ekb-btn" data-action="open-import-folder">📁 文件夹 / 压缩包</button>
          <button type="button" class="ekb-btn ekb-btn-indigo" data-action="open-import-assist">✦ ${escapeHtml(t("btn.assist"))}</button>
          ${
            ov?.memoryBridge?.available
              ? `<button type="button" class="ekb-btn" data-action="open-memory-drawer" title="从同机 group-memory 增强记忆库一键沉淀为外脑长期索引卡">🧠 ${escapeHtml(t("btn.promoteMemory"))} <span class="ekb-tab-count">${ov.memoryBridge.promoteCandidateCount}</span></button>`
              : ""
          }
          ${
            ov?.taskBoardBridge?.available
              ? `<button type="button" class="ekb-btn" data-action="open-taskboard-drawer" title="从同机 group-task-board 任务看板沉淀已完成交付产物，或管理临时协作暂存区">📋 ${escapeHtml(t("btn.promoteTaskBoard"))} <span class="ekb-tab-count">${ov.taskBoardBridge.pendingDeliverableCount}</span>${ov.taskBoardBridge.stagingFileCount > 0 ? `<span class="ekb-tab-count ekb-tab-count-amber" title="临时协作暂存稿数量">🧪 ${ov.taskBoardBridge.stagingFileCount}</span>` : ""}</button>`
              : ""
          }
          <button type="button" class="ekb-btn" data-action="refresh">${escapeHtml(t("btn.refresh"))}</button>
        </div>
      </header>
    `;
  }

  function renderNavTabs() {
    const ov = state.overview;
    const openGapCount = ov?.summary?.openGapCount ?? 0;
    const items = [
      { id: "kbs", label: t("tab.kbs"), count: ov?.summary?.docCount ?? 0, amber: false },
      { id: "rooms", label: t("tab.rooms"), count: ov?.summary?.roomCount ?? 0, amber: false },
      { id: "hitTest", label: t("tab.hitTest"), count: openGapCount > 0 ? openGapCount : null, amber: true },
      { id: "models", label: t("tab.models"), count: ov?.models?.length ?? 0, amber: false },
      { id: "mcp", label: t("tab.mcp"), count: ov?.tools?.length ?? null, amber: false },
    ];
    return `
      <nav class="ekb-tabs" role="tablist">
        ${items
          .map(
            (it) => `
          <button type="button" role="tab" class="ekb-tab ${state.tab === it.id ? "active" : ""}" data-tab="${it.id}">
            ${escapeHtml(it.label)}
            ${it.count !== null ? `<span class="ekb-tab-count ${it.amber ? "ekb-tab-count-amber" : ""}">${it.count}</span>` : ""}
          </button>`,
          )
          .join("")}
      </nav>
    `;
  }

  function renderKbsTab() {
    const ov = state.overview;
    const kbs = ov?.kbs || [];
    const activeKb = kbs.find((k) => k.id === state.selectedKbId) || null;
    const hasEmbedding = Boolean(ov?.defaultEmbedding);

    return `
      <div class="ekb-grid-2">
        <aside class="ekb-card">
          <div class="ekb-card-header">
            <h2 class="ekb-card-title">知识库 (${kbs.length})</h2>
            <button type="button" class="ekb-btn ekb-btn-sm ekb-btn-primary" data-action="toggle-new-kb">+ 新建</button>
          </div>
          ${
            state.showNewKbForm
              ? `
            <form class="ekb-card" style="margin-bottom:10px;background:var(--ekb-surface-2)" data-form="create-kb">
              <div class="ekb-field">
                <label class="ekb-label">知识库名称</label>
                <input class="ekb-input" name="name" placeholder="例如：后端架构规范 / 产品资料外脑" required />
              </div>
              <div class="ekb-field">
                <label class="ekb-label">可见作用域</label>
                <select class="ekb-select" name="scope">
                  <option value="shared">自由共享（按群聊按需挂载）</option>
                  <option value="global">全局公共（所有群默认可见）</option>
                </select>
              </div>
              <div class="ekb-field">
                <label class="ekb-label">简介</label>
                <textarea class="ekb-textarea" name="description" rows="2" placeholder="说明该外脑存放什么资料、适合什么场景查阅"></textarea>
              </div>
              <div class="ekb-field">
                <label class="ekb-label">Agent 检索上下文（可选 · 随召回自动返回）</label>
                <textarea class="ekb-textarea" name="agentContext" rows="2" placeholder="例如：本库为生产环境架构规范，遇到冲突时以最新版本号为准"></textarea>
              </div>
              <label class="ekb-switch" style="margin-bottom:10px">
                <input type="checkbox" name="allowAgentWrite" checked />
                允许群聊 Agent 通过 MCP 反向新建/更新索引
              </label>
              <div class="ekb-row">
                <button type="submit" class="ekb-btn ekb-btn-sm ekb-btn-primary">创建</button>
                <button type="button" class="ekb-btn ekb-btn-sm" data-action="toggle-new-kb">取消</button>
              </div>
            </form>
          `
              : ""
          }
          <div class="ekb-kb-list">
            ${kbs
              .map(
                (kb) => `
              <div class="ekb-kb-item ${kb.id === state.selectedKbId ? "active" : ""}" data-select-kb="${escapeHtml(kb.id)}">
                <div class="ekb-kb-item-top">
                  <span class="ekb-kb-name">${escapeHtml(kb.name)}</span>
                  <span class="ekb-pill ekb-pill-muted">${escapeHtml(scopeLabel(kb.scope, t))}</span>
                </div>
                <div class="ekb-kb-meta">
                  <span>索引 ${kb.stats.docCount}</span>
                  ${kb.stats.embeddedCount > 0 ? `<span>向量 ${kb.stats.embeddedCount}</span>` : ""}
                  ${kb.stats.attentionCount > 0 ? `<span style="color:var(--ekb-amber)">待检查 ${kb.stats.attentionCount}</span>` : ""}
                  <span><code>/${escapeHtml(kb.slug)}</code></span>
                </div>
              </div>
            `,
              )
              .join("")}
          </div>
        </aside>

        <section class="ekb-card">
          ${
            !activeKb
              ? `<div class="ekb-empty">请先在左侧新建或选择一个知识库</div>`
              : `
            <div class="ekb-card-header">
              <div>
                <h2 class="ekb-card-title">${escapeHtml(activeKb.name)}
                  <span class="ekb-pill ekb-pill-muted" style="margin-left:6px">${escapeHtml(scopeLabel(activeKb.scope, t))}</span>
                  <span class="ekb-pill ${activeKb.allowAgentWrite ? "ekb-pill-teal" : "ekb-pill-muted"}">${activeKb.allowAgentWrite ? "Agent 可读写" : "Agent 只读"}</span>
                </h2>
                ${activeKb.description ? `<div class="ekb-hint" style="margin-top:3px">${escapeHtml(activeKb.description)}</div>` : ""}
              </div>
              <div class="ekb-row">
                <button type="button" class="ekb-btn ekb-btn-sm" data-action="toggle-edit-kb" data-kb-id="${escapeHtml(activeKb.id)}">${escapeHtml(t("btn.editKb"))}</button>
                <button type="button" class="ekb-btn ekb-btn-sm" data-action="check-health" data-kb-id="${escapeHtml(activeKb.id)}">${escapeHtml(t("btn.healthCheck"))}</button>
                ${
                  hasEmbedding
                    ? `<button type="button" class="ekb-btn ekb-btn-sm ekb-btn-indigo" data-action="embed-kb" data-kb-id="${escapeHtml(activeKb.id)}">${escapeHtml(t("btn.embedKb"))}</button>`
                    : ""
                }
                <button type="button" class="ekb-btn ekb-btn-sm" data-action="export-kb" data-kb-id="${escapeHtml(activeKb.id)}">${escapeHtml(t("btn.exportKb"))}</button>
                <button type="button" class="ekb-btn ekb-btn-sm" data-action="toggle-import-kb">${escapeHtml(t("btn.importKb"))}</button>
                <button type="button" class="ekb-btn ekb-btn-sm" data-action="copy-kb-mcp" data-kb-slug="${escapeHtml(activeKb.slug)}">复制单库 MCP</button>
                ${
                  kbs.length > 1
                    ? `<button type="button" class="ekb-btn ekb-btn-sm ekb-btn-danger" data-action="delete-kb" data-kb-id="${escapeHtml(activeKb.id)}">删除库</button>`
                    : ""
                }
              </div>
            </div>

            ${
              state.editingKbId === activeKb.id
                ? `
              <form class="ekb-inline-panel" data-form="update-kb">
                <input type="hidden" name="kbId" value="${escapeHtml(activeKb.id)}" />
                <div class="ekb-row">
                  <div class="ekb-field ekb-grow">
                    <label class="ekb-label">知识库名称</label>
                    <input class="ekb-input" name="name" value="${escapeHtml(activeKb.name)}" required />
                  </div>
                  <div class="ekb-field" style="min-width:170px">
                    <label class="ekb-label">可见作用域</label>
                    <select class="ekb-select" name="scope">
                      <option value="global" ${activeKb.scope === "global" ? "selected" : ""}>全局公共</option>
                      <option value="shared" ${activeKb.scope === "shared" ? "selected" : ""}>自由共享</option>
                      <option value="room" ${activeKb.scope === "room" ? "selected" : ""}>群专属</option>
                    </select>
                  </div>
                </div>
                <div class="ekb-field">
                  <label class="ekb-label">简介</label>
                  <input class="ekb-input" name="description" value="${escapeHtml(activeKb.description || "")}" />
                </div>
                <div class="ekb-field">
                  <label class="ekb-label">${escapeHtml(t("kb.agentContext"))}</label>
                  <textarea class="ekb-textarea" name="agentContext" rows="2" placeholder="说明本库领域边界、权威性、引用规范，会在每次 kb_search 结果顶部自动提供给 Agent">${escapeHtml(activeKb.agentContext || "")}</textarea>
                </div>
                <div class="ekb-row">
                  <div class="ekb-field" style="width:170px">
                    <label class="ekb-label">混合关键词权重 (0.05–0.95)</label>
                    <input class="ekb-input" type="number" step="0.05" min="0.05" max="0.95" name="keywordWeight" value="${activeKb.keywordWeight ?? 0.45}" />
                  </div>
                  <div class="ekb-field" style="width:170px">
                    <label class="ekb-label">默认最低分阈值 (0–0.9)</label>
                    <input class="ekb-input" type="number" step="0.01" min="0" max="0.9" name="defaultMinScore" value="${activeKb.defaultMinScore ?? 0.05}" />
                  </div>
                  <label class="ekb-switch" style="margin-top:12px">
                    <input type="checkbox" name="allowAgentWrite" ${activeKb.allowAgentWrite ? "checked" : ""} />
                    允许 Agent 通过 MCP 写入索引
                  </label>
                </div>
                <div class="ekb-row">
                  <button type="submit" class="ekb-btn ekb-btn-sm ekb-btn-primary">保存知识库设置</button>
                  <button type="button" class="ekb-btn ekb-btn-sm" data-action="toggle-edit-kb">取消</button>
                </div>
              </form>
            `
                : ""
            }

            ${
              state.importKbJsonOpen
                ? `
              <form class="ekb-inline-panel" data-form="import-kb-json">
                <div class="ekb-card-header" style="margin-bottom:8px">
                  <strong style="font-size:13px">导入知识库 JSON 备份（不含任何 API Key）</strong>
                  <button type="button" class="ekb-btn ekb-btn-sm" data-action="toggle-import-kb">收起</button>
                </div>
                <div class="ekb-row" style="margin-bottom:8px">
                  <select class="ekb-select" name="targetMode" style="width:auto">
                    <option value="current" ${state.importKbJsonTarget === "current" ? "selected" : ""}>合并导入到当前库（${escapeHtml(activeKb.name)}）</option>
                    <option value="new" ${state.importKbJsonTarget === "new" ? "selected" : ""}>创建为新知识库</option>
                  </select>
                  <label class="ekb-btn ekb-btn-sm" style="margin:0">
                    选择 .json 文件
                    <input type="file" accept=".json,application/json" style="display:none" data-import-json-file />
                  </label>
                  <label class="ekb-switch">
                    <input type="checkbox" name="dedupe" checked />
                    自动去重跳过相似条目
                  </label>
                </div>
                <div class="ekb-field">
                  <textarea class="ekb-textarea" name="jsonText" rows="4" data-import-json-text placeholder="粘贴导出的 codexhost-external-brain-kb-v1 JSON 内容，或点击上方选择 .json 文件...">${escapeHtml(state.importKbJsonText)}</textarea>
                </div>
                <div class="ekb-row">
                  <button type="submit" class="ekb-btn ekb-btn-sm ekb-btn-primary">开始导入备份</button>
                </div>
              </form>
            `
                : ""
            }

            ${
              activeKb.agentContext
                ? `
              <div class="ekb-context-box">
                <span class="ekb-context-label">Agent 上下文：</span>
                <span>${escapeHtml(activeKb.agentContext)}</span>
              </div>
            `
                : ""
            }

            ${(() => {
              const kbFolders = (ov?.folderSources || []).filter((s) => s.kbId === activeKb.id);
              if (kbFolders.length === 0) return "";
              return `
                <div class="ekb-folder-bar" data-folder-sources-bar>
                  <div class="ekb-folder-bar-head">
                    <span>📁 已挂载目录与资料包 (${kbFolders.length})</span>
                    <button type="button" class="ekb-btn ekb-btn-sm" data-action="open-import-folder">+ 添加目录 / 压缩包</button>
                  </div>
                  <div class="ekb-folder-list">
                    ${kbFolders
                      .map(
                        (src) => `
                      <div class="ekb-folder-item" data-folder-source="${escapeHtml(src.id)}">
                        <div class="ekb-folder-info">
                          <div class="ekb-row">
                            <span class="ekb-pill ${src.kind === "local_dir" ? "ekb-pill-teal" : src.kind === "archive" ? "ekb-pill-indigo" : "ekb-pill-amber"}">${escapeHtml(folderKindLabel(src.kind))}</span>
                            <strong>${escapeHtml(src.name)}</strong>
                            <span class="ekb-hint">${src.fileCount} 份文件${src.lastSyncSummary ? ` · ${escapeHtml(src.lastSyncSummary)}` : ""}</span>
                          </div>
                          <div class="ekb-doc-path" title="${escapeHtml(src.rootPath)}">${escapeHtml(src.rootPath)}</div>
                        </div>
                        <div class="ekb-row">
                          ${src.mocDocId ? `<button type="button" class="ekb-btn ekb-btn-sm" data-open-doc="${escapeHtml(src.mocDocId)}">打开目录图谱</button>` : ""}
                          ${src.kind === "local_dir" ? `<button type="button" class="ekb-btn ekb-btn-sm ekb-btn-primary" data-sync-folder="${escapeHtml(src.id)}">增量同步</button>` : ""}
                          <button type="button" class="ekb-btn ekb-btn-sm ekb-btn-danger" data-delete-folder="${escapeHtml(src.id)}">移除</button>
                        </div>
                      </div>
                    `,
                      )
                      .join("")}
                  </div>
                </div>
              `;
            })()}

            ${(() => {
              const presetExts = [".pdf", ".md", ".txt", ".json", ".yaml", ".ts", ".js", ".py"];
              const dynamicExts = new Set(presetExts);
              for (const d of state.docs) {
                if (d.ext) dynamicExts.add(String(d.ext).toLowerCase());
              }
              if (state.docExtFilter) dynamicExts.add(state.docExtFilter);
              const extOptions = [...dynamicExts].sort();
              const visibleDocs = state.docs.filter((doc) => {
                if (!state.docStatusFilter) return true;
                if (state.docStatusFilter === "moc") return doc.sourceType === "dir_ref";
                if (state.docStatusFilter === "attention") return doc.status === "missing" || doc.status === "stale";
                if (state.docStatusFilter === "chunked") return Number(doc.segmentCount || 0) > 1;
                if (state.docStatusFilter === "embedded") return doc.status === "embedded";
                return true;
              });
              const hasActiveFilter = Boolean(state.docQuery.trim() || state.docExtFilter || state.docStatusFilter);
              return `
            <div class="ekb-toolbar">
              <input class="ekb-input" data-doc-search placeholder="搜索当前库索引（标题、摘要、路径、关联问题、标签）... 按 / 快速聚焦" value="${escapeHtml(state.docQuery)}" />
              ${state.docQuery ? `<button type="button" class="ekb-btn ekb-btn-sm" data-action="clear-doc-search" title="清除搜索关键词">✕</button>` : ""}
              <select class="ekb-select" data-doc-ext>
                <option value="" ${!state.docExtFilter ? "selected" : ""}>全部后缀</option>
                ${extOptions
                  .map(
                    (ext) =>
                      `<option value="${escapeHtml(ext)}" ${state.docExtFilter === ext ? "selected" : ""}>${escapeHtml(ext.replace(/^\./u, "").toUpperCase())}</option>`,
                  )
                  .join("")}
              </select>
              <select class="ekb-select" data-doc-status-filter>
                <option value="" ${!state.docStatusFilter ? "selected" : ""}>全部状态</option>
                <option value="moc" ${state.docStatusFilter === "moc" ? "selected" : ""}>目录图谱 (MOC)</option>
                <option value="attention" ${state.docStatusFilter === "attention" ? "selected" : ""}>需关注 (缺失/变更)</option>
                <option value="chunked" ${state.docStatusFilter === "chunked" ? "selected" : ""}>已智能分段</option>
                <option value="embedded" ${state.docStatusFilter === "embedded" ? "selected" : ""}>已向量化</option>
              </select>
              <button type="button" class="ekb-btn ekb-btn-primary" data-action="open-import-quick">+ 新建索引</button>
            </div>

            ${
              visibleDocs.length === 0
                ? hasActiveFilter
                  ? `
              <div class="ekb-empty">
                <p style="margin:0 0 10px;font-weight:600;color:var(--ekb-text)">当前筛选条件下暂无匹配的索引卡</p>
                <p style="margin:0 0 14px;font-size:12.5px">已隐藏不符合搜索词或状态/后缀筛选的条目。</p>
                <div class="ekb-row" style="justify-content:center">
                  <button type="button" class="ekb-btn ekb-btn-sm ekb-btn-primary" data-action="reset-doc-filters">清空筛选条件</button>
                </div>
              </div>
            `
                  : `
              <div class="ekb-empty">
                <p style="margin:0 0 10px;font-weight:600;color:var(--ekb-text)">当前知识库还没有外脑索引卡</p>
                <p style="margin:0 0 14px;font-size:12.5px">无需配置向量模型，即可直接导入 PDF / Markdown / 本地目录并以索引形式新建保存；也可以用 CodexHost 会话协助阅读整理。</p>
                <div class="ekb-row" style="justify-content:center">
                  <button type="button" class="ekb-btn ekb-btn-primary" data-action="open-import-quick">+ 快速导入 / 新建索引</button>
                  <button type="button" class="ekb-btn ekb-btn-indigo" data-action="open-import-assist">✦ 使用会话协助导入</button>
                </div>
              </div>
            `
                : `
              <div class="ekb-doc-list">
                ${visibleDocs
                  .map(
                    (doc) => `
                  <article class="ekb-doc-card ${doc.enabled ? "" : "disabled"}">
                    <div class="ekb-doc-head">
                      <button type="button" class="ekb-doc-title-btn" data-open-doc="${escapeHtml(doc.id)}">
                        <span class="${extBadgeClass(doc.ext, doc.sourceType)}">${escapeHtml(doc.sourceType === "dir_ref" ? "MOC" : (doc.ext || doc.sourceType).replace(/^\./u, ""))}</span>
                        <span>${escapeHtml(doc.title)}</span>
                      </button>
                      <div class="ekb-row">
                        <span class="${statusPillClass(doc.status)}">${escapeHtml(t(`status.${doc.status}`))}</span>
                        <label class="ekb-switch" title="启用/停用该索引卡">
                          <input type="checkbox" data-toggle-doc="${escapeHtml(doc.id)}" ${doc.enabled ? "checked" : ""} />
                        </label>
                      </div>
                    </div>
                    ${doc.summary ? `<p class="ekb-doc-summary">${escapeHtml(doc.summary)}</p>` : ""}
                    ${doc.filePath ? `<div class="ekb-doc-path" title="${escapeHtml(doc.filePath)}">${escapeHtml(doc.sourceType === "vault_file" ? "[托管] " : "[引用] ")}${escapeHtml(doc.filePath)}</div>` : ""}
                    <div class="ekb-tags">
                      <span class="ekb-tag">${escapeHtml(doc.shortId)}</span>
                      <span class="ekb-tag">v${doc.version || 1}</span>
                      <span class="ekb-tag">关联问题 ${doc.problems.length}</span>
                      <span class="ekb-tag">大纲 ${doc.outline.length}</span>
                      ${doc.hitCount > 0 ? `<span class="ekb-tag">命中 ${doc.hitCount}</span>` : ""}
                      ${doc.links?.length > 0 ? `<span class="ekb-tag">互链 ${doc.links.length}</span>` : ""}
                      ${doc.segmentCount > 1 ? `<span class="ekb-tag">分段 ${doc.segmentCount}</span>` : ""}
                      ${doc.tags.map((tag) => `<span class="ekb-tag">#${escapeHtml(tag)}</span>`).join("")}
                    </div>
                    ${doc.lastFeedbackNote ? `<div class="ekb-feedback-note">最近反馈：${escapeHtml(doc.lastFeedbackNote)}</div>` : ""}
                    <div class="ekb-doc-foot">
                      <span>${doc.fileSize ? `${formatBytes(doc.fileSize)} · ` : ""}更新于 ${escapeHtml(formatRelativeTime(doc.updatedAt, state.locale))} · 创建者 ${escapeHtml(doc.createdBy)}</span>
                      <div class="ekb-row">
                        <button type="button" class="ekb-btn ekb-btn-sm" data-open-doc="${escapeHtml(doc.id)}">编辑索引</button>
                        <button type="button" class="ekb-btn ekb-btn-sm" data-open-doc-related="${escapeHtml(doc.id)}">图谱</button>
                        <button type="button" class="ekb-btn ekb-btn-sm" data-open-doc-md="${escapeHtml(doc.id)}">.index.md</button>
                        <button type="button" class="ekb-btn ekb-btn-sm" data-format-memory-rule="${escapeHtml(doc.id)}" title="提炼为单行红线规则，可直接发到群聊供 group-memory 捕获">提炼红线</button>
                        <button type="button" class="ekb-btn ekb-btn-sm ekb-btn-danger" data-delete-doc="${escapeHtml(doc.id)}">删除</button>
                      </div>
                    </div>
                  </article>
                `,
                  )
                  .join("")}
              </div>
            `
            }
              `;
            })()}
          `
          }
        </section>
      </div>
    `;
  }

  function renderRoomsTab() {
    const ov = state.overview;
    const rooms = ov?.rooms || [];
    const kbs = ov?.kbs || [];
    const selectedRoom = rooms.find((r) => r.roomId === state.selectedRoomId) || null;
    const effectiveRoomId = selectedRoom?.roomId || state.manualRoomId.trim().toLowerCase();
    const explicitBinding = effectiveRoomId ? ov?.roomBindingsByRoom?.[effectiveRoomId] : null;
    const mountedSet = new Set(
      selectedRoom
        ? selectedRoom.mountedKbIds
        : explicitBinding
          ? explicitBinding.mountedKbIds
          : kbs.filter((k) => k.scope === "global").map((k) => k.id),
    );
    const port = ov?.mcp?.port || ov?.settings?.mcpPort || 39745;
    const roomMcpUrl = effectiveRoomId
      ? `http://127.0.0.1:${port}/mcp/room/${encodeURIComponent(effectiveRoomId)}`
      : `http://127.0.0.1:${port}/mcp`;
    const snippets = buildMcpSnippets({
      url: ov?.mcp?.url || `http://127.0.0.1:${port}/mcp`,
      roomUrl: effectiveRoomId ? roomMcpUrl : "",
      stdioBridgePath: ov?.paths?.stdioBridgePath,
      hasToken: ov?.settings?.hasToken,
      roomId: effectiveRoomId,
      roomTitle: selectedRoom?.title || "",
      taskBoardAvailable: Boolean(ov?.taskBoardBridge?.available),
    });

    return `
      <div class="ekb-grid-2">
        <aside class="ekb-card">
          <div class="ekb-card-header">
            <h2 class="ekb-card-title">本机群聊 (${rooms.length})</h2>
          </div>
          ${
            rooms.length === 0
              ? `<div class="ekb-hint" style="margin-bottom:10px">暂未检测到本地 CodexHost 群聊房间，你也可以直接在下方输入 roomId 预先配置挂载。</div>`
              : `
            <div class="ekb-kb-list" style="margin-bottom:12px">
              ${rooms
                .map(
                  (r) => `
                <div class="ekb-kb-item ${r.roomId === state.selectedRoomId ? "active" : ""}" data-select-room="${escapeHtml(r.roomId)}">
                  <div class="ekb-kb-item-top">
                    <span class="ekb-kb-name">${escapeHtml(r.title)}</span>
                    <span class="ekb-pill ekb-pill-teal">${r.mountedKbIds.length} 库</span>
                  </div>
                  <div class="ekb-kb-meta">
                    <span>成员 ${r.members.length}</span>
                    <span><code>${escapeHtml(r.roomId.slice(0, 8))}</code></span>
                  </div>
                </div>
              `,
                )
                .join("")}
            </div>
          `
          }
          <div class="ekb-field">
            <label class="ekb-label">手动指定 Room ID（可选）</label>
            <div class="ekb-row">
              <input class="ekb-input ekb-grow" data-manual-room placeholder="粘贴群聊 UUID..." value="${escapeHtml(state.manualRoomId)}" />
              <button type="button" class="ekb-btn ekb-btn-sm" data-action="apply-manual-room">使用</button>
            </div>
          </div>
        </aside>

        <section class="ekb-card">
          <div class="ekb-card-header">
            <div>
              <h2 class="ekb-card-title">
                ${selectedRoom ? `群聊外脑挂载：${escapeHtml(selectedRoom.title)}` : effectiveRoomId ? `群聊挂载：${escapeHtml(effectiveRoomId)}` : "选择群聊以挂载外脑知识库"}
              </h2>
              ${
                selectedRoom?.members?.length
                  ? `<div class="ekb-hint">群成员：${selectedRoom.members.map((m) => `@${escapeHtml(m.handle)}`).join(" · ")}</div>`
                  : ""
              }
            </div>
          </div>

          ${
            !effectiveRoomId
              ? `<div class="ekb-empty">在左侧选择一个 CodexHost 群聊，或手动输入 Room ID，即可勾选该群要挂载的外脑知识库并获取单群一键 MCP 接入配置。</div>`
              : `
            <div class="ekb-field">
              <label class="ekb-label">勾选要挂载到当前群聊的知识库 <span class="ekb-hint">勾选即生效，群成员通过 MCP 实时可见</span></label>
              <div class="ekb-mount-grid">
                ${kbs
                  .map((kb) => {
                    const checked = mountedSet.has(kb.id);
                    return `
                    <label class="ekb-mount-tile ${checked ? "checked" : ""}">
                      <input type="checkbox" data-toggle-room-kb="${escapeHtml(kb.id)}" data-room-id="${escapeHtml(effectiveRoomId)}" ${checked ? "checked" : ""} />
                      <div>
                        <div style="font-weight:700">${escapeHtml(kb.name)}</div>
                        <div class="ekb-hint">${escapeHtml(scopeLabel(kb.scope, t))} · ${kb.stats.docCount} 条索引</div>
                      </div>
                    </label>
                  `;
                  })
                  .join("")}
              </div>
            </div>

            <div class="ekb-nav-sync-card" data-nav-sync-panel>
              <div class="ekb-card-header" style="margin-bottom:8px">
                <div>
                  <h3 class="ekb-card-title">📌 同步外脑导航卡到群共享记忆（与群记忆 / 任务看板零冲突共存）</h3>
                  <div class="ekb-hint">使用独立标记段 <code>&lt;!-- group-kb:... --&gt;</code>，自动保留群内手写笔记、<code>group-memory</code> 与 <code>group-task-board</code> 协议段落。</div>
                </div>
                <button type="button" class="ekb-btn ekb-btn-sm ekb-btn-primary" data-action="preview-nav-card" data-room-id="${escapeHtml(effectiveRoomId)}" ${state.navSyncLoading ? "disabled" : ""}>
                  ${state.navSyncLoading ? "检测中..." : "预览导航卡同步"}
                </button>
              </div>
              ${
                state.navSyncRoomId === effectiveRoomId && state.navSyncPreview
                  ? (() => {
                      const p = state.navSyncPreview;
                      const pct = Math.min(100, Math.round(((p.bytes || 0) / (p.limit || 4096)) * 100));
                      const fillClass = !p.ok && p.error === "full" ? "over" : pct > 82 ? "warn" : "";
                      return `
                        <div class="ekb-row" style="margin-bottom:6px">
                          ${
                            p.hasGroupMemorySection
                              ? `<span class="ekb-pill ekb-pill-green">✓ 检测到 group-memory 段落 · 安全保留互不覆盖</span>`
                              : `<span class="ekb-pill ekb-pill-muted">未检测到 group-memory 段落</span>`
                          }
                          ${
                            p.hasTaskBoardSection
                              ? `<span class="ekb-pill ekb-pill-green" data-taskboard-coexist-badge>✓ 检测到 group-task-board 协议段 · 安全保留互不覆盖</span>`
                              : ""
                          }
                          <span class="ekb-pill ${state.navSyncLiveAvailable ? "ekb-pill-teal" : "ekb-pill-amber"}">
                            ${state.navSyncLiveAvailable ? `实时连接群共享记忆 (v${state.navSyncVersion})` : "离线预览模式（可一键复制粘贴）"}
                          </span>
                          ${p.hasExistingKbSection ? `<span class="ekb-pill ekb-pill-indigo">已存在外脑导航卡</span>` : ""}
                          ${
                            p.compactLevel === "compact"
                              ? `<span class="ekb-pill ekb-pill-amber">已自动紧凑压缩适配 4 KiB</span>`
                              : p.compactLevel === "minimal"
                                ? `<span class="ekb-pill ekb-pill-amber">已启用极简模式适配 4 KiB</span>`
                                : ""
                          }
                        </div>
                        ${
                          !p.ok
                            ? `<div class="ekb-banner ekb-banner-error" style="margin-bottom:8px">${escapeHtml(p.message || p.error)}</div>`
                            : `
                          <div class="ekb-hint">
                            外脑导航卡占用 <strong>${p.sectionBytes} B</strong> · 写入后群共享记忆总计 <strong>${p.bytes} / ${p.limit} B</strong>（${pct}%）
                          </div>
                          <div class="ekb-budget-bar"><div class="ekb-budget-fill ${fillClass}" style="width:${pct}%"></div></div>
                          <pre class="ekb-code" style="max-height:210px">${escapeHtml(p.sectionPreview || p.sectionBody || "")}</pre>
                          <div class="ekb-row" style="margin-top:9px;justify-content:flex-end">
                            <button type="button" class="ekb-btn ekb-btn-sm" data-copy-text="${escapeHtml(p.sectionPreview || p.sectionBody || "")}">复制导航卡段落</button>
                            ${
                              state.navSyncLiveAvailable && p.hasExistingKbSection
                                ? `<button type="button" class="ekb-btn ekb-btn-sm ekb-btn-danger" data-action="remove-nav-card" data-room-id="${escapeHtml(effectiveRoomId)}" ${state.navSyncLoading ? "disabled" : ""}>撤回外脑段落</button>`
                                : ""
                            }
                            ${
                              state.navSyncLiveAvailable
                                ? `<button type="button" class="ekb-btn ekb-btn-sm ekb-btn-primary" data-action="apply-nav-card" data-room-id="${escapeHtml(effectiveRoomId)}" ${state.navSyncLoading ? "disabled" : ""}>一键写入群共享记忆</button>`
                                : ""
                            }
                          </div>
                        `
                        }
                      `;
                    })()
                  : `<div class="ekb-hint">点击「预览导航卡同步」即可检查当前群共享记忆字节预算，并将本群已挂载外脑索引目录安全写入。</div>`
              }
            </div>

            <div class="ekb-card" style="background:var(--ekb-surface-2);margin-top:14px">
              <div class="ekb-card-header">
                <h3 class="ekb-card-title">当前群专属一键接入引导（作用域硬隔离）</h3>
                <span class="ekb-pill ekb-pill-teal"><code>${escapeHtml(roomMcpUrl)}</code></span>
              </div>
              <div class="ekb-subtabs">
                ${[
                  ["codex", "Codex CLI"],
                  ["claude", "Claude Code"],
                  ["json", "通用 HTTP JSON"],
                  ["protocol", "群记忆外脑协议"],
                ]
                  .map(
                    ([k, label]) =>
                      `<button type="button" class="ekb-subtab ${state.roomSnippetTab === k ? "active" : ""}" data-room-snippet="${k}">${label}</button>`,
                  )
                  .join("")}
              </div>
              <pre class="ekb-code">${escapeHtml(snippets[state.roomSnippetTab] || snippets.codex)}</pre>
              <div class="ekb-row" style="margin-top:10px;justify-content:flex-end">
                <button type="button" class="ekb-btn ekb-btn-sm ekb-btn-primary" data-copy-text="${escapeHtml(snippets[state.roomSnippetTab] || snippets.codex)}">一键复制配置</button>
              </div>
            </div>
          `
          }
        </section>
      </div>
    `;
  }

  function renderHitTestTab() {
    const ov = state.overview;
    const kbs = ov?.kbs || [];
    const rooms = ov?.rooms || [];
    const openGaps = ov?.openGaps || [];
    const res = state.hitResult;

    return `
      <div class="ekb-card">
        <div class="ekb-card-header">
          <div>
            <h2 class="ekb-card-title">命中测试（FTS5 BM25 + 可选向量混合 · 所见即所得调试外脑召回）</h2>
            <div class="ekb-hint">模拟群聊 Agent 调用 <code>kb_search</code>，实时查看 BM25 词频、意图消歧、元数据筛选或混合向量+重排的得分构成与最终上下文。</div>
          </div>
        </div>

        <form data-form="hit-test">
          <div class="ekb-row" style="margin-bottom:10px">
            <select class="ekb-select" name="scopeTarget" style="width:auto;min-width:210px">
              <option value="all:" ${state.hitScopeType === "all" ? "selected" : ""}>全部知识库</option>
              ${rooms
                .map(
                  (r) =>
                    `<option value="room:${escapeHtml(r.roomId)}" ${state.hitScopeType === "room" && state.hitScopeId === r.roomId ? "selected" : ""}>群聊：${escapeHtml(r.title)}</option>`,
                )
                .join("")}
              ${kbs
                .map(
                  (k) =>
                    `<option value="kb:${escapeHtml(k.id)}" ${state.hitScopeType === "kb" && state.hitScopeId === k.id ? "selected" : ""}>知识库：${escapeHtml(k.name)}</option>`,
                )
                .join("")}
            </select>
            <select class="ekb-select" name="mode" style="width:auto">
              <option value="auto" ${state.hitMode === "auto" ? "selected" : ""}>自动模式（推荐）</option>
              <option value="index" ${state.hitMode === "index" ? "selected" : ""}>纯外脑索引（BM25 零向量）</option>
              <option value="hybrid" ${state.hitMode === "hybrid" ? "selected" : ""}>混合检索（索引 + 向量）</option>
              <option value="vector" ${state.hitMode === "vector" ? "selected" : ""}>纯向量语义</option>
            </select>
            <input class="ekb-input" name="topK" type="number" min="1" max="20" value="${state.hitTopK}" style="width:76px" title="Top-K" />
            <label class="ekb-switch">
              <input type="checkbox" name="useRerank" ${state.hitUseRerank ? "checked" : ""} />
              启用 Rerank
            </label>
            <label class="ekb-switch">
              <input type="checkbox" name="includeGroupMemory" ${state.hitIncludeGroupMemory ? "checked" : ""} />
              联查群记忆 (含纠错预警)
            </label>
            ${
              ov?.taskBoardBridge?.available
                ? `<label class="ekb-switch">
              <input type="checkbox" name="includeTaskBoard" ${state.hitIncludeTaskBoard ? "checked" : ""} />
              联查同群任务看板与暂存稿
            </label>`
                : ""
            }
            <label class="ekb-switch">
              <input type="checkbox" name="recordGaps" ${state.hitRecordGaps ? "checked" : ""} />
              未命中计入缺口
            </label>
          </div>
          <div class="ekb-row">
            <input class="ekb-input ekb-grow" name="query" placeholder="输入测试问题，例如：OAuth 令牌过期怎么刷新 / 支付网关错误码在哪一页？" value="${escapeHtml(state.hitQuery)}" required />
            <button type="submit" class="ekb-btn ekb-btn-primary">执行命中测试</button>
          </div>
          <div class="ekb-filter-bar">
            <input class="ekb-input ekb-grow" name="intent" style="min-width:190px" placeholder="检索消歧意图（可选，如：后端回调验签而非前端页面）" value="${escapeHtml(state.hitIntent)}" />
            <input class="ekb-input" name="tags" style="width:170px" placeholder="标签过滤（逗号分隔）" value="${escapeHtml(state.hitTagsText)}" />
            <select class="ekb-select" name="ext" style="width:auto">
              <option value="" ${!state.hitExt ? "selected" : ""}>全部文件类型</option>
              <option value=".pdf" ${state.hitExt === ".pdf" ? "selected" : ""}>仅 PDF</option>
              <option value=".md" ${state.hitExt === ".md" ? "selected" : ""}>仅 Markdown</option>
              <option value=".txt" ${state.hitExt === ".txt" ? "selected" : ""}>仅 TXT</option>
            </select>
            <input class="ekb-input" name="minScore" type="number" step="0.01" min="0" max="0.95" value="${escapeHtml(state.hitMinScore)}" style="width:86px" title="最低分阈值" />
          </div>
        </form>

        ${
          res
            ? `
          <div style="margin-top:16px">
            <div class="ekb-banner ekb-banner-info">
              <div class="ekb-row">
                <span>命中 <strong>${res.hits.length}</strong> 条</span>
                <span class="ekb-pill ekb-pill-teal">生效模式：${escapeHtml(res.effectiveMode)}</span>
                ${res.usedEmbeddingModel ? `<span class="ekb-pill ekb-pill-indigo">向量：${escapeHtml(res.usedEmbeddingModel)}</span>` : ""}
                ${res.usedRerankModel ? `<span class="ekb-pill ekb-pill-indigo">重排：${escapeHtml(res.usedRerankModel)}</span>` : ""}
                ${res.memoryOverrides?.length ? `<span class="ekb-pill ekb-pill-amber">⚠️ ${res.memoryOverrides.length} 条群记忆校正/规则</span>` : res.memoryHits?.length ? `<span class="ekb-pill ekb-pill-indigo">群记忆关联 ${res.memoryHits.length}</span>` : ""}
                ${res.taskHits?.length ? `<span class="ekb-pill ekb-pill-teal">同群任务关联 ${res.taskHits.length}</span>` : ""}
                ${res.stagingHits?.length ? `<span class="ekb-pill ekb-pill-amber">🧪 临时暂存稿 ${res.stagingHits.length}</span>` : ""}
                ${res.gapRecorded ? `<span class="ekb-pill ekb-pill-amber">已记入知识缺口</span>` : ""}
              </div>
              <button type="button" class="ekb-btn ekb-btn-sm" data-action="toggle-hit-mcp-preview">
                ${state.hitShowMcpPreview ? "隐藏" : "查看"} Agent 收到的 MCP 原文
              </button>
            </div>
            ${res.warning ? `<div class="ekb-banner ekb-banner-error">${escapeHtml(res.warning)}</div>` : ""}
            ${
              res.kbContexts?.length
                ? `
              <div class="ekb-context-box">
                <span class="ekb-context-label">自动注入的 KB 上下文：</span>
                <span>${res.kbContexts.map((c) => `[${escapeHtml(c.kbName)}] ${escapeHtml(c.context)}`).join(" · ")}</span>
              </div>
            `
                : ""
            }
            ${
              state.hitShowMcpPreview
                ? `<pre class="ekb-code" style="margin-bottom:12px">${escapeHtml(res.mcpPreviewText || "")}</pre>`
                : ""
            }
            ${
              res.memoryHits?.length > 0
                ? `
              <div class="ekb-memory-hits-box ${res.memoryOverrides?.length ? "" : "neutral"}" data-memory-hits-box>
                <div class="ekb-row" style="justify-content:space-between">
                  <strong>
                    ${
                      res.memoryOverrides?.length
                        ? `⚠️ 群记忆最新校正与规则覆盖预警（优先于较旧外脑文档）`
                        : `🧠 增强记忆库（group-memory）联合召回 (${res.memoryHits.length})`
                    }
                  </strong>
                  <span class="ekb-hint">只读联查同机 group-memory · 自动按群隔离</span>
                </div>
                ${res.memoryHits
                  .map(
                    (mh, idx) => `
                  <div class="ekb-memory-hit-row">
                    <div class="ekb-row" style="justify-content:space-between">
                      <div class="ekb-row">
                        <span class="ekb-pill ${mh.isOverrideAlert ? "ekb-pill-amber" : "ekb-pill-indigo"}">${escapeHtml(MEMORY_KIND_ZH[mh.kind] || mh.kind)}</span>
                        ${mh.isOverrideAlert ? `<span class="ekb-pill ekb-pill-red">优先覆盖旧文档</span>` : ""}
                        ${mh.isOverflow ? `<span class="ekb-pill ekb-pill-teal">4KB 溢出回捞</span>` : ""}
                        <span class="ekb-hint">${escapeHtml(mh.scopeTitle)} · 相关度 ${(mh.score * 100).toFixed(0)}%${mh.helpful ? ` · 👍${mh.helpful}` : ""}</span>
                      </div>
                      <button type="button" class="ekb-btn ekb-btn-sm" data-promote-hit-mem="${idx}">升格为外脑卡</button>
                    </div>
                    <div style="font-size:13px">${escapeHtml(mh.text)}</div>
                  </div>
                `,
                  )
                  .join("")}
              </div>
            `
                : ""
            }
            ${
              res.taskHits?.length > 0
                ? `
              <div class="ekb-task-hits-box" data-task-hits-box>
                <div class="ekb-row" style="justify-content:space-between">
                  <strong>📋 同群任务看板关联上下文 (${res.taskHits.length})</strong>
                  <span class="ekb-hint">只读联查同机 group-task-board · 严格按群隔离 · 无 @ 误唤醒</span>
                </div>
                ${res.taskHits
                  .map(
                    (tk, idx) => `
                  <div class="ekb-memory-hit-row">
                    <div class="ekb-row" style="justify-content:space-between">
                      <div class="ekb-row">
                        <span class="ekb-pill ${tk.status === "blocked" ? "ekb-pill-red" : tk.status === "in_progress" ? "ekb-pill-amber" : tk.status === "done" ? "ekb-pill-green" : "ekb-pill-muted"}">#${tk.shortId} · ${escapeHtml(TASK_STATUS_ZH[tk.status] || tk.status)}</span>
                        <strong>${escapeHtml(tk.title)}</strong>
                        ${tk.assignee ? `<span class="ekb-hint">负责人：${escapeHtml(tk.assignee)}</span>` : ""}
                        <span class="ekb-hint">相关度 ${(tk.score * 100).toFixed(0)}%</span>
                      </div>
                      <button type="button" class="ekb-btn ekb-btn-sm" data-promote-hit-task="${idx}">沉淀入外脑</button>
                    </div>
                    ${tk.progressNote ? `<div style="font-size:12.5px">${escapeHtml(tk.progressNote)}</div>` : ""}
                    ${
                      tk.artifacts?.length
                        ? `<div class="ekb-tags">${tk.artifacts
                            .slice(0, 4)
                            .map((a) => `<span class="ekb-tag" title="${escapeHtml(a.path)}">📎 ${escapeHtml(a.label || a.path.split(/[\\/]/u).pop() || a.path)}</span>`)
                            .join("")}</div>`
                        : ""
                    }
                  </div>
                `,
                  )
                  .join("")}
              </div>
            `
                : ""
            }
            ${
              res.stagingHits?.length > 0
                ? `
              <div class="ekb-staging-hits-box" data-staging-hits-box>
                <div class="ekb-row" style="justify-content:space-between">
                  <strong>🧪 同群任务临时协作暂存稿（WIP · 非正式定稿）(${res.stagingHits.length})</strong>
                  <span class="ekb-hint">隔离暂存区 · 不挤占正式 Top-K 与缺口雷达</span>
                </div>
                ${res.stagingHits
                  .map(
                    (sh, idx) => `
                  <div class="ekb-memory-hit-row">
                    <div class="ekb-row" style="justify-content:space-between">
                      <div class="ekb-row">
                        <span class="ekb-pill ekb-pill-amber">${sh.taskShortId > 0 ? `WIP · #${sh.taskShortId}` : "WIP · 群共享"}</span>
                        <strong>[${escapeHtml(sh.shortId)}] ${escapeHtml(sh.title)}</strong>
                        ${sh.alreadyPromoted ? `<span class="ekb-pill ekb-pill-teal">✓ 已转正</span>` : ""}
                        <span class="ekb-hint">v${sh.version || 1} · 相关度 ${(sh.score * 100).toFixed(0)}%</span>
                      </div>
                      <button type="button" class="ekb-btn ekb-btn-sm" data-promote-hit-staging="${idx}">一键转正</button>
                    </div>
                    ${sh.summary ? `<div style="font-size:12.5px">${escapeHtml(sh.summary)}</div>` : ""}
                    ${sh.filePath ? `<div class="ekb-doc-path">${escapeHtml(sh.filePath)}</div>` : ""}
                    ${sh.matchedSegment?.snippet && sh.matchedSegment.kind !== "index_card" ? `<pre class="ekb-code" style="margin-top:4px;max-height:96px">${escapeHtml(sh.matchedSegment.snippet)}</pre>` : ""}
                  </div>
                `,
                  )
                  .join("")}
              </div>
            `
                : ""
            }
            ${
              res.hits.length === 0
                ? `<div class="ekb-empty">未命中任何索引卡，建议给对应文档补充「关联问题」，或直接从下方「知识缺口雷达」一键补建索引卡。</div>`
                : res.hits
                    .map(
                      (h, idx) => `
                  <div class="ekb-hit-card">
                    <div class="ekb-doc-head">
                      <div>
                        <button type="button" class="ekb-doc-title-btn" data-open-doc="${escapeHtml(h.docId)}">
                          #${idx + 1} [${escapeHtml(h.shortId)}] ${escapeHtml(h.title)}
                        </button>
                        <span class="ekb-pill ekb-pill-muted" style="margin-left:6px">${escapeHtml(h.kbName)}</span>
                        <span class="ekb-tag" style="margin-left:4px">v${h.version || 1}</span>
                      </div>
                      <div class="ekb-row">
                        <div class="ekb-score-bar"><div class="ekb-score-fill" style="width:${Math.round(Math.min(1, h.score) * 100)}%"></div></div>
                        <strong>${(h.score * 100).toFixed(1)}%</strong>
                      </div>
                    </div>
                    <div class="ekb-tags" style="margin:6px 0">
                      ${h.bm25Score > 0 ? `<span class="ekb-tag">BM25 ${(h.bm25Score * 100).toFixed(0)}%</span>` : ""}
                      <span class="ekb-tag">索引 ${(h.keywordScore * 100).toFixed(0)}%</span>
                      ${h.vectorScore > 0 ? `<span class="ekb-tag">向量 ${(h.vectorScore * 100).toFixed(0)}%</span>` : ""}
                      ${h.rerankScore !== null ? `<span class="ekb-tag">重排 ${(h.rerankScore * 100).toFixed(0)}%</span>` : ""}
                      ${h.reasons.map((r) => `<span class="ekb-pill ekb-pill-teal">${escapeHtml(r)}</span>`).join("")}
                    </div>
                    ${h.matchedProblem ? `<div class="ekb-hint">命中关联问题：<strong>${escapeHtml(h.matchedProblem)}</strong></div>` : ""}
                    ${h.summary ? `<p class="ekb-doc-summary" style="margin-top:4px">${escapeHtml(h.summary)}</p>` : ""}
                    ${h.filePath ? `<div class="ekb-doc-path" style="margin-top:5px">${escapeHtml(h.filePath)}</div>` : ""}
                    ${h.matchedSegment?.snippet && h.matchedSegment.kind !== "index_card" ? `<pre class="ekb-code" style="margin-top:6px;max-height:110px">${escapeHtml(h.matchedSegment.snippet)}</pre>` : ""}
                  </div>
                `,
                    )
                    .join("")
            }
          </div>
        `
            : ""
        }
      </div>

      <div class="ekb-card" style="margin-top:16px">
        <div class="ekb-card-header">
          <div>
            <h2 class="ekb-card-title">${escapeHtml(t("gaps.title"))} (${openGaps.length})</h2>
            <div class="ekb-hint">${escapeHtml(t("gaps.subtitle"))}</div>
          </div>
          ${
            openGaps.length > 0
              ? `<button type="button" class="ekb-btn ekb-btn-sm ekb-btn-danger" data-action="clear-open-gaps">清空待补齐缺口</button>`
              : ""
          }
        </div>
        ${
          openGaps.length === 0
            ? `<div class="ekb-empty" style="padding:22px">${escapeHtml(t("gaps.empty"))}</div>`
            : `
          <div class="ekb-doc-list">
            ${openGaps
              .map(
                (gap) => `
              <div class="ekb-gap-card ekb-gap-card-col">
                <div class="ekb-gap-top">
                  <div>
                    <div class="ekb-gap-query">${escapeHtml(gap.query)}</div>
                    <div class="ekb-hint">
                      未命中 <strong>×${gap.missCount}</strong>
                      · 最高分 ${(gap.bestScore * 100).toFixed(0)}%
                      · 最近 ${escapeHtml(formatRelativeTime(gap.lastSeenAt, state.locale))}
                    </div>
                  </div>
                  <div class="ekb-row">
                    ${
                      gap.memoryClues?.length
                        ? `<button type="button" class="ekb-btn ekb-btn-sm ekb-btn-indigo" data-gap-promote-memory="${escapeHtml(gap.id)}">✦ 用群记忆补齐 (${gap.memoryClues.length})</button>`
                        : ""
                    }
                    ${
                      ov?.taskBoardBridge?.available
                        ? `<button type="button" class="ekb-btn ekb-btn-sm" data-gap-dispatch-task="${escapeHtml(gap.id)}" title="${ov.taskBoardBridge.mcpRunning ? "通过任务看板本地 MCP 一键创建待补档任务" : "任务看板 MCP 未运行，点击生成可复制的委派建单文案"}">📋 ${escapeHtml(t("gaps.dispatchTask"))}</button>`
                        : ""
                    }
                    <button type="button" class="ekb-btn ekb-btn-sm ekb-btn-primary" data-gap-fill="${escapeHtml(gap.id)}">+ ${escapeHtml(t("gaps.fill"))}</button>
                    <button type="button" class="ekb-btn ekb-btn-sm" data-gap-assist="${escapeHtml(gap.id)}">✦ ${escapeHtml(t("gaps.assist"))}</button>
                    <button type="button" class="ekb-btn ekb-btn-sm" data-gap-dismiss="${escapeHtml(gap.id)}">${escapeHtml(t("gaps.dismiss"))}</button>
                  </div>
                </div>
                ${
                  gap.memoryClues?.length
                    ? `
                  <div class="ekb-gap-clue">
                    <span>💡 在群记忆（<strong>${escapeHtml(gap.memoryClues[0].scopeTitle)}</strong>）发现 ${gap.memoryClues.length} 条线索：${escapeHtml(gap.memoryClues[0].text.slice(0, 96))}${gap.memoryClues[0].text.length > 96 ? "…" : ""}</span>
                  </div>
                `
                    : ""
                }
              </div>
            `,
              )
              .join("")}
          </div>
        `
        }
      </div>
    `;
  }

  function renderModelsTab() {
    const ov = state.overview;
    const models = ov?.models || [];
    const presets = ov?.modelPresets || [];
    const d = state.modelDraft;

    return `
      <div class="ekb-banner ekb-banner-info">
        <div>
          <strong>模型配置完全可选：</strong>
          ${
            ov?.defaultEmbedding
              ? `当前默认向量模型为 <code>${escapeHtml(ov.defaultEmbedding.modelName)}</code>（${ov.defaultEmbedding.dim || "自动"} 维），检索自动升级为混合模式。`
              : "未配置任何向量模型时，插件默认以「零配置外脑索引模式」运行：可直接导入 PDF / Markdown 并以索引卡形式新建保存，不做重解析。"
          }
        </div>
      </div>

      <div class="ekb-grid-2">
        <section class="ekb-card">
          <div class="ekb-card-header">
            <h2 class="ekb-card-title">${d.id ? "编辑模型配置" : "添加可选模型（Embedding / Rerank）"}</h2>
          </div>
          <div class="ekb-field">
            <label class="ekb-label">快速套用预设</label>
            <div class="ekb-row">
              ${presets
                .map(
                  (p) =>
                    `<button type="button" class="ekb-btn ekb-btn-sm" data-apply-preset="${escapeHtml(p.id)}">${escapeHtml(p.label)}</button>`,
                )
                .join("")}
            </div>
          </div>
          <form data-form="save-model">
            <input type="hidden" name="id" value="${escapeHtml(d.id)}" />
            <div class="ekb-row">
              <div class="ekb-field ekb-grow">
                <label class="ekb-label">类型</label>
                <select class="ekb-select" name="kind">
                  <option value="embedding" ${d.kind === "embedding" ? "selected" : ""}>向量模型 (Embedding)</option>
                  <option value="rerank" ${d.kind === "rerank" ? "selected" : ""}>重排模型 (Rerank)</option>
                </select>
              </div>
              <div class="ekb-field ekb-grow">
                <label class="ekb-label">供应商</label>
                <select class="ekb-select" name="provider">
                  ${["ollama", "openai-compatible", "siliconflow", "dashscope", "jina", "cohere"]
                    .map((p) => `<option value="${p}" ${d.provider === p ? "selected" : ""}>${p}</option>`)
                    .join("")}
                </select>
              </div>
            </div>
            <div class="ekb-field">
              <label class="ekb-label">配置名称</label>
              <input class="ekb-input" name="name" value="${escapeHtml(d.name)}" placeholder="例如：本地 Ollama BGE-M3" required />
            </div>
            <div class="ekb-field">
              <label class="ekb-label">Base URL</label>
              <input class="ekb-input" name="baseUrl" value="${escapeHtml(d.baseUrl)}" placeholder="http://127.0.0.1:11434/v1" required />
            </div>
            <div class="ekb-field">
              <label class="ekb-label">模型名称 (model)</label>
              <input class="ekb-input" name="modelName" value="${escapeHtml(d.modelName)}" placeholder="bge-m3 / text-embedding-3-small" required />
            </div>
            <div class="ekb-field">
              <label class="ekb-label">API Key <span class="ekb-hint">本地 Ollama 可留空；编辑时留空保留原密钥</span></label>
              <input class="ekb-input" type="password" name="apiKey" value="${escapeHtml(d.apiKey)}" placeholder="sk-..." autocomplete="off" />
            </div>
            <label class="ekb-switch" style="margin-bottom:12px">
              <input type="checkbox" name="isDefault" ${d.isDefault ? "checked" : ""} />
              设为该类型的默认模型
            </label>
            <div class="ekb-row">
              <button type="submit" class="ekb-btn ekb-btn-primary">保存模型</button>
              ${d.id ? `<button type="button" class="ekb-btn" data-action="reset-model-form">取消编辑</button>` : ""}
            </div>
          </form>
        </section>

        <section class="ekb-card">
          <div class="ekb-card-header">
            <h2 class="ekb-card-title">已配置的模型 (${models.length})</h2>
          </div>
          ${
            models.length === 0
              ? `<div class="ekb-empty">当前未配置任何向量或重排模型，正运行在「零配置外脑索引模式」。</div>`
              : `
            <div class="ekb-doc-list">
              ${models
                .map(
                  (m) => `
                <div class="ekb-doc-card">
                  <div class="ekb-doc-head">
                    <div>
                      <strong>${escapeHtml(m.name)}</strong>
                      <span class="ekb-pill ${m.kind === "embedding" ? "ekb-pill-indigo" : "ekb-pill-teal"}" style="margin-left:6px">${escapeHtml(m.kind)}</span>
                      ${m.isDefault ? `<span class="ekb-pill ekb-pill-green">默认</span>` : ""}
                    </div>
                    <div class="ekb-row">
                      <button type="button" class="ekb-btn ekb-btn-sm" data-test-model="${escapeHtml(m.id)}">测试连通性</button>
                      <button type="button" class="ekb-btn ekb-btn-sm" data-edit-model="${escapeHtml(m.id)}">编辑</button>
                      <button type="button" class="ekb-btn ekb-btn-sm ekb-btn-danger" data-delete-model="${escapeHtml(m.id)}">删除</button>
                    </div>
                  </div>
                  <div class="ekb-doc-path">${escapeHtml(m.baseUrl)} · model=${escapeHtml(m.modelName)}${m.dim ? ` · ${m.dim} dims` : ""}</div>
                  <div class="ekb-hint">
                    密钥：${m.hasApiKey ? escapeHtml(m.apiKeyMasked) : "未设置（本地免密）"}
                    ${m.lastTestMsg ? ` · 最近检测：${m.lastTestOk ? "✓ " : "✗ "}${escapeHtml(m.lastTestMsg)}` : ""}
                  </div>
                </div>
              `,
                )
                .join("")}
            </div>
          `
          }
        </section>
      </div>
    `;
  }

  function renderMcpTab() {
    const ov = state.overview;
    const mcp = ov?.mcp || {};
    const settings = ov?.settings || { mcpEnabled: true, mcpPort: 39745, hasToken: false, mirrorIndexMarkdown: true };
    const paths = ov?.paths || {};
    const snippets = buildMcpSnippets({
      url: mcp.url || `http://127.0.0.1:${settings.mcpPort}/mcp`,
      stdioBridgePath: paths.stdioBridgePath,
      hasToken: settings.hasToken,
      taskBoardAvailable: Boolean(ov?.taskBoardBridge?.available),
    });

    return `
      <div class="ekb-grid-2">
        <section class="ekb-card">
          <div class="ekb-card-header">
            <h2 class="ekb-card-title">本地 MCP 服务与存储设置</h2>
            <span class="ekb-pill ${mcp.running ? "ekb-pill-green" : "ekb-pill-amber"}">${mcp.running ? "运行中" : "已停止"}</span>
          </div>
          <form data-form="save-settings">
            <label class="ekb-switch" style="margin-bottom:10px">
              <input type="checkbox" name="mcpEnabled" ${settings.mcpEnabled ? "checked" : ""} />
              启用独立本地 MCP 服务（127.0.0.1）
            </label>
            <div class="ekb-field">
              <label class="ekb-label">监听端口（支持零停机热切换）</label>
              <input class="ekb-input" type="number" name="mcpPort" min="1024" max="65535" value="${settings.mcpPort}" />
            </div>
            <div class="ekb-field">
              <label class="ekb-label">可选 Bearer Token <span class="ekb-hint">${settings.hasToken ? "当前已开启鉴权（输入新值替换，勾下方清除）" : "留空表示仅本机回环免密访问"}</span></label>
              <input class="ekb-input" type="password" name="mcpToken" placeholder="输入新的访问令牌（可选）" autocomplete="off" />
            </div>
            <label class="ekb-switch" style="margin-bottom:12px">
              <input type="checkbox" name="mirrorIndexMarkdown" ${settings.mirrorIndexMarkdown ? "checked" : ""} />
              保存索引卡时同步生成人类可读 <code>.index.md</code> 镜像文件
            </label>
            <div class="ekb-row">
              <button type="submit" class="ekb-btn ekb-btn-primary">应用设置</button>
              ${settings.hasToken ? `<button type="button" class="ekb-btn ekb-btn-danger" data-action="clear-token">清除 Token</button>` : ""}
            </div>
          </form>

          <hr style="border:none;border-top:1px solid var(--ekb-border);margin:14px 0" />
          <div class="ekb-field">
            <label class="ekb-label">数据与索引目录</label>
            <div class="ekb-doc-path" title="${escapeHtml(paths.indexesDir || "")}">索引镜像：${escapeHtml(paths.indexesDir || "")}</div>
            <div class="ekb-doc-path" style="margin-top:4px" title="${escapeHtml(paths.vaultDir || "")}">托管原件：${escapeHtml(paths.vaultDir || "")}</div>
            <div class="ekb-doc-path" style="margin-top:4px" title="${escapeHtml(paths.dbPath || "")}">数据库：${escapeHtml(paths.dbPath || "")}</div>
          </div>
        </section>

        <section class="ekb-card">
          <div class="ekb-card-header">
            <h2 class="ekb-card-title">一键接入 MCP 引导</h2>
            <span class="ekb-pill ekb-pill-teal"><code>${escapeHtml(snippets.effectiveUrl)}</code></span>
          </div>
          <div class="ekb-subtabs">
            ${[
              ["codex", "Codex CLI"],
              ["claude", "Claude Code"],
              ["json", "通用 HTTP JSON"],
              ["stdio", "Stdio 桥接"],
              ["protocol", "群记忆外脑协议"],
            ]
              .map(
                ([k, label]) =>
                  `<button type="button" class="ekb-subtab ${state.mcpSnippetTab === k ? "active" : ""}" data-mcp-snippet="${k}">${label}</button>`,
              )
              .join("")}
          </div>
          <pre class="ekb-code">${escapeHtml(snippets[state.mcpSnippetTab] || snippets.codex)}</pre>
          <div class="ekb-row" style="margin-top:10px;justify-content:space-between">
            <span class="ekb-hint">支持按群隔离 <code>/mcp/room/&lt;roomId&gt;</code> 与单库直连 <code>/mcp/kb/&lt;slug&gt;</code></span>
            <button type="button" class="ekb-btn ekb-btn-sm ekb-btn-primary" data-copy-text="${escapeHtml(snippets[state.mcpSnippetTab] || snippets.codex)}">一键复制</button>
          </div>

          <h3 class="ekb-card-title" style="margin:16px 0 8px">已暴露的 MCP 工具 (${ov?.tools?.length || 0})</h3>
          <div class="ekb-doc-list">
            ${(ov?.tools || [])
              .map(
                (tool) => `
              <div style="padding:7px 9px;border:1px solid var(--ekb-border);border-radius:8px">
                <div class="ekb-row" style="justify-content:space-between">
                  <code><strong>${escapeHtml(tool.name)}</strong></code>
                  <span class="ekb-pill ${tool.readOnly ? "ekb-pill-green" : "ekb-pill-amber"}">${tool.readOnly ? "Read-Only" : "Write"}</span>
                </div>
                <div class="ekb-hint" style="margin-top:3px">${escapeHtml(tool.description)}</div>
              </div>
            `,
              )
              .join("")}
          </div>

          <h3 class="ekb-card-title" style="margin:16px 0 8px">轻量直调 HTTP 查询端点（无需 MCP 握手）</h3>
          ${(() => {
            const qUrl = mcp.queryUrl || `http://127.0.0.1:${settings.mcpPort}/query`;
            const authLine = settings.hasToken ? ' -H "Authorization: Bearer <YOUR_MCP_TOKEN>"' : "";
            const curlCmd = `curl -sS -X POST ${qUrl}${authLine} -H "Content-Type: application/json" -d '{"query":"支付回调验签","topK":5}'`;
            return `
              <pre class="ekb-code">${escapeHtml(curlCmd)}</pre>
              <div class="ekb-row" style="margin-top:8px;justify-content:space-between">
                <span class="ekb-hint">同样支持 <code>POST /query/room/&lt;roomId&gt;</code> 与 <code>POST /query/kb/&lt;slug&gt;</code></span>
                <button type="button" class="ekb-btn ekb-btn-sm" data-copy-text="${escapeHtml(curlCmd)}">复制 curl</button>
              </div>
            `;
          })()}
        </section>
      </div>
    `;
  }

  function renderDetailDrawer() {
    const doc = state.detailDoc;
    if (!doc) return "";
    const hasEmbedding = Boolean(state.overview?.defaultEmbedding);
    const isText = isPlainTextExt(doc.ext, state.overview) || doc.sourceType === "note";
    const rel = state.detailRelated || { outgoing: [], backlinks: [], related: [] };
    const totalLinks = rel.outgoing.length + rel.backlinks.length + rel.related.length;
    const revs = state.detailRevisions || [];
    const editValues = state.detailEditDraft || {
      title: doc.title || "",
      filePath: doc.filePath || "",
      summary: doc.summary || "",
      outlineText: outlineToEditorText(doc.outline),
      problemsText: (doc.problems || []).map((p) => p.question).join("\n"),
      tagsText: (doc.tags || []).join(", "),
      notes: doc.notes || "",
    };

    const renderGraphList = (items, emptyMsg) =>
      items.length === 0
        ? `<div class="ekb-hint">${escapeHtml(emptyMsg)}</div>`
        : `<div class="ekb-doc-list">${items
            .map(
              (item) => `
            <button type="button" class="ekb-graph-link" data-jump-doc="${escapeHtml(item.docId)}">
              <div class="ekb-row" style="justify-content:space-between;width:100%">
                <strong>[${escapeHtml(item.shortId)}] ${escapeHtml(item.title)}</strong>
                <span class="ekb-pill ekb-pill-muted">${escapeHtml(item.kbName || item.relation)}</span>
              </div>
              ${item.summary ? `<div class="ekb-hint">${escapeHtml(item.summary)}</div>` : ""}
              ${item.sharedTags?.length ? `<div class="ekb-tags">${item.sharedTags.map((tg) => `<span class="ekb-tag">#${escapeHtml(tg)}</span>`).join("")}</div>` : ""}
            </button>
          `,
            )
            .join("")}</div>`;

    return `
      <div class="ekb-drawer-backdrop" data-close-drawer="detail">
        <div class="ekb-drawer" data-stop-prop>
          <div class="ekb-drawer-head">
            <div>
              <strong>[${escapeHtml(doc.shortId)}] ${escapeHtml(doc.title)}</strong>
              <div class="ekb-hint">
                v${doc.version || 1} · ${escapeHtml(doc.sourceType)} · ${escapeHtml(doc.parseMode)} · ${escapeHtml(t(`status.${doc.status}`))}
                ${doc.hitCount > 0 ? ` · 命中 ${doc.hitCount}` : ""}
                ${doc.helpfulCount > 0 || doc.outdatedCount > 0 ? ` · 👍 ${doc.helpfulCount} / ⚠ ${doc.outdatedCount}` : ""}
              </div>
            </div>
            <button type="button" class="ekb-btn ekb-btn-sm" data-close-drawer="detail">关闭</button>
          </div>
          <div class="ekb-drawer-body">
            <div class="ekb-subtabs">
              <button type="button" class="ekb-subtab ${state.detailSubtab === "edit" ? "active" : ""}" data-detail-subtab="edit">${escapeHtml(t("detail.tab.edit"))}</button>
              <button type="button" class="ekb-subtab ${state.detailSubtab === "related" ? "active" : ""}" data-detail-subtab="related">${escapeHtml(t("detail.tab.related"))} (${totalLinks})</button>
              <button type="button" class="ekb-subtab ${state.detailSubtab === "revisions" ? "active" : ""}" data-detail-subtab="revisions">${escapeHtml(t("detail.tab.revisions"))} (${revs.length})</button>
              <button type="button" class="ekb-subtab ${state.detailSubtab === "markdown" ? "active" : ""}" data-detail-subtab="markdown">${escapeHtml(t("detail.tab.markdown"))}</button>
              <button type="button" class="ekb-subtab ${state.detailSubtab === "segments" ? "active" : ""}" data-detail-subtab="segments">${escapeHtml(t("detail.tab.segments"))} (${doc.segments?.length || 0})</button>
            </div>

            ${
              state.detailSubtab === "edit"
                ? `
              <form data-form="update-doc" id="ekb-update-doc-form">
                <div class="ekb-field">
                  <label class="ekb-label">标题</label>
                  <input class="ekb-input" name="title" value="${escapeHtml(editValues.title)}" required />
                </div>
                <div class="ekb-field">
                  <label class="ekb-label">原文件路径 / URL</label>
                  <input class="ekb-input" name="filePath" value="${escapeHtml(editValues.filePath)}" />
                </div>
                <div class="ekb-field">
                  <label class="ekb-label">外脑摘要 <span class="ekb-hint">告诉群聊 Agent 这份资料的核心内容与适用场景</span></label>
                  <textarea class="ekb-textarea" name="summary" rows="3">${escapeHtml(editValues.summary)}</textarea>
                </div>
                <div class="ekb-field">
                  <label class="ekb-label">章节 / 页码大纲（每行一条，支持 <code>P1-12: 章节名</code>）</label>
                  <textarea class="ekb-textarea" name="outlineText" rows="4">${escapeHtml(editValues.outlineText)}</textarea>
                </div>
                <div class="ekb-field">
                  <label class="ekb-label">关联问题（借鉴 MaxKB · 每行一个提问，极大提升零向量召回率）</label>
                  <textarea class="ekb-textarea" name="problemsText" rows="4">${escapeHtml(editValues.problemsText)}</textarea>
                </div>
                <div class="ekb-field">
                  <label class="ekb-label">标签（逗号分隔）</label>
                  <input class="ekb-input" name="tagsText" value="${escapeHtml(editValues.tagsText)}" />
                </div>
                <div class="ekb-field">
                  <label class="ekb-label">使用备注 / 笔记正文 <span class="ekb-hint">支持 <code>[[doc-xxxxxx]]</code> 或 <code>[[标题]]</code> 建立知识互链</span></label>
                  <textarea class="ekb-textarea" name="notes" rows="4">${escapeHtml(editValues.notes)}</textarea>
                </div>
              </form>
            `
                : state.detailSubtab === "related"
                  ? `
              <div class="ekb-banner ekb-banner-info">
                <span>在摘要或备注中写入 <code>[[doc-xxxxxx]]</code> 或 <code>[[目标标题]]</code> 即可建立双向知识图谱互链。</span>
              </div>
              <div class="ekb-graph-group" data-graph-section="outgoing">
                <h4 class="ekb-graph-group-title">↗ 正向引用（Outgoing Wikilinks · ${rel.outgoing.length}）</h4>
                ${renderGraphList(rel.outgoing, "当前索引卡尚未通过 [[...]] 引用其他索引卡")}
              </div>
              <div class="ekb-graph-group" data-graph-section="backlinks">
                <h4 class="ekb-graph-group-title">↙ 反向链接（Backlinks · ${rel.backlinks.length}）</h4>
                ${renderGraphList(rel.backlinks, "暂未发现其他索引卡反向链接到本卡")}
              </div>
              <div class="ekb-graph-group" data-graph-section="related">
                <h4 class="ekb-graph-group-title">✦ 自动发现的相关索引卡（共同标签 / 主题 · ${rel.related.length}）</h4>
                ${renderGraphList(rel.related, "暂未发现共同标签或相似主题的相关卡片")}
              </div>
            `
                  : state.detailSubtab === "revisions"
                    ? `
              <div class="ekb-banner ekb-banner-info">
                <span>当前版本 <strong>v${doc.version || 1}</strong> · 每次更新自动留存最近 20 版快照，支持一键无损回滚。</span>
              </div>
              ${
                revs.length === 0
                  ? `<div class="ekb-empty" style="padding:24px">暂无历史快照（编辑保存本卡后会自动生成上一版本快照）</div>`
                  : `
                <div class="ekb-doc-list">
                  ${revs
                    .map(
                      (rev) => `
                    <div class="ekb-rev-item">
                      <div class="ekb-row" style="justify-content:space-between">
                        <div>
                          <span class="ekb-pill ekb-pill-indigo">v${rev.version}</span>
                          <strong style="margin-left:6px">${escapeHtml(rev.snapshot?.title || doc.title)}</strong>
                        </div>
                        <button type="button" class="ekb-btn ekb-btn-sm" data-restore-rev="${escapeHtml(rev.id)}" data-doc-id="${escapeHtml(doc.id)}">恢复此版本</button>
                      </div>
                      <div class="ekb-hint">
                        修改者：${escapeHtml(rev.actor)} · ${escapeHtml(formatRelativeTime(rev.createdAt, state.locale))}
                        ${rev.note ? ` · 备注：${escapeHtml(rev.note)}` : ""}
                      </div>
                      ${rev.snapshot?.summary ? `<div class="ekb-doc-summary">${escapeHtml(rev.snapshot.summary)}</div>` : ""}
                    </div>
                  `,
                    )
                    .join("")}
                </div>
              `
              }
            `
                    : state.detailSubtab === "markdown"
                      ? `
              <div class="ekb-field">
                <label class="ekb-label">本地索引镜像路径</label>
                <div class="ekb-doc-path">${escapeHtml(state.detailIndexPath || "已关闭镜像生成")}</div>
              </div>
              <pre class="ekb-code" style="max-height:520px">${escapeHtml(state.detailIndexMd)}</pre>
              <div class="ekb-row" style="margin-top:10px">
                <button type="button" class="ekb-btn ekb-btn-sm" data-copy-text="${escapeHtml(state.detailIndexMd)}">复制 .index.md</button>
              </div>
            `
                      : `
              <div class="ekb-row" style="margin-bottom:12px">
                <button type="button" class="ekb-btn ekb-btn-sm" data-action="preview-doc-excerpt" data-doc-id="${escapeHtml(doc.id)}">模拟 Agent 读取原文 (kb_read_content)</button>
                ${isText ? `<button type="button" class="ekb-btn ekb-btn-sm" data-action="build-doc-chunks" data-doc-id="${escapeHtml(doc.id)}">智能分段 (Markdown/文本)</button>` : ""}
                ${hasEmbedding ? `<button type="button" class="ekb-btn ekb-btn-sm ekb-btn-indigo" data-action="embed-doc" data-doc-id="${escapeHtml(doc.id)}">生成/更新向量</button>` : `<span class="ekb-hint">未配置向量模型：当前纯外脑索引模式</span>`}
              </div>
              ${
                state.detailExcerpt
                  ? `
                <div class="ekb-card" style="margin-bottom:12px;background:var(--ekb-surface-2)">
                  <div class="ekb-label">MCP <code>kb_read_content</code> 返回预览</div>
                  <pre class="ekb-code" style="margin-top:6px">${escapeHtml(state.detailExcerpt.readableAsText ? state.detailExcerpt.content : state.detailExcerpt.hint)}</pre>
                </div>
              `
                  : ""
              }
              <div class="ekb-doc-list">
                ${(doc.segments || [])
                  .map(
                    (seg) => `
                  <div class="ekb-doc-card">
                    <div class="ekb-doc-head">
                      <strong>#${seg.seq} ${escapeHtml(seg.heading || seg.kind)}</strong>
                      <span class="ekb-pill ekb-pill-muted">${escapeHtml(seg.kind)} · ${escapeHtml(seg.pageHint || `${seg.charCount} 字`)}</span>
                    </div>
                    <pre class="ekb-code" style="max-height:130px">${escapeHtml(seg.content)}</pre>
                  </div>
                `,
                  )
                  .join("")}
              </div>
            `
            }
          </div>
          <div class="ekb-drawer-foot">
            <button type="button" class="ekb-btn ekb-btn-sm" style="margin-right:auto" data-format-memory-rule="${escapeHtml(doc.id)}">提炼为群记忆红线</button>
            <button type="button" class="ekb-btn" data-close-drawer="detail">关闭</button>
            ${
              state.detailSubtab === "edit"
                ? `<button type="submit" form="ekb-update-doc-form" class="ekb-btn ekb-btn-primary">保存索引卡</button>`
                : ""
            }
          </div>
        </div>
      </div>
    `;
  }

  function renderImportDrawer() {
    if (!state.importOpen) return "";
    const ov = state.overview;
    const kbs = ov?.kbs || [];
    const q = state.quickDraft;
    const assist = ov?.assist || { available: false, harnesses: [], message: "" };
    const job = state.assistJob;

    return `
      <div class="ekb-drawer-backdrop" data-close-drawer="import">
        <div class="ekb-drawer" data-stop-prop>
          <div class="ekb-drawer-head">
            <div>
              <strong>导入资料 & 新建外脑索引</strong>
              <div class="ekb-hint">PDF / Markdown 无需解析即可直接建索引，也可调用本机 CodexHost 会话协助整理</div>
            </div>
            <button type="button" class="ekb-btn ekb-btn-sm" data-close-drawer="import">关闭</button>
          </div>
          <div class="ekb-drawer-body">
            <div class="ekb-subtabs">
              <button type="button" class="ekb-subtab ${state.importMode === "quick" ? "active" : ""}" data-import-mode="quick">快速新建索引（零解析）</button>
              <button type="button" class="ekb-subtab ${state.importMode === "folder" ? "active" : ""}" data-import-mode="folder">📁 文件夹 / 压缩包（开箱即用）</button>
              <button type="button" class="ekb-subtab ${state.importMode === "assist" ? "active" : ""}" data-import-mode="assist">✦ CodexHost 会话协助导入</button>
            </div>

            ${
              (state.importMode === "quick" && q.resolveGapId) || (state.importMode === "assist" && state.assistResolveGapId)
                ? `
              <div class="ekb-banner ekb-banner-info">
                <span>正在补齐知识缺口：<strong>${escapeHtml(state.importMode === "quick" ? q.resolveGapQuery : state.assistResolveGapQuery)}</strong>（保存后自动关闭该缺口）</span>
                <button type="button" class="ekb-btn ekb-btn-sm" data-action="unlink-import-gap">取消关联</button>
              </div>
            `
                : ""
            }

            ${
              state.importMode === "quick"
                ? `
              <form data-form="create-doc-quick" id="ekb-quick-create-form">
                <div class="ekb-row">
                  <div class="ekb-field ekb-grow">
                    <label class="ekb-label">目标知识库</label>
                    <select class="ekb-select" name="kbId">
                      ${kbs
                        .map(
                          (k) =>
                            `<option value="${escapeHtml(k.id)}" ${k.id === q.kbId ? "selected" : ""}>${escapeHtml(k.name)}</option>`,
                        )
                        .join("")}
                    </select>
                  </div>
                  <div class="ekb-field ekb-grow">
                    <label class="ekb-label">来源方式</label>
                    <select class="ekb-select" name="sourceType" data-quick-source-type>
                      <option value="file_ref" ${q.sourceType === "file_ref" ? "selected" : ""}>本机文件/目录路径引用（不复制原件）</option>
                      <option value="vault_file" ${q.sourceType === "vault_file" ? "selected" : ""}>拖拽/上传文件到托管库</option>
                      <option value="url" ${q.sourceType === "url" ? "selected" : ""}>网页 / 文档链接</option>
                      <option value="note" ${q.sourceType === "note" ? "selected" : ""}>纯外脑笔记</option>
                    </select>
                  </div>
                </div>

                <div class="ekb-field">
                  <label class="ekb-label">拖拽或选择 PDF / Markdown / TXT 上传（自动落盘托管目录并建索引，不做 PDF 解析）</label>
                  <label class="ekb-dropzone" data-dropzone="quick">
                    <input type="file" style="display:none" data-file-input="quick" />
                    <div><strong>点击选择文件</strong> 或拖拽 PDF / Markdown / TXT 到此处</div>
                    <div class="ekb-hint">上传后将获得真实本机路径，群聊 Agent 可按图索骥直接查阅原件</div>
                  </label>
                </div>

                ${
                  q.sourceType !== "note"
                    ? `
                  <div class="ekb-field">
                    <label class="ekb-label">本地文件绝对路径 / 目录 / URL</label>
                    <div class="ekb-row">
                      <input class="ekb-input ekb-grow" name="filePath" data-quick-filepath value="${escapeHtml(q.filePath)}" placeholder="例如：/Users/.../架构手册.pdf 或 ~/docs/api.md" />
                      <button type="button" class="ekb-btn ekb-btn-sm" data-action="inspect-quick-path">探测元信息</button>
                    </div>
                  </div>
                `
                    : ""
                }

                <div class="ekb-field">
                  <label class="ekb-label">索引标题</label>
                  <input class="ekb-input" name="title" value="${escapeHtml(q.title)}" placeholder="留空将自动使用文件名或 Markdown 一级标题" />
                </div>
                <div class="ekb-field">
                  <label class="ekb-label">外脑摘要</label>
                  <textarea class="ekb-textarea" name="summary" rows="2" placeholder="简述这份资料讲什么、群聊 Agent 什么场景下该查它">${escapeHtml(q.summary)}</textarea>
                </div>
                <div class="ekb-field">
                  <label class="ekb-label">章节 / 页码大纲（可选，每行一条，如 <code>P1-8: 接口鉴权</code>）</label>
                  <textarea class="ekb-textarea" name="outlineText" rows="3">${escapeHtml(q.outlineText)}</textarea>
                </div>
                <div class="ekb-field">
                  <label class="ekb-label">关联问题（可选 · 每行一个，提升无向量模式命中率）</label>
                  <textarea class="ekb-textarea" name="problemsText" rows="3" placeholder="例如：\n支付回调签名怎么验证？\n常见错误码 40012 代表什么？">${escapeHtml(q.problemsText)}</textarea>
                </div>
                <div class="ekb-field">
                  <label class="ekb-label">标签（逗号分隔）</label>
                  <input class="ekb-input" name="tagsText" value="${escapeHtml(q.tagsText)}" placeholder="pdf, 规范, 支付" />
                </div>
                <div class="ekb-field">
                  <label class="ekb-label">${q.sourceType === "note" ? "笔记正文" : "外脑备注（可选）"}</label>
                  <textarea class="ekb-textarea" name="notes" rows="3">${escapeHtml(q.notes)}</textarea>
                </div>
              </form>
            `
                : state.importMode === "folder"
                  ? (() => {
                      const fd = state.folderDraft;
                      const pv = fd.preview;
                      const selectedCount = pv ? pv.files.filter((f) => f._selected).length : 0;
                      const extSummary = pv
                        ? Object.entries(pv.extCounts || {})
                            .sort((a, b) => b[1] - a[1])
                            .slice(0, 6)
                            .map(([e, n]) => `${e} ×${n}`)
                            .join(" · ")
                        : "";
                      return `
                <div class="ekb-banner ekb-banner-info">
                  <div>
                    <strong>开箱即用批量入库：</strong>支持直接挂载本机文件夹（零复制 + 一键增量同步）、选择整个文件夹，或拖入 <code>.zip</code> / <code>.tar.gz</code> / <code>.tgz</code> / <code>.tar</code> 压缩包；自动提取 Markdown 大纲、保留 PDF 零解析索引，并生成带 <code>[[互链]]</code> 的目录总览图谱卡 (MOC)。
                  </div>
                </div>

                <div class="ekb-row">
                  <div class="ekb-field ekb-grow">
                    <label class="ekb-label">目标知识库</label>
                    <select class="ekb-select" data-folder-kb>
                      ${kbs
                        .map(
                          (k) =>
                            `<option value="${escapeHtml(k.id)}" ${k.id === (fd.kbId || state.selectedKbId) ? "selected" : ""}>${escapeHtml(k.name)}</option>`,
                        )
                        .join("")}
                    </select>
                  </div>
                  <div class="ekb-field ekb-grow">
                    <label class="ekb-label">来源名称（留空自动取目录/压缩包名）</label>
                    <input class="ekb-input" data-folder-name value="${escapeHtml(fd.name)}" placeholder="例如：支付架构文档库" />
                  </div>
                </div>

                <div class="ekb-field">
                  <label class="ekb-label">方式 A：拖入或选择压缩包 / 整个文件夹（自动解包落盘托管并建索引）</label>
                  <div class="ekb-dropzone" data-dropzone="folder">
                    <div style="margin-bottom:8px"><strong>拖拽 .zip / .tar.gz 压缩包或整个文件夹到此处</strong></div>
                    <div class="ekb-row" style="justify-content:center">
                      <label class="ekb-btn ekb-btn-sm ekb-btn-primary" style="margin:0">
                        选择压缩包 (.zip / .tar.gz)
                        <input type="file" accept=".zip,.tar,.gz,.tgz,application/zip,application/gzip" style="display:none" data-archive-input />
                      </label>
                      <label class="ekb-btn ekb-btn-sm" style="margin:0">
                        选择整个文件夹
                        <input type="file" webkitdirectory directory multiple style="display:none" data-folder-input />
                      </label>
                    </div>
                    <div class="ekb-hint" style="margin-top:6px">零第三方依赖纯原生安全解压，自动防路径穿越并跳过 .DS_Store / __MACOSX / .git</div>
                  </div>
                </div>

                <div class="ekb-field">
                  <label class="ekb-label">方式 B：挂载本机文件夹绝对路径（不复制原文件 · 支持一键增量同步）</label>
                  <div class="ekb-row">
                    <input class="ekb-input ekb-grow" data-folder-local-path value="${escapeHtml(fd.dirPath)}" placeholder="例如：~/Documents/architecture-docs 或 /Users/.../wiki" />
                    <button type="button" class="ekb-btn ekb-btn-sm ekb-btn-primary" data-action="preview-local-folder" ${fd.busy ? "disabled" : ""}>${fd.busy ? "扫描中..." : "扫描预览"}</button>
                  </div>
                </div>

                <div class="ekb-row" style="margin-bottom:10px">
                  <label class="ekb-switch">
                    <input type="checkbox" data-folder-include-code ${fd.includeCode ? "checked" : ""} />
                    包含代码文件 (.ts/.js/.py/.go 等)
                  </label>
                  <label class="ekb-switch">
                    <input type="checkbox" data-folder-auto-moc ${fd.autoMoc ? "checked" : ""} />
                    自动生成目录总览图谱卡 (MOC)
                  </label>
                </div>

                <div class="ekb-field">
                  <label class="ekb-label">公共标签（逗号分隔，还会自动按子目录名打标）</label>
                  <input class="ekb-input" data-folder-tags value="${escapeHtml(fd.tagsText)}" placeholder="例如：架构, 内部手册" />
                </div>

                ${
                  pv
                    ? `
                  <div class="ekb-inline-panel" data-folder-preview-box>
                    <div class="ekb-row" style="justify-content:space-between;margin-bottom:8px">
                      <div>
                        <span class="ekb-pill ekb-pill-teal">${escapeHtml(folderKindLabel(pv.kind))}</span>
                        <strong style="margin-left:6px">${escapeHtml(pv.suggestedName)}</strong>
                        <span class="ekb-hint" style="margin-left:6px">已选 ${selectedCount} / ${pv.fileCount} 份 · ${formatBytes(pv.totalBytes)}${pv.ignoredCount ? ` · 已跳过 ${pv.ignoredCount} 个系统/忽略项` : ""}</span>
                      </div>
                      <div class="ekb-row">
                        <button type="button" class="ekb-btn ekb-btn-sm" data-action="folder-select-all">全选</button>
                        <button type="button" class="ekb-btn ekb-btn-sm" data-action="folder-select-none">全不选</button>
                      </div>
                    </div>
                    ${extSummary ? `<div class="ekb-hint" style="margin-bottom:6px">文件分布：${escapeHtml(extSummary)}</div>` : ""}
                    <div class="ekb-preview-list">
                      ${pv.files
                        .map(
                          (f, idx) => `
                        <label class="ekb-preview-row">
                          <input type="checkbox" data-folder-file-idx="${idx}" ${f._selected ? "checked" : ""} />
                          <span class="${extBadgeClass(f.ext, "file_ref")}">${escapeHtml((f.ext || "file").replace(/^\./u, ""))}</span>
                          <span class="ekb-preview-path" title="${escapeHtml(f.relPath)}">${escapeHtml(f.relPath)}</span>
                          <span class="ekb-hint">${formatBytes(f.size)} · ${f.isPlainText ? "提大纲" : "零解析"}</span>
                        </label>
                      `,
                        )
                        .join("")}
                    </div>
                  </div>
                `
                    : ""
                }

                ${
                  fd.lastResult
                    ? `
                  <div class="ekb-banner ekb-banner-info" data-folder-import-result>
                    <div>
                      <strong>✓ 批量入库完成：</strong>${escapeHtml(fd.lastResult.summary || `新增 ${fd.lastResult.createdCount} 条索引`)}
                    </div>
                    <div class="ekb-row">
                      ${
                        fd.lastResult.mocDocId
                          ? `<button type="button" class="ekb-btn ekb-btn-sm" data-open-moc-from-import="${escapeHtml(fd.lastResult.mocDocId)}">查看目录图谱卡 (MOC)</button>`
                          : ""
                      }
                      ${
                        fd.lastResult.pdfPaths?.length
                          ? `<button type="button" class="ekb-btn ekb-btn-sm ekb-btn-indigo" data-action="hand-pdfs-to-assist">✦ 交给会话补全 ${fd.lastResult.pdfPaths.length} 份 PDF 摘要</button>`
                          : ""
                      }
                    </div>
                  </div>
                `
                    : ""
                }
              `;
                    })()
                  : `
              <div class="ekb-banner ${assist.available ? "ekb-banner-info" : "ekb-banner-error"}">
                <div>
                  ${
                    assist.available
                      ? `<strong>✓ 已连接本机 CodexHost 会话桥</strong>（零 API Key，可用 ${assist.harnesses.length} 个 Agent）`
                      : `<strong>未检测到运行中的 CodexHost 会话桥：</strong>${escapeHtml(assist.message || "请确认 CodexHost 正在运行")}`
                  }
                </div>
                <button type="button" class="ekb-btn ekb-btn-sm" data-action="redetect-assist">重新检测</button>
              </div>

              <div class="ekb-row">
                <div class="ekb-field ekb-grow">
                  <label class="ekb-label">协助会话 Agent (Harness)</label>
                  <select class="ekb-select" data-assist-harness>
                    ${
                      assist.harnesses?.length
                        ? assist.harnesses
                            .map(
                              (h) =>
                                `<option value="${escapeHtml(h.id)}" ${h.id === state.assistHarnessId ? "selected" : ""}>${escapeHtml(h.name)} (${escapeHtml(h.id)})</option>`,
                            )
                            .join("")
                        : `<option value="">未检测到可用 Harness</option>`
                    }
                  </select>
                </div>
                <div class="ekb-field ekb-grow">
                  <label class="ekb-label">默认目标知识库</label>
                  <select class="ekb-select" data-assist-target-kb>
                    ${kbs
                      .map(
                        (k) =>
                          `<option value="${escapeHtml(k.id)}" ${k.id === (q.kbId || state.selectedKbId) ? "selected" : ""}>${escapeHtml(k.name)}</option>`,
                      )
                      .join("")}
                  </select>
                </div>
              </div>

              <div class="ekb-field">
                <label class="ekb-label">添加待协助整理的文件（PDF / Markdown / 目录）</label>
                <div class="ekb-row" style="margin-bottom:8px">
                  <input class="ekb-input ekb-grow" data-assist-path-input placeholder="粘贴本地绝对路径，如 /Users/.../manual.pdf" />
                  <button type="button" class="ekb-btn ekb-btn-sm" data-action="add-assist-path">+ 加入路径</button>
                </div>
                <label class="ekb-dropzone" data-dropzone="assist">
                  <input type="file" multiple style="display:none" data-file-input="assist" />
                  <div><strong>点击或拖拽文件</strong>（PDF / MD / TXT，自动落盘后交由会话阅读建索引）</div>
                </label>
                ${
                  state.assistFiles.length > 0
                    ? `
                  <div class="ekb-doc-list" style="margin-top:8px">
                    ${state.assistFiles
                      .map(
                        (f, i) => `
                      <div class="ekb-row" style="justify-content:space-between;padding:6px 8px;border:1px solid var(--ekb-border);border-radius:7px">
                        <span class="ekb-doc-path" style="flex:1">${escapeHtml(f.filePath)}</span>
                        <button type="button" class="ekb-btn ekb-btn-sm ekb-btn-danger" data-remove-assist-file="${i}">移除</button>
                      </div>
                    `,
                      )
                      .join("")}
                  </div>
                `
                    : ""
                }
              </div>

              <div class="ekb-field">
                <label class="ekb-label">告诉会话你的整理需求（可选）</label>
                <textarea class="ekb-textarea" data-assist-prompt rows="2" placeholder="例如：帮我通读这份 PDF，按章节整理页码大纲，生成 5 个群聊高频提问，并推荐归属知识库">${escapeHtml(state.assistPrompt)}</textarea>
              </div>

              <div class="ekb-row" style="margin-bottom:14px">
                <button type="button" class="ekb-btn ekb-btn-indigo" data-action="start-assist" ${!assist.available || job?.state === "running" ? "disabled" : ""}>
                  ${job?.state === "running" ? "会话正在阅读整理中..." : "✦ 启动 CodexHost 会话协助"}
                </button>
                ${
                  job?.state === "running"
                    ? `<button type="button" class="ekb-btn ekb-btn-danger" data-action="cancel-assist">取消会话</button>`
                    : ""
                }
                ${
                  job?.threadId && getOpenThread()
                    ? `<button type="button" class="ekb-btn ekb-btn-sm" data-action="open-assist-thread" data-thread-id="${escapeHtml(job.threadId)}">${escapeHtml(t("assist.openThread"))}</button>`
                    : ""
                }
                ${
                  job?.deepLink
                    ? `<button type="button" class="ekb-btn ekb-btn-sm" data-copy-text="${escapeHtml(job.deepLink)}">复制会话深链</button>`
                    : ""
                }
              </div>

              ${
                job
                  ? `
                <div class="ekb-banner ${job.state === "error" ? "ekb-banner-error" : job.needsInput ? "ekb-banner-warn" : "ekb-banner-info"}">
                  <div>
                    <strong>${escapeHtml(job.harnessName || "CodexHost")} · ${escapeHtml(job.state)}</strong>
                    ${job.needsInput ? renderAssistQuestions(job) : ""}
                    ${job.progress ? `<div class="ekb-hint">${escapeHtml(job.progress)}</div>` : ""}
                    ${job.error ? `<div>${escapeHtml(job.error)}</div>` : ""}
                  </div>
                  <span class="ekb-hint">${Math.round((job.elapsedMs || 0) / 1000)}s</span>
                </div>
              `
                  : ""
              }

              ${
                state.assistDraftEntries.length > 0
                  ? `
                <div style="margin-top:10px">
                  ${state.assistNote ? `<p class="ekb-hint" style="margin-bottom:10px"><strong>助手建议：</strong>${escapeHtml(state.assistNote)}</p>` : ""}
                  ${state.assistDraftEntries
                    .map(
                      (entry, idx) => `
                    <div class="ekb-draft-card" data-draft-idx="${idx}">
                      <div class="ekb-doc-head" style="margin-bottom:8px">
                        <label class="ekb-switch">
                          <input type="checkbox" data-draft-field="selected" data-draft-idx="${idx}" ${entry._selected ? "checked" : ""} />
                          <strong>草案 #${idx + 1}</strong>
                        </label>
                        <select class="ekb-select" style="width:auto" data-draft-field="recommendedKbSlug" data-draft-idx="${idx}">
                          ${kbs
                            .map(
                              (k) =>
                                `<option value="${escapeHtml(k.slug)}" ${k.slug === entry.recommendedKbSlug ? "selected" : ""}>${escapeHtml(k.name)}</option>`,
                            )
                            .join("")}
                        </select>
                      </div>
                      <div class="ekb-field">
                        <input class="ekb-input" data-draft-field="title" data-draft-idx="${idx}" value="${escapeHtml(entry.title)}" placeholder="标题" />
                      </div>
                      <div class="ekb-field">
                        <textarea class="ekb-textarea" rows="2" data-draft-field="summary" data-draft-idx="${idx}" placeholder="摘要">${escapeHtml(entry.summary)}</textarea>
                      </div>
                      <div class="ekb-field">
                        <textarea class="ekb-textarea" rows="2" data-draft-field="outlineText" data-draft-idx="${idx}" placeholder="大纲">${escapeHtml(entry.outlineText)}</textarea>
                      </div>
                      <div class="ekb-field">
                        <textarea class="ekb-textarea" rows="2" data-draft-field="problemsText" data-draft-idx="${idx}" placeholder="关联问题（每行一条）">${escapeHtml(entry.problemsText)}</textarea>
                      </div>
                      <div class="ekb-field" style="margin-bottom:0">
                        <input class="ekb-input" data-draft-field="tagsText" data-draft-idx="${idx}" value="${escapeHtml(entry.tagsText)}" placeholder="标签（逗号分隔）" />
                      </div>
                    </div>
                  `,
                    )
                    .join("")}

                  <div class="ekb-field" style="margin-top:12px">
                    <label class="ekb-label">对草案不满意？继续发一句话让会话微调：</label>
                    <div class="ekb-row">
                      <input class="ekb-input ekb-grow" data-assist-followup value="${escapeHtml(state.assistFollowUp)}" placeholder="例如：拆成两张专题索引卡 / 补充错误码关联问题" />
                      <button type="button" class="ekb-btn ekb-btn-indigo" data-action="followup-assist" ${job?.state === "running" ? "disabled" : ""}>追问微调</button>
                    </div>
                  </div>
                </div>
              `
                  : ""
              }
            `
            }
          </div>
          <div class="ekb-drawer-foot">
            <button type="button" class="ekb-btn" data-close-drawer="import">关闭</button>
            ${
              state.importMode === "quick"
                ? `<button type="submit" form="ekb-quick-create-form" class="ekb-btn ekb-btn-primary">以索引形式新建保存</button>`
                : state.importMode === "folder"
                  ? state.folderDraft.preview?.files?.length
                    ? `<button type="button" class="ekb-btn ekb-btn-primary" data-action="commit-folder-import" ${state.folderDraft.busy ? "disabled" : ""}>${state.folderDraft.busy ? "正在批量建索引..." : `一键导入并建索引 (${state.folderDraft.preview.files.filter((f) => f._selected).length} 份)`}</button>`
                    : ""
                  : state.assistDraftEntries.length > 0
                    ? `<button type="button" class="ekb-btn ekb-btn-primary" data-action="commit-assist-draft">确认批量新建索引 (${state.assistDraftEntries.filter((e) => e._selected).length})</button>`
                    : ""
            }
          </div>
        </div>
      </div>
    `;
  }

  function renderMemoryDrawer() {
    if (!state.memoryDrawerOpen) return "";
    const kbs = state.overview?.kbs || [];
    const selectedSet = new Set(state.memorySelectedKeys);

    return `
      <div class="ekb-drawer-backdrop" data-close-drawer="memory">
        <div class="ekb-drawer" data-stop-prop>
          <div class="ekb-drawer-head">
            <div>
              <strong>🧠 从增强记忆库（group-memory）沉淀到外脑</strong>
              <div class="ekb-hint">纯只读扫描同机 <code>group-memory</code>，将高赞、4KB 溢出或即将衰减的温记忆一键升格为永久外脑索引卡</div>
            </div>
            <button type="button" class="ekb-btn ekb-btn-sm" data-close-drawer="memory">关闭</button>
          </div>
          <div class="ekb-drawer-body">
            <div class="ekb-row" style="margin-bottom:10px">
              <select class="ekb-select" style="width:auto;min-width:170px" data-mem-scope>
                <option value="" ${!state.memoryScopeFilter ? "selected" : ""}>全部记忆库 (${state.memoryLibraries.length})</option>
                ${state.memoryLibraries
                  .map(
                    (lib) =>
                      `<option value="${escapeHtml(lib.scope)}" ${state.memoryScopeFilter === lib.scope ? "selected" : ""}>${escapeHtml(lib.title)} (${lib.activeCount})</option>`,
                  )
                  .join("")}
              </select>
              <select class="ekb-select" style="width:auto" data-mem-kind>
                <option value="" ${!state.memoryKindFilter ? "selected" : ""}>全部类型</option>
                ${Object.entries(MEMORY_KIND_ZH)
                  .map(
                    ([k, label]) =>
                      `<option value="${k}" ${state.memoryKindFilter === k ? "selected" : ""}>${label}</option>`,
                  )
                  .join("")}
              </select>
              <input class="ekb-input ekb-grow" data-mem-search value="${escapeHtml(state.memorySearch)}" placeholder="按关键词筛选记忆..." />
            </div>
            <div class="ekb-row" style="justify-content:space-between;margin-bottom:10px">
              <label class="ekb-switch">
                <input type="checkbox" data-mem-only-candidates ${state.memoryOnlyCandidates ? "checked" : ""} />
                仅显示推荐沉淀候选（高赞 / 置顶 / 溢出 / 衰减 / 决策）
              </label>
              <button type="button" class="ekb-btn ekb-btn-sm" data-action="reload-memory-list">筛选</button>
            </div>

            ${
              state.memoryLoading
                ? `<div class="ekb-empty" style="padding:24px">正在只读扫描 group-memory 数据库...</div>`
                : state.memoryEntries.length === 0
                  ? `<div class="ekb-empty" style="padding:24px">当前筛选条件下没有可沉淀的记忆条目</div>`
                  : `
                <div class="ekb-doc-list" style="margin-bottom:14px">
                  ${state.memoryEntries
                    .map((item, idx) => {
                      const key = `${item.scope}::${item.id || idx}`;
                      const checked = selectedSet.has(key);
                      return `
                        <label class="ekb-mem-item ${checked ? "selected" : ""}">
                          <input type="checkbox" data-mem-select="${escapeHtml(key)}" ${checked ? "checked" : ""} />
                          <div style="flex:1;min-width:0">
                            <div class="ekb-row" style="margin-bottom:4px">
                              <span class="ekb-pill ${item.kind === "correction" || item.kind === "rule" ? "ekb-pill-amber" : "ekb-pill-indigo"}">${escapeHtml(MEMORY_KIND_ZH[item.kind] || item.kind)}</span>
                              <span class="ekb-pill ekb-pill-muted">${escapeHtml(item.scopeTitle)}</span>
                              ${item.pinned ? `<span class="ekb-pill ekb-pill-green">置顶</span>` : ""}
                              ${item.isOverflow ? `<span class="ekb-pill ekb-pill-teal">4KB 溢出</span>` : ""}
                              ${item.isDecaying ? `<span class="ekb-pill ekb-pill-red">衰减预警</span>` : ""}
                              ${item.helpful ? `<span class="ekb-hint">👍 ${item.helpful}</span>` : ""}
                            </div>
                            <div style="font-size:13px">${escapeHtml(item.text)}</div>
                          </div>
                        </label>
                      `;
                    })
                    .join("")}
                </div>
              `
            }

            <div class="ekb-inline-panel">
              <div class="ekb-row">
                <div class="ekb-field ekb-grow">
                  <label class="ekb-label">沉淀至目标知识库</label>
                  <select class="ekb-select" data-mem-target-kb>
                    ${kbs
                      .map(
                        (k) =>
                          `<option value="${escapeHtml(k.id)}" ${k.id === (state.memoryPromoteKbId || state.selectedKbId) ? "selected" : ""}>${escapeHtml(k.name)}</option>`,
                      )
                      .join("")}
                  </select>
                </div>
                <div class="ekb-field ekb-grow">
                  <label class="ekb-label">自定义外脑卡片标题（可选）</label>
                  <input class="ekb-input" data-mem-promote-title value="${escapeHtml(state.memoryPromoteTitle)}" placeholder="留空自动生成专题标题" />
                </div>
              </div>
              <div class="ekb-field" style="margin-bottom:0">
                <label class="ekb-label">额外标签（逗号分隔，可选）</label>
                <input class="ekb-input" data-mem-promote-tags value="${escapeHtml(state.memoryPromoteTags)}" placeholder="例如：线上规范, 排障沉淀" />
              </div>
            </div>
          </div>
          <div class="ekb-drawer-foot">
            <button type="button" class="ekb-btn" data-close-drawer="memory">关闭</button>
            <button type="button" class="ekb-btn ekb-btn-primary" data-action="commit-memory-promote" ${state.memorySelectedKeys.length === 0 ? "disabled" : ""}>
              一键升格为外脑索引卡 (${state.memorySelectedKeys.length} 条)
            </button>
          </div>
        </div>
      </div>
    `;
  }

  function renderTaskBoardDrawer() {
    if (!state.taskDrawerOpen) return "";
    const ov = state.overview;
    const kbs = ov?.kbs || [];
    const tb = ov?.taskBoardBridge || {};
    const selectedSet = new Set(state.taskSelectedKeys);
    const stagingSelectedSet = new Set(state.stagingSelectedIds);
    const isStagingTab = state.taskDrawerTab === "staging";
    const stagingRoomOptions = [];
    const seenRoomIds = new Set();
    for (const r of [...(state.stagingRooms || []), ...(ov?.rooms || [])]) {
      if (!r?.roomId || seenRoomIds.has(r.roomId)) continue;
      seenRoomIds.add(r.roomId);
      stagingRoomOptions.push(r);
    }
    const stagingDirDisplay = state.stagingDir || tb.stagingRootDir || "";
    const stagingCount = state.stagingSummary?.fileCount ?? tb.stagingFileCount ?? 0;
    const stagingBytes = state.stagingSummary?.totalBytes ?? tb.stagingBytes ?? 0;

    return `
      <div class="ekb-drawer-backdrop" data-close-drawer="task-board">
        <div class="ekb-drawer ekb-drawer-wide" data-stop-prop data-taskboard-drawer>
          <div class="ekb-drawer-head">
            <div>
              <strong>📋 任务看板协同（group-task-board · 交付沉淀与临时暂存区）</strong>
              <div class="ekb-hint">支持只读扫描看板交付产物零复制沉淀，或管理按群隔离的任务临时协作暂存稿（可随时转正拷贝进正式外脑并清理）。</div>
            </div>
            <button type="button" class="ekb-btn ekb-btn-sm" data-close-drawer="task-board">关闭</button>
          </div>
          <div class="ekb-drawer-body">
            <div class="ekb-banner ekb-banner-info">
              <div class="ekb-row">
                <span class="ekb-pill ekb-pill-teal">看板 ${tb.boardCount || 0} 个</span>
                <span class="ekb-pill ekb-pill-green">已完成 ${tb.doneTaskCount || 0} · 进行中 ${tb.activeTaskCount || 0}</span>
                <span class="ekb-pill ekb-pill-amber">🧪 暂存稿 ${tb.stagingFileCount || 0} 份 · ${escapeHtml(formatBytes(tb.stagingBytes || 0))}</span>
                <span class="ekb-pill ${tb.mcpRunning ? "ekb-pill-green" : "ekb-pill-amber"}">
                  看板 MCP ${tb.mcpRunning ? `在线 :${tb.mcpPort || ""}` : "离线（只读沉淀照常可用）"}
                </span>
              </div>
              <span class="ekb-hint">自动去重 · 暂存与正式外脑隔离</span>
            </div>

            <div class="ekb-subtabs" style="margin-bottom:12px">
              <button type="button" class="ekb-subtab ${!isStagingTab ? "active" : ""}" data-tb-subtab="deliverables">
                📦 已完成交付沉淀 (${tb.pendingDeliverableCount || 0})
              </button>
              <button type="button" class="ekb-subtab ${isStagingTab ? "active" : ""}" data-tb-subtab="staging">
                🧪 临时协作暂存区 (${tb.stagingFileCount || 0})
              </button>
            </div>

            ${
              !isStagingTab
                ? `
            <div class="ekb-toolbar" style="margin-bottom:10px">
              <select class="ekb-select" data-tb-room>
                <option value="" ${!state.taskRoomFilter ? "selected" : ""}>全部群聊看板</option>
                ${(state.taskBoardRooms || [])
                  .map(
                    (r) =>
                      `<option value="${escapeHtml(r.roomId)}" ${state.taskRoomFilter === r.roomId ? "selected" : ""}>${escapeHtml(r.title)}</option>`,
                  )
                  .join("")}
              </select>
              <select class="ekb-select" data-tb-status>
                <option value="deliverable" ${state.taskStatusFilter === "deliverable" ? "selected" : ""}>含交付产物 / 已完成</option>
                <option value="done" ${state.taskStatusFilter === "done" ? "selected" : ""}>仅已完成</option>
                <option value="active" ${state.taskStatusFilter === "active" ? "selected" : ""}>进行中 / 阻塞 / 待办</option>
                <option value="all" ${state.taskStatusFilter === "all" ? "selected" : ""}>全部任务</option>
              </select>
              <input class="ekb-input ekb-grow" data-tb-search value="${escapeHtml(state.taskSearch)}" placeholder="按任务标题、#编号、负责人或产物路径搜索..." />
              <label class="ekb-switch">
                <input type="checkbox" data-tb-only-unpromoted ${state.taskOnlyUnpromoted ? "checked" : ""} />
                仅未入库
              </label>
              <button type="button" class="ekb-btn ekb-btn-sm" data-action="reload-taskboard-list">筛选</button>
            </div>

            ${
              state.taskLoading
                ? `<div class="ekb-empty" style="padding:24px">正在只读扫描任务看板交付产物...</div>`
                : state.taskDeliverables.length === 0
                  ? `<div class="ekb-empty" style="padding:24px">当前筛选条件下暂无待沉淀的任务交付（可取消勾选「仅未入库」查看历史已入库记录）</div>`
                  : `
                <div class="ekb-doc-list" style="margin-bottom:14px">
                  ${state.taskDeliverables
                    .map((item) => {
                      const key = `${item.roomId}::${item.id}`;
                      const checked = selectedSet.has(key);
                      const statusPill =
                        item.status === "done"
                          ? "ekb-pill-green"
                          : item.status === "blocked"
                            ? "ekb-pill-red"
                            : item.status === "in_progress"
                              ? "ekb-pill-amber"
                              : "ekb-pill-muted";
                      return `
                        <label class="ekb-mem-item ${checked ? "selected" : ""}" data-tb-item="${escapeHtml(key)}">
                          <input type="checkbox" data-tb-select="${escapeHtml(key)}" ${checked ? "checked" : ""} />
                          <div style="flex:1;min-width:0">
                            <div class="ekb-row" style="margin-bottom:4px">
                              <span class="ekb-pill ${statusPill}">#${item.shortId} · ${escapeHtml(TASK_STATUS_ZH[item.status] || item.status)}</span>
                              <span class="ekb-pill ekb-pill-muted">${escapeHtml(item.roomTitle)}</span>
                              ${item.assignee ? `<span class="ekb-hint">负责人：${escapeHtml(item.assignee)}</span>` : ""}
                              ${item.alreadyInKb ? `<span class="ekb-pill ekb-pill-teal" data-tb-already-badge>✓ 已入库</span>` : `<span class="ekb-pill ekb-pill-indigo">待沉淀</span>`}
                            </div>
                            <div style="font-size:13.5px;font-weight:700">${escapeHtml(item.title)}</div>
                            ${item.progressNote ? `<div class="ekb-hint" style="margin-top:3px">进展：${escapeHtml(item.progressNote)}</div>` : ""}
                            ${item.detailExcerpt ? `<div style="font-size:12.5px;color:var(--ekb-text-muted);margin-top:3px">${escapeHtml(item.detailExcerpt)}${item.detail && item.detail.length > 260 ? "…" : ""}</div>` : ""}
                            ${
                              item.artifacts?.length
                                ? `<div class="ekb-tb-artifacts">
                                    ${item.artifacts
                                      .map(
                                        (art) => `
                                      <div class="ekb-tb-art-row">
                                        <span class="ekb-preview-path" title="${escapeHtml(art.path)}">📎 ${escapeHtml(art.label ? `${art.label}: ` : "")}${escapeHtml(art.path)}</span>
                                        ${
                                          art.alreadyInKb
                                            ? `<span class="ekb-pill ekb-pill-teal">已入库</span>`
                                            : art.isUrl || art.existsLocal
                                              ? `<span class="ekb-pill ekb-pill-indigo">零复制建卡</span>`
                                              : `<span class="ekb-pill ekb-pill-amber">仅路径登记</span>`
                                        }
                                      </div>
                                    `,
                                      )
                                      .join("")}
                                  </div>`
                                : ""
                            }
                          </div>
                        </label>
                      `;
                    })
                    .join("")}
                </div>
              `
            }

            <div class="ekb-inline-panel">
              <div class="ekb-row">
                <div class="ekb-field ekb-grow">
                  <label class="ekb-label">沉淀至目标知识库</label>
                  <select class="ekb-select" data-tb-target-kb>
                    ${kbs
                      .map(
                        (k) =>
                          `<option value="${escapeHtml(k.id)}" ${k.id === (state.taskPromoteKbId || state.selectedKbId) ? "selected" : ""}>${escapeHtml(k.name)}</option>`,
                      )
                      .join("")}
                  </select>
                </div>
                <div class="ekb-field ekb-grow">
                  <label class="ekb-label">附加标签（逗号分隔，可选）</label>
                  <input class="ekb-input" data-tb-promote-tags value="${escapeHtml(state.taskPromoteTags)}" placeholder="例如：迭代交付, 架构方案" />
                </div>
              </div>
              <label class="ekb-switch">
                <input type="checkbox" data-tb-include-summary ${state.taskIncludeSummary ? "checked" : ""} />
                任务包含详细结论时同时生成任务总结卡并自动 <code>[[wikilinks]]</code> 互链所有交付产物
              </label>
            </div>
            `
                : `
            <div data-tb-staging-panel>
              <div class="ekb-toolbar" style="margin-bottom:10px">
                <select class="ekb-select" data-staging-room>
                  <option value="" ${!state.stagingRoomFilter ? "selected" : ""}>全部群聊暂存区</option>
                  ${stagingRoomOptions
                    .map(
                      (r) =>
                        `<option value="${escapeHtml(r.roomId)}" ${state.stagingRoomFilter === r.roomId ? "selected" : ""}>${escapeHtml(r.title)}</option>`,
                    )
                    .join("")}
                </select>
                <input class="ekb-input ekb-grow" data-staging-search value="${escapeHtml(state.stagingSearch)}" placeholder="按暂存稿标题、文件名、#任务号或正文搜索..." />
                <button type="button" class="ekb-btn ekb-btn-sm" data-action="reload-staging-list">筛选</button>
                <button type="button" class="ekb-btn ekb-btn-sm ekb-btn-indigo" data-action="toggle-new-staging">
                  ${state.stagingNewOpen ? "收起新建" : "+ 新建暂存草稿"}
                </button>
              </div>

              <div class="ekb-staging-path-bar">
                <div style="min-width:0;flex:1">
                  <div class="ekb-row" style="gap:6px;margin-bottom:2px">
                    <strong style="font-size:12px">隔离暂存目录（按群懒创建 · 绝不污染正式知识库）</strong>
                    <span class="ekb-pill ekb-pill-amber">${stagingCount} 份 · ${escapeHtml(formatBytes(stagingBytes))}</span>
                  </div>
                  <div class="ekb-doc-path" title="${escapeHtml(stagingDirDisplay)}">${escapeHtml(stagingDirDisplay || "首次写入时按群自动创建")}</div>
                </div>
                ${stagingDirDisplay ? `<button type="button" class="ekb-btn ekb-btn-sm" data-copy-text="${escapeHtml(stagingDirDisplay)}">复制路径</button>` : ""}
              </div>

              ${
                state.stagingNewOpen
                  ? `
                <form class="ekb-inline-panel" data-form="create-staging-draft" style="margin-bottom:12px">
                  <div class="ekb-row" style="margin-bottom:8px">
                    <div class="ekb-field ekb-grow">
                      <label class="ekb-label">所属群聊</label>
                      <select class="ekb-select" name="roomId" required>
                        ${stagingRoomOptions
                          .map(
                            (r) =>
                              `<option value="${escapeHtml(r.roomId)}" ${r.roomId === state.stagingNewDraft.roomId ? "selected" : ""}>${escapeHtml(r.title)}</option>`,
                          )
                          .join("")}
                      </select>
                    </div>
                    <div class="ekb-field" style="width:130px">
                      <label class="ekb-label">关联任务 #编号</label>
                      <input class="ekb-input" name="taskShortId" type="number" min="0" value="${escapeHtml(state.stagingNewDraft.taskShortId)}" placeholder="留空=群共享" />
                    </div>
                    <div class="ekb-field ekb-grow">
                      <label class="ekb-label">文件名（如 draft.md）</label>
                      <input class="ekb-input" name="fileName" value="${escapeHtml(state.stagingNewDraft.fileName)}" placeholder="task-notes.md" required />
                    </div>
                  </div>
                  <div class="ekb-row" style="margin-bottom:8px">
                    <div class="ekb-field ekb-grow">
                      <label class="ekb-label">草稿标题（可选，留空自动从首行提取）</label>
                      <input class="ekb-input" name="title" value="${escapeHtml(state.stagingNewDraft.title)}" placeholder="例如：网关灰度压测临时排查记录" />
                    </div>
                    <div class="ekb-field ekb-grow">
                      <label class="ekb-label">协作备注（可选）</label>
                      <input class="ekb-input" name="notes" value="${escapeHtml(state.stagingNewDraft.notes)}" placeholder="待评审事项或协同分工" />
                    </div>
                  </div>
                  <div class="ekb-field" style="margin-bottom:8px">
                    <label class="ekb-label">草稿正文（支持 Markdown / JSON / 文本，自动全文分块可被同群检索）</label>
                    <textarea class="ekb-textarea" name="content" rows="4" required placeholder="# 临时协作草案&#10;&#10;记录多 Agent 或成员协作中的中间结论...">${escapeHtml(state.stagingNewDraft.content)}</textarea>
                  </div>
                  <div class="ekb-row" style="justify-content:flex-end">
                    <button type="button" class="ekb-btn ekb-btn-sm" data-action="toggle-new-staging">取消</button>
                    <button type="submit" class="ekb-btn ekb-btn-sm ekb-btn-primary">写入临时暂存区</button>
                  </div>
                </form>
              `
                  : ""
              }

              ${
                state.stagingLoading
                  ? `<div class="ekb-empty" style="padding:24px">正在读取临时协作暂存区...</div>`
                  : state.stagingItems.length === 0
                    ? `<div class="ekb-empty" style="padding:24px">当前暂无临时协作暂存稿。Agent 可调用 MCP <code>kb_task_staging(action="write")</code> 写入任务中间产物，也可点击上方「+ 新建暂存草稿」。</div>`
                    : `
                  <div class="ekb-doc-list" style="margin-bottom:14px">
                    ${state.stagingItems
                      .map((item) => {
                        const checked = stagingSelectedSet.has(item.docId);
                        const taskStatusPill =
                          item.taskStatus === "done"
                            ? "ekb-pill-green"
                            : item.taskStatus === "blocked"
                              ? "ekb-pill-red"
                              : item.taskStatus === "in_progress"
                                ? "ekb-pill-amber"
                                : "ekb-pill-muted";
                        return `
                          <div class="ekb-mem-item ${checked ? "selected" : ""}" data-staging-item="${escapeHtml(item.docId)}">
                            <input type="checkbox" data-staging-select="${escapeHtml(item.docId)}" ${checked ? "checked" : ""} style="margin-top:3px" />
                            <div style="flex:1;min-width:0">
                              <div class="ekb-row" style="justify-content:space-between;margin-bottom:4px">
                                <div class="ekb-row">
                                  <span class="ekb-pill ekb-pill-amber">${item.taskShortId > 0 ? `#${item.taskShortId}` : "群共享"}</span>
                                  ${item.taskStatus ? `<span class="ekb-pill ${taskStatusPill}">${escapeHtml(TASK_STATUS_ZH[item.taskStatus] || item.taskStatus)}</span>` : ""}
                                  <span class="ekb-pill ekb-pill-muted">${escapeHtml(item.roomTitle || item.roomId?.slice(0, 8) || "")}</span>
                                  <span class="ekb-tag">v${item.version || 1}</span>
                                  <span class="ekb-hint">${escapeHtml(formatBytes(item.fileSize || 0))}</span>
                                  ${item.alreadyPromoted ? `<span class="ekb-pill ekb-pill-teal" data-staging-promoted-badge>✓ 已转正</span>` : ""}
                                </div>
                                <button type="button" class="ekb-btn ekb-btn-sm ekb-btn-danger" data-staging-delete="${escapeHtml(item.docId)}">删除</button>
                              </div>
                              <div style="font-size:13.5px;font-weight:700">[${escapeHtml(item.shortId)}] ${escapeHtml(item.title)}</div>
                              ${item.summary ? `<div style="font-size:12.5px;color:var(--ekb-text-muted);margin-top:3px">${escapeHtml(item.summary)}</div>` : ""}
                              ${item.filePath ? `<div class="ekb-doc-path" style="margin-top:4px" title="${escapeHtml(item.filePath)}">${escapeHtml(item.filePath)}</div>` : ""}
                            </div>
                          </div>
                        `;
                      })
                      .join("")}
                  </div>
                `
              }

              <div class="ekb-inline-panel">
                <div class="ekb-row">
                  <div class="ekb-field ekb-grow">
                    <label class="ekb-label">转正至目标正式知识库（自动拷贝至正式 vault/，清理暂存不影响定稿）</label>
                    <select class="ekb-select" data-staging-target-kb>
                      ${kbs
                        .map(
                          (k) =>
                            `<option value="${escapeHtml(k.id)}" ${k.id === (state.stagingPromoteKbId || state.selectedKbId) ? "selected" : ""}>${escapeHtml(k.name)}</option>`,
                        )
                        .join("")}
                    </select>
                  </div>
                  <div class="ekb-field ekb-grow">
                    <label class="ekb-label">转正附加标签（逗号分隔，可选）</label>
                    <input class="ekb-input" data-staging-promote-tags value="${escapeHtml(state.stagingPromoteTags)}" placeholder="例如：评审定稿, 架构方案" />
                  </div>
                </div>
                <label class="ekb-switch">
                  <input type="checkbox" data-staging-remove-after ${state.stagingRemoveAfterPromote ? "checked" : ""} />
                  转正拷贝入正式库后同时清理该暂存副本
                </label>
              </div>
            </div>
            `
            }
          </div>
          <div class="ekb-drawer-foot" style="justify-content:space-between">
            ${
              isStagingTab
                ? `
              <button type="button" class="ekb-btn ekb-btn-sm" data-action="cleanup-completed-staging" title="仅清理任务看板中已标记为已完成/已取消任务的临时草稿，不影响正式库已转正文件">
                🧹 清理已完成任务草稿
              </button>
              <div class="ekb-row">
                <button type="button" class="ekb-btn" data-close-drawer="task-board">关闭</button>
                <button type="button" class="ekb-btn ekb-btn-primary" data-action="commit-staging-promote" ${state.stagingSelectedIds.length === 0 ? "disabled" : ""}>
                  转正到正式外脑 (${state.stagingSelectedIds.length} 项)
                </button>
              </div>
            `
                : `
              <span></span>
              <div class="ekb-row">
                <button type="button" class="ekb-btn" data-close-drawer="task-board">关闭</button>
                <button type="button" class="ekb-btn ekb-btn-primary" data-action="commit-taskboard-promote" ${state.taskSelectedKeys.length === 0 ? "disabled" : ""}>
                  一键沉淀入外脑 (${state.taskSelectedKeys.length} 项任务)
                </button>
              </div>
            `
            }
          </div>
        </div>
      </div>
    `;
  }

  function render() {
    if (disposed) return;
    const contentHtml = !state.overview
      ? `<div class="ekb-card"><div class="ekb-empty">正在加载外脑知识库...</div></div>`
      : state.tab === "kbs"
        ? renderKbsTab()
        : state.tab === "rooms"
          ? renderRoomsTab()
          : state.tab === "hitTest"
            ? renderHitTestTab()
            : state.tab === "models"
              ? renderModelsTab()
              : renderMcpTab();

    syncHostAttributes();
    root.innerHTML = `
      <div class="ekb-root" data-ekb-theme="${escapeHtml(state.colorScheme)}" data-color-scheme="${escapeHtml(state.colorScheme)}" data-host-target="${escapeHtml(state.hostTarget)}">
        <div class="ekb-shell">
          ${renderTopBar()}
          ${
            state.error
              ? `<div class="ekb-banner ekb-banner-error" role="alert"><span>${escapeHtml(state.error)}</span><button type="button" class="ekb-btn ekb-btn-sm" data-action="dismiss-error">关闭</button></div>`
              : ""
          }
          ${renderNavTabs()}
          ${contentHtml}
        </div>
        ${renderDetailDrawer()}
        ${renderImportDrawer()}
        ${renderMemoryDrawer()}
        ${renderTaskBoardDrawer()}
        <div class="ekb-toast" data-ekb-toast ${state.toast ? "" : "hidden"}>${escapeHtml(state.toast || "")}</div>
      </div>
    `;
    bindEvents();
  }

  // -------------------- Event Wiring --------------------

  async function handleFileUploadForMode(files, mode) {
    if (mode === "quick") syncQuickDraftFromDom();
    const targetKbId = state.quickDraft.kbId || state.selectedKbId || state.overview?.kbs?.[0]?.id;
    if (!targetKbId) {
      setError("请先选择一个知识库");
      return;
    }
    for (const file of files) {
      if (file.size > CLIENT_MAX_UPLOAD_BYTES) {
        setError(`文件 ${file.name}（${formatBytes(file.size)}）超过 50 MiB 上限，建议使用本机路径引用模式（零复制）`);
        continue;
      }
      try {
        const base64Data = await readFileAsBase64(file);
        const uploaded = await invoke("doc.upload", {
          kbId: targetKbId,
          fileName: file.name,
          base64Data,
        });
        if (mode === "quick") {
          state.quickDraft = {
            ...state.quickDraft,
            kbId: targetKbId,
            sourceType: "vault_file",
            filePath: uploaded.filePath,
            vaultRelPath: uploaded.vaultRelPath,
            ext: uploaded.ext,
            title: state.quickDraft.title || uploaded.titleHint,
            summary: state.quickDraft.summary || uploaded.summaryHint,
            outlineText: state.quickDraft.outlineText || outlineToEditorText(uploaded.outline),
          };
          showToast(`已保存 ${file.name} 到托管目录，可直接新建索引`);
        } else {
          state.assistFiles.push(uploaded);
          showToast(`已加入待整理文件：${file.name}`);
        }
        render();
      } catch (err) {
        setError(err);
      }
    }
  }

  function bindEvents() {
    // Tabs
    root.querySelectorAll("[data-tab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.tab = btn.getAttribute("data-tab");
        render();
      });
    });

    // Global actions
    root.querySelectorAll("[data-action]").forEach((el) => {
      el.addEventListener("click", async () => {
        const act = el.getAttribute("data-action");
        if (act === "refresh") {
          await refreshOverview();
          showToast("已刷新");
        } else if (act === "dismiss-error") {
          state.error = null;
          render();
        } else if (act === "open-import-quick") {
          openImportDrawer("quick");
        } else if (act === "open-import-folder") {
          openImportDrawer("folder");
        } else if (act === "open-import-assist") {
          openImportDrawer("assist");
        } else if (act === "open-memory-drawer") {
          openMemoryDrawer();
        } else if (act === "open-taskboard-drawer") {
          openTaskBoardDrawer();
        } else if (act === "reload-taskboard-list") {
          await loadTaskDeliverables();
        } else if (act === "reload-staging-list") {
          await loadTaskStagingItems();
        } else if (act === "toggle-new-staging") {
          state.stagingNewOpen = !state.stagingNewOpen;
          if (state.stagingNewOpen && !state.stagingNewDraft.roomId && (state.stagingRooms.length || state.overview?.rooms?.length)) {
            state.stagingNewDraft.roomId = state.stagingRooms[0]?.roomId || state.overview.rooms[0]?.roomId || "";
          }
          render();
        } else if (act === "cleanup-completed-staging") {
          try {
            const res = await invoke("taskBoard.stagingCleanup", {
              roomId: state.stagingRoomFilter || "",
              cleanupCompleted: true,
            });
            await loadTaskStagingItems();
            await refreshOverview({ reloadDocs: false });
            showToast(
              res.removedCount > 0
                ? `已清理 ${res.removedCount} 份已完成任务草稿（释放 ${formatBytes(res.freedBytes || 0)}，正式库已转正文件不受影响）`
                : "当前没有可清理的已完成任务草稿",
            );
          } catch (err) {
            setError(err);
          }
        } else if (act === "commit-staging-promote") {
          if (!state.stagingSelectedIds.length) {
            setError("请至少勾选 1 份暂存草稿");
            return;
          }
          try {
            const targetKbId = state.stagingPromoteKbId || state.selectedKbId || state.overview?.kbs?.[0]?.id;
            const res = await invoke("taskBoard.stagingPromote", {
              docIds: state.stagingSelectedIds,
              kbId: targetKbId,
              tags: state.stagingPromoteTags,
              removeStaging: state.stagingRemoveAfterPromote,
              autoEmbed: Boolean(state.overview?.defaultEmbedding),
            });
            state.stagingSelectedIds = [];
            state.selectedKbId = targetKbId || state.selectedKbId;
            await loadTaskStagingItems();
            await refreshOverview();
            showToast(
              `已转正 ${res.promotedCount} 份暂存稿到正式外脑（独立拷贝入 vault/）${res.removedStagingCount ? `，并清理 ${res.removedStagingCount} 份临时副本` : ""}`,
            );
          } catch (err) {
            setError(err);
          }
        } else if (act === "commit-taskboard-promote") {
          const selectedSet = new Set(state.taskSelectedKeys);
          const chosen = state.taskDeliverables.filter((item) => selectedSet.has(`${item.roomId}::${item.id}`));
          if (!chosen.length) {
            setError("请至少勾选 1 项任务交付");
            return;
          }
          try {
            const res = await invoke("taskBoard.promoteDeliverables", {
              kbId: state.taskPromoteKbId || state.selectedKbId,
              items: chosen,
              tags: state.taskPromoteTags,
              includeTaskSummary: state.taskIncludeSummary,
              autoEmbed: Boolean(state.overview?.defaultEmbedding),
            });
            state.taskDrawerOpen = false;
            state.taskSelectedKeys = [];
            state.selectedKbId = state.taskPromoteKbId || state.selectedKbId;
            await refreshOverview();
            showToast(
              `已沉淀 ${res.createdCount} 张外脑索引卡${res.skippedCount ? `（去重跳过 ${res.skippedCount} 项）` : ""}`,
            );
          } catch (err) {
            setError(err);
          }
        } else if (act === "preview-local-folder") {
          await previewLocalFolderDraft();
        } else if (act === "folder-select-all" || act === "folder-select-none") {
          if (state.folderDraft.preview?.files) {
            const val = act === "folder-select-all";
            for (const f of state.folderDraft.preview.files) f._selected = val;
            render();
          }
        } else if (act === "commit-folder-import") {
          await commitFolderImportDraft();
        } else if (act === "hand-pdfs-to-assist") {
          const pdfs = state.folderDraft.lastResult?.pdfPaths || [];
          for (const fp of pdfs) {
            if (!state.assistFiles.some((x) => x.filePath === fp)) {
              state.assistFiles.push({
                sourceType: "file_ref",
                filePath: fp,
                ext: ".pdf",
                titleHint: fp.split(/[\\/]/u).pop() || fp,
              });
            }
          }
          state.assistPrompt =
            state.assistPrompt ||
            "请阅读上述批量导入的 PDF 文件，为每份 PDF 生成准确的中文摘要、章节页码大纲（如 P1-P10）与 3~5 个群聊高频提问。";
          openImportDrawer("assist");
        } else if (act === "preview-nav-card") {
          await loadNavCardPreview(el.getAttribute("data-room-id"));
        } else if (act === "apply-nav-card") {
          await applyNavCardSync(el.getAttribute("data-room-id"), { remove: false });
        } else if (act === "remove-nav-card") {
          await applyNavCardSync(el.getAttribute("data-room-id"), { remove: true });
        } else if (act === "reload-memory-list") {
          await loadMemoryEntries();
        } else if (act === "commit-memory-promote") {
          const selectedSet = new Set(state.memorySelectedKeys);
          const chosen = state.memoryEntries.filter(
            (item, idx) => selectedSet.has(`${item.scope}::${item.id || idx}`),
          );
          if (!chosen.length) {
            setError("请至少勾选 1 条群记忆");
            return;
          }
          try {
            const res = await invoke("memory.promote", {
              kbId: state.memoryPromoteKbId || state.selectedKbId,
              entries: chosen,
              title: state.memoryPromoteTitle,
              tags: state.memoryPromoteTags,
              autoEmbed: Boolean(state.overview?.defaultEmbedding),
            });
            state.memoryDrawerOpen = false;
            state.memorySelectedKeys = [];
            state.selectedKbId = res.document?.kbId || state.selectedKbId;
            await refreshOverview();
            showToast(`已将 ${chosen.length} 条群记忆沉淀为外脑索引卡 [${res.document?.shortId}]`);
          } catch (err) {
            setError(err);
          }
        } else if (act === "toggle-new-kb") {
          state.showNewKbForm = !state.showNewKbForm;
          render();
        } else if (act === "toggle-edit-kb") {
          const kbId = el.getAttribute("data-kb-id");
          state.editingKbId = state.editingKbId === kbId || !kbId ? null : kbId;
          state.importKbJsonOpen = false;
          render();
        } else if (act === "toggle-import-kb") {
          state.importKbJsonOpen = !state.importKbJsonOpen;
          state.editingKbId = null;
          render();
        } else if (act === "export-kb") {
          const kbId = el.getAttribute("data-kb-id");
          try {
            const payload = await invoke("kb.export", { kbId });
            const fname = `${payload.knowledgeBase?.slug || "external-brain"}-backup.json`;
            const ok = downloadJsonFile(fname, payload);
            if (ok) {
              showToast(`已导出 ${payload.documents?.length || 0} 条索引卡至 ${fname}`);
            } else {
              await copyToClipboard(JSON.stringify(payload, null, 2));
              showToast("已复制知识库 JSON 备份到剪贴板");
            }
          } catch (err) {
            setError(err);
          }
        } else if (act === "unlink-import-gap") {
          state.quickDraft.resolveGapId = "";
          state.quickDraft.resolveGapQuery = "";
          state.assistResolveGapId = "";
          state.assistResolveGapQuery = "";
          render();
        } else if (act === "clear-open-gaps") {
          if (el.dataset.confirmed !== "1") {
            el.dataset.confirmed = "1";
            el.textContent = "确认清空?";
            return;
          }
          await invoke("gaps.clear", { status: "open" });
          await refreshOverview({ reloadDocs: false });
          showToast("已清空待补齐知识缺口");
        } else if (act === "check-health") {
          const kbId = el.getAttribute("data-kb-id");
          const res = await invoke("doc.checkHealth", { kbId });
          await refreshOverview();
          showToast(`已检查 ${res.checked} 条索引，发现 ${res.changes.length} 处状态变更`);
        } else if (act === "embed-kb") {
          const kbId = el.getAttribute("data-kb-id");
          showToast("正在构建向量索引...");
          try {
            const res = await invoke("kb.embed", { kbId });
            await refreshOverview();
            showToast(`向量化完成：${res.docCount} 份文档 / ${res.segmentCount} 段`);
          } catch (err) {
            setError(err);
          }
        } else if (act === "copy-kb-mcp") {
          const slug = el.getAttribute("data-kb-slug");
          const port = state.overview?.mcp?.port || state.overview?.settings?.mcpPort || 39745;
          const url = `http://127.0.0.1:${port}/mcp/kb/${encodeURIComponent(slug)}`;
          await copyToClipboard(url);
          showToast(`已复制单库 MCP 地址：${url}`);
        } else if (act === "delete-kb") {
          const kbId = el.getAttribute("data-kb-id");
          if (el.dataset.confirmed !== "1") {
            el.dataset.confirmed = "1";
            el.textContent = "确认删除?";
            return;
          }
          await invoke("kb.delete", { kbId });
          state.selectedKbId = null;
          await refreshOverview();
          showToast("已删除知识库");
        } else if (act === "apply-manual-room") {
          const input = root.querySelector("[data-manual-room]");
          state.manualRoomId = String(input?.value || "").trim();
          state.selectedRoomId = "";
          state.navSyncPreview = null;
          render();
        } else if (act === "toggle-hit-mcp-preview") {
          state.hitShowMcpPreview = !state.hitShowMcpPreview;
          render();
        } else if (act === "reset-model-form") {
          state.modelDraft = {
            id: "",
            kind: "embedding",
            name: "",
            provider: "ollama",
            baseUrl: "http://127.0.0.1:11434/v1",
            apiKey: "",
            modelName: "bge-m3",
            isDefault: true,
          };
          render();
        } else if (act === "clear-token") {
          await invoke("settings.apply", { mcpToken: "" });
          await refreshOverview({ reloadDocs: false });
          showToast("已清除 MCP Bearer Token");
        } else if (act === "clear-doc-search") {
          state.docQuery = "";
          await loadDocs(state.selectedKbId);
        } else if (act === "reset-doc-filters") {
          state.docQuery = "";
          state.docExtFilter = "";
          state.docStatusFilter = "";
          await loadDocs(state.selectedKbId);
        } else if (act === "inspect-quick-path") {
          syncQuickDraftFromDom();
          const fp = state.quickDraft.filePath.trim();
          if (!fp) return;
          try {
            const info = await invoke("doc.inspectPath", { filePath: fp });
            state.quickDraft = {
              ...state.quickDraft,
              sourceType: info.sourceType,
              filePath: info.filePath,
              ext: info.ext,
              title: state.quickDraft.title || info.titleHint,
              summary: state.quickDraft.summary || info.summaryHint,
              outlineText: state.quickDraft.outlineText || outlineToEditorText(info.outline),
            };
            showToast(info.isPlainText ? "已提取文本元信息与标题大纲" : "已登记原文件元信息（PDF 零解析）");
            render();
          } catch (err) {
            setError(err);
          }
        } else if (act === "redetect-assist") {
          const info = await invoke("assist.info", { forceRefresh: true });
          if (state.overview) state.overview.assist = info;
          if (info.defaultHarnessId) state.assistHarnessId = info.defaultHarnessId;
          render();
        } else if (act === "add-assist-path") {
          const input = root.querySelector("[data-assist-path-input]");
          const raw = String(input?.value || "").trim();
          if (!raw) return;
          try {
            const info = await invoke("doc.inspectPath", { filePath: raw });
            state.assistFiles.push(info);
            render();
          } catch {
            state.assistFiles.push({ sourceType: "file_ref", filePath: raw, ext: "", titleHint: raw });
            render();
          }
        } else if (act === "start-assist" || act === "followup-assist") {
          const isFollowUp = act === "followup-assist";
          const followText = root.querySelector("[data-assist-followup]")?.value?.trim() || state.assistFollowUp;
          if (isFollowUp && !followText) {
            setError("请输入微调指令");
            return;
          }
          try {
            const targetKbId =
              root.querySelector("[data-assist-target-kb]")?.value ||
              state.quickDraft.kbId ||
              state.selectedKbId;
            const job = await invoke("assist.start", {
              files: state.assistFiles,
              targetKbId,
              userPrompt: state.assistPrompt,
              harnessId: state.assistHarnessId,
              previousDraft: isFollowUp
                ? {
                    assistantNote: state.assistNote,
                    entries: state.assistDraftEntries.map((e) => ({
                      title: e.title,
                      filePath: e.filePath,
                      sourceType: e.sourceType,
                      recommendedKbSlug: e.recommendedKbSlug,
                      summary: e.summary,
                      outline: parseOutlineEditorText(e.outlineText),
                      problems: String(e.problemsText || "").split(/\r?\n/u).filter(Boolean),
                      tags: String(e.tagsText || "").split(/[,，]/u).map((s) => s.trim()).filter(Boolean),
                      notes: e.notes || "",
                    })),
                  }
                : null,
              followUpInstruction: isFollowUp ? followText : "",
            });
            state.assistJob = job;
            if (isFollowUp) state.assistFollowUp = "";
            render();
            scheduleAssistPoll(job.jobId);
          } catch (err) {
            setError(err);
          }
        } else if (act === "open-assist-thread") {
          const threadId = el.getAttribute("data-thread-id") || state.assistJob?.threadId || "";
          const openThread = getOpenThread();
          if (threadId && openThread) {
            try {
              await openThread(threadId);
            } catch (err) {
              setError(err);
            }
          }
        } else if (act === "cancel-assist") {
          if (state.assistJob?.jobId) {
            stopAssistPolling();
            const res = await invoke("assist.cancel", { jobId: state.assistJob.jobId });
            state.assistJob = res.job || { ...state.assistJob, state: "cancelled" };
            render();
          }
        } else if (act === "commit-assist-draft") {
          const chosen = state.assistDraftEntries.filter((e) => e._selected);
          if (!chosen.length) {
            setError("请至少勾选一条索引草案");
            return;
          }
          try {
            const res = await invoke("doc.createBatch", {
              defaultKbId: state.quickDraft.kbId || state.selectedKbId,
              resolveGapId: state.assistResolveGapId || undefined,
              entries: chosen.map((e) => ({
                title: e.title,
                filePath: e.filePath,
                vaultRelPath: e.vaultRelPath || "",
                sourceType: e.sourceType,
                ext: e.ext,
                recommendedKbSlug: e.recommendedKbSlug,
                summary: e.summary,
                outline: parseOutlineEditorText(e.outlineText),
                problems: String(e.problemsText || "").split(/\r?\n/u).map((s) => s.trim()).filter(Boolean),
                tags: String(e.tagsText || "").split(/[,，]/u).map((s) => s.trim()).filter(Boolean),
                notes: e.notes || "",
              })),
            });
            state.importOpen = false;
            state.assistFiles = [];
            state.assistDraftEntries = [];
            state.assistJob = null;
            state.assistResolveGapId = "";
            state.assistResolveGapQuery = "";
            await refreshOverview();
            showToast(`已成功批量新建 ${res.createdCount} 条外脑索引`);
          } catch (err) {
            setError(err);
          }
        } else if (act === "preview-doc-excerpt") {
          const docId = el.getAttribute("data-doc-id");
          try {
            state.detailExcerpt = await invoke("doc.readContent", { docId, maxLines: 60 });
            render();
          } catch (err) {
            setError(err);
          }
        } else if (act === "build-doc-chunks") {
          const docId = el.getAttribute("data-doc-id");
          try {
            const res = await invoke("doc.buildChunks", { docId });
            state.detailDoc = res.document;
            await refreshOverview();
            showToast(`已生成 ${res.document.segments.length} 个分段`);
          } catch (err) {
            setError(err);
          }
        } else if (act === "embed-doc") {
          const docId = el.getAttribute("data-doc-id");
          try {
            const res = await invoke("doc.embed", { docId });
            await openDetailDrawer(docId, "segments");
            await refreshOverview({ reloadDocs: true });
            showToast(`已向量化 ${res.embeddedCount} 个分段（${res.dim} 维）`);
          } catch (err) {
            setError(err);
          }
        }
      });
    });

    // Copy buttons
    root.querySelectorAll("[data-copy-text]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const text = btn.getAttribute("data-copy-text") || "";
        await copyToClipboard(text);
        showToast(t("btn.copied"));
      });
    });

    // Select KB
    root.querySelectorAll("[data-select-kb]").forEach((el) => {
      el.addEventListener("click", () => {
        state.selectedKbId = el.getAttribute("data-select-kb");
        void loadDocs(state.selectedKbId);
      });
    });

    // Search & filter docs
    const docSearch = root.querySelector("[data-doc-search]");
    if (docSearch) {
      docSearch.addEventListener("input", () => {
        state.docQuery = docSearch.value;
      });
      docSearch.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          state.docQuery = docSearch.value;
          void loadDocs(state.selectedKbId);
        }
      });
      docSearch.addEventListener("change", () => {
        state.docQuery = docSearch.value;
        void loadDocs(state.selectedKbId);
      });
    }
    const docExt = root.querySelector("[data-doc-ext]");
    if (docExt) {
      docExt.addEventListener("change", () => {
        state.docExtFilter = docExt.value;
        void loadDocs(state.selectedKbId);
      });
    }
    const docStatusFilter = root.querySelector("[data-doc-status-filter]");
    if (docStatusFilter) {
      docStatusFilter.addEventListener("change", () => {
        state.docStatusFilter = docStatusFilter.value;
        render();
      });
    }

    // Doc card actions
    root.querySelectorAll("[data-open-doc]").forEach((btn) => {
      btn.addEventListener("click", () => void openDetailDrawer(btn.getAttribute("data-open-doc"), "edit"));
    });
    root.querySelectorAll("[data-open-doc-related]").forEach((btn) => {
      btn.addEventListener("click", () => void openDetailDrawer(btn.getAttribute("data-open-doc-related"), "related"));
    });
    root.querySelectorAll("[data-open-doc-md]").forEach((btn) => {
      btn.addEventListener("click", () => void openDetailDrawer(btn.getAttribute("data-open-doc-md"), "markdown"));
    });
    root.querySelectorAll("[data-jump-doc]").forEach((btn) => {
      btn.addEventListener("click", () => void openDetailDrawer(btn.getAttribute("data-jump-doc"), "edit"));
    });
    root.querySelectorAll("[data-restore-rev]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const revId = btn.getAttribute("data-restore-rev");
        const docId = btn.getAttribute("data-doc-id");
        try {
          await invoke("doc.restoreRevision", { docId, revisionId: revId });
          await openDetailDrawer(docId, "revisions");
          await refreshOverview({ reloadDocs: true });
          showToast("已恢复历史版本并生成新快照");
        } catch (err) {
          setError(err);
        }
      });
    });

    root.querySelectorAll("[data-open-moc-from-import]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const docId = btn.getAttribute("data-open-moc-from-import");
        state.importOpen = false;
        void openDetailDrawer(docId, "related");
      });
    });

    // Folder source sync & remove
    root.querySelectorAll("[data-sync-folder]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const sourceId = btn.getAttribute("data-sync-folder");
        btn.disabled = true;
        btn.textContent = "同步中...";
        try {
          const res = await invoke("folder.sync", {
            sourceId,
            autoEmbed: Boolean(state.overview?.defaultEmbedding),
          });
          await refreshOverview();
          showToast(`增量同步完成：${res.summary}`);
        } catch (err) {
          setError(err);
        }
      });
    });
    root.querySelectorAll("[data-delete-folder]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (btn.dataset.confirmed !== "1") {
          btn.dataset.confirmed = "1";
          btn.textContent = "确认移除?";
          return;
        }
        try {
          await invoke("folder.delete", { sourceId: btn.getAttribute("data-delete-folder"), deleteDocs: false });
          await refreshOverview();
          showToast("已解除目录挂载（已有索引卡已保留）");
        } catch (err) {
          setError(err);
        }
      });
    });

    // Format doc as single-line group-memory rule
    root.querySelectorAll("[data-format-memory-rule]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          const res = await invoke("doc.formatMemoryRule", {
            docId: btn.getAttribute("data-format-memory-rule"),
            kind: "rule",
            locale: state.locale,
          });
          await copyToClipboard(res.line || "");
          showToast("已复制单行群记忆红线，发到群聊即可被 group-memory 自动收录");
        } catch (err) {
          setError(err);
        }
      });
    });

    // Promote a memory hit directly from Hit Test results
    root.querySelectorAll("[data-promote-hit-mem]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const idx = Number(btn.getAttribute("data-promote-hit-mem"));
        const mh = state.hitResult?.memoryHits?.[idx];
        if (!mh) return;
        try {
          const res = await invoke("memory.promote", {
            kbId: state.selectedKbId || state.overview?.kbs?.[0]?.id,
            entries: [mh],
            autoEmbed: Boolean(state.overview?.defaultEmbedding),
          });
          await refreshOverview({ reloadDocs: false });
          showToast(`已将群记忆升格为外脑索引卡 [${res.document?.shortId}]`);
        } catch (err) {
          setError(err);
        }
      });
    });

    // Promote a task hit directly from Hit Test results
    root.querySelectorAll("[data-promote-hit-task]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const idx = Number(btn.getAttribute("data-promote-hit-task"));
        const tk = state.hitResult?.taskHits?.[idx];
        if (!tk) return;
        try {
          const res = await invoke("taskBoard.promoteDeliverables", {
            kbId: state.selectedKbId || state.overview?.kbs?.[0]?.id,
            items: [tk],
            includeTaskSummary: true,
            autoEmbed: Boolean(state.overview?.defaultEmbedding),
          });
          await refreshOverview({ reloadDocs: false });
          showToast(
            res.createdCount > 0
              ? `已将任务 #${tk.shortId} 沉淀为 ${res.createdCount} 张外脑索引卡`
              : `任务 #${tk.shortId} 的交付产物已在知识库中`,
          );
        } catch (err) {
          setError(err);
        }
      });
    });

    // Promote a staging hit directly from Hit Test results
    root.querySelectorAll("[data-promote-hit-staging]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const idx = Number(btn.getAttribute("data-promote-hit-staging"));
        const sh = state.hitResult?.stagingHits?.[idx];
        if (!sh) return;
        btn.disabled = true;
        try {
          const res = await invoke("taskBoard.stagingPromote", {
            docIds: [sh.docId],
            kbId: state.selectedKbId || state.overview?.kbs?.[0]?.id,
            autoEmbed: Boolean(state.overview?.defaultEmbedding),
          });
          sh.alreadyPromoted = true;
          await refreshOverview({ reloadDocs: true });
          showToast(`已将暂存稿 [${sh.shortId}] 拷贝转正为正式外脑索引卡 (+${res.promotedCount})`);
        } catch (err) {
          setError(err);
        } finally {
          btn.disabled = false;
        }
      });
    });

    // Knowledge gap radar actions
    root.querySelectorAll("[data-gap-dispatch-task]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const gapId = btn.getAttribute("data-gap-dispatch-task");
        const gap = (state.overview?.openGaps || []).find((g) => g.id === gapId);
        if (!gap) return;
        btn.disabled = true;
        try {
          const res = await invoke("taskBoard.dispatchGap", {
            gapId: gap.id,
            roomId: gap.roomId || state.selectedRoomId || "",
            kbId: state.selectedKbId || state.overview?.kbs?.[0]?.id || "",
          });
          if (res.ok) {
            await refreshOverview({ reloadDocs: false });
            showToast(res.message || `已在任务看板创建补档任务 #${res.shortId || ""}`);
          } else {
            if (res.fallbackPrompt) {
              await copyToClipboard(res.fallbackPrompt);
            }
            showToast(res.message || "已复制任务看板委派建单文案");
          }
        } catch (err) {
          setError(err);
        } finally {
          btn.disabled = false;
        }
      });
    });
    root.querySelectorAll("[data-gap-promote-memory]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const gapId = btn.getAttribute("data-gap-promote-memory");
        const gap = (state.overview?.openGaps || []).find((g) => g.id === gapId);
        if (!gap || !gap.memoryClues?.length) return;
        try {
          const res = await invoke("memory.promote", {
            kbId: state.selectedKbId || state.overview?.kbs?.[0]?.id,
            entries: gap.memoryClues,
            title: gap.query,
            resolveGapId: gap.id,
            resolveGapQuery: gap.query,
            autoEmbed: Boolean(state.overview?.defaultEmbedding),
          });
          await refreshOverview();
          showToast(`已用群记忆线索补齐缺口并新建索引卡 [${res.document?.shortId}]`);
        } catch (err) {
          setError(err);
        }
      });
    });
    root.querySelectorAll("[data-gap-fill]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const gapId = btn.getAttribute("data-gap-fill");
        const gap = (state.overview?.openGaps || []).find((g) => g.id === gapId);
        if (gap) openImportForGap(gap, "quick");
      });
    });
    root.querySelectorAll("[data-gap-assist]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const gapId = btn.getAttribute("data-gap-assist");
        const gap = (state.overview?.openGaps || []).find((g) => g.id === gapId);
        if (gap) openImportForGap(gap, "assist");
      });
    });
    root.querySelectorAll("[data-gap-dismiss]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const gapId = btn.getAttribute("data-gap-dismiss");
        try {
          await invoke("gaps.dismiss", { gapId });
          await refreshOverview({ reloadDocs: false });
          showToast("已忽略该知识缺口");
        } catch (err) {
          setError(err);
        }
      });
    });

    // Import JSON backup file picker
    const importJsonFile = root.querySelector("[data-import-json-file]");
    if (importJsonFile) {
      importJsonFile.addEventListener("change", async () => {
        const file = importJsonFile.files?.[0];
        if (!file) return;
        try {
          state.importKbJsonText = await readFileAsText(file);
          render();
          showToast(`已读取备份文件：${file.name}`);
        } catch (err) {
          setError(err);
        }
      });
    }
    const importJsonTextEl = root.querySelector("[data-import-json-text]");
    if (importJsonTextEl) {
      importJsonTextEl.addEventListener("input", () => {
        state.importKbJsonText = importJsonTextEl.value;
      });
    }
    root.querySelectorAll("[data-toggle-doc]").forEach((cb) => {
      cb.addEventListener("change", async () => {
        try {
          await invoke("doc.update", { docId: cb.getAttribute("data-toggle-doc"), enabled: cb.checked });
          await refreshOverview();
        } catch (err) {
          setError(err);
        }
      });
    });
    root.querySelectorAll("[data-delete-doc]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (btn.dataset.confirmed !== "1") {
          btn.dataset.confirmed = "1";
          btn.textContent = "确认?";
          return;
        }
        try {
          await invoke("doc.delete", { docId: btn.getAttribute("data-delete-doc") });
          await refreshOverview();
          showToast("已删除索引卡");
        } catch (err) {
          setError(err);
        }
      });
    });

    // Room selection & bindings
    root.querySelectorAll("[data-select-room]").forEach((el) => {
      el.addEventListener("click", () => {
        state.selectedRoomId = el.getAttribute("data-select-room");
        state.navSyncPreview = null;
        render();
      });
    });
    root.querySelectorAll("[data-toggle-room-kb]").forEach((cb) => {
      cb.addEventListener("change", async () => {
        const kbId = cb.getAttribute("data-toggle-room-kb");
        const roomId = cb.getAttribute("data-room-id");
        try {
          if (cb.checked) {
            await invoke("room.bindKb", { roomId, kbId, enabled: true });
          } else {
            await invoke("room.unbindKb", { roomId, kbId });
          }
          await refreshOverview({ reloadDocs: false });
          showToast(cb.checked ? "已挂载到当前群聊" : "已从当前群聊卸载");
        } catch (err) {
          setError(err);
        }
      });
    });
    root.querySelectorAll("[data-room-snippet]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.roomSnippetTab = btn.getAttribute("data-room-snippet");
        render();
      });
    });
    root.querySelectorAll("[data-mcp-snippet]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.mcpSnippetTab = btn.getAttribute("data-mcp-snippet");
        render();
      });
    });

    // Models presets & actions
    root.querySelectorAll("[data-apply-preset]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pid = btn.getAttribute("data-apply-preset");
        const preset = (state.overview?.modelPresets || []).find((p) => p.id === pid);
        if (!preset) return;
        state.modelDraft = {
          id: "",
          kind: preset.kind,
          name: preset.label,
          provider: preset.provider,
          baseUrl: preset.baseUrl,
          apiKey: "",
          modelName: preset.modelName,
          isDefault: true,
        };
        render();
      });
    });
    root.querySelectorAll("[data-edit-model]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const id = btn.getAttribute("data-edit-model");
        const m = (state.overview?.models || []).find((x) => x.id === id);
        if (!m) return;
        state.modelDraft = {
          id: m.id,
          kind: m.kind,
          name: m.name,
          provider: m.provider,
          baseUrl: m.baseUrl,
          apiKey: "",
          modelName: m.modelName,
          isDefault: m.isDefault,
        };
        render();
      });
    });
    root.querySelectorAll("[data-test-model]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const id = btn.getAttribute("data-test-model");
        btn.disabled = true;
        btn.textContent = "测试中...";
        try {
          const res = await invoke("model.test", { id });
          await refreshOverview({ reloadDocs: false });
          showToast(res.ok ? `✓ ${res.message}` : `✗ ${res.message}`);
        } catch (err) {
          setError(err);
        }
      });
    });
    root.querySelectorAll("[data-delete-model]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        try {
          await invoke("model.delete", { id: btn.getAttribute("data-delete-model") });
          await refreshOverview({ reloadDocs: false });
          showToast("已删除模型配置");
        } catch (err) {
          setError(err);
        }
      });
    });

    // Drawer controls
    root.querySelectorAll("[data-stop-prop]").forEach((el) => {
      el.addEventListener("click", (e) => e.stopPropagation());
    });
    root.querySelectorAll("[data-close-drawer]").forEach((el) => {
      el.addEventListener("click", () => {
        const which = el.getAttribute("data-close-drawer");
        if (which === "detail") {
          state.detailDoc = null;
          state.detailEditDraft = null;
        }
        if (which === "import") {
          syncQuickDraftFromDom();
          state.importOpen = false;
        }
        if (which === "memory") state.memoryDrawerOpen = false;
        if (which === "task-board") state.taskDrawerOpen = false;
        render();
      });
    });
    root.querySelectorAll("[data-detail-subtab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (state.detailSubtab === "edit") syncDetailDraftFromDom();
        state.detailSubtab = btn.getAttribute("data-detail-subtab");
        render();
      });
    });
    root.querySelectorAll("[data-import-mode]").forEach((btn) => {
      btn.addEventListener("click", () => {
        if (state.importMode === "quick") syncQuickDraftFromDom();
        openImportDrawer(btn.getAttribute("data-import-mode"));
      });
    });

    // Live draft sync for Quick Create & Detail Edit forms
    const quickFormEl = root.querySelector("form[data-form='create-doc-quick']");
    if (quickFormEl) {
      quickFormEl.addEventListener("input", () => syncQuickDraftFromDom());
      quickFormEl.addEventListener("change", (e) => {
        syncQuickDraftFromDom();
        if (e.target && e.target.matches?.("[data-quick-source-type]")) {
          render();
        }
      });
    }
    const detailEditFormEl = root.querySelector("form[data-form='update-doc']");
    if (detailEditFormEl) {
      detailEditFormEl.addEventListener("input", () => syncDetailDraftFromDom());
      detailEditFormEl.addEventListener("change", () => syncDetailDraftFromDom());
    }

    // Folder / Archive import controls
    const folderKbEl = root.querySelector("[data-folder-kb]");
    if (folderKbEl) {
      folderKbEl.addEventListener("change", () => {
        state.folderDraft.kbId = folderKbEl.value;
      });
    }
    const folderNameEl = root.querySelector("[data-folder-name]");
    if (folderNameEl) {
      folderNameEl.addEventListener("input", () => {
        state.folderDraft.name = folderNameEl.value;
      });
    }
    const folderLocalPathEl = root.querySelector("[data-folder-local-path]");
    if (folderLocalPathEl) {
      folderLocalPathEl.addEventListener("input", () => {
        state.folderDraft.dirPath = folderLocalPathEl.value;
      });
      folderLocalPathEl.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          void previewLocalFolderDraft();
        }
      });
    }
    const folderIncludeCodeEl = root.querySelector("[data-folder-include-code]");
    if (folderIncludeCodeEl) {
      folderIncludeCodeEl.addEventListener("change", () => {
        state.folderDraft.includeCode = folderIncludeCodeEl.checked;
        if (state.folderDraft.sourceMode === "local_dir" && state.folderDraft.dirPath.trim()) {
          void previewLocalFolderDraft();
        } else if (state.folderDraft.sourceMode === "archive" && state.folderDraft.archiveBase64) {
          void invoke("archive.preview", {
            fileName: state.folderDraft.archiveFileName,
            base64Data: state.folderDraft.archiveBase64,
            includeCode: state.folderDraft.includeCode,
          })
            .then((res) => {
              state.folderDraft.preview = {
                kind: "archive",
                format: res.format,
                suggestedName: res.suggestedName,
                fileCount: res.fileCount,
                totalBytes: res.totalBytes,
                extCounts: res.extCounts || {},
                ignoredCount: (res.ignoredCount || 0) + (res.unsupportedCount || 0),
                files: (res.files || []).map((f) => ({ ...f, _selected: true })),
              };
              render();
            })
            .catch((err) => setError(err));
        } else if (
          state.folderDraft.sourceMode === "uploaded_bundle" &&
          state.folderDraft.bundleSourceItems?.length
        ) {
          previewBrowserFolderBundle(state.folderDraft.bundleSourceItems, state.folderDraft.bundleFolderName);
        }
      });
    }
    const folderAutoMocEl = root.querySelector("[data-folder-auto-moc]");
    if (folderAutoMocEl) {
      folderAutoMocEl.addEventListener("change", () => {
        state.folderDraft.autoMoc = folderAutoMocEl.checked;
      });
    }
    const folderTagsEl = root.querySelector("[data-folder-tags]");
    if (folderTagsEl) {
      folderTagsEl.addEventListener("input", () => {
        state.folderDraft.tagsText = folderTagsEl.value;
      });
    }
    const archiveInput = root.querySelector("[data-archive-input]");
    if (archiveInput) {
      archiveInput.addEventListener("change", () => {
        const file = archiveInput.files?.[0];
        if (file) void previewArchiveFileDraft(file);
      });
    }
    const folderPickerInput = root.querySelector("[data-folder-input]");
    if (folderPickerInput) {
      folderPickerInput.addEventListener("change", () => {
        const files = [...(folderPickerInput.files || [])];
        if (!files.length) return;
        const firstRel = files[0].webkitRelativePath || "";
        const folderName = firstRel.includes("/") ? firstRel.split("/")[0] : "Selected Folder";
        previewBrowserFolderBundle(
          files.map((file) => ({ file, relPath: file.webkitRelativePath || file.name })),
          folderName,
        );
      });
    }
    root.querySelectorAll("[data-folder-file-idx]").forEach((cb) => {
      cb.addEventListener("change", () => {
        const idx = Number(cb.getAttribute("data-folder-file-idx"));
        if (state.folderDraft.preview?.files?.[idx]) {
          state.folderDraft.preview.files[idx]._selected = cb.checked;
          render();
        }
      });
    });

    // Memory promote drawer controls
    const memScopeEl = root.querySelector("[data-mem-scope]");
    if (memScopeEl) {
      memScopeEl.addEventListener("change", () => {
        state.memoryScopeFilter = memScopeEl.value;
        void loadMemoryEntries();
      });
    }
    const memKindEl = root.querySelector("[data-mem-kind]");
    if (memKindEl) {
      memKindEl.addEventListener("change", () => {
        state.memoryKindFilter = memKindEl.value;
        void loadMemoryEntries();
      });
    }
    const memSearchEl = root.querySelector("[data-mem-search]");
    if (memSearchEl) {
      memSearchEl.addEventListener("input", () => {
        state.memorySearch = memSearchEl.value;
      });
      memSearchEl.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          void loadMemoryEntries();
        }
      });
    }
    const memOnlyCandEl = root.querySelector("[data-mem-only-candidates]");
    if (memOnlyCandEl) {
      memOnlyCandEl.addEventListener("change", () => {
        state.memoryOnlyCandidates = memOnlyCandEl.checked;
        void loadMemoryEntries();
      });
    }
    root.querySelectorAll("[data-mem-select]").forEach((cb) => {
      cb.addEventListener("change", () => {
        const key = cb.getAttribute("data-mem-select");
        const set = new Set(state.memorySelectedKeys);
        if (cb.checked) set.add(key);
        else set.delete(key);
        state.memorySelectedKeys = [...set];
        render();
      });
    });
    const memTargetKbEl = root.querySelector("[data-mem-target-kb]");
    if (memTargetKbEl) {
      memTargetKbEl.addEventListener("change", () => {
        state.memoryPromoteKbId = memTargetKbEl.value;
      });
    }
    const memTitleEl = root.querySelector("[data-mem-promote-title]");
    if (memTitleEl) {
      memTitleEl.addEventListener("input", () => {
        state.memoryPromoteTitle = memTitleEl.value;
      });
    }
    const memTagsEl = root.querySelector("[data-mem-promote-tags]");
    if (memTagsEl) {
      memTagsEl.addEventListener("input", () => {
        state.memoryPromoteTags = memTagsEl.value;
      });
    }

    // Task Board drawer subtabs & staging controls
    root.querySelectorAll("[data-tb-subtab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const nextTab = btn.getAttribute("data-tb-subtab") === "staging" ? "staging" : "deliverables";
        if (state.taskDrawerTab === nextTab) return;
        state.taskDrawerTab = nextTab;
        if (nextTab === "staging") {
          void loadTaskStagingItems();
        } else {
          void loadTaskDeliverables();
        }
      });
    });
    const stagingRoomEl = root.querySelector("[data-staging-room]");
    if (stagingRoomEl) {
      stagingRoomEl.addEventListener("change", () => {
        state.stagingRoomFilter = stagingRoomEl.value;
        void loadTaskStagingItems();
      });
    }
    const stagingSearchEl = root.querySelector("[data-staging-search]");
    if (stagingSearchEl) {
      stagingSearchEl.addEventListener("input", () => {
        state.stagingSearch = stagingSearchEl.value;
      });
      stagingSearchEl.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          void loadTaskStagingItems();
        }
      });
    }
    root.querySelectorAll("[data-staging-select]").forEach((cb) => {
      cb.addEventListener("change", () => {
        const docId = cb.getAttribute("data-staging-select");
        const set = new Set(state.stagingSelectedIds);
        if (cb.checked) set.add(docId);
        else set.delete(docId);
        state.stagingSelectedIds = [...set];
        render();
      });
    });
    const stagingTargetKbEl = root.querySelector("[data-staging-target-kb]");
    if (stagingTargetKbEl) {
      stagingTargetKbEl.addEventListener("change", () => {
        state.stagingPromoteKbId = stagingTargetKbEl.value;
      });
    }
    const stagingTagsEl = root.querySelector("[data-staging-promote-tags]");
    if (stagingTagsEl) {
      stagingTagsEl.addEventListener("input", () => {
        state.stagingPromoteTags = stagingTagsEl.value;
      });
    }
    const stagingRemoveAfterEl = root.querySelector("[data-staging-remove-after]");
    if (stagingRemoveAfterEl) {
      stagingRemoveAfterEl.addEventListener("change", () => {
        state.stagingRemoveAfterPromote = stagingRemoveAfterEl.checked;
      });
    }
    root.querySelectorAll("[data-staging-delete]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (btn.dataset.confirmed !== "1") {
          btn.dataset.confirmed = "1";
          btn.textContent = "确认?";
          return;
        }
        const docId = btn.getAttribute("data-staging-delete");
        try {
          await invoke("taskBoard.stagingCleanup", { docIds: [docId] });
          await loadTaskStagingItems();
          await refreshOverview({ reloadDocs: false });
          showToast("已删除该临时暂存稿");
        } catch (err) {
          setError(err);
        }
      });
    });

    // Task Board deliverable promote drawer controls
    const tbRoomEl = root.querySelector("[data-tb-room]");
    if (tbRoomEl) {
      tbRoomEl.addEventListener("change", () => {
        state.taskRoomFilter = tbRoomEl.value;
        void loadTaskDeliverables();
      });
    }
    const tbStatusEl = root.querySelector("[data-tb-status]");
    if (tbStatusEl) {
      tbStatusEl.addEventListener("change", () => {
        state.taskStatusFilter = tbStatusEl.value;
        void loadTaskDeliverables();
      });
    }
    const tbSearchEl = root.querySelector("[data-tb-search]");
    if (tbSearchEl) {
      tbSearchEl.addEventListener("input", () => {
        state.taskSearch = tbSearchEl.value;
      });
      tbSearchEl.addEventListener("keydown", (e) => {
        if (e.key === "Enter") {
          e.preventDefault();
          void loadTaskDeliverables();
        }
      });
    }
    const tbOnlyUnpromotedEl = root.querySelector("[data-tb-only-unpromoted]");
    if (tbOnlyUnpromotedEl) {
      tbOnlyUnpromotedEl.addEventListener("change", () => {
        state.taskOnlyUnpromoted = tbOnlyUnpromotedEl.checked;
        void loadTaskDeliverables();
      });
    }
    root.querySelectorAll("[data-tb-select]").forEach((cb) => {
      cb.addEventListener("change", () => {
        const key = cb.getAttribute("data-tb-select");
        const set = new Set(state.taskSelectedKeys);
        if (cb.checked) set.add(key);
        else set.delete(key);
        state.taskSelectedKeys = [...set];
        render();
      });
    });
    const tbTargetKbEl = root.querySelector("[data-tb-target-kb]");
    if (tbTargetKbEl) {
      tbTargetKbEl.addEventListener("change", () => {
        state.taskPromoteKbId = tbTargetKbEl.value;
      });
    }
    const tbTagsEl = root.querySelector("[data-tb-promote-tags]");
    if (tbTagsEl) {
      tbTagsEl.addEventListener("input", () => {
        state.taskPromoteTags = tbTagsEl.value;
      });
    }
    const tbIncludeSummaryEl = root.querySelector("[data-tb-include-summary]");
    if (tbIncludeSummaryEl) {
      tbIncludeSummaryEl.addEventListener("change", () => {
        state.taskIncludeSummary = tbIncludeSummaryEl.checked;
      });
    }

    // Dropzones & file inputs
    root.querySelectorAll("[data-file-input]").forEach((input) => {
      input.addEventListener("change", () => {
        const mode = input.getAttribute("data-file-input");
        const files = [...(input.files || [])];
        if (files.length) void handleFileUploadForMode(files, mode);
      });
    });
    root.querySelectorAll("[data-dropzone]").forEach((zone) => {
      zone.addEventListener("dragover", (e) => {
        e.preventDefault();
        zone.classList.add("dragover");
      });
      zone.addEventListener("dragleave", () => zone.classList.remove("dragover"));
      zone.addEventListener("drop", async (e) => {
        e.preventDefault();
        zone.classList.remove("dragover");
        const mode = zone.getAttribute("data-dropzone");
        if (mode === "folder") {
          const collected = await collectDroppedItems(e.dataTransfer);
          if (collected.kind === "archive" && collected.file) {
            void previewArchiveFileDraft(collected.file);
          } else if (collected.files?.length) {
            previewBrowserFolderBundle(collected.files, collected.folderName);
          }
          return;
        }
        const files = [...(e.dataTransfer?.files || [])];
        if (files.length) void handleFileUploadForMode(files, mode);
      });
    });

    // Assist inputs & draft editors
    const assistHarness = root.querySelector("[data-assist-harness]");
    if (assistHarness) {
      assistHarness.addEventListener("change", () => {
        state.assistHarnessId = assistHarness.value;
      });
    }
    const assistPromptEl = root.querySelector("[data-assist-prompt]");
    if (assistPromptEl) {
      assistPromptEl.addEventListener("input", () => {
        state.assistPrompt = assistPromptEl.value;
      });
    }
    const assistFollowEl = root.querySelector("[data-assist-followup]");
    if (assistFollowEl) {
      assistFollowEl.addEventListener("input", () => {
        state.assistFollowUp = assistFollowEl.value;
      });
    }
    root.querySelectorAll("[data-remove-assist-file]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.assistFiles.splice(Number(btn.getAttribute("data-remove-assist-file")), 1);
        render();
      });
    });
    root.querySelectorAll("[data-draft-field]").forEach((input) => {
      const handler = () => {
        const idx = Number(input.getAttribute("data-draft-idx"));
        const field = input.getAttribute("data-draft-field");
        const entry = state.assistDraftEntries[idx];
        if (!entry) return;
        if (field === "selected") {
          entry._selected = input.checked;
          const commitBtn = root.querySelector("[data-action='commit-assist-draft']");
          if (commitBtn) {
            commitBtn.textContent = `确认批量新建索引 (${state.assistDraftEntries.filter((e) => e._selected).length})`;
          }
        } else {
          entry[field] = input.value;
        }
      };
      input.addEventListener(input.type === "checkbox" || input.tagName === "SELECT" ? "change" : "input", handler);
    });

    // Forms submission
    root.querySelectorAll("form[data-form]").forEach((form) => {
      form.addEventListener("submit", async (e) => {
        e.preventDefault();
        const kind = form.getAttribute("data-form");
        const fd = new FormData(form);
        try {
          if (kind === "create-kb") {
            const kb = await invoke("kb.create", {
              name: fd.get("name"),
              scope: fd.get("scope"),
              description: fd.get("description"),
              agentContext: fd.get("agentContext"),
              allowAgentWrite: fd.get("allowAgentWrite") === "on",
            });
            state.showNewKbForm = false;
            state.selectedKbId = kb.id;
            await refreshOverview();
            showToast(`已创建知识库：${kb.name}`);
          } else if (kind === "update-kb") {
            const kbId = String(fd.get("kbId") || state.selectedKbId);
            await invoke("kb.update", {
              kbId,
              name: String(fd.get("name") || "").trim(),
              scope: String(fd.get("scope") || "shared"),
              description: String(fd.get("description") || ""),
              agentContext: String(fd.get("agentContext") || ""),
              keywordWeight: Number(fd.get("keywordWeight") || 0.45),
              defaultMinScore: Number(fd.get("defaultMinScore") || 0.05),
              allowAgentWrite: fd.get("allowAgentWrite") === "on",
            });
            state.editingKbId = null;
            await refreshOverview();
            showToast("知识库设置与 Agent 上下文已保存");
          } else if (kind === "import-kb-json") {
            const rawJson = String(fd.get("jsonText") || state.importKbJsonText || "").trim();
            if (!rawJson) throw new Error("请先粘贴或选择导出的 JSON 备份");
            const targetMode = String(fd.get("targetMode") || "current");
            state.importKbJsonTarget = targetMode;
            const res = await invoke("kb.import", {
              kbId: targetMode === "current" ? state.selectedKbId : null,
              payload: rawJson,
              dedupe: fd.get("dedupe") === "on",
            });
            state.importKbJsonOpen = false;
            state.importKbJsonText = "";
            if (res.kbId) state.selectedKbId = res.kbId;
            await refreshOverview();
            showToast(`导入完成：新增 ${res.importedCount} 条，去重跳过 ${res.skippedCount} 条`);
          } else if (kind === "create-doc-quick") {
            const kbId = String(fd.get("kbId") || state.selectedKbId);
            await invoke("doc.create", {
              kbId,
              sourceType: String(fd.get("sourceType") || state.quickDraft.sourceType),
              filePath: String(fd.get("filePath") || state.quickDraft.filePath || ""),
              vaultRelPath: state.quickDraft.vaultRelPath || "",
              ext: state.quickDraft.ext || "",
              title: String(fd.get("title") || ""),
              summary: String(fd.get("summary") || ""),
              outline: parseOutlineEditorText(fd.get("outlineText")),
              problems: String(fd.get("problemsText") || "").split(/\r?\n/u).map((s) => s.trim()).filter(Boolean),
              tags: String(fd.get("tagsText") || "").split(/[,，]/u).map((s) => s.trim()).filter(Boolean),
              notes: String(fd.get("notes") || ""),
              resolveGapId: state.quickDraft.resolveGapId || undefined,
              autoEmbed: Boolean(state.overview?.defaultEmbedding),
            });
            state.importOpen = false;
            state.quickDraft = {
              kbId,
              sourceType: "file_ref",
              filePath: "",
              vaultRelPath: "",
              ext: "",
              title: "",
              summary: "",
              outlineText: "",
              problemsText: "",
              tagsText: "",
              notes: "",
              resolveGapId: "",
              resolveGapQuery: "",
            };
            state.selectedKbId = kbId;
            await refreshOverview();
            showToast("已以索引卡形式新建保存");
          } else if (kind === "update-doc") {
            if (!state.detailDoc) return;
            const res = await invoke("doc.update", {
              docId: state.detailDoc.id,
              title: String(fd.get("title") || ""),
              filePath: String(fd.get("filePath") || ""),
              summary: String(fd.get("summary") || ""),
              outline: parseOutlineEditorText(fd.get("outlineText")),
              problems: String(fd.get("problemsText") || "").split(/\r?\n/u).map((s) => s.trim()).filter(Boolean),
              tags: String(fd.get("tagsText") || "").split(/[,，]/u).map((s) => s.trim()).filter(Boolean),
              notes: String(fd.get("notes") || ""),
            });
            state.detailDoc = res.document;
            state.detailEditDraft = null;
            const fresh = await invoke("doc.get", { docId: res.document.id });
            state.detailIndexMd = fresh.indexMarkdown || "";
            state.detailRevisions = fresh.revisions || [];
            state.detailRelated = fresh.related || null;
            await refreshOverview();
            showToast(`索引卡已更新至 v${res.document.version || 1} 并同步 .index.md`);
          } else if (kind === "hit-test") {
            const [scopeType, scopeId] = String(fd.get("scopeTarget") || "all:").split(":");
            state.hitScopeType = scopeType || "all";
            state.hitScopeId = scopeId || "";
            state.hitMode = String(fd.get("mode") || "auto");
            state.hitTopK = Number(fd.get("topK") || 6);
            state.hitUseRerank = fd.get("useRerank") === "on";
            state.hitIncludeGroupMemory = fd.get("includeGroupMemory") === "on";
            state.hitIncludeTaskBoard = state.overview?.taskBoardBridge?.available
              ? fd.get("includeTaskBoard") === "on"
              : false;
            state.hitRecordGaps = fd.get("recordGaps") === "on";
            state.hitQuery = String(fd.get("query") || "").trim();
            state.hitIntent = String(fd.get("intent") || "").trim();
            state.hitTagsText = String(fd.get("tags") || "").trim();
            state.hitExt = String(fd.get("ext") || "").trim();
            state.hitMinScore = String(fd.get("minScore") ?? "0.05");
            const tagsArr = state.hitTagsText
              .split(/[,，]/u)
              .map((s) => s.trim())
              .filter(Boolean);
            state.hitResult = await invoke("search.hitTest", {
              query: state.hitQuery,
              roomId: state.hitScopeType === "room" ? state.hitScopeId : undefined,
              kbId: state.hitScopeType === "kb" ? state.hitScopeId : undefined,
              mode: state.hitMode,
              topK: state.hitTopK,
              minScore: Number(state.hitMinScore || 0.05),
              useRerank: state.hitUseRerank,
              includeGroupMemory: state.hitIncludeGroupMemory,
              includeTaskBoard: state.hitIncludeTaskBoard,
              includeStaging: state.hitIncludeTaskBoard,
              intent: state.hitIntent,
              tags: tagsArr,
              ext: state.hitExt,
              recordGaps: state.hitRecordGaps,
            });
            if (state.hitResult?.gapRecorded) {
              await refreshOverview({ reloadDocs: false });
            } else {
              render();
            }
          } else if (kind === "create-staging-draft") {
            const roomId = String(fd.get("roomId") || state.stagingRoomFilter || "").trim();
            const rawTaskId = String(fd.get("taskShortId") || "").trim();
            const fileName = String(fd.get("fileName") || "").trim();
            const title = String(fd.get("title") || "").trim();
            const content = String(fd.get("content") || "");
            const notes = String(fd.get("notes") || "").trim();
            const res = await invoke("taskBoard.stagingWrite", {
              roomId,
              taskShortId: rawTaskId ? Number(rawTaskId) : 0,
              fileName,
              title,
              content,
              notes,
              actor: "human",
            });
            state.stagingNewOpen = false;
            state.stagingNewDraft = {
              roomId,
              taskShortId: "",
              fileName: "",
              title: "",
              content: "",
              notes: "",
            };
            await loadTaskStagingItems();
            await refreshOverview({ reloadDocs: false });
            showToast(`已写入暂存稿：${res.fileName}（${formatBytes(res.bytes || 0)}）`);
          } else if (kind === "save-model") {
            const payload = {
              id: String(fd.get("id") || "") || undefined,
              kind: String(fd.get("kind") || "embedding"),
              provider: String(fd.get("provider") || "openai-compatible"),
              name: String(fd.get("name") || "").trim(),
              baseUrl: String(fd.get("baseUrl") || "").trim(),
              modelName: String(fd.get("modelName") || "").trim(),
              isDefault: fd.get("isDefault") === "on",
            };
            const rawKey = String(fd.get("apiKey") || "").trim();
            if (rawKey || !payload.id) payload.apiKey = rawKey;
            await invoke("model.upsert", payload);
            state.modelDraft = {
              id: "",
              kind: "embedding",
              name: "",
              provider: "ollama",
              baseUrl: "http://127.0.0.1:11434/v1",
              apiKey: "",
              modelName: "bge-m3",
              isDefault: true,
            };
            await refreshOverview({ reloadDocs: false });
            showToast("模型配置已保存");
          } else if (kind === "save-settings") {
            const patch = {
              mcpEnabled: fd.get("mcpEnabled") === "on",
              mcpPort: Number(fd.get("mcpPort") || 39745),
              mirrorIndexMarkdown: fd.get("mirrorIndexMarkdown") === "on",
            };
            const tok = String(fd.get("mcpToken") || "").trim();
            if (tok) patch.mcpToken = tok;
            const res = await invoke("settings.apply", patch);
            if (res.applyError) setError(res.applyError);
            await refreshOverview({ reloadDocs: false });
            showToast("MCP 与存储设置已生效");
          }
        } catch (err) {
          setError(err);
        }
      });
    });
  }

  // Keyboard shortcuts: "/" focuses search input, "Escape" closes active drawers without dismissing CodexHost v0.49+ standalone main panel
  const ownerDoc = root.ownerDocument || document;
  const onKeyDown = (e) => {
    if (disposed) return;
    if (e.key === "Escape") {
      if (state.detailDoc || state.importOpen || state.memoryDrawerOpen || state.taskDrawerOpen) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        if (state.importOpen && state.importMode === "quick") syncQuickDraftFromDom();
        state.detailDoc = null;
        state.detailEditDraft = null;
        state.importOpen = false;
        state.memoryDrawerOpen = false;
        state.taskDrawerOpen = false;
        render();
        return;
      }
      if (state.showNewKbForm || state.editingKbId || state.importKbJsonOpen) {
        e.preventDefault();
        e.stopPropagation();
        e.stopImmediatePropagation?.();
        state.showNewKbForm = false;
        state.editingKbId = null;
        state.importKbJsonOpen = false;
        render();
        return;
      }
      return;
    }
    if (e.key === "/" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const active = ownerDoc.activeElement;
      const tag = active?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || active?.isContentEditable) {
        return;
      }
      const target =
        root.querySelector("[data-doc-search]") ||
        root.querySelector("form[data-form='hit-test'] input[name='query']");
      if (target) {
        e.preventDefault();
        target.focus();
      }
    }
  };
  ownerDoc.addEventListener("keydown", onKeyDown, true);

  // Subscribe to host locale / theme / settings / groups updates
  const stopLocale = api.onLocaleChange?.((next) => {
    state.locale = next || "zh-CN";
    render();
  });
  const stopScheme = api.onColorSchemeChange?.((next) => {
    state.colorScheme = next === "dark" ? "dark" : "light";
    syncHostAttributes();
    render();
  });
  const stopStorage = api.storage?.onChange?.(() => {
    scheduleSilentHostRefresh();
  });
  const stopGroups = api.onGroupsChange?.(() => {
    scheduleSilentHostRefresh();
  });

  syncHostAttributes();
  render();
  await refreshOverview();

  return () => {
    disposed = true;
    ownerDoc.removeEventListener("keydown", onKeyDown, true);
    stopAssistPolling();
    if (toastTimer) clearTimeout(toastTimer);
    if (hostRefreshTimer) clearTimeout(hostRefreshTimer);
    stopLocale?.();
    stopScheme?.();
    stopStorage?.();
    stopGroups?.();
    root.replaceChildren();
  };
}
