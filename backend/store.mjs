import { randomBytes, randomUUID } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, rmdir, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  extractMarkdownOutline,
  isPlainTextExtension,
  slicePlainTextExcerpt,
  splitTextIntoSegments,
} from "./chunker.mjs";
import {
  buildFolderMocPayload,
  deriveFolderTags,
  isSupportedKnowledgeExt,
  materializeEntriesToDir,
  MAX_ARCHIVE_UPLOAD_BYTES,
  parseArchiveBuffer,
  sanitizeRelativePath,
  scanLocalDirectory,
} from "./archive.mjs";

export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024; // 50 MiB
export const MAX_TEXT_READ_BYTES = 2 * 1024 * 1024; // 2 MiB for plain-text preview/chunking
export const MAX_STAGING_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB per task-staging draft file
export const MAX_STAGING_ROOM_BYTES = 50 * 1024 * 1024; // 50 MiB per room task-staging quota
export const MAX_DOCS_PER_KB = 2000;
export const MAX_REVISIONS_PER_DOC = 20;
export const MAX_SEARCH_GAPS = 200;

const SAFE_STAGING_ROOM_RE = /^[a-z0-9._-]{1,120}$/iu;
const TASK_STAGING_TAG = "task-staging";
const TASK_STAGING_ZH_TAG = "临时协作";

function normalizeStagingRoomId(roomId) {
  const clean = String(roomId ?? "").trim().toLowerCase();
  if (!clean || !SAFE_STAGING_ROOM_RE.test(clean) || clean === "." || clean === ".." || clean.includes("..")) {
    throw new Error("Valid roomId is required for task staging");
  }
  return clean;
}

function normalizeStagingTaskShortId(raw) {
  if (raw === null || raw === undefined || raw === "") return 0;
  const cleaned = String(raw).trim().replace(/^#/u, "");
  if (!cleaned || cleaned.toLowerCase() === "shared") return 0;
  const n = Number(cleaned);
  if (!Number.isInteger(n) || n <= 0 || n > 999999) {
    throw new Error(`Invalid taskShortId: ${raw}`);
  }
  return n;
}

function sanitizeStagingFilename(fileName, title = "") {
  const raw = String(fileName ?? "").trim();
  if (raw && (raw.includes("/") || raw.includes("\\") || raw.includes(".."))) {
    throw new Error("Staging fileName must be a plain file name without path separators or '..'");
  }
  let candidate = raw ? sanitizeFilename(raw) : "";
  if (!candidate || candidate === "untitled") {
    const slug = slugify(title || "draft", "draft");
    candidate = `${slug}.md`;
  }
  if (!path.extname(candidate)) {
    candidate = `${candidate}.md`;
  }
  return candidate.slice(0, 120);
}

export function extractTaskShortIdFromStagingDoc(doc) {
  if (!doc) return 0;
  const relMatch = /^task-(\d+)\//iu.exec(String(doc.relPath || ""));
  if (relMatch) return Number(relMatch[1]) || 0;
  for (const tag of doc.tags || []) {
    const tagMatch = /^task-(\d+)$/iu.exec(String(tag || "").trim());
    if (tagMatch) return Number(tagMatch[1]) || 0;
  }
  return 0;
}

/**
 * Extracts Obsidian / Basic-Memory style `[[target]]` or `[[target|alias]]` wikilinks from text.
 */
export function extractWikiLinks(...texts) {
  const seen = new Set();
  const links = [];
  const re = /\[\[([^[\]|#\r\n]{1,120})(?:[|#][^[\]\r\n]*)?\]\]/gu;
  for (const raw of texts) {
    const str = String(raw ?? "");
    if (!str || !str.includes("[[")) continue;
    let m;
    while ((m = re.exec(str)) !== null) {
      const target = m[1].trim();
      if (!target) continue;
      const key = target.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      links.push(target);
      if (links.length >= 30) return links;
    }
  }
  return links;
}

function makeBigrams(text) {
  const clean = String(text ?? "")
    .toLowerCase()
    .replace(/[\s\-_./\\:：,，。;；()[\]{}"'`]+/gu, "");
  const set = new Set();
  if (!clean) return set;
  if (clean.length <= 2) {
    set.add(clean);
    return set;
  }
  for (let i = 0; i < clean.length - 1; i += 1) {
    set.add(clean.slice(i, i + 2));
  }
  return set;
}

export function computeTitleSimilarity(a, b) {
  const left = String(a ?? "").trim().toLowerCase();
  const right = String(b ?? "").trim().toLowerCase();
  if (!left || !right) return 0;
  if (left === right) return 1;
  const setA = makeBigrams(left);
  const setB = makeBigrams(right);
  if (!setA.size || !setB.size) return 0;
  let inter = 0;
  for (const g of setA) {
    if (setB.has(g)) inter += 1;
  }
  const union = setA.size + setB.size - inter;
  return union > 0 ? inter / union : 0;
}

export function normalizeGapQuery(raw) {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, " ")
    .slice(0, 200);
}

export function toJsonSafe(value, seen = new WeakSet()) {
  if (value === null || value === undefined) return null;
  if (typeof value === "function" || typeof value === "symbol") return undefined;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "object") return value;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) return undefined;
  if (seen.has(value)) return null;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => {
        const converted = toJsonSafe(item, seen);
        return converted === undefined ? null : converted;
      });
    }
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (v === undefined || typeof v === "function" || typeof v === "symbol") continue;
      const converted = toJsonSafe(v, seen);
      if (converted !== undefined) out[k] = converted;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export async function atomicWriteText(targetPath, content, mode = 0o644) {
  await mkdir(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  await writeFile(tmpPath, content, { encoding: "utf8", mode });
  await rename(tmpPath, targetPath);
}

export function slugify(input, fallback = "kb") {
  const raw = String(input ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/gu, "-")
    .replace(/^-+|-+$/gu, "");
  const ascii = raw.replace(/[^a-z0-9-]+/gu, "").replace(/-+/gu, "-").replace(/^-+|-+$/gu, "");
  if (ascii && ascii.length >= 2) return ascii.slice(0, 48);
  return `${fallback}-${randomBytes(3).toString("hex")}`;
}

export function expandHomePath(rawPath, homeDir = os.homedir()) {
  const text = String(rawPath ?? "").trim();
  if (!text) return "";
  if (text === "~") return homeDir;
  if (text.startsWith("~/") || text.startsWith("~\\")) {
    return path.join(homeDir, text.slice(2));
  }
  return text;
}

function guessMimeFromExt(ext) {
  const lower = String(ext ?? "").toLowerCase();
  const map = {
    ".pdf": "application/pdf",
    ".md": "text/markdown",
    ".markdown": "text/markdown",
    ".txt": "text/plain",
    ".json": "application/json",
    ".yaml": "application/yaml",
    ".yml": "application/yaml",
    ".csv": "text/csv",
    ".html": "text/html",
    ".htm": "text/html",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
  };
  return map[lower] || "application/octet-stream";
}

function normalizeStringArray(input, { maxItems = 30, maxLen = 120 } = {}) {
  const raw = Array.isArray(input)
    ? input
    : typeof input === "string"
      ? input.split(/[\n,，;；]+/u)
      : [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const clean = String(item ?? "").trim().slice(0, maxLen);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

function normalizeOutline(input) {
  if (!input) return [];
  let list = input;
  if (typeof input === "string") {
    list = input
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .filter(Boolean)
      .map((line) => {
        const m = /^(\S+)\s*[:：|-]\s*(.+)$/u.exec(line);
        if (m && /^(?:P\d|L\d|§|\d+\.)/iu.test(m[1])) {
          return { title: m[2].trim(), level: 1, hint: m[1].trim() };
        }
        return { title: line.replace(/^[-*•]\s*/u, ""), level: 1, hint: "" };
      });
  }
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (typeof item === "string") {
      const title = item.trim().slice(0, 160);
      if (title) out.push({ title, level: 1, hint: "" });
      continue;
    }
    if (!item || typeof item !== "object") continue;
    const title = String(item.title ?? item.heading ?? item.text ?? "").trim().slice(0, 160);
    if (!title) continue;
    const level = Math.max(1, Math.min(6, Number(item.level) || 1));
    const hint = String(item.hint ?? item.page ?? item.pageHint ?? item.line ?? "").trim().slice(0, 48);
    out.push({ title, level, hint });
    if (out.length >= 60) break;
  }
  return out;
}

function outlineToText(outline) {
  return (Array.isArray(outline) ? outline : [])
    .map((o) => (o.hint ? `[${o.hint}] ${o.title}` : o.title))
    .join(" | ");
}

export function buildIndexCardText(doc, problems = []) {
  const parts = [`Title: ${doc.title}`];
  if (doc.summary) parts.push(`Summary: ${doc.summary}`);
  if (doc.tags?.length) parts.push(`Tags: ${doc.tags.join(", ")}`);
  if (doc.outline?.length) parts.push(`Outline: ${outlineToText(doc.outline)}`);
  if (problems.length) {
    parts.push(
      `Related Questions: ${problems.map((p) => (typeof p === "string" ? p : p.question)).join(" ; ")}`,
    );
  }
  if (doc.notes) parts.push(`Notes: ${doc.notes.slice(0, 2000)}`);
  if (doc.filePath) parts.push(`Path: ${doc.filePath}`);
  return parts.join("\n");
}

function yamlEscape(value) {
  const s = String(value ?? "").replace(/\r?\n/gu, " ").trim();
  if (!s) return '""';
  if (/[:#[\]{}&*!|>'"%@`,?]/u.test(s) || /^\s|\s$/u.test(s)) {
    return JSON.stringify(s);
  }
  return s;
}

export function renderDocIndexMarkdown(kb, doc) {
  const lines = [
    "---",
    `id: ${yamlEscape(doc.id)}`,
    `shortId: ${yamlEscape(doc.shortId)}`,
    `kb: ${yamlEscape(kb.slug)}`,
    `title: ${yamlEscape(doc.title)}`,
    `sourceType: ${yamlEscape(doc.sourceType)}`,
    `parseMode: ${yamlEscape(doc.parseMode)}`,
    `status: ${yamlEscape(doc.status)}`,
    `filePath: ${yamlEscape(doc.filePath)}`,
    `ext: ${yamlEscape(doc.ext)}`,
    `version: ${Number(doc.version || 1)}`,
    `hitCount: ${Number(doc.hitCount || 0)}`,
    `tags: [${(doc.tags ?? []).map(yamlEscape).join(", ")}]`,
    ...(doc.links?.length ? [`links: [${doc.links.map(yamlEscape).join(", ")}]`] : []),
    `updatedAt: ${yamlEscape(doc.updatedAt)}`,
    "---",
    "",
    `# ${doc.title}`,
    "",
  ];
  if (doc.filePath) {
    lines.push(`- **Source**: \`${doc.filePath}\` (${doc.sourceType}, ${doc.parseMode})`);
  }
  if (doc.tags?.length) {
    lines.push(`- **Tags**: ${doc.tags.map((t) => `\`${t}\``).join(" ")}`);
  }
  lines.push("");
  if (doc.summary) {
    lines.push("## Summary", "", doc.summary, "");
  }
  if (doc.outline?.length) {
    lines.push("## Outline / Navigation Map", "");
    for (const item of doc.outline) {
      const indent = "  ".repeat(Math.max(0, (item.level || 1) - 1));
      const hint = item.hint ? ` (${item.hint})` : "";
      lines.push(`${indent}- ${item.title}${hint}`);
    }
    lines.push("");
  }
  if (doc.problems?.length) {
    lines.push("## Related Questions (When to Consult)", "");
    for (const p of doc.problems) {
      lines.push(`- ${p.question}`);
    }
    lines.push("");
  }
  if (doc.notes) {
    lines.push("## Notes", "", doc.notes, "");
  }
  return `${lines.join("\n").trim()}\n`;
}

export function renderKbCatalogMarkdown(kb, docs) {
  const lines = [
    `# External Brain Index: ${kb.name} (\`${kb.slug}\`)`,
    "",
    kb.description ? `> ${kb.description}\n` : "",
    kb.agentContext ? `## Agent Context\n\n${kb.agentContext}\n` : "",
    `- **Scope**: ${kb.scope}`,
    `- **Documents**: ${docs.length}`,
    `- **Updated**: ${new Date().toISOString()}`,
    "",
    "## Indexed Entries",
    "",
  ];
  if (!docs.length) {
    lines.push("_No indexed files yet._");
  } else {
    for (const d of docs) {
      const stateFlag = d.enabled ? d.status : "disabled";
      const tagStr = d.tags?.length ? ` [${d.tags.join(", ")}]` : "";
      lines.push(`### \`${d.shortId}\` ${d.title}${tagStr}`);
      lines.push(
        `- **Type**: ${d.ext || d.sourceType} | **Mode**: ${d.parseMode} | **State**: ${stateFlag} | **Ver**: v${d.version || 1} | **Hits**: ${d.hitCount || 0}`,
      );
      if (d.filePath) lines.push(`- **Path**: \`${d.filePath}\``);
      if (d.summary) lines.push(`- **Summary**: ${d.summary}`);
      if (d.problems?.length) {
        lines.push(`- **Triggers**: ${d.problems.slice(0, 4).map((p) => p.question).join(" / ")}`);
      }
      if (d.links?.length) {
        lines.push(`- **Links**: ${d.links.map((l) => `[[${l}]]`).join(", ")}`);
      }
      lines.push("");
    }
  }
  return `${lines.filter((l) => l !== null).join("\n").trim()}\n`;
}

export function computeModelFingerprint(profile) {
  if (!profile) return "";
  return `${String(profile.provider || "").trim().toLowerCase()}|${String(profile.baseUrl || "").trim().replace(/\/+$/u, "")}|${String(profile.modelName || "").trim()}`;
}

export function maskApiKey(key) {
  const raw = String(key ?? "").trim();
  if (!raw) return "";
  if (raw.length <= 8) return "••••••••";
  return `${raw.slice(0, 4)}••••${raw.slice(-4)}`;
}

export function float32ToBuffer(vec) {
  const arr = vec instanceof Float32Array ? vec : Float32Array.from(vec);
  return Buffer.from(arr.buffer, arr.byteOffset, arr.byteLength);
}

export function bufferToFloat32(buf) {
  if (!buf) return new Float32Array(0);
  const view = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return new Float32Array(copy.buffer);
}

function sanitizeFilename(name) {
  const base = path.basename(String(name ?? "file")).replace(/[<>:"/\\|?*\u0000-\u001f]/gu, "_").trim();
  return base && base !== "." && base !== ".." ? base.slice(0, 120) : "untitled";
}

export class KnowledgeBaseStore {
  constructor(dataDir, { mirrorIndexMarkdown = true } = {}) {
    this.dataDir = path.resolve(dataDir);
    this.dbPath = path.join(this.dataDir, "knowledge.sqlite");
    this.vaultDir = path.join(this.dataDir, "vault");
    this.indexesDir = path.join(this.dataDir, "indexes");
    // Lazy-created per-room ephemeral task-board collaboration staging root (NEVER created during init())
    this.stagingRootDir = path.join(this.dataDir, "staging", "task-board");
    this.mirrorIndexMarkdown = mirrorIndexMarkdown !== false;
    this.db = null;
  }

  async init() {
    await mkdir(this.dataDir, { recursive: true });
    await mkdir(this.vaultDir, { recursive: true });
    await mkdir(this.indexesDir, { recursive: true });
    this.db = new DatabaseSync(this.dbPath);
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.#migrate();
    this.#ensureDefaultKb();
    await chmod(this.dbPath, 0o600).catch(() => {});
    await this.#syncAllMirrorsSafe();
    return this;
  }

  setMirrorIndexMarkdown(enabled) {
    this.mirrorIndexMarkdown = enabled !== false;
  }

  close() {
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // ignore close errors
      }
      this.db = null;
    }
  }

  #migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS knowledge_bases (
        id TEXT PRIMARY KEY,
        slug TEXT UNIQUE NOT NULL,
        name TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        scope TEXT NOT NULL DEFAULT 'shared',
        owner_room_id TEXT,
        allow_agent_write INTEGER NOT NULL DEFAULT 1,
        retrieval_mode TEXT NOT NULL DEFAULT 'auto',
        embedding_profile_id TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS room_kb_bindings (
        room_id TEXT NOT NULL,
        kb_id TEXT NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
        enabled INTEGER NOT NULL DEFAULT 1,
        priority INTEGER NOT NULL DEFAULT 100,
        top_k INTEGER NOT NULL DEFAULT 6,
        min_score REAL NOT NULL DEFAULT 0.1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (room_id, kb_id)
      );

      CREATE TABLE IF NOT EXISTS documents (
        id TEXT PRIMARY KEY,
        short_id TEXT NOT NULL,
        kb_id TEXT NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
        title TEXT NOT NULL,
        source_type TEXT NOT NULL DEFAULT 'file_ref',
        file_path TEXT NOT NULL DEFAULT '',
        vault_rel_path TEXT NOT NULL DEFAULT '',
        ext TEXT NOT NULL DEFAULT '',
        mime TEXT NOT NULL DEFAULT '',
        file_size INTEGER NOT NULL DEFAULT 0,
        file_mtime_ms REAL NOT NULL DEFAULT 0,
        parse_mode TEXT NOT NULL DEFAULT 'index_only',
        summary TEXT NOT NULL DEFAULT '',
        outline_json TEXT NOT NULL DEFAULT '[]',
        tags_json TEXT NOT NULL DEFAULT '[]',
        notes TEXT NOT NULL DEFAULT '',
        enabled INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL DEFAULT 'index_only',
        helpful_count INTEGER NOT NULL DEFAULT 0,
        outdated_count INTEGER NOT NULL DEFAULT 0,
        created_by TEXT NOT NULL DEFAULT 'human',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_documents_kb ON documents(kb_id);
      CREATE INDEX IF NOT EXISTS idx_documents_short ON documents(short_id);

      CREATE TABLE IF NOT EXISTS doc_problems (
        id TEXT PRIMARY KEY,
        doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        kb_id TEXT NOT NULL,
        question TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_problems_doc ON doc_problems(doc_id);
      CREATE INDEX IF NOT EXISTS idx_problems_kb ON doc_problems(kb_id);

      CREATE TABLE IF NOT EXISTS segments (
        id TEXT PRIMARY KEY,
        doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        kb_id TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'index_card',
        seq INTEGER NOT NULL DEFAULT 0,
        heading TEXT NOT NULL DEFAULT '',
        content TEXT NOT NULL,
        page_hint TEXT NOT NULL DEFAULT '',
        char_count INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_segments_doc ON segments(doc_id);
      CREATE INDEX IF NOT EXISTS idx_segments_kb ON segments(kb_id);

      CREATE TABLE IF NOT EXISTS segment_embeddings (
        segment_id TEXT NOT NULL REFERENCES segments(id) ON DELETE CASCADE,
        kb_id TEXT NOT NULL,
        doc_id TEXT NOT NULL,
        model_fingerprint TEXT NOT NULL,
        dim INTEGER NOT NULL,
        vector BLOB NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (segment_id, model_fingerprint)
      );
      CREATE INDEX IF NOT EXISTS idx_seg_emb_kb_fp ON segment_embeddings(kb_id, model_fingerprint);
      CREATE INDEX IF NOT EXISTS idx_seg_emb_doc_fp ON segment_embeddings(doc_id, model_fingerprint);

      CREATE TABLE IF NOT EXISTS model_profiles (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        name TEXT NOT NULL,
        provider TEXT NOT NULL,
        base_url TEXT NOT NULL,
        api_key TEXT NOT NULL DEFAULT '',
        model_name TEXT NOT NULL,
        dim INTEGER NOT NULL DEFAULT 0,
        is_default INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_test_ok INTEGER,
        last_test_msg TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
        doc_id UNINDEXED,
        kb_id UNINDEXED,
        title,
        summary,
        outline_text,
        tags_text,
        problems_text,
        notes,
        file_path,
        tokenize='trigram'
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS segments_fts USING fts5(
        segment_id UNINDEXED,
        doc_id UNINDEXED,
        kb_id UNINDEXED,
        heading,
        content,
        tokenize='trigram'
      );

      CREATE TABLE IF NOT EXISTS doc_revisions (
        id TEXT PRIMARY KEY,
        doc_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        kb_id TEXT NOT NULL,
        version INTEGER NOT NULL,
        snapshot_json TEXT NOT NULL,
        actor TEXT NOT NULL DEFAULT 'human',
        note TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_doc_revisions_doc ON doc_revisions(doc_id, version DESC);

      CREATE TABLE IF NOT EXISTS search_gaps (
        id TEXT PRIMARY KEY,
        query_norm TEXT UNIQUE NOT NULL,
        sample_query TEXT NOT NULL,
        room_id TEXT NOT NULL DEFAULT '',
        kb_ids_json TEXT NOT NULL DEFAULT '[]',
        miss_count INTEGER NOT NULL DEFAULT 1,
        best_score REAL NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'open',
        resolved_doc_id TEXT,
        first_seen_at TEXT NOT NULL,
        last_seen_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_search_gaps_status ON search_gaps(status, miss_count DESC, last_seen_at DESC);

      CREATE TABLE IF NOT EXISTS folder_sources (
        id TEXT PRIMARY KEY,
        kb_id TEXT NOT NULL REFERENCES knowledge_bases(id) ON DELETE CASCADE,
        kind TEXT NOT NULL DEFAULT 'local_dir',
        name TEXT NOT NULL,
        root_path TEXT NOT NULL,
        moc_doc_id TEXT NOT NULL DEFAULT '',
        include_code INTEGER NOT NULL DEFAULT 0,
        auto_moc INTEGER NOT NULL DEFAULT 1,
        tags_json TEXT NOT NULL DEFAULT '[]',
        file_count INTEGER NOT NULL DEFAULT 0,
        last_synced_at TEXT NOT NULL DEFAULT '',
        last_sync_summary TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_folder_sources_kb ON folder_sources(kb_id);
    `);

    // Smooth additive schema migrations for existing v1.0.0 / v1.1.0 / v1.2.0 databases
    this.#ensureColumn("knowledge_bases", "agent_context", "TEXT NOT NULL DEFAULT ''");
    this.#ensureColumn("knowledge_bases", "keyword_weight", "REAL NOT NULL DEFAULT 0.45");
    this.#ensureColumn("knowledge_bases", "default_min_score", "REAL NOT NULL DEFAULT 0.05");
    this.#ensureColumn("knowledge_bases", "is_staging", "INTEGER NOT NULL DEFAULT 0");
    this.#ensureColumn("documents", "version", "INTEGER NOT NULL DEFAULT 1");
    this.#ensureColumn("documents", "hit_count", "INTEGER NOT NULL DEFAULT 0");
    this.#ensureColumn("documents", "last_hit_at", "TEXT NOT NULL DEFAULT ''");
    this.#ensureColumn("documents", "links_json", "TEXT NOT NULL DEFAULT '[]'");
    this.#ensureColumn("documents", "last_feedback_note", "TEXT NOT NULL DEFAULT ''");
    this.#ensureColumn("documents", "folder_source_id", "TEXT NOT NULL DEFAULT ''");
    this.#ensureColumn("documents", "rel_path", "TEXT NOT NULL DEFAULT ''");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_documents_folder_source ON documents(kb_id, folder_source_id);");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_kb_staging_room ON knowledge_bases(is_staging, owner_room_id);");
  }

  #ensureColumn(table, column, definition) {
    const cols = this.db.prepare(`PRAGMA table_info(${table})`).all();
    if (!cols.some((c) => c.name === column)) {
      this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }

  #ensureDefaultKb() {
    const countRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM knowledge_bases WHERE is_staging = 0")
      .get();
    if ((countRow?.cnt ?? 0) > 0) return;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO knowledge_bases
         (id, slug, name, description, scope, owner_room_id, allow_agent_write, retrieval_mode, embedding_profile_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        "default-brain",
        "全局默认外脑",
        "面向所有群聊默认可见的公共外脑知识库。无需向量模型即可存放 PDF / Markdown 索引卡。",
        "global",
        null,
        1,
        "auto",
        null,
        now,
        now,
      );
  }

  async #syncAllMirrorsSafe() {
    if (!this.mirrorIndexMarkdown) return;
    for (const kb of this.listKnowledgeBases()) {
      await this.syncKbIndexMirror(kb.id).catch(() => {});
    }
  }

  // -------------------- Knowledge Bases --------------------

  #mapKbRow(row) {
    if (!row) return null;
    const counts = this.db
      .prepare(
        `SELECT
           COUNT(*) AS doc_count,
           SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END) AS enabled_count,
           SUM(CASE WHEN status = 'embedded' THEN 1 ELSE 0 END) AS embedded_count,
           SUM(CASE WHEN status IN ('stale', 'missing') THEN 1 ELSE 0 END) AS attention_count
         FROM documents WHERE kb_id = ?`,
      )
      .get(row.id);
    const segCount = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM segments WHERE kb_id = ?")
      .get(row.id);
    const bindCount = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM room_kb_bindings WHERE kb_id = ? AND enabled = 1")
      .get(row.id);
    return {
      id: row.id,
      slug: row.slug,
      name: row.name,
      description: row.description || "",
      agentContext: row.agent_context || "",
      keywordWeight: Number.isFinite(Number(row.keyword_weight)) ? Number(row.keyword_weight) : 0.45,
      defaultMinScore: Number.isFinite(Number(row.default_min_score)) ? Number(row.default_min_score) : 0.05,
      scope: row.scope || "shared",
      ownerRoomId: row.owner_room_id || null,
      isStaging: row.is_staging === 1,
      allowAgentWrite: row.allow_agent_write === 1,
      retrievalMode: row.retrieval_mode || "auto",
      embeddingProfileId: row.embedding_profile_id || null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      stats: {
        docCount: Number(counts?.doc_count || 0),
        enabledCount: Number(counts?.enabled_count || 0),
        embeddedCount: Number(counts?.embedded_count || 0),
        attentionCount: Number(counts?.attention_count || 0),
        segmentCount: Number(segCount?.cnt || 0),
        boundRoomCount: Number(bindCount?.cnt || 0),
      },
      indexDirPath: row.is_staging === 1 ? "" : path.join(this.indexesDir, row.slug),
    };
  }

  listKnowledgeBases({ includeStaging = false } = {}) {
    const rows = includeStaging
      ? this.db
          .prepare(
            `SELECT * FROM knowledge_bases
             ORDER BY is_staging ASC, CASE scope WHEN 'global' THEN 0 WHEN 'shared' THEN 1 ELSE 2 END, updated_at DESC`,
          )
          .all()
      : this.db
          .prepare(
            `SELECT * FROM knowledge_bases
             WHERE is_staging = 0
             ORDER BY CASE scope WHEN 'global' THEN 0 WHEN 'shared' THEN 1 ELSE 2 END, updated_at DESC`,
          )
          .all();
    return rows.map((r) => this.#mapKbRow(r));
  }

  getKnowledgeBase(idOrSlug) {
    const key = String(idOrSlug ?? "").trim();
    if (!key) return null;
    const row = this.db
      .prepare("SELECT * FROM knowledge_bases WHERE id = ? OR lower(slug) = lower(?) LIMIT 1")
      .get(key, key);
    return this.#mapKbRow(row);
  }

  async createKnowledgeBase(input = {}) {
    const name = String(input.name ?? "").trim().slice(0, 80);
    if (!name) throw new Error("Knowledge base name is required");
    const scope = ["global", "shared", "room"].includes(input.scope) ? input.scope : "shared";
    const ownerRoomId =
      scope === "room" && typeof input.ownerRoomId === "string" && input.ownerRoomId.trim()
        ? input.ownerRoomId.trim().toLowerCase()
        : null;
    const allowAgentWrite = input.allowAgentWrite === false ? 0 : 1;
    const retrievalMode = ["auto", "index", "vector", "hybrid"].includes(input.retrievalMode)
      ? input.retrievalMode
      : "auto";
    const embeddingProfileId =
      typeof input.embeddingProfileId === "string" && input.embeddingProfileId.trim()
        ? input.embeddingProfileId.trim()
        : null;
    const description = String(input.description ?? "").trim().slice(0, 600);
    const agentContext = String(input.agentContext ?? "").trim().slice(0, 1200);
    const rawKwWeight = Number(input.keywordWeight);
    const keywordWeight = Number.isFinite(rawKwWeight) ? Math.max(0.05, Math.min(0.95, rawKwWeight)) : 0.45;
    const rawMinScore = Number(input.defaultMinScore);
    const defaultMinScore = Number.isFinite(rawMinScore) ? Math.max(0, Math.min(0.9, rawMinScore)) : 0.05;

    let baseSlug = slugify(input.slug || name, "kb");
    let slug = baseSlug;
    let suffix = 2;
    while (this.db.prepare("SELECT 1 FROM knowledge_bases WHERE lower(slug) = lower(?)").get(slug)) {
      slug = `${baseSlug.slice(0, 40)}-${suffix}`;
      suffix += 1;
    }

    const id = randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO knowledge_bases
         (id, slug, name, description, agent_context, keyword_weight, default_min_score, scope, owner_room_id, allow_agent_write, retrieval_mode, embedding_profile_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        slug,
        name,
        description,
        agentContext,
        keywordWeight,
        defaultMinScore,
        scope,
        ownerRoomId,
        allowAgentWrite,
        retrievalMode,
        embeddingProfileId,
        now,
        now,
      );

    if (scope === "room" && ownerRoomId) {
      this.setRoomBinding(ownerRoomId, id, { enabled: true });
    }

    await this.syncKbIndexMirror(id);
    return this.getKnowledgeBase(id);
  }

  async updateKnowledgeBase(idOrSlug, patch = {}) {
    const existing = this.getKnowledgeBase(idOrSlug);
    if (!existing) throw new Error("Knowledge base not found");
    const name =
      patch.name !== undefined ? String(patch.name).trim().slice(0, 80) : existing.name;
    if (!name) throw new Error("Knowledge base name cannot be empty");
    const description =
      patch.description !== undefined
        ? String(patch.description).trim().slice(0, 600)
        : existing.description;
    const agentContext =
      patch.agentContext !== undefined
        ? String(patch.agentContext).trim().slice(0, 1200)
        : existing.agentContext;
    const keywordWeight =
      patch.keywordWeight !== undefined && Number.isFinite(Number(patch.keywordWeight))
        ? Math.max(0.05, Math.min(0.95, Number(patch.keywordWeight)))
        : existing.keywordWeight;
    const defaultMinScore =
      patch.defaultMinScore !== undefined && Number.isFinite(Number(patch.defaultMinScore))
        ? Math.max(0, Math.min(0.9, Number(patch.defaultMinScore)))
        : existing.defaultMinScore;
    const scope =
      patch.scope !== undefined && ["global", "shared", "room"].includes(patch.scope)
        ? patch.scope
        : existing.scope;
    const ownerRoomId =
      scope === "room"
        ? (typeof patch.ownerRoomId === "string" && patch.ownerRoomId.trim()
            ? patch.ownerRoomId.trim().toLowerCase()
            : existing.ownerRoomId)
        : null;
    const allowAgentWrite =
      patch.allowAgentWrite !== undefined
        ? patch.allowAgentWrite
          ? 1
          : 0
        : existing.allowAgentWrite
          ? 1
          : 0;
    const retrievalMode =
      patch.retrievalMode !== undefined &&
      ["auto", "index", "vector", "hybrid"].includes(patch.retrievalMode)
        ? patch.retrievalMode
        : existing.retrievalMode;
    const embeddingProfileId =
      patch.embeddingProfileId !== undefined
        ? patch.embeddingProfileId
          ? String(patch.embeddingProfileId).trim()
          : null
        : existing.embeddingProfileId;

    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE knowledge_bases
         SET name = ?, description = ?, agent_context = ?, keyword_weight = ?, default_min_score = ?,
             scope = ?, owner_room_id = ?, allow_agent_write = ?,
             retrieval_mode = ?, embedding_profile_id = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(
        name,
        description,
        agentContext,
        keywordWeight,
        defaultMinScore,
        scope,
        ownerRoomId,
        allowAgentWrite,
        retrievalMode,
        embeddingProfileId,
        now,
        existing.id,
      );

    await this.syncKbIndexMirror(existing.id);
    return this.getKnowledgeBase(existing.id);
  }

  async deleteKnowledgeBase(idOrSlug) {
    const existing = this.getKnowledgeBase(idOrSlug);
    if (!existing) throw new Error("Knowledge base not found");
    const docs = this.listDocuments(existing.id);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM docs_fts WHERE kb_id = ?").run(existing.id);
      this.db.prepare("DELETE FROM segments_fts WHERE kb_id = ?").run(existing.id);
      this.db.prepare("DELETE FROM knowledge_bases WHERE id = ?").run(existing.id);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    for (const d of docs) {
      if (d.vaultRelPath) {
        const abs = path.resolve(this.vaultDir, d.vaultRelPath);
        if (abs.startsWith(this.vaultDir + path.sep)) {
          await unlink(abs).catch(() => {});
        }
      }
    }
    await rm(path.join(this.vaultDir, existing.slug), { recursive: true, force: true }).catch(() => {});
    await rm(path.join(this.indexesDir, existing.slug), { recursive: true, force: true }).catch(() => {});
    return { deleted: existing };
  }

  // -------------------- Room Bindings --------------------

  listRoomBindings(roomId = null) {
    const rows = roomId
      ? this.db
          .prepare(
            `SELECT b.*, kb.slug AS kb_slug, kb.name AS kb_name, kb.scope AS kb_scope
             FROM room_kb_bindings b
             JOIN knowledge_bases kb ON kb.id = b.kb_id
             WHERE b.room_id = ?
             ORDER BY b.priority ASC, kb.name ASC`,
          )
          .all(String(roomId).trim().toLowerCase())
      : this.db
          .prepare(
            `SELECT b.*, kb.slug AS kb_slug, kb.name AS kb_name, kb.scope AS kb_scope
             FROM room_kb_bindings b
             JOIN knowledge_bases kb ON kb.id = b.kb_id
             ORDER BY b.room_id ASC, b.priority ASC`,
          )
          .all();
    return rows.map((r) => ({
      roomId: r.room_id,
      kbId: r.kb_id,
      kbSlug: r.kb_slug,
      kbName: r.kb_name,
      kbScope: r.kb_scope,
      enabled: r.enabled === 1,
      priority: Number(r.priority || 100),
      topK: Number(r.top_k || 6),
      minScore: Number(r.min_score ?? 0.1),
      updatedAt: r.updated_at,
    }));
  }

  setRoomBinding(roomId, kbIdOrSlug, options = {}) {
    const cleanRoom = String(roomId ?? "").trim().toLowerCase();
    if (!cleanRoom) throw new Error("roomId is required");
    const kb = this.getKnowledgeBase(kbIdOrSlug);
    if (!kb) throw new Error("Knowledge base not found");
    if (kb.isStaging) throw new Error("Staging knowledge base cannot be bound to rooms");

    const enabled = options.enabled === false ? 0 : 1;
    const priority = Math.max(1, Math.min(999, Number(options.priority) || 100));
    const topK = Math.max(1, Math.min(30, Number(options.topK) || 6));
    const minScore = Math.max(0, Math.min(1, Number(options.minScore ?? 0.1)));
    const now = new Date().toISOString();

    this.db
      .prepare(
        `INSERT INTO room_kb_bindings (room_id, kb_id, enabled, priority, top_k, min_score, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(room_id, kb_id) DO UPDATE SET
           enabled = excluded.enabled,
           priority = excluded.priority,
           top_k = excluded.top_k,
           min_score = excluded.min_score,
           updated_at = excluded.updated_at`,
      )
      .run(cleanRoom, kb.id, enabled, priority, topK, minScore, now, now);

    return this.getEffectiveKnowledgeBasesForRoom(cleanRoom);
  }

  removeRoomBinding(roomId, kbIdOrSlug) {
    const cleanRoom = String(roomId ?? "").trim().toLowerCase();
    const kb = this.getKnowledgeBase(kbIdOrSlug);
    if (!cleanRoom || !kb) return this.getEffectiveKnowledgeBasesForRoom(cleanRoom);
    this.db
      .prepare("DELETE FROM room_kb_bindings WHERE room_id = ? AND kb_id = ?")
      .run(cleanRoom, kb.id);
    return this.getEffectiveKnowledgeBasesForRoom(cleanRoom);
  }

  /**
   * Returns all knowledge bases mounted to a given group room:
   * - All `global` knowledge bases (unless explicitly disabled in `room_kb_bindings` for this room)
   * - All explicitly bound knowledge bases (`enabled = 1`)
   * - Any `room` knowledge base owned by this room (unless explicitly disabled)
   */
  getEffectiveKnowledgeBasesForRoom(roomId) {
    const cleanRoom = String(roomId ?? "").trim().toLowerCase();
    const allKbs = this.listKnowledgeBases();
    if (!cleanRoom) {
      return allKbs.map((kb) => ({
        ...kb,
        mountSource: kb.scope === "global" ? "global" : "all",
        topK: 6,
        minScore: 0.1,
        priority: 100,
      }));
    }

    const bindingRows = this.db
      .prepare("SELECT * FROM room_kb_bindings WHERE room_id = ?")
      .all(cleanRoom);
    const byKbId = new Map(bindingRows.map((b) => [b.kb_id, b]));

    const mounted = [];
    for (const kb of allKbs) {
      const b = byKbId.get(kb.id);
      if (b) {
        if (b.enabled === 1) {
          mounted.push({
            ...kb,
            mountSource: kb.scope === "global" ? "global" : "bound",
            topK: Number(b.top_k || 6),
            minScore: Number(b.min_score ?? 0.1),
            priority: Number(b.priority || 100),
          });
        }
        continue;
      }
      if (kb.scope === "global" || (kb.scope === "room" && kb.ownerRoomId === cleanRoom)) {
        mounted.push({
          ...kb,
          mountSource: kb.scope === "global" ? "global" : "room_owner",
          topK: 6,
          minScore: 0.1,
          priority: kb.scope === "room" ? 50 : 100,
        });
      }
    }

    mounted.sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
    return mounted;
  }

  // -------------------- Documents (Index Cards) --------------------

  #generateUniqueShortId(uuid) {
    const checkStmt = this.db.prepare("SELECT 1 FROM documents WHERE lower(short_id) = lower(?) LIMIT 1");
    let candidate = `doc-${String(uuid || randomUUID()).slice(0, 6)}`;
    if (!checkStmt.get(candidate)) return candidate;
    for (let i = 0; i < 16; i += 1) {
      candidate = `doc-${randomBytes(3).toString("hex")}`;
      if (!checkStmt.get(candidate)) return candidate;
    }
    return `doc-${randomBytes(4).toString("hex")}`;
  }

  #assertKbCapacity(kbId, neededCount) {
    const needed = Math.max(0, Number(neededCount) || 0);
    if (needed === 0) return;
    const countRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM documents WHERE kb_id = ?")
      .get(kbId);
    const current = Number(countRow?.cnt ?? 0);
    if (current + needed > MAX_DOCS_PER_KB) {
      const remaining = Math.max(0, MAX_DOCS_PER_KB - current);
      throw new Error(
        `Knowledge base limit (${MAX_DOCS_PER_KB} entries) exceeded: importing ${needed} entries with only ${remaining} slots remaining`,
      );
    }
  }

  #loadDocProblems(docId) {
    return this.db
      .prepare("SELECT id, doc_id, kb_id, question, created_at FROM doc_problems WHERE doc_id = ? ORDER BY created_at ASC")
      .all(docId)
      .map((r) => ({
        id: r.id,
        docId: r.doc_id,
        kbId: r.kb_id,
        question: r.question,
        createdAt: r.created_at,
      }));
  }

  #mapDocRow(row, { includeSegments = false, preloaded = null } = {}) {
    if (!row) return null;
    let outline = [];
    let tags = [];
    let links = [];
    try {
      outline = JSON.parse(row.outline_json || "[]");
    } catch {
      outline = [];
    }
    try {
      tags = JSON.parse(row.tags_json || "[]");
    } catch {
      tags = [];
    }
    try {
      links = JSON.parse(row.links_json || "[]");
    } catch {
      links = [];
    }
    const problems = preloaded ? preloaded.problems : this.#loadDocProblems(row.id);
    let segCount = 0;
    let embCount = 0;
    if (preloaded) {
      segCount = preloaded.segCount;
      embCount = preloaded.embCount;
    } else {
      const segStats = this.db
        .prepare(
          `SELECT COUNT(*) AS seg_count,
                  (SELECT COUNT(DISTINCT se.segment_id) FROM segment_embeddings se WHERE se.doc_id = ?) AS emb_count
           FROM segments WHERE doc_id = ?`,
        )
        .get(row.id, row.id);
      segCount = Number(segStats?.seg_count || 0);
      embCount = Number(segStats?.emb_count || 0);
    }

    const doc = {
      id: row.id,
      shortId: row.short_id,
      kbId: row.kb_id,
      title: row.title,
      sourceType: row.source_type,
      filePath: row.file_path || "",
      vaultRelPath: row.vault_rel_path || "",
      ext: row.ext || "",
      mime: row.mime || "",
      fileSize: Number(row.file_size || 0),
      fileMtimeMs: Number(row.file_mtime_ms || 0),
      parseMode: row.parse_mode || "index_only",
      summary: row.summary || "",
      outline,
      tags,
      links,
      notes: row.notes || "",
      problems,
      enabled: row.enabled === 1,
      status: row.status || "index_only",
      version: Number(row.version || 1),
      hitCount: Number(row.hit_count || 0),
      lastHitAt: row.last_hit_at || "",
      helpfulCount: Number(row.helpful_count || 0),
      outdatedCount: Number(row.outdated_count || 0),
      lastFeedbackNote: row.last_feedback_note || "",
      folderSourceId: row.folder_source_id || "",
      relPath: row.rel_path || "",
      segmentCount: segCount,
      embeddedSegmentCount: embCount,
      createdBy: row.created_by || "human",
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };

    if (includeSegments) {
      doc.segments = this.listSegments(row.id);
    }
    return doc;
  }

  #mapDocRowsBatch(rows) {
    if (!rows || !rows.length) return [];
    const problemsByDoc = new Map();
    const segCountByDoc = new Map();
    const embCountByDoc = new Map();
    const batchSize = 400;

    for (let i = 0; i < rows.length; i += batchSize) {
      const ids = rows.slice(i, i + batchSize).map((r) => r.id);
      const placeholders = ids.map(() => "?").join(", ");

      const probRows = this.db
        .prepare(
          `SELECT id, doc_id, kb_id, question, created_at
           FROM doc_problems
           WHERE doc_id IN (${placeholders})
           ORDER BY created_at ASC`,
        )
        .all(...ids);
      for (const pr of probRows) {
        let list = problemsByDoc.get(pr.doc_id);
        if (!list) {
          list = [];
          problemsByDoc.set(pr.doc_id, list);
        }
        list.push({
          id: pr.id,
          docId: pr.doc_id,
          kbId: pr.kb_id,
          question: pr.question,
          createdAt: pr.created_at,
        });
      }

      const segRows = this.db
        .prepare(
          `SELECT doc_id, COUNT(*) AS seg_count
           FROM segments
           WHERE doc_id IN (${placeholders})
           GROUP BY doc_id`,
        )
        .all(...ids);
      for (const sr of segRows) {
        segCountByDoc.set(sr.doc_id, Number(sr.seg_count || 0));
      }

      const embRows = this.db
        .prepare(
          `SELECT doc_id, COUNT(DISTINCT segment_id) AS emb_count
           FROM segment_embeddings
           WHERE doc_id IN (${placeholders})
           GROUP BY doc_id`,
        )
        .all(...ids);
      for (const er of embRows) {
        embCountByDoc.set(er.doc_id, Number(er.emb_count || 0));
      }
    }

    return rows.map((r) =>
      this.#mapDocRow(r, {
        preloaded: {
          problems: problemsByDoc.get(r.id) || [],
          segCount: segCountByDoc.get(r.id) || 0,
          embCount: embCountByDoc.get(r.id) || 0,
        },
      }),
    );
  }

  listDocuments(
    kbIdOrSlug,
    { query = "", tag = "", ext = "", status = "", includeDisabled = true, includeStaging = false } = {},
  ) {
    let kbId = null;
    if (kbIdOrSlug) {
      const kb = this.getKnowledgeBase(kbIdOrSlug);
      if (!kb) return [];
      kbId = kb.id;
    }
    const where = [];
    const args = [];
    if (kbId) {
      where.push("kb_id = ?");
      args.push(kbId);
    } else if (!includeStaging) {
      where.push("kb_id IN (SELECT id FROM knowledge_bases WHERE is_staging = 0)");
    }
    if (!includeDisabled) {
      where.push("enabled = 1");
    }
    if (status) {
      where.push("status = ?");
      args.push(status);
    }
    if (ext) {
      const normExt = ext.startsWith(".") ? ext.toLowerCase() : `.${ext.toLowerCase()}`;
      where.push("lower(ext) = ?");
      args.push(normExt);
    }
    const sql = `SELECT * FROM documents ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY updated_at DESC`;
    const rows = this.db.prepare(sql).all(...args);
    let docs = this.#mapDocRowsBatch(rows);
    if (tag) {
      const targetTag = String(tag).trim().toLowerCase();
      docs = docs.filter((d) => d.tags.some((t) => t.toLowerCase() === targetTag));
    }
    if (query) {
      const q = String(query).trim().toLowerCase();
      docs = docs.filter((d) => {
        const hay = `${d.shortId} ${d.title} ${d.summary} ${d.filePath} ${d.tags.join(" ")} ${d.problems.map((p) => p.question).join(" ")} ${d.notes}`.toLowerCase();
        return hay.includes(q);
      });
    }
    return docs;
  }

  getDocument(docSelector, { includeSegments = false } = {}) {
    const key = String(docSelector ?? "").trim();
    if (!key) return null;
    const row = this.db
      .prepare("SELECT * FROM documents WHERE id = ? OR lower(short_id) = lower(?) LIMIT 1")
      .get(key, key);
    return this.#mapDocRow(row, { includeSegments });
  }

  listSegments(docId) {
    return this.db
      .prepare("SELECT * FROM segments WHERE doc_id = ? ORDER BY seq ASC")
      .all(docId)
      .map((r) => ({
        id: r.id,
        docId: r.doc_id,
        kbId: r.kb_id,
        kind: r.kind,
        seq: Number(r.seq || 0),
        heading: r.heading || "",
        content: r.content,
        pageHint: r.page_hint || "",
        charCount: Number(r.char_count || 0),
        enabled: r.enabled === 1,
        updatedAt: r.updated_at,
      }));
  }

  /**
   * Batch loads enabled segments for multiple knowledge bases in a single query
   * to avoid N+1 SQLite reads during search.
   */
  listSegmentsForKbs(kbIds, { enabledOnly = true } = {}) {
    const map = new Map();
    if (!Array.isArray(kbIds) || !kbIds.length) return map;
    const placeholders = kbIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT * FROM segments
         WHERE kb_id IN (${placeholders}) ${enabledOnly ? "AND enabled = 1" : ""}
         ORDER BY doc_id ASC, seq ASC`,
      )
      .all(...kbIds);
    for (const r of rows) {
      const seg = {
        id: r.id,
        docId: r.doc_id,
        kbId: r.kb_id,
        kind: r.kind,
        seq: Number(r.seq || 0),
        heading: r.heading || "",
        content: r.content,
        pageHint: r.page_hint || "",
        charCount: Number(r.char_count || 0),
        enabled: r.enabled === 1,
        updatedAt: r.updated_at,
      };
      let arr = map.get(seg.docId);
      if (!arr) {
        arr = [];
        map.set(seg.docId, arr);
      }
      arr.push(seg);
    }
    return map;
  }

  /**
   * Checks whether a knowledge base already contains a document with the exact same filePath
   * or a highly similar title (deduplication guard inspired by kb-server).
   */
  findPotentialDuplicates({ kbId, title = "", filePath = "", excludeDocId = null, threshold = 0.82 } = {}) {
    const kb = this.getKnowledgeBase(kbId);
    if (!kb) return [];
    const normPath = filePath ? String(filePath).trim().toLowerCase() : "";
    const normTitle = String(title ?? "").trim();
    const docs = this.listDocuments(kb.id, { includeDisabled: true });
    const duplicates = [];
    for (const d of docs) {
      if (excludeDocId && d.id === excludeDocId) continue;
      if (normPath && d.filePath && d.filePath.trim().toLowerCase() === normPath) {
        duplicates.push({
          docId: d.id,
          shortId: d.shortId,
          title: d.title,
          filePath: d.filePath,
          reason: "same_path",
          similarity: 1,
        });
        continue;
      }
      if (normTitle) {
        const sim = computeTitleSimilarity(normTitle, d.title);
        if (sim >= threshold) {
          duplicates.push({
            docId: d.id,
            shortId: d.shortId,
            title: d.title,
            filePath: d.filePath,
            reason: sim === 1 ? "same_title" : "similar_title",
            similarity: Number(sim.toFixed(3)),
          });
        }
      }
    }
    duplicates.sort((a, b) => b.similarity - a.similarity);
    return duplicates.slice(0, 5);
  }

  /**
   * Inspects a local file or directory path without heavy parsing.
   * For PDFs/binaries: reads ONLY fs.stat metadata (zero parsing).
   * For Markdown/TXT: optionally extracts lightweight heading outline for prefill.
   */
  async inspectLocalPath(rawPath, { extractOutline = true } = {}) {
    const expanded = expandHomePath(rawPath);
    if (!expanded) throw new Error("File path is required");
    const absPath = path.resolve(expanded);
    const info = await stat(absPath);
    const isDir = info.isDirectory();
    const baseName = path.basename(absPath);
    const ext = isDir ? "" : path.extname(baseName).toLowerCase();
    const titleBase = isDir ? baseName : path.basename(baseName, ext) || baseName;

    let outline = [];
    let summaryHint = "";
    let titleHint = titleBase;

    if (!isDir && extractOutline && isPlainTextExtension(ext) && info.size <= MAX_TEXT_READ_BYTES) {
      try {
        const text = await readFile(absPath, "utf8");
        const extracted = extractMarkdownOutline(text);
        if (extracted.titleHint) titleHint = extracted.titleHint;
        outline = extracted.outline;
        summaryHint = extracted.summaryHint;
      } catch {
        // Non-fatal preview error
      }
    }

    return {
      sourceType: isDir ? "dir_ref" : "file_ref",
      filePath: absPath,
      fileName: baseName,
      ext,
      mime: isDir ? "inode/directory" : guessMimeFromExt(ext),
      fileSize: Number(info.size || 0),
      fileMtimeMs: Number(info.mtimeMs || 0),
      isPlainText: !isDir && isPlainTextExtension(ext),
      titleHint,
      summaryHint,
      outline,
    };
  }

  /**
   * Saves a dragged/uploaded file from Web/Desktop UI into the plugin's managed vault
   * and returns its absolute path so local agents can read it directly via filePath.
   */
  async saveUploadToVault(kbIdOrSlug, { fileName, base64Data, textContent } = {}) {
    const kb = this.getKnowledgeBase(kbIdOrSlug);
    if (!kb) throw new Error("Knowledge base not found");
    const safeName = sanitizeFilename(fileName || "document.txt");
    const ext = path.extname(safeName).toLowerCase();
    let buf;
    if (typeof base64Data === "string" && base64Data.length > 0) {
      const cleaned = base64Data.includes(",") ? base64Data.slice(base64Data.indexOf(",") + 1) : base64Data;
      buf = Buffer.from(cleaned, "base64");
    } else if (typeof textContent === "string") {
      buf = Buffer.from(textContent, "utf8");
    } else {
      throw new Error("Upload content is required");
    }
    if (buf.byteLength > MAX_UPLOAD_BYTES) {
      throw new Error(`File exceeds maximum upload limit (${Math.round(MAX_UPLOAD_BYTES / 1024 / 1024)} MiB)`);
    }

    const kbVaultDir = path.join(this.vaultDir, kb.slug);
    await mkdir(kbVaultDir, { recursive: true });
    const uniqueName = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}-${safeName}`;
    const absPath = path.join(kbVaultDir, uniqueName);
    const relPath = path.relative(this.vaultDir, absPath);
    await writeFile(absPath, buf, { mode: 0o644 });
    const info = await stat(absPath);

    let titleHint = path.basename(safeName, ext) || safeName;
    let summaryHint = "";
    let outline = [];
    if (isPlainTextExtension(ext) && buf.byteLength <= MAX_TEXT_READ_BYTES) {
      const extracted = extractMarkdownOutline(buf.toString("utf8"));
      if (extracted.titleHint) titleHint = extracted.titleHint;
      summaryHint = extracted.summaryHint;
      outline = extracted.outline;
    }

    return {
      sourceType: "vault_file",
      filePath: absPath,
      vaultRelPath: relPath,
      fileName: safeName,
      ext,
      mime: guessMimeFromExt(ext),
      fileSize: Number(info.size || buf.byteLength),
      fileMtimeMs: Number(info.mtimeMs || Date.now()),
      isPlainText: isPlainTextExtension(ext),
      titleHint,
      summaryHint,
      outline,
    };
  }

  #rebuildDocFtsAndIndexSegment(docId) {
    const doc = this.getDocument(docId);
    if (!doc) return;
    const problemsText = doc.problems.map((p) => p.question).join(" | ");
    const outlineText = outlineToText(doc.outline);
    const tagsText = doc.tags.join(" ");

    this.db.prepare("DELETE FROM docs_fts WHERE doc_id = ?").run(doc.id);
    this.db
      .prepare(
        `INSERT INTO docs_fts (doc_id, kb_id, title, summary, outline_text, tags_text, problems_text, notes, file_path)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        doc.id,
        doc.kbId,
        doc.title,
        doc.summary,
        outlineText,
        tagsText,
        problemsText,
        doc.notes,
        doc.filePath,
      );

    // Maintain canonical seq=0 index_card segment for index-card vectorization & uniform search
    const indexCardContent = buildIndexCardText(doc, doc.problems);
    const existingCardSeg = this.db
      .prepare("SELECT id FROM segments WHERE doc_id = ? AND kind = 'index_card' LIMIT 1")
      .get(doc.id);
    const now = new Date().toISOString();
    const segId = existingCardSeg?.id || randomUUID();
    if (existingCardSeg) {
      this.db
        .prepare(
          `UPDATE segments
           SET heading = ?, content = ?, char_count = ?, enabled = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(doc.title, indexCardContent, indexCardContent.length, doc.enabled ? 1 : 0, now, segId);
      // Invalidate stale embeddings on this segment when card text changed
      this.db.prepare("DELETE FROM segment_embeddings WHERE segment_id = ?").run(segId);
    } else {
      this.db
        .prepare(
          `INSERT INTO segments (id, doc_id, kb_id, kind, seq, heading, content, page_hint, char_count, enabled, updated_at)
           VALUES (?, ?, ?, 'index_card', 0, ?, ?, 'INDEX', ?, ?, ?)`,
        )
        .run(segId, doc.id, doc.kbId, doc.title, indexCardContent, indexCardContent.length, doc.enabled ? 1 : 0, now);
    }

    this.db.prepare("DELETE FROM segments_fts WHERE segment_id = ?").run(segId);
    this.db
      .prepare(
        `INSERT INTO segments_fts (segment_id, doc_id, kb_id, heading, content)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(segId, doc.id, doc.kbId, doc.title, indexCardContent);
  }

  async createDocumentIndex(input = {}) {
    const kb = this.getKnowledgeBase(input.kbId || input.kbSlug || input.kb);
    if (!kb) throw new Error("Target knowledge base not found");

    const countRow = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM documents WHERE kb_id = ?")
      .get(kb.id);
    if ((countRow?.cnt ?? 0) >= MAX_DOCS_PER_KB) {
      throw new Error(`Knowledge base reached limit of ${MAX_DOCS_PER_KB} index entries`);
    }

    let sourceType = ["file_ref", "vault_file", "dir_ref", "url", "note"].includes(input.sourceType)
      ? input.sourceType
      : "file_ref";
    let filePath = String(input.filePath ?? "").trim();
    let vaultRelPath = String(input.vaultRelPath ?? "").trim();
    let ext = String(input.ext ?? "").trim().toLowerCase();
    let mime = String(input.mime ?? "").trim();
    let fileSize = Number(input.fileSize || 0);
    let fileMtimeMs = Number(input.fileMtimeMs || 0);
    let autoOutline = [];
    let autoTitle = "";
    let autoSummary = "";

    // Handle direct upload payload if provided inline
    if (input.upload && (input.upload.base64Data || input.upload.textContent !== undefined)) {
      const saved = await this.saveUploadToVault(kb.id, input.upload);
      sourceType = saved.sourceType;
      filePath = saved.filePath;
      vaultRelPath = saved.vaultRelPath;
      ext = saved.ext;
      mime = saved.mime;
      fileSize = saved.fileSize;
      fileMtimeMs = saved.fileMtimeMs;
      autoOutline = saved.outline;
      autoTitle = saved.titleHint;
      autoSummary = saved.summaryHint;
    } else if ((sourceType === "file_ref" || sourceType === "dir_ref") && filePath) {
      const expandedHome = expandHomePath(filePath);
      if (path.isAbsolute(expandedHome)) {
        const expanded = path.resolve(expandedHome);
        filePath = expanded;
        try {
          const inspected = await this.inspectLocalPath(expanded, {
            extractOutline: input.autoExtractOutline !== false,
          });
          sourceType = inspected.sourceType;
          ext = ext || inspected.ext;
          mime = mime || inspected.mime;
          fileSize = inspected.fileSize;
          fileMtimeMs = inspected.fileMtimeMs;
          autoOutline = inspected.outline;
          autoTitle = inspected.titleHint;
          autoSummary = inspected.summaryHint;
        } catch {
          // Allow creating a pointer index even if file is on an unmounted path or pending creation
          ext = ext || path.extname(expanded).toLowerCase();
          mime = mime || guessMimeFromExt(ext);
        }
      } else {
        // Keep repo-relative paths verbatim instead of resolving against the host process's cwd
        filePath = expandedHome.replace(/\\/gu, "/");
        ext = ext || path.extname(filePath).toLowerCase();
        mime = mime || guessMimeFromExt(ext);
      }
    } else if (sourceType === "url" && filePath) {
      ext = ext || ".url";
      mime = mime || "text/uri-list";
    } else if (sourceType === "note") {
      ext = ext || ".md";
      mime = mime || "text/markdown";
    }

    const fallbackTitle = filePath
      ? path.basename(filePath, ext) || path.basename(filePath)
      : "Untitled Index";
    const title = String(input.title ?? "").trim().slice(0, 160) || autoTitle || fallbackTitle;
    const summary = String(input.summary ?? "").trim().slice(0, 2000) || autoSummary;
    const outline =
      input.outline !== undefined ? normalizeOutline(input.outline) : normalizeOutline(autoOutline);
    const tags = normalizeStringArray(input.tags, { maxItems: 24, maxLen: 48 });
    const problems = normalizeStringArray(input.problems, { maxItems: 20, maxLen: 200 });
    const notes = String(input.notes ?? "").trim().slice(0, 20_000);
    const links = extractWikiLinks(summary, notes);
    const enabled = input.enabled === false ? 0 : 1;
    const parseMode = input.parseMode === "parsed_chunks" ? "parsed_chunks" : "index_only";
    const createdBy = String(input.createdBy ?? "human").trim().slice(0, 64) || "human";
    const folderSourceId = String(input.folderSourceId ?? "").trim().slice(0, 80);
    const relPath = String(input.relPath ?? "").trim().slice(0, 400);

    const id = randomUUID();
    const shortId = this.#generateUniqueShortId(id);
    const now = new Date().toISOString();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db
        .prepare(
          `INSERT INTO documents
           (id, short_id, kb_id, title, source_type, file_path, vault_rel_path, ext, mime,
            file_size, file_mtime_ms, parse_mode, summary, outline_json, tags_json, links_json, notes,
            enabled, status, version, folder_source_id, rel_path, created_by, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'index_only', 1, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          shortId,
          kb.id,
          title,
          sourceType,
          filePath,
          vaultRelPath,
          ext,
          mime,
          fileSize,
          fileMtimeMs,
          parseMode,
          summary,
          JSON.stringify(outline),
          JSON.stringify(tags),
          JSON.stringify(links),
          notes,
          enabled,
          folderSourceId,
          relPath,
          createdBy,
          now,
          now,
        );

      const insProb = this.db.prepare(
        "INSERT INTO doc_problems (id, doc_id, kb_id, question, created_at) VALUES (?, ?, ?, ?, ?)",
      );
      for (const q of problems) {
        insProb.run(randomUUID(), id, kb.id, q, now);
      }

      this.#rebuildDocFtsAndIndexSegment(id);
      this.db
        .prepare("UPDATE knowledge_bases SET updated_at = ? WHERE id = ?")
        .run(now, kb.id);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    await this.syncDocIndexMirror(id, { skipCatalogMirror: input.skipCatalogMirror === true });
    return this.getDocument(id, { includeSegments: true });
  }

  async updateDocumentIndex(docSelector, patch = {}) {
    const existing = this.getDocument(docSelector);
    if (!existing) throw new Error("Document index not found");

    const title =
      patch.title !== undefined ? String(patch.title).trim().slice(0, 160) : existing.title;
    if (!title) throw new Error("Document title cannot be empty");
    const summary =
      patch.summary !== undefined ? String(patch.summary).trim().slice(0, 2000) : existing.summary;
    const outline =
      patch.outline !== undefined ? normalizeOutline(patch.outline) : existing.outline;
    const tags =
      patch.tags !== undefined
        ? normalizeStringArray(patch.tags, { maxItems: 24, maxLen: 48 })
        : existing.tags;
    const notes =
      patch.notes !== undefined ? String(patch.notes).trim().slice(0, 20_000) : existing.notes;
    const links = extractWikiLinks(summary, notes);
    const enabled =
      patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled ? 1 : 0;
    const filePath =
      patch.filePath !== undefined
        ? patch.filePath
          ? existing.sourceType === "url"
            ? String(patch.filePath).trim()
            : path.resolve(expandHomePath(patch.filePath))
          : ""
        : existing.filePath;
    const status =
      patch.status !== undefined &&
      ["index_only", "embedded", "stale", "missing"].includes(patch.status)
        ? patch.status
        : existing.status;

    let fileSize = existing.fileSize;
    let fileMtimeMs = existing.fileMtimeMs;
    if (
      patch.refreshFileStat &&
      (existing.sourceType === "file_ref" || existing.sourceType === "vault_file") &&
      filePath
    ) {
      try {
        const info = await stat(filePath);
        fileSize = Number(info.size || 0);
        fileMtimeMs = Number(info.mtimeMs || 0);
      } catch {
        // leave previous stat
      }
    }

    const now = new Date().toISOString();
    const shouldSnapshot = patch.saveRevision !== false;
    const nextVersion = shouldSnapshot ? Number(existing.version || 1) + 1 : Number(existing.version || 1);
    const actor = String(patch.actor ?? "human").trim().slice(0, 64) || "human";
    const revisionNote = String(patch.revisionNote ?? "").trim().slice(0, 200);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (shouldSnapshot) {
        this.#insertDocRevisionUnlocked(existing, { actor, note: revisionNote, createdAt: now });
      }
      this.db
        .prepare(
          `UPDATE documents
           SET title = ?, summary = ?, outline_json = ?, tags_json = ?, links_json = ?, notes = ?,
               file_path = ?, file_size = ?, file_mtime_ms = ?, enabled = ?, status = ?, version = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          title,
          summary,
          JSON.stringify(outline),
          JSON.stringify(tags),
          JSON.stringify(links),
          notes,
          filePath,
          fileSize,
          fileMtimeMs,
          enabled,
          status,
          nextVersion,
          now,
          existing.id,
        );

      if (patch.problems !== undefined) {
        const nextProblems = normalizeStringArray(patch.problems, { maxItems: 20, maxLen: 200 });
        this.db.prepare("DELETE FROM doc_problems WHERE doc_id = ?").run(existing.id);
        const ins = this.db.prepare(
          "INSERT INTO doc_problems (id, doc_id, kb_id, question, created_at) VALUES (?, ?, ?, ?, ?)",
        );
        for (const q of nextProblems) {
          ins.run(randomUUID(), existing.id, existing.kbId, q, now);
        }
      }

      if (patch.enabled !== undefined) {
        this.db
          .prepare("UPDATE segments SET enabled = ? WHERE doc_id = ?")
          .run(enabled, existing.id);
      }

      this.#rebuildDocFtsAndIndexSegment(existing.id);
      this.db
        .prepare("UPDATE knowledge_bases SET updated_at = ? WHERE id = ?")
        .run(now, existing.kbId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    await this.syncDocIndexMirror(existing.id, { skipCatalogMirror: patch.skipCatalogMirror === true });
    return this.getDocument(existing.id, { includeSegments: true });
  }

  async deleteDocumentIndex(docSelector, { skipCatalogMirror = false } = {}) {
    const existing = this.getDocument(docSelector);
    if (!existing) throw new Error("Document index not found");
    const kb = this.getKnowledgeBase(existing.kbId);
    const now = new Date().toISOString();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("DELETE FROM docs_fts WHERE doc_id = ?").run(existing.id);
      this.db.prepare("DELETE FROM segments_fts WHERE doc_id = ?").run(existing.id);
      this.db.prepare("UPDATE folder_sources SET moc_doc_id = '' WHERE moc_doc_id = ?").run(existing.id);
      this.db.prepare("DELETE FROM documents WHERE id = ?").run(existing.id);
      this.db
        .prepare("UPDATE knowledge_bases SET updated_at = ? WHERE id = ?")
        .run(now, existing.kbId);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    if (existing.vaultRelPath) {
      const abs = path.resolve(this.vaultDir, existing.vaultRelPath);
      if (abs.startsWith(this.vaultDir + path.sep)) {
        await unlink(abs).catch(() => {});
      }
    }
    if (kb && !kb.isStaging && this.mirrorIndexMarkdown) {
      const cardPath = path.join(this.indexesDir, kb.slug, `${existing.shortId}.index.md`);
      await unlink(cardPath).catch(() => {});
      if (!skipCatalogMirror) {
        await this.syncKbIndexMirror(kb.id).catch(() => {});
      }
    }
    return { deleted: existing };
  }

  #insertDocRevisionUnlocked(doc, { actor = "human", note = "", createdAt = new Date().toISOString() } = {}) {
    const snapshot = {
      title: doc.title,
      summary: doc.summary,
      outline: doc.outline,
      tags: doc.tags,
      problems: (doc.problems || []).map((p) => (typeof p === "string" ? p : p.question)),
      notes: doc.notes,
      filePath: doc.filePath,
      enabled: doc.enabled,
    };
    this.db
      .prepare(
        `INSERT INTO doc_revisions (id, doc_id, kb_id, version, snapshot_json, actor, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        randomUUID(),
        doc.id,
        doc.kbId,
        Number(doc.version || 1),
        JSON.stringify(snapshot),
        actor,
        note,
        createdAt,
      );
    // Keep only the latest MAX_REVISIONS_PER_DOC snapshots per document
    this.db
      .prepare(
        `DELETE FROM doc_revisions
         WHERE doc_id = ?
           AND id NOT IN (
             SELECT id FROM doc_revisions WHERE doc_id = ? ORDER BY version DESC, created_at DESC LIMIT ?
           )`,
      )
      .run(doc.id, doc.id, MAX_REVISIONS_PER_DOC);
  }

  listDocumentRevisions(docSelector) {
    const doc = this.getDocument(docSelector);
    if (!doc) throw new Error("Document index not found");
    return this.db
      .prepare(
        "SELECT * FROM doc_revisions WHERE doc_id = ? ORDER BY version DESC, created_at DESC LIMIT ?",
      )
      .all(doc.id, MAX_REVISIONS_PER_DOC)
      .map((r) => {
        let snapshot = {};
        try {
          snapshot = JSON.parse(r.snapshot_json || "{}");
        } catch {
          snapshot = {};
        }
        return {
          id: r.id,
          docId: r.doc_id,
          version: Number(r.version || 1),
          actor: r.actor || "human",
          note: r.note || "",
          createdAt: r.created_at,
          snapshot,
        };
      });
  }

  async restoreDocumentRevision(docSelector, revisionId, { actor = "human" } = {}) {
    const doc = this.getDocument(docSelector);
    if (!doc) throw new Error("Document index not found");
    const row = this.db
      .prepare("SELECT * FROM doc_revisions WHERE id = ? AND doc_id = ? LIMIT 1")
      .get(revisionId, doc.id);
    if (!row) throw new Error("Revision snapshot not found");
    const snap = JSON.parse(row.snapshot_json || "{}");
    return await this.updateDocumentIndex(doc.id, {
      title: snap.title ?? doc.title,
      summary: snap.summary ?? "",
      outline: snap.outline ?? [],
      tags: snap.tags ?? [],
      problems: snap.problems ?? [],
      notes: snap.notes ?? "",
      filePath: snap.filePath ?? doc.filePath,
      enabled: snap.enabled ?? doc.enabled,
      actor,
      revisionNote: `Restored from v${row.version}`,
    });
  }

  recordDocumentHits(docIds = []) {
    if (!Array.isArray(docIds) || !docIds.length) return;
    const now = new Date().toISOString();
    const stmt = this.db.prepare(
      "UPDATE documents SET hit_count = hit_count + 1, last_hit_at = ? WHERE id = ?",
    );
    const seen = new Set();
    for (const id of docIds) {
      if (!id || seen.has(id)) continue;
      seen.add(id);
      stmt.run(now, id);
    }
  }

  recordDocumentFeedback(docSelector, kind = "helpful", comment = "") {
    const existing = this.getDocument(docSelector);
    if (!existing) throw new Error("Document index not found");
    const col = kind === "outdated" ? "outdated_count" : "helpful_count";
    const now = new Date().toISOString();
    const cleanComment = String(comment ?? "").trim().slice(0, 300);
    if (cleanComment) {
      this.db
        .prepare(
          `UPDATE documents SET ${col} = ${col} + 1, last_feedback_note = ?, updated_at = ? WHERE id = ?`,
        )
        .run(`[${kind}] ${cleanComment}`, now, existing.id);
    } else {
      this.db
        .prepare(`UPDATE documents SET ${col} = ${col} + 1, updated_at = ? WHERE id = ?`)
        .run(now, existing.id);
    }
    return this.getDocument(existing.id);
  }

  /**
   * Discovers outgoing [[wikilinks]], incoming backlinks, and tag/topic related index cards
   * across visible knowledge bases (inspired by Basic Memory & zavora-ai/mcp-knowledge-base).
   */
  getRelatedDocuments(docSelector, { kbIds = null, limit = 6 } = {}) {
    const target = this.getDocument(docSelector);
    if (!target) throw new Error("Document index not found");

    const scopeKbIds = Array.isArray(kbIds) && kbIds.length ? kbIds : [target.kbId];
    const allDocs = [];
    for (const kbId of scopeKbIds) {
      for (const d of this.listDocuments(kbId, { includeDisabled: false })) {
        if (d.id !== target.id) allDocs.push(d);
      }
    }

    const kbNameMap = new Map(this.listKnowledgeBases().map((k) => [k.id, { name: k.name, slug: k.slug }]));
    const targetShort = target.shortId.toLowerCase();
    const targetTitle = target.title.trim().toLowerCase();
    const targetLinkKeys = new Set((target.links || []).map((l) => l.trim().toLowerCase()));
    const targetTags = new Set((target.tags || []).map((t) => t.trim().toLowerCase()));
    const targetWords = makeBigrams(
      `${target.title} ${(target.problems || []).map((p) => p.question).join(" ")}`,
    );

    const outgoing = [];
    const backlinks = [];
    const related = [];

    const toBrief = (d, extra) => ({
      docId: d.id,
      shortId: d.shortId,
      kbId: d.kbId,
      kbName: kbNameMap.get(d.kbId)?.name || "",
      kbSlug: kbNameMap.get(d.kbId)?.slug || "",
      title: d.title,
      ext: d.ext,
      sourceType: d.sourceType,
      tags: d.tags,
      summary: d.summary.slice(0, 140),
      ...extra,
    });

    for (const d of allDocs) {
      const dShort = d.shortId.toLowerCase();
      const dTitle = d.title.trim().toLowerCase();
      const dLinkKeys = new Set((d.links || []).map((l) => l.trim().toLowerCase()));

      const isOutgoing =
        targetLinkKeys.has(dShort) ||
        targetLinkKeys.has(dTitle) ||
        [...targetLinkKeys].some((lk) => lk.length >= 3 && dTitle.includes(lk));
      if (isOutgoing) {
        outgoing.push(toBrief(d, { relation: "wikilink" }));
      }

      const isBacklink =
        dLinkKeys.has(targetShort) ||
        dLinkKeys.has(targetTitle) ||
        [...dLinkKeys].some((lk) => lk.length >= 3 && targetTitle.includes(lk));
      if (isBacklink) {
        backlinks.push(toBrief(d, { relation: "backlink" }));
      }

      const sharedTags = (d.tags || []).filter((t) => targetTags.has(t.trim().toLowerCase()));
      let overlap = 0;
      if (targetWords.size > 0) {
        const dWords = makeBigrams(`${d.title} ${(d.problems || []).map((p) => p.question).join(" ")}`);
        let inter = 0;
        for (const w of dWords) if (targetWords.has(w)) inter += 1;
        overlap = dWords.size > 0 ? inter / Math.max(targetWords.size, dWords.size) : 0;
      }
      const score = sharedTags.length * 0.45 + overlap * 0.9 + (isOutgoing || isBacklink ? 0.4 : 0);
      if (score >= 0.25) {
        related.push(
          toBrief(d, {
            relation: sharedTags.length ? "shared_tags" : "topic_overlap",
            sharedTags,
            score: Number(Math.min(1, score).toFixed(3)),
          }),
        );
      }
    }

    related.sort((a, b) => b.score - a.score);
    return {
      docId: target.id,
      shortId: target.shortId,
      outgoing: outgoing.slice(0, limit),
      backlinks: backlinks.slice(0, limit),
      related: related.slice(0, limit),
    };
  }

  // -------------------- Knowledge Gap Detection (Self-Evolving Loop) --------------------

  recordSearchGap({ query, roomId = "", kbIds = [], bestScore = 0 } = {}) {
    const sample = String(query ?? "").trim().slice(0, 200);
    const norm = normalizeGapQuery(sample);
    if (!norm || norm.length < 2) return null;
    const now = new Date().toISOString();
    const cleanRoom = String(roomId ?? "").trim().toLowerCase();
    const cleanScore = Number.isFinite(Number(bestScore)) ? Number(Number(bestScore).toFixed(4)) : 0;
    const existing = this.db.prepare("SELECT * FROM search_gaps WHERE query_norm = ? LIMIT 1").get(norm);

    if (existing) {
      const nextStatus = existing.status === "dismissed" ? "dismissed" : "open";
      this.db
        .prepare(
          `UPDATE search_gaps
           SET sample_query = ?, room_id = COALESCE(NULLIF(?, ''), room_id), kb_ids_json = ?,
               miss_count = miss_count + 1, best_score = MAX(best_score, ?),
               status = ?, last_seen_at = ?
           WHERE id = ?`,
        )
        .run(
          sample,
          cleanRoom,
          JSON.stringify(kbIds.slice(0, 12)),
          cleanScore,
          nextStatus,
          now,
          existing.id,
        );
      return this.getSearchGap(existing.id);
    }

    const id = randomUUID();
    this.db
      .prepare(
        `INSERT INTO search_gaps
         (id, query_norm, sample_query, room_id, kb_ids_json, miss_count, best_score, status, first_seen_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, 1, ?, 'open', ?, ?)`,
      )
      .run(id, norm, sample, cleanRoom, JSON.stringify(kbIds.slice(0, 12)), cleanScore, now, now);

    // Cap stored gaps to MAX_SEARCH_GAPS
    this.db
      .prepare(
        `DELETE FROM search_gaps
         WHERE id NOT IN (SELECT id FROM search_gaps ORDER BY last_seen_at DESC LIMIT ?)`,
      )
      .run(MAX_SEARCH_GAPS);

    return this.getSearchGap(id);
  }

  #mapGapRow(r) {
    if (!r) return null;
    let kbIds = [];
    try {
      kbIds = JSON.parse(r.kb_ids_json || "[]");
    } catch {
      kbIds = [];
    }
    return {
      id: r.id,
      query: r.sample_query,
      queryNorm: r.query_norm,
      roomId: r.room_id || "",
      kbIds,
      missCount: Number(r.miss_count || 1),
      bestScore: Number(r.best_score || 0),
      status: r.status || "open",
      resolvedDocId: r.resolved_doc_id || null,
      firstSeenAt: r.first_seen_at,
      lastSeenAt: r.last_seen_at,
    };
  }

  getSearchGap(gapId) {
    const r = this.db.prepare("SELECT * FROM search_gaps WHERE id = ? LIMIT 1").get(gapId);
    return this.#mapGapRow(r);
  }

  listSearchGaps({ status = "open", roomId = null, limit = 30 } = {}) {
    const where = [];
    const args = [];
    if (status && status !== "all") {
      where.push("status = ?");
      args.push(status);
    }
    if (roomId) {
      where.push("(room_id = ? OR room_id = '')");
      args.push(String(roomId).trim().toLowerCase());
    }
    const maxRows = Math.max(1, Math.min(100, Number(limit) || 30));
    const sql = `SELECT * FROM search_gaps ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
                 ORDER BY miss_count DESC, last_seen_at DESC LIMIT ?`;
    return this.db
      .prepare(sql)
      .all(...args, maxRows)
      .map((r) => this.#mapGapRow(r));
  }

  updateSearchGapStatus(gapId, { status = "resolved", resolvedDocId = null } = {}) {
    const existing = this.getSearchGap(gapId);
    if (!existing) throw new Error("Search gap not found");
    const nextStatus = ["open", "resolved", "dismissed"].includes(status) ? status : "resolved";
    this.db
      .prepare("UPDATE search_gaps SET status = ?, resolved_doc_id = ? WHERE id = ?")
      .run(nextStatus, resolvedDocId || existing.resolvedDocId, existing.id);
    return this.getSearchGap(existing.id);
  }

  clearSearchGaps({ status = null } = {}) {
    if (status && status !== "all") {
      this.db.prepare("DELETE FROM search_gaps WHERE status = ?").run(status);
    } else {
      this.db.prepare("DELETE FROM search_gaps").run();
    }
    return { ok: true };
  }

  // -------------------- Portable KB Export / Import (No Secrets) --------------------

  exportKnowledgeBaseJson(kbIdOrSlug) {
    const kb = this.getKnowledgeBase(kbIdOrSlug);
    if (!kb) throw new Error("Knowledge base not found");
    const docs = this.listDocuments(kb.id, { includeDisabled: true });
    return {
      format: "codexhost-external-brain-kb-v1",
      exportedAt: new Date().toISOString(),
      knowledgeBase: {
        name: kb.name,
        slug: kb.slug,
        description: kb.description,
        agentContext: kb.agentContext,
        keywordWeight: kb.keywordWeight,
        defaultMinScore: kb.defaultMinScore,
        scope: kb.scope,
        allowAgentWrite: kb.allowAgentWrite,
        retrievalMode: kb.retrievalMode,
      },
      documents: docs.map((d) => ({
        title: d.title,
        sourceType: d.sourceType === "vault_file" ? "file_ref" : d.sourceType,
        filePath: d.filePath,
        ext: d.ext,
        parseMode: d.parseMode,
        summary: d.summary,
        outline: d.outline,
        tags: d.tags,
        problems: (d.problems || []).map((p) => p.question),
        notes: d.notes,
        enabled: d.enabled,
      })),
    };
  }

  async importKnowledgeBaseJson({ kbId = null, payload, dedupe = true } = {}) {
    const data = typeof payload === "string" ? JSON.parse(payload) : payload;
    if (!data || typeof data !== "object" || !Array.isArray(data.documents)) {
      throw new Error("Invalid External Brain export JSON (missing documents array)");
    }
    let targetKb = kbId ? this.getKnowledgeBase(kbId) : null;
    if (!targetKb) {
      const meta = data.knowledgeBase || {};
      targetKb = await this.createKnowledgeBase({
        name: meta.name ? `${meta.name} (Imported)` : "Imported Knowledge Base",
        description: meta.description || "",
        agentContext: meta.agentContext || "",
        keywordWeight: meta.keywordWeight,
        defaultMinScore: meta.defaultMinScore,
        scope: meta.scope === "global" ? "shared" : meta.scope || "shared",
        allowAgentWrite: meta.allowAgentWrite !== false,
        retrievalMode: meta.retrievalMode || "auto",
      });
    }

    const imported = [];
    const skipped = [];
    for (const item of data.documents.slice(0, 500)) {
      if (!item || typeof item !== "object") continue;
      if (dedupe) {
        const dupes = this.findPotentialDuplicates({
          kbId: targetKb.id,
          title: item.title || "",
          filePath: item.filePath || "",
          threshold: 0.92,
        });
        if (dupes.length > 0) {
          skipped.push({ title: item.title || item.filePath || "untitled", reason: dupes[0].reason });
          continue;
        }
      }
      const created = await this.createDocumentIndex({
        kbId: targetKb.id,
        title: item.title,
        sourceType: item.sourceType || (item.filePath ? "file_ref" : "note"),
        filePath: item.filePath || "",
        ext: item.ext || "",
        summary: item.summary || "",
        outline: item.outline || [],
        tags: item.tags || [],
        problems: item.problems || [],
        notes: item.notes || "",
        enabled: item.enabled !== false,
        createdBy: "import",
        autoExtractOutline: false,
        skipCatalogMirror: true,
      });
      imported.push({ docId: created.id, shortId: created.shortId, title: created.title });
    }
    if (imported.length > 0) {
      await this.syncKbIndexMirror(targetKb.id).catch(() => {});
    }
    return {
      kbId: targetKb.id,
      kbName: targetKb.name,
      importedCount: imported.length,
      skippedCount: skipped.length,
      imported,
      skipped,
    };
  }

  /**
   * Builds or rebuilds Markdown/text semantic chunks for a document (MaxKB-style).
   * Never parses PDFs or binary files automatically.
   */
  async buildTextChunksForDocument(
    docSelector,
    { maxChunkChars = 900, overlapChars = 120, customText = null } = {},
  ) {
    const doc = this.getDocument(docSelector);
    if (!doc) throw new Error("Document index not found");

    let text = typeof customText === "string" ? customText : "";
    if (!text) {
      if (doc.sourceType === "note") {
        text = doc.notes || doc.summary;
      } else if (
        (doc.sourceType === "file_ref" || doc.sourceType === "vault_file") &&
        doc.filePath &&
        isPlainTextExtension(doc.ext)
      ) {
        const info = await stat(doc.filePath);
        if (info.size > MAX_TEXT_READ_BYTES) {
          throw new Error("Text file exceeds 2 MiB chunking limit");
        }
        text = await readFile(doc.filePath, "utf8");
      } else {
        throw new Error(
          `Document '${doc.title}' (${doc.ext || doc.sourceType}) is in zero-parse external-brain mode. Only plain text / Markdown / notes or session-extracted text can be chunked.`,
        );
      }
    }

    const chunks = splitTextIntoSegments(text, { maxChunkChars, overlapChars });
    const now = new Date().toISOString();

    this.db.exec("BEGIN IMMEDIATE");
    try {
      const oldChunkIds = this.db
        .prepare("SELECT id FROM segments WHERE doc_id = ? AND kind = 'chunk'")
        .all(doc.id)
        .map((r) => r.id);
      for (const cid of oldChunkIds) {
        this.db.prepare("DELETE FROM segments_fts WHERE segment_id = ?").run(cid);
      }
      this.db.prepare("DELETE FROM segments WHERE doc_id = ? AND kind = 'chunk'").run(doc.id);

      const insSeg = this.db.prepare(
        `INSERT INTO segments (id, doc_id, kb_id, kind, seq, heading, content, page_hint, char_count, enabled, updated_at)
         VALUES (?, ?, ?, 'chunk', ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insFts = this.db.prepare(
        "INSERT INTO segments_fts (segment_id, doc_id, kb_id, heading, content) VALUES (?, ?, ?, ?, ?)",
      );

      for (const ch of chunks) {
        const segId = randomUUID();
        insSeg.run(
          segId,
          doc.id,
          doc.kbId,
          ch.seq,
          ch.heading,
          ch.content,
          ch.pageHint,
          ch.content.length,
          doc.enabled ? 1 : 0,
          now,
        );
        insFts.run(segId, doc.id, doc.kbId, ch.heading, ch.content);
      }

      this.db
        .prepare("UPDATE documents SET parse_mode = 'parsed_chunks', updated_at = ? WHERE id = ?")
        .run(now, doc.id);
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    await this.syncDocIndexMirror(doc.id);
    return this.getDocument(doc.id, { includeSegments: true });
  }

  /**
   * Checks local filesystem health of referenced documents (missing / stale / ok).
   */
  async checkDocumentsHealth(kbIdOrSlug = null) {
    const docs = this.listDocuments(kbIdOrSlug);
    const changes = [];
    for (const doc of docs) {
      if (doc.sourceType !== "file_ref" && doc.sourceType !== "vault_file" && doc.sourceType !== "dir_ref") {
        continue;
      }
      if (!doc.filePath) continue;
      let nextStatus = doc.status;
      try {
        const info = await stat(doc.filePath);
        const changed =
          doc.sourceType !== "dir_ref" &&
          doc.fileMtimeMs > 0 &&
          (Math.abs(Number(info.mtimeMs) - doc.fileMtimeMs) > 1000 ||
            Number(info.size) !== doc.fileSize);
        if (changed) {
          nextStatus = "stale";
        } else if (doc.status === "missing") {
          nextStatus = doc.embeddedSegmentCount > 0 ? "embedded" : "index_only";
        }
      } catch {
        nextStatus = "missing";
      }
      if (nextStatus !== doc.status) {
        this.db
          .prepare("UPDATE documents SET status = ?, updated_at = ? WHERE id = ?")
          .run(nextStatus, new Date().toISOString(), doc.id);
        changes.push({ docId: doc.id, shortId: doc.shortId, from: doc.status, to: nextStatus });
      }
    }
    return { checked: docs.length, changes };
  }

  /**
   * Safely reads a bounded plain-text excerpt from an indexed document.
   * Rejects arbitrary paths and never forces parsing on PDFs/binaries.
   */
  async readDocumentExcerpt(docSelector, { heading = "", startLine = 1, maxLines = 120, maxChars = 12_000 } = {}) {
    const doc = this.getDocument(docSelector);
    if (!doc) throw new Error("Document index not found");

    if (doc.sourceType === "note") {
      const slice = slicePlainTextExcerpt(doc.notes || doc.summary, {
        heading,
        startLine,
        maxLines,
        maxChars,
      });
      return {
        docId: doc.id,
        shortId: doc.shortId,
        title: doc.title,
        readableAsText: true,
        sourceType: doc.sourceType,
        filePath: doc.filePath,
        ...slice,
      };
    }

    if (doc.sourceType === "url" || doc.sourceType === "dir_ref") {
      return {
        docId: doc.id,
        shortId: doc.shortId,
        title: doc.title,
        readableAsText: false,
        sourceType: doc.sourceType,
        filePath: doc.filePath,
        outline: doc.outline,
        hint:
          doc.sourceType === "dir_ref"
            ? `This index points to a local directory (${doc.filePath}). Inspect files directly inside that directory.`
            : `This index points to a URL (${doc.filePath}). Fetch or open the URL directly if needed.`,
      };
    }

    if (!isPlainTextExtension(doc.ext)) {
      return {
        docId: doc.id,
        shortId: doc.shortId,
        title: doc.title,
        readableAsText: false,
        sourceType: doc.sourceType,
        parseMode: doc.parseMode,
        ext: doc.ext,
        filePath: doc.filePath,
        outline: doc.outline,
        summary: doc.summary,
        hint: `This ${doc.ext || "binary"} document is stored in Zero-Parse External Brain mode. Use your native PDF/file reading tool directly on '${doc.filePath}' using the outline/page hints.`,
      };
    }

    if (!doc.filePath) {
      throw new Error("Document has no filePath");
    }
    const info = await stat(doc.filePath);
    if (!info.isFile()) {
      throw new Error("Indexed path is not a regular file");
    }
    if (info.size > MAX_TEXT_READ_BYTES) {
      throw new Error("Text file exceeds 2 MiB MCP read limit; open filePath directly with local file tools");
    }
    const content = await readFile(doc.filePath, "utf8");
    const slice = slicePlainTextExcerpt(content, { heading, startLine, maxLines, maxChars });
    return {
      docId: doc.id,
      shortId: doc.shortId,
      title: doc.title,
      readableAsText: true,
      sourceType: doc.sourceType,
      ext: doc.ext,
      filePath: doc.filePath,
      ...slice,
    };
  }

  // -------------------- Index Markdown Mirrors --------------------

  async syncDocIndexMirror(docId, { skipCatalogMirror = false } = {}) {
    if (!this.mirrorIndexMarkdown) return null;
    const doc = this.getDocument(docId);
    if (!doc) return null;
    const kb = this.getKnowledgeBase(doc.kbId);
    if (!kb || kb.isStaging) return null;
    const kbDir = path.join(this.indexesDir, kb.slug);
    const cardPath = path.join(kbDir, `${doc.shortId}.index.md`);
    await atomicWriteText(cardPath, renderDocIndexMarkdown(kb, doc));
    if (!skipCatalogMirror) {
      await this.syncKbIndexMirror(kb.id);
    }
    return cardPath;
  }

  async syncKbIndexMirror(kbId) {
    if (!this.mirrorIndexMarkdown) return null;
    const kb = this.getKnowledgeBase(kbId);
    if (!kb || kb.isStaging) return null;
    const docs = this.listDocuments(kb.id);
    const kbDir = path.join(this.indexesDir, kb.slug);
    const indexPath = path.join(kbDir, "INDEX.md");
    await atomicWriteText(indexPath, renderKbCatalogMarkdown(kb, docs));
    return indexPath;
  }

  getDocIndexMarkdownPreview(docSelector) {
    const doc = this.getDocument(docSelector);
    if (!doc) throw new Error("Document index not found");
    const kb = this.getKnowledgeBase(doc.kbId);
    return {
      filePath: kb ? path.join(this.indexesDir, kb.slug, `${doc.shortId}.index.md`) : "",
      markdown: kb ? renderDocIndexMarkdown(kb, doc) : "",
    };
  }

  // -------------------- Embeddings Persistence --------------------

  saveSegmentEmbedding({ segmentId, kbId, docId, modelFingerprint, vector }) {
    const arr = vector instanceof Float32Array ? vector : Float32Array.from(vector);
    if (!arr.length) throw new Error("Empty embedding vector");
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO segment_embeddings (segment_id, kb_id, doc_id, model_fingerprint, dim, vector, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(segment_id, model_fingerprint) DO UPDATE SET
           dim = excluded.dim,
           vector = excluded.vector,
           updated_at = excluded.updated_at`,
      )
      .run(segmentId, kbId, docId, modelFingerprint, arr.length, float32ToBuffer(arr), now);
  }

  markDocumentEmbeddedStatus(docId, modelFingerprint) {
    const segTotal = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM segments WHERE doc_id = ? AND enabled = 1")
      .get(docId)?.cnt;
    const embTotal = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM segment_embeddings WHERE doc_id = ? AND model_fingerprint = ?",
      )
      .get(docId, modelFingerprint)?.cnt;
    const nextStatus = embTotal > 0 ? "embedded" : "index_only";
    this.db
      .prepare("UPDATE documents SET status = ?, updated_at = ? WHERE id = ?")
      .run(nextStatus, new Date().toISOString(), docId);
    return { segTotal: Number(segTotal || 0), embTotal: Number(embTotal || 0), status: nextStatus };
  }

  loadEmbeddingsForKbs(kbIds, modelFingerprint) {
    if (!kbIds.length || !modelFingerprint) return [];
    const placeholders = kbIds.map(() => "?").join(", ");
    const rows = this.db
      .prepare(
        `SELECT se.segment_id, se.doc_id, se.kb_id, se.dim, se.vector,
                s.kind, s.heading, s.content, s.page_hint, s.enabled AS seg_enabled,
                d.enabled AS doc_enabled
         FROM segment_embeddings se
         JOIN segments s ON s.id = se.segment_id
         JOIN documents d ON d.id = se.doc_id
         WHERE se.kb_id IN (${placeholders})
           AND se.model_fingerprint = ?
           AND s.enabled = 1
           AND d.enabled = 1`,
      )
      .all(...kbIds, modelFingerprint);
    return rows.map((r) => ({
      segmentId: r.segment_id,
      docId: r.doc_id,
      kbId: r.kb_id,
      dim: Number(r.dim || 0),
      vector: bufferToFloat32(r.vector),
      kind: r.kind,
      heading: r.heading,
      content: r.content,
      pageHint: r.page_hint,
    }));
  }

  // -------------------- Model Profiles (Optional Embedding / Rerank) --------------------

  #mapModelRow(row, { includeSecret = false } = {}) {
    if (!row) return null;
    const base = {
      id: row.id,
      kind: row.kind,
      name: row.name,
      provider: row.provider,
      baseUrl: row.base_url,
      hasApiKey: Boolean(row.api_key),
      apiKeyMasked: maskApiKey(row.api_key),
      modelName: row.model_name,
      dim: Number(row.dim || 0),
      isDefault: row.is_default === 1,
      enabled: row.enabled === 1,
      lastTestOk: row.last_test_ok === null ? null : row.last_test_ok === 1,
      lastTestMsg: row.last_test_msg || "",
      fingerprint: computeModelFingerprint({
        provider: row.provider,
        baseUrl: row.base_url,
        modelName: row.model_name,
      }),
      updatedAt: row.updated_at,
    };
    if (includeSecret) base.apiKey = row.api_key || "";
    return base;
  }

  listModelProfiles({ kind = null, includeSecret = false } = {}) {
    const rows = kind
      ? this.db
          .prepare("SELECT * FROM model_profiles WHERE kind = ? ORDER BY is_default DESC, updated_at DESC")
          .all(kind)
      : this.db
          .prepare("SELECT * FROM model_profiles ORDER BY kind ASC, is_default DESC, updated_at DESC")
          .all();
    return rows.map((r) => this.#mapModelRow(r, { includeSecret }));
  }

  getModelProfile(id, { includeSecret = false } = {}) {
    if (!id) return null;
    const row = this.db.prepare("SELECT * FROM model_profiles WHERE id = ? LIMIT 1").get(id);
    return this.#mapModelRow(row, { includeSecret });
  }

  getDefaultModelProfile(kind, { includeSecret = false } = {}) {
    const row = this.db
      .prepare(
        `SELECT * FROM model_profiles
         WHERE kind = ? AND enabled = 1
         ORDER BY is_default DESC, updated_at DESC
         LIMIT 1`,
      )
      .get(kind);
    return this.#mapModelRow(row, { includeSecret });
  }

  upsertModelProfile(input = {}) {
    const kind = input.kind === "rerank" ? "rerank" : "embedding";
    const existing = input.id ? this.getModelProfile(input.id, { includeSecret: true }) : null;
    const id = existing ? existing.id : randomUUID();
    const name = String(input.name ?? existing?.name ?? "").trim().slice(0, 80);
    const provider = String(input.provider ?? existing?.provider ?? "openai-compatible").trim().slice(0, 48);
    const baseUrl = String(input.baseUrl ?? existing?.baseUrl ?? "").trim().replace(/\/+$/u, "");
    const modelName = String(input.modelName ?? existing?.modelName ?? "").trim().slice(0, 120);
    if (!name || !baseUrl || !modelName) {
      throw new Error("Model name, baseUrl, and modelName are required");
    }
    const apiKey =
      input.apiKey !== undefined
        ? String(input.apiKey).trim()
        : existing?.apiKey ?? "";
    const dim = Number.isInteger(Number(input.dim)) && Number(input.dim) >= 0
      ? Number(input.dim)
      : existing?.dim ?? 0;
    const enabled = input.enabled !== undefined ? (input.enabled ? 1 : 0) : existing ? (existing.enabled ? 1 : 0) : 1;

    // Make first enabled profile of a kind default automatically
    const hasExistingDefault = Boolean(
      this.db
        .prepare("SELECT 1 FROM model_profiles WHERE kind = ? AND is_default = 1 AND id != ?")
        .get(kind, id),
    );
    const isDefault =
      input.isDefault === true || (!hasExistingDefault && enabled === 1) ? 1 : input.isDefault === false ? 0 : existing?.isDefault ? 1 : 0;

    const now = new Date().toISOString();
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (isDefault === 1) {
        this.db.prepare("UPDATE model_profiles SET is_default = 0 WHERE kind = ?").run(kind);
      }
      if (existing) {
        this.db
          .prepare(
            `UPDATE model_profiles
             SET name = ?, provider = ?, base_url = ?, api_key = ?, model_name = ?,
                 dim = ?, is_default = ?, enabled = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(name, provider, baseUrl, apiKey, modelName, dim, isDefault, enabled, now, id);
      } else {
        this.db
          .prepare(
            `INSERT INTO model_profiles
             (id, kind, name, provider, base_url, api_key, model_name, dim, is_default, enabled, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(id, kind, name, provider, baseUrl, apiKey, modelName, dim, isDefault, enabled, now);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }
    return this.getModelProfile(id);
  }

  updateModelTestResult(id, { ok, message = "", dim = null } = {}) {
    const existing = this.getModelProfile(id);
    if (!existing) return null;
    const nextDim = Number.isInteger(dim) && dim > 0 ? dim : existing.dim;
    this.db
      .prepare(
        `UPDATE model_profiles
         SET last_test_ok = ?, last_test_msg = ?, dim = ?, updated_at = ?
         WHERE id = ?`,
      )
      .run(ok ? 1 : 0, String(message).slice(0, 300), nextDim, new Date().toISOString(), id);
    return this.getModelProfile(id);
  }

  deleteModelProfile(id) {
    const existing = this.getModelProfile(id);
    if (!existing) throw new Error("Model profile not found");
    this.db.prepare("DELETE FROM model_profiles WHERE id = ?").run(id);
    return { deleted: existing };
  }

  // -------------------- Folder Sources & Archive Bulk Import --------------------

  #mapFolderSourceRow(row) {
    if (!row) return null;
    let tags = [];
    try {
      tags = JSON.parse(row.tags_json || "[]");
    } catch {
      tags = [];
    }
    const docCountRow = this.db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM documents WHERE folder_source_id = ? AND id != ?",
      )
      .get(row.id, row.moc_doc_id || "");
    const mocShortRow = row.moc_doc_id
      ? this.db.prepare("SELECT short_id FROM documents WHERE id = ? LIMIT 1").get(row.moc_doc_id)
      : null;
    return {
      id: row.id,
      kbId: row.kb_id,
      kind: row.kind || "local_dir",
      name: row.name,
      rootPath: row.root_path,
      mocDocId: mocShortRow ? row.moc_doc_id : "",
      mocShortId: mocShortRow?.short_id || "",
      includeCode: row.include_code === 1,
      autoMoc: row.auto_moc === 1,
      tags,
      fileCount: Number(docCountRow?.cnt ?? row.file_count ?? 0),
      lastSyncedAt: row.last_synced_at || "",
      lastSyncSummary: row.last_sync_summary || "",
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  listFolderSources(kbIdOrSlug = null) {
    if (kbIdOrSlug) {
      const kb = this.getKnowledgeBase(kbIdOrSlug);
      if (!kb) return [];
      return this.db
        .prepare("SELECT * FROM folder_sources WHERE kb_id = ? ORDER BY updated_at DESC")
        .all(kb.id)
        .map((r) => this.#mapFolderSourceRow(r));
    }
    return this.db
      .prepare("SELECT * FROM folder_sources ORDER BY updated_at DESC")
      .all()
      .map((r) => this.#mapFolderSourceRow(r));
  }

  getFolderSource(sourceId) {
    if (!sourceId) return null;
    const row = this.db
      .prepare("SELECT * FROM folder_sources WHERE id = ? LIMIT 1")
      .get(String(sourceId).trim());
    return this.#mapFolderSourceRow(row);
  }

  listDocumentsByFolderSource(sourceId, { excludeMoc = true } = {}) {
    const src = this.getFolderSource(sourceId);
    if (!src) return [];
    const rows = excludeMoc && src.mocDocId
      ? this.db
          .prepare(
            "SELECT * FROM documents WHERE folder_source_id = ? AND id != ? ORDER BY rel_path ASC, title ASC",
          )
          .all(src.id, src.mocDocId)
      : this.db
          .prepare("SELECT * FROM documents WHERE folder_source_id = ? ORDER BY rel_path ASC, title ASC")
          .all(src.id);
    return this.#mapDocRowsBatch(rows);
  }

  async deleteFolderSource(sourceId, { deleteDocs = false } = {}) {
    const src = this.getFolderSource(sourceId);
    if (!src) throw new Error("Folder source not found");
    let removedDocCount = 0;
    if (deleteDocs) {
      const docs = this.listDocumentsByFolderSource(src.id, { excludeMoc: false });
      for (const d of docs) {
        await this.deleteDocumentIndex(d.id, { skipCatalogMirror: true }).catch(() => {});
        removedDocCount += 1;
      }
      if (removedDocCount > 0) {
        await this.syncKbIndexMirror(src.kbId).catch(() => {});
      }
      if (src.kind !== "local_dir" && src.rootPath && src.rootPath.startsWith(this.vaultDir + path.sep)) {
        await rm(src.rootPath, { recursive: true, force: true }).catch(() => {});
      }
    } else {
      this.db
        .prepare("UPDATE documents SET folder_source_id = '' WHERE folder_source_id = ?")
        .run(src.id);
    }
    this.db.prepare("DELETE FROM folder_sources WHERE id = ?").run(src.id);
    return { deleted: src, removedDocCount };
  }

  async previewLocalFolder({ dirPath, includeCode = false, maxFiles = 500 } = {}) {
    const expanded = expandHomePath(dirPath);
    if (!expanded) throw new Error("Directory path is required");
    const scanned = await scanLocalDirectory(expanded, { includeCode, maxFiles });
    return {
      ...scanned,
      files: scanned.files.map((f) => ({
        relPath: f.relPath,
        fileName: f.fileName,
        ext: f.ext,
        size: f.size,
        mtimeMs: f.mtimeMs,
        isPlainText: isPlainTextExtension(f.ext),
      })),
    };
  }

  async #upsertFolderMocCard({ source, kbId, actor = "human" }) {
    if (!source.autoMoc) return source.mocDocId || "";
    const childDocs = this.listDocumentsByFolderSource(source.id, { excludeMoc: true }).filter(
      (d) => d.status !== "missing",
    );
    const mocPayload = buildFolderMocPayload({
      sourceName: source.name,
      kind: source.kind,
      rootPath: source.rootPath,
      docs: childDocs,
      extraTags: source.tags,
    });
    const existingMoc = source.mocDocId ? this.getDocument(source.mocDocId) : null;
    if (existingMoc) {
      const updated = await this.updateDocumentIndex(existingMoc.id, {
        title: mocPayload.title,
        summary: mocPayload.summary,
        outline: mocPayload.outline,
        problems: mocPayload.problems,
        tags: mocPayload.tags,
        notes: mocPayload.notes,
        filePath: mocPayload.filePath,
        actor,
        revisionNote: `Synced folder MOC (${childDocs.length} files)`,
        skipCatalogMirror: true,
      });
      return updated.id;
    }
    const created = await this.createDocumentIndex({
      kbId,
      ...mocPayload,
      folderSourceId: source.id,
      relPath: "",
      createdBy: actor,
      autoExtractOutline: false,
      skipCatalogMirror: true,
    });
    this.db
      .prepare("UPDATE folder_sources SET moc_doc_id = ?, updated_at = ? WHERE id = ?")
      .run(created.id, new Date().toISOString(), source.id);
    return created.id;
  }

  /**
   * Mounts or incrementally syncs a local directory into a knowledge base without copying source files.
   */
  async importLocalFolder({
    kbId,
    dirPath,
    name = "",
    includeCode = false,
    autoMoc = true,
    tags = [],
    selectedRelPaths = null,
    existingSourceId = "",
    actor = "human",
  } = {}) {
    const kb = this.getKnowledgeBase(kbId);
    if (!kb) throw new Error("Knowledge base not found");
    const expanded = expandHomePath(dirPath);
    if (!expanded) throw new Error("Directory path is required");
    const rootAbs = path.resolve(expanded);
    const scanned = await scanLocalDirectory(rootAbs, { includeCode });

    const normTags = normalizeStringArray(tags, { maxItems: 12, maxLen: 40 });
    const existingRow = existingSourceId
      ? this.db.prepare("SELECT * FROM folder_sources WHERE id = ?").get(existingSourceId)
      : this.db
          .prepare("SELECT * FROM folder_sources WHERE kb_id = ? AND kind = 'local_dir' AND root_path = ?")
          .get(kb.id, rootAbs);

    const now = new Date().toISOString();
    const sourceId = existingRow ? existingRow.id : randomUUID();
    const sourceName =
      String(name || "").trim().slice(0, 120) ||
      existingRow?.name ||
      scanned.folderName ||
      "Folder";

    if (!existingRow) {
      this.db
        .prepare(
          `INSERT INTO folder_sources
           (id, kb_id, kind, name, root_path, moc_doc_id, include_code, auto_moc, tags_json, file_count, last_synced_at, last_sync_summary, created_at, updated_at)
           VALUES (?, ?, 'local_dir', ?, ?, '', ?, ?, ?, 0, ?, '', ?, ?)`,
        )
        .run(
          sourceId,
          kb.id,
          sourceName,
          rootAbs,
          includeCode ? 1 : 0,
          autoMoc ? 1 : 0,
          JSON.stringify(normTags),
          now,
          now,
          now,
        );
    } else {
      this.db
        .prepare(
          `UPDATE folder_sources
           SET name = ?, include_code = ?, auto_moc = ?, tags_json = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          sourceName,
          includeCode ? 1 : 0,
          autoMoc ? 1 : 0,
          JSON.stringify(normTags.length ? normTags : JSON.parse(existingRow.tags_json || "[]")),
          now,
          sourceId,
        );
    }

    const selectedSet = Array.isArray(selectedRelPaths) && selectedRelPaths.length > 0
      ? new Set(selectedRelPaths.map((p) => String(p)))
      : null;
    const targetFiles = selectedSet
      ? scanned.files.filter((f) => selectedSet.has(f.relPath))
      : scanned.files;

    const existingDocs = this.listDocumentsByFolderSource(sourceId, { excludeMoc: true });
    const byRel = new Map(existingDocs.map((d) => [d.relPath || path.relative(rootAbs, d.filePath), d]));
    const byAbsPath = new Map(
      this.listDocuments(kb.id, { includeDisabled: true })
        .filter((d) => d.filePath)
        .map((d) => [d.filePath, d]),
    );
    const effectiveTags = normTags.length ? normTags : JSON.parse(existingRow?.tags_json || "[]");

    // Pre-flight capacity check to avoid partial bulk imports hitting MAX_DOCS_PER_KB mid-loop
    const newFilesCount = targetFiles.filter(
      (f) => !byRel.has(f.relPath) && !byAbsPath.has(f.filePath),
    ).length;
    const needsNewMoc = autoMoc && !existingRow?.moc_doc_id ? 1 : 0;
    this.#assertKbCapacity(kb.id, newFilesCount + needsNewMoc);

    let createdCount = 0;
    let updatedCount = 0;
    let skippedCount = 0;
    let missingCount = 0;
    const createdDocIds = [];
    const seenRel = new Set();

    for (const f of targetFiles) {
      seenRel.add(f.relPath);
      const existingDoc = byRel.get(f.relPath) || byAbsPath.get(f.filePath);
      if (existingDoc) {
        const mtimeChanged = Math.abs((existingDoc.fileMtimeMs || 0) - f.mtimeMs) > 2000;
        const sizeChanged = (existingDoc.fileSize || 0) !== f.size;
        const contentChanged = mtimeChanged || sizeChanged;
        const needsLink = existingDoc.folderSourceId !== sourceId || existingDoc.relPath !== f.relPath;
        if (needsLink) {
          this.db
            .prepare("UPDATE documents SET folder_source_id = ?, rel_path = ? WHERE id = ?")
            .run(sourceId, f.relPath, existingDoc.id);
        }
        if (contentChanged || existingDoc.status === "missing" || existingDoc.status === "stale") {
          const nextStatus =
            contentChanged && existingDoc.embeddedSegmentCount > 0
              ? "stale"
              : existingDoc.embeddedSegmentCount > 0
                ? "embedded"
                : "index_only";
          const patch = {
            refreshFileStat: true,
            status: nextStatus,
            actor,
            revisionNote: `Folder sync refreshed ${f.relPath}`,
            skipCatalogMirror: true,
          };
          if (isPlainTextExtension(f.ext) && f.size <= MAX_TEXT_READ_BYTES) {
            try {
              const inspected = await this.inspectLocalPath(f.filePath, { extractOutline: true });
              if (inspected.outline?.length) patch.outline = inspected.outline;
              if (!existingDoc.summary && inspected.summaryHint) patch.summary = inspected.summaryHint;
            } catch {
              // ignore outline refresh error
            }
          }
          await this.updateDocumentIndex(existingDoc.id, patch);
          if (
            contentChanged &&
            existingDoc.parseMode === "parsed_chunks" &&
            isPlainTextExtension(f.ext) &&
            f.size <= MAX_TEXT_READ_BYTES
          ) {
            await this.buildTextChunksForDocument(existingDoc.id).catch(() => {});
          }
          updatedCount += 1;
        } else {
          skippedCount += 1;
        }
        continue;
      }

      const fileTags = deriveFolderTags(f.relPath, effectiveTags, f.ext);
      const isText = isPlainTextExtension(f.ext);
      const defaultSummary = isText
        ? ""
        : `来自目录「${sourceName}」的 ${f.ext.replace(/^\./u, "").toUpperCase()} 原件（${f.relPath}），零解析索引，群聊 Agent 可按 filePath 直接查阅。`;
      const doc = await this.createDocumentIndex({
        kbId: kb.id,
        sourceType: "file_ref",
        filePath: f.filePath,
        summary: defaultSummary,
        tags: fileTags,
        folderSourceId: sourceId,
        relPath: f.relPath,
        createdBy: actor,
        autoExtractOutline: true,
        skipCatalogMirror: true,
      });
      createdDocIds.push(doc.id);
      createdCount += 1;
    }

    // Mark vanished files as missing (only when scanning entire folder without partial selection)
    if (!selectedSet) {
      for (const d of existingDocs) {
        const key = d.relPath || path.relative(rootAbs, d.filePath);
        if (!seenRel.has(key) && d.status !== "missing") {
          await this.updateDocumentIndex(d.id, {
            status: "missing",
            saveRevision: false,
            actor,
            skipCatalogMirror: true,
          });
          missingCount += 1;
        }
      }
    }

    const summaryText = `+${createdCount} 新增 · ${updatedCount} 更新 · ${skippedCount} 未变更${missingCount ? ` · ${missingCount} 缺失` : ""}`;
    const updatedAt = new Date().toISOString();
    this.db
      .prepare(
        "UPDATE folder_sources SET file_count = ?, last_synced_at = ?, last_sync_summary = ?, updated_at = ? WHERE id = ?",
      )
      .run(targetFiles.length, updatedAt, summaryText, updatedAt, sourceId);

    const freshSource = this.getFolderSource(sourceId);
    const mocDocId = await this.#upsertFolderMocCard({ source: freshSource, kbId: kb.id, actor });
    if (createdCount > 0 || updatedCount > 0 || missingCount > 0 || mocDocId) {
      await this.syncKbIndexMirror(kb.id).catch(() => {});
    }
    const finalSource = this.getFolderSource(sourceId);
    const pdfPaths = targetFiles.filter((f) => f.ext === ".pdf").map((f) => f.filePath);

    return {
      source: finalSource,
      mocDocId,
      createdCount,
      updatedCount,
      skippedCount,
      missingCount,
      ignoredCount: scanned.ignoredCount,
      createdDocIds,
      pdfPaths,
      summary: summaryText,
    };
  }

  async syncFolderSource(sourceId, { actor = "human" } = {}) {
    const src = this.getFolderSource(sourceId);
    if (!src) throw new Error("Folder source not found");
    if (src.kind !== "local_dir") {
      throw new Error("Only mounted local folders support incremental sync");
    }
    return await this.importLocalFolder({
      kbId: src.kbId,
      dirPath: src.rootPath,
      name: src.name,
      includeCode: src.includeCode,
      autoMoc: src.autoMoc,
      tags: src.tags,
      existingSourceId: src.id,
      actor,
    });
  }

  previewArchiveUpload({ fileName, base64Data, includeCode = false } = {}) {
    if (!base64Data || typeof base64Data !== "string") {
      throw new Error("Archive base64Data is required");
    }
    const cleaned = base64Data.includes(",") ? base64Data.slice(base64Data.indexOf(",") + 1) : base64Data;
    const buf = Buffer.from(cleaned, "base64");
    if (buf.byteLength > MAX_ARCHIVE_UPLOAD_BYTES) {
      throw new Error(
        `Archive exceeds upload limit (${Math.round(MAX_ARCHIVE_UPLOAD_BYTES / 1024 / 1024)} MiB)`,
      );
    }
    const parsed = parseArchiveBuffer(buf, fileName || "archive.zip", {
      includeCode,
      extractData: false,
    });
    const baseLabel = (fileName || "archive")
      .replace(/\.(?:tar\.gz|tgz|zip|tar)$/iu, "")
      .trim();
    return {
      format: parsed.format,
      suggestedName: parsed.commonRoot || baseLabel || "Imported Archive",
      fileCount: parsed.fileCount,
      totalBytes: parsed.totalBytes,
      extCounts: parsed.extCounts,
      ignoredCount: parsed.ignoredCount,
      unsupportedCount: parsed.unsupportedCount,
      files: parsed.entries.map((e) => ({
        relPath: e.relPath,
        fileName: e.fileName,
        ext: e.ext,
        size: e.size,
        isPlainText: isPlainTextExtension(e.ext),
      })),
    };
  }

  async #indexMaterializedVaultFiles({
    kb,
    kind,
    sourceName,
    destDir,
    writtenFiles,
    includeCode,
    autoMoc,
    tags,
    actor,
    ignoredCount = 0,
  }) {
    const now = new Date().toISOString();
    const sourceId = randomUUID();
    const normTags = normalizeStringArray(tags, { maxItems: 12, maxLen: 40 });
    this.db
      .prepare(
        `INSERT INTO folder_sources
         (id, kb_id, kind, name, root_path, moc_doc_id, include_code, auto_moc, tags_json, file_count, last_synced_at, last_sync_summary, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, '', ?, ?, ?, ?, ?, '', ?, ?)`,
      )
      .run(
        sourceId,
        kb.id,
        kind,
        sourceName,
        destDir,
        includeCode ? 1 : 0,
        autoMoc ? 1 : 0,
        JSON.stringify(normTags),
        writtenFiles.length,
        now,
        now,
        now,
      );

    const createdDocIds = [];
    const pdfPaths = [];
    for (const f of writtenFiles) {
      const vaultRelPath = path.relative(this.vaultDir, f.filePath);
      const fileTags = deriveFolderTags(f.relPath, normTags, f.ext);
      const isText = isPlainTextExtension(f.ext);
      let autoOutline;
      let autoTitle = "";
      let autoSummary = "";
      if (isText && f.size <= MAX_TEXT_READ_BYTES) {
        try {
          const text = await readFile(f.filePath, "utf8");
          const extracted = extractMarkdownOutline(text);
          autoTitle = extracted.titleHint || "";
          autoSummary = extracted.summaryHint || "";
          autoOutline = extracted.outline;
        } catch {
          // ignore
        }
      }
      const fallbackSummary = isText
        ? autoSummary
        : `来自${kind === "archive" ? "压缩包" : "上传文件夹"}「${sourceName}」的 ${f.ext.replace(/^\./u, "").toUpperCase()} 原件（${f.relPath}），已落盘托管并零解析建索引，Agent 可直接读取原件路径。`;

      const doc = await this.createDocumentIndex({
        kbId: kb.id,
        sourceType: "vault_file",
        filePath: f.filePath,
        vaultRelPath,
        ext: f.ext,
        title: autoTitle || path.basename(f.fileName, f.ext) || f.fileName,
        summary: fallbackSummary,
        outline: autoOutline,
        tags: fileTags,
        folderSourceId: sourceId,
        relPath: f.relPath,
        createdBy: actor,
        autoExtractOutline: false,
        skipCatalogMirror: true,
      });
      createdDocIds.push(doc.id);
      if (f.ext === ".pdf") pdfPaths.push(f.filePath);
    }

    const summaryText = `已导入 ${createdDocIds.length} 份文件${ignoredCount ? `（跳过 ${ignoredCount} 个忽略项）` : ""}`;
    this.db
      .prepare("UPDATE folder_sources SET file_count = ?, last_sync_summary = ?, updated_at = ? WHERE id = ?")
      .run(createdDocIds.length, summaryText, new Date().toISOString(), sourceId);

    const freshSource = this.getFolderSource(sourceId);
    const mocDocId = await this.#upsertFolderMocCard({ source: freshSource, kbId: kb.id, actor });
    await this.syncKbIndexMirror(kb.id).catch(() => {});
    return {
      source: this.getFolderSource(sourceId),
      mocDocId,
      createdCount: createdDocIds.length,
      ignoredCount,
      createdDocIds,
      pdfPaths,
      summary: summaryText,
    };
  }

  /**
   * Unpacks a .zip / .tar.gz / .tgz / .tar archive safely into vault and indexes all selected files immediately.
   */
  async importArchiveUpload({
    kbId,
    fileName = "archive.zip",
    base64Data,
    name = "",
    includeCode = false,
    autoMoc = true,
    tags = [],
    selectedRelPaths = null,
    actor = "human",
  } = {}) {
    const kb = this.getKnowledgeBase(kbId);
    if (!kb) throw new Error("Knowledge base not found");
    if (!base64Data || typeof base64Data !== "string") {
      throw new Error("Archive base64Data is required");
    }
    const cleaned = base64Data.includes(",") ? base64Data.slice(base64Data.indexOf(",") + 1) : base64Data;
    const buf = Buffer.from(cleaned, "base64");
    if (buf.byteLength > MAX_ARCHIVE_UPLOAD_BYTES) {
      throw new Error(
        `Archive exceeds upload limit (${Math.round(MAX_ARCHIVE_UPLOAD_BYTES / 1024 / 1024)} MiB)`,
      );
    }

    const parsed = parseArchiveBuffer(buf, fileName, { includeCode, extractData: true });
    const selectedSet = Array.isArray(selectedRelPaths) && selectedRelPaths.length > 0
      ? new Set(selectedRelPaths.map((p) => String(p)))
      : null;
    const chosen = selectedSet
      ? parsed.entries.filter((e) => selectedSet.has(e.relPath))
      : parsed.entries;
    if (!chosen.length) {
      throw new Error("No supported files found in archive");
    }
    this.#assertKbCapacity(kb.id, chosen.length + (autoMoc ? 1 : 0));

    const baseLabel = fileName.replace(/\.(?:tar\.gz|tgz|zip|tar)$/iu, "").trim();
    const sourceName =
      String(name || "").trim().slice(0, 120) ||
      parsed.commonRoot ||
      baseLabel ||
      "Archive";
    const archiveSlug = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}-${slugify(sourceName, "archive")}`;
    const destDir = path.join(this.vaultDir, kb.slug, "archives", archiveSlug);
    const writtenFiles = await materializeEntriesToDir(chosen, destDir);

    return await this.#indexMaterializedVaultFiles({
      kb,
      kind: "archive",
      sourceName,
      destDir,
      writtenFiles,
      includeCode,
      autoMoc,
      tags,
      actor,
      ignoredCount: parsed.ignoredCount,
    });
  }

  /**
   * Accepts files picked via browser `<input webkitdirectory>` or drag-and-drop directory traversal,
   * materializes them into the managed vault preserving hierarchy, and indexes all files immediately.
   */
  async importUploadedFolderBundle({
    kbId,
    folderName = "Uploaded Folder",
    files = [],
    includeCode = false,
    autoMoc = true,
    tags = [],
    actor = "human",
  } = {}) {
    const kb = this.getKnowledgeBase(kbId);
    if (!kb) throw new Error("Knowledge base not found");
    if (!Array.isArray(files) || files.length === 0) {
      throw new Error("No files provided in folder bundle");
    }

    const normalized = [];
    let ignoredCount = 0;
    let totalBytes = 0;

    for (const f of files) {
      const safeRel = sanitizeRelativePath(f?.relPath || f?.fileName || "");
      if (!safeRel) {
        ignoredCount += 1;
        continue;
      }
      const ext = path.extname(safeRel).toLowerCase();
      if (!isSupportedKnowledgeExt(ext, { includeCode })) {
        ignoredCount += 1;
        continue;
      }
      let data;
      if (typeof f.base64Data === "string" && f.base64Data.length > 0) {
        const cleaned = f.base64Data.includes(",") ? f.base64Data.slice(f.base64Data.indexOf(",") + 1) : f.base64Data;
        data = Buffer.from(cleaned, "base64");
      } else if (typeof f.textContent === "string") {
        data = Buffer.from(f.textContent, "utf8");
      } else {
        ignoredCount += 1;
        continue;
      }
      totalBytes += data.byteLength;
      if (totalBytes > MAX_ARCHIVE_UPLOAD_BYTES * 2) {
        throw new Error("Uploaded folder exceeds total size limit (128 MiB)");
      }
      normalized.push({ relPath: safeRel, data });
    }

    if (!normalized.length) {
      throw new Error("No supported knowledge files found in the selected folder");
    }
    this.#assertKbCapacity(kb.id, normalized.length + (autoMoc ? 1 : 0));

    // Strip wrapping root folder if all files share one
    let detectedRoot = "";
    if (normalized.every((e) => e.relPath.includes("/"))) {
      const firstRoot = normalized[0].relPath.split("/")[0];
      if (firstRoot && normalized.every((e) => e.relPath.startsWith(`${firstRoot}/`))) {
        detectedRoot = firstRoot;
      }
    }
    const entries = detectedRoot
      ? normalized.map((e) => ({ ...e, relPath: e.relPath.slice(detectedRoot.length + 1) }))
      : normalized;

    const sourceName = String(folderName || "").trim().slice(0, 120) || detectedRoot || "Folder";
    const bundleSlug = `${Date.now().toString(36)}-${randomBytes(3).toString("hex")}-${slugify(sourceName, "folder")}`;
    const destDir = path.join(this.vaultDir, kb.slug, "bundles", bundleSlug);
    const writtenFiles = await materializeEntriesToDir(entries, destDir);

    return await this.#indexMaterializedVaultFiles({
      kb,
      kind: "uploaded_bundle",
      sourceName,
      destDir,
      writtenFiles,
      includeCode,
      autoMoc,
      tags,
      actor,
      ignoredCount,
    });
  }

  // -------------------- Group Task Board Ephemeral Staging Workspace (Lazy, Room-Isolated) --------------------

  getTaskStagingDir(roomId) {
    const cleanRoom = normalizeStagingRoomId(roomId);
    const roomDir = path.resolve(this.stagingRootDir, cleanRoom);
    if (!roomDir.startsWith(this.stagingRootDir + path.sep)) {
      throw new Error("Invalid task staging room path");
    }
    return roomDir;
  }

  getTaskStagingKb(roomId) {
    const clean = String(roomId ?? "").trim().toLowerCase();
    if (!clean || !SAFE_STAGING_ROOM_RE.test(clean) || clean.includes("..")) return null;
    const row = this.db
      .prepare("SELECT * FROM knowledge_bases WHERE is_staging = 1 AND owner_room_id = ? LIMIT 1")
      .get(clean);
    return this.#mapKbRow(row);
  }

  listTaskStagingKbs() {
    const rows = this.db
      .prepare("SELECT * FROM knowledge_bases WHERE is_staging = 1 ORDER BY updated_at DESC")
      .all();
    return rows.map((r) => this.#mapKbRow(r));
  }

  ensureTaskStagingKb(roomId, { roomTitle = "" } = {}) {
    const cleanRoom = normalizeStagingRoomId(roomId);
    const existing = this.getTaskStagingKb(cleanRoom);
    if (existing) return existing;

    const baseSlug = `staging-${slugify(cleanRoom, "room")}`.slice(0, 48);
    let slug = baseSlug;
    let suffix = 2;
    while (this.db.prepare("SELECT 1 FROM knowledge_bases WHERE lower(slug) = lower(?)").get(slug)) {
      slug = `${baseSlug.slice(0, 40)}-${suffix}`;
      suffix += 1;
    }

    const id = randomUUID();
    const now = new Date().toISOString();
    const cleanTitle = String(roomTitle ?? "").trim().slice(0, 48);
    const name = cleanTitle ? `任务协作暂存区 · ${cleanTitle}` : `任务协作暂存区 (${cleanRoom.slice(0, 8)})`;
    this.db
      .prepare(
        `INSERT INTO knowledge_bases
         (id, slug, name, description, agent_context, keyword_weight, default_min_score,
          scope, owner_room_id, is_staging, allow_agent_write, retrieval_mode, embedding_profile_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, '', 0.45, 0.05, 'room', ?, 1, 1, 'index', NULL, ?, ?)`,
      )
      .run(
        id,
        slug,
        name,
        `群聊 ${cleanTitle || cleanRoom} 的任务看板临时协作暂存区（可随时转正至正式外脑或安全清理）。`,
        cleanRoom,
        now,
        now,
      );
    return this.getKnowledgeBase(id);
  }

  getPromotedStagingDocIds() {
    const rows = this.db
      .prepare(
        `SELECT notes FROM documents
         WHERE kb_id IN (SELECT id FROM knowledge_bases WHERE is_staging = 0)
           AND notes LIKE '%staging-origin:%'`,
      )
      .all();
    const promoted = new Set();
    for (const r of rows) {
      const matches = String(r.notes || "").matchAll(/staging-origin:([a-z0-9-]+)/giu);
      for (const m of matches) {
        if (m[1]) promoted.add(m[1].toLowerCase());
      }
    }
    return promoted;
  }

  getTaskStagingSummary({ roomId = null } = {}) {
    if (roomId) {
      const kb = this.getTaskStagingKb(roomId);
      if (!kb) {
        return {
          stagingRootDir: this.stagingRootDir,
          roomDir: (() => {
            try {
              return this.getTaskStagingDir(roomId);
            } catch {
              return "";
            }
          })(),
          roomCount: 0,
          fileCount: 0,
          totalBytes: 0,
        };
      }
      const row = this.db
        .prepare("SELECT COUNT(*) AS cnt, COALESCE(SUM(file_size), 0) AS bytes FROM documents WHERE kb_id = ?")
        .get(kb.id);
      return {
        stagingRootDir: this.stagingRootDir,
        roomDir: this.getTaskStagingDir(kb.ownerRoomId),
        roomCount: Number(row?.cnt || 0) > 0 ? 1 : 0,
        fileCount: Number(row?.cnt || 0),
        totalBytes: Number(row?.bytes || 0),
      };
    }

    const row = this.db
      .prepare(
        `SELECT COUNT(DISTINCT d.kb_id) AS rooms,
                COUNT(d.id) AS cnt,
                COALESCE(SUM(d.file_size), 0) AS bytes
         FROM documents d
         JOIN knowledge_bases kb ON kb.id = d.kb_id
         WHERE kb.is_staging = 1`,
      )
      .get();
    return {
      stagingRootDir: this.stagingRootDir,
      roomCount: Number(row?.rooms || 0),
      fileCount: Number(row?.cnt || 0),
      totalBytes: Number(row?.bytes || 0),
    };
  }

  async writeTaskStagingFile({
    roomId,
    roomTitle = "",
    taskShortId = 0,
    fileName = "",
    title = "",
    content = "",
    append = false,
    summary = "",
    tags = [],
    notes = "",
    actor = "agent",
  } = {}) {
    const cleanRoom = normalizeStagingRoomId(roomId);
    if (typeof content !== "string" || !content.trim()) {
      throw new Error("Non-empty text content is required when writing to task staging");
    }
    const safeTaskId = normalizeStagingTaskShortId(taskShortId);
    const bucket = safeTaskId > 0 ? `task-${safeTaskId}` : "shared";
    const safeFile = sanitizeStagingFilename(fileName, title);
    const relPath = `${bucket}/${safeFile}`;

    const roomDir = this.getTaskStagingDir(cleanRoom);
    const bucketDir = path.resolve(roomDir, bucket);
    const absPath = path.resolve(bucketDir, safeFile);
    if (
      !bucketDir.startsWith(roomDir + path.sep) ||
      !absPath.startsWith(bucketDir + path.sep) ||
      !absPath.startsWith(this.stagingRootDir + path.sep)
    ) {
      throw new Error("Refused path traversal outside task staging directory");
    }

    const stagingKb = this.ensureTaskStagingKb(cleanRoom, { roomTitle });
    const existingRow = this.db
      .prepare("SELECT id FROM documents WHERE kb_id = ? AND (file_path = ? OR rel_path = ?) LIMIT 1")
      .get(stagingKb.id, absPath, relPath);
    const existingDoc = existingRow ? this.getDocument(existingRow.id) : null;

    let finalContent = content;
    if (append && existingDoc && existingDoc.filePath) {
      try {
        const prev = await readFile(existingDoc.filePath, "utf8");
        if (prev) {
          finalContent = prev.endsWith("\n") ? `${prev}\n${content}` : `${prev}\n\n${content}`;
        }
      } catch {
        // File missing on disk; treat as fresh write
      }
    }

    const nextBytes = Buffer.byteLength(finalContent, "utf8");
    if (nextBytes > MAX_STAGING_FILE_BYTES) {
      throw new Error(
        `Task staging file exceeds limit (${Math.round(MAX_STAGING_FILE_BYTES / 1024 / 1024)} MiB)`,
      );
    }

    const usedRow = this.db
      .prepare(
        "SELECT COALESCE(SUM(file_size), 0) AS bytes FROM documents WHERE kb_id = ? AND id != ?",
      )
      .get(stagingKb.id, existingDoc?.id || "");
    const usedOtherBytes = Number(usedRow?.bytes || 0);
    if (usedOtherBytes + nextBytes > MAX_STAGING_ROOM_BYTES) {
      throw new Error(
        `Room task staging quota exceeded (${Math.round(MAX_STAGING_ROOM_BYTES / 1024 / 1024)} MiB). Please promote or cleanup old drafts first.`,
      );
    }

    // Lazy physical creation with restrictive permissions (0o700 dirs, 0o600 files)
    await mkdir(this.stagingRootDir, { recursive: true, mode: 0o700 });
    await chmod(this.stagingRootDir, 0o700).catch(() => {});
    await mkdir(roomDir, { recursive: true, mode: 0o700 });
    await chmod(roomDir, 0o700).catch(() => {});
    await mkdir(bucketDir, { recursive: true, mode: 0o700 });
    await chmod(bucketDir, 0o700).catch(() => {});
    await atomicWriteText(absPath, finalContent, 0o600);

    const ext = path.extname(safeFile).toLowerCase();
    const extracted = isPlainTextExtension(ext)
      ? extractMarkdownOutline(finalContent)
      : { titleHint: "", summaryHint: "", outline: [] };

    const extraTags = normalizeStringArray(tags, { maxItems: 16, maxLen: 48 });
    const mergedTags = normalizeStringArray(
      [
        TASK_STAGING_ZH_TAG,
        TASK_STAGING_TAG,
        ...(safeTaskId > 0 ? [`task-${safeTaskId}`] : []),
        ...(existingDoc?.tags || []),
        ...extraTags,
      ],
      { maxItems: 24, maxLen: 48 },
    );

    const resolvedTitle =
      String(title ?? "").trim().slice(0, 160) ||
      existingDoc?.title ||
      extracted.titleHint ||
      path.basename(safeFile, ext) ||
      safeFile;
    const resolvedSummary =
      String(summary ?? "").trim().slice(0, 2000) ||
      extracted.summaryHint ||
      finalContent.replace(/\s+/gu, " ").trim().slice(0, 240);
    const resolvedNotes =
      notes !== undefined && String(notes).trim()
        ? String(notes).trim().slice(0, 20_000)
        : existingDoc?.notes || "";
    const cleanActor = String(actor ?? "agent").trim().slice(0, 64) || "agent";

    let savedDoc;
    if (existingDoc) {
      savedDoc = await this.updateDocumentIndex(existingDoc.id, {
        title: resolvedTitle,
        summary: resolvedSummary,
        outline: extracted.outline.length ? extracted.outline : existingDoc.outline,
        tags: mergedTags,
        notes: resolvedNotes,
        filePath: absPath,
        refreshFileStat: true,
        actor: cleanActor,
        revisionNote: append ? "Appended task staging draft" : "Updated task staging draft",
        skipCatalogMirror: true,
      });
    } else {
      savedDoc = await this.createDocumentIndex({
        kbId: stagingKb.id,
        sourceType: "file_ref",
        filePath: absPath,
        title: resolvedTitle,
        summary: resolvedSummary,
        outline: extracted.outline,
        tags: mergedTags,
        notes: resolvedNotes,
        relPath,
        createdBy: cleanActor,
        autoExtractOutline: false,
        skipCatalogMirror: true,
      });
    }

    if (isPlainTextExtension(ext)) {
      await this.buildTextChunksForDocument(savedDoc.id, { customText: finalContent }).catch(() => {});
    }
    const freshDoc = this.getDocument(savedDoc.id, { includeSegments: false });

    return {
      action: existingDoc ? "updated" : "created",
      roomId: cleanRoom,
      taskShortId: safeTaskId,
      bucket,
      fileName: safeFile,
      relPath,
      stagingDir: roomDir,
      filePath: absPath,
      bytes: nextBytes,
      document: freshDoc,
    };
  }

  listTaskStagingItems({ roomId = "", taskShortId = null, query = "", limit = 100 } = {}) {
    const cleanRoom = String(roomId ?? "").trim().toLowerCase();
    const kbs = cleanRoom
      ? [this.getTaskStagingKb(cleanRoom)].filter(Boolean)
      : this.listTaskStagingKbs();
    if (!kbs.length) return [];

    const hasTaskFilter = taskShortId !== null && taskShortId !== undefined && taskShortId !== "";
    const targetTaskId = hasTaskFilter ? normalizeStagingTaskShortId(taskShortId) : null;
    const promotedIds = this.getPromotedStagingDocIds();

    const items = [];
    for (const kb of kbs) {
      const ownerRoom = kb.ownerRoomId || "";
      const stagingDir = ownerRoom
        ? (() => {
            try {
              return this.getTaskStagingDir(ownerRoom);
            } catch {
              return "";
            }
          })()
        : "";
      const docs = this.listDocuments(kb.id, { query, includeDisabled: true });
      for (const d of docs) {
        const tid = extractTaskShortIdFromStagingDoc(d);
        if (hasTaskFilter && tid !== targetTaskId) continue;
        items.push({
          docId: d.id,
          shortId: d.shortId,
          kbId: kb.id,
          roomId: ownerRoom,
          taskShortId: tid,
          title: d.title,
          fileName: path.basename(d.filePath || d.relPath || `${d.shortId}${d.ext || ".md"}`),
          relPath: d.relPath || path.basename(d.filePath || ""),
          filePath: d.filePath,
          stagingDir,
          ext: d.ext,
          fileSize: d.fileSize,
          summary: d.summary,
          tags: d.tags,
          notes: d.notes,
          version: d.version,
          createdBy: d.createdBy,
          createdAt: d.createdAt,
          updatedAt: d.updatedAt,
          alreadyPromoted: promotedIds.has(d.id.toLowerCase()),
        });
      }
    }

    items.sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
    return items.slice(0, Math.min(200, Math.max(1, Number(limit) || 100)));
  }

  async promoteTaskStagingItems({
    docIds = [],
    roomId = "",
    targetKbId = "",
    tags = [],
    resolveGapId = "",
    removeStaging = false,
    actor = "human",
    roomTitleMap = null,
  } = {}) {
    const targetKb =
      (targetKbId ? this.getKnowledgeBase(targetKbId) : null) || this.listKnowledgeBases()[0];
    if (!targetKb || targetKb.isStaging) {
      throw new Error("Target knowledge base must be a formal (non-staging) knowledge base");
    }
    const selectors = Array.isArray(docIds) ? docIds.map((s) => String(s || "").trim()).filter(Boolean) : [];
    if (!selectors.length) {
      throw new Error("Select at least one staging document to promote");
    }

    const cleanRoomLock = String(roomId ?? "").trim().toLowerCase();
    const extraTags = normalizeStringArray(tags, { maxItems: 16, maxLen: 48 });
    const promotedDocs = [];
    const stagingIdsToRemove = [];

    for (const sel of selectors) {
      const src = this.getDocument(sel);
      if (!src) throw new Error(`Staging document '${sel}' not found`);
      const srcKb = this.getKnowledgeBase(src.kbId);
      if (!srcKb || !srcKb.isStaging) {
        throw new Error(`Document '${src.shortId}' is not a task staging item`);
      }
      if (cleanRoomLock && srcKb.ownerRoomId !== cleanRoomLock) {
        throw new Error(`Staging document '${src.shortId}' belongs to another room`);
      }

      const ownerRoom = srcKb.ownerRoomId || "";
      const roomTitle = roomTitleMap?.get(ownerRoom) || ownerRoom.slice(0, 8) || "群聊";
      const taskShortId = extractTaskShortIdFromStagingDoc(src);
      const origFileName = sanitizeFilename(
        path.basename(src.filePath || src.relPath || `${src.shortId}${src.ext || ".md"}`),
      );

      let fileBuf = null;
      if (src.filePath) {
        try {
          fileBuf = await readFile(src.filePath);
        } catch {
          fileBuf = null;
        }
      }

      const cleanedSrcTags = (src.tags || []).filter((t) => {
        const lower = String(t).trim().toLowerCase();
        return lower !== TASK_STAGING_TAG && lower !== TASK_STAGING_ZH_TAG && lower !== "staging";
      });
      const promotedTags = normalizeStringArray(
        [
          "任务沉淀",
          "from-task-staging",
          ...(taskShortId > 0 ? [`task-${taskShortId}`] : []),
          ...cleanedSrcTags,
          ...extraTags,
        ],
        { maxItems: 24, maxLen: 48 },
      );

      const provenanceLines = [
        taskShortId > 0
          ? `来源任务：task-board:${ownerRoom}:#${taskShortId}（${roomTitle}）`
          : `来源群聊：${roomTitle}（${ownerRoom}）`,
        `暂存来源：staging-origin:${src.id} (${src.shortId})`,
        src.notes ? `\n### 原始协作备注\n${src.notes}` : "",
      ]
        .filter(Boolean)
        .join("\n");

      const createPayload = {
        kbId: targetKb.id,
        title: src.title,
        summary: src.summary,
        outline: src.outline,
        tags: promotedTags,
        problems: taskShortId > 0 ? [src.title, `任务 #${taskShortId} ${src.title}`] : [src.title],
        notes: provenanceLines,
        createdBy: String(actor || "human").trim().slice(0, 64) || "human",
      };

      if (fileBuf !== null) {
        // Real copy into formal vault/<targetKb.slug>/... so subsequent staging cleanup never breaks formal docs
        createPayload.upload = {
          fileName: origFileName,
          base64Data: fileBuf.toString("base64"),
        };
      } else {
        createPayload.sourceType = "note";
      }

      const created = await this.createDocumentIndex(createPayload);
      promotedDocs.push(created);
      if (removeStaging) {
        stagingIdsToRemove.push(src.id);
      }
    }

    if (resolveGapId && promotedDocs[0]) {
      try {
        this.updateSearchGapStatus(resolveGapId, {
          status: "resolved",
          resolvedDocId: promotedDocs[0].id,
        });
      } catch {
        // ignore unknown gap id
      }
    }

    let cleanupRes = { removedCount: 0, freedBytes: 0, removedDocIds: [] };
    if (removeStaging && stagingIdsToRemove.length) {
      cleanupRes = await this.cleanupTaskStaging({
        roomId: cleanRoomLock || "",
        docIds: stagingIdsToRemove,
      });
    }

    return {
      promotedCount: promotedDocs.length,
      targetKbId: targetKb.id,
      targetKbSlug: targetKb.slug,
      targetKbName: targetKb.name,
      removedStagingCount: cleanupRes.removedCount,
      freedBytes: cleanupRes.freedBytes,
      documents: promotedDocs,
    };
  }

  async #pruneEmptyStagingDirs(startDirs = []) {
    const visited = new Set();
    for (const dir of startDirs) {
      let cur = dir ? path.resolve(dir) : "";
      while (cur && (cur === this.stagingRootDir || cur.startsWith(this.stagingRootDir + path.sep))) {
        if (visited.has(cur)) break;
        visited.add(cur);
        try {
          const entries = await readdir(cur);
          if (entries.length > 0) break;
          await rmdir(cur);
        } catch {
          break;
        }
        if (cur === this.stagingRootDir) break;
        cur = path.dirname(cur);
      }
    }
  }

  async cleanupTaskStaging({
    roomId = "",
    docIds = [],
    taskShortId = null,
    completedTaskShortIds = [],
    olderThanDays = null,
    clearAll = false,
  } = {}) {
    const cleanDocIds = Array.isArray(docIds) ? docIds.map((s) => String(s || "").trim().toLowerCase()).filter(Boolean) : [];
    const hasTaskFilter = taskShortId !== null && taskShortId !== undefined && taskShortId !== "";
    const targetTaskId = hasTaskFilter ? normalizeStagingTaskShortId(taskShortId) : null;
    const completedSet = new Set(
      (Array.isArray(completedTaskShortIds) ? completedTaskShortIds : [])
        .map((n) => Number(n))
        .filter((n) => Number.isInteger(n) && n > 0),
    );
    const hasAgeFilter = Number.isFinite(Number(olderThanDays)) && Number(olderThanDays) > 0;

    if (!cleanDocIds.length && !hasTaskFilter && !completedSet.size && !hasAgeFilter && !clearAll) {
      throw new Error(
        "Specify at least one cleanup filter: docIds, taskShortId, completedTaskShortIds, olderThanDays, or clearAll=true",
      );
    }

    const cleanRoom = String(roomId ?? "").trim().toLowerCase();
    const kbs = cleanRoom
      ? [this.getTaskStagingKb(cleanRoom)].filter(Boolean)
      : this.listTaskStagingKbs();
    if (!kbs.length) {
      return { removedCount: 0, freedBytes: 0, removedDocIds: [] };
    }

    const docIdSet = new Set(cleanDocIds);
    const ageCutoffMs = hasAgeFilter ? Date.now() - Number(olderThanDays) * 86_400_000 : 0;
    const toDelete = [];

    for (const kb of kbs) {
      const docs = this.listDocuments(kb.id, { includeDisabled: true });
      for (const d of docs) {
        const tid = extractTaskShortIdFromStagingDoc(d);
        let matched = false;
        if (clearAll) matched = true;
        if (docIdSet.size && (docIdSet.has(d.id.toLowerCase()) || docIdSet.has(d.shortId.toLowerCase()))) {
          matched = true;
        }
        if (hasTaskFilter && tid === targetTaskId) matched = true;
        if (completedSet.size && tid > 0 && completedSet.has(tid)) matched = true;
        if (hasAgeFilter && (Date.parse(d.updatedAt) || 0) <= ageCutoffMs) matched = true;
        if (matched) toDelete.push(d);
      }
    }

    let freedBytes = 0;
    const removedDocIds = [];
    const touchedDirs = new Set();

    for (const d of toDelete) {
      await this.deleteDocumentIndex(d.id, { skipCatalogMirror: true }).catch(() => {});
      if (d.filePath) {
        const abs = path.resolve(d.filePath);
        // Hard safety guard: only ever unlink files strictly inside stagingRootDir
        if (abs.startsWith(this.stagingRootDir + path.sep)) {
          await unlink(abs).catch(() => {});
          touchedDirs.add(path.dirname(abs));
        }
      }
      freedBytes += Number(d.fileSize || 0);
      removedDocIds.push(d.id);
    }

    if (touchedDirs.size > 0) {
      await this.#pruneEmptyStagingDirs([...touchedDirs]);
    }

    return {
      removedCount: removedDocIds.length,
      freedBytes,
      removedDocIds,
    };
  }
}
