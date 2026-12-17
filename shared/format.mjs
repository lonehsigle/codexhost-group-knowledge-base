export function cleanJson(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (Array.isArray(value)) return value.map(cleanJson);
  if (typeof value === "object") {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
      if (typeof v === "number" && !Number.isFinite(v)) continue;
      out[k] = cleanJson(v);
    }
    return out;
  }
  return value;
}

export function escapeHtml(input) {
  return String(input ?? "")
    .replace(/&/gu, "&amp;")
    .replace(/</gu, "&lt;")
    .replace(/>/gu, "&gt;")
    .replace(/"/gu, "&quot;")
    .replace(/'/gu, "&#39;");
}

export function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!n || n <= 0) return "0 B";
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatRelativeTime(iso, locale = "zh-CN") {
  if (!iso) return "";
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const isZh = String(locale || "zh-CN").toLowerCase().startsWith("zh");
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return isZh ? "刚刚" : "just now";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return isZh ? `${diffMin} 分钟前` : `${diffMin}m ago`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return isZh ? `${diffHour} 小时前` : `${diffHour}h ago`;
  const days = Math.floor(diffHour / 24);
  return isZh ? `${days} 天前` : `${days}d ago`;
}

export async function copyToClipboard(text) {
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // fallback below
  }
  try {
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.opacity = "0";
    area.style.pointerEvents = "none";
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
    return ok;
  } catch {
    return false;
  }
}

export function outlineToEditorText(outline) {
  if (!Array.isArray(outline)) return "";
  return outline
    .map((item) => (item.hint ? `${item.hint}: ${item.title}` : item.title))
    .join("\n");
}

export function parseOutlineEditorText(text) {
  return String(text ?? "")
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const m = /^([^:：]+)\s*[:：]\s*(.+)$/u.exec(line);
      if (m && /^(?:P\d|L\d|§|\d+\.?|Ch)/iu.test(m[1].trim())) {
        return { title: m[2].trim(), level: 1, hint: m[1].trim() };
      }
      return { title: line.replace(/^[-*•]\s*/u, ""), level: 1, hint: "" };
    });
}

export function buildGroupBrainProtocol({ roomId = "", roomTitle = "", taskBoardAvailable = false } = {}) {
  const scopeHint = roomId
    ? `当前群聊 roomId 为 \`${roomId}\`${roomTitle ? `（${roomTitle}）` : ""}，调用外脑工具时优先传 \`roomId: "${roomId}"\`。`
    : "调用外脑工具时传入当前群聊的 `roomId` 或 `threadId` 自动定位本群挂载的知识库。";
  const lines = [
    "## 外脑知识库协作规范（External Brain MCP）",
    `1. ${scopeHint}`,
    "2. 遇到规范、架构、历史资料、PDF 手册、文件夹目录或项目背景问题时，先调用 `kb_search(query, intent/tags)` 查询外脑索引卡（注意同时查看返回的知识库 Context 指引与「⚠️ 群记忆最新校正/规则」，如有冲突优先遵循最新群记忆校正），必要时用 `kb_list()` 查看已挂载的知识库。",
    "3. 命中目录总览卡（MOC）或多张卡片时，优先用 `kb_get_doc_index(doc)` 查看子目录清单与 `[[wikilinks]]` 反向链接，再用 `kb_batch_get(docs)` 一次批量读取：",
    "   - 若为 Markdown/纯文本，可调用 `kb_read_content(doc, heading/startLine)` 获取带行号的局部正文；",
    "   - 若为未解析的 PDF/二进制原件，直接用自身文件/PDF 阅读能力打开返回的 `filePath` 并参考页码提示定位。",
    "4. **双轨沉淀分工**：长文档、目录索引、SOP 或补齐 `kb_get_gaps()` 缺口调用 `kb_upsert_index(...)` 沉淀进外脑；一句话高频红线、最新纠错或短期状态请在群内按 `规则：` / `决策：` / `纠错：` 格式输出，方便增强记忆库（`group-memory`）提炼并注入群共享记忆。",
  ];
  if (taskBoardAvailable) {
    lines.push(
      "5. **与任务看板（`group-task-board`）协同闭环**：`kb_search` 会同步附带本群相关进行中/已完成任务、产物路径及本群临时协作暂存稿（无 `@` 前缀）；协作过程产生的中间调研稿、长分析或交接草稿，优先调用 `kb_task_staging(action=\"write\", roomId, taskShortId, ...)` 写入本群隔离暂存目录（可将返回路径挂到任务 `artifacts`）；任务完结后调用 `kb_task_staging(action=\"promote\")` 或 `kb_upsert_index(...)` 将长期价值文档转正入正式外脑并按需 `cleanup` 清理草稿；涉及成员汇报时切勿随意加 `@` 前缀。",
    );
  }
  return lines.join("\n");
}

export function buildMcpSnippets({
  url = "http://127.0.0.1:39745/mcp",
  roomUrl = "",
  kbUrl = "",
  stdioBridgePath = "",
  hasToken = false,
  roomId = "",
  roomTitle = "",
  taskBoardAvailable = false,
  serverName = "external-brain-kb",
} = {}) {
  const effectiveUrl = roomUrl || kbUrl || url;
  const authHeaderToml = hasToken
    ? `\nhttp_headers = { Authorization = "Bearer <YOUR_MCP_TOKEN>" }`
    : "";
  const authFlagClaude = hasToken
    ? ` --header "Authorization: Bearer <YOUR_MCP_TOKEN>"`
    : "";
  const jsonHeaders = hasToken
    ? `,\n      "headers": {\n        "Authorization": "Bearer <YOUR_MCP_TOKEN>"\n      }`
    : "";

  const codex = `[mcp_servers.${serverName}]\nurl = "${effectiveUrl}"${authHeaderToml}`;
  const claude = `claude mcp add --transport http ${serverName} "${effectiveUrl}"${authFlagClaude}`;
  const json = JSON.stringify(
    {
      mcpServers: {
        [serverName]: {
          url: effectiveUrl,
          ...(hasToken ? { headers: { Authorization: "Bearer <YOUR_MCP_TOKEN>" } } : {}),
        },
      },
    },
    null,
    2,
  );
  const stdio = JSON.stringify(
    {
      mcpServers: {
        [serverName]: {
          command: "node",
          args: [stdioBridgePath || "<CODEXHOST_DATA_DIR>/host-extension-data/group-knowledge-base/mcp-stdio-bridge.mjs"],
          env: {
            GROUP_KB_MCP_URL: effectiveUrl,
            ...(hasToken ? { GROUP_KB_MCP_TOKEN: "<YOUR_MCP_TOKEN>" } : {}),
          },
        },
      },
    },
    null,
    2,
  );

  return {
    effectiveUrl,
    codex,
    claude,
    json: json || `{\n  "mcpServers": {\n    "${serverName}": {\n      "url": "${effectiveUrl}"${jsonHeaders}\n    }\n  }\n}`,
    stdio,
    protocol: buildGroupBrainProtocol({ roomId, roomTitle, taskBoardAvailable }),
  };
}

export async function callCodexHostGroupRpc(method, args = {}) {
  const rpcId = `ekb-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  const signal =
    typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(15_000)
      : undefined;
  const res = await fetch(`api/codexhost/${method}`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      type: "client-request",
      rpcId,
      method,
      payload: { args },
    }),
    ...(signal ? { signal } : {}),
  });
  const text = await res.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error(`HTTP ${res.status}`);
  }
  const result = data?.result;
  if (!res.ok || !result || result.ok === false) {
    throw new Error(result?.error || data?.error || `HTTP ${res.status}`);
  }
  return result.value;
}

export async function readGroupSharedMemory(roomId) {
  const groupId = String(roomId || "").trim().toLowerCase();
  if (!groupId) {
    return { liveAvailable: false, content: "", version: 0, maxBytes: 4096 };
  }
  try {
    const [memRes, groupRes] = await Promise.all([
      callCodexHostGroupRpc("groups/memory/read", { groupId }),
      callCodexHostGroupRpc("groups/get", { groupId }).catch(() => null),
    ]);
    const content = String(memRes?.content ?? memRes?.memory?.content ?? "");
    const version = Number(memRes?.version ?? memRes?.memoryVersion ?? groupRes?.memoryVersion ?? 0);
    const rawLimit = Number(memRes?.maxBytes ?? groupRes?.memoryMaxBytes ?? 4096);
    const maxBytes = Number.isInteger(rawLimit) && rawLimit >= 1024 ? rawLimit : 4096;
    return { liveAvailable: true, content, version, maxBytes };
  } catch {
    return { liveAvailable: false, content: "", version: 0, maxBytes: 4096 };
  }
}

export async function writeGroupSharedMemory(roomId, { content, expectedVersion } = {}) {
  const groupId = String(roomId || "").trim().toLowerCase();
  const args = { groupId, content: String(content ?? "") };
  if (Number.isInteger(expectedVersion) && expectedVersion >= 0) {
    args.expectedVersion = expectedVersion;
  }
  return await callCodexHostGroupRpc("groups/memory/update", args);
}
