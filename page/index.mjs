import {
  buildMcpSnippets,
  cleanJson,
  copyToClipboard,
  escapeHtml,
  formatBytes,
  formatRelativeTime,
  outlineToEditorText,
  parseOutlineEditorText,
} from "../shared/format.mjs";
import { createTranslator } from "../shared/i18n.mjs";

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error("Failed to read file"));
    reader.readAsDataURL(file);
  });
}

function extBadgeClass(ext, sourceType) {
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

  const state = {
    locale: api.locale || "zh-CN",
    colorScheme: api.colorScheme || "light",
    tab: "kbs", // kbs | rooms | hitTest | models | mcp
    overview: null,
    selectedKbId: null,
    docs: [],
    docQuery: "",
    docExtFilter: "",
    selectedRoomId: "",
    manualRoomId: "",
    roomSnippetTab: "codex",
    mcpSnippetTab: "codex",
    error: null,
    toast: null,
    busy: false,

    // New / edit KB inline form
    showNewKbForm: false,
    editingKbId: null,

    // Doc Detail Drawer
    detailDoc: null,
    detailIndexMd: "",
    detailIndexPath: "",
    detailSubtab: "edit", // edit | markdown | segments
    detailExcerpt: null,

    // Import & Session Assist Drawer
    importOpen: false,
    importMode: "quick", // quick | assist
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
    },
    assistFiles: [],
    assistHarnessId: "",
    assistPrompt: "",
    assistFollowUp: "",
    assistJob: null,
    assistDraftEntries: [],
    assistNote: "",

    // Hit Test
    hitScopeType: "all", // all | room | kb
    hitScopeId: "",
    hitMode: "auto",
    hitTopK: 6,
    hitUseRerank: true,
    hitQuery: "",
    hitResult: null,
    hitShowMcpPreview: false,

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

  const t = (key) => createTranslator(state.locale)(key);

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
      if (!state.selectedRoomId && ov.rooms?.length) {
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
      state.detailIndexMd = res.indexMarkdown || "";
      state.detailIndexPath = res.indexFilePath || "";
      state.detailSubtab = subtab;
      state.detailExcerpt = null;
      render();
    } catch (err) {
      setError(err);
    }
  }

  function openImportDrawer(mode = "quick") {
    state.importOpen = true;
    state.importMode = mode;
    state.quickDraft.kbId = state.selectedKbId || state.overview?.kbs?.[0]?.id || "";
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
          <button type="button" class="ekb-btn ekb-btn-primary" data-action="open-import-quick">+ ${escapeHtml(t("btn.import"))}</button>
          <button type="button" class="ekb-btn ekb-btn-indigo" data-action="open-import-assist">✦ ${escapeHtml(t("btn.assist"))}</button>
          <button type="button" class="ekb-btn" data-action="refresh">${escapeHtml(t("btn.refresh"))}</button>
        </div>
      </header>
    `;
  }

  function renderNavTabs() {
    const ov = state.overview;
    const items = [
      { id: "kbs", label: t("tab.kbs"), count: ov?.summary?.docCount ?? 0 },
      { id: "rooms", label: t("tab.rooms"), count: ov?.summary?.roomCount ?? 0 },
      { id: "hitTest", label: t("tab.hitTest"), count: null },
      { id: "models", label: t("tab.models"), count: ov?.models?.length ?? 0 },
      { id: "mcp", label: t("tab.mcp"), count: null },
    ];
    return `
      <nav class="ekb-tabs" role="tablist">
        ${items
          .map(
            (it) => `
          <button type="button" role="tab" class="ekb-tab ${state.tab === it.id ? "active" : ""}" data-tab="${it.id}">
            ${escapeHtml(it.label)}
            ${it.count !== null ? `<span class="ekb-tab-count">${it.count}</span>` : ""}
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
                <button type="button" class="ekb-btn ekb-btn-sm" data-action="check-health" data-kb-id="${escapeHtml(activeKb.id)}">${escapeHtml(t("btn.healthCheck"))}</button>
                ${
                  hasEmbedding
                    ? `<button type="button" class="ekb-btn ekb-btn-sm ekb-btn-indigo" data-action="embed-kb" data-kb-id="${escapeHtml(activeKb.id)}">${escapeHtml(t("btn.embedKb"))}</button>`
                    : ""
                }
                <button type="button" class="ekb-btn ekb-btn-sm" data-action="copy-kb-mcp" data-kb-slug="${escapeHtml(activeKb.slug)}">复制单库 MCP</button>
                ${
                  kbs.length > 1
                    ? `<button type="button" class="ekb-btn ekb-btn-sm ekb-btn-danger" data-action="delete-kb" data-kb-id="${escapeHtml(activeKb.id)}">删除库</button>`
                    : ""
                }
              </div>
            </div>

            <div class="ekb-toolbar">
              <input class="ekb-input" data-doc-search placeholder="搜索当前库索引（标题、摘要、路径、关联问题、标签）..." value="${escapeHtml(state.docQuery)}" />
              <select class="ekb-select" data-doc-ext>
                <option value="" ${!state.docExtFilter ? "selected" : ""}>全部类型</option>
                <option value=".pdf" ${state.docExtFilter === ".pdf" ? "selected" : ""}>PDF</option>
                <option value=".md" ${state.docExtFilter === ".md" ? "selected" : ""}>Markdown</option>
                <option value=".txt" ${state.docExtFilter === ".txt" ? "selected" : ""}>TXT</option>
              </select>
              <button type="button" class="ekb-btn ekb-btn-primary" data-action="open-import-quick">+ 新建索引</button>
            </div>

            ${
              state.docs.length === 0
                ? `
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
                ${state.docs
                  .map(
                    (doc) => `
                  <article class="ekb-doc-card ${doc.enabled ? "" : "disabled"}">
                    <div class="ekb-doc-head">
                      <button type="button" class="ekb-doc-title-btn" data-open-doc="${escapeHtml(doc.id)}">
                        <span class="${extBadgeClass(doc.ext, doc.sourceType)}">${escapeHtml((doc.ext || doc.sourceType).replace(/^\./u, ""))}</span>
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
                      <span class="ekb-tag">关联问题 ${doc.problems.length}</span>
                      <span class="ekb-tag">大纲 ${doc.outline.length}</span>
                      ${doc.segmentCount > 1 ? `<span class="ekb-tag">分段 ${doc.segmentCount}</span>` : ""}
                      ${doc.tags.map((tag) => `<span class="ekb-tag">#${escapeHtml(tag)}</span>`).join("")}
                    </div>
                    <div class="ekb-doc-foot">
                      <span>${doc.fileSize ? `${formatBytes(doc.fileSize)} · ` : ""}更新于 ${escapeHtml(formatRelativeTime(doc.updatedAt))} · 创建者 ${escapeHtml(doc.createdBy)}</span>
                      <div class="ekb-row">
                        <button type="button" class="ekb-btn ekb-btn-sm" data-open-doc="${escapeHtml(doc.id)}">编辑索引</button>
                        <button type="button" class="ekb-btn ekb-btn-sm" data-open-doc-md="${escapeHtml(doc.id)}">.index.md</button>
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
    const mountedSet = new Set(
      selectedRoom
        ? selectedRoom.mountedKbIds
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
    const res = state.hitResult;

    return `
      <div class="ekb-card">
        <div class="ekb-card-header">
          <div>
            <h2 class="ekb-card-title">命中测试（借鉴 MaxKB · 所见即所得调试外脑召回）</h2>
            <div class="ekb-hint">模拟群聊 Agent 调用 <code>kb_search</code>，实时查看零配置索引检索或混合向量+重排的得分构成与最终返回上下文。</div>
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
              <option value="index" ${state.hitMode === "index" ? "selected" : ""}>纯外脑索引（零向量）</option>
              <option value="hybrid" ${state.hitMode === "hybrid" ? "selected" : ""}>混合检索（索引 + 向量）</option>
              <option value="vector" ${state.hitMode === "vector" ? "selected" : ""}>纯向量语义</option>
            </select>
            <input class="ekb-input" name="topK" type="number" min="1" max="20" value="${state.hitTopK}" style="width:84px" title="Top-K" />
            <label class="ekb-switch">
              <input type="checkbox" name="useRerank" ${state.hitUseRerank ? "checked" : ""} />
              启用 Rerank
            </label>
          </div>
          <div class="ekb-row">
            <input class="ekb-input ekb-grow" name="query" placeholder="输入测试问题，例如：OAuth 令牌过期怎么刷新 / 支付网关错误码在哪一页？" value="${escapeHtml(state.hitQuery)}" required />
            <button type="submit" class="ekb-btn ekb-btn-primary">执行命中测试</button>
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
              </div>
              <button type="button" class="ekb-btn ekb-btn-sm" data-action="toggle-hit-mcp-preview">
                ${state.hitShowMcpPreview ? "隐藏" : "查看"} Agent 收到的 MCP 原文
              </button>
            </div>
            ${res.warning ? `<div class="ekb-banner ekb-banner-error">${escapeHtml(res.warning)}</div>` : ""}
            ${
              state.hitShowMcpPreview
                ? `<pre class="ekb-code" style="margin-bottom:12px">${escapeHtml(res.mcpPreviewText || "")}</pre>`
                : ""
            }
            ${
              res.hits.length === 0
                ? `<div class="ekb-empty">未命中任何索引卡，建议给对应文档补充「关联问题」或摘要关键词。</div>`
                : res.hits
                    .map(
                      (h, idx) => `
                  <div class="ekb-hit-card">
                    <div class="ekb-doc-head">
                      <div>
                        <strong>#${idx + 1} [${escapeHtml(h.shortId)}] ${escapeHtml(h.title)}</strong>
                        <span class="ekb-pill ekb-pill-muted" style="margin-left:6px">${escapeHtml(h.kbName)}</span>
                      </div>
                      <div class="ekb-row">
                        <div class="ekb-score-bar"><div class="ekb-score-fill" style="width:${Math.round(Math.min(1, h.score) * 100)}%"></div></div>
                        <strong>${(h.score * 100).toFixed(1)}%</strong>
                      </div>
                    </div>
                    <div class="ekb-tags" style="margin:6px 0">
                      <span class="ekb-tag">关键词 ${(h.keywordScore * 100).toFixed(0)}%</span>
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
                <code><strong>${escapeHtml(tool.name)}</strong></code>
                <div class="ekb-hint">${escapeHtml(tool.description)}</div>
              </div>
            `,
              )
              .join("")}
          </div>
        </section>
      </div>
    `;
  }

  function renderDetailDrawer() {
    const doc = state.detailDoc;
    if (!doc) return "";
    const hasEmbedding = Boolean(state.overview?.defaultEmbedding);
    const isText = [".md", ".markdown", ".txt", ".json", ".yaml", ".yml", ".csv", ".html"].includes(
      String(doc.ext || "").toLowerCase(),
    ) || doc.sourceType === "note";

    return `
      <div class="ekb-drawer-backdrop" data-close-drawer="detail">
        <div class="ekb-drawer" data-stop-prop>
          <div class="ekb-drawer-head">
            <div>
              <strong>[${escapeHtml(doc.shortId)}] ${escapeHtml(doc.title)}</strong>
              <div class="ekb-hint">${escapeHtml(doc.sourceType)} · ${escapeHtml(doc.parseMode)} · ${escapeHtml(t(`status.${doc.status}`))}</div>
            </div>
            <button type="button" class="ekb-btn ekb-btn-sm" data-close-drawer="detail">关闭</button>
          </div>
          <div class="ekb-drawer-body">
            <div class="ekb-subtabs">
              <button type="button" class="ekb-subtab ${state.detailSubtab === "edit" ? "active" : ""}" data-detail-subtab="edit">索引卡编辑</button>
              <button type="button" class="ekb-subtab ${state.detailSubtab === "markdown" ? "active" : ""}" data-detail-subtab="markdown">.index.md 索引文件</button>
              <button type="button" class="ekb-subtab ${state.detailSubtab === "segments" ? "active" : ""}" data-detail-subtab="segments">分段与原文 (${doc.segments?.length || 0})</button>
            </div>

            ${
              state.detailSubtab === "edit"
                ? `
              <form data-form="update-doc" id="ekb-update-doc-form">
                <div class="ekb-field">
                  <label class="ekb-label">标题</label>
                  <input class="ekb-input" name="title" value="${escapeHtml(doc.title)}" required />
                </div>
                <div class="ekb-field">
                  <label class="ekb-label">原文件路径 / URL</label>
                  <input class="ekb-input" name="filePath" value="${escapeHtml(doc.filePath)}" />
                </div>
                <div class="ekb-field">
                  <label class="ekb-label">外脑摘要 <span class="ekb-hint">告诉群聊 Agent 这份资料的核心内容与适用场景</span></label>
                  <textarea class="ekb-textarea" name="summary" rows="3">${escapeHtml(doc.summary)}</textarea>
                </div>
                <div class="ekb-field">
                  <label class="ekb-label">章节 / 页码大纲（每行一条，支持 <code>P1-12: 章节名</code>）</label>
                  <textarea class="ekb-textarea" name="outlineText" rows="4">${escapeHtml(outlineToEditorText(doc.outline))}</textarea>
                </div>
                <div class="ekb-field">
                  <label class="ekb-label">关联问题（借鉴 MaxKB · 每行一个提问，极大提升零向量召回率）</label>
                  <textarea class="ekb-textarea" name="problemsText" rows="4">${escapeHtml((doc.problems || []).map((p) => p.question).join("\n"))}</textarea>
                </div>
                <div class="ekb-field">
                  <label class="ekb-label">标签（逗号分隔）</label>
                  <input class="ekb-input" name="tagsText" value="${escapeHtml((doc.tags || []).join(", "))}" />
                </div>
                <div class="ekb-field">
                  <label class="ekb-label">使用备注 / 笔记正文</label>
                  <textarea class="ekb-textarea" name="notes" rows="4">${escapeHtml(doc.notes)}</textarea>
                </div>
              </form>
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
              <button type="button" class="ekb-subtab ${state.importMode === "assist" ? "active" : ""}" data-import-mode="assist">✦ CodexHost 会话协助导入</button>
            </div>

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
                  job?.deepLink
                    ? `<button type="button" class="ekb-btn ekb-btn-sm" data-copy-text="${escapeHtml(job.deepLink)}">复制会话深链</button>`
                    : ""
                }
              </div>

              ${
                job
                  ? `
                <div class="ekb-banner ${job.state === "error" ? "ekb-banner-error" : "ekb-banner-info"}">
                  <div>
                    <strong>${escapeHtml(job.harnessName || "CodexHost")} · ${escapeHtml(job.state)}</strong>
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
                : state.assistDraftEntries.length > 0
                  ? `<button type="button" class="ekb-btn ekb-btn-primary" data-action="commit-assist-draft">确认批量新建索引 (${state.assistDraftEntries.filter((e) => e._selected).length})</button>`
                  : ""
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

    root.innerHTML = `
      <div class="ekb-root" data-ekb-theme="${escapeHtml(state.colorScheme)}">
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
        <div class="ekb-toast" data-ekb-toast ${state.toast ? "" : "hidden"}>${escapeHtml(state.toast || "")}</div>
      </div>
    `;
    bindEvents();
  }

  // -------------------- Event Wiring --------------------

  async function handleFileUploadForMode(files, mode) {
    const targetKbId = state.quickDraft.kbId || state.selectedKbId || state.overview?.kbs?.[0]?.id;
    if (!targetKbId) {
      setError("请先选择一个知识库");
      return;
    }
    for (const file of files) {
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
        } else if (act === "open-import-assist") {
          openImportDrawer("assist");
        } else if (act === "toggle-new-kb") {
          state.showNewKbForm = !state.showNewKbForm;
          render();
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
        } else if (act === "inspect-quick-path") {
          const fp = root.querySelector("[data-quick-filepath]")?.value?.trim() || "";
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

    // Doc card actions
    root.querySelectorAll("[data-open-doc]").forEach((btn) => {
      btn.addEventListener("click", () => void openDetailDrawer(btn.getAttribute("data-open-doc"), "edit"));
    });
    root.querySelectorAll("[data-open-doc-md]").forEach((btn) => {
      btn.addEventListener("click", () => void openDetailDrawer(btn.getAttribute("data-open-doc-md"), "markdown"));
    });
    root.querySelectorAll("[data-toggle-doc]").forEach((cb) => {
      cb.addEventListener("change", async () => {
        await invoke("doc.update", { docId: cb.getAttribute("data-toggle-doc"), enabled: cb.checked });
        await refreshOverview();
      });
    });
    root.querySelectorAll("[data-delete-doc]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        if (btn.dataset.confirmed !== "1") {
          btn.dataset.confirmed = "1";
          btn.textContent = "确认?";
          return;
        }
        await invoke("doc.delete", { docId: btn.getAttribute("data-delete-doc") });
        await refreshOverview();
        showToast("已删除索引卡");
      });
    });

    // Room selection & bindings
    root.querySelectorAll("[data-select-room]").forEach((el) => {
      el.addEventListener("click", () => {
        state.selectedRoomId = el.getAttribute("data-select-room");
        render();
      });
    });
    root.querySelectorAll("[data-toggle-room-kb]").forEach((cb) => {
      cb.addEventListener("change", async () => {
        const kbId = cb.getAttribute("data-toggle-room-kb");
        const roomId = cb.getAttribute("data-room-id");
        if (cb.checked) {
          await invoke("room.bindKb", { roomId, kbId, enabled: true });
        } else {
          await invoke("room.unbindKb", { roomId, kbId });
        }
        await refreshOverview({ reloadDocs: false });
        showToast(cb.checked ? "已挂载到当前群聊" : "已从当前群聊卸载");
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
        await invoke("model.delete", { id: btn.getAttribute("data-delete-model") });
        await refreshOverview({ reloadDocs: false });
        showToast("已删除模型配置");
      });
    });

    // Drawer controls
    root.querySelectorAll("[data-stop-prop]").forEach((el) => {
      el.addEventListener("click", (e) => e.stopPropagation());
    });
    root.querySelectorAll("[data-close-drawer]").forEach((el) => {
      el.addEventListener("click", () => {
        const which = el.getAttribute("data-close-drawer");
        if (which === "detail") state.detailDoc = null;
        if (which === "import") state.importOpen = false;
        render();
      });
    });
    root.querySelectorAll("[data-detail-subtab]").forEach((btn) => {
      btn.addEventListener("click", () => {
        state.detailSubtab = btn.getAttribute("data-detail-subtab");
        render();
      });
    });
    root.querySelectorAll("[data-import-mode]").forEach((btn) => {
      btn.addEventListener("click", () => openImportDrawer(btn.getAttribute("data-import-mode")));
    });

    // Import quick draft sync
    const srcSel = root.querySelector("[data-quick-source-type]");
    if (srcSel) {
      srcSel.addEventListener("change", () => {
        state.quickDraft.sourceType = srcSel.value;
        render();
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
      zone.addEventListener("drop", (e) => {
        e.preventDefault();
        zone.classList.remove("dragover");
        const mode = zone.getAttribute("data-dropzone");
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
              allowAgentWrite: fd.get("allowAgentWrite") === "on",
            });
            state.showNewKbForm = false;
            state.selectedKbId = kb.id;
            await refreshOverview();
            showToast(`已创建知识库：${kb.name}`);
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
            const fresh = await invoke("doc.get", { docId: res.document.id });
            state.detailIndexMd = fresh.indexMarkdown || "";
            await refreshOverview();
            showToast("索引卡已更新并同步 .index.md");
          } else if (kind === "hit-test") {
            const [scopeType, scopeId] = String(fd.get("scopeTarget") || "all:").split(":");
            state.hitScopeType = scopeType || "all";
            state.hitScopeId = scopeId || "";
            state.hitMode = String(fd.get("mode") || "auto");
            state.hitTopK = Number(fd.get("topK") || 6);
            state.hitUseRerank = fd.get("useRerank") === "on";
            state.hitQuery = String(fd.get("query") || "").trim();
            state.hitResult = await invoke("search.hitTest", {
              query: state.hitQuery,
              roomId: state.hitScopeType === "room" ? state.hitScopeId : undefined,
              kbId: state.hitScopeType === "kb" ? state.hitScopeId : undefined,
              mode: state.hitMode,
              topK: state.hitTopK,
              useRerank: state.hitUseRerank,
            });
            render();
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

  // Subscribe to host locale / theme updates
  const stopLocale = api.onLocaleChange?.((next) => {
    state.locale = next || "zh-CN";
    render();
  });
  const stopScheme = api.onColorSchemeChange?.((next) => {
    state.colorScheme = next || "light";
    render();
  });

  render();
  await refreshOverview();

  return () => {
    disposed = true;
    stopAssistPolling();
    if (toastTimer) clearTimeout(toastTimer);
    stopLocale?.();
    stopScheme?.();
    root.replaceChildren();
  };
}
