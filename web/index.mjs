/**
 * CodexHost Web host entry:
 * 1. Registers a pinned right-sidebar tab inside Group Chat (`api.rightSidebar.registerTab`)
 *    for in-place External Brain mounting, quick search, knowledge-gap alerts, quick index/upload, and one-click MCP copy.
 * 2. Registers a main primary sidebar entry (`api.panels.register({ placement: "main" })`)
 *    reusing the full cross-platform management page (`../page/index.mjs`).
 */

import { mount as mountFullPage } from "../page/index.mjs";
import { buildMcpSnippets, cleanJson, copyToClipboard, escapeHtml } from "../shared/format.mjs";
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

function detectColorScheme(doc) {
  const body = doc?.body;
  const html = doc?.documentElement;
  if (
    body?.hasAttribute("data-ds-dark-theme") ||
    html?.hasAttribute("data-ds-dark-theme") ||
    html?.getAttribute("data-theme") === "dark" ||
    body?.getAttribute("data-theme") === "dark" ||
    html?.classList.contains("dark") ||
    body?.classList.contains("dark")
  ) {
    return "dark";
  }
  if (doc?.defaultView?.matchMedia?.("(prefers-color-scheme: dark)")?.matches) {
    return "dark";
  }
  return "light";
}

function detectLocale(doc) {
  const lang = doc?.documentElement?.lang || doc?.defaultView?.navigator?.language || "zh-CN";
  return lang.toLowerCase().startsWith("zh") ? "zh-CN" : "en";
}

function observeHostAppearance(doc, onChange) {
  let scheme = detectColorScheme(doc);
  let locale = detectLocale(doc);
  const check = () => {
    const nextScheme = detectColorScheme(doc);
    const nextLocale = detectLocale(doc);
    if (nextScheme !== scheme || nextLocale !== locale) {
      scheme = nextScheme;
      locale = nextLocale;
      onChange({ colorScheme: scheme, locale });
    }
  };
  const observer = new MutationObserver(check);
  if (doc?.body) {
    observer.observe(doc.body, {
      attributes: true,
      attributeFilter: ["data-ds-dark-theme", "class", "data-theme"],
    });
  }
  if (doc?.documentElement) {
    observer.observe(doc.documentElement, {
      attributes: true,
      attributeFilter: ["lang", "data-theme", "data-ds-dark-theme", "class"],
    });
  }
  return () => observer.disconnect();
}

function mountRightSidebarView({ root, invoke, initialSessionId }) {
  const doc = root.ownerDocument;
  const state = {
    sessionId: initialSessionId || "",
    locale: detectLocale(doc),
    colorScheme: detectColorScheme(doc),
    data: null,
    searchQuery: "",
    searchHits: null,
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

  const stopAppearance = observeHostAppearance(doc, ({ colorScheme, locale }) => {
    state.colorScheme = colorScheme;
    state.locale = locale;
    render();
  });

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

  async function refresh() {
    try {
      const res = await invoke("room.resolve", { sessionId: state.sessionId });
      if (disposed) return;
      state.data = res;
      state.error = "";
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
    });

    root.innerHTML = `
      <div class="ekb-side-root" data-ekb-theme="${escapeHtml(state.colorScheme)}">
        <div class="ekb-side-header">
          <h3 class="ekb-side-title">${escapeHtml(t("sidebar.title"))}</h3>
          <span class="ekb-side-badge">${escapeHtml(d?.mode === "hybrid" ? t("sidebar.mode.hybrid") : t("sidebar.mode.indexOnly"))}</span>
        </div>

        ${state.error ? `<div class="ekb-side-toast" style="background:#dc2626;color:#ffffff">${escapeHtml(state.error)}</div>` : ""}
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
              <div class="ekb-side-gap">
                <span class="ekb-side-gap-text" title="${escapeHtml(gap.query)}">${escapeHtml(gap.query)} <span class="ekb-side-muted">×${gap.missCount}</span></span>
                <button type="button" class="ekb-side-btn" data-side-fill-gap="${escapeHtml(gap.id)}" data-side-gap-query="${escapeHtml(gap.query)}">${escapeHtml(t("sidebar.gapFill"))}</button>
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

    root.querySelector("[data-side-refresh]")?.addEventListener("click", () => void refresh());
    root.querySelector("[data-side-copy-mcp]")?.addEventListener("click", async () => {
      await copyToClipboard(snippets.codex);
      showToast(t("sidebar.toastMcp"));
    });
    root.querySelector("[data-side-copy-proto]")?.addEventListener("click", async () => {
      await copyToClipboard(snippets.protocol);
      showToast(t("sidebar.toastProto"));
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
        if (cb.checked) {
          await invoke("room.bindKb", { roomId, kbId, enabled: true });
        } else {
          await invoke("room.unbindKb", { roomId, kbId });
        }
        await refresh();
        showToast(cb.checked ? t("sidebar.toastBound") : t("sidebar.toastUnbound"));
      });
    });

    root.querySelector("[data-side-search-form]")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const q = String(new FormData(e.currentTarget).get("q") || "").trim();
      state.searchQuery = q;
      if (!q) {
        state.searchHits = null;
        render();
        return;
      }
      const res = await invoke("search.hitTest", {
        query: q,
        roomId: roomId || undefined,
        topK: 5,
        recordGaps: true,
      });
      state.searchHits = res.hits || [];
      if (res.gapRecorded) {
        await refresh();
      } else {
        render();
      }
    });

    root.querySelector("[data-side-quick-form]")?.addEventListener("submit", async (e) => {
      e.preventDefault();
      const fd = new FormData(e.currentTarget);
      const filePath = String(fd.get("filePath") || "").trim();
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
      state.quickOpen = false;
      state.quickPrefillTitle = "";
      state.quickPrefillProblems = "";
      state.quickResolveGapId = "";
      await refresh();
      showToast(t("sidebar.toastCreated"));
    });
  }

  void refresh();

  return {
    setSession(nextId) {
      if (nextId && nextId !== state.sessionId) {
        state.sessionId = nextId;
        void refresh();
      }
    },
    refresh,
    dispose() {
      disposed = true;
      stopAppearance();
      if (toastTimer) clearTimeout(toastTimer);
      root.replaceChildren();
    },
  };
}

export function activate(api) {
  const invoke = (method, params) =>
    api.backend.invoke(method, params === undefined ? undefined : cleanJson(params));

  const stopStorage = api.storage?.onChange?.((values) => {
    void invoke("settings.sync", values).catch(() => {});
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
        const host = container.ownerDocument.createElement("div");
        container.replaceChildren(host);
        const view = mountRightSidebarView({
          root: host,
          invoke,
          initialSessionId: context.sessionId,
        });
        const stopSession = context.onSessionChange?.((next) => {
          if (next?.id) view.setSession(next.id);
        });
        return () => {
          stopSession?.();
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
      placement: "main",
      render(container, panelSignal) {
        const doc = container.ownerDocument;
        const schemeListeners = new Set();
        const localeListeners = new Set();
        let currentScheme = detectColorScheme(doc);
        let currentLocale = detectLocale(doc);

        const stopAppearance = observeHostAppearance(doc, ({ colorScheme, locale }) => {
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
        };
        panelSignal?.addEventListener?.("abort", cleanup, { once: true });

        void Promise.resolve(
          mountFullPage(container, {
            id: "group-knowledge-base",
            apiVersion: 1,
            hostTarget: "web",
            locale: currentLocale,
            colorScheme: currentScheme,
            signal: panelSignal,
            backend: api.backend,
            onLocaleChange: (cb) => {
              localeListeners.add(cb);
              return () => localeListeners.delete(cb);
            },
            onColorSchemeChange: (cb) => {
              schemeListeners.add(cb);
              return () => schemeListeners.delete(cb);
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
