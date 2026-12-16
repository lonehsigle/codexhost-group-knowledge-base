/**
 * Generates a self-contained zero-dependency Node stdio -> Streamable HTTP MCP bridge
 * written to `$CODEXHOST_DATA_DIR/host-extension-data/group-knowledge-base/mcp-stdio-bridge.mjs`.
 */
export function buildStdioBridgeScript() {
  return `#!/usr/bin/env node
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const runtimePath = path.join(__dirname, "mcp-runtime.json");
const REQUEST_TIMEOUT_MS = 30_000;

process.stdout.on("error", (err) => {
  if (err && err.code === "EPIPE") process.exit(0);
});

function resolveEndpoint() {
  const envUrl = (process.env.GROUP_KB_MCP_URL || "").trim();
  const envToken = (process.env.GROUP_KB_MCP_TOKEN || "").trim();
  if (envUrl) return { url: envUrl, token: envToken, hasToken: Boolean(envToken), disabled: false };
  try {
    const runtime = JSON.parse(readFileSync(runtimePath, "utf8"));
    if (runtime && runtime.running === false) {
      return { url: null, token: envToken, hasToken: runtime.hasToken === true, disabled: true };
    }
    if (runtime && typeof runtime.url === "string" && runtime.url) {
      return { url: runtime.url, token: envToken, hasToken: runtime.hasToken === true, disabled: false };
    }
  } catch {
    // fallback below
  }
  return { url: "http://127.0.0.1:39745/mcp", token: envToken, hasToken: false, disabled: false };
}

function writeJsonRpcLine(payload) {
  if (payload === null || payload === undefined) return;
  process.stdout.write(\`\${JSON.stringify(payload)}\\n\`);
}

function writeErrorIfRequested(parsed, code, message) {
  if (Array.isArray(parsed)) {
    const replies = parsed
      .filter((item) => item && typeof item === "object" && Object.prototype.hasOwnProperty.call(item, "id"))
      .map((item) => ({ jsonrpc: "2.0", id: item.id, error: { code, message } }));
    if (replies.length > 0) writeJsonRpcLine(replies);
    return;
  }
  if (parsed && typeof parsed === "object" && Object.prototype.hasOwnProperty.call(parsed, "id")) {
    writeJsonRpcLine({ jsonrpc: "2.0", id: parsed.id, error: { code, message } });
  }
}

let sessionId = null;
let sessionUrl = null;
let negotiatedProtocolVersion = null;
let buffer = "";

async function forwardMessage(rawLine) {
  const trimmed = rawLine.trim();
  if (!trimmed) return;
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    writeJsonRpcLine({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
    return;
  }
  const { url, token, hasToken, disabled } = resolveEndpoint();
  if (disabled || !url) {
    writeErrorIfRequested(parsed, -32000, "External Brain Knowledge Base local MCP server is disabled or stopped.");
    return;
  }
  if (sessionUrl !== url) {
    sessionId = null;
    negotiatedProtocolVersion = null;
    sessionUrl = url;
  }
  const headers = {
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (sessionId) headers["mcp-session-id"] = sessionId;
  if (negotiatedProtocolVersion) headers["mcp-protocol-version"] = negotiatedProtocolVersion;
  if (token) headers.authorization = \`Bearer \${token}\`;

  try {
    const response = await fetch(url, {
      method: "POST",
      headers,
      body: JSON.stringify(parsed),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const nextSession = response.headers.get("mcp-session-id");
    if (nextSession) sessionId = nextSession;
    const nextProto = response.headers.get("mcp-protocol-version");
    if (nextProto) negotiatedProtocolVersion = nextProto;
    if (response.status === 202 || response.status === 204) return;

    const text = await response.text();
    if (!response.ok) {
      const tokenHint =
        response.status === 401 && hasToken && !token
          ? " (set GROUP_KB_MCP_TOKEN env var to match plugin mcpToken)"
          : "";
      writeErrorIfRequested(parsed, -32000, \`External Brain MCP HTTP \${response.status}: \${text.slice(0, 260)}\${tokenHint}\`);
      return;
    }
    if (!text.trim()) return;
    writeJsonRpcLine(JSON.parse(text));
  } catch (error) {
    writeErrorIfRequested(
      parsed,
      -32000,
      \`External Brain MCP backend unreachable (\${url}): \${error instanceof Error ? error.message : String(error)}\`,
    );
  }
}

process.stdin.setEncoding("utf8");
let chain = Promise.resolve();
const enqueueLine = (line) => {
  chain = chain.then(() => forwardMessage(line)).catch(() => undefined);
};
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let idx;
  while ((idx = buffer.indexOf("\\n")) !== -1) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    enqueueLine(line);
  }
});
process.stdin.on("end", () => {
  if (buffer.trim()) {
    const tail = buffer;
    buffer = "";
    enqueueLine(tail);
  }
});
`;
}
