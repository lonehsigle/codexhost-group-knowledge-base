/**
 * CodexHost Web host entry:
 * 1. Registers a pinned right-sidebar tab inside Group Chat (`api.rightSidebar.registerTab`)
 *    for in-place External Brain mounting, quick search, knowledge-gap alerts, quick index/upload, and one-click MCP copy.
 * 2. Registers a main primary sidebar entry (`api.panels.register({ placement: "main" })`)
 *    reusing the full cross-platform management page (`../page/index.mjs`).
 */

import { mount as mountFullPage } from "../page/index.mjs";
import {
  buildMcpSnippets,
  cleanJson,
  copyToClipboard,
  escapeHtml,
  formatBytes,
  readGroupSharedMemory,
  writeGroupSharedMemory,
} from "../shared/format.mjs";
import { publishWebNavigation } from "../shared/host-navigation.mjs";
import { createTranslator } from "../shared/i18n.mjs";

const STRIP_ICON_SVG =
  "data:image/svg+xml," +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none">' +
      '<rect x="3" y="4" width="18" height="16" rx="3.5" fill="#0d9488" fill-opacity="0.14" stroke="#0d9488" stroke-width="1.7"/>' +
      '<path d="M7 9h6M7 12.5h4.5M7 16h3.5" stroke="#0d9488" stroke-width="1.6" stroke-linecap="round"/>' +
      '<circle cx="16.5" cy="11" r="1.8" fill="#4f46e5"/>' +
      '<circle cx="15" cy="15.5" r="1.5" fill="#0d9488"/>' +
      '<path d="M16.5 11L15 15.5" stroke="#4f46e5" stroke-width="1.3"/>' +
      "</svg>",
  );

const GROUP_REF_PREFIX_RE = /^(?:codex:\/\/groups\/|group-room:|group:)(.+)$/iu;

function normalizeSessionRef(raw) {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (!trimmed) return "";
  const match = GROUP_REF_PREFIX_RE.exec(trimmed);
  if (match) return match[1].trim().replace(/[/?#].*$/u, "");
  return trimmed;
}

function readAttrScheme(el) {
  if (!el || typeof el.getAttribute !== "function") return "";
  const cx = el.getAttribute("data-cx-color-scheme");
  if (cx === "dark" || cx === "light") return cx;
  const cs = el.getAttribute("data-color-scheme");
  if (cs === "dark" || cs === "light") return cs;
  const theme = el.getAttribute("data-theme");
  if (theme === "dark" || theme === "light") return theme;
  if (el.hasAttribute("data-ds-dark-theme") || el.classList?.contains("dark")) return "dark";
  return "";
}

function detectColorScheme(containerOrDoc) {
  const isDoc = containerOrDoc && containerOrDoc.nodeType === 9;
  const el = isDoc ? null : containerOrDoc;
  const doc = isDoc ? containerOrDoc : el?.ownerDocument;

  // 1. Check closest CodexHost v0.47–v0.49 native attributes (`data-cx-color-scheme` / `data-color-scheme` / `data-theme`)
  if (el && typeof el.closest === "function") {
    const scoped = el.closest("[data-cx-color-scheme], [data-color-scheme], [data-theme], [data-ds-dark-theme]");
    const scopedScheme = readAttrScheme(scoped);
    if (scopedScheme) return scopedScheme;
  }

  const html = doc?.documentElement;
  const body = doc?.body;
  const htmlScheme = readAttrScheme(html);
  if (htmlScheme) return htmlScheme;
  const bodyScheme = readAttrScheme(body);
  if (bodyScheme) return bodyScheme;

  // 2. Check computed CSS color-scheme on container (right-sidebar.tsx sets style={{ colorScheme }})
  try {
    const computed = (el || body || html) && doc?.defaultView?.getComputedStyle?.(el || body || html)?.colorScheme;
    if (computed === "dark" || computed === "only dark") return "dark";
    if (computed === "light" || computed === "only light") return "light";
  } catch {
    // ignore
  }

  if (doc?.defaultView?.matchMedia?.("(prefers-color-scheme: dark)")?.matches) {
    return "dark";
  }
  return "light";
}

function detectLocale(containerOrDoc) {
  const isDoc = containerOrDoc && containerOrDoc.nodeType === 9;
  const el = isDoc ? null : containerOrDoc;
  const doc = isDoc ? containerOrDoc : el?.ownerDocument;
  const scopedLang = el && typeof el.closest === "function" ? el.closest("[lang]")?.getAttribute("lang") : "";
  const lang = scopedLang || doc?.documentElement?.lang || doc?.defaultView?.navigator?.language || "zh-CN";
  return lang.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

function observeHostAppearance(containerOrDoc, onChange) {
  const isDoc = containerOrDoc && containerOrDoc.nodeType === 9;
  const el = isDoc ? null : containerOrDoc;
  const doc = isDoc ? containerOrDoc : el?.ownerDocument;
  let scheme = detectColorScheme(containerOrDoc);
  let locale = detectLocale(containerOrDoc);
  const check = () => {
    const nextScheme = detectColorScheme(containerOrDoc);
    const nextLocale = detectLocale(containerOrDoc);
    if (nextScheme !== scheme || nextLocale !== locale) {
      scheme = nextScheme;
      locale = nextLocale;
      onChange({ colorScheme: scheme, locale });
    }
  };
  const attrFilter = [
    "data-cx-color-scheme",
    "data-color-scheme",
    "data-theme",
    "data-ds-dark-theme",
    "class",
    "style",
    "lang",
  ];
  const observer = new MutationObserver(check);
  const targets = new Set();
  if (el) targets.add(el);
  if (el?.parentElement) targets.add(el.parentElement);
  const scoped = el?.closest?.("[data-cx-color-scheme], [data-color-scheme], [lang]");
  if (scoped) targets.add(scoped);
  if (doc?.body) targets.add(doc.body);
  if (doc?.documentElement) targets.add(doc.documentElement);
  for (const target of targets) {
    try {
      observer.observe(target, { attributes: true, attributeFilter: attrFilter });
    } catch {
      // ignore unobservable node
    }
  }
  const mql = doc?.defaultView?.matchMedia?.("(prefers-color-scheme: dark)");
  mql?.addEventListener?.("change", check);
  return () => {
    observer.disconnect();
    mql?.removeEventListener?.("change", check);
  };
}

function mountRightSidebarView({
  root,
  invoke,
  initialSessionId,
  initialParams = null,
  openTaskBoardTab = null,
  openMainPanel = null,
  setTabTitle = null,
}) {
  const state = {
    sessionId: normalizeSessionRef(initialParams?.roomId || initialSessionId || ""),
    locale: detectLocale(root),
    colorScheme: detectColorScheme(root),
    data: null,
    searchQuery: initialParams?.query ? String(initialParams.query) : "",
    searchHits: null,
    searchMemoryHits: [],
    searchTaskHits: [],
    searchStagingHits: [],
    quickOpen: false,
    quickPrefillTitle: "",
    quickPrefillProblems: "",
    quickResolveGapId: "",
    toast: "",
    error: "",
  };
  let disposed = false;
  let toastTimer = null;

  const t = (key) => createTranslator(state.locale)(key);

  const stopAppearance = observeHostAppearance(root, ({ colorScheme, locale }) => {
    state.colorScheme = colorScheme;
    state.locale = locale;
    render();
  });

  function updateHostTabTitle(data) {
    if (typeof setTabTitle !== "function") return;
    try {
      const gapCount = Array.isArray(data?.openGaps) ? data.openGaps.length : 0;
      if (gapCount > 0) {
        setTabTitle({
          en: `External Brain (${gapCount})`,
          "zh-CN": `外脑知识库 (${gapCount})`,
        });
      } else {
        setTabTitle(null);
      }
    } catch {
      // ignore on hosts that do not support setTitle
    }
  }

  function showToast(msg) {
    if (disposed) return;
    state.toast = msg;
    render();
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      if (disposed) return;
      state.toast = "";
      render();
    }, 2200);
  }

  async function runQuickSearch(rawQuery) {
    const q = String(rawQuery || "").trim();
    state.searchQuery = q;
    if (!q) {
      state.searchHits = null;
      state.searchMemoryHits = [];
      state.searchTaskHits = [];
      state.searchStagingHits = [];
      render();
      return;
    }
    try {
      const roomId = state.data?.roomId || "";
      const tbAvailable = Boolean(state.data?.taskBoard?.available);
      const res = await invoke("search.hitTest", {
        query: q,
        roomId: roomId || undefined,
        topK: 5,
        recordGaps: true,
        includeGroupMemory: true,
        includeTaskBoard: tbAvailable,
        includeStaging: tbAvailable,
      });
      if (disposed) return;
      state.error = "";
      state.searchHits = res.hits || [];
      state.searchMemoryHits = res.memoryHits || [];
      state.searchTaskHits = res.taskHits || [];
      state.searchStagingHits = res.stagingHits || [];
      if (res.gapRecorded) {
        await refresh();
      } else {
        render();
      }
    } catch (err) {
      state.error = err instanceof Error ? err.message : String(err);
      render();
    }
  }

  async function refresh() {
    try {
      const res = await invoke("room.resolve", { sessionId: state.sessionId });
      if (disposed) return;
      state.data = res;
      state.error = "";
      updateHostTabTitle(res);
      render();
    } catch (err) {
      state.error = err instanceof Error ? err.message : String(err);
      render();
    }
  }

  function render() {
    if (disposed) return;
    const d = state.data;
    const roomId = d?.roomId || "";
    const allKbs = d?.allKbs || [];
    const mountedIds = new Set(d?.mountedKbIds || []);
    const openGaps = (d?.openGaps || []).slice(0, 3);
    const tb = d?.taskBoard || { available: false, pendingDeliverables: [], stagingItems: [] };
    const pendingDeliverables = tb.available ? (tb.pendingDeliverables || []).slice(0, 3) : [];
    const stagingItems = tb.available ? (tb.stagingItems || []).slice(0, 4) : [];
    const canOpenTaskBoardTab = typeof openTaskBoardTab === "function";
    const canOpenMainPanel = typeof openMainPanel === "function";
    const port = d?.mcp?.port || d?.settings?.mcpPort || 39745;
    const roomUrl = roomId
      ? `http://127.0.0.1:${port}/mcp/room/${encodeURIComponent(roomId)}`
      : `http://127.0.0.1:${port}/mcp`;
    const snippets = buildMcpSnippets({
      url: d?.mcp?.url || `http://127.0.0.1:${port}/mcp`,
      roomUrl: roomId ? roomUrl : "",
      hasToken: d?.settings?.hasToken,
      roomId,
      roomTitle: d?.room?.title || "",
      taskBoardAvailable: Boolean(tb.available),
    });

    root.innerHTML = `
      <div class="ekb-side-root" data-ekb-theme="${escapeHtml(state.colorScheme)}" data-color-scheme="${escapeHtml(state.colorScheme)}">
        <div class="ekb-side-header">
          <h3 class="ekb-side-title">${escapeHtml(t("sidebar.title"))}</h3>
          <div class="ekb-side-header-actions">
            <span class="ekb-side-badge">${escapeHtml(d?.mode === "hybrid" ? t("sidebar.mode.hybrid") : t("sidebar.mode.indexOnly"))}</span>
            ${
              canOpenMainPanel
                ? `<button type="button" class="ekb-side-btn" style="padding:2px 7px;font-size:11px" data-side-open-main>${escapeHtml(t("sidebar.openWorkbench"))}</button>`
                : ""
            }
          </div>
        </div>

        ${state.error ? `<div class="ekb-side-error" role="alert"><span>${escapeHtml(state.error)}</span><button type="button" class="ekb-side-btn" data-side-dismiss-error>✕</button></div>` : ""}
        ${state.toast ? `<div class="ekb-side-toast">${escapeHtml(state.toast)}</div>` : ""}

        <div class="ekb-side-section">
          <div class="ekb-side-sec-head">
            <span>${d?.room ? `${escapeHtml(t("sidebar.mounted"))}：${escapeHtml(d.room.title)}` : escapeHtml(t("sidebar.allScope"))}</span>
            <button type="button" class="ekb-side-btn" data-side-refresh>${escapeHtml(t("btn.refresh"))}</button>
          </div>
          ${
            allKbs.length === 0
              ? `<div class="ekb-side-muted">${escapeHtml(t("sidebar.noKbs"))}</div>`
              : allKbs
                  .map((kb) => {
                    const checked = mountedIds.has(kb.id);
                    return `
                  <label class="ekb-side-kb-row ${checked ? "mounted" : ""}">
                    <span class="ekb-side-row">
                      ${
                        roomId
                          ? `<input type="checkbox" data-side-bind="${escapeHtml(kb.id)}" ${checked ? "checked" : ""} />`
                          : ""
                      }
                      <strong>${escapeHtml(kb.name)}</strong>
                    </span>
                    <span class="ekb-side-muted">${kb.stats?.docCount || 0} ${escapeHtml(t("sidebar.docsUnit"))}</span>
                  </label>
                `;
                  })
                  .join("")
          }
          <div class="ekb-side-row" style="margin-top:2px">
            <button type="button" class="ekb-side-btn ekb-side-btn-primary" data-side-copy-mcp>${escapeHtml(t("sidebar.copyMcp"))}</button>
            <button type="button" class="ekb-side-btn" data-side-copy-proto>${escapeHtml(t("sidebar.copyProto"))}</button>
            ${roomId ? `<button type="button" class="ekb-side-btn ekb-side-btn-indigo" data-side-sync-nav>同步导航卡</button>` : ""}
          </div>
        </div>

        <div class="ekb-side-section">
          <div class="ekb-side-sec-head">
            <span>${escapeHtml(t("sidebar.quickSearchTitle"))}</span>
          </div>
          <form data-side-search-form class="ekb-side-row">
            <input class="ekb-side-input" style="flex:1" name="q" placeholder="${escapeHtml(t("sidebar.quickSearch"))}" value="${escapeHtml(state.searchQuery)}" />
            <button type="submit" class="ekb-side-btn">${escapeHtml(t("sidebar.searchBtn"))}</button>
          </form>
          ${
            state.searchMemoryHits?.length > 0
              ? `
            <div class="ekb-side-mem-alert" data-side-memory-alert>
              <strong>${state.searchMemoryHits.some((m) => m.isOverrideAlert) ? "⚠️ 群记忆最新校正/规则" : "🧠 群记忆关联召回"}</strong>
              ${state.searchMemoryHits
                .slice(0, 2)
                .map((m) => `<div>[${escapeHtml(m.kind)}] ${escapeHtml(m.text.slice(0, 96))}${m.text.length > 96 ? "…" : ""}</div>`)
                .join("")}
            </div>
          `
              : ""
          }
          ${
            state.searchTaskHits?.length > 0
              ? `
            <div class="ekb-side-task-alert" data-side-task-alert>
              <strong>📋 同群任务看板关联 (${state.searchTaskHits.length})</strong>
              ${state.searchTaskHits
                .slice(0, 2)
                .map(
                  (tk) => `
                <div class="ekb-side-row" style="justify-content:space-between;flex-wrap:nowrap">
                  <span class="ekb-side-gap-text" title="${escapeHtml(tk.title)}">#${tk.shortId} [${escapeHtml(tk.status)}] ${escapeHtml(tk.title)}</span>
                  ${
                    canOpenTaskBoardTab && roomId
                      ? `<button type="button" class="ekb-side-btn" style="padding:1px 6px;font-size:10.5px" data-side-open-task="${escapeHtml(tk.id)}">看任务</button>`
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
            state.searchStagingHits?.length > 0
              ? `
            <div class="ekb-side-staging-alert" data-side-staging-alert>
              <strong>🧪 临时协作暂存稿 (${state.searchStagingHits.length} · WIP)</strong>
              ${state.searchStagingHits
                .slice(0, 2)
                .map(
                  (sh) => `
                <div class="ekb-side-row" style="justify-content:space-between;flex-wrap:nowrap">
                  <span class="ekb-side-gap-text" title="${escapeHtml(sh.filePath || sh.title)}">${sh.taskShortId > 0 ? `[#${sh.taskShortId}] ` : "[共享] "}${escapeHtml(sh.title)}</span>
                  <span class="ekb-side-muted" style="flex-shrink:0">${(sh.score * 100).toFixed(0)}%</span>
                </div>
              `,
                )
                .join("")}
            </div>
          `
              : ""
          }
          ${
            state.searchHits
              ? state.searchHits.length === 0
                ? `<div class="ekb-side-muted">${escapeHtml(t("sidebar.noHits"))}</div>`
                : state.searchHits
                    .map(
                      (h) => `
                  <div class="ekb-side-hit">
                    <div><strong>[${escapeHtml(h.shortId)}] ${escapeHtml(h.title)}</strong> <span class="ekb-side-muted">${(h.score * 100).toFixed(0)}%</span></div>
                    ${h.summary ? `<div class="ekb-side-muted">${escapeHtml(h.summary.slice(0, 90))}</div>` : ""}
                    ${h.filePath ? `<div class="ekb-side-path" title="${escapeHtml(h.filePath)}">${escapeHtml(h.filePath)}</div>` : ""}
                  </div>
                `,
                    )
                    .join("")
              : ""
          }
        </div>

        ${
          pendingDeliverables.length > 0
            ? `
          <div class="ekb-side-section" data-side-taskboard-deliverables>
            <div class="ekb-side-sec-head">
              <span>📋 待沉淀任务交付</span>
              <span class="ekb-side-badge">${tb.pendingDeliverableCount}</span>
            </div>
            ${pendingDeliverables
              .map(
                (item, idx) => `
              <div class="ekb-side-tb-card">
                <div class="ekb-side-row" style="justify-content:space-between;flex-wrap:nowrap">
                  ${
                    canOpenTaskBoardTab && roomId
                      ? `<button type="button" class="ekb-side-link-btn" data-side-open-task="${escapeHtml(item.id)}" title="跳转到任务看板查看详情">#${item.shortId} ${escapeHtml(item.title)}</button>`
                      : `<span class="ekb-side-gap-text" title="${escapeHtml(item.title)}">#${item.shortId} ${escapeHtml(item.title)}</span>`
                  }
                  <button type="button" class="ekb-side-btn ekb-side-btn-primary" style="padding:2px 7px;font-size:10.5px;flex-shrink:0" data-side-promote-task="${idx}">沉淀</button>
                </div>
                <div class="ekb-side-muted">
                  ${item.artifacts?.length ? `📎 ${item.artifacts.length} 份产物` : "📝 任务总结"}${item.assignee ? ` · ${escapeHtml(item.assignee)}` : ""}
                </div>
              </div>
            `,
              )
              .join("")}
          </div>
        `
            : ""
        }

        ${
          tb.available && (stagingItems.length > 0 || tb.stagingFileCount > 0)
            ? `
          <div class="ekb-side-section" data-side-task-staging>
            <div class="ekb-side-sec-head">
              <span>🧪 临时协作暂存稿</span>
              <span class="ekb-side-badge ekb-side-badge-amber">${tb.stagingFileCount || stagingItems.length}</span>
            </div>
            ${stagingItems
              .map(
                (st) => `
              <div class="ekb-side-staging-card" data-side-staging-item="${escapeHtml(st.docId)}">
                <div class="ekb-side-row" style="justify-content:space-between;flex-wrap:nowrap">
                  <span class="ekb-side-gap-text" title="${escapeHtml(st.filePath || st.title)}">${st.taskShortId > 0 ? `[#${st.taskShortId}] ` : "[共享] "}${escapeHtml(st.title)}</span>
                  <span class="ekb-side-row" style="flex-wrap:nowrap;gap:4px;flex-shrink:0">
                    <button type="button" class="ekb-side-btn ekb-side-btn-primary" style="padding:2px 6px;font-size:10.5px" data-side-promote-staging="${escapeHtml(st.docId)}">转正</button>
                    <button type="button" class="ekb-side-btn" style="padding:2px 6px;font-size:10.5px" data-side-cleanup-staging="${escapeHtml(st.docId)}">清理</button>
                  </span>
                </div>
                <div class="ekb-side-muted">
                  ${escapeHtml(st.fileName)} · ${escapeHtml(formatBytes(st.fileSize || 0))}${st.alreadyPromoted ? " · ✓已转正" : ""}
                </div>
              </div>
            `,
              )
              .join("")}
          </div>
        `
            : ""
        }

        ${
          openGaps.length > 0
            ? `
          <div class="ekb-side-section">
            <div class="ekb-side-sec-head">
              <span>${escapeHtml(t("sidebar.gapsTitle"))}</span>
              <span class="ekb-side-badge ekb-side-badge-amber">${d.openGaps.length}</span>
            </div>
            ${openGaps
              .map(
                (gap) => `
              <div class="ekb-side-gap-wrap">
                <div class="ekb-side-row" style="justify-content:space-between;flex-wrap:nowrap">
                  <span class="ekb-side-gap-text" title="${escapeHtml(gap.query)}">${escapeHtml(gap.query)} <span class="ekb-side-muted">×${gap.missCount}</span></span>
                  <span class="ekb-side-row" style="flex-wrap:nowrap;gap:4px">
                    ${
                      tb.available
                        ? `<button type="button" class="ekb-side-btn" style="padding:2px 6px;font-size:10.5px" data-side-dispatch-gap="${escapeHtml(gap.id)}" title="派发到本群任务看板">派任务</button>`
                        : ""
                    }
                    <button type="button" class="ekb-side-btn" data-side-fill-gap="${escapeHtml(gap.id)}" data-side-gap-query="${escapeHtml(gap.query)}">${escapeHtml(t("sidebar.gapFill"))}</button>
                  </span>
                </div>
                ${
                  gap.memoryClues?.length
                    ? `
                  <div class="ekb-side-gap-clue">
                    <span>💡 群记忆有 ${gap.memoryClues.length} 条线索</span>
                    <button type="button" class="ekb-side-btn ekb-side-btn-indigo" style="padding:2px 6px;font-size:10.5px" data-side-promote-gap="${escapeHtml(gap.id)}">用记忆补</button>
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
            : ""
        }

        <div class="ekb-side-section">
          <div class="ekb-side-sec-head">
            <span>${escapeHtml(t("sidebar.quickIndexTitle"))}</span>
            <button type="button" class="ekb-side-btn" data-side-toggle-quick>${escapeHtml(state.quickOpen ? t("sidebar.collapse") : t("sidebar.expand"))}</button>
          </div>
          ${
            state.quickOpen
              ? `
            <form data-side-quick-form style="display:flex;flex-direction:column;gap:6px">
              <select class="ekb-side-select" name="kbId">
                ${(d?.mountedKbs?.length ? d.mountedKbs : allKbs)
                  .map((k) => `<option value="${escapeHtml(k.id)}">${escapeHtml(k.name)}</option>`)
                  .join("")}
              </select>
              <input class="ekb-side-input" name="filePath" placeholder="${escapeHtml(t("sidebar.pathPlaceholder"))}" />
              <input class="ekb-side-input" name="title" value="${escapeHtml(state.quickPrefillTitle)}" placeholder="${escapeHtml(t("sidebar.titlePlaceholder"))}" />
              <textarea class="ekb-side-textarea" name="summary" rows="2" placeholder="${escapeHtml(t("sidebar.summaryPlaceholder"))}"></textarea>
              <input class="ekb-side-input" name="problems" value="${escapeHtml(state.quickPrefillProblems)}" placeholder="${escapeHtml(t("sidebar.problemsPlaceholder"))}" />
              <button type="submit" class="ekb-side-btn ekb-side-btn-primary">${escapeHtml(t("sidebar.quickIndex"))}</button>
            </form>
          `
              : `<div class="ekb-side-muted">${escapeHtml(t("sidebar.quickHint"))}</div>`
          }
        </div>
      </div>
    `;

    root.querySelector("[data-side-dismiss-error]")?.addEventListener("click", () => {
      state.error = "";
      render();
    });
    root.querySelector("[data-side-open-main]")?.addEventListener("click", () => {
      if (typeof openMainPanel !== "function") return;
      try {
        const opened = openMainPanel();
        if (opened === false) {
          showToast("当前宿主未能打开主面板，请点击左侧栏外脑图标");
        }
      } catch {
        showToast("当前宿主未能打开主面板，请点击左侧栏外脑图标");
      }
    });
    root.querySelector("[data-side-refresh]")?.addEventListener("click", () => void refresh());
    root.querySelector("[data-side-copy-mcp]")?.addEventListener("click", async () => {
      try {
        await copyToClipboard(snippets.codex);
        showToast(t("sidebar.toastMcp"));
      } catch (err) {
        state.error = err instanceof Error ? err.message : String(err);
        render();
      }
    });
    root.querySelector("[data-side-copy-proto]")?.addEventListener("click", async () => {
      try {
        await copyToClipboard(snippets.protocol);
        showToast(t("sidebar.toastProto"));
      } catch (err) {
        state.error = err instanceof Error ? err.message : String(err);
        render();
      }
    });
    root.querySelector("[data-side-sync-nav]")?.addEventListener("click", async () => {
      if (!roomId) return;
      try {
        const mem = await readGroupSharedMemory(roomId);
        const preview = await invoke("room.previewNavCard", {
          roomId,
          currentContent: mem.content,
          limit: mem.maxBytes,
          locale: state.locale,
        });
        if (!preview.ok) {
          state.error = preview.message || "导航卡同步失败";
          render();
          return;
        }
        if (!mem.liveAvailable) {
          await copyToClipboard(preview.sectionPreview || preview.next || "");
          showToast("已复制外脑导航卡段落");
          return;
        }
        await writeGroupSharedMemory(roomId, {
          content: preview.next,
          expectedVersion: mem.version,
        });
        const preserved = [
          preview.hasGroupMemorySection ? "group-memory" : "",
          preview.hasTaskBoardSection ? "group-task-board" : "",
        ].filter(Boolean);
        showToast(
          preserved.length > 0
            ? `已同步外脑导航卡（完整保留 ${preserved.join(" / ")}）`
            : "已同步外脑导航卡到群共享记忆",
        );
      } catch (err) {
        state.error = err instanceof Error ? err.message : String(err);
        render();
      }
    });
    root.querySelectorAll("[data-side-promote-task]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const idx = Number(btn.getAttribute("data-side-promote-task"));
        const item = pendingDeliverables[idx];
        if (!item) return;
        btn.disabled = true;
        try {
          const targetKbId = d?.mountedKbs?.[0]?.id || allKbs[0]?.id;
          const res = await invoke("taskBoard.promoteDeliverables", {
            kbId: targetKbId,
            items: [item],
            includeTaskSummary: true,
          });
          await refresh();
          showToast(`已沉淀 #${item.shortId}（+${res.createdCount} 张外脑卡）`);
        } catch (err) {
          state.error = err instanceof Error ? err.message : String(err);
          render();
        }
      });
    });
    root.querySelectorAll("[data-side-promote-staging]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const docId = btn.getAttribute("data-side-promote-staging");
        if (!docId) return;
        btn.disabled = true;
        try {
          const targetKbId = d?.mountedKbs?.[0]?.id || allKbs[0]?.id;
          const res = await invoke("taskBoard.stagingPromote", {
            docIds: [docId],
            kbId: targetKbId,
            roomId: roomId || "",
          });
          await refresh();
          showToast(`已转正暂存稿至正式外脑 (+${res.promotedCount})`);
        } catch (err) {
          state.error = err instanceof Error ? err.message : String(err);
          render();
        }
      });
    });
    root.querySelectorAll("[data-side-cleanup-staging]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const docId = btn.getAttribute("data-side-cleanup-staging");
        if (!docId) return;
        btn.disabled = true;
        try {
          await invoke("taskBoard.stagingCleanup", {
            docIds: [docId],
            roomId: roomId || "",
          });
          await refresh();
          showToast("已清理该临时暂存稿");
        } catch (err) {
          state.error = err instanceof Error ? err.message : String(err);
          render();
        }
      });
    });
    root.querySelectorAll("[data-side-open-task]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const taskId = btn.getAttribute("data-side-open-task") || "";
        if (!taskId || !roomId || typeof openTaskBoardTab !== "function") return;
        try {
          const opened = openTaskBoardTab({ roomId, taskId });
          if (opened === false) {
            showToast("请点击右侧栏「任务看板」图标查看该任务");
          }
        } catch {
          showToast("当前宿主暂不支持直接跳转任务看板标签");
        }
      });
    });
    root.querySelectorAll("[data-side-dispatch-gap]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const gapId = btn.getAttribute("data-side-dispatch-gap");
        if (!gapId) return;
        btn.disabled = true;
        try {
          const res = await invoke("taskBoard.dispatchGap", {
            gapId,
            roomId: roomId || "",
            kbId: d?.mountedKbs?.[0]?.id || allKbs[0]?.id || "",
          });
          if (res.ok) {
            await refresh();
            showToast(`已派发到任务看板 #${res.shortId || ""}`);
          } else {
            if (res.fallbackPrompt) await copyToClipboard(res.fallbackPrompt);
            showToast(res.message || "已复制任务看板建单文案");
          }
        } catch (err) {
          state.error = err instanceof Error ? err.message : String(err);
          render();
        }
      });
    });
    root.querySelectorAll("[data-side-promote-gap]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const gapId = btn.getAttribute("data-side-promote-gap");
        const gap = (d?.openGaps || []).find((g) => g.id === gapId);
        if (!gap || !gap.memoryClues?.length) return;
        try {
          const targetKbId = d?.mountedKbs?.[0]?.id || allKbs[0]?.id;
          await invoke("memory.promote", {
            kbId: targetKbId,
            entries: gap.memoryClues,
            title: gap.query,
            resolveGapId: gap.id,
            resolveGapQuery: gap.query,
          });
          await refresh();
          showToast("已用群记忆线索补齐缺口");
        } catch (err) {
          state.error = err instanceof Error ? err.message : String(err);
          render();
        }
      });
    });
    root.querySelector("[data-side-toggle-quick]")?.addEventListener("click", () => {
      state.quickOpen = !state.quickOpen;
      if (!state.quickOpen) {
        state.quickPrefillTitle = "";
        state.quickPrefillProblems = "";
        state.quickResolveGapId = "";
      }
      render();
    });

    root.querySelectorAll("[data-side-fill-gap]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const gapId = btn.getAttribute("data-side-fill-gap") || "";
        const q = btn.getAttribute("data-side-gap-query") || "";
        state.quickOpen = true;
        state.quickResolveGapId = gapId;
        state.quickPrefillTitle = q;
        state.quickPrefillProblems = q;
        render();
      });
    });

    root.querySelectorAll("[data-side-bind]").forEach((cb) => {
      cb.addEventListener("change", async () => {
        const kbId = cb.getAttribute("data-side-bind");
        try {
          if (cb.checked) {
            await invoke("room.bindKb", { roomId, kbId, enabled: true });
          } else {
            await invoke("room.unbindKb", { roomId, kbId });
          }
          await refresh();
          showToast(cb.checked ? t("sidebar.toastBound") : t("sidebar.toastUnbound"));
        } catch (err) {
          state.error = err instanceof Error ? err.message : String(err);
          render();
        }
      });
    });

    const sideSearchInput = root.querySelector('[data-side-search-form] input[name="q"]');
    if (sideSearchInput) {
      sideSearchInput.addEventListener("input", () => {
        state.searchQuery = sideSearchInput.value;
      });
    }
    root.querySelector("[data-side-search-form]")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const q = String(new FormData(e.currentTarget).get("q") || "").trim();
      await runQuickSearch(q);
    });

    root.querySelector("[data-side-quick-form]")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      const filePath = String(fd.get("filePath") || "").trim();
      try {
        await invoke("doc.create", {
          kbId: String(fd.get("kbId") || ""),
          sourceType: filePath ? (/^https?:\/\//iu.test(filePath) ? "url" : "file_ref") : "note",
          filePath,
          title: String(fd.get("title") || "").trim(),
          summary: String(fd.get("summary") || "").trim(),
          problems: String(fd.get("problems") || "")
            .split(/[,，]/u)
            .map((s) => s.trim())
            .filter(Boolean),
          resolveGapId: state.quickResolveGapId || undefined,
        });
        state.error = "";
        state.quickOpen = false;
        state.quickPrefillTitle = "";
        state.quickPrefillProblems = "";
        state.quickResolveGapId = "";
        await refresh();
        showToast(t("sidebar.toastCreated"));
      } catch (err) {
        state.error = err instanceof Error ? err.message : String(err);
        render();
      }
    });
  }

  void refresh().then(() => {
    if (!disposed && state.searchQuery) {
      void runQuickSearch(state.searchQuery);
    }
  });

  return {
    setSession(nextId) {
      const normalized = normalizeSessionRef(nextId);
      if (normalized && normalized !== state.sessionId) {
        state.sessionId = normalized;
        state.searchHits = null;
        state.searchMemoryHits = [];
        state.searchTaskHits = [];
        state.searchStagingHits = [];
        void refresh();
      }
    },
    applyParams(params) {
      if (!params || typeof params !== "object") return;
      const nextRoom = normalizeSessionRef(params.roomId || params.groupId || "");
      const nextQuery = typeof params.query === "string" && params.query.trim() ? params.query.trim() : "";
      if (nextRoom && nextRoom !== state.sessionId) {
        state.sessionId = nextRoom;
        void refresh().then(() => {
          if (!disposed && nextQuery) void runQuickSearch(nextQuery);
        });
      } else if (nextQuery) {
        void runQuickSearch(nextQuery);
      }
    },
    refresh,
    dispose() {
      disposed = true;
      stopAppearance();
      if (toastTimer) clearTimeout(toastTimer);
      try {
        setTabTitle?.(null);
      } catch {
        // ignore
      }
      root.replaceChildren();
    },
  };
}

function ensurePageStyles(container) {
  const doc = container?.ownerDocument;
  if (!doc) return;
  const rootNode = typeof container.getRootNode === "function" ? container.getRootNode() : doc;
  const isShadow = typeof ShadowRoot !== "undefined" && rootNode instanceof ShadowRoot;
  const target = isShadow ? rootNode : doc.head || doc.documentElement;
  if (!target) return;

  // In light DOM, if web/style.css (which embeds page styles) is already active, skip extra injection
  if (!isShadow) {
    try {
      const probe = doc.createElement("div");
      probe.className = "ekb-root";
      probe.style.display = "none";
      doc.body?.appendChild(probe);
      const hasVar = Boolean(doc.defaultView?.getComputedStyle?.(probe)?.getPropertyValue("--ekb-bg")?.trim());
      probe.remove();
      if (hasVar) return;
    } catch {
      // fall through to explicit fallback stylesheet link
    }
  }

  if (target.querySelector?.("[data-ekb-page-style]")) return;

  // For ShadowRoot containers, clone any host-injected stylesheet containing `.ekb-root` first
  if (isShadow) {
    try {
      for (const styleEl of doc.querySelectorAll("style")) {
        if (styleEl.textContent && styleEl.textContent.includes(".ekb-root")) {
          const clone = doc.createElement("style");
          clone.setAttribute("data-ekb-page-style", "cloned");
          clone.textContent = styleEl.textContent;
          target.appendChild(clone);
          return;
        }
      }
    } catch {
      // fall through to relative stylesheet link
    }
  }

  try {
    const link = doc.createElement("link");
    link.rel = "stylesheet";
    link.setAttribute("data-ekb-page-style", "fallback");
    link.href = new URL("../page/style.css", import.meta.url).href;
    target.appendChild(link);
  } catch {
    // ignore if host restricts relative stylesheet URLs
  }
}

export function activate(api) {
  const invoke = (method, params) =>
    api.backend.invoke(method, params === undefined ? undefined : cleanJson(params));

  const activeSideViews = new Set();
  const groupChangeListeners = new Set();
  let groupsRefreshTimer = null;

  const notifyMountedViews = (snapshot = null) => {
    if (groupsRefreshTimer) clearTimeout(groupsRefreshTimer);
    groupsRefreshTimer = setTimeout(() => {
      groupsRefreshTimer = null;
      for (const view of activeSideViews) {
        void view.refresh();
      }
      for (const fn of groupChangeListeners) {
        try {
          fn(snapshot);
        } catch {
          // isolate listener errors
        }
      }
    }, 140);
  };
  api.track?.(() => {
    if (groupsRefreshTimer) {
      clearTimeout(groupsRefreshTimer);
      groupsRefreshTimer = null;
    }
    activeSideViews.clear();
    groupChangeListeners.clear();
  });

  if (typeof api.navigate?.openThread === "function") {
    api.track?.(publishWebNavigation(globalThis.window, (threadId) => api.navigate.openThread(threadId)));
  }

  // Live Group Chat updates via CodexHost v0.47.1+ `api.threads.watchGroups` (graceful no-op on older hosts)
  if (typeof api.threads?.watchGroups === "function") {
    try {
      let initialized = false;
      const stopWatchGroups = api.threads.watchGroups((snapshot) => {
        if (!initialized) {
          initialized = true;
          return;
        }
        notifyMountedViews(snapshot);
      });
      if (typeof stopWatchGroups === "function") api.track?.(stopWatchGroups);
    } catch {
      // ignore if host restricts watchGroups
    }
  }

  const stopStorage = api.storage?.onChange?.((values) => {
    void invoke("settings.sync", values)
      .then(() => {
        notifyMountedViews();
      })
      .catch(() => {});
  });
  if (stopStorage) api.track?.(stopStorage);

  // 1. Group Chat right sidebar tab
  if (api.rightSidebar && typeof api.rightSidebar.registerTab === "function") {
    const disposeTab = api.rightSidebar.registerTab({
      id: "external-brain-kb",
      title: { en: "External Brain", "zh-CN": "外脑知识库" },
      description: {
        en: "Group Chat mounted external knowledge bases (MCP)",
        "zh-CN": "群聊已挂载的外脑知识库（独立 MCP 服务）",
      },
      icon: STRIP_ICON_SVG,
      keepMounted: true,
      showInGuide: true,
      pinInStrip: true,
      render(container, context) {
        const doc = container.ownerDocument;
        const host = doc.createElement("div");
        container.replaceChildren(host);

        const openTaskBoardTab = (params) => {
          // 1. Try native rightSidebar.openTab (works in custom/preview hosts or if same-extension)
          if (typeof api.rightSidebar?.openTab === "function") {
            const ok = api.rightSidebar.openTab("task-board", { params });
            if (ok !== false) return true;
          }
          // 2. CodexHost v0.47+ isolates openTab() per extension; gracefully click sibling strip button if mounted
          const stripBtn = doc?.querySelector?.('[data-cx-web-ext-right-strip-action^="group-task-board:"]');
          if (stripBtn && typeof stripBtn.click === "function") {
            stripBtn.click();
            return true;
          }
          return false;
        };

        const openMainPanel =
          typeof api.panels?.openMain === "function"
            ? () => api.panels.openMain("group-knowledge-base")
            : null;

        const initialId =
          context.roomId ||
          context.groupId ||
          context.sessionId ||
          context.session?.id ||
          "";

        const view = mountRightSidebarView({
          root: host,
          invoke,
          initialSessionId: initialId,
          initialParams: context.params || null,
          openTaskBoardTab,
          openMainPanel,
          setTabTitle: typeof context.setTitle === "function" ? (title) => context.setTitle(title) : null,
        });
        activeSideViews.add(view);
        const stopSession = context.onSessionChange?.((next) => {
          const nextId = typeof next === "string" ? next : next?.roomId || next?.groupId || next?.id || "";
          if (nextId) view.setSession(nextId);
        });
        const stopParams = context.onParamsChange?.((nextParams) => {
          view.applyParams(nextParams);
        });
        return () => {
          activeSideViews.delete(view);
          stopSession?.();
          stopParams?.();
          view.dispose();
        };
      },
    });
    api.track?.(disposeTab);
  }

  // 2. Main primary sidebar panel for full management workbench
  if (api.panels && typeof api.panels.register === "function") {
    const disposePanel = api.panels.register({
      id: "group-knowledge-base",
      title: { en: "External Brain KB", "zh-CN": "外脑知识库" },
      icon: STRIP_ICON_SVG,
      placement: "main",
      render(container, panelSignal) {
        const doc = container.ownerDocument;
        ensurePageStyles(container);
        const host = doc.createElement("div");
        host.style.width = "100%";
        host.style.minHeight = "100%";
        container.replaceChildren(host);

        const schemeListeners = new Set();
        const localeListeners = new Set();
        let currentScheme = detectColorScheme(container);
        let currentLocale = detectLocale(container);

        const stopAppearance = observeHostAppearance(container, ({ colorScheme, locale }) => {
          if (colorScheme !== currentScheme) {
            currentScheme = colorScheme;
            for (const fn of schemeListeners) fn(currentScheme);
          }
          if (locale !== currentLocale) {
            currentLocale = locale;
            for (const fn of localeListeners) fn(currentLocale);
          }
        });

        let unmountFn = null;
        let disposed = false;
        const cleanup = () => {
          if (disposed) return;
          disposed = true;
          stopAppearance();
          schemeListeners.clear();
          localeListeners.clear();
          unmountFn?.();
          unmountFn = null;
          host.remove();
        };
        panelSignal?.addEventListener?.("abort", cleanup, { once: true });

        const bridgedAssets =
          api.assets && typeof api.assets.url === "function"
            ? { url: async (assetPath) => api.assets.url(assetPath) }
            : undefined;

        void Promise.resolve(
          mountFullPage(host, {
            id: "group-knowledge-base",
            apiVersion: 1,
            hostTarget: "web",
            locale: currentLocale,
            colorScheme: currentScheme,
            signal: panelSignal,
            backend: api.backend,
            storage: api.storage,
            assets: bridgedAssets,
            navigate: api.navigate,
            harnesses: api.harnesses,
            panels: api.panels,
            onLocaleChange: (cb) => {
              localeListeners.add(cb);
              return () => localeListeners.delete(cb);
            },
            onColorSchemeChange: (cb) => {
              schemeListeners.add(cb);
              return () => schemeListeners.delete(cb);
            },
            onGroupsChange: (cb) => {
              groupChangeListeners.add(cb);
              return () => groupChangeListeners.delete(cb);
            },
          }),
        ).then((fn) => {
          if (disposed) fn?.();
          else unmountFn = fn;
        });

        return cleanup;
      },
    });
    api.track?.(disposePanel);
  }
}
