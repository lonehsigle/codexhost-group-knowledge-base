// `page` and `web` entries run in the same CH Web document, but Relay No-SW mode loads each
// module graph from its own Blob URLs, so module state is not shared: keep it on the window.
const WEB_NAVIGATION_KEY = Symbol.for("codexhost.group-knowledge-base.openThread");

/** Let this extension's `page` reuse the `web` entry's native `api.navigate.openThread`. */
export function publishWebNavigation(win, openThread) {
  if (!win || typeof openThread !== "function") return () => {};
  win[WEB_NAVIGATION_KEY] = openThread;
  return () => {
    if (win[WEB_NAVIGATION_KEY] === openThread) delete win[WEB_NAVIGATION_KEY];
  };
}

/**
 * Resolve how the management page opens a session, or null when the host cannot.
 * `HostExtensionPageApi` has no `navigate`, and `ctx.windows.showHost` always drives the Desktop
 * Shell on the Host machine, so a browser or phone viewing CH Web must navigate itself instead.
 */
export function resolveOpenThread({ api, invoke, canOpenHostSession = false, win = globalThis.window }) {
  if (typeof api?.navigate?.openThread === "function") {
    return (threadId) => api.navigate.openThread(threadId);
  }
  const isBrowser =
    api?.hostTarget === "web" &&
    typeof win?.location?.assign === "function" &&
    typeof win.__codexhostHostNavigation?.onRoute !== "function";
  if (isBrowser) {
    return async (threadId) => {
      if (win[WEB_NAVIGATION_KEY]) return win[WEB_NAVIGATION_KEY](threadId);
      const url = new URL(win.location.href);
      url.searchParams.delete("room");
      url.searchParams.set("session", threadId);
      win.location.assign(url.href);
    };
  }
  return canOpenHostSession ? (threadId) => invoke("host.openSession", { threadId }) : null;
}
