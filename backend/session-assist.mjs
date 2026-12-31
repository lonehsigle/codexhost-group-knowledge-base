/**
 * Zero-config CodexHost session bridge for Session-Assisted Knowledge Indexing.
 *
 * Discovers the running local CodexHost External Listener via `<CODEXHOST_DATA_DIR>/cli-credentials.json`
 * (pure HTTP over 127.0.0.1, zero external LLM API keys required), dispatches a read-only indexing
 * assistant session (`POST /v1/delegate/start`), polls progress (`POST /v1/thread/read`), supports
 * follow-up refinement rounds, and supports cancellation (`POST /v1/thread/cancel`).
 */

import crypto from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { chmod, mkdir, mkdtemp, open, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const MAX_CREDENTIAL_BYTES = 4096;
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const HTTP_TIMEOUT_MS = 15_000;
const INFO_CACHE_TTL_MS = 15_000;
const MAX_SESSION_DURATION_MS = 10 * 60_000;
// While the session waits for the user's answer the 10-minute budget restarts, up to this cap.
const MAX_SESSION_LIFETIME_MS = 60 * 60_000;
const JOB_TTL_MS = 45 * 60_000;
const MAX_STORED_JOBS = 25;

const MAX_HARNESS_DESCRIBE_CONCURRENCY = 6;
const HARNESS_DESCRIBE_TIMEOUT_MS = 1_500;

export const KNOWN_HARNESS_LABELS = {
  codex: "Codex",
  "codex-usage": "Codex",
  claude: "Claude Code",
  "claude-code": "Claude Code",
  opencode: "OpenCode",
  deepseek: "DeepSeek",
  dsh: "DeepSeek Harness",
  "deepseek-harness": "DeepSeek Harness",
  codebuddy: "CodeBuddy",
  "command-code": "Command Code",
  devin: "Devin",
  pi: "Pi",
  omp: "Oh My Pi",
  zcode: "ZCode",
  gemini: "Gemini CLI",
  "gemini-cli": "Gemini CLI",
  hermes: "Hermes",
  antigravity: "Antigravity",
  cursor: "Cursor",
  "cursor-cli": "Cursor CLI",
  kimi: "Kimi",
  "kimi-code": "Kimi Code",
  kiro: "Kiro",
  "kiro-cli": "Kiro CLI",
  minimax: "MiniMax",
  "minimax-code": "MiniMax Code",
  doubao: "Doubao",
  workbuddy: "WorkBuddy",
  "workbuddy-cn": "WorkBuddy CN",
  qoder: "Qoder",
  "qoder-cn": "Qoder CN",
  qwen: "Qwen",
  "qwen-code": "Qwen Code",
  copilot: "GitHub Copilot",
  grok: "Grok",
  "grok-bot": "Grok Bot",
  muse: "Muse Code",
  "muse-app": "Meta Muse",
  roo: "Roo Code",
  aider: "Aider",
  cline: "Cline",
  windsurf: "Windsurf",
  trae: "Trae",
  amp: "Amp",
  goose: "Goose",
};

export function formatHarnessLabel(id) {
  const key = String(id ?? "").trim();
  if (!key) return "CodexHost";
  if (KNOWN_HARNESS_LABELS[key.toLowerCase()]) return KNOWN_HARNESS_LABELS[key.toLowerCase()];
  return key
    .split(/[-_/:]+/u)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

async function runBoundedPool(items, concurrency, worker) {
  const limit = Math.max(1, Math.min(concurrency, items.length || 1));
  const results = new Array(items.length);
  let cursor = 0;
  const runWorker = async () => {
    while (true) {
      const idx = cursor;
      cursor += 1;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  };
  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

function resolveCandidateCodexHostDirs({ dataDir, home = os.homedir(), codexHostDataDir = "", env = process.env }) {
  const dirs = [];
  const pushUnique = (dir) => {
    const clean = String(dir ?? "").trim();
    if (!clean) return;
    const resolved = path.resolve(clean);
    if (!dirs.includes(resolved)) dirs.push(resolved);
  };
  if (codexHostDataDir) pushUnique(codexHostDataDir);
  if (env?.CODEXHOST_DATA_DIR) pushUnique(env.CODEXHOST_DATA_DIR);
  if (dataDir) {
    const resolvedData = path.resolve(dataDir);
    const parentDir = path.dirname(resolvedData);
    if (path.basename(parentDir) === "host-extension-data") {
      pushUnique(path.dirname(parentDir));
    }
  }
  if (home) pushUnique(path.join(home, ".codexhost"));
  return dirs;
}

function validateLoopbackEndpoint(rawEndpoint) {
  if (typeof rawEndpoint !== "string" || !rawEndpoint.trim()) return null;
  let parsed;
  try {
    parsed = new URL(rawEndpoint);
  } catch {
    return null;
  }
  if (
    parsed.protocol !== "http:" ||
    parsed.hostname !== "127.0.0.1" ||
    parsed.username ||
    parsed.password ||
    (parsed.pathname !== "/" && parsed.pathname !== "") ||
    parsed.search ||
    parsed.hash
  ) {
    return null;
  }
  return parsed.origin;
}

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    if (err && err.code === "ESRCH") return false;
    if (err && err.code === "EPERM") return true;
    return false;
  }
}

export async function readCliCredentialsFile(filePath, { platform = process.platform } = {}) {
  let handle;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
    handle = await open(filePath, flags);
  } catch {
    return null;
  }
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.size <= 0 || info.size > MAX_CREDENTIAL_BYTES) return null;
    if (platform !== "win32") {
      const uid = typeof process.getuid === "function" ? process.getuid() : null;
      if (uid !== null && info.uid !== uid) return null;
      if ((info.mode & 0o077) !== 0) return null;
    }
    let parsed;
    try {
      parsed = JSON.parse(await handle.readFile("utf8"));
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object" || parsed.schemaVersion !== 1) return null;
    if (typeof parsed.token !== "string" || !parsed.token.trim()) return null;
    const endpoint = validateLoopbackEndpoint(parsed.endpoint);
    if (!endpoint || !isProcessAlive(parsed.pid)) return null;
    return {
      endpoint,
      token: parsed.token.trim(),
      pid: parsed.pid,
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : "",
      sourcePath: filePath,
    };
  } finally {
    await handle.close();
  }
}

async function readExplicitClientConnection({ candidateDirs, env = process.env }) {
  let token = typeof env?.CODEXHOST_CLIENT_TOKEN === "string" ? env.CODEXHOST_CLIENT_TOKEN.trim() : "";
  if (!token && typeof env?.CODEXHOST_CLIENT_TOKEN_FILE === "string" && env.CODEXHOST_CLIENT_TOKEN_FILE.trim()) {
    try {
      token = (await readFile(env.CODEXHOST_CLIENT_TOKEN_FILE.trim(), "utf8")).trim();
    } catch {
      token = "";
    }
  }
  if (!token) return null;

  for (const dir of candidateDirs) {
    try {
      const doc = JSON.parse(await readFile(path.join(dir, "external-client-endpoint.json"), "utf8"));
      const endpoint = validateLoopbackEndpoint(doc?.endpoint);
      if (endpoint && (!doc.pid || isProcessAlive(doc.pid))) {
        return { endpoint, token, pid: doc.pid || 0, sourcePath: path.join(dir, "external-client-endpoint.json") };
      }
    } catch {
      // try next candidate dir
    }
  }
  const rawPort = String(env?.CODEXHOST_EXTERNAL_CLIENT_PORT ?? "").trim();
  if (rawPort && rawPort.toLowerCase() !== "off") {
    const port = Number(rawPort);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      return { endpoint: `http://127.0.0.1:${port}`, token, pid: 0, sourcePath: "env" };
    }
  }
  return { endpoint: "http://127.0.0.1:4398", token, pid: 0, sourcePath: "default" };
}

export async function discoverCodexHostConnection(options = {}) {
  const candidateDirs = resolveCandidateCodexHostDirs(options);
  for (const dir of candidateDirs) {
    const creds = await readCliCredentialsFile(path.join(dir, "cli-credentials.json"), {
      platform: options.platform ?? process.platform,
    });
    if (creds) return creds;
  }
  return await readExplicitClientConnection({ candidateDirs, env: options.env ?? process.env });
}

async function postCodexHostJson(connection, route, body = {}, { timeoutMs = HTTP_TIMEOUT_MS, fetchImpl = fetch } = {}) {
  const url = `${connection.endpoint}${route}`;
  const res = await fetchImpl(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${connection.token}`,
    },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > MAX_RESPONSE_BYTES) {
    throw new Error("CodexHost session response exceeded limit");
  }
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = null;
  }
  if (!res.ok) {
    const err = new Error(parsed?.error?.message || text.slice(0, 260) || `CodexHost HTTP ${res.status}`);
    err.code = parsed?.error?.code || `HTTP_${res.status}`;
    err.status = res.status;
    throw err;
  }
  return parsed ?? {};
}

export function buildKnowledgeAssistPrompt({
  files = [],
  knowledgeBases = [],
  targetKbSlug = "",
  userPrompt = "",
  previousDraft = null,
  followUpInstruction = "",
}) {
  const parts = [
    "You are helping the CodexHost External Brain Knowledge Base plugin create structured Knowledge Index Cards from local files, directories, URLs, or notes.",
    "",
    "Strict operating constraints:",
    "- Read-only analysis task: do NOT modify, move, or delete any user files.",
    "- Inspect the given local file paths (including PDFs, Markdown, text files, or directories) using your available read tools so the index cards are accurate and grounded in real content.",
    "- Do NOT ask follow-up questions; produce your best structured JSON output directly.",
    "- Return ONLY a single valid JSON object (optionally wrapped in one ```json code block) matching this exact schema:",
    "{",
    '  "assistantNote": "1-2 concise Chinese sentences summarizing what was indexed and any key recommendations",',
    '  "entries": [',
    "    {",
    '      "title": "Concise descriptive document title",',
    '      "filePath": "Exact original absolute path or URL",',
    '      "sourceType": "file_ref" | "vault_file" | "dir_ref" | "url" | "note",',
    '      "recommendedKbSlug": "slug of best matching knowledge base",',
    '      "summary": "2-4 sentence high-density Chinese/bilingual summary describing what this material covers and when group agents should consult it",',
    '      "outline": [',
    '        { "title": "Chapter / section name", "level": 1, "hint": "P1-P8 or L1-L40" }',
    "      ],",
    '      "problems": [',
    '        "3-8 concrete natural-language questions that agents or users would ask when needing this document (MaxKB-style related problems)"',
    "      ],",
    '      "tags": ["3-8 concise tags"],',
    '      "notes": "Key caveats, version info, core rules, or pointers on which sections matter most"',
    "    }",
    "  ]",
    "}",
    "",
    "Indexing guidelines:",
    "- For PDFs or large manuals, prioritize accurate page/section hints in `outline` and crisp `problems` so group agents know immediately whether and where to open the original PDF.",
    "- If a single large file or directory naturally splits into multiple thematic index cards, you may emit multiple objects in `entries` pointing to the respective paths (or same path with distinct page/section focus).",
  ];

  if (knowledgeBases.length > 0) {
    parts.push("", "Available knowledge bases:");
    for (const kb of knowledgeBases) {
      const marker = kb.slug === targetKbSlug ? " [DEFAULT TARGET]" : "";
      parts.push(`- slug="${kb.slug}" name="${kb.name}" scope="${kb.scope}"${marker}: ${kb.description || ""}`);
    }
  }

  if (files.length > 0) {
    parts.push("", "Target files / sources to index:");
    for (const f of files) {
      parts.push(
        `- path="${f.filePath || ""}" sourceType="${f.sourceType || "file_ref"}" ext="${f.ext || ""}" size=${Number(f.fileSize || 0)} titleHint="${f.titleHint || ""}"`,
      );
      if (f.textPreview) {
        parts.push(`  excerpt: ${String(f.textPreview).slice(0, 1500)}`);
      }
    }
  }

  if (userPrompt) {
    parts.push("", `User import goal / instructions:\n${userPrompt}`);
  }

  if (previousDraft && Array.isArray(previousDraft.entries)) {
    parts.push(
      "",
      "Previous index card draft (revise according to the user's follow-up instruction below):",
      JSON.stringify(previousDraft, null, 2).slice(0, 16_000),
    );
  }

  if (followUpInstruction) {
    parts.push("", `User follow-up revision instruction:\n${followUpInstruction}`);
  }

  return parts.join("\n");
}

function extractJsonBlock(rawText) {
  const text = String(rawText ?? "").trim();
  if (!text) throw new Error("Empty session output");
  const fenced = /```(?:json)?\s*([\s\S]*?)```/iu.exec(text);
  const candidate = fenced ? fenced[1].trim() : text;
  try {
    return JSON.parse(candidate);
  } catch {
    const firstBrace = candidate.indexOf("{");
    const lastBrace = candidate.lastIndexOf("}");
    if (firstBrace !== -1 && lastBrace > firstBrace) {
      return JSON.parse(candidate.slice(firstBrace, lastBrace + 1));
    }
    throw new Error("Could not locate a valid JSON object in session reply");
  }
}

export function normalizeAssistResult(rawText, { fallbackFiles = [], defaultKbSlug = "" } = {}) {
  const parsed = typeof rawText === "string" ? extractJsonBlock(rawText) : rawText;
  if (!parsed || typeof parsed !== "object") {
    throw new Error("Session reply JSON must be an object");
  }
  const rawEntries = Array.isArray(parsed.entries)
    ? parsed.entries
    : Array.isArray(parsed.documents)
      ? parsed.documents
      : parsed.title
        ? [parsed]
        : [];
  if (!rawEntries.length) {
    throw new Error("Session reply did not contain any index entries");
  }

  const byPath = new Map(fallbackFiles.map((f) => [f.filePath, f]));
  const entries = rawEntries.slice(0, 30).map((item, idx) => {
    const matchedFile =
      (item.filePath && byPath.get(item.filePath)) ||
      fallbackFiles[idx] ||
      fallbackFiles[0] ||
      null;
    const filePath = String(item.filePath ?? matchedFile?.filePath ?? "").trim();
    const sourceType = ["file_ref", "vault_file", "dir_ref", "url", "note"].includes(item.sourceType)
      ? item.sourceType
      : matchedFile?.sourceType || (filePath ? "file_ref" : "note");
    const outline = Array.isArray(item.outline)
      ? item.outline
          .map((o) =>
            typeof o === "string"
              ? { title: o.trim().slice(0, 140), level: 1, hint: "" }
              : o && typeof o === "object" && o.title
                ? {
                    title: String(o.title).trim().slice(0, 140),
                    level: Math.max(1, Math.min(6, Number(o.level) || 1)),
                    hint: String(o.hint ?? o.page ?? "").trim().slice(0, 48),
                  }
                : null,
          )
          .filter(Boolean)
      : [];
    const problems = Array.isArray(item.problems)
      ? item.problems.map((p) => String(p ?? "").trim().slice(0, 200)).filter(Boolean).slice(0, 15)
      : [];
    const tags = Array.isArray(item.tags)
      ? item.tags.map((t) => String(t ?? "").trim().slice(0, 48)).filter(Boolean).slice(0, 16)
      : [];
    return {
      title: String(item.title ?? matchedFile?.titleHint ?? `Indexed Document ${idx + 1}`).trim().slice(0, 160),
      filePath,
      vaultRelPath: matchedFile?.vaultRelPath || "",
      sourceType,
      ext: matchedFile?.ext || (filePath ? path.extname(filePath).toLowerCase() : ""),
      recommendedKbSlug: String(item.recommendedKbSlug ?? defaultKbSlug ?? "").trim(),
      summary: String(item.summary ?? "").trim().slice(0, 2000),
      outline,
      problems,
      tags,
      notes: String(item.notes ?? "").trim().slice(0, 12_000),
    };
  });

  return {
    assistantNote: String(parsed.assistantNote ?? parsed.summary ?? "").trim().slice(0, 500),
    entries,
  };
}

function extractAgentTextFromMessagesSnapshot(snapshot) {
  const turns = Array.isArray(snapshot?.turns) ? snapshot.turns : [];
  for (let t = turns.length - 1; t >= 0; t -= 1) {
    const msgs = Array.isArray(turns[t]?.messages) ? turns[t].messages : [];
    for (let i = msgs.length - 1; i >= 0; i -= 1) {
      const msg = msgs[i];
      if (msg?.role === "agent" && typeof msg.text === "string" && msg.text.trim()) {
        return msg.text.trim();
      }
    }
  }
  return "";
}

function latestProgressText(snapshot) {
  const list = Array.isArray(snapshot?.progress) ? snapshot.progress : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const txt = String(list[i]?.text ?? "").trim();
    if (txt) return txt.slice(0, 240);
  }
  return "";
}

/** Readable form of `pendingQuestions` from `/v1/thread/read`; `request.questions[]` holds the prompts. */
export function summarizePendingQuestions(snapshot) {
  const pending = Array.isArray(snapshot?.pendingQuestions) ? snapshot.pendingQuestions : [];
  return pending
    .flatMap((item) => (Array.isArray(item?.request?.questions) ? item.request.questions : [item?.request]))
    .map((question) => ({
      prompt: String(question?.question ?? question?.prompt ?? question?.title ?? question?.header ?? "").trim().slice(0, 400),
      options: (Array.isArray(question?.options) ? question.options : [])
        .map((option) => String(option?.label ?? option ?? "").trim().slice(0, 120))
        .filter(Boolean)
        .slice(0, 8),
    }))
    .slice(0, 4);
}

export class SessionAssistManager {
  constructor({
    dataDir,
    home = os.homedir(),
    platform = process.platform,
    codexHostDataDir = "",
    env = process.env,
    fetchImpl = fetch,
    describeHarness = null,
  }) {
    this.dataDir = dataDir;
    this.home = home;
    this.platform = platform;
    this.codexHostDataDir = codexHostDataDir;
    this.env = env;
    this.fetchImpl = fetchImpl;
    this.describeHarness = typeof describeHarness === "function" ? describeHarness : null;
    this.harnessMetaCache = new Map();
    this.preferredHarnessId = "";
    this.ephemeralWorkDir = "";
    this.workDirPromise = null;
    this.infoCache = null;
    this.jobs = new Map();
  }

  async #resolveHarnessEntry(id) {
    const cleanId = String(id ?? "").trim();
    if (!cleanId) return { id: "", name: "CodexHost" };
    const cached = this.harnessMetaCache.get(cleanId);
    if (cached) return cached;
    let entry = { id: cleanId, name: formatHarnessLabel(cleanId) };
    if (this.describeHarness) {
      let timer;
      try {
        const described = await Promise.race([
          Promise.resolve(this.describeHarness(cleanId)),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("describe timeout")), HARNESS_DESCRIBE_TIMEOUT_MS);
            timer.unref?.();
          }),
        ]);
        const name =
          typeof described?.name === "string" && described.name.trim()
            ? described.name.trim()
            : typeof described?.displayName === "string" && described.displayName.trim()
              ? described.displayName.trim()
              : typeof described?.label === "string" && described.label.trim()
                ? described.label.trim()
                : "";
        if (name) {
          entry = { id: cleanId, name };
        }
      } catch {
        // Gracefully fall back to static label map on older hosts or timeout
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    this.harnessMetaCache.set(cleanId, entry);
    return entry;
  }

  async #getConnection() {
    return await discoverCodexHostConnection({
      dataDir: this.dataDir,
      home: this.home,
      platform: this.platform,
      codexHostDataDir: this.codexHostDataDir,
      env: this.env,
    });
  }

  async #ensureWorkDir() {
    if (this.ephemeralWorkDir) return this.ephemeralWorkDir;
    if (!this.workDirPromise) {
      this.workDirPromise = (async () => {
        const dir = await mkdtemp(path.join(os.tmpdir(), "kb-assist-"));
        if (this.platform !== "win32") {
          await chmod(dir, 0o700).catch(() => {});
        }
        this.ephemeralWorkDir = dir;
        return dir;
      })().finally(() => {
        this.workDirPromise = null;
      });
    }
    return await this.workDirPromise;
  }

  #pruneJobs() {
    const now = Date.now();
    for (const [id, job] of this.jobs.entries()) {
      if (now - job.updatedAt > JOB_TTL_MS && job.state !== "running") {
        this.jobs.delete(id);
      }
    }
    if (this.jobs.size <= MAX_STORED_JOBS) return;
    const ordered = [...this.jobs.values()].sort((a, b) => a.createdAt - b.createdAt);
    for (const job of ordered) {
      if (this.jobs.size <= MAX_STORED_JOBS) break;
      if (job.state !== "running") this.jobs.delete(job.id);
    }
  }

  async getInfo({ forceRefresh = false } = {}) {
    const now = Date.now();
    if (!forceRefresh && this.infoCache && now - this.infoCache.fetchedAt < INFO_CACHE_TTL_MS) {
      return this.infoCache.value;
    }
    const connection = await this.#getConnection();
    if (!connection) {
      const value = {
        available: false,
        reason: "CREDENTIALS_NOT_FOUND",
        message: "未检测到运行中的 CodexHost 本地会话接口（cli-credentials.json）。",
        harnesses: [],
        defaultHarnessId: "",
      };
      this.infoCache = { fetchedAt: now, value };
      return value;
    }

    try {
      const res = await postCodexHostJson(connection, "/v1/harness/list", {}, {
        timeoutMs: 6000,
        fetchImpl: this.fetchImpl,
      });
      const ids = [...new Set((Array.isArray(res?.harnesses) ? res.harnesses : []).map((x) => String(x || "").trim()).filter(Boolean))];
      // Bounded concurrency (<= 6) respects CodexHost backend harness lane limit (16)
      const harnesses = await runBoundedPool(ids, MAX_HARNESS_DESCRIBE_CONCURRENCY, (id) =>
        this.#resolveHarnessEntry(id),
      );
      const defaultHarnessId =
        (this.preferredHarnessId && ids.includes(this.preferredHarnessId) && this.preferredHarnessId) ||
        (ids.includes("codex") ? "codex" : ids[0] || "");
      const value =
        harnesses.length > 0
          ? { available: true, reason: null, message: "", harnesses, defaultHarnessId }
          : {
              available: false,
              reason: "NO_HARNESS_AVAILABLE",
              message: "CodexHost 当前没有可用的会话 Agent（Harness）。",
              harnesses: [],
              defaultHarnessId: "",
            };
      this.infoCache = { fetchedAt: now, value };
      return value;
    } catch (err) {
      const value = {
        available: false,
        reason: err?.code || "HOST_UNREACHABLE",
        message: err instanceof Error ? err.message : String(err),
        harnesses: [],
        defaultHarnessId: "",
      };
      this.infoCache = { fetchedAt: now, value };
      return value;
    }
  }

  async start({
    files = [],
    knowledgeBases = [],
    targetKbSlug = "",
    userPrompt = "",
    harnessId = "",
    previousDraft = null,
    followUpInstruction = "",
  } = {}) {
    this.#pruneJobs();
    if (!files.length && !String(userPrompt ?? "").trim() && !previousDraft) {
      throw new Error("Please select at least one file/path or describe what to index");
    }

    const connection = await this.#getConnection();
    if (!connection) {
      throw new Error("未检测到运行中的 CodexHost 本地会话接口（cli-credentials.json），请确认 CodexHost 正在运行。");
    }

    const listRes = await postCodexHostJson(connection, "/v1/harness/list", {}, {
      timeoutMs: 8000,
      fetchImpl: this.fetchImpl,
    });
    const ids = [...new Set((Array.isArray(listRes?.harnesses) ? listRes.harnesses : []).map((x) => String(x || "").trim()).filter(Boolean))];
    if (!ids.length) {
      throw new Error("CodexHost 当前没有可用的会话 Agent（Harness）。");
    }

    const requested = String(harnessId ?? "").trim();
    const chosenId =
      (requested && ids.includes(requested) && requested) ||
      (this.preferredHarnessId && ids.includes(this.preferredHarnessId) && this.preferredHarnessId) ||
      (ids.includes("codex") ? "codex" : ids[0]);
    this.preferredHarnessId = chosenId;

    const cwd = await this.#ensureWorkDir();
    const jobId = `kbj_${crypto.randomBytes(6).toString("hex")}`;
    const task = buildKnowledgeAssistPrompt({
      files,
      knowledgeBases,
      targetKbSlug,
      userPrompt,
      previousDraft,
      followUpInstruction,
    });

    const started = await postCodexHostJson(
      connection,
      "/v1/delegate/start",
      {
        harnessId: chosenId,
        cwd,
        taskName: followUpInstruction ? "外脑知识索引微调" : "外脑知识库会话协助导入",
        task,
        requestId: jobId,
      },
      { timeoutMs: 20_000, fetchImpl: this.fetchImpl },
    );

    const threadId = String(started?.threadId ?? "").trim();
    if (!threadId) throw new Error("CodexHost session started without returning a threadId");

    const resolvedHarnessId = String(started?.harnessId || chosenId);
    const harnessEntry = await this.#resolveHarnessEntry(resolvedHarnessId);
    const now = Date.now();
    const job = {
      id: jobId,
      state: "running",
      threadStatus: String(started?.status || "running"),
      threadId,
      harnessId: resolvedHarnessId,
      harnessName: harnessEntry.name,
      deepLink: String(started?.deepLink || `codex://threads/${threadId}`),
      progress: "",
      needsInput: false,
      pendingQuestions: [],
      deadlineAt: now + MAX_SESSION_DURATION_MS,
      files,
      defaultKbSlug: targetKbSlug,
      result: null,
      error: null,
      createdAt: now,
      updatedAt: now,
      connection,
    };
    this.jobs.set(jobId, job);
    return this.#serializeJob(job);
  }

  async poll({ jobId } = {}) {
    const job = this.jobs.get(String(jobId ?? "").trim());
    if (!job) throw new Error("Session assist job not found");
    if (job.state !== "running") return this.#serializeJob(job);

    if (Date.now() > job.deadlineAt) {
      const unanswered = job.needsInput;
      await this.cancel({ jobId: job.id });
      job.state = "error";
      job.error = unanswered
        ? "会话一直在等待你的回答，已自动取消。"
        : "会话协助导入超时（超过 10 分钟），已自动取消。";
      return this.#serializeJob(job);
    }

    const conn = (await this.#getConnection()) || job.connection;
    if (!conn) {
      job.state = "error";
      job.error = "CodexHost 本地会话连接已断开。";
      return this.#serializeJob(job);
    }
    job.connection = conn;

    const snapshot = await postCodexHostJson(
      conn,
      "/v1/thread/read",
      { threadId: job.threadId, view: "result" },
      { timeoutMs: 15_000, fetchImpl: this.fetchImpl },
    );
    if (job.state !== "running") return this.#serializeJob(job);

    job.updatedAt = Date.now();
    job.threadStatus = String(snapshot?.status || job.threadStatus || "running");
    const prog = latestProgressText(snapshot);
    if (prog) job.progress = prog;
    job.pendingQuestions = summarizePendingQuestions(snapshot);
    job.needsInput = job.threadStatus === "running" && job.pendingQuestions.length > 0;
    if (job.needsInput) {
      job.deadlineAt = Math.min(Date.now() + MAX_SESSION_DURATION_MS, job.createdAt + MAX_SESSION_LIFETIME_MS);
    }

    if (job.threadStatus === "completed") {
      let rawText =
        snapshot?.result?.availability === "available" && typeof snapshot.result.text === "string"
          ? snapshot.result.text.trim()
          : "";
      if (!rawText) {
        try {
          const msgSnap = await postCodexHostJson(
            conn,
            "/v1/thread/read",
            { threadId: job.threadId, view: "messages" },
            { timeoutMs: 15_000, fetchImpl: this.fetchImpl },
          );
          rawText = extractAgentTextFromMessagesSnapshot(msgSnap);
        } catch {
          // handled below
        }
      }
      if (!rawText) {
        job.state = "error";
        job.error = snapshot?.result?.message || "会话已完成，但未返回可解析的索引草案文本。";
        return this.#serializeJob(job);
      }
      try {
        const normalized = normalizeAssistResult(rawText, {
          fallbackFiles: job.files,
          defaultKbSlug: job.defaultKbSlug,
        });
        job.state = "completed";
        job.result = {
          ...normalized,
          harnessId: job.harnessId,
          harnessName: job.harnessName,
          threadId: job.threadId,
          deepLink: job.deepLink,
        };
      } catch (err) {
        job.state = "error";
        job.error = `解析会话返回的索引草案失败：${err instanceof Error ? err.message : String(err)}`;
      }
      return this.#serializeJob(job);
    }

    if (job.threadStatus === "failed" || job.threadStatus === "interrupted") {
      job.state = "error";
      job.error =
        snapshot?.result?.message ||
        snapshot?.result?.text ||
        (job.threadStatus === "interrupted" ? "会话已被中断。" : "会话执行失败。");
    }
    return this.#serializeJob(job);
  }

  async cancel({ jobId, timeoutMs = 8000 } = {}) {
    const job = this.jobs.get(String(jobId ?? "").trim());
    if (!job) return { cancelled: true };
    const wasRunning = job.state === "running";
    job.state = "cancelled";
    job.updatedAt = Date.now();
    if (wasRunning && job.threadId) {
      const conn = (await this.#getConnection()) || job.connection;
      if (conn) {
        await postCodexHostJson(conn, "/v1/thread/cancel", { threadId: job.threadId }, {
          timeoutMs,
          fetchImpl: this.fetchImpl,
        }).catch(() => {});
      }
    }
    return { cancelled: true, job: this.#serializeJob(job) };
  }

  async dispose({ timeoutMs = 450 } = {}) {
    const pending = [];
    for (const job of this.jobs.values()) {
      if (job.state === "running") pending.push(this.cancel({ jobId: job.id, timeoutMs }).catch(() => {}));
    }
    if (pending.length) {
      let timer;
      await Promise.race([
        Promise.allSettled(pending),
        new Promise((resolve) => {
          timer = setTimeout(resolve, timeoutMs);
          timer.unref?.();
        }),
      ]);
      if (timer) clearTimeout(timer);
    }
    this.jobs.clear();
    if (this.ephemeralWorkDir) {
      await rm(this.ephemeralWorkDir, { recursive: true, force: true }).catch(() => {});
      this.ephemeralWorkDir = "";
    }
  }

  #serializeJob(job) {
    return {
      jobId: job.id,
      state: job.state,
      threadStatus: job.threadStatus,
      threadId: job.threadId,
      harnessId: job.harnessId,
      harnessName: job.harnessName,
      deepLink: job.deepLink,
      progress: job.progress,
      needsInput: job.state === "running" && job.needsInput,
      pendingQuestions: job.state === "running" ? job.pendingQuestions : [],
      elapsedMs: Math.max(0, Date.now() - job.createdAt),
      result: job.result,
      error: job.error,
    };
  }
}
