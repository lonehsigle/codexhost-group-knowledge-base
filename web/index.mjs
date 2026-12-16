/**
 * CodexHost Web host entry:
 * 1. Registers a pinned right-sidebar tab inside Group Chat (`api.rightSidebar.registerTab`)
 *    for in-place External Brain mounting, quick search, quick index/upload, and one-click MCP copy.
 * 2. Registers a main primary sidebar entry (`api.panels.register({ placement: "main" })`)
 *    reusing the full cross-platform management page (`../page/index.mjs`).
 */

import { mount as mountFullPage } from "../page/index.mjs";
import { buildMcpSnippets, cleanJson, copyToClipboard, escapeHtml } from "../shared/format.mjs";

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

function mountRightSidebarView({ root, invoke, initialSessionId }) {
  const state = {
    sessionId: initialSessionId || "",
    data: null,
    searchQuery: "",
    searchHits: null,
    quickOpen: false,
    toast: "",
    error: "",
  };
  let disposed = false;
  let toastTimer = null;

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
      <div class="ekb-side-root">
        <div class="ekb-side-header">
          <h3 class="ekb-side-title">外脑知识库 (MCP)</h3>
          <span class="ekb-side-badge">${d?.mode === "hybrid" ? "向量混合" : "零配置索引"}</span>
        </div>

        ${state.error ? `<div class="ekb-side-toast" style="background:#dc2626">${escapeHtml(state.error)}</div>` : ""}
        ${state.toast ? `<div class="ekb-side-toast">${escapeHtml(state.toast)}</div>` : ""}

        <div class="ekb-side-section">
          <div class="ekb-side-sec-head">
            <span>${d?.room ? `当前群：${escapeHtml(d.room.title)}` : "全部知识库作用域"}</span>
            <button type="button" class="ekb-side-btn" data-side-refresh>刷新</button>
          </div>
          ${
            allKbs.length === 0
              ? `<div class="ekb-side-muted">暂无知识库</div>`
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
                    <span class="ekb-side-muted">${kb.stats?.docCount || 0} 条</span>
                  </label>
                `;
                  })
                  .join("")
          }
          <div class="ekb-side-row" style="margin-top:2px">
            <button type="button" class="ekb-side-btn ekb-side-btn-primary" data-side-copy-mcp>复制本群 MCP</button>
            <button type="button" class="ekb-side-btn" data-side-copy-proto>复制群记忆协议</button>
          </div>
        </div>

        <div class="ekb-side-section">
          <div class="ekb-side-sec-head">
            <span>快速查外脑</span>
          </div>
          <form data-side-search-form class="ekb-side-row">
            <input class="ekb-side-input" style="flex:1" name="q" placeholder="搜标题/摘要/关联问题..." value="${escapeHtml(state.searchQuery)}" />
            <button type="submit" class="ekb-side-btn">查</button>
          </form>
          ${
            state.searchHits
              ? state.searchHits.length === 0
                ? `<div class="ekb-side-muted">未命中索引卡</div>`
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

        <div class="ekb-side-section">
          <div class="ekb-side-sec-head">
            <span>原地快捷建索引（PDF 零解析）</span>
            <button type="button" class="ekb-side-btn" data-side-toggle-quick>${state.quickOpen ? "收起" : "展开"}</button>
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
              <input class="ekb-side-input" name="filePath" placeholder="本地 PDF / MD 绝对路径（可选）" />
              <input class="ekb-side-input" name="title" placeholder="索引标题（留空自动取文件名）" />
              <textarea class="ekb-side-textarea" name="summary" rows="2" placeholder="一句话说明这份资料适合什么时候查"></textarea>
              <input class="ekb-side-input" name="problems" placeholder="关联问题（逗号分隔，提升召回）" />
              <button type="submit" class="ekb-side-btn ekb-side-btn-primary">以索引形式新建</button>
            </form>
          `
              : `<div class="ekb-side-muted">支持直接登记本地 PDF/MD 路径为外脑索引卡，复杂资料请在主页面使用「会话协助导入」。</div>`
          }
        </div>
      </div>
    `;

    root.querySelector("[data-side-refresh]")?.addEventListener("click", () => void refresh());
    root.querySelector("[data-side-copy-mcp]")?.addEventListener("click", async () => {
      await copyToClipboard(snippets.codex);
      showToast("已复制本群 Codex MCP 配置");
    });
    root.querySelector("[data-side-copy-proto]")?.addEventListener("click", async () => {
      await copyToClipboard(snippets.protocol);
      showToast("已复制群记忆外脑协作规范");
    });
    root.querySelector("[data-side-toggle-quick]")?.addEventListener("click", () => {
      state.quickOpen = !state.quickOpen;
      render();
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
        showToast(cb.checked ? "已挂载到当前群" : "已取消挂载");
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
      });
      state.searchHits = res.hits || [];
      render();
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
        problems: String(fd.get("problems") || "").split(/[,，]/u).map((s) => s.trim()).filter(Boolean),
      });
      state.quickOpen = false;
      await refresh();
      showToast("已新建外脑索引卡");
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

        const syncAppearance = () => {
          const nextScheme = detectColorScheme(doc);
          if (nextScheme !== currentScheme) {
            currentScheme = nextScheme;
            for (const fn of schemeListeners) fn(currentScheme);
          }
          const nextLocale = detectLocale(doc);
          if (nextLocale !== currentLocale) {
            currentLocale = nextLocale;
            for (const fn of localeListeners) fn(currentLocale);
          }
        };

        const observer = new MutationObserver(syncAppearance);
        if (doc?.body) {
          observer.observe(doc.body, { attributes: true, attributeFilter: ["data-ds-dark-theme", "class", "data-theme"] });
        }
        if (doc?.documentElement) {
          observer.observe(doc.documentElement, { attributes: true, attributeFilter: ["lang", "data-theme", "data-ds-dark-theme", "class"] });
        }

        let unmountFn = null;
        let disposed = false;
        const cleanup = () => {
          if (disposed) return;
          disposed = true;
          observer.disconnect();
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
