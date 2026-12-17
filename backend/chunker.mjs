/**
 * Lightweight zero-dependency outline extractor and Markdown/text chunker.
 *
 * - In Zero-Config External Brain mode, PDFs and binaries are NEVER parsed.
 * - For Markdown/TXT files, optional lightweight outline extraction scans headings (`#`)
 *   to prefill Index Card outlines, and optional chunking splits text cleanly when the user
 *   enables vector indexing for a text document (inspired by MaxKB's paragraph splitting).
 */

export const TEXT_EXTENSIONS = new Set([
  ".md",
  ".markdown",
  ".mdx",
  ".txt",
  ".rst",
  ".adoc",
  ".json",
  ".yaml",
  ".yml",
  ".toml",
  ".csv",
  ".tsv",
  ".xml",
  ".html",
  ".htm",
  ".js",
  ".mjs",
  ".cjs",
  ".ts",
  ".tsx",
  ".jsx",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".swift",
  ".c",
  ".cc",
  ".cpp",
  ".h",
  ".hpp",
  ".cs",
  ".rb",
  ".php",
  ".sh",
  ".bash",
  ".zsh",
  ".sql",
  ".css",
  ".scss",
  ".vue",
  ".svelte",
  ".proto",
  ".graphql",
  ".tf",
]);

export function isPlainTextExtension(ext) {
  return TEXT_EXTENSIONS.has(String(ext ?? "").trim().toLowerCase());
}

/**
 * Extracts Markdown headings (or first-line preview for TXT) without heavy parsing.
 * Returns `{ titleHint, outline: [{ title, level, line, hint }], summaryHint }`.
 */
export function extractMarkdownOutline(text, { maxEntries = 40 } = {}) {
  const normalized = String(text ?? "").replace(/\r\n?/gu, "\n");
  const lines = normalized.split("\n");
  const outline = [];
  let inCodeFence = false;
  let titleHint = "";
  const bodySnippets = [];

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i];
    const trimmed = raw.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inCodeFence = !inCodeFence;
      continue;
    }
    if (inCodeFence) continue;

    const headingMatch = /^(#{1,6})\s+(.+?)\s*#*$/u.exec(trimmed);
    if (headingMatch) {
      const level = headingMatch[1].length;
      const headingText = headingMatch[2].trim();
      if (headingText) {
        if (!titleHint && level === 1) titleHint = headingText;
        if (outline.length < maxEntries) {
          outline.push({
            title: headingText.slice(0, 140),
            level,
            hint: `L${i + 1}`,
          });
        }
      }
      continue;
    }

    if (
      trimmed &&
      bodySnippets.length < 4 &&
      !trimmed.startsWith("---") &&
      !trimmed.startsWith("![") &&
      !trimmed.startsWith("|")
    ) {
      bodySnippets.push(trimmed.replace(/[*`#>[\]()]/gu, "").trim());
    }
  }

  const summaryHint = bodySnippets.filter(Boolean).join(" ").slice(0, 260);
  return {
    titleHint: titleHint.slice(0, 140),
    outline,
    summaryHint,
  };
}

/**
 * Splits Markdown/plain text into clean semantic segments (MaxKB-style paragraph splitting).
 * Respects `#` heading boundaries first, then subdivides long sections with overlap.
 */
export function splitTextIntoSegments(
  text,
  { maxChunkChars = 900, overlapChars = 120, maxSegments = 400 } = {},
) {
  const cleanMax = Math.max(200, Math.min(4000, Number(maxChunkChars) || 900));
  const cleanOverlap = Math.max(0, Math.min(Math.floor(cleanMax / 2), Number(overlapChars) || 120));
  const normalized = String(text ?? "").replace(/\r\n?/gu, "\n").trim();
  if (!normalized) return [];

  const lines = normalized.split("\n");
  const sections = [];
  let currentHeading = "";
  let currentStartLine = 1;
  let currentLines = [];
  let inCodeFence = false;

  const flushSection = (endLine) => {
    const body = currentLines.join("\n").trim();
    if (body) {
      sections.push({
        heading: currentHeading,
        startLine: currentStartLine,
        endLine,
        body,
      });
    }
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const trimmed = line.trim();
    if (trimmed.startsWith("```") || trimmed.startsWith("~~~")) {
      inCodeFence = !inCodeFence;
      currentLines.push(line);
      continue;
    }
    if (!inCodeFence) {
      const m = /^(#{1,6})\s+(.+?)\s*#*$/u.exec(trimmed);
      if (m) {
        flushSection(i);
        currentHeading = m[2].trim().slice(0, 140);
        currentStartLine = i + 1;
        currentLines = [line];
        continue;
      }
    }
    currentLines.push(line);
  }
  flushSection(lines.length);

  const segments = [];
  for (const sec of sections) {
    if (segments.length >= maxSegments) break;
    if (sec.body.length <= cleanMax) {
      segments.push({
        seq: segments.length + 1,
        heading: sec.heading,
        content: sec.body,
        pageHint: `L${sec.startLine}-L${sec.endLine}`,
      });
      continue;
    }

    // Split long section by paragraphs, preserving overlap
    const paragraphs = sec.body.split(/\n{2,}/u).map((p) => p.trim()).filter(Boolean);
    let buf = "";
    let partIdx = 1;
    const pushBuf = () => {
      const content = buf.trim();
      if (!content || segments.length >= maxSegments) return;
      segments.push({
        seq: segments.length + 1,
        heading: sec.heading ? `${sec.heading} (${partIdx})` : `Part ${partIdx}`,
        content,
        pageHint: `L${sec.startLine}-L${sec.endLine}`,
      });
      partIdx += 1;
    };

    for (const para of paragraphs) {
      if (segments.length >= maxSegments) break;
      if (para.length > cleanMax) {
        if (buf) {
          pushBuf();
          buf = "";
        }
        let offset = 0;
        while (offset < para.length && segments.length < maxSegments) {
          const slice = para.slice(offset, offset + cleanMax).trim();
          if (slice) {
            segments.push({
              seq: segments.length + 1,
              heading: sec.heading ? `${sec.heading} (${partIdx})` : `Part ${partIdx}`,
              content: slice,
              pageHint: `L${sec.startLine}-L${sec.endLine}`,
            });
            partIdx += 1;
          }
          if (offset + cleanMax >= para.length) break;
          offset += Math.max(100, cleanMax - cleanOverlap);
        }
        continue;
      }

      if (!buf) {
        buf = para;
      } else if (buf.length + 2 + para.length <= cleanMax) {
        buf = `${buf}\n\n${para}`;
      } else {
        const tail = cleanOverlap > 0 ? buf.slice(-cleanOverlap).trim() : "";
        pushBuf();
        buf = tail && tail.length + 2 + para.length <= cleanMax ? `${tail}\n\n${para}` : para;
      }
    }
    if (buf) pushBuf();
  }

  return segments;
}

/**
 * Reads a safe bounded excerpt of a plain-text/Markdown file either by line range
 * or by heading match.
 */
export function slicePlainTextExcerpt(
  text,
  { heading = "", startLine = 1, maxLines = 120, maxChars = 12_000 } = {},
) {
  const normalized = String(text ?? "").replace(/\r\n?/gu, "\n");
  const lines = normalized.split("\n");
  const totalLines = lines.length;
  const limitLines = Math.max(10, Math.min(400, Number(maxLines) || 120));
  const limitChars = Math.max(500, Math.min(32_000, Number(maxChars) || 12_000));

  let from = Math.max(1, Number(startLine) || 1);
  let matchedHeading = null;

  const queryHeading = String(heading ?? "").trim().toLowerCase();
  if (queryHeading) {
    let headingLevel = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const m = /^(#{1,6})\s+(.+?)\s*#*$/u.exec(lines[i].trim());
      if (m && m[2].trim().toLowerCase().includes(queryHeading)) {
        from = i + 1;
        headingLevel = m[1].length;
        matchedHeading = m[2].trim();
        break;
      }
    }
    if (matchedHeading) {
      // Find next heading of equal or higher level
      let to = Math.min(totalLines, from + limitLines - 1);
      for (let i = from; i < Math.min(totalLines, from + limitLines); i += 1) {
        const m = /^(#{1,6})\s+/u.exec(lines[i].trim());
        if (m && m[1].length <= headingLevel) {
          to = i;
          break;
        }
      }
      const raw = lines.slice(from - 1, to).join("\n");
      const truncated = raw.length > limitChars;
      return {
        startLine: from,
        endLine: to,
        totalLines,
        matchedHeading,
        truncated: truncated || to < totalLines,
        content: truncated ? `${raw.slice(0, limitChars)}\n... (truncated)` : raw,
      };
    }
  }

  const end = Math.min(totalLines, from + limitLines - 1);
  const raw = lines.slice(from - 1, end).join("\n");
  const truncated = raw.length > limitChars;
  return {
    startLine: from,
    endLine: end,
    totalLines,
    matchedHeading,
    truncated: truncated || end < totalLines,
    content: truncated ? `${raw.slice(0, limitChars)}\n... (truncated)` : raw,
  };
}
