/**
 * Optional Embedding & Rerank model provider client (inspired by MaxKB's Model Center).
 *
 * Completely optional: when no model profile is configured, the plugin runs smoothly in
 * Zero-Config External Brain Index mode without any external API call.
 */

const HTTP_TIMEOUT_MS = 30_000;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const RETRIABLE_HTTP_STATUS = new Set([429, 502, 503, 504]);
const MAX_RETRIES = 2;

export const MODEL_PROVIDER_PRESETS = [
  {
    id: "ollama-embed",
    kind: "embedding",
    provider: "ollama",
    label: "Ollama 本地 (bge-m3)",
    baseUrl: "http://127.0.0.1:11434/v1",
    modelName: "bge-m3",
    requiresKey: false,
  },
  {
    id: "openai-embed",
    kind: "embedding",
    provider: "openai-compatible",
    label: "OpenAI (text-embedding-3-small)",
    baseUrl: "https://api.openai.com/v1",
    modelName: "text-embedding-3-small",
    requiresKey: true,
  },
  {
    id: "siliconflow-embed",
    kind: "embedding",
    provider: "siliconflow",
    label: "硅基流动 SiliconFlow (BAAI/bge-m3)",
    baseUrl: "https://api.siliconflow.cn/v1",
    modelName: "BAAI/bge-m3",
    requiresKey: true,
  },
  {
    id: "dashscope-embed",
    kind: "embedding",
    provider: "dashscope",
    label: "阿里云百炼 DashScope (text-embedding-v3)",
    baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    modelName: "text-embedding-v3",
    requiresKey: true,
  },
  {
    id: "siliconflow-rerank",
    kind: "rerank",
    provider: "siliconflow",
    label: "硅基流动 Rerank (BAAI/bge-reranker-v2-m3)",
    baseUrl: "https://api.siliconflow.cn/v1",
    modelName: "BAAI/bge-reranker-v2-m3",
    requiresKey: true,
  },
  {
    id: "jina-rerank",
    kind: "rerank",
    provider: "jina",
    label: "Jina Reranker (jina-reranker-v2-base-multilingual)",
    baseUrl: "https://api.jina.ai/v1",
    modelName: "jina-reranker-v2-base-multilingual",
    requiresKey: true,
  },
];

function resolveEndpointUrl(baseUrl, defaultSuffix) {
  const clean = String(baseUrl ?? "").trim().replace(/\/+$/u, "");
  if (!clean) throw new Error("Model baseUrl is required");
  let parsed;
  try {
    parsed = new URL(clean);
  } catch {
    throw new Error(`Invalid model baseUrl: ${clean}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Only http:// and https:// model endpoints are supported");
  }
  if (clean.endsWith(defaultSuffix)) return clean;
  return `${clean}${defaultSuffix}`;
}

async function readBoundedResponseText(res, maxBytes = MAX_RESPONSE_BYTES) {
  const contentLen = Number(res.headers?.get?.("content-length") || 0);
  if (Number.isFinite(contentLen) && contentLen > maxBytes) {
    await res.body?.cancel?.().catch(() => {});
    throw new Error("Model endpoint response exceeded safety limit");
  }
  if (res.body && typeof res.body[Symbol.asyncIterator] === "function") {
    const chunks = [];
    let total = 0;
    for await (const chunk of res.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.byteLength;
      if (total > maxBytes) {
        await res.body.cancel?.().catch(() => {});
        throw new Error("Model endpoint response exceeded safety limit");
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks, total).toString("utf8");
  }
  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new Error("Model endpoint response exceeded safety limit");
  }
  return text;
}

function toValidatedFloat32Vector(rawVec, label = "Embedding") {
  if (!Array.isArray(rawVec) || rawVec.length === 0) {
    throw new Error(`${label} response missing numeric vector`);
  }
  const out = new Float32Array(rawVec.length);
  for (let i = 0; i < rawVec.length; i += 1) {
    const v = Number(rawVec[i]);
    if (!Number.isFinite(v)) {
      throw new Error(`${label} vector contains non-finite value at dimension ${i}`);
    }
    out[i] = v;
  }
  return out;
}

async function sleepMs(ms) {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function postJson(
  url,
  body,
  { apiKey = "", timeoutMs = HTTP_TIMEOUT_MS, fetchImpl = fetch, maxRetries = MAX_RETRIES } = {},
) {
  const headers = {
    "content-type": "application/json",
    accept: "application/json",
  };
  if (apiKey) {
    headers.authorization = `Bearer ${apiKey}`;
  }
  const serialized = JSON.stringify(body);
  let attempt = 0;
  while (true) {
    const res = await fetchImpl(url, {
      method: "POST",
      headers,
      body: serialized,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (RETRIABLE_HTTP_STATUS.has(res.status) && attempt < maxRetries) {
      await res.body?.cancel?.().catch(() => {});
      const retryAfterSec = Number(res.headers?.get?.("retry-after") || 0);
      const backoffMs =
        Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? Math.min(2000, Math.round(retryAfterSec * 1000))
          : Math.min(2000, 350 * (attempt + 1));
      attempt += 1;
      await sleepMs(backoffMs);
      continue;
    }
    const text = await readBoundedResponseText(res, MAX_RESPONSE_BYTES);
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    if (!res.ok) {
      const detail =
        json?.error?.message ||
        json?.message ||
        json?.detail ||
        text.slice(0, 260) ||
        `HTTP ${res.status}`;
      throw new Error(`Model API error (${res.status}): ${detail}`);
    }
    if (!json || typeof json !== "object") {
      throw new Error("Model endpoint returned non-JSON payload");
    }
    return json;
  }
}

/**
 * Computes embeddings for an array of texts using an OpenAI-compatible `/embeddings`
 * endpoint (or Ollama `/api/embed` fallback).
 */
export async function embedTexts(profile, texts, { fetchImpl = fetch, batchSize = 16 } = {}) {
  if (!profile || profile.kind !== "embedding") {
    throw new Error("A valid embedding model profile is required");
  }
  const inputs = (Array.isArray(texts) ? texts : [texts]).map((t) =>
    String(t ?? "").trim().slice(0, 8000) || " ",
  );
  if (!inputs.length) return [];

  const isOllamaNative =
    profile.provider === "ollama" && !/\/v1(?:\/embeddings)?$/iu.test(profile.baseUrl);
  const url = isOllamaNative
    ? resolveEndpointUrl(profile.baseUrl, "/api/embed")
    : resolveEndpointUrl(profile.baseUrl, "/embeddings");

  const results = [];
  for (let i = 0; i < inputs.length; i += batchSize) {
    const slice = inputs.slice(i, i + batchSize);
    const payload = isOllamaNative
      ? { model: profile.modelName, input: slice }
      : { model: profile.modelName, input: slice };

    const json = await postJson(url, payload, {
      apiKey: profile.apiKey || "",
      fetchImpl,
    });

    if (Array.isArray(json.data)) {
      const sorted = [...json.data].sort((a, b) => Number(a.index || 0) - Number(b.index || 0));
      for (const item of sorted) {
        results.push(toValidatedFloat32Vector(item?.embedding, "Embedding"));
      }
    } else if (Array.isArray(json.embeddings)) {
      for (const vec of json.embeddings) {
        results.push(toValidatedFloat32Vector(vec, "Ollama embedding"));
      }
    } else {
      throw new Error("Unrecognized embedding response format (expected data[].embedding or embeddings[])");
    }
  }

  if (results.length !== inputs.length) {
    throw new Error(`Embedding count mismatch: expected ${inputs.length}, got ${results.length}`);
  }
  return results;
}

/**
 * Reranks candidate text snippets using a standard `/rerank` endpoint
 * (compatible with SiliconFlow, Jina, Cohere, vLLM, and BGE rerank servers).
 */
export async function rerankTexts(
  profile,
  query,
  documents,
  { topN = 10, fetchImpl = fetch } = {},
) {
  if (!profile || profile.kind !== "rerank") {
    throw new Error("A valid rerank model profile is required");
  }
  const cleanDocs = (Array.isArray(documents) ? documents : []).map((d) =>
    String(d ?? "").slice(0, 4000),
  );
  if (!cleanDocs.length) return [];

  const url = resolveEndpointUrl(profile.baseUrl, "/rerank");
  const json = await postJson(
    url,
    {
      model: profile.modelName,
      query: String(query ?? "").trim(),
      documents: cleanDocs,
      top_n: Math.min(cleanDocs.length, Math.max(1, Number(topN) || cleanDocs.length)),
      return_documents: false,
    },
    { apiKey: profile.apiKey || "", fetchImpl },
  );

  const list = Array.isArray(json.results)
    ? json.results
    : Array.isArray(json.data)
      ? json.data
      : null;
  if (!list) {
    throw new Error("Unrecognized rerank response format (expected results[])");
  }
  return list
    .map((item) => ({
      index: Number(item.index),
      score: Number(item.relevance_score ?? item.score ?? 0),
    }))
    .filter((item) => Number.isInteger(item.index) && item.index >= 0 && item.index < cleanDocs.length)
    .sort((a, b) => b.score - a.score);
}

/**
 * Verifies connectivity of an embedding or rerank profile and auto-detects embedding dimension.
 */
export async function testModelProfile(profile, { fetchImpl = fetch } = {}) {
  const started = Date.now();
  if (profile.kind === "embedding") {
    const [vec] = await embedTexts(profile, ["CodexHost External Brain connectivity probe"], {
      fetchImpl,
    });
    return {
      ok: true,
      dim: vec.length,
      latencyMs: Date.now() - started,
      message: `Connected (${vec.length} dims, ${Date.now() - started}ms)`,
    };
  }
  const ranked = await rerankTexts(
    profile,
    "OAuth token refresh",
    ["OAuth 2.1 automatic token refresh specification", "Unrelated cooking recipe"],
    { topN: 2, fetchImpl },
  );
  return {
    ok: true,
    dim: 0,
    latencyMs: Date.now() - started,
    message: `Connected (top=${ranked[0]?.index ?? 0}, ${Date.now() - started}ms)`,
  };
}
