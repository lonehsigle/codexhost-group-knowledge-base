import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { isManagedWorktreePath, managedWorktreeRoots } from "./artifact-paths.mjs";
import { embedDocument, formatSearchHitsMarkdown, searchKnowledgeBases } from "./retrieval.mjs";
import {
  extractGroupRoomId,
  extractThreadId,
  findGroupRoomByThreadId,
  getGroupRoom,
  listGroupRooms,
} from "./rooms.mjs";
import {
  MAX_STAGING_FILE_BYTES,
  MAX_STAGING_ROOM_BYTES,
  renderKbCatalogMarkdown,
  toJsonSafe,
} from "./store.mjs";

function loadManifestVersion() {
  try {
    const raw = readFileSync(new URL("../manifest.json", import.meta.url), "utf8");
    const parsed = JSON.parse(raw);
    if (typeof parsed?.version === "string" && parsed.version.trim()) return parsed.version.trim();
  } catch {
    // ignore
  }
  return "1.0.0";
}

const SERVER_INFO = {
  name: "codexhost-group-knowledge-base",
  version: loadManifestVersion(),
};
const SUPPORTED_PROTOCOL_VERSIONS = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_BATCH_SIZE = 32;
const MAX_HTTP_SESSIONS = 1024;
const MAX_SSE_CLIENTS = 64;

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

export const MCP_TOOL_DEFINITIONS = [
  {
    name: "kb_list",
    description:
      "List mounted External Brain knowledge bases visible to the current group chat room (or all knowledge bases if unscoped), including document counts, scope, agent context guidance, and whether vector hybrid retrieval or zero-config index mode is active.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        roomId: { type: "string", description: "Optional CodexHost Group Chat room UUID." },
        threadId: {
          type: "string",
          description: "Optional native Thread ID used to auto-discover the owning group chat room.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "kb_search",
    description:
      "Search External Brain knowledge bases mounted to this group chat. Works in Zero-Config External Brain Index mode (FTS5 BM25 + multilingual scoring across titles, summaries, outlines, tags, MaxKB-style related problems, notes) and upgrades automatically to hybrid vector + RRF + rerank search when models are configured. Automatically tracks knowledge gaps when queries miss.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Natural language question or keywords to search." },
        roomId: { type: "string", description: "Optional group room UUID to scope search to its mounted KBs." },
        threadId: { type: "string", description: "Optional native Thread ID to auto-resolve the group room." },
        kb: { type: "string", description: "Optional specific knowledge base ID or slug filter." },
        intent: {
          type: "string",
          description: "Optional disambiguation context (QMD-style) nudging ranking without excluding results.",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Optional metadata tag filter (matches documents carrying any of these tags).",
        },
        ext: {
          type: "string",
          description: "Optional file extension filter (e.g. '.pdf', '.md').",
        },
        parseMode: {
          type: "string",
          enum: ["index_only", "parsed_chunks"],
          description: "Optional filter by document parse mode.",
        },
        mode: {
          type: "string",
          enum: ["auto", "index", "vector", "hybrid"],
          description: "Retrieval mode (default 'auto').",
        },
        minScore: {
          type: "number",
          minimum: 0,
          maximum: 1,
          description: "Minimum relevance threshold 0..1.",
        },
        includeGroupMemory: {
          type: "boolean",
          description:
            "Also recall matching entries and latest rules/corrections from the sibling group-memory library if installed (default true).",
        },
        includeTaskBoard: {
          type: "boolean",
          description:
            "When roomId/threadId is provided and the sibling group-task-board extension is installed, also include matching live tasks & deliverable paths from this room's task board (default true).",
        },
        includeStaging: {
          type: "boolean",
          description:
            "When roomId/threadId is provided and the sibling group-task-board extension is installed, also search this room's ephemeral task-staging drafts in a separate stagingHits section (default true).",
        },
        topK: { type: "integer", minimum: 1, maximum: 20, description: "Max hits to return (default 6)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "kb_list_docs",
    description:
      "Browse indexed documents (PDF, Markdown, directories, URLs, notes) inside mounted External Brain knowledge bases with optional tag, extension, or keyword filter.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        roomId: { type: "string", description: "Optional group room UUID." },
        threadId: { type: "string", description: "Optional native Thread ID." },
        kb: { type: "string", description: "Optional knowledge base ID or slug." },
        tag: { type: "string", description: "Optional tag filter." },
        ext: { type: "string", description: "Optional file extension filter (e.g. '.pdf', '.md')." },
        query: { type: "string", description: "Optional substring filter." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Max documents to list (default 30)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "kb_get_doc_index",
    description:
      "Get the full External Brain Index Card of a single document (summary, full chapter/page outline, related problems, notes, wikilinks/backlinks/related docs, version, hit stats, and exact local filePath).",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        doc: { type: "string", description: "Document UUID or shortId (e.g. 'doc-a1b2c3')." },
        roomId: { type: "string", description: "Optional group room UUID for scope check." },
        threadId: { type: "string", description: "Optional native Thread ID for scope check." },
      },
      required: ["doc"],
      additionalProperties: false,
    },
  },
  {
    name: "kb_batch_get",
    description:
      "Batch retrieve up to 10 External Brain Index Cards in one round-trip (inspired by QMD multi_get), optionally including bounded plain-text excerpts.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        docs: {
          type: "array",
          items: { type: "string" },
          minItems: 1,
          maxItems: 10,
          description: "Array of document UUIDs or shortIds (e.g. ['doc-a1b2c3', 'doc-d4e5f6']).",
        },
        includeContent: {
          type: "boolean",
          description: "If true, also include a bounded plain-text excerpt for Markdown/text/note docs (PDFs still return path/outline).",
        },
        maxLines: {
          type: "integer",
          minimum: 10,
          maximum: 120,
          description: "Max lines per document when includeContent is true (default 60).",
        },
        roomId: { type: "string", description: "Optional group room UUID for scope check." },
        threadId: { type: "string", description: "Optional native Thread ID for scope check." },
      },
      required: ["docs"],
      additionalProperties: false,
    },
  },
  {
    name: "kb_read_content",
    description:
      "Read a bounded excerpt of an indexed plain-text / Markdown / note document by heading or line range (supports 'doc-abc123:20:60' shorthand and line numbers by default). For unparsed PDFs or binary files, returns the exact local filePath and page/chapter outline so you can open the file directly with your native reading tools.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        doc: {
          type: "string",
          description: "Document UUID or shortId, optionally with ':startLine' or ':startLine:maxLines' suffix.",
        },
        heading: { type: "string", description: "Optional Markdown heading substring to jump to." },
        startLine: { type: "integer", minimum: 1, description: "1-based start line (default 1)." },
        maxLines: { type: "integer", minimum: 10, maximum: 300, description: "Max lines to read (default 120)." },
        lineNumbers: {
          type: "boolean",
          description: "Prefix each returned line with its 1-based line number (default true).",
        },
        roomId: { type: "string", description: "Optional group room UUID for scope check." },
        threadId: { type: "string", description: "Optional native Thread ID for scope check." },
      },
      required: ["doc"],
      additionalProperties: false,
    },
  },
  {
    name: "kb_upsert_index",
    description:
      "Create or update an External Brain Index Card in a writable knowledge base (saves files as index cards without heavy parsing, mirrors to .index.md, keeps revision history, and guards against duplicate entries unless force=true). Supports [[wikilinks]] in summary/notes.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        doc: { type: "string", description: "Optional existing doc UUID or shortId to update; omit to create new." },
        kb: { type: "string", description: "Target knowledge base ID or slug (defaults to first writable mounted KB)." },
        roomId: { type: "string", description: "Optional group room UUID." },
        threadId: { type: "string", description: "Optional native Thread ID." },
        title: { type: "string", description: "Index card title." },
        sourceType: {
          type: "string",
          enum: ["file_ref", "dir_ref", "url", "note"],
          description: "Source pointer type (default 'file_ref' if filePath given, else 'note').",
        },
        filePath: { type: "string", description: "Local absolute file/directory path or URL." },
        summary: { type: "string", description: "Concise summary of what this resource covers (supports [[wikilinks]])." },
        outline: {
          type: "array",
          description: "Optional chapter/page map items: { title, level?, hint? } or strings.",
          items: {
            oneOf: [
              { type: "string" },
              {
                type: "object",
                properties: {
                  title: { type: "string" },
                  level: { type: "integer" },
                  hint: { type: "string" },
                },
                required: ["title"],
              },
            ],
          },
        },
        problems: {
          type: "array",
          items: { type: "string" },
          description: "MaxKB-style related questions that should trigger this document.",
        },
        tags: { type: "array", items: { type: "string" }, description: "Topic tags." },
        notes: { type: "string", description: "Caveats, key excerpts, [[wikilinks]], or full note body." },
        actor: { type: "string", description: "Caller handle or agent name (e.g. '@architect')." },
        force: {
          type: "boolean",
          description: "Set true to bypass duplicate detection when intentionally creating a similar card.",
        },
        resolveGapId: {
          type: "string",
          description: "Optional knowledge gap ID (from kb_get_gaps) to mark resolved upon saving.",
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: "kb_feedback",
    description:
      "Record helpful or outdated feedback (with optional comment) on an External Brain document index to improve ranking and alert humans when a pointer needs refreshing.",
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: false,
    },
    inputSchema: {
      type: "object",
      properties: {
        doc: { type: "string", description: "Document UUID or shortId." },
        kind: { type: "string", enum: ["helpful", "outdated"], description: "Feedback type." },
        comment: { type: "string", description: "Optional brief note explaining why it helped or is outdated." },
      },
      required: ["doc", "kind"],
      additionalProperties: false,
    },
  },
  {
    name: "kb_get_gaps",
    description:
      "List recent unanswered or low-confidence search queries (knowledge gaps) recorded for this group chat or knowledge base so agents and humans know what documentation indexes to add next.",
    annotations: READ_ONLY_ANNOTATIONS,
    inputSchema: {
      type: "object",
      properties: {
        roomId: { type: "string", description: "Optional group room UUID." },
        threadId: { type: "string", description: "Optional native Thread ID." },
        status: {
          type: "string",
          enum: ["open", "resolved", "dismissed", "all"],
          description: "Filter by gap status (default 'open').",
        },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Max gaps to return (default 15)." },
      },
      additionalProperties: false,
    },
  },
];

/**
 * Dynamically exposed ONLY when sibling `group-task-board` is installed.
 * Provides a lazy, per-room isolated ephemeral staging workspace so multi-agent
 * task handovers and long WIP drafts can be written, shared, promoted to formal
 * External Brain vaults, and cleaned up without polluting long-term knowledge bases.
 */
export const MCP_TASK_STAGING_TOOL_DEFINITION = {
  name: "kb_task_staging",
  description:
    "Manage the per-room ephemeral Task Board staging workspace (available only when sibling group-task-board is installed). Use action='info' to inspect the room staging directory & quota, 'write' to save/append temporary multi-agent WIP drafts (returns an absolute filePath attachable to group_task_update artifacts), 'list' to inspect room drafts, 'promote' to safely copy durable drafts into a formal External Brain vault, and 'cleanup' to remove finished or expired drafts.",
  annotations: {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: false,
    openWorldHint: false,
  },
  inputSchema: {
    type: "object",
    properties: {
      action: {
        type: "string",
        enum: ["info", "write", "list", "promote", "cleanup"],
        description: "Staging workspace action.",
      },
      roomId: { type: "string", description: "Group chat room UUID (auto-locked on /mcp/room/<roomId>)." },
      threadId: { type: "string", description: "Optional native Thread ID to auto-resolve roomId." },
      taskShortId: {
        type: "integer",
        minimum: 0,
        description: "Optional group-task-board task number (e.g. 12 -> task-12/). Omit or 0 for shared/.",
      },
      fileName: {
        type: "string",
        description: "Plain file name for action='write' (e.g. 'research-notes.md', no path separators).",
      },
      title: { type: "string", description: "Human-readable draft title for action='write'." },
      content: { type: "string", description: "Markdown or plain-text content for action='write' (<= 2 MiB)." },
      append: {
        type: "boolean",
        description: "For action='write': append to existing draft instead of overwriting (default false).",
      },
      summary: { type: "string", description: "Optional short summary for action='write'." },
      tags: {
        type: "array",
        items: { type: "string" },
        description: "Optional tags for action='write' or extra tags for action='promote'.",
      },
      notes: { type: "string", description: "Optional handover notes for action='write'." },
      actor: { type: "string", description: "Agent handle/name performing the action (without leading @)." },
      query: { type: "string", description: "Optional keyword filter for action='list'." },
      limit: { type: "integer", minimum: 1, maximum: 100, description: "Max items for action='list' (default 30)." },
      docIds: {
        type: "array",
        items: { type: "string" },
        minItems: 1,
        maxItems: 50,
        description: "Staging document UUIDs or shortIds for action='promote' or action='cleanup'.",
      },
      targetKb: {
        type: "string",
        description: "Target formal knowledge base ID or slug for action='promote' (defaults to first writable mounted KB).",
      },
      resolveGapId: {
        type: "string",
        description: "Optional knowledge gap ID to mark resolved after action='promote'.",
      },
      removeStaging: {
        type: "boolean",
        description: "For action='promote': delete the staging draft after copying into the formal vault (default false).",
      },
      cleanupCompleted: {
        type: "boolean",
        description: "For action='cleanup': remove staging drafts belonging to tasks marked done/cancelled on this room's board.",
      },
      olderThanDays: {
        type: "number",
        minimum: 0.1,
        description: "For action='cleanup': remove staging drafts not updated for at least N days.",
      },
      clearAll: {
        type: "boolean",
        description: "For action='cleanup': remove all staging drafts in this room.",
      },
    },
    required: ["action"],
    additionalProperties: false,
  },
};

function constantTimeTokenMatch(provided, expected) {
  const a = createHash("sha256").update(String(provided)).digest();
  const b = createHash("sha256").update(String(expected)).digest();
  return timingSafeEqual(a, b);
}

function isAllowedHostHeader(hostHeader) {
  if (!hostHeader) return true;
  const host = String(hostHeader).trim().toLowerCase();
  return (
    host === "127.0.0.1" ||
    host.startsWith("127.0.0.1:") ||
    host === "localhost" ||
    host.startsWith("localhost:") ||
    host === "[::1]" ||
    host.startsWith("[::1]:")
  );
}

function isAllowedOriginHeader(originHeader) {
  if (!originHeader) return true;
  try {
    const u = new URL(originHeader);
    return (
      u.hostname === "127.0.0.1" ||
      u.hostname === "localhost" ||
      u.hostname === "::1" ||
      u.protocol === "file:" ||
      u.protocol === "app:"
    );
  } catch {
    return false;
  }
}

function safeDecodeUriSegment(raw) {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function parseScopedRoute(pathname) {
  if (pathname === "/mcp" || pathname === "/mcp/") {
    return { kind: "mcp", scopeType: "all", scopeId: null };
  }
  const roomMatch = /^\/mcp\/room\/([^/]+)\/?$/u.exec(pathname);
  if (roomMatch) {
    const decoded = safeDecodeUriSegment(roomMatch[1]);
    if (decoded === null) return { kind: "bad_request", scopeType: "all", scopeId: null };
    return { kind: "mcp", scopeType: "room", scopeId: extractGroupRoomId(decoded).toLowerCase() };
  }
  const kbMatch = /^\/mcp\/kb\/([^/]+)\/?$/u.exec(pathname);
  if (kbMatch) {
    const decoded = safeDecodeUriSegment(kbMatch[1]);
    if (decoded === null) return { kind: "bad_request", scopeType: "all", scopeId: null };
    return { kind: "mcp", scopeType: "kb", scopeId: decoded };
  }
  if (pathname === "/sse" || pathname === "/sse/") {
    return { kind: "sse", scopeType: "all", scopeId: null };
  }
  const sseRoomMatch = /^\/sse\/room\/([^/]+)\/?$/u.exec(pathname);
  if (sseRoomMatch) {
    const decoded = safeDecodeUriSegment(sseRoomMatch[1]);
    if (decoded === null) return { kind: "bad_request", scopeType: "all", scopeId: null };
    return { kind: "sse", scopeType: "room", scopeId: extractGroupRoomId(decoded).toLowerCase() };
  }
  const sseKbMatch = /^\/sse\/kb\/([^/]+)\/?$/u.exec(pathname);
  if (sseKbMatch) {
    const decoded = safeDecodeUriSegment(sseKbMatch[1]);
    if (decoded === null) return { kind: "bad_request", scopeType: "all", scopeId: null };
    return { kind: "sse", scopeType: "kb", scopeId: decoded };
  }
  if (pathname === "/messages" || pathname === "/messages/") {
    return { kind: "messages", scopeType: "all", scopeId: null };
  }
  if (pathname === "/health" || pathname === "/health/") {
    return { kind: "health", scopeType: "all", scopeId: null };
  }
  if (pathname === "/query" || pathname === "/query/" || pathname === "/search" || pathname === "/search/") {
    return { kind: "query", scopeType: "all", scopeId: null };
  }
  const queryRoomMatch = /^\/query\/room\/([^/]+)\/?$/u.exec(pathname);
  if (queryRoomMatch) {
    const decoded = safeDecodeUriSegment(queryRoomMatch[1]);
    if (decoded === null) return { kind: "bad_request", scopeType: "all", scopeId: null };
    return { kind: "query", scopeType: "room", scopeId: extractGroupRoomId(decoded).toLowerCase() };
  }
  const queryKbMatch = /^\/query\/kb\/([^/]+)\/?$/u.exec(pathname);
  if (queryKbMatch) {
    const decoded = safeDecodeUriSegment(queryKbMatch[1]);
    if (decoded === null) return { kind: "bad_request", scopeType: "all", scopeId: null };
    return { kind: "query", scopeType: "kb", scopeId: decoded };
  }
  return { kind: "not_found", scopeType: "all", scopeId: null };
}

function parseDocLineSelector(rawDoc) {
  const text = String(rawDoc ?? "").trim();
  const match = /^([^:\s]+):(\d+)(?::(\d+))?$/u.exec(text);
  if (!match) return { doc: text, startLine: null, maxLines: null };
  return {
    doc: match[1],
    startLine: Math.max(1, Number(match[2]) || 1),
    maxLines: match[3] ? Math.max(10, Math.min(300, Number(match[3]) || 120)) : null,
  };
}

function formatWithLineNumbers(content, startLine = 1, enabled = true) {
  if (!enabled) return String(content ?? "");
  const lines = String(content ?? "").split("\n");
  const maxWidth = String(startLine + Math.max(0, lines.length - 1)).length;
  return lines
    .map((line, idx) => `${String(startLine + idx).padStart(maxWidth, " ")} | ${line}`)
    .join("\n");
}

function formatDocCardMarkdown(doc, kbName = "", { kbContext = "", related = null } = {}) {
  const lines = [
    `# [${doc.shortId}] ${doc.title}`,
    `- **Knowledge Base**: ${kbName || doc.kbId}`,
    `- **Type**: ${doc.ext || doc.sourceType} | **Source**: ${doc.sourceType} | **Parse Mode**: ${doc.parseMode} | **Status**: ${doc.status} | **Ver**: v${doc.version || 1} | **Hits**: ${doc.hitCount || 0}`,
  ];
  if (kbContext) lines.push(`- **KB Context**: ${kbContext}`);
  if (doc.filePath) lines.push(`- **Local Path**: \`${doc.filePath}\``);
  if (doc.tags?.length) lines.push(`- **Tags**: ${doc.tags.join(", ")}`);
  if (doc.lastFeedbackNote) lines.push(`- **Last Feedback**: ${doc.lastFeedbackNote}`);
  if (doc.summary) lines.push("", "## Summary", doc.summary);
  if (doc.outline?.length) {
    lines.push("", "## Outline / Page Map");
    for (const o of doc.outline) {
      const indent = "  ".repeat(Math.max(0, (o.level || 1) - 1));
      lines.push(`${indent}- ${o.title}${o.hint ? ` (${o.hint})` : ""}`);
    }
  }
  if (doc.problems?.length) {
    lines.push("", "## Related Questions");
    for (const p of doc.problems) lines.push(`- ${p.question}`);
  }
  if (doc.notes) lines.push("", "## Notes", doc.notes);
  if (related) {
    const linkLines = [];
    for (const r of related.outgoing || []) linkLines.push(`- [-> [[${r.shortId}]]] ${r.title}`);
    for (const r of related.backlinks || []) linkLines.push(`- [<- backlink ${r.shortId}] ${r.title}`);
    for (const r of related.related || []) {
      if (linkLines.some((l) => l.includes(r.shortId))) continue;
      linkLines.push(`- [related ${r.shortId}] ${r.title}${r.sharedTags?.length ? ` (#${r.sharedTags.join(", #")})` : ""}`);
    }
    if (linkLines.length) {
      lines.push("", "## Related Index Cards", ...linkLines.slice(0, 8));
    }
  }
  return lines.join("\n");
}

export class McpKnowledgeServer {
  constructor({ store, hostDataDir, groupMemoryBridge = null, taskBoardBridge = null, fetchImpl = fetch }) {
    this.store = store;
    this.hostDataDir = hostDataDir;
    this.groupMemoryBridge = groupMemoryBridge;
    this.taskBoardBridge = taskBoardBridge;
    this.fetchImpl = fetchImpl;
    this.server = null;
    this.port = null;
    this.token = "";
    this.running = false;
    this.lastError = null;
    this.sessions = new Map();
    this.sseClients = new Map();
  }

  getStatus() {
    const base = this.running && this.port ? `http://127.0.0.1:${this.port}` : null;
    return {
      running: this.running,
      port: this.port,
      url: base ? `${base}/mcp` : null,
      sseUrl: base ? `${base}/sse` : null,
      queryUrl: base ? `${base}/query` : null,
      roomUrlTemplate: base ? `${base}/mcp/room/<roomId>` : null,
      kbUrlTemplate: base ? `${base}/mcp/kb/<kbSlug>` : null,
      hasToken: Boolean(this.token),
      error: this.lastError,
      activeSessions: this.sessions.size + this.sseClients.size,
    };
  }

  setToken(token) {
    this.token = typeof token === "string" ? token.trim() : "";
  }

  async start({ port, token = "" }) {
    const targetPort = Number(port);
    if (!Number.isInteger(targetPort) || targetPort < 0 || targetPort > 65535) {
      throw new Error(`Invalid MCP port: ${port}`);
    }
    this.token = typeof token === "string" ? token.trim() : "";
    await this.stop();

    const srv = createServer((req, res) => {
      void this.#handleHttpRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
        }
      });
    });

    await new Promise((resolve, reject) => {
      const onError = (err) => {
        srv.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        srv.off("error", onError);
        resolve();
      };
      srv.once("error", onError);
      srv.once("listening", onListening);
      srv.listen(targetPort, "127.0.0.1");
    });

    const addr = srv.address();
    this.server = srv;
    this.port = typeof addr === "object" && addr ? addr.port : targetPort;
    this.running = true;
    this.lastError = null;
    return this.getStatus();
  }

  async stop() {
    for (const client of this.sseClients.values()) {
      if (client.hb) clearInterval(client.hb);
      try {
        client.res.end();
      } catch {
        // ignore
      }
    }
    this.sseClients.clear();
    this.sessions.clear();
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise((resolve) => {
        srv.close(() => resolve());
        if (typeof srv.closeAllConnections === "function") {
          srv.closeAllConnections();
        }
      });
    }
    this.running = false;
    this.port = null;
  }

  #checkAuthAndSecurity(req, res) {
    if (!isAllowedHostHeader(req.headers.host)) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden Host header" }));
      return false;
    }
    if (!isAllowedOriginHeader(req.headers.origin)) {
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Forbidden Origin header" }));
      return false;
    }
    if (this.token) {
      const auth = String(req.headers.authorization || "");
      const provided = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
      if (!provided || !constantTimeTokenMatch(provided, this.token)) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unauthorized: invalid or missing Bearer token" }));
        return false;
      }
    }
    return true;
  }

  async #readBodyJson(req) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) throw new Error("Request body too large");
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString("utf8").trim();
    if (!text) return null;
    return JSON.parse(text);
  }

  async #handleHttpRequest(req, res) {
    const parsedUrl = new URL(req.url || "/", `http://127.0.0.1:${this.port || 80}`);
    const route = parseScopedRoute(parsedUrl.pathname);

    if (route.kind === "health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(toJsonSafe({ ok: true, server: SERVER_INFO, status: this.getStatus() })));
      return;
    }

    if (!this.#checkAuthAndSecurity(req, res)) return;

    if (route.kind === "bad_request") {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Malformed URL encoding in route path" }));
      return;
    }

    if (route.kind === "not_found") {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
      return;
    }

    // Lightweight direct HTTP JSON search endpoint (QMD-style POST /query)
    if (route.kind === "query") {
      if (req.method !== "POST") {
        res.writeHead(405, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Method not allowed; use POST /query" }));
        return;
      }
      let body;
      try {
        body = (await this.#readBodyJson(req)) || {};
      } catch (err) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: err.message }));
        return;
      }
      const query = String(body.query ?? "").trim();
      if (!query) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "query is required" }));
        return;
      }
      try {
        const { roomId, room, kbs } = await this.#resolveVisibleScope(body, {
          scopeType: route.scopeType,
          scopeId: route.scopeId,
        });
        const result = await searchKnowledgeBases(this.store, {
          query,
          kbIds: kbs.map((k) => k.id),
          roomId: roomId || "",
          roomTitle: room?.title || "",
          roomProjectPath: room?.defaultCwd || "",
          mode: body.mode || "auto",
          topK: body.topK || body.limit || 6,
          minScore: body.minScore,
          tags: body.tags || [],
          ext: body.ext || "",
          parseMode: body.parseMode || "",
          intent: body.intent || "",
          useRerank: body.rerank !== false && body.useRerank !== false,
          recordGaps: body.recordGaps !== false,
          trackHits: body.trackHits !== false,
          groupMemoryBridge: this.groupMemoryBridge,
          includeGroupMemory: body.includeGroupMemory !== false,
          taskBoardBridge: this.taskBoardBridge,
          includeTaskBoard: body.includeTaskBoard !== false,
          includeStaging: body.includeStaging !== false,
          fetchImpl: this.fetchImpl,
        });
        res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
        res.end(JSON.stringify(toJsonSafe({ roomId, ...result })));
      } catch (err) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
      }
      return;
    }

    if (route.kind === "sse" && req.method === "GET") {
      if (this.sseClients.size >= MAX_SSE_CLIENTS) {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Too many SSE clients" }));
        return;
      }
      const clientId = randomUUID();
      res.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
        connection: "keep-alive",
      });
      res.write(`event: endpoint\ndata: /messages?sessionId=${encodeURIComponent(clientId)}\n\n`);
      const hb = setInterval(() => {
        try {
          res.write(": ping\n\n");
        } catch {
          clearInterval(hb);
          this.sseClients.delete(clientId);
        }
      }, 25_000);
      hb.unref?.();
      this.sseClients.set(clientId, { res, hb, scope: { scopeType: route.scopeType, scopeId: route.scopeId } });
      req.on("close", () => {
        clearInterval(hb);
        this.sseClients.delete(clientId);
      });
      return;
    }

    if (route.kind === "messages" && req.method === "POST") {
      const clientId = parsedUrl.searchParams.get("sessionId") || "";
      const client = this.sseClients.get(clientId);
      if (!client) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Unknown SSE sessionId" }));
        return;
      }
      let body;
      try {
        body = await this.#readBodyJson(req);
      } catch (err) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: err.message } }));
        return;
      }
      const reply = await this.#handleJsonRpcPayload(body, client.scope);
      res.writeHead(202, { "content-type": "application/json" });
      res.end(JSON.stringify({ accepted: true }));
      if (reply !== null) {
        try {
          client.res.write(`event: message\ndata: ${JSON.stringify(reply)}\n\n`);
        } catch {
          this.sseClients.delete(clientId);
        }
      }
      return;
    }

    // Streamable HTTP (/mcp, /mcp/room/:roomId, /mcp/kb/:kbSlug)
    if (route.kind === "mcp") {
      if (req.method === "DELETE") {
        const sid = String(req.headers["mcp-session-id"] || "").trim();
        if (sid) this.sessions.delete(sid);
        res.writeHead(204);
        res.end();
        return;
      }
      if (req.method === "GET") {
        const activeTools = this.#getActiveToolDefinitions({
          scopeType: route.scopeType,
          scopeId: route.scopeId,
        });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify(
            toJsonSafe({
              server: SERVER_INFO,
              scope: { type: route.scopeType, id: route.scopeId },
              tools: activeTools.map((t) => t.name),
            }),
          ),
        );
        return;
      }
      if (req.method !== "POST") {
        res.writeHead(405, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "Method not allowed" }));
        return;
      }

      let body;
      try {
        body = await this.#readBodyJson(req);
      } catch (err) {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32700, message: err.message } }));
        return;
      }

      let sid = String(req.headers["mcp-session-id"] || "").trim();
      const isInit = !Array.isArray(body) && body?.method === "initialize";
      if (isInit) {
        if (this.sessions.size >= MAX_HTTP_SESSIONS) {
          const oldest = this.sessions.keys().next().value;
          if (oldest) this.sessions.delete(oldest);
        }
        sid = randomUUID();
        this.sessions.set(sid, {
          createdAt: Date.now(),
          protocolVersion: SUPPORTED_PROTOCOL_VERSIONS.has(body?.params?.protocolVersion)
            ? body.params.protocolVersion
            : "2025-03-26",
        });
      }

      const reply = await this.#handleJsonRpcPayload(body, {
        scopeType: route.scopeType,
        scopeId: route.scopeId,
      });

      const headers = { "content-type": "application/json; charset=utf-8" };
      if (sid) headers["mcp-session-id"] = sid;
      const proto = this.sessions.get(sid)?.protocolVersion || "2025-03-26";
      headers["mcp-protocol-version"] = proto;

      if (reply === null) {
        res.writeHead(202, headers);
        res.end();
        return;
      }
      res.writeHead(200, headers);
      res.end(JSON.stringify(reply));
    }
  }

  #getActiveToolDefinitions(routeScope = { scopeType: "all", scopeId: null }) {
    if (this.taskBoardBridge?.isAvailable?.() && routeScope?.scopeType !== "kb") {
      return [...MCP_TOOL_DEFINITIONS, MCP_TASK_STAGING_TOOL_DEFINITION];
    }
    return MCP_TOOL_DEFINITIONS;
  }

  async #handleJsonRpcPayload(payload, routeScope) {
    if (Array.isArray(payload)) {
      if (payload.length === 0 || payload.length > MAX_BATCH_SIZE) {
        return { jsonrpc: "2.0", id: null, error: { code: -32600, message: "Invalid batch size" } };
      }
      const replies = [];
      for (const msg of payload) {
        const r = await this.#dispatchSingleRpc(msg, routeScope);
        if (r !== null) replies.push(r);
      }
      return replies.length ? replies : null;
    }
    return await this.#dispatchSingleRpc(payload, routeScope);
  }

  async #dispatchSingleRpc(msg, routeScope) {
    if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") {
      return {
        jsonrpc: "2.0",
        id: msg?.id ?? null,
        error: { code: -32600, message: "Invalid JSON-RPC request" },
      };
    }
    const isNotification = !Object.prototype.hasOwnProperty.call(msg, "id");
    const id = msg.id;

    try {
      let result;
      switch (msg.method) {
        case "initialize": {
          const requested = msg.params?.protocolVersion;
          const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : "2025-03-26";
          const taskBoardHint =
            this.taskBoardBridge?.isAvailable?.() && routeScope?.scopeType !== "kb"
              ? " Sibling group-task-board detected: kb_search with roomId/threadId also surfaces matching live tasks, deliverable paths, and per-room WIP staging drafts (@-free); use kb_task_staging for ephemeral multi-agent task drafts/handovers and promote durable outputs into formal vaults via kb_task_staging(action='promote') or kb_upsert_index."
              : "";
          result = {
            protocolVersion,
            serverInfo: SERVER_INFO,
            capabilities: {
              tools: { listChanged: false },
              resources: { subscribe: false, listChanged: false },
            },
            instructions:
              "External Brain Knowledge Base MCP. Call kb_list to inspect mounted KBs and context guidance, kb_search (supports tags/ext/intent filters) to find index cards/chunks, kb_batch_get to fetch multiple cards in one turn, kb_get_doc_index for outlines & wikilink backlinks, kb_read_content for line-numbered text excerpts, and kb_get_gaps to inspect unanswered queries. For unparsed PDFs, open the returned filePath directly." +
              taskBoardHint,
          };
          break;
        }
        case "notifications/initialized":
        case "notifications/cancelled":
          return null;
        case "ping":
          result = {};
          break;
        case "tools/list":
          result = { tools: this.#getActiveToolDefinitions(routeScope) };
          break;
        case "tools/call":
          result = await this.#callTool(msg.params?.name, msg.params?.arguments || {}, routeScope);
          break;
        case "resources/list":
          result = await this.#listResources(routeScope);
          break;
        case "resources/templates/list":
          result = {
            resourceTemplates: [
              {
                uriTemplate: "external-brain://kb/{slug}/index",
                name: "Knowledge Base Index Catalog",
                mimeType: "text/markdown",
                description: "Markdown index catalog for a specific knowledge base.",
              },
              {
                uriTemplate: "external-brain://room/{roomId}/catalog",
                name: "Group Room External Brain Catalog",
                mimeType: "text/markdown",
                description: "Combined External Brain catalog mounted to a CodexHost group chat room.",
              },
            ],
          };
          break;
        case "resources/read":
          result = await this.#readResource(msg.params?.uri, routeScope);
          break;
        default:
          if (isNotification) return null;
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Method not found: ${msg.method}` },
          };
      }

      if (isNotification) return null;
      return { jsonrpc: "2.0", id, result: toJsonSafe(result) };
    } catch (err) {
      if (isNotification) return null;
      return {
        jsonrpc: "2.0",
        id,
        error: {
          code: -32000,
          message: err instanceof Error ? err.message : String(err),
        },
      };
    }
  }

  /**
   * Resolves effective roomId and visible Knowledge Bases respecting hard route scoping
   * (`/mcp/room/:roomId`, `/mcp/kb/:slug`) as well as tool arguments (`roomId`, `threadId`, `kb`).
   */
  #worktreePathWarning(filePath) {
    if (!isManagedWorktreePath(filePath, managedWorktreeRoots(this.hostDataDir))) return "";
    return "\n⚠️ This path is inside a CodexHost-managed Git worktree and disappears when the worktree is cleaned up. After merging, update the card with the path in the main repository.";
  }

  async #resolveVisibleScope(args = {}, routeScope = { scopeType: "all", scopeId: null }) {
    if (routeScope.scopeType === "kb" && routeScope.scopeId) {
      const kb = this.store.getKnowledgeBase(routeScope.scopeId);
      if (!kb || kb.isStaging) throw new Error(`Scoped knowledge base '${routeScope.scopeId}' not found`);
      return { roomId: null, room: null, kbs: [kb], hardScoped: true, matchedFormerThread: false };
    }

    let roomId =
      routeScope.scopeType === "room" && routeScope.scopeId
        ? extractGroupRoomId(routeScope.scopeId).toLowerCase()
        : typeof args.roomId === "string" && args.roomId.trim()
          ? extractGroupRoomId(args.roomId).toLowerCase()
          : null;
    let room = null;
    let matchedFormerThread = false;

    const normalizedThreadId = typeof args.threadId === "string" ? extractThreadId(args.threadId) : "";
    if (!roomId && this.hostDataDir && normalizedThreadId) {
      const found = await findGroupRoomByThreadId(this.hostDataDir, normalizedThreadId);
      if (found) {
        roomId = found.room.roomId;
        room = found.room;
        matchedFormerThread = found.matchedFormerThread === true;
      }
    } else if (roomId && this.hostDataDir) {
      room = await getGroupRoom(this.hostDataDir, roomId);
    }

    let kbs = roomId
      ? this.store.getEffectiveKnowledgeBasesForRoom(roomId)
      : this.store.listKnowledgeBases();

    if (typeof args.kb === "string" && args.kb.trim()) {
      const target = this.store.getKnowledgeBase(args.kb.trim());
      if (!target || target.isStaging) throw new Error(`Knowledge base '${args.kb}' not found`);
      if (routeScope.scopeType === "room" && !kbs.some((k) => k.id === target.id)) {
        throw new Error(`Knowledge base '${target.slug}' is not mounted to room ${roomId}`);
      }
      kbs = [target];
    }

    return {
      roomId,
      room,
      kbs,
      hardScoped: routeScope.scopeType !== "all",
      matchedFormerThread,
    };
  }

  #isDocAccessibleInScope(doc, { kbs, roomId, hardScoped, routeScope }) {
    if (!doc) return false;
    const docKb = this.store.getKnowledgeBase(doc.kbId);
    if (!docKb) return false;
    if (docKb.isStaging) {
      if (!this.taskBoardBridge?.isAvailable?.()) return false;
      if (routeScope?.scopeType === "kb") return false;
      if (routeScope?.scopeType === "room") {
        return Boolean(routeScope.scopeId && docKb.ownerRoomId === routeScope.scopeId);
      }
      if (roomId) {
        return docKb.ownerRoomId === roomId;
      }
      return true;
    }
    if (hardScoped && !kbs.some((k) => k.id === doc.kbId)) {
      return false;
    }
    return true;
  }

  async #callTool(name, args, routeScope) {
    const fail = (message) => ({
      isError: true,
      content: [{ type: "text", text: String(message) }],
    });

    try {
      if (name === "kb_list") {
        const { roomId, room, kbs, matchedFormerThread } = await this.#resolveVisibleScope(args, routeScope);
        const defaultEmb = this.store.getDefaultModelProfile("embedding");
        const defaultRerank = this.store.getDefaultModelProfile("rerank");
        const summaryLines = [
          `External Brain Mode: ${defaultEmb ? `Hybrid Vector (${defaultEmb.modelName})` : "Zero-Config Index-First (no embedding model needed)"}`,
          roomId
            ? `Room: ${room?.title || roomId} (${roomId})${room?.lightweightActive ? " [Lightweight Mode]" : ""}`
            : "Scope: All visible knowledge bases",
          `Mounted Knowledge Bases (${kbs.length}):`,
          ...kbs.map(
            (k) =>
              `- [${k.slug}] **${k.name}** (${k.scope}, docs=${k.stats.enabledCount}/${k.stats.docCount}, writable=${k.allowAgentWrite})${k.description ? ` — ${k.description}` : ""}${k.agentContext ? `\n  Context: ${k.agentContext}` : ""}`,
          ),
        ];
        return {
          content: [{ type: "text", text: summaryLines.join("\n") }],
          structuredContent: toJsonSafe({
            roomId,
            roomTitle: room?.title || null,
            ...(room?.lightweightMode ? { lightweightMode: true, lightweightActive: room.lightweightActive === true } : {}),
            ...(matchedFormerThread ? { matchedFormerThread: true } : {}),
            mode: defaultEmb ? "hybrid" : "index",
            embeddingModel: defaultEmb?.modelName || null,
            rerankModel: defaultRerank?.modelName || null,
            openGapCount: this.store.listSearchGaps({ status: "open", roomId: roomId || null, limit: 50 }).length,
            knowledgeBases: kbs,
          }),
        };
      }

      if (name === "kb_search") {
        const query = String(args.query ?? "").trim();
        if (!query) return fail("query is required");
        const { roomId, room, kbs, matchedFormerThread } = await this.#resolveVisibleScope(args, routeScope);
        const result = await searchKnowledgeBases(this.store, {
          query,
          kbIds: kbs.map((k) => k.id),
          roomId: roomId || "",
          roomTitle: room?.title || "",
          roomProjectPath: room?.defaultCwd || "",
          mode: args.mode || "auto",
          topK: args.topK || 6,
          minScore: args.minScore,
          tags: args.tags || [],
          ext: args.ext || "",
          parseMode: args.parseMode || "",
          intent: args.intent || "",
          recordGaps: true,
          trackHits: true,
          groupMemoryBridge: this.groupMemoryBridge,
          includeGroupMemory: args.includeGroupMemory !== false,
          taskBoardBridge: this.taskBoardBridge,
          includeTaskBoard: args.includeTaskBoard !== false,
          includeStaging: args.includeStaging !== false,
          fetchImpl: this.fetchImpl,
        });
        return {
          content: [{ type: "text", text: formatSearchHitsMarkdown(result) }],
          structuredContent: toJsonSafe({
            roomId,
            ...(matchedFormerThread ? { matchedFormerThread: true } : {}),
            ...result,
          }),
        };
      }

      if (name === "kb_list_docs") {
        const { roomId, kbs } = await this.#resolveVisibleScope(args, routeScope);
        const limit = Math.max(1, Math.min(100, Number(args.limit) || 30));
        const kbNameMap = new Map(kbs.map((k) => [k.id, k.name]));
        const docs = [];
        for (const kb of kbs) {
          for (const d of this.store.listDocuments(kb.id, {
            query: args.query || "",
            tag: args.tag || "",
            ext: args.ext || "",
            includeDisabled: false,
          })) {
            docs.push({ ...d, kbName: kbNameMap.get(d.kbId) || kb.name, kbSlug: kb.slug });
          }
        }
        docs.sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
        const sliced = docs.slice(0, limit);
        const lines = [
          `Indexed Documents (${sliced.length}/${docs.length}):`,
          ...sliced.map(
            (d) =>
              `- [${d.shortId}] **${d.title}** (${d.kbName} | ${d.ext || d.sourceType} | ${d.parseMode} | ${d.status})${d.filePath ? `\n  Path: \`${d.filePath}\`` : ""}${d.summary ? `\n  Summary: ${d.summary.slice(0, 180)}` : ""}`,
          ),
        ];
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: toJsonSafe({ roomId, total: docs.length, documents: sliced }),
        };
      }

      if (name === "kb_get_doc_index") {
        const doc = this.store.getDocument(args.doc, { includeSegments: false });
        if (!doc) return fail(`Document '${args.doc}' not found`);
        const { roomId, kbs, hardScoped } = await this.#resolveVisibleScope(args, routeScope);
        if (!this.#isDocAccessibleInScope(doc, { kbs, roomId, hardScoped, routeScope })) {
          return fail(`Document '${doc.shortId}' is outside this MCP endpoint's mounted scope`);
        }
        const kb = this.store.getKnowledgeBase(doc.kbId);
        const related = this.store.getRelatedDocuments(doc.id, {
          kbIds: kbs.map((k) => k.id),
          limit: 6,
        });
        const folderChildren =
          doc.folderSourceId && doc.sourceType === "dir_ref"
            ? this.store
                .listDocumentsByFolderSource(doc.folderSourceId, { excludeMoc: true })
                .filter((c) => c.status !== "missing")
                .slice(0, 80)
                .map((c) => ({
                  docId: c.id,
                  shortId: c.shortId,
                  title: c.title,
                  relPath: c.relPath,
                  ext: c.ext,
                  status: c.status,
                }))
            : [];
        this.store.recordDocumentHits([doc.id]);
        let cardMd = formatDocCardMarkdown(doc, kb?.name || "", {
          kbContext: kb?.agentContext || "",
          related,
        });
        if (folderChildren.length) {
          cardMd += `\n\n## Folder Children (${folderChildren.length})\n${folderChildren
            .slice(0, 40)
            .map((c) => `- [${c.shortId}] ${c.relPath || c.title} (${c.ext || "file"})`)
            .join("\n")}`;
        }
        return {
          content: [
            {
              type: "text",
              text: cardMd,
            },
          ],
          structuredContent: toJsonSafe({
            kbSlug: kb?.slug || "",
            kbName: kb?.name || "",
            kbContext: kb?.agentContext || "",
            document: doc,
            related,
            folderChildren,
          }),
        };
      }

      if (name === "kb_batch_get") {
        const selectors = Array.isArray(args.docs) ? args.docs.slice(0, 10) : [];
        if (!selectors.length) return fail("docs array (1-10 doc IDs/shortIds) is required");
        const { roomId, kbs, hardScoped } = await this.#resolveVisibleScope(args, routeScope);
        const includeContent = args.includeContent === true;
        const maxLines = Math.max(10, Math.min(120, Number(args.maxLines) || 60));

        const sections = [];
        const items = [];
        const missing = [];
        const hitDocIds = [];

        for (const sel of selectors) {
          const parsedSel = parseDocLineSelector(sel);
          const doc = this.store.getDocument(parsedSel.doc, { includeSegments: false });
          if (!doc) {
            missing.push(String(sel));
            continue;
          }
          if (!this.#isDocAccessibleInScope(doc, { kbs, roomId, hardScoped, routeScope })) {
            missing.push(`${sel} (out of scope)`);
            continue;
          }
          const kb = this.store.getKnowledgeBase(doc.kbId);
          hitDocIds.push(doc.id);
          let excerpt = null;
          if (includeContent) {
            excerpt = await this.store
              .readDocumentExcerpt(doc.id, {
                startLine: parsedSel.startLine || 1,
                maxLines: parsedSel.maxLines || maxLines,
              })
              .catch(() => null);
          }
          let md = formatDocCardMarkdown(doc, kb?.name || "", { kbContext: kb?.agentContext || "" });
          if (excerpt?.readableAsText && excerpt.content) {
            md += `\n\n## Excerpt (L${excerpt.startLine}-L${excerpt.endLine}/${excerpt.totalLines})\n\`\`\`\n${formatWithLineNumbers(excerpt.content, excerpt.startLine, true)}\n\`\`\``;
          }
          sections.push(md);
          items.push({ kbSlug: kb?.slug || "", kbName: kb?.name || "", document: doc, excerpt });
        }

        if (hitDocIds.length) this.store.recordDocumentHits(hitDocIds);
        if (missing.length) {
          sections.push(`\n> Skipped / not found: ${missing.join(", ")}`);
        }
        return {
          content: [{ type: "text", text: sections.join("\n\n---\n\n") || "No matching documents found." }],
          structuredContent: toJsonSafe({ count: items.length, items, missing }),
        };
      }

      if (name === "kb_read_content") {
        const parsedSel = parseDocLineSelector(args.doc);
        const doc = this.store.getDocument(parsedSel.doc);
        if (!doc) return fail(`Document '${args.doc}' not found`);
        const { roomId, kbs, hardScoped } = await this.#resolveVisibleScope(args, routeScope);
        if (!this.#isDocAccessibleInScope(doc, { kbs, roomId, hardScoped, routeScope })) {
          return fail(`Document '${doc.shortId}' is outside this MCP endpoint's mounted scope`);
        }
        const effectiveStart = Number(args.startLine) || parsedSel.startLine || 1;
        const effectiveMax = Number(args.maxLines) || parsedSel.maxLines || 120;
        const showLineNumbers = args.lineNumbers !== false;
        const excerpt = await this.store.readDocumentExcerpt(doc.id, {
          heading: args.heading || "",
          startLine: effectiveStart,
          maxLines: effectiveMax,
        });
        this.store.recordDocumentHits([doc.id]);
        const text = excerpt.readableAsText
          ? `# ${excerpt.title} (${excerpt.shortId}, L${excerpt.startLine}-L${excerpt.endLine}/${excerpt.totalLines})\nPath: \`${excerpt.filePath}\`\n\n${formatWithLineNumbers(excerpt.content, excerpt.startLine, showLineNumbers)}`
          : `# ${excerpt.title} (${excerpt.shortId})\n${excerpt.hint}\nPath: \`${excerpt.filePath}\`\n${
              excerpt.outline?.length
                ? `Outline:\n${excerpt.outline.map((o) => `- ${o.hint ? `[${o.hint}] ` : ""}${o.title}`).join("\n")}`
                : ""
            }`;
        return {
          content: [{ type: "text", text }],
          structuredContent: toJsonSafe({ ...excerpt, lineNumbers: showLineNumbers }),
        };
      }

      if (name === "kb_upsert_index") {
        const { kbs } = await this.#resolveVisibleScope(args, routeScope);
        if (args.doc) {
          const existing = this.store.getDocument(args.doc);
          if (!existing) return fail(`Document '${args.doc}' not found`);
          const kb = this.store.getKnowledgeBase(existing.kbId);
          if (kb?.isStaging) {
            return fail(
              `Document '${existing.shortId}' is a temporary task-staging draft; update it via kb_task_staging(action="write") or promote it via kb_task_staging(action="promote").`,
            );
          }
          if (!kb?.allowAgentWrite) {
            return fail(`Knowledge base '${kb?.name || existing.kbId}' is read-only for agents.`);
          }
          if (routeScope.scopeType !== "all" && !kbs.some((k) => k.id === existing.kbId)) {
            return fail("Target document is outside this endpoint scope");
          }
          const updated = await this.store.updateDocumentIndex(existing.id, {
            title: args.title,
            summary: args.summary,
            outline: args.outline,
            problems: args.problems,
            tags: args.tags,
            notes: args.notes,
            filePath: args.filePath,
            actor: args.actor || "agent",
            revisionNote: "Updated via MCP kb_upsert_index",
          });
          if (args.resolveGapId) {
            try {
              this.store.updateSearchGapStatus(args.resolveGapId, {
                status: "resolved",
                resolvedDocId: updated.id,
              });
            } catch {
              // ignore unknown gap id
            }
          }
          return {
            content: [
              {
                type: "text",
                text: `Updated External Brain index [${updated.shortId}] **${updated.title}** (v${updated.version}) in '${kb.name}'.${this.#worktreePathWarning(args.filePath)}`,
              },
            ],
            structuredContent: toJsonSafe({ action: "updated", document: updated }),
          };
        }

        const targetKb = args.kb
          ? kbs.find((k) => k.id === args.kb || k.slug.toLowerCase() === String(args.kb).toLowerCase()) ||
            (routeScope.scopeType === "all" ? this.store.getKnowledgeBase(args.kb) : null)
          : kbs.find((k) => k.allowAgentWrite) || kbs[0];

        if (!targetKb) return fail("No writable target knowledge base found");
        if (!targetKb.allowAgentWrite) {
          return fail(`Knowledge base '${targetKb.name}' does not allow agent writes.`);
        }

        // Duplicate guard inspired by kb-server (skip when force=true)
        if (args.force !== true) {
          const dupes = this.store.findPotentialDuplicates({
            kbId: targetKb.id,
            title: args.title || "",
            filePath: args.filePath || "",
          });
          if (dupes.length > 0) {
            const listStr = dupes
              .map((d) => `- [${d.shortId}] ${d.title} (${d.reason}, sim=${d.similarity})`)
              .join("\n");
            return {
              content: [
                {
                  type: "text",
                  text: `Possible duplicate index card(s) already exist in '${targetKb.name}':\n${listStr}\n\nPass \`doc: "${dupes[0].shortId}"\` to update the existing card (preserving revision history), or pass \`force: true\` to create a separate card anyway.`,
                },
              ],
              structuredContent: toJsonSafe({
                action: "duplicate_blocked",
                kbSlug: targetKb.slug,
                possibleDuplicates: dupes,
              }),
            };
          }
        }

        const sourceType =
          args.sourceType || (args.filePath ? (/^https?:\/\//iu.test(args.filePath) ? "url" : "file_ref") : "note");
        const created = await this.store.createDocumentIndex({
          kbId: targetKb.id,
          title: args.title,
          sourceType,
          filePath: args.filePath || "",
          summary: args.summary || "",
          outline: args.outline,
          problems: args.problems,
          tags: args.tags,
          notes: args.notes || "",
          createdBy: args.actor || "agent",
        });

        if (args.resolveGapId) {
          try {
            this.store.updateSearchGapStatus(args.resolveGapId, {
              status: "resolved",
              resolvedDocId: created.id,
            });
          } catch {
            // ignore unknown gap id
          }
        }

        // Auto-embed index card silently if default embedding profile is configured
        if (this.store.getDefaultModelProfile("embedding")) {
          await embedDocument(this.store, created.id, { fetchImpl: this.fetchImpl }).catch(() => {});
        }
        const fresh = this.store.getDocument(created.id);
        return {
          content: [
            {
              type: "text",
              text: `Created External Brain index [${fresh.shortId}] **${fresh.title}** in '${targetKb.name}' (parseMode=${fresh.parseMode}).${this.#worktreePathWarning(args.filePath)}`,
            },
          ],
          structuredContent: toJsonSafe({ action: "created", kbSlug: targetKb.slug, document: fresh }),
        };
      }

      if (name === "kb_feedback") {
        const target = this.store.getDocument(args.doc);
        if (!target) return fail(`Document '${args.doc}' not found`);
        const { kbs, hardScoped } = await this.#resolveVisibleScope(args, routeScope);
        if (hardScoped && !kbs.some((k) => k.id === target.kbId)) {
          return fail(`Document '${target.shortId}' is outside this MCP endpoint's mounted scope`);
        }
        const updated = this.store.recordDocumentFeedback(target.id, args.kind, args.comment || "");
        return {
          content: [
            {
              type: "text",
              text: `Recorded '${args.kind}' feedback for [${updated.shortId}] ${updated.title} (helpful=${updated.helpfulCount}, outdated=${updated.outdatedCount})${args.comment ? ` — "${args.comment}"` : ""}.`,
            },
          ],
          structuredContent: toJsonSafe(updated),
        };
      }

      if (name === "kb_get_gaps") {
        const { roomId } = await this.#resolveVisibleScope(args, routeScope);
        const gaps = this.store
          .listSearchGaps({
            status: args.status || "open",
            roomId: roomId || null,
            limit: args.limit || 15,
          })
          .map((g) => ({
            ...g,
            memoryClues: this.groupMemoryBridge?.isAvailable?.()
              ? this.groupMemoryBridge.findCluesForGap({
                  query: g.query,
                  roomId: roomId || g.roomId || "",
                  limit: 2,
                })
              : [],
          }));
        const taskBoardAvailable = Boolean(this.taskBoardBridge?.isAvailable?.());
        const lines = gaps.length
          ? [
              `Recorded Knowledge Gaps (${gaps.length}, status=${args.status || "open"}):`,
              ...gaps.map(
                (g, i) =>
                  `${i + 1}. "${g.query}" (misses=${g.missCount}, bestScore=${g.bestScore}, id=${g.id}, lastSeen=${g.lastSeenAt})${
                    g.memoryClues?.length
                      ? `\n   - Group Memory Clues (${g.memoryClues.length}): ${g.memoryClues.map((c) => `[${c.kind}] ${c.text.slice(0, 80)}`).join(" | ")}`
                      : ""
                  }`,
              ),
              "\nTip: Use `kb_upsert_index(..., resolveGapId)` to fill a gap and mark it resolved.",
              ...(taskBoardAvailable
                ? [
                    "Task Board Tip: You can also track follow-up documentation work on the sibling `group-task-board` via `group_task_create`.",
                  ]
                : []),
            ]
          : ["No recorded knowledge gaps matching the filter."];
        return {
          content: [{ type: "text", text: lines.join("\n") }],
          structuredContent: toJsonSafe({ roomId, count: gaps.length, taskBoardAvailable, gaps }),
        };
      }

      if (name === "kb_task_staging") {
        if (!this.taskBoardBridge?.isAvailable?.()) {
          return fail("kb_task_staging is only available when sibling group-task-board is installed.");
        }
        if (routeScope.scopeType === "kb") {
          return fail("kb_task_staging is unavailable on single-KB scoped endpoints; use /mcp or /mcp/room/<roomId>.");
        }
        if (
          routeScope.scopeType === "room" &&
          typeof args.roomId === "string" &&
          args.roomId.trim() &&
          extractGroupRoomId(args.roomId).toLowerCase() !== routeScope.scopeId
        ) {
          return fail(`Cross-room staging access denied: endpoint is locked to room '${routeScope.scopeId}'.`);
        }

        const { roomId, room, kbs } = await this.#resolveVisibleScope(
          { roomId: args.roomId, threadId: args.threadId },
          routeScope,
        );
        const action = String(args.action ?? "").trim();

        if (action === "info") {
          const summary = this.store.getTaskStagingSummary({ roomId: roomId || null });
          const roomDir = roomId ? this.store.getTaskStagingDir(roomId) : summary.stagingRootDir;
          const lines = [
            `Group Task Staging Workspace (${roomId ? `Room: ${room?.title || roomId}` : "All Rooms"})`,
            `- Staging Directory: \`${roomDir}\` (lazy-created on first write; isolated from formal External Brain vaults)`,
            `- Current Files: ${summary.fileCount} (${summary.totalBytes} bytes)`,
            `- Quotas: ${Math.round(MAX_STAGING_FILE_BYTES / 1024 / 1024)} MiB per file / ${Math.round(MAX_STAGING_ROOM_BYTES / 1024 / 1024)} MiB per room`,
            `- Workflow: write WIP drafts with action='write' -> optionally attach returned filePath to group-task-board artifacts -> promote durable outputs with action='promote' -> cleanup finished drafts with action='cleanup'.`,
          ];
          return {
            content: [{ type: "text", text: lines.join("\n") }],
            structuredContent: toJsonSafe({
              action: "info",
              roomId,
              roomTitle: room?.title || null,
              stagingDir: roomDir,
              maxFileBytes: MAX_STAGING_FILE_BYTES,
              maxRoomBytes: MAX_STAGING_ROOM_BYTES,
              ...summary,
            }),
          };
        }

        if (action === "write") {
          if (!roomId) {
            return fail("roomId (or threadId) is required for kb_task_staging(action='write')");
          }
          const cleanActor = String(args.actor || "agent")
            .trim()
            .replace(/^@+/u, "")
            .slice(0, 64) || "agent";
          const written = await this.store.writeTaskStagingFile({
            roomId,
            roomTitle: room?.title || "",
            taskShortId: args.taskShortId ?? 0,
            fileName: args.fileName || "",
            title: args.title || "",
            content: args.content,
            append: args.append === true,
            summary: args.summary || "",
            tags: args.tags || [],
            notes: args.notes || "",
            actor: cleanActor,
          });
          const taskLabel = written.taskShortId > 0 ? `task #${written.taskShortId}` : "room shared";
          const text = [
            `${written.action === "updated" ? "Updated" : "Saved"} staging draft [${written.document.shortId}] **${written.document.title}** (${taskLabel}, v${written.document.version}, ${written.bytes} bytes).`,
            `- Local Path: \`${written.filePath}\``,
            `- Relative Path: \`${written.relPath}\``,
            `- Tip: Attach this \`filePath\` via \`group_task_update(..., artifacts)\` for teammate handover, or promote to formal External Brain with \`kb_task_staging(action="promote", docIds=["${written.document.shortId}"])\`.`,
          ].join("\n");
          return {
            content: [{ type: "text", text }],
            structuredContent: toJsonSafe(written),
          };
        }

        if (action === "list") {
          const items = this.store.listTaskStagingItems({
            roomId: roomId || "",
            taskShortId: args.taskShortId !== undefined ? args.taskShortId : null,
            query: args.query || "",
            limit: args.limit || 30,
          });
          const boardCache = new Map();
          const enriched = items.map((it) => {
            let taskInfo = null;
            if (it.roomId && it.taskShortId > 0) {
              if (!boardCache.has(it.roomId)) {
                boardCache.set(it.roomId, this.taskBoardBridge.readRoomBoard(it.roomId));
              }
              const board = boardCache.get(it.roomId);
              const found = board?.tasks?.find((t) => t.shortId === it.taskShortId) || null;
              if (found) {
                taskInfo = {
                  shortId: found.shortId,
                  title: found.title,
                  status: found.status,
                  backgroundState: found.background?.state || "",
                };
              }
            }
            return {
              ...it,
              taskStatus: taskInfo?.status || "",
              taskTitle: taskInfo?.title || "",
              taskBackgroundState: taskInfo?.backgroundState || "",
            };
          });
          const lines = enriched.length
            ? [
                `Task Staging Drafts (${enriched.length}):`,
                ...enriched.map((it) => {
                  const bgTag = it.taskBackgroundState ? ` bg:${it.taskBackgroundState}` : "";
                  const taskTag = it.taskShortId > 0 ? `#${it.taskShortId}${it.taskStatus ? ` ${it.taskStatus}` : ""}${bgTag}` : "shared";
                  const promoted = it.alreadyPromoted ? " [promoted]" : "";
                  return `- [${it.shortId} | ${taskTag}${promoted}] **${it.title}** (${it.fileSize} B, v${it.version})\n  Path: \`${it.filePath}\``;
                }),
              ]
            : ["No task staging drafts found matching the filter."];
          return {
            content: [{ type: "text", text: lines.join("\n") }],
            structuredContent: toJsonSafe({
              action: "list",
              roomId,
              count: enriched.length,
              items: enriched,
            }),
          };
        }

        if (action === "promote") {
          const targetKb = args.targetKb
            ? kbs.find(
                (k) =>
                  k.id === args.targetKb ||
                  k.slug.toLowerCase() === String(args.targetKb).toLowerCase(),
              ) || (routeScope.scopeType === "all" ? this.store.getKnowledgeBase(args.targetKb) : null)
            : kbs.find((k) => k.allowAgentWrite) || kbs[0];
          if (!targetKb || targetKb.isStaging) {
            return fail("No writable formal target knowledge base found");
          }
          if (!targetKb.allowAgentWrite) {
            return fail(`Target knowledge base '${targetKb.name}' does not allow agent writes.`);
          }
          const cleanActor = String(args.actor || "agent")
            .trim()
            .replace(/^@+/u, "")
            .slice(0, 64) || "agent";
          const roomTitleMap = roomId && room?.title ? new Map([[roomId, room.title]]) : null;
          const res = await this.store.promoteTaskStagingItems({
            docIds: args.docIds || [],
            roomId: routeScope.scopeType === "room" ? routeScope.scopeId : roomId || "",
            targetKbId: targetKb.id,
            tags: args.tags || [],
            resolveGapId: args.resolveGapId || "",
            removeStaging: args.removeStaging === true,
            actor: cleanActor,
            roomTitleMap,
          });
          if (this.store.getDefaultModelProfile("embedding")) {
            for (const d of res.documents || []) {
              await embedDocument(this.store, d.id, { fetchImpl: this.fetchImpl }).catch(() => {});
            }
          }
          const lines = [
            `Promoted ${res.promotedCount} staging draft(s) into formal KB '${res.targetKbName}' (${res.targetKbSlug})${res.removedStagingCount ? ` and cleaned up ${res.removedStagingCount} staging copy(s)` : ""}:`,
            ...res.documents.map((d) => `- [${d.shortId}] **${d.title}** -> \`${d.filePath}\``),
          ];
          return {
            content: [{ type: "text", text: lines.join("\n") }],
            structuredContent: toJsonSafe({ action: "promote", ...res }),
          };
        }

        if (action === "cleanup") {
          if (routeScope.scopeType === "room" && !roomId) {
            return fail("Unable to resolve roomId for scoped cleanup");
          }
          let completedTaskShortIds = [];
          if (args.cleanupCompleted === true) {
            const boards = roomId
              ? [this.taskBoardBridge.readRoomBoard(roomId)].filter(Boolean)
              : this.taskBoardBridge.listAllBoards();
            if (!roomId && !(args.docIds?.length || args.taskShortId !== undefined || args.olderThanDays || args.clearAll)) {
              let removedCount = 0;
              let freedBytes = 0;
              const removedDocIds = [];
              for (const b of boards) {
                const roomDoneIds = (b.tasks || [])
                  .filter((tk) => tk.status === "done" || tk.status === "cancelled")
                  .map((tk) => tk.shortId);
                if (!roomDoneIds.length) continue;
                const r = await this.store.cleanupTaskStaging({
                  roomId: b.scopeId,
                  completedTaskShortIds: roomDoneIds,
                });
                removedCount += r.removedCount;
                freedBytes += r.freedBytes;
                removedDocIds.push(...r.removedDocIds);
              }
              return {
                content: [
                  {
                    type: "text",
                    text:
                      removedCount > 0
                        ? `Cleaned up ${removedCount} staging draft(s) from completed tasks (${freedBytes} bytes freed). Formal vaulted documents remain untouched.`
                        : "No completed/cancelled task drafts found to clean up.",
                  },
                ],
                structuredContent: toJsonSafe({ action: "cleanup", removedCount, freedBytes, removedDocIds }),
              };
            }
            for (const b of boards) {
              for (const tk of b.tasks || []) {
                if (tk.status === "done" || tk.status === "cancelled") {
                  completedTaskShortIds.push(tk.shortId);
                }
              }
            }
            if (
              !completedTaskShortIds.length &&
              !(args.docIds?.length || args.taskShortId !== undefined || args.olderThanDays || args.clearAll)
            ) {
              return {
                content: [{ type: "text", text: "No completed/cancelled task drafts found to clean up." }],
                structuredContent: toJsonSafe({ action: "cleanup", removedCount: 0, freedBytes: 0, removedDocIds: [] }),
              };
            }
          }
          const res = await this.store.cleanupTaskStaging({
            roomId: roomId || "",
            docIds: args.docIds || [],
            taskShortId: args.taskShortId !== undefined ? args.taskShortId : null,
            completedTaskShortIds,
            olderThanDays: args.olderThanDays ?? null,
            clearAll: args.clearAll === true,
          });
          return {
            content: [
              {
                type: "text",
                text: `Cleaned up ${res.removedCount} staging draft(s) (${res.freedBytes} bytes freed). Formal vaulted documents remain untouched.`,
              },
            ],
            structuredContent: toJsonSafe({ action: "cleanup", ...res }),
          };
        }

        return fail(`Unsupported kb_task_staging action: ${action}`);
      }

      return fail(`Unknown tool: ${name}`);
    } catch (err) {
      return fail(err instanceof Error ? err.message : String(err));
    }
  }

  async #listResources(routeScope) {
    const resources = [];
    if (routeScope.scopeType === "all") {
      resources.push({
        uri: "external-brain://kbs",
        name: "All External Brain Knowledge Bases",
        mimeType: "application/json",
        description: "Summary of all knowledge bases and retrieval mode.",
      });
      const rooms = await listGroupRooms(this.hostDataDir).catch(() => []);
      for (const room of rooms.slice(0, 20)) {
        resources.push({
          uri: `external-brain://room/${room.roomId}/catalog`,
          name: `Room External Brain: ${room.title}`,
          mimeType: "text/markdown",
          description: `External Brain catalog mounted to group room '${room.title}'.`,
        });
      }
    } else if (routeScope.scopeType === "room" && routeScope.scopeId) {
      resources.push({
        uri: `external-brain://room/${routeScope.scopeId}/catalog`,
        name: `Room External Brain Catalog`,
        mimeType: "text/markdown",
        description: "External Brain index catalog mounted to this group room.",
      });
    } else if (routeScope.scopeType === "kb" && routeScope.scopeId) {
      const kb = this.store.getKnowledgeBase(routeScope.scopeId);
      if (kb) {
        resources.push({
          uri: `external-brain://kb/${kb.slug}/index`,
          name: `KB Index: ${kb.name}`,
          mimeType: "text/markdown",
          description: kb.description || "Knowledge base index catalog.",
        });
      }
    }
    return { resources };
  }

  async #readResource(uri, routeScope) {
    const raw = String(uri ?? "").trim();
    if (raw === "external-brain://kbs") {
      const { kbs } = await this.#resolveVisibleScope({}, routeScope);
      return {
        contents: [
          {
            uri: raw,
            mimeType: "application/json",
            text: JSON.stringify(toJsonSafe(kbs), null, 2),
          },
        ],
      };
    }
    const kbMatch = /^external-brain:\/\/kb\/([^/]+)\/index$/u.exec(raw);
    if (kbMatch) {
      const slug = safeDecodeUriSegment(kbMatch[1]);
      if (slug === null) throw new Error("Malformed KB slug in resource URI");
      const kb = this.store.getKnowledgeBase(slug);
      if (!kb) throw new Error(`Knowledge base '${slug}' not found`);
      const { kbs, hardScoped } = await this.#resolveVisibleScope({}, routeScope);
      if (hardScoped && !kbs.some((k) => k.id === kb.id)) {
        throw new Error(`Access denied: knowledge base '${kb.slug}' is outside this endpoint scope`);
      }
      const docs = this.store.listDocuments(kb.id, { includeDisabled: false });
      return {
        contents: [{ uri: raw, mimeType: "text/markdown", text: renderKbCatalogMarkdown(kb, docs) }],
      };
    }
    const roomMatch = /^external-brain:\/\/room\/([^/]+)\/catalog$/u.exec(raw);
    if (roomMatch) {
      const decodedRoom = safeDecodeUriSegment(roomMatch[1]);
      if (decodedRoom === null) throw new Error("Malformed roomId in resource URI");
      const roomId = decodedRoom.toLowerCase();
      if (routeScope.scopeType === "kb") {
        throw new Error("Access denied: room catalog cannot be read from a single-KB scoped endpoint");
      }
      if (routeScope.scopeType === "room" && routeScope.scopeId !== roomId) {
        throw new Error(`Access denied: room '${roomId}' is outside this endpoint scope`);
      }
      const kbs = this.store.getEffectiveKnowledgeBasesForRoom(roomId);
      const chunks = kbs.map((kb) =>
        renderKbCatalogMarkdown(kb, this.store.listDocuments(kb.id, { includeDisabled: false })),
      );
      return {
        contents: [
          {
            uri: raw,
            mimeType: "text/markdown",
            text: chunks.join("\n\n---\n\n") || "# External Brain Catalog\n\n_No mounted knowledge bases._\n",
          },
        ],
      };
    }
    throw new Error(`Unsupported resource URI: ${raw}`);
  }
}
