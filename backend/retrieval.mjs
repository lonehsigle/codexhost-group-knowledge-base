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

function queryFtsDocIds(db, kbIds, phrases) {
  const ftsTerms = phrases.map(escapeFtsTrigramTerm).filter(Boolean).slice(0, 8);
  if (!ftsTerms.length || !kbIds.length) return new Set();
  const matchExpr = ftsTerms.join(" OR ");
  const placeholders = kbIds.map(() => "?").join(", ");
  const hitIds = new Set();
  try {
    const docRows = db
      .prepare(
        `SELECT doc_id FROM docs_fts WHERE kb_id IN (${placeholders}) AND docs_fts MATCH ? LIMIT 80`,
      )
      .all(...kbIds, matchExpr);
    for (const r of docRows) hitIds.add(r.doc_id);
  } catch {
    // Non-fatal FTS syntax fallback
  }
  try {
    const segRows = db
      .prepare(
        `SELECT DISTINCT doc_id FROM segments_fts WHERE kb_id IN (${placeholders}) AND segments_fts MATCH ? LIMIT 80`,
      )
      .all(...kbIds, matchExpr);
    for (const r of segRows) hitIds.add(r.doc_id);
  } catch {
    // Non-fatal FTS syntax fallback
  }
  return hitIds;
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

function scoreDocumentKeyword(doc, segments, parsedQuery, ftsHitSet) {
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

  const weighted =
    titleScore * 3.0 +
    bestProblemScore * 2.8 +
    tagsScore * 2.2 +
    outlineScore * 1.8 +
    summaryScore * 1.6 +
    Math.min(1.5, bestSegmentScore) * 1.5 +
    notesScore * 1.1 +
    pathScore * 0.9 +
    (ftsHitSet.has(doc.id) ? 0.35 : 0);

  if (weighted <= 0) {
    return null;
  }

  // Smoothly normalize to (0, 1]
  const feedbackBoost = Math.max(-0.08, Math.min(0.08, (doc.helpfulCount - doc.outdatedCount) * 0.015));
  const normalized = Math.max(0.01, Math.min(1, 1 - Math.exp(-weighted / 3.4) + feedbackBoost));

  return {
    keywordScore: Number(normalized.toFixed(4)),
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

/**
 * Executes dual-mode search across a list of knowledge bases (supporting Hit Test & MCP `kb_search`).
 */
export async function searchKnowledgeBases(
  store,
  {
    query,
    kbIds = [],
    mode = "auto", // auto | index | vector | hybrid
    topK = 6,
    minScore = 0.05,
    useRerank = true,
    fetchImpl = fetch,
  } = {},
) {
  const cleanQuery = String(query ?? "").trim();
  const limit = Math.max(1, Math.min(30, Number(topK) || 6));
  const threshold = Math.max(0, Math.min(1, Number(minScore ?? 0.05)));

  const targetKbs = kbIds.length
    ? kbIds.map((id) => store.getKnowledgeBase(id)).filter(Boolean)
    : store.listKnowledgeBases();
  const resolvedKbIds = targetKbs.map((kb) => kb.id);
  const kbMap = new Map(targetKbs.map((kb) => [kb.id, kb]));

  if (!cleanQuery || !resolvedKbIds.length) {
    return {
      query: cleanQuery,
      effectiveMode: "index",
      usedEmbeddingModel: null,
      usedRerankModel: null,
      warning: null,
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

  let warning = null;
  let vectorRows = [];
  if (embeddingProfile && mode !== "index") {
    vectorRows = store.loadEmbeddingsForKbs(resolvedKbIds, embeddingProfile.fingerprint);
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

  // 1. Keyword / External-Brain Index pass
  const parsedQuery = tokenizeQuery(cleanQuery);
  const allDocs = [];
  for (const kbId of resolvedKbIds) {
    for (const d of store.listDocuments(kbId, { includeDisabled: false })) {
      allDocs.push(d);
    }
  }
  const docMap = new Map(allDocs.map((d) => [d.id, d]));

  const keywordCandidates = new Map();
  if (effectiveMode === "index" || effectiveMode === "hybrid") {
    const ftsHits = queryFtsDocIds(store.db, resolvedKbIds, parsedQuery.phrases);
    for (const doc of allDocs) {
      const segs = store.listSegments(doc.id);
      const scored = scoreDocumentKeyword(doc, segs, parsedQuery, ftsHits);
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
      const [queryVec] = await embedTexts(embeddingProfile, [cleanQuery], { fetchImpl });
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
        const ftsHits = queryFtsDocIds(store.db, resolvedKbIds, parsedQuery.phrases);
        for (const doc of allDocs) {
          const segs = store.listSegments(doc.id);
          const scored = scoreDocumentKeyword(doc, segs, parsedQuery, ftsHits);
          if (scored) keywordCandidates.set(doc.id, scored);
        }
      }
    }
  }

  // 3. Fuse rankings (RRF for hybrid, direct score for single-mode)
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
      const rawBlend = (kw?.keywordScore || 0) * 0.45 + (vec?.vectorScore || 0) * 0.55;
      finalScore = Math.min(1, Number((rawBlend * 0.65 + (rrf / maxRrf) * 0.35).toFixed(4)));
    } else if (effectiveMode === "vector" && vec) {
      finalScore = vec.vectorScore;
    } else if (kw) {
      finalScore = kw.keywordScore;
    }

    if (finalScore < threshold) continue;

    const reasons = [...(kw?.reasons || [])];
    if (vec) reasons.push("vector");

    combined.push({
      docId: doc.id,
      shortId: doc.shortId,
      kbId: doc.kbId,
      kbSlug: kb?.slug || "",
      kbName: kb?.name || "",
      title: doc.title,
      sourceType: doc.sourceType,
      parseMode: doc.parseMode,
      ext: doc.ext,
      filePath: doc.filePath,
      status: doc.status,
      summary: doc.summary,
      tags: doc.tags,
      outline: doc.outline.slice(0, 12),
      problems: doc.problems.map((p) => p.question),
      matchedProblem: kw?.matchedProblem || null,
      matchedSegment: vec?.matchedSegment || kw?.matchedSegment || null,
      reasons,
      score: finalScore,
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
          reordered.push({
            ...item,
            rerankScore: Number(r.score.toFixed(4)),
            score: Number(r.score.toFixed(4)),
            reasons: [...new Set([...item.reasons, "rerank"])],
          });
        }
        topCandidates = reordered;
      }
    } catch (err) {
      warning = warning
        ? `${warning} Rerank skipped: ${err instanceof Error ? err.message : String(err)}`
        : `Rerank skipped: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  return {
    query: cleanQuery,
    effectiveMode,
    usedEmbeddingModel,
    usedRerankModel,
    warning,
    hits: topCandidates.slice(0, limit),
  };
}

/**
 * Formats retrieval results as a compact, agent-friendly Markdown response for MCP `kb_search`.
 */
export function formatSearchHitsMarkdown(result) {
  const lines = [
    `<external_brain_search query="${result.query.replace(/"/gu, "'")}" mode="${result.effectiveMode}" hits="${result.hits.length}">`,
  ];
  if (result.usedEmbeddingModel) {
    lines.push(`Embedding: ${result.usedEmbeddingModel}`);
  }
  if (result.usedRerankModel) {
    lines.push(`Rerank: ${result.usedRerankModel}`);
  }
  if (result.warning) {
    lines.push(`Note: ${result.warning}`);
  }
  if (!result.hits.length) {
    lines.push("No matching external brain index entries found.");
    lines.push("</external_brain_search>");
    return lines.join("\n");
  }

  for (let i = 0; i < result.hits.length; i += 1) {
    const h = result.hits[i];
    lines.push(
      `\n${i + 1}. [${h.shortId}] **${h.title}** (KB: ${h.kbName} | score: ${h.score} | type: ${h.ext || h.sourceType} | mode: ${h.parseMode})`,
    );
    if (h.filePath) lines.push(`   - Path: \`${h.filePath}\``);
    if (h.summary) lines.push(`   - Summary: ${h.summary}`);
    if (h.tags?.length) lines.push(`   - Tags: ${h.tags.join(", ")}`);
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
  lines.push(
    "\nTip: Call `kb_get_doc_index(doc)` for full outline/notes, `kb_read_content(doc)` for plain-text excerpts, or open `filePath` directly for unparsed PDFs/binaries.",
  );
  lines.push("</external_brain_search>");
  return lines.join("\n");
}
