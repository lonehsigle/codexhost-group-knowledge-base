/**
 * Read-only bridge to sibling CodexHost extension `group-memory` (Memory Library)
 * plus conflict-free Group Shared Memory navigation card projection (`<!-- group-kb:... -->`).
 *
 * Design boundaries:
 * - Strictly read-only access to `$CODEXHOST_DATA_DIR/host-extension-data/group-memory/memory.sqlite`
 *   using short-lived `DatabaseSync(dbPath, { readOnly: true })` handles (never writes or locks).
 * - Uses an independent HTML comment marker (`<!-- group-kb:v1:<gap>:<sha256> --> ... <!-- group-kb:end -->`)
 *   so it coexists cleanly with `group-memory`'s `<!-- group-memory:... -->` section and human notes.
 */

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const MEMORY_WEIGHTS = {
  rule: 4,
  correction: 3.6,
  decision: 3,
  error: 2.8,
  pattern: 2.4,
  state: 1.8,
};

export const MEMORY_KIND_LABELS = {
  "zh-CN": {
    rule: "规则",
    correction: "纠错",
    decision: "决策",
    error: "错误",
    pattern: "经验",
    state: "状态",
  },
  en: {
    rule: "Rule",
    correction: "Correction",
    decision: "Decision",
    error: "Error",
    pattern: "Pattern",
    state: "State",
  },
};

const OVERRIDE_KINDS = new Set(["correction", "rule", "decision"]);
const KB_MARKER_PREFIX = "<!-- group-kb:";
const KB_MARKER_END = `${KB_MARKER_PREFIX}end -->`;
const GROUP_MEMORY_MARKER_PREFIX = "<!-- group-memory:";
const GROUP_TASK_BOARD_MARKER_START = "<!-- group-task-board:start -->";

function sha256Hex(text) {
  return createHash("sha256").update(String(text || "")).digest("hex");
}

function tokenizeText(raw) {
  const cleaned = String(raw ?? "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, " ")
    .trim();
  if (!cleaned) return [];
  const words = cleaned.split(/\s+/u).filter(Boolean);
  const terms = new Set();
  for (const w of words) {
    if (w.length >= 2) terms.add(w);
    if (/[\u4e00-\u9fff]/u.test(w)) {
      const cjk = w.replace(/[^\u4e00-\u9fff]/gu, "");
      if (cjk.length >= 2) {
        for (let i = 0; i < cjk.length - 1; i += 1) {
          terms.add(cjk.slice(i, i + 2));
        }
      }
    }
  }
  return [...terms].slice(0, 32);
}

/**
 * Mirrors `group-memory`'s exact ranking & decay math so we can detect
 * high-value, decaying, and 4 KiB-overflow entries accurately.
 */
export function rankGroupMemoryItems(items, lastSeq = 0, now = Date.now()) {
  if (!Array.isArray(items)) return [];
  const ranked = items
    .map((item) => {
      const kind = Object.hasOwn(MEMORY_WEIGHTS, item?.kind) ? item.kind : "pattern";
      const helpful = Number(item?.helpful || 0);
      const harmful = Number(item?.harmful || 0);
      const pinned = Boolean(item?.pinned);
      const archived = Boolean(item?.archived);
      const updated = Number(item?.updated || now);
      const seq = Number(item?.seq || 0);
      const age = Math.max(0, now - updated) / 86_400_000;
      const elapsed = seq && lastSeq ? Math.max(0, lastSeq - seq) : 0;
      const periods = kind === "rule" ? 0 : kind === "state" ? age / 3 + elapsed / 40 : age / 30;
      const weight = MEMORY_WEIGHTS[kind] + 1.6 * Math.log1p(Math.max(0, helpful)) - 2.8 * Math.max(0, harmful);
      const flagged = !pinned && harmful >= 2 && harmful > helpful;
      const score = pinned ? 1000 + Math.max(0, weight) : Math.max(0.05, weight) * 0.5 ** periods;
      const salience = flagged || archived ? 0 : Math.round(score * 100) / 100;
      const active = salience >= 0.45;
      const isDecaying = !pinned && !archived && kind !== "rule" && active && salience < 1.8;
      return {
        id: String(item?.id || ""),
        kind,
        text: String(item?.text || "").trim(),
        helpful,
        harmful,
        pinned,
        archived,
        updated,
        seq,
        source: String(item?.source || ""),
        salience,
        active,
        isDecaying,
      };
    })
    .filter((item) => item.text.length > 0)
    .sort((a, b) => b.salience - a.salience || b.updated - a.updated);

  // Estimate which active entries overflow the ~3.2 KiB usable budget in 4 KiB Group Shared Memory
  let budgetUsed = 0;
  const approxLimit = 3200;
  return ranked.map((item) => {
    let isOverflow = false;
    if (item.active) {
      const lineBytes = Buffer.byteLength(`- [${item.kind}] ${item.text}\n`, "utf8");
      if (budgetUsed + lineBytes > approxLimit) {
        isOverflow = true;
      } else {
        budgetUsed += lineBytes;
      }
    }
    const isPromoteCandidate =
      !item.archived &&
      (item.pinned ||
        item.helpful >= 1 ||
        isOverflow ||
        item.isDecaying ||
        item.kind === "decision" ||
        item.kind === "pattern" ||
        item.kind === "rule");
    return {
      ...item,
      isOverflow,
      isPromoteCandidate,
    };
  });
}

export class GroupMemoryBridge {
  constructor({ hostDataDir = "", dbPath = "" } = {}) {
    this.hostDataDir = hostDataDir ? path.resolve(hostDataDir) : "";
    this.dbPath = dbPath
      ? path.resolve(dbPath)
      : this.hostDataDir
        ? path.join(this.hostDataDir, "host-extension-data", "group-memory", "memory.sqlite")
        : "";
  }

  isAvailable() {
    return Boolean(this.dbPath && existsSync(this.dbPath));
  }

  #withReadOnlyDb(fn) {
    if (!this.isAvailable()) return null;
    let db;
    try {
      db = new DatabaseSync(this.dbPath, { readOnly: true });
      try {
        db.exec("PRAGMA busy_timeout = 1500;");
      } catch {
        // Ignore if SQLite build rejects pragma in read-only mode
      }
      return fn(db);
    } catch {
      return null;
    } finally {
      try {
        db?.close();
      } catch {
        // ignore
      }
    }
  }

  getStatus() {
    if (!this.isAvailable()) {
      return {
        available: false,
        dbPath: this.dbPath,
        libraryCount: 0,
        activeItemCount: 0,
        promoteCandidateCount: 0,
      };
    }
    const stats = this.#withReadOnlyDb((db) => {
      const rows = db
        .prepare("SELECT scope, title, updated, items FROM latest ORDER BY updated DESC")
        .all();
      let activeItemCount = 0;
      let promoteCandidateCount = 0;
      for (const r of rows) {
        let items = [];
        try {
          items = JSON.parse(r.items || "[]");
        } catch {
          items = [];
        }
        const ranked = rankGroupMemoryItems(items);
        for (const it of ranked) {
          if (it.active) activeItemCount += 1;
          if (it.isPromoteCandidate) promoteCandidateCount += 1;
        }
      }
      return {
        available: true,
        dbPath: this.dbPath,
        libraryCount: rows.length,
        activeItemCount,
        promoteCandidateCount,
      };
    });
    return (
      stats || {
        available: false,
        dbPath: this.dbPath,
        libraryCount: 0,
        activeItemCount: 0,
        promoteCandidateCount: 0,
      }
    );
  }

  listLibraries() {
    const res = this.#withReadOnlyDb((db) => {
      const rows = db
        .prepare("SELECT scope, title, version, updated, items FROM latest ORDER BY updated DESC")
        .all();
      return rows.map((r) => {
        let items = [];
        try {
          items = JSON.parse(r.items || "[]");
        } catch {
          items = [];
        }
        const ranked = rankGroupMemoryItems(items);
        const scopeType = r.scope === "global" ? "global" : r.scope.split(":")[0];
        return {
          scope: r.scope,
          scopeType,
          title: r.title,
          version: Number(r.version || 0),
          updatedAt: r.updated ? new Date(Number(r.updated)).toISOString() : "",
          totalCount: ranked.length,
          activeCount: ranked.filter((x) => x.active).length,
          overflowCount: ranked.filter((x) => x.isOverflow).length,
          decayingCount: ranked.filter((x) => x.isDecaying).length,
        };
      });
    });
    return res || [];
  }

  listEntries({ scope = "", roomId = "", kind = "", query = "", onlyCandidates = false, limit = 100 } = {}) {
    const targetScope = scope
      ? String(scope).trim()
      : roomId
        ? `group:${String(roomId).trim().toLowerCase()}`
        : "";
    const qTerms = tokenizeText(query);
    const kindFilter = String(kind || "").trim().toLowerCase();

    const res = this.#withReadOnlyDb((db) => {
      const rows = targetScope
        ? db
            .prepare("SELECT scope, title, updated, items FROM latest WHERE scope = ?")
            .all(targetScope)
        : db.prepare("SELECT scope, title, updated, items FROM latest ORDER BY updated DESC").all();

      const out = [];
      for (const r of rows) {
        let items = [];
        try {
          items = JSON.parse(r.items || "[]");
        } catch {
          items = [];
        }
        const ranked = rankGroupMemoryItems(items);
        for (const it of ranked) {
          if (it.archived) continue;
          if (kindFilter && it.kind !== kindFilter) continue;
          if (onlyCandidates && !it.isPromoteCandidate) continue;
          if (qTerms.length > 0) {
            const hay = `${r.title} ${it.text} ${it.kind}`.toLowerCase();
            if (!qTerms.some((t) => hay.includes(t))) continue;
          }
          out.push({
            ...it,
            scope: r.scope,
            scopeTitle: r.title,
            updatedAt: it.updated ? new Date(it.updated).toISOString() : "",
          });
        }
      }
      out.sort((a, b) => b.salience - a.salience || b.updated - a.updated);
      return out.slice(0, Math.min(200, Math.max(1, Number(limit) || 100)));
    });
    return res || [];
  }

  /**
   * Unified search across `group-memory` for a given query & optional roomId.
   * Highlights `correction`, `rule`, and `decision` hits as potential overrides for older KB docs.
   */
  searchMemories({
    query = "",
    roomId = "",
    projectPath = "",
    includeGlobal = true,
    includeProjects = undefined,
    topK = 5,
    minScore = 0.16,
  } = {}) {
    const q = String(query || "").trim();
    if (!q || !this.isAvailable()) return [];
    const qLower = q.toLowerCase();
    const terms = tokenizeText(q);
    if (terms.length === 0) return [];

    const normRoomScope = roomId ? `group:${String(roomId).trim().toLowerCase()}` : "";
    const allowAllProjects =
      includeProjects !== undefined ? Boolean(includeProjects) : !normRoomScope;
    const normProjectPath = projectPath
      ? path.resolve(String(projectPath).trim()).replace(/\/+$/u, "").toLowerCase()
      : "";

    const hits = this.#withReadOnlyDb((db) => {
      const rows = db
        .prepare("SELECT scope, title, updated, items FROM latest ORDER BY updated DESC")
        .all();

      const scored = [];
      for (const r of rows) {
        const scopeLower = String(r.scope || "").toLowerCase();
        const isCurrentRoom = Boolean(normRoomScope && scopeLower === normRoomScope);
        const isGlobal = scopeLower === "global";
        const isProjectOrAgent = scopeLower.startsWith("project:") || scopeLower.startsWith("agent:");
        const matchesRoomProject =
          Boolean(normProjectPath) &&
          scopeLower.startsWith("project:") &&
          scopeLower.slice("project:".length).replace(/\/+$/u, "") === normProjectPath;

        // Scope isolation: never leak another group room's or unrelated project's memories when roomId is specified
        if (normRoomScope) {
          if (
            !isCurrentRoom &&
            !(includeGlobal && isGlobal) &&
            !matchesRoomProject &&
            !(allowAllProjects && isProjectOrAgent)
          ) {
            continue;
          }
        }

        let items = [];
        try {
          items = JSON.parse(r.items || "[]");
        } catch {
          items = [];
        }
        const ranked = rankGroupMemoryItems(items);
        const scopeBoost = isCurrentRoom ? 1.25 : isGlobal ? 1.0 : 0.85;

        for (const it of ranked) {
          if (it.archived || (!it.active && !it.pinned && it.salience <= 0)) continue;
          const hay = `${it.text} ${r.title}`.toLowerCase();
          let matched = 0;
          for (const t of terms) {
            if (hay.includes(t)) matched += 1;
          }
          if (matched === 0) continue;

          const overlap = matched / terms.length;
          const exactBonus = hay.includes(qLower) ? 0.25 : 0;
          const kindWeight = (MEMORY_WEIGHTS[it.kind] || 2.0) / 4.0;
          const salienceBoost = Math.min(0.2, Math.log1p(Math.min(it.salience, 20)) * 0.06);
          const rawScore = (overlap * 0.65 + exactBonus + kindWeight * 0.15 + salienceBoost) * scopeBoost;
          const score = Number(Math.min(1, rawScore).toFixed(4));
          if (score < minScore) continue;

          scored.push({
            id: it.id,
            scope: r.scope,
            scopeTitle: r.title,
            isCurrentRoom,
            kind: it.kind,
            text: it.text,
            salience: it.salience,
            helpful: it.helpful,
            harmful: it.harmful,
            pinned: it.pinned,
            isOverflow: it.isOverflow,
            isDecaying: it.isDecaying,
            isOverrideAlert: OVERRIDE_KINDS.has(it.kind) && score >= 0.28,
            updatedAt: it.updated ? new Date(it.updated).toISOString() : "",
            score,
          });
        }
      }

      scored.sort(
        (a, b) =>
          Number(b.isOverrideAlert) - Number(a.isOverrideAlert) ||
          b.score - a.score ||
          b.salience - a.salience,
      );
      return scored.slice(0, Math.min(12, Math.max(1, Number(topK) || 5)));
    });

    return hits || [];
  }

  findCluesForGap({ query = "", roomId = "", projectPath = "", limit = 3 } = {}) {
    return this.searchMemories({
      query,
      roomId,
      projectPath,
      includeGlobal: true,
      includeProjects: roomId ? false : true,
      topK: limit,
      minScore: 0.14,
    });
  }
}

/**
 * Formats an External Brain document index card into a single-line rule/decision
 * compatible with `group-memory`'s `extract()` parser (`规则：...` / `Rule: ...`).
 */
export function formatDocAsGroupMemoryLine(doc, { kind = "rule", locale = "zh-CN" } = {}) {
  const safeKind = Object.hasOwn(MEMORY_WEIGHTS, kind) ? kind : "rule";
  const isZh = String(locale || "zh-CN").toLowerCase().startsWith("zh");
  const label = isZh
    ? MEMORY_KIND_LABELS["zh-CN"][safeKind]
    : MEMORY_KIND_LABELS.en[safeKind];

  const baseText = (doc?.summary || doc?.title || "")
    .replace(/\s+/gu, " ")
    .replaceAll(GROUP_MEMORY_MARKER_PREFIX, "")
    .trim();
  const suffix = isZh
    ? `（详见外脑 [${doc?.shortId || doc?.id}] ${doc?.title || ""}）`
    : ` (see External Brain [${doc?.shortId || doc?.id}] ${doc?.title || ""})`;
  const maxBodyLen = Math.max(40, 460 - suffix.length);
  const clipped = baseText.length > maxBodyLen ? `${baseText.slice(0, maxBodyLen - 1)}…` : baseText;
  return isZh ? `${label}：${clipped}${suffix}` : `${label}: ${clipped}${suffix}`;
}

/**
 * Splits out existing `<!-- group-kb:v1:<gap>:<sha256> --> ... <!-- group-kb:end -->` block
 * without touching `<!-- group-memory:... -->` or manual user notes.
 */
export function splitKbNavSection(content, roomId) {
  const text = String(content ?? "");
  const scopeKey = `group:${String(roomId || "").trim().toLowerCase()}`;
  const start = text.indexOf(KB_MARKER_PREFIX);
  if (start === -1) {
    return { before: text, after: "", found: false, edited: false };
  }
  const end = text.indexOf(KB_MARKER_END, start);
  const header = text
    .slice(start)
    .match(/^<!-- group-kb:v1:([0-2]):([a-f0-9]{64}) -->\n/u);
  if (!header || end <= start || text.indexOf(KB_MARKER_PREFIX, start + 1) !== end) {
    return { before: text, after: "", found: true, edited: true };
  }
  const body = text.slice(start + header[0].length, end);
  const after = text.slice(end + KB_MARKER_END.length);
  const gap = Number(header[1]);
  if (after.includes(KB_MARKER_PREFIX) || sha256Hex(scopeKey + body) !== header[2]) {
    return { before: text, after: "", found: true, edited: true };
  }
  const before = text.slice(0, start);
  const trimmedBefore =
    gap && before.endsWith("\n".repeat(gap)) ? before.slice(0, -gap) : before;
  return { before: trimmedBefore, after, found: true, edited: false };
}

function sanitizeNavInlineText(text, maxLen = 80) {
  return String(text ?? "")
    .replace(/<!--/gu, "")
    .replace(/-->/gu, "")
    .replace(/[\r\n]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim()
    .slice(0, maxLen);
}

/**
 * Builds a compact, high-signal External Brain Navigation Card for Group Shared Memory.
 * Designed to fit comfortably alongside `group-memory` inside CodexHost's ~4 KiB limit.
 */
export function buildKbNavigationCardBody({
  roomId = "",
  mountedKbs = [],
  topDocs = [],
  openGapCount = 0,
  locale = "zh-CN",
  maxBytes = 900,
  compactLevel = "full",
} = {}) {
  const isZh = String(locale || "zh-CN").toLowerCase().startsWith("zh");
  const safeRoomId = sanitizeNavInlineText(roomId, 64);
  const lines = [];
  lines.push(isZh ? "### 外脑知识库导航（External Brain MCP）" : "### External Brain Knowledge Base (MCP)");

  if (compactLevel === "minimal") {
    const names = mountedKbs
      .slice(0, 3)
      .map((kb) => `${sanitizeNavInlineText(kb.name, 24)}(\`/${sanitizeNavInlineText(kb.slug, 24)}\`)`)
      .join("、");
    lines.push(
      isZh
        ? `- 外脑：${names || "未挂载"}；查资料调 \`kb_search(query, roomId="${safeRoomId}")\``
        : `- KBs: ${names || "none"}; query via \`kb_search(query, roomId="${safeRoomId}")\``,
    );
    return `${lines.join("\n")}\n`;
  }

  if (mountedKbs.length === 0) {
    lines.push(
      isZh
        ? "- 当前群尚未挂载外脑知识库；可在插件页勾选挂载。"
        : "- No knowledge base mounted for this group yet.",
    );
  } else {
    const kbLimit = compactLevel === "compact" ? 3 : 4;
    const kbSummary = mountedKbs
      .slice(0, kbLimit)
      .map((kb) => {
        const safeName = sanitizeNavInlineText(kb.name, 36);
        const safeSlug = sanitizeNavInlineText(kb.slug, 36);
        const safeCtx =
          compactLevel === "full" && kb.agentContext
            ? sanitizeNavInlineText(kb.agentContext, 48)
            : "";
        const ctxHint = safeCtx ? `：${safeCtx}` : "";
        return `**${safeName}**(\`/${safeSlug}\`, ${kb.docCount ?? kb.stats?.docCount ?? 0}卡${ctxHint})`;
      })
      .join("；");
    lines.push(isZh ? `- 已挂载：${kbSummary}` : `- Mounted: ${kbSummary}`);
  }

  // Include top high-signal docs / Folder MOCs within byte budget
  const ruleLine =
    compactLevel === "compact"
      ? isZh
        ? `- 检索：\`kb_search(query, roomId="${safeRoomId}")\` → \`kb_batch_get\` / 直读 PDF \`filePath\`。`
        : `- Search: \`kb_search(query, roomId="${safeRoomId}")\` → \`kb_batch_get\` / PDF \`filePath\`.`
      : isZh
        ? `- 检索守则：查规范/PDF/目录先调 \`kb_search(query, roomId="${safeRoomId}")\` → \`kb_batch_get\` → \`kb_read_content\`；PDF 直接读返回的 \`filePath\`。${openGapCount > 0 ? `（待补缺口 ${openGapCount}）` : ""}`
        : `- Workflow: call \`kb_search(query, roomId="${safeRoomId}")\` → \`kb_batch_get\` → \`kb_read_content\`; read PDFs via \`filePath\`.${openGapCount > 0 ? ` (${openGapCount} open gaps)` : ""}`;
  lines.push(ruleLine);

  const docLimit = compactLevel === "compact" ? 2 : 6;
  const selectedDocs = [];
  for (const d of topDocs.slice(0, docLimit)) {
    const safeTitle = sanitizeNavInlineText(d.title, 60);
    const safeShort = sanitizeNavInlineText(d.shortId, 24);
    const line = `  - \`[${safeShort}]\` ${safeTitle}`;
    const candidate = `${[...lines, isZh ? "- 权威速查：" : "- Key Index Cards:", ...selectedDocs, line].join("\n")}\n`;
    if (Buffer.byteLength(candidate, "utf8") > maxBytes) break;
    selectedDocs.push(line);
  }
  if (selectedDocs.length > 0) {
    lines.push(isZh ? "- 权威速查：" : "- Key Index Cards:");
    lines.push(...selectedDocs);
  }

  return `${lines.join("\n")}\n`;
}

/**
 * Dynamically adapts navigation card verbosity (full -> compact -> minimal)
 * to fit within remaining byte budget alongside human notes and `group-memory`.
 */
export function buildAdaptiveKbNavCard({
  roomId = "",
  currentContent = "",
  mountedKbs = [],
  topDocs = [],
  openGapCount = 0,
  locale = "zh-CN",
  limit = 4096,
  maxBytes = 900,
  remove = false,
} = {}) {
  if (remove) {
    return {
      compactLevel: "removed",
      sectionBody: "",
      ...projectKbNavCard({ roomId, currentContent, sectionBody: "", limit, remove: true }),
    };
  }
  const safeLimit = Number.isInteger(limit) && limit >= 1024 && limit <= 262144 ? limit : 4096;
  const split = splitKbNavSection(currentContent, roomId);
  if (split.edited) {
    return {
      compactLevel: "full",
      sectionBody: "",
      ...projectKbNavCard({ roomId, currentContent, sectionBody: "", limit: safeLimit }),
    };
  }
  const baseBytes = Buffer.byteLength(`${split.before}${split.after}`, "utf8");
  const markerOverhead = 120; // `<!-- group-kb:v1:2:<64-hex> -->\n` + `<!-- group-kb:end -->` + gap
  const availableBodyBytes = Math.max(0, safeLimit - baseBytes - markerOverhead);

  const attempts = [
    { level: "full", budget: Math.min(Number(maxBytes) || 900, Math.max(200, availableBodyBytes)) },
    { level: "compact", budget: Math.min(560, Math.max(160, availableBodyBytes)) },
    { level: "minimal", budget: Math.min(320, Math.max(120, availableBodyBytes)) },
  ];

  let lastResult = null;
  for (const attempt of attempts) {
    const body = buildKbNavigationCardBody({
      roomId,
      mountedKbs,
      topDocs,
      openGapCount,
      locale,
      maxBytes: attempt.budget,
      compactLevel: attempt.level,
    });
    const projection = projectKbNavCard({
      roomId,
      currentContent,
      sectionBody: body,
      limit: safeLimit,
      remove: false,
    });
    lastResult = { compactLevel: attempt.level, sectionBody: body, ...projection };
    if (projection.ok) return lastResult;
  }
  return lastResult;
}

/**
 * Projects the independent `<!-- group-kb:... -->` section into a Group Shared Memory document
 * without disturbing `<!-- group-memory:... -->` or manual user notes.
 */
export function projectKbNavCard({
  roomId,
  currentContent = "",
  sectionBody = "",
  limit = 4096,
  remove = false,
} = {}) {
  const scopeKey = `group:${String(roomId || "").trim().toLowerCase()}`;
  const content = String(currentContent ?? "");
  const safeLimit = Number.isInteger(limit) && limit >= 1024 && limit <= 262144 ? limit : 4096;
  const hasGroupMemorySection = content.includes(GROUP_MEMORY_MARKER_PREFIX);
  const hasTaskBoardSection = content.includes(GROUP_TASK_BOARD_MARKER_START);

  const split = splitKbNavSection(content, roomId);
  if (split.edited) {
    return {
      ok: false,
      error: "edited",
      message:
        "群共享记忆中的外脑导航段落已被手工修改，为避免覆盖你的编辑，请先清理 <!-- group-kb:... --> 标记后再重试。",
      hasGroupMemorySection,
      hasTaskBoardSection,
      hasExistingKbSection: true,
      limit: safeLimit,
      currentBytes: Buffer.byteLength(content, "utf8"),
    };
  }

  const { before, after } = split;
  const gap = !before || before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
  const wrap = (body) =>
    `${gap}${KB_MARKER_PREFIX}v1:${gap.length}:${sha256Hex(scopeKey + body)} -->\n${body}${KB_MARKER_END}`;

  const wrappedSection = remove || !sectionBody ? "" : wrap(sectionBody);
  const nextRaw = `${before}${wrappedSection}${after}`;
  const next = nextRaw.trim() ? nextRaw : "";
  const nextBytes = Buffer.byteLength(next, "utf8");
  const sectionBytes = Buffer.byteLength(wrappedSection, "utf8");

  if (nextBytes > safeLimit) {
    return {
      ok: false,
      error: "full",
      message: `写入后将超出群共享记忆上限（${nextBytes} / ${safeLimit} 字节），请精简内容或腾出空间。`,
      next,
      bytes: nextBytes,
      sectionBytes,
      limit: safeLimit,
      changed: next !== content,
      hasGroupMemorySection,
      hasTaskBoardSection,
      hasExistingKbSection: split.found,
    };
  }

  return {
    ok: true,
    next,
    sectionPreview: wrappedSection,
    bytes: nextBytes,
    currentBytes: Buffer.byteLength(content, "utf8"),
    sectionBytes,
    limit: safeLimit,
    changed: next !== content,
    hasGroupMemorySection,
    hasTaskBoardSection,
    hasExistingKbSection: split.found,
  };
}
