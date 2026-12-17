/**
 * Dual-mode External Brain retrieval engine:
 *
 * 1. Zero-Config External Brain Index mode (default when no Embedding model is configured):
 *    - FTS5 trigram recall + multilingual (CJK + Latin) token/substring scoring across
 *      Title, MaxKB-style Related Problems, Tags, Outline/Page hints, Summary, Notes, and
 *      optional Markdown segments.
 *    - Never requires an embedding API or heavy PDF parsing.
 *
 * 2. Vector / Hybrid RAG mode (automatically activated once an Embedding model is configured):
 *    - Embeds query and scans Float32Array BLOB vectors stored in node:sqlite (covering both
 *      Index Cards of unparsed PDFs and Markdown chunks).
 *    - Combines Keyword + Vector rankings via Reciprocal Rank Fusion (RRF), plus optional Rerank.
 */

import { embedTexts, rerankTexts } from "./models.mjs";
import { extractTaskShortIdFromStagingDoc } from "./store.mjs";

export function cosineSimilarity(a, b) {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i += 1) {
    const va = a[i];
    const vb = b[i];
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom > 0 ? dot / denom : 0;
}

/**
 * Extracts robust search tokens supporting English/numbers and Chinese (whole chunks + 2-char bigrams).
 */
export function tokenizeQuery(rawQuery) {
  const clean = String(rawQuery ?? "").trim().toLowerCase();
  if (!clean) return { raw: "", phrases: [], tokens: [] };

  const phrases = clean
    .split(/[\s,，。；;、?!？！:：|/\\()[\]{}"'<>]+/u)
    .map((s) => s.trim())
    .filter(Boolean);

  const tokenSet = new Set();
  for (const p of phrases) {
    tokenSet.add(p);
    // Split mixed CJK + ASCII sequences
    const asciiParts = p.match(/[a-z0-9._-]{2,}/gu) || [];
    for (const a of asciiParts) tokenSet.add(a);

    const cjkParts = p.match(/[\u4e00-\u9fff]+/gu) || [];
    for (const cjk of cjkParts) {
      if (cjk.length <= 4) {
        tokenSet.add(cjk);
      } else {
        tokenSet.add(cjk);
        for (let i = 0; i < cjk.length - 1; i += 1) {
          tokenSet.add(cjk.slice(i, i + 2));
        }
      }
      // Also add 2-char bigrams for 3-4 char Chinese compounds so partial matches still hit
      if (cjk.length >= 3 && cjk.length <= 4) {
        for (let i = 0; i < cjk.length - 1; i += 1) {
          tokenSet.add(cjk.slice(i, i + 2));
        }
      }
    }
  }

  return {
    raw: clean,
    phrases,
    tokens: [...tokenSet].slice(0, 32),
  };
}

function escapeFtsTrigramTerm(term) {
  const cleaned = String(term ?? "").replace(/"/gu, "").trim();
  if (cleaned.length < 3) return null;
  return `"${cleaned}"`;
}

/**
 * Queries SQLite FTS5 trigram tables using native bm25() column weights and returns
 * a normalized Map<docId, bm25Score in (0, 1]>. Falls back gracefully on short queries.
 */
function queryFtsBm25Scores(db, kbIds, phrases) {
  const ftsTerms = phrases.map(escapeFtsTrigramTerm).filter(Boolean).slice(0, 8);
  const scoreMap = new Map();
  if (!ftsTerms.length || !kbIds.length) return scoreMap;
  const matchExpr = ftsTerms.join(" OR ");
  const placeholders = kbIds.map(() => "?").join(", ");

  const recordRaw = (docId, rawBm25, rankIdx = 0, scale = 5.5) => {
    const mag = Math.abs(Number(rawBm25) || 0);
    // In tiny KBs (1-5 docs), SQLite FTS5 clamps IDF near 1e-6 when df >= N/2.
    // Combine rank-order signal with BM25 magnitude so authentic FTS5 hits never underflow to 0.
    const magSignal = mag > 0 ? 1 - Math.exp(-mag / scale) : 0;
    const rankSignal = 1 / (1 + rankIdx * 0.35);
    const norm = Math.min(1, 0.45 * rankSignal + 0.55 * magSignal);
    const prev = scoreMap.get(docId) || 0;
    if (norm > prev) scoreMap.set(docId, Number(norm.toFixed(4)));
  };

  try {
    // docs_fts columns: doc_id(UNINDEXED), kb_id(UNINDEXED), title, summary, outline_text, tags_text, problems_text, notes, file_path
    const docRows = db
      .prepare(
        `SELECT doc_id, bm25(docs_fts, 0.0, 0.0, 4.0, 2.0, 2.2, 3.0, 3.5, 1.2, 1.0) AS rank
         FROM docs_fts
         WHERE kb_id IN (${placeholders}) AND docs_fts MATCH ?
         ORDER BY rank ASC
         LIMIT 80`,
      )
      .all(...kbIds, matchExpr);
    for (let i = 0; i < docRows.length; i += 1) {
      recordRaw(docRows[i].doc_id, docRows[i].rank, i, 6.0);
    }
  } catch {
    // Non-fatal FTS5 fallback
    try {
      const fallbackRows = db
        .prepare(
          `SELECT doc_id FROM docs_fts WHERE kb_id IN (${placeholders}) AND docs_fts MATCH ? LIMIT 80`,
        )
        .all(...kbIds, matchExpr);
      for (let i = 0; i < fallbackRows.length; i += 1) {
        recordRaw(fallbackRows[i].doc_id, 2.5, i, 6.0);
      }
    } catch {
      // ignore
    }
  }

  try {
    // segments_fts columns: segment_id(UNINDEXED), doc_id(UNINDEXED), kb_id(UNINDEXED), heading, content
    const segRows = db
      .prepare(
        `SELECT doc_id, MIN(bm25(segments_fts, 0.0, 0.0, 0.0, 2.5, 1.0)) AS rank
         FROM segments_fts
         WHERE kb_id IN (${placeholders}) AND segments_fts MATCH ?
         GROUP BY doc_id
         ORDER BY rank ASC
         LIMIT 80`,
      )
      .all(...kbIds, matchExpr);
    for (let i = 0; i < segRows.length; i += 1) {
      recordRaw(segRows[i].doc_id, segRows[i].rank, i, 6.5);
    }
  } catch {
    // Non-fatal FTS5 fallback
  }

  return scoreMap;
}

function scoreFieldMatch(text, { raw, phrases, tokens }) {
  const hay = String(text ?? "").toLowerCase();
  if (!hay) return 0;
  let score = 0;
  if (raw.length >= 2 && hay.includes(raw)) {
    score += 1.0;
  }
  let phraseHits = 0;
  for (const p of phrases) {
    if (p.length >= 1 && hay.includes(p)) phraseHits += 1;
  }
  if (phrases.length > 0) {
    score += 0.75 * (phraseHits / phrases.length);
  }
  let tokenHits = 0;
  for (const tok of tokens) {
    if (hay.includes(tok)) tokenHits += 1;
  }
  if (tokens.length > 0) {
    score += 0.55 * (tokenHits / tokens.length);
  }
  return Math.min(1.5, score);
}

function scoreDocumentKeyword(doc, segments, parsedQuery, ftsScoreMap, parsedIntent = null) {
  const reasons = [];
  const titleScore = scoreFieldMatch(doc.title, parsedQuery);
  if (titleScore > 0) reasons.push("title");

  let bestProblemScore = 0;
  let matchedProblem = null;
  for (const p of doc.problems || []) {
    const s = scoreFieldMatch(p.question, parsedQuery);
    if (s > bestProblemScore) {
      bestProblemScore = s;
      matchedProblem = p.question;
    }
  }
  if (bestProblemScore > 0) reasons.push("problem");

  const tagsScore = scoreFieldMatch((doc.tags || []).join(" "), parsedQuery);
  if (tagsScore > 0) reasons.push("tags");

  const outlineText = (doc.outline || []).map((o) => `${o.hint} ${o.title}`).join(" ");
  const outlineScore = scoreFieldMatch(outlineText, parsedQuery);
  if (outlineScore > 0) reasons.push("outline");

  const summaryScore = scoreFieldMatch(doc.summary, parsedQuery);
  if (summaryScore > 0) reasons.push("summary");

  const notesScore = scoreFieldMatch(doc.notes, parsedQuery);
  if (notesScore > 0) reasons.push("notes");

  const pathScore = scoreFieldMatch(doc.filePath, parsedQuery);
  if (pathScore > 0) reasons.push("path");

  let bestSegment = null;
  let bestSegmentScore = 0;
  for (const seg of segments || []) {
    if (!seg.enabled || seg.kind !== "chunk") continue;
    const s =
      scoreFieldMatch(seg.heading, parsedQuery) * 1.2 +
      scoreFieldMatch(seg.content, parsedQuery);
    if (s > bestSegmentScore) {
      bestSegmentScore = s;
      bestSegment = seg;
    }
  }
  if (bestSegmentScore > 0) reasons.push("chunk");

  const bm25Score = ftsScoreMap.get(doc.id) || 0;
  if (bm25Score > 0) reasons.push("bm25");

  let weighted =
    titleScore * 3.0 +
    bestProblemScore * 2.8 +
    tagsScore * 2.2 +
    outlineScore * 1.8 +
    summaryScore * 1.6 +
    Math.min(1.5, bestSegmentScore) * 1.5 +
    notesScore * 1.1 +
    pathScore * 0.9 +
    bm25Score * 1.45;

  if (weighted <= 0) {
    return null;
  }

  // QMD-style optional disambiguation intent nudge (does not match on its own)
  if (parsedIntent && parsedIntent.tokens.length > 0) {
    const intentHay = `${doc.title} ${doc.summary} ${(doc.tags || []).join(" ")} ${outlineText}`;
    const intentScore = scoreFieldMatch(intentHay, parsedIntent);
    if (intentScore > 0) {
      weighted += intentScore * 0.65;
      reasons.push("intent");
    }
  }

  // Smoothly normalize to (0, 1] with helpfulness feedback & mild usage popularity boost
  const feedbackBoost = Math.max(-0.08, Math.min(0.08, (doc.helpfulCount - doc.outdatedCount) * 0.015));
  const hitBoost = Math.min(0.04, Math.log1p(Number(doc.hitCount || 0)) * 0.012);
  const normalized = Math.max(0.01, Math.min(1, 1 - Math.exp(-weighted / 3.6) + feedbackBoost + hitBoost));

  return {
    keywordScore: Number(normalized.toFixed(4)),
    bm25Score: Number(bm25Score.toFixed(4)),
    rawWeighted: weighted,
    reasons,
    matchedProblem,
    matchedSegment: bestSegment
      ? {
          id: bestSegment.id,
          heading: bestSegment.heading,
          pageHint: bestSegment.pageHint,
          snippet: bestSegment.content.slice(0, 420),
        }
      : null,
  };
}

/**
 * Generates and saves embeddings for all enabled segments of a document
 * (index_card segment for ALL files including unparsed PDFs + chunk segments if present).
 */
export async function embedDocument(store, docSelector, { profile = null, fetchImpl = fetch } = {}) {
  const doc = store.getDocument(docSelector, { includeSegments: true });
  if (!doc) throw new Error("Document index not found");
  const kb = store.getKnowledgeBase(doc.kbId);
  const chosenProfile =
    profile ||
    (kb?.embeddingProfileId
      ? store.getModelProfile(kb.embeddingProfileId, { includeSecret: true })
      : null) ||
    store.getDefaultModelProfile("embedding", { includeSecret: true });

  if (!chosenProfile) {
    throw new Error("No enabled embedding model configured. Configure an embedding model in Settings first.");
  }

  const enabledSegments = (doc.segments || []).filter((s) => s.enabled && s.content.trim());
  if (!enabledSegments.length) {
    return { docId: doc.id, embeddedCount: 0, dim: chosenProfile.dim || 0, status: doc.status };
  }

  const vectors = await embedTexts(
    chosenProfile,
    enabledSegments.map((s) => (s.heading ? `${s.heading}\n${s.content}` : s.content)),
    { fetchImpl },
  );

  const dim = vectors[0]?.length || 0;
  for (let i = 0; i < enabledSegments.length; i += 1) {
    store.saveSegmentEmbedding({
      segmentId: enabledSegments[i].id,
      kbId: doc.kbId,
      docId: doc.id,
      modelFingerprint: chosenProfile.fingerprint,
      vector: vectors[i],
    });
  }

  if (dim > 0 && chosenProfile.dim !== dim) {
    store.updateModelTestResult(chosenProfile.id, {
      ok: true,
      message: chosenProfile.lastTestMsg || `Auto-detected ${dim} dims`,
      dim,
    });
  }
  const statusInfo = store.markDocumentEmbeddedStatus(doc.id, chosenProfile.fingerprint);
  return {
    docId: doc.id,
    shortId: doc.shortId,
    embeddedCount: enabledSegments.length,
    dim,
    modelName: chosenProfile.modelName,
    status: statusInfo.status,
  };
}

export async function embedKnowledgeBase(store, kbIdOrSlug, { profile = null, fetchImpl = fetch } = {}) {
  const kb = store.getKnowledgeBase(kbIdOrSlug);
  if (!kb) throw new Error("Knowledge base not found");
  const docs = store.listDocuments(kb.id, { includeDisabled: false });
  const results = [];
  let totalSegments = 0;
  for (const doc of docs) {
    const r = await embedDocument(store, doc.id, { profile, fetchImpl });
    totalSegments += r.embeddedCount;
    results.push(r);
  }
  return {
    kbId: kb.id,
    kbName: kb.name,
    docCount: results.length,
    segmentCount: totalSegments,
    results,
  };
}

function normalizeRerankScore(rawScore) {
  const n = Number(rawScore);
  if (!Number.isFinite(n)) return 0;
  if (n >= 0 && n <= 1) return Number(n.toFixed(4));
  // Normalize raw logits (e.g. from vLLM / BGE rerankers) into (0, 1) via sigmoid
  const clamped = Math.max(-20, Math.min(20, n));
  return Number((1 / (1 + Math.exp(-clamped))).toFixed(4));
}

/**
 * Executes dual-mode search across a list of knowledge bases (supporting Hit Test & MCP `kb_search`).
 */
export async function searchKnowledgeBases(
  store,
  {
    query,
    kbIds = [],
    roomId = "",
    roomTitle = "",
    roomProjectPath = "",
    mode = "auto", // auto | index | vector | hybrid
    topK = 6,
    minScore = null,
    useRerank = true,
    tags = [],
    ext = "",
    parseMode = "",
    intent = "",
    keywordWeight = null,
    recordGaps = false,
    trackHits = false,
    groupMemoryBridge = null,
    includeGroupMemory = true,
    includeProjectMemories = undefined,
    taskBoardBridge = null,
    includeTaskBoard = true,
    includeStaging = true,
    fetchImpl = fetch,
  } = {},
) {
  const cleanQuery = String(query ?? "").trim();
  const limit = Math.max(1, Math.min(30, Number(topK) || 6));

  const targetKbs = kbIds.length
    ? kbIds.map((id) => store.getKnowledgeBase(id)).filter(Boolean)
    : store.listKnowledgeBases();
  const resolvedKbIds = targetKbs.map((kb) => kb.id);
  const kbMap = new Map(targetKbs.map((kb) => [kb.id, kb]));

  const defaultMinFromKb =
    targetKbs.length === 1 && Number.isFinite(targetKbs[0].defaultMinScore)
      ? targetKbs[0].defaultMinScore
      : 0.05;
  const threshold = Math.max(
    0,
    Math.min(1, Number(minScore !== null && minScore !== undefined ? minScore : defaultMinFromKb)),
  );
  const effectiveKeywordWeight = Math.max(
    0.05,
    Math.min(
      0.95,
      Number(
        keywordWeight !== null && keywordWeight !== undefined
          ? keywordWeight
          : targetKbs.length === 1 && Number.isFinite(targetKbs[0].keywordWeight)
            ? targetKbs[0].keywordWeight
            : 0.45,
      ),
    ),
  );
  const effectiveVectorWeight = Number((1 - effectiveKeywordWeight).toFixed(4));

  const normalizedTagFilters = (Array.isArray(tags) ? tags : typeof tags === "string" ? tags.split(/[,，]+/u) : [])
    .map((t) => String(t ?? "").trim().toLowerCase())
    .filter(Boolean);
  const normalizedExt = ext ? (String(ext).startsWith(".") ? String(ext).toLowerCase() : `.${String(ext).toLowerCase()}`) : "";
  const normalizedParseMode =
    parseMode === "index_only" || parseMode === "parsed_chunks" ? parseMode : "";
  const cleanIntent = String(intent ?? "").trim();

  if (!cleanQuery || !resolvedKbIds.length) {
    return {
      query: cleanQuery,
      intent: cleanIntent,
      effectiveMode: "index",
      usedEmbeddingModel: null,
      usedRerankModel: null,
      warning: null,
      gapRecorded: false,
      kbContexts: [],
      memoryHits: [],
      memoryOverrides: [],
      taskHits: [],
      stagingHits: [],
      hits: [],
    };
  }

  // Determine embedding & rerank profiles
  const embeddingProfile =
    targetKbs
      .map((kb) =>
        kb.embeddingProfileId
          ? store.getModelProfile(kb.embeddingProfileId, { includeSecret: true })
          : null,
      )
      .find((p) => p && p.enabled) ||
    store.getDefaultModelProfile("embedding", { includeSecret: true });

  const rerankProfile = useRerank
    ? store.getDefaultModelProfile("rerank", { includeSecret: true })
    : null;

  // Apply metadata pre-filtering (tags, ext, parseMode)
  const allDocs = [];
  for (const kbId of resolvedKbIds) {
    for (const d of store.listDocuments(kbId, { includeDisabled: false, ext: normalizedExt })) {
      if (normalizedParseMode && d.parseMode !== normalizedParseMode) continue;
      if (normalizedTagFilters.length > 0) {
        const docTagSet = new Set((d.tags || []).map((t) => t.toLowerCase()));
        if (!normalizedTagFilters.some((tf) => docTagSet.has(tf))) continue;
      }
      allDocs.push(d);
    }
  }
  const docMap = new Map(allDocs.map((d) => [d.id, d]));

  let warning = null;
  let vectorRows = [];
  if (embeddingProfile && mode !== "index") {
    vectorRows = store
      .loadEmbeddingsForKbs(resolvedKbIds, embeddingProfile.fingerprint)
      .filter((row) => docMap.has(row.docId));
  }

  let effectiveMode = mode;
  if (effectiveMode === "auto") {
    effectiveMode = embeddingProfile && vectorRows.length > 0 ? "hybrid" : "index";
  } else if ((effectiveMode === "vector" || effectiveMode === "hybrid") && (!embeddingProfile || vectorRows.length === 0)) {
    warning = !embeddingProfile
      ? "No embedding model configured; fell back to Zero-Config External Brain index search."
      : "No embedded segments found for the active embedding model; fell back to index search.";
    effectiveMode = "index";
  }

  // 1. Keyword / External-Brain Index + native FTS5 BM25 pass (single batched segment load)
  const parsedQuery = tokenizeQuery(cleanQuery);
  const parsedIntent = cleanIntent ? tokenizeQuery(cleanIntent) : null;
  const segmentsByDoc = store.listSegmentsForKbs(resolvedKbIds, { enabledOnly: true });

  const keywordCandidates = new Map();
  if (effectiveMode === "index" || effectiveMode === "hybrid") {
    const ftsScores = queryFtsBm25Scores(store.db, resolvedKbIds, parsedQuery.phrases);
    for (const doc of allDocs) {
      const segs = segmentsByDoc.get(doc.id) || [];
      const scored = scoreDocumentKeyword(doc, segs, parsedQuery, ftsScores, parsedIntent);
      if (scored) {
        keywordCandidates.set(doc.id, scored);
      }
    }
  }

  // 2. Vector similarity pass
  const vectorCandidates = new Map();
  let usedEmbeddingModel = null;
  if ((effectiveMode === "vector" || effectiveMode === "hybrid") && embeddingProfile && vectorRows.length > 0) {
    try {
      const embedQueryText = cleanIntent ? `${cleanQuery}\nIntent: ${cleanIntent}` : cleanQuery;
      const [queryVec] = await embedTexts(embeddingProfile, [embedQueryText], { fetchImpl });
      usedEmbeddingModel = `${embeddingProfile.name} (${embeddingProfile.modelName})`;
      for (const row of vectorRows) {
        const sim = cosineSimilarity(queryVec, row.vector);
        if (sim <= 0) continue;
        const prev = vectorCandidates.get(row.docId);
        if (!prev || sim > prev.vectorScore) {
          vectorCandidates.set(row.docId, {
            vectorScore: Number(sim.toFixed(4)),
            matchedSegment: {
              id: row.segmentId,
              kind: row.kind,
              heading: row.heading,
              pageHint: row.pageHint,
              snippet: row.content.slice(0, 420),
            },
          });
        }
      }
    } catch (err) {
      warning = `Embedding query failed (${err instanceof Error ? err.message : String(err)}); fell back to index search.`;
      if (effectiveMode === "vector") {
        effectiveMode = "index";
        const ftsScores = queryFtsBm25Scores(store.db, resolvedKbIds, parsedQuery.phrases);
        for (const doc of allDocs) {
          const segs = segmentsByDoc.get(doc.id) || [];
          const scored = scoreDocumentKeyword(doc, segs, parsedQuery, ftsScores, parsedIntent);
          if (scored) keywordCandidates.set(doc.id, scored);
        }
      }
    }
  }

  // 3. Fuse rankings (RRF + configurable keyword/vector weights for hybrid)
  const kwRanked = [...keywordCandidates.entries()].sort((a, b) => b[1].keywordScore - a[1].keywordScore);
  const vecRanked = [...vectorCandidates.entries()].sort((a, b) => b[1].vectorScore - a[1].vectorScore);
  const kwRankMap = new Map(kwRanked.map(([id], idx) => [id, idx + 1]));
  const vecRankMap = new Map(vecRanked.map(([id], idx) => [id, idx + 1]));

  const mergedIds = new Set([...keywordCandidates.keys(), ...vectorCandidates.keys()]);
  const combined = [];
  const RRF_K = 40;

  for (const docId of mergedIds) {
    const doc = docMap.get(docId);
    if (!doc) continue;
    const kb = kbMap.get(doc.kbId);
    const kw = keywordCandidates.get(docId) || null;
    const vec = vectorCandidates.get(docId) || null;

    let finalScore = 0;
    if (effectiveMode === "hybrid" && usedEmbeddingModel) {
      const kwRank = kwRankMap.get(docId);
      const vecRank = vecRankMap.get(docId);
      const rrf = (kwRank ? 1 / (RRF_K + kwRank) : 0) + (vecRank ? 1 / (RRF_K + vecRank) : 0);
      const maxRrf = 2 / (RRF_K + 1);
      const rawBlend =
        (kw?.keywordScore || 0) * effectiveKeywordWeight +
        (vec?.vectorScore || 0) * effectiveVectorWeight;
      finalScore = Math.min(1, Number((rawBlend * 0.65 + (rrf / maxRrf) * 0.35).toFixed(4)));
    } else if (effectiveMode === "vector" && vec) {
      finalScore = vec.vectorScore;
    } else if (kw) {
      finalScore = kw.keywordScore;
    }

    const reasons = [...(kw?.reasons || [])];
    if (vec) reasons.push("vector");
    if (doc.status === "missing") {
      // Deprioritize documents whose local source file is currently missing
      finalScore = Number((finalScore * 0.55).toFixed(4));
      reasons.push("file_missing");
    }

    if (finalScore < threshold) continue;

    combined.push({
      docId: doc.id,
      shortId: doc.shortId,
      kbId: doc.kbId,
      kbSlug: kb?.slug || "",
      kbName: kb?.name || "",
      kbContext: kb?.agentContext || "",
      title: doc.title,
      sourceType: doc.sourceType,
      parseMode: doc.parseMode,
      ext: doc.ext,
      filePath: doc.filePath,
      status: doc.status,
      version: doc.version || 1,
      hitCount: doc.hitCount || 0,
      summary: doc.summary,
      tags: doc.tags,
      links: doc.links || [],
      outline: doc.outline.slice(0, 12),
      problems: doc.problems.map((p) => p.question),
      matchedProblem: kw?.matchedProblem || null,
      matchedSegment: vec?.matchedSegment || kw?.matchedSegment || null,
      reasons,
      score: finalScore,
      bm25Score: kw?.bm25Score ?? 0,
      keywordScore: kw?.keywordScore ?? 0,
      vectorScore: vec?.vectorScore ?? 0,
      rerankScore: null,
    });
  }

  combined.sort((a, b) => b.score - a.score);
  let topCandidates = combined.slice(0, Math.max(limit * 2, 12));

  // 4. Optional Rerank stage
  let usedRerankModel = null;
  if (rerankProfile && topCandidates.length > 1) {
    try {
      const rerankInputs = topCandidates.map((item) => {
        const segText = item.matchedSegment?.snippet ? `\nExcerpt: ${item.matchedSegment.snippet}` : "";
        return `${item.title}\n${item.summary}\n${item.problems.join(" ; ")}${segText}`;
      });
      const ranked = await rerankTexts(rerankProfile, cleanQuery, rerankInputs, {
        topN: limit,
        fetchImpl,
      });
      if (ranked.length > 0) {
        usedRerankModel = `${rerankProfile.name} (${rerankProfile.modelName})`;
        const reordered = [];
        for (const r of ranked) {
          const item = topCandidates[r.index];
          if (!item) continue;
          const normalized = normalizeRerankScore(r.score);
          const adjusted =
            item.status === "missing" ? Number((normalized * 0.55).toFixed(4)) : normalized;
          reordered.push({
            ...item,
            rerankScore: normalized,
            score: adjusted,
            reasons: [...new Set([...item.reasons, "rerank"])],
          });
        }
        reordered.sort((a, b) => b.score - a.score);
        topCandidates = reordered;
      }
    } catch (err) {
      warning = warning
        ? `${warning} Rerank skipped: ${err instanceof Error ? err.message : String(err)}`
        : `Rerank skipped: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  const finalHits = topCandidates.slice(0, limit);

  // 5. Knowledge gap detection & hit tracking (self-evolving knowledge loop)
  let gapRecorded = false;
  const bestScore = finalHits[0]?.score || 0;
  if (recordGaps && (finalHits.length === 0 || bestScore < 0.22)) {
    try {
      store.recordSearchGap({
        query: cleanQuery,
        roomId,
        kbIds: resolvedKbIds,
        bestScore,
      });
      gapRecorded = true;
    } catch {
      // Non-fatal gap tracking failure
    }
  }
  if (trackHits && finalHits.length > 0) {
    try {
      store.recordDocumentHits(finalHits.map((h) => h.docId));
    } catch {
      // Non-fatal hit tracking failure
    }
  }

  // Collect distinct KB-level Agent Context guidance for hit KBs (QMD collection context pattern)
  const hitKbIds = new Set(finalHits.map((h) => h.kbId));
  const kbContexts = targetKbs
    .filter((kb) => kb.agentContext && (hitKbIds.size === 0 || hitKbIds.has(kb.id)))
    .map((kb) => ({ kbId: kb.id, kbSlug: kb.slug, kbName: kb.name, context: kb.agentContext }));

  // 6. Optional read-only joint recall from sibling `group-memory` extension (warm/overflow/override memories)
  let memoryHits = [];
  let memoryOverrides = [];
  if (includeGroupMemory && groupMemoryBridge?.isAvailable?.()) {
    try {
      memoryHits = groupMemoryBridge.searchMemories({
        query: cleanQuery,
        roomId: roomId || "",
        projectPath: roomProjectPath || "",
        includeGlobal: true,
        includeProjects:
          includeProjectMemories !== undefined ? Boolean(includeProjectMemories) : !roomId,
        topK: 5,
      });
      memoryOverrides = memoryHits.filter((m) => m.isOverrideAlert);
    } catch {
      memoryHits = [];
      memoryOverrides = [];
    }
  }

  // 7. Optional read-only joint recall from sibling `group-task-board` (strictly room-isolated, @-free)
  let taskHits = [];
  if (includeTaskBoard && roomId && taskBoardBridge?.isAvailable?.()) {
    try {
      taskHits = taskBoardBridge.searchTasks({
        query: cleanQuery,
        roomId,
        roomTitle: roomTitle || "",
        topK: 4,
      });
    } catch {
      taskHits = [];
    }
  }

  // 8. Optional room-isolated task-staging workspace recall (ephemeral WIP drafts; never pollutes formal hits or gap radar)
  let stagingHits = [];
  if (includeStaging && roomId && taskBoardBridge?.isAvailable?.()) {
    try {
      const stagingKb = store.getTaskStagingKb(roomId);
      if (stagingKb) {
        const stagingDocs = store.listDocuments(stagingKb.id, { includeDisabled: false, ext: normalizedExt });
        if (stagingDocs.length > 0) {
          const stagingFts = queryFtsBm25Scores(store.db, [stagingKb.id], parsedQuery.phrases);
          const stagingSegs = store.listSegmentsForKbs([stagingKb.id], { enabledOnly: true });
          const promotedIds = store.getPromotedStagingDocIds();
          const minStagingScore = Math.max(0.08, threshold);
          const scoredStaging = [];
          for (const doc of stagingDocs) {
            const segs = stagingSegs.get(doc.id) || [];
            const scored = scoreDocumentKeyword(doc, segs, parsedQuery, stagingFts, parsedIntent);
            if (!scored || scored.keywordScore < minStagingScore) continue;
            scoredStaging.push({
              docId: doc.id,
              shortId: doc.shortId,
              roomId: stagingKb.ownerRoomId || roomId,
              taskShortId: extractTaskShortIdFromStagingDoc(doc),
              title: doc.title,
              filePath: doc.filePath,
              relPath: doc.relPath,
              ext: doc.ext,
              fileSize: doc.fileSize,
              summary: doc.summary,
              tags: doc.tags,
              version: doc.version || 1,
              updatedAt: doc.updatedAt,
              alreadyPromoted: promotedIds.has(doc.id.toLowerCase()),
              matchedSegment: scored.matchedSegment || null,
              score: scored.keywordScore,
            });
          }
          scoredStaging.sort(
            (a, b) => b.score - a.score || (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0),
          );
          stagingHits = scoredStaging.slice(0, 4);
        }
      }
    } catch {
      stagingHits = [];
    }
  }

  return {
    query: cleanQuery,
    intent: cleanIntent,
    effectiveMode,
    usedEmbeddingModel,
    usedRerankModel,
    keywordWeight: effectiveKeywordWeight,
    warning,
    gapRecorded,
    kbContexts,
    memoryHits,
    memoryOverrides,
    taskHits,
    stagingHits,
    hits: finalHits,
  };
}

/**
 * Formats retrieval results as a compact, agent-friendly Markdown response for MCP `kb_search`.
 */
export function formatSearchHitsMarkdown(result) {
  const lines = [
    `<external_brain_search query="${result.query.replace(/"/gu, "'")}" mode="${result.effectiveMode}" hits="${result.hits.length}">`,
  ];
  if (result.intent) {
    lines.push(`Intent: ${result.intent}`);
  }
  if (result.usedEmbeddingModel) {
    lines.push(`Embedding: ${result.usedEmbeddingModel}`);
  }
  if (result.usedRerankModel) {
    lines.push(`Rerank: ${result.usedRerankModel}`);
  }
  if (result.warning) {
    lines.push(`Note: ${result.warning}`);
  }
  if (result.kbContexts?.length) {
    lines.push("KB Context Guidance:");
    for (const ctx of result.kbContexts) {
      lines.push(`- [${ctx.kbName} (${ctx.kbSlug})]: ${ctx.context}`);
    }
  }
  if (result.memoryHits?.length) {
    lines.push(
      result.memoryOverrides?.length
        ? "⚠️ Group Memory Latest Rules/Corrections (prefer these over older static docs when conflicting):"
        : "Related Group Memory Recall (warm/overflow entries from Memory Library):",
    );
    for (const m of result.memoryHits) {
      const badge = m.isOverrideAlert ? "⚠️ OVERRIDE" : m.isOverflow ? "overflow" : "memory";
      lines.push(`- [${badge} | ${m.kind} | ${m.scopeTitle}] ${m.text}`);
    }
  }
  if (result.taskHits?.length) {
    lines.push("Related Group Task Board Context (live tasks & deliverables in this room, @-free):");
    for (const tk of result.taskHits) {
      const owner = tk.assignee ? ` (${tk.assignee})` : "";
      const note = tk.progressNote ? ` — ${tk.progressNote}` : "";
      const arts =
        tk.artifacts?.length > 0
          ? ` | artifacts: ${tk.artifacts
              .slice(0, 3)
              .map((a) => `\`${a.path}\``)
              .join(", ")}`
          : "";
      lines.push(`- [#${tk.shortId} | ${tk.status}] ${tk.title}${owner}${note}${arts}`);
    }
  }
  if (!result.hits.length) {
    lines.push(
      result.gapRecorded
        ? "No matching external brain index entries found (recorded as a knowledge gap for follow-up)."
        : "No matching external brain index entries found.",
    );
  } else {
    for (let i = 0; i < result.hits.length; i += 1) {
      const h = result.hits[i];
      const missingBadge = h.status === "missing" ? " [FILE MISSING]" : "";
      lines.push(
        `\n${i + 1}. [${h.shortId}] **${h.title}**${missingBadge} (KB: ${h.kbName} | score: ${h.score} | type: ${h.ext || h.sourceType} | mode: ${h.parseMode} | v${h.version || 1})`,
      );
      if (h.filePath) {
        lines.push(
          h.status === "missing"
            ? `   - Path: \`${h.filePath}\` ⚠️ (local source file currently missing; rely on index card summary or sync folder)`
            : `   - Path: \`${h.filePath}\``,
        );
      }
      if (h.summary) lines.push(`   - Summary: ${h.summary}`);
      if (h.tags?.length) lines.push(`   - Tags: ${h.tags.join(", ")}`);
      if (h.links?.length) lines.push(`   - Links: ${h.links.slice(0, 6).map((l) => `[[${l}]]`).join(", ")}`);
      if (h.matchedProblem) lines.push(`   - Matched Question: ${h.matchedProblem}`);
      if (h.outline?.length) {
        const compactOutline = h.outline
          .slice(0, 6)
          .map((o) => (o.hint ? `${o.hint} ${o.title}` : o.title))
          .join(" | ");
        lines.push(`   - Outline: ${compactOutline}`);
      }
      if (h.matchedSegment?.snippet && h.matchedSegment.kind !== "index_card") {
        lines.push(
          `   - Matched Chunk (${h.matchedSegment.pageHint || h.matchedSegment.heading || "segment"}): ${h.matchedSegment.snippet.replace(/\s+/gu, " ").slice(0, 260)}`,
        );
      }
    }
  }

  if (result.stagingHits?.length) {
    lines.push("\n## Group Task Staging Workspace (WIP · Ephemeral)");
    for (const sh of result.stagingHits) {
      const taskBadge = sh.taskShortId > 0 ? `WIP · #${sh.taskShortId}` : "WIP · shared";
      const promotedNote = sh.alreadyPromoted ? " · promoted" : "";
      lines.push(
        `- [${taskBadge}${promotedNote} | ${sh.shortId}] **${sh.title}** (score: ${sh.score} | v${sh.version || 1})`,
      );
      if (sh.filePath) lines.push(`  - Path: \`${sh.filePath}\``);
      if (sh.summary) lines.push(`  - Summary: ${sh.summary.slice(0, 240)}`);
      if (sh.matchedSegment?.snippet) {
        lines.push(`  - Excerpt: ${sh.matchedSegment.snippet.replace(/\s+/gu, " ").slice(0, 220)}`);
      }
    }
    lines.push(
      "  - Tip: Staging drafts are temporary per-room files. Read via `kb_read_content(doc)`, continue editing via `kb_task_staging(action=\"write\")`, or promote durable outputs via `kb_task_staging(action=\"promote\")`.",
    );
  }

  if (result.hits.length) {
    lines.push(
      "\nTip: Call `kb_batch_get(docs)` to fetch multiple full cards at once, `kb_get_doc_index(doc)` for outlines & related links, `kb_read_content(doc)` for line-numbered text excerpts, or open `filePath` directly for unparsed PDFs.",
    );
  }
  lines.push("</external_brain_search>");
  return lines.join("\n");
}
