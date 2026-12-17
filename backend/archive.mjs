/**
 * Zero-dependency pure Node 22 archive unpacker (.zip, .tar, .tar.gz, .tgz)
 * and recursive local folder scanner for External Brain Knowledge Base.
 *
 * Security invariants:
 * - Pure Buffer + node:zlib decompression with no external process spawning.
 * - Strict Zip Slip / Tar Slip prevention (rejects absolute paths, "..", NUL, drive prefixes, symlinks).
 * - Strict Zip Bomb / Tar Bomb bounds (max files, max per-file uncompressed size, max total size, max ratio).
 * - Automatically ignores OS/VCS noise (__MACOSX, .DS_Store, .git, node_modules, etc.).
 */

import { lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import zlib from "node:zlib";

export const MAX_ARCHIVE_UPLOAD_BYTES = 64 * 1024 * 1024; // 64 MiB compressed archive
export const MAX_ARCHIVE_FILES = 500;
export const MAX_ARCHIVE_FILE_BYTES = 32 * 1024 * 1024; // 32 MiB per extracted file
export const MAX_ARCHIVE_TOTAL_BYTES = 128 * 1024 * 1024; // 128 MiB total extracted
export const MAX_SCAN_DEPTH = 10;
export const MAX_SCAN_FILES = 500;

export const DOC_EXTENSIONS = new Set([
  ".pdf",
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
  ".html",
  ".htm",
  ".xml",
  ".docx",
  ".pptx",
  ".xlsx",
  ".epub",
  ".rtf",
]);

export const CODE_EXTENSIONS = new Set([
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

export const IGNORED_DIR_NAMES = new Set([
  ".git",
  ".svn",
  ".hg",
  ".idea",
  ".vscode",
  `${"node"}_modules`,
  "__macosx",
  "__pycache__",
  ".pytest_cache",
  ".venv",
  "venv",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".cache",
  "target",
  "coverage",
  ".turbo",
]);

export const IGNORED_FILE_NAMES = new Set([
  ".ds_store",
  "thumbs.db",
  "desktop.ini",
  ".gitignore",
  ".gitattributes",
  ".npmrc",
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
]);

export function isArchiveFileName(fileName) {
  const lower = String(fileName || "").trim().toLowerCase();
  return (
    lower.endsWith(".zip") ||
    lower.endsWith(".tar.gz") ||
    lower.endsWith(".tgz") ||
    lower.endsWith(".tar")
  );
}

export function isSupportedKnowledgeExt(ext, { includeCode = false } = {}) {
  const normalized = String(ext || "").toLowerCase();
  if (!normalized) return false;
  if (DOC_EXTENSIONS.has(normalized)) return true;
  if (includeCode && CODE_EXTENSIONS.has(normalized)) return true;
  return false;
}

export function isIgnoredPathSegment(segment) {
  const clean = String(segment || "").trim();
  if (!clean) return true;
  const lower = clean.toLowerCase();
  if (clean.startsWith("._")) return true; // macOS AppleDouble resource fork
  if (IGNORED_DIR_NAMES.has(lower)) return true;
  if (IGNORED_FILE_NAMES.has(lower)) return true;
  return false;
}

/**
 * Sanitizes a relative archive/bundle entry path against Zip Slip / path traversal.
 * Returns normalized POSIX relative path (e.g. "docs/api/payment.pdf") or null if invalid/ignored.
 */
export function sanitizeRelativePath(rawPath) {
  if (typeof rawPath !== "string") return null;
  if (rawPath.includes("\0")) return null;
  let normalized = rawPath.replace(/\\/gu, "/").trim();
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  while (normalized.startsWith("/")) normalized = normalized.slice(1);
  if (!normalized || /^[a-zA-Z]:/u.test(normalized)) return null;

  const rawSegments = normalized.split("/").filter((s) => s.length > 0);
  if (rawSegments.length === 0 || rawSegments.length > MAX_SCAN_DEPTH + 4) return null;

  const cleanSegments = [];
  for (let i = 0; i < rawSegments.length; i += 1) {
    const seg = rawSegments[i];
    if (seg === "." || seg === "..") return null;
    // Strip unsafe control chars
    const safeSeg = seg.replace(/[\u0000-\u001f\u007f]/gu, "").trim();
    if (!safeSeg || safeSeg === "." || safeSeg === "..") return null;
    if (isIgnoredPathSegment(safeSeg)) return null;
    cleanSegments.push(safeSeg);
  }
  return cleanSegments.join("/");
}

function decodeZipName(nameBuf, utf8Flag) {
  if (utf8Flag) return nameBuf.toString("utf8");
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(nameBuf);
  } catch {
    try {
      return new TextDecoder("gb18030", { fatal: false }).decode(nameBuf);
    } catch {
      return nameBuf.toString("latin1");
    }
  }
}

function findZipEocd(buf) {
  const minLen = 22;
  if (buf.length < minLen) return -1;
  const maxScan = Math.min(buf.length - minLen, 65535);
  for (let offset = buf.length - minLen; offset >= buf.length - minLen - maxScan; offset -= 1) {
    if (buf.readUInt32LE(offset) === 0x06054b50) {
      const commentLen = buf.readUInt16LE(offset + 20);
      if (offset + minLen + commentLen <= buf.length) {
        return offset;
      }
    }
  }
  return -1;
}

/**
 * Parses a ZIP buffer purely with Node 22 Buffer + node:zlib.
 */
export function parseZipBuffer(
  buf,
  {
    includeCode = false,
    extractData = true,
    maxFiles = MAX_ARCHIVE_FILES,
    maxFileBytes = MAX_ARCHIVE_FILE_BYTES,
    maxTotalBytes = MAX_ARCHIVE_TOTAL_BYTES,
  } = {},
) {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error("Invalid ZIP archive (too small)");
  }
  const eocdOffset = findZipEocd(buf);
  if (eocdOffset < 0) {
    throw new Error("Invalid ZIP archive (End of Central Directory not found)");
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (totalEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    throw new Error("ZIP64 archives exceed inline browser upload limits; please extract locally and mount folder");
  }
  if (cdOffset + cdSize > buf.length) {
    throw new Error("Corrupted ZIP archive (Central Directory out of bounds)");
  }

  const entries = [];
  let ignoredCount = 0;
  let unsupportedCount = 0;
  let totalUncompressed = 0;

  let ptr = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let i = 0; i < totalEntries && ptr + 46 <= cdEnd; i += 1) {
    if (buf.readUInt32LE(ptr) !== 0x02014b50) {
      throw new Error("Corrupted ZIP Central Directory header");
    }
    const versionMadeBy = buf.readUInt16LE(ptr + 4);
    const hostOs = versionMadeBy >>> 8;
    const flags = buf.readUInt16LE(ptr + 8);
    const method = buf.readUInt16LE(ptr + 10);
    const compSize = buf.readUInt32LE(ptr + 20);
    const uncompSize = buf.readUInt32LE(ptr + 24);
    const nameLen = buf.readUInt16LE(ptr + 28);
    const extraLen = buf.readUInt16LE(ptr + 30);
    const commentLen = buf.readUInt16LE(ptr + 32);
    const extAttr = buf.readUInt32LE(ptr + 38);
    const localOffset = buf.readUInt32LE(ptr + 42);

    const nameStart = ptr + 46;
    const nameEnd = nameStart + nameLen;
    if (nameEnd > cdEnd) throw new Error("Corrupted ZIP filename length");
    const rawName = decodeZipName(buf.subarray(nameStart, nameEnd), (flags & 0x0800) !== 0);
    ptr = nameEnd + extraLen + commentLen;

    // Skip directories & symlinks (check DOS directory bit only for DOS/NTFS/VFAT creators)
    const unixMode = (extAttr >>> 16) & 0o170000;
    const isDosDir = (hostOs === 0 || hostOs === 10 || hostOs === 14) && (extAttr & 0x10) !== 0;
    const isDir = rawName.endsWith("/") || isDosDir || unixMode === 0o040000;
    const isSymlink = unixMode === 0o120000;
    if (isDir || isSymlink) {
      if (isSymlink) ignoredCount += 1;
      continue;
    }

    const relPath = sanitizeRelativePath(rawName);
    if (!relPath) {
      ignoredCount += 1;
      continue;
    }

    const ext = path.extname(relPath).toLowerCase();
    if (!isSupportedKnowledgeExt(ext, { includeCode })) {
      ignoredCount += 1;
      continue;
    }

    if ((flags & 0x0001) !== 0 || (method !== 0 && method !== 8)) {
      unsupportedCount += 1;
      continue;
    }

    if (uncompSize > maxFileBytes) {
      ignoredCount += 1;
      continue;
    }

    if (entries.length >= maxFiles) {
      throw new Error(`Archive contains too many supported files (limit: ${maxFiles})`);
    }

    // Anti zip-bomb expansion pre-check based on declared header
    if (compSize > 0 && uncompSize / compSize > 200 && uncompSize > 8 * 1024 * 1024) {
      throw new Error(`Suspicious compression ratio rejected for '${relPath}'`);
    }

    if (!extractData) {
      totalUncompressed += uncompSize;
      if (totalUncompressed > maxTotalBytes) {
        throw new Error(
          `Archive uncompressed size exceeds limit (${Math.round(maxTotalBytes / 1024 / 1024)} MiB)`,
        );
      }
    }

    let data = null;
    if (extractData) {
      const remainingBudget = maxTotalBytes - totalUncompressed;
      if (remainingBudget < 0) {
        throw new Error(
          `Archive uncompressed size exceeds limit (${Math.round(maxTotalBytes / 1024 / 1024)} MiB)`,
        );
      }
      if (localOffset + 30 > buf.length || buf.readUInt32LE(localOffset) !== 0x04034b50) {
        throw new Error(`Corrupted ZIP local header for '${relPath}'`);
      }
      const localNameLen = buf.readUInt16LE(localOffset + 26);
      const localExtraLen = buf.readUInt16LE(localOffset + 28);
      const dataStart = localOffset + 30 + localNameLen + localExtraLen;
      const dataEnd = dataStart + compSize;
      if (dataEnd > buf.length) {
        throw new Error(`Truncated ZIP entry data for '${relPath}'`);
      }
      const rawSlice = buf.subarray(dataStart, dataEnd);
      const maxAllowedThisFile = Math.min(maxFileBytes, remainingBudget);
      if (method === 0) {
        if (rawSlice.byteLength > maxAllowedThisFile) {
          throw new Error(
            rawSlice.byteLength > maxFileBytes
              ? `Extracted file '${relPath}' exceeds per-file limit`
              : `Archive uncompressed size exceeds limit (${Math.round(maxTotalBytes / 1024 / 1024)} MiB)`,
          );
        }
        data = Buffer.from(rawSlice);
      } else {
        try {
          data = zlib.inflateRawSync(rawSlice, { maxOutputLength: maxAllowedThisFile });
        } catch (err) {
          if (
            err?.code === "ERR_BUFFER_OUT_OF_BOUNDS" ||
            /maxOutputLength|Cannot create a Buffer|limit/iu.test(String(err?.message || ""))
          ) {
            throw new Error(
              remainingBudget < maxFileBytes
                ? `Archive uncompressed size exceeds limit (${Math.round(maxTotalBytes / 1024 / 1024)} MiB)`
                : `Extracted file '${relPath}' exceeds per-file limit`,
            );
          }
          throw err;
        }
      }
      const actualSize = data.byteLength;
      if (actualSize > maxFileBytes) {
        throw new Error(`Extracted file '${relPath}' exceeds per-file limit`);
      }
      if (compSize > 0 && actualSize / compSize > 200 && actualSize > 8 * 1024 * 1024) {
        throw new Error(`Suspicious compression ratio rejected for '${relPath}'`);
      }
      totalUncompressed += actualSize;
      if (totalUncompressed > maxTotalBytes) {
        throw new Error(
          `Archive uncompressed size exceeds limit (${Math.round(maxTotalBytes / 1024 / 1024)} MiB)`,
        );
      }
    }

    entries.push({
      relPath,
      fileName: path.basename(relPath),
      ext,
      size: data ? data.byteLength : uncompSize,
      data,
    });
  }

  return normalizeArchiveEntries(entries, { ignoredCount, unsupportedCount, format: "zip" });
}

function parseTarOctal(buf, start, length) {
  // Handle GNU base-256 encoding when high bit is set
  if ((buf[start] & 0x80) !== 0) {
    let val = 0;
    for (let i = 1; i < length; i += 1) {
      val = val * 256 + buf[start + i];
    }
    return val;
  }
  const str = buf
    .subarray(start, start + length)
    .toString("ascii")
    .replace(/\0.*$/u, "")
    .trim();
  if (!str) return 0;
  const parsed = parseInt(str, 8);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
}

function parsePaxHeaders(paxBuf) {
  const buf = Buffer.isBuffer(paxBuf) ? paxBuf : Buffer.from(String(paxBuf ?? ""), "utf8");
  const out = {};
  let idx = 0;
  while (idx < buf.length) {
    const sp = buf.indexOf(0x20, idx);
    if (sp < 0) break;
    const len = parseInt(buf.subarray(idx, sp).toString("ascii"), 10);
    if (!Number.isFinite(len) || len <= 0 || idx + len > buf.length) break;
    let recEnd = idx + len;
    if (recEnd > sp + 1 && buf[recEnd - 1] === 0x0a) recEnd -= 1;
    const eq = buf.indexOf(0x3d, sp + 1);
    if (eq > sp && eq < recEnd) {
      const key = buf.subarray(sp + 1, eq).toString("utf8");
      const val = buf.subarray(eq + 1, recEnd).toString("utf8");
      out[key] = val;
    }
    idx += len;
  }
  return out;
}

/**
 * Parses a TAR or TAR.GZ / TGZ buffer purely with Node 22 Buffer + node:zlib.
 */
export function parseTarBuffer(
  rawBuf,
  {
    gzipped = false,
    includeCode = false,
    extractData = true,
    maxFiles = MAX_ARCHIVE_FILES,
    maxFileBytes = MAX_ARCHIVE_FILE_BYTES,
    maxTotalBytes = MAX_ARCHIVE_TOTAL_BYTES,
  } = {},
) {
  const isGzip = gzipped || (rawBuf.length >= 2 && rawBuf[0] === 0x1f && rawBuf[1] === 0x8b);
  const tarBuf = isGzip
    ? zlib.gunzipSync(rawBuf, { maxOutputLength: maxTotalBytes + 4 * 1024 * 1024 })
    : rawBuf;

  const entries = [];
  let ignoredCount = 0;
  let totalUncompressed = 0;
  let offset = 0;
  let pendingLongName = "";
  let globalPax = {};
  let pendingPax = null;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    // Check all-zero end-of-archive block
    let allZero = true;
    for (let i = 0; i < 512; i += 1) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawNameField = header.subarray(0, 100).toString("utf8").replace(/\0.*$/u, "");
    const prefixField = header.subarray(345, 500).toString("utf8").replace(/\0.*$/u, "");
    const octalSize = parseTarOctal(header, 124, 12);
    const typeFlag = String.fromCharCode(header[156] || 48);

    const isMetaRecord = typeFlag === "L" || typeFlag === "x" || typeFlag === "g";
    const effectivePax = !isMetaRecord
      ? pendingPax
        ? { ...globalPax, ...pendingPax }
        : globalPax
      : null;
    const paxSize =
      effectivePax && effectivePax.size !== undefined ? Number(effectivePax.size) : NaN;
    const size = Number.isFinite(paxSize) && paxSize >= 0 ? paxSize : octalSize;

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    const blocks = Math.ceil(size / 512);
    offset = dataStart + blocks * 512;
    if (dataEnd > tarBuf.length) {
      throw new Error("Truncated TAR archive");
    }

    if (typeFlag === "L") {
      pendingLongName = tarBuf.subarray(dataStart, dataEnd).toString("utf8").replace(/\0.*$/u, "");
      continue;
    }
    if (typeFlag === "x" || typeFlag === "g") {
      const pax = parsePaxHeaders(tarBuf.subarray(dataStart, dataEnd));
      if (typeFlag === "g") {
        globalPax = { ...globalPax, ...pax };
      } else {
        pendingPax = { ...(pendingPax || {}), ...pax };
      }
      continue;
    }

    const fullName =
      effectivePax?.path ||
      pendingLongName ||
      (prefixField ? `${prefixField}/${rawNameField}` : rawNameField);
    pendingLongName = "";
    pendingPax = null;

    // Only accept regular files ('0' or '\0')
    if (typeFlag !== "0" && typeFlag !== "\0") {
      if (typeFlag === "1" || typeFlag === "2") ignoredCount += 1;
      continue;
    }

    const relPath = sanitizeRelativePath(fullName);
    if (!relPath) {
      ignoredCount += 1;
      continue;
    }
    const ext = path.extname(relPath).toLowerCase();
    if (!isSupportedKnowledgeExt(ext, { includeCode })) {
      ignoredCount += 1;
      continue;
    }
    if (size > maxFileBytes) {
      ignoredCount += 1;
      continue;
    }
    if (entries.length >= maxFiles) {
      throw new Error(`Archive contains too many supported files (limit: ${maxFiles})`);
    }
    totalUncompressed += size;
    if (totalUncompressed > maxTotalBytes) {
      throw new Error(
        `Archive uncompressed size exceeds limit (${Math.round(maxTotalBytes / 1024 / 1024)} MiB)`,
      );
    }

    entries.push({
      relPath,
      fileName: path.basename(relPath),
      ext,
      size,
      data: extractData ? Buffer.from(tarBuf.subarray(dataStart, dataEnd)) : null,
    });
  }

  return normalizeArchiveEntries(entries, {
    ignoredCount,
    unsupportedCount: 0,
    format: isGzip ? "tar.gz" : "tar",
  });
}

function normalizeArchiveEntries(entries, meta) {
  // Deduplicate identical relative paths (last entry wins, matching standard tar/zip extractors)
  const dedupedMap = new Map();
  let duplicateIgnored = 0;
  for (const e of entries) {
    if (dedupedMap.has(e.relPath)) {
      duplicateIgnored += 1;
    }
    dedupedMap.set(e.relPath, e);
  }
  const uniqueEntries = [...dedupedMap.values()];

  // Detect single wrapping root folder (e.g. "handbook/docs/a.md" -> rootName = "handbook")
  let commonRoot = "";
  if (uniqueEntries.length > 0 && uniqueEntries.every((e) => e.relPath.includes("/"))) {
    const firstRoot = uniqueEntries[0].relPath.split("/")[0];
    if (firstRoot && uniqueEntries.every((e) => e.relPath.startsWith(`${firstRoot}/`))) {
      commonRoot = firstRoot;
    }
  }
  const normalizedEntries = commonRoot
    ? uniqueEntries.map((e) => ({
        ...e,
        relPath: e.relPath.slice(commonRoot.length + 1),
      }))
    : uniqueEntries;

  const extCounts = {};
  let totalBytes = 0;
  for (const e of normalizedEntries) {
    extCounts[e.ext] = (extCounts[e.ext] || 0) + 1;
    totalBytes += e.size;
  }

  return {
    format: meta.format,
    commonRoot,
    entries: normalizedEntries,
    fileCount: normalizedEntries.length,
    totalBytes,
    extCounts,
    ignoredCount: (meta.ignoredCount || 0) + duplicateIgnored,
    unsupportedCount: meta.unsupportedCount || 0,
  };
}

/**
 * Unified archive parser supporting .zip, .tar.gz, .tgz, .tar.
 */
export function parseArchiveBuffer(buf, fileName, options = {}) {
  const lower = String(fileName || "").trim().toLowerCase();
  if (lower.endsWith(".zip") || (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b)) {
    return parseZipBuffer(buf, options);
  }
  if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) {
    return parseTarBuffer(buf, { ...options, gzipped: true });
  }
  if (lower.endsWith(".tar")) {
    return parseTarBuffer(buf, { ...options, gzipped: false });
  }
  throw new Error(`Unsupported archive format '${fileName}'. Supported: .zip, .tar.gz, .tgz, .tar`);
}

/**
 * Safely writes parsed archive/bundle entries into destDir preserving sanitized hierarchy.
 */
export async function materializeEntriesToDir(entries, destDir) {
  const rootAbs = path.resolve(destDir);
  await mkdir(rootAbs, { recursive: true });
  const written = [];

  for (const entry of entries) {
    const safeRel = sanitizeRelativePath(entry.relPath);
    if (!safeRel || !entry.data) continue;
    const targetAbs = path.resolve(rootAbs, ...safeRel.split("/"));
    // Defense-in-depth path confinement check
    if (targetAbs !== rootAbs && !targetAbs.startsWith(`${rootAbs}${path.sep}`)) {
      throw new Error(`Refused path escape outside vault: '${entry.relPath}'`);
    }
    await mkdir(path.dirname(targetAbs), { recursive: true });
    await writeFile(targetAbs, entry.data, { mode: 0o644 });
    written.push({
      relPath: safeRel,
      filePath: targetAbs,
      fileName: path.basename(targetAbs),
      ext: path.extname(targetAbs).toLowerCase(),
      size: entry.data.byteLength,
    });
  }
  return written;
}

/**
 * Recursively scans a local directory without following symlinks.
 */
export async function scanLocalDirectory(
  rootDir,
  { includeCode = false, maxFiles = MAX_SCAN_FILES, maxDepth = MAX_SCAN_DEPTH } = {},
) {
  const rootAbs = path.resolve(rootDir);
  const rootStat = await lstat(rootAbs);
  if (!rootStat.isDirectory()) {
    throw new Error(`Path is not a directory: ${rootAbs}`);
  }

  const files = [];
  const extCounts = {};
  let ignoredCount = 0;
  let totalBytes = 0;
  let truncated = false;

  async function walk(curDir, relPrefix, depth) {
    if (depth > maxDepth) return;
    let dirEntries;
    try {
      dirEntries = await readdir(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    dirEntries.sort((a, b) => a.name.localeCompare(b.name));

    for (const d of dirEntries) {
      if (isIgnoredPathSegment(d.name)) {
        ignoredCount += 1;
        continue;
      }
      const fullPath = path.join(curDir, d.name);
      const relPath = relPrefix ? `${relPrefix}/${d.name}` : d.name;

      let st;
      try {
        st = await lstat(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        ignoredCount += 1;
        continue;
      }
      if (st.isDirectory()) {
        await walk(fullPath, relPath, depth + 1);
        if (truncated) return;
        continue;
      }
      if (!st.isFile()) continue;

      const ext = path.extname(d.name).toLowerCase();
      if (!isSupportedKnowledgeExt(ext, { includeCode })) {
        ignoredCount += 1;
        continue;
      }

      if (files.length >= maxFiles) {
        truncated = true;
        return;
      }

      files.push({
        relPath,
        filePath: fullPath,
        fileName: d.name,
        ext,
        size: Number(st.size || 0),
        mtimeMs: Number(st.mtimeMs || 0),
      });
      extCounts[ext] = (extCounts[ext] || 0) + 1;
      totalBytes += Number(st.size || 0);
    }
  }

  await walk(rootAbs, "", 0);

  return {
    rootPath: rootAbs,
    folderName: path.basename(rootAbs) || "folder",
    files,
    fileCount: files.length,
    totalBytes,
    extCounts,
    ignoredCount,
    truncated,
  };
}

/**
 * Derives clean topic tags from relative folder hierarchy + optional user tags.
 */
export function deriveFolderTags(relPath, extraTags = [], ext = "") {
  const out = [];
  const pushUnique = (tag) => {
    const clean = String(tag || "")
      .trim()
      .replace(/^#+/u, "")
      .replace(/[\s/\\]+/gu, "-")
      .slice(0, 32);
    if (!clean) return;
    const lower = clean.toLowerCase();
    if (!out.some((x) => x.toLowerCase() === lower)) out.push(clean);
  };

  for (const t of extraTags || []) pushUnique(t);
  const parts = String(relPath || "").split("/").filter(Boolean);
  // Directory segments excluding filename
  for (const seg of parts.slice(0, -1).slice(0, 3)) {
    pushUnique(seg);
  }
  const cleanExt = String(ext || "").replace(/^\./u, "").toLowerCase();
  if (cleanExt === "pdf" || cleanExt === "docx" || cleanExt === "pptx" || cleanExt === "xlsx") {
    pushUnique(cleanExt);
  }
  return out.slice(0, 8);
}

/**
 * Builds Folder MOC (Map of Content) index card fields linking all imported files via [[wikilinks]].
 */
export function buildFolderMocPayload({
  sourceName,
  kind = "local_dir",
  rootPath,
  docs = [],
  extraTags = [],
}) {
  const kindLabel =
    kind === "archive"
      ? "压缩包资料库"
      : kind === "uploaded_bundle"
        ? "托管文件夹资料库"
        : "本机挂载文件夹";

  const extCounts = {};
  const byDir = new Map();
  for (const doc of docs) {
    const ext = doc.ext || "(file)";
    extCounts[ext] = (extCounts[ext] || 0) + 1;
    const rel = doc.relPath || doc.fileName || doc.title;
    const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "(根目录)";
    let list = byDir.get(dir);
    if (!list) {
      list = [];
      byDir.set(dir, list);
    }
    list.push(doc);
  }

  const extSummary = Object.entries(extCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 6)
    .map(([k, v]) => `${k.replace(/^\./u, "").toUpperCase()} ×${v}`)
    .join(" / ");

  const outline = [...byDir.entries()].slice(0, 24).map(([dir, items]) => ({
    title: `${dir} (${items.length} 个文件)`,
    level: 1,
    hint: items
      .slice(0, 3)
      .map((d) => d.shortId)
      .join(", "),
  }));

  const noteLines = [
    `本卡片为「${sourceName}」(${kindLabel}) 的目录总览图谱（MOC），收录 ${docs.length} 份文件索引。`,
    "Agent 可通过下方 [[wikilinks]] 互链或 kb_batch_get 批量拉取目标子文档：",
    "",
  ];
  let linkedCount = 0;
  for (const [dir, items] of byDir.entries()) {
    noteLines.push(`### ${dir}`);
    for (const d of items) {
      if (linkedCount >= 200) break;
      const extTag = d.ext ? ` (${d.ext})` : "";
      noteLines.push(`- [[${d.shortId}]] ${d.title}${extTag}${d.relPath ? ` — \`${d.relPath}\`` : ""}`);
      linkedCount += 1;
    }
    if (linkedCount >= 200) {
      noteLines.push(`- ... 其余 ${docs.length - linkedCount} 份文档请通过 kb_list_docs 浏览`);
      break;
    }
    noteLines.push("");
  }

  const tags = ["目录总览", "moc", ...(kind === "archive" ? ["压缩包"] : ["文件夹"]), ...(extraTags || [])];
  const uniqueTags = [];
  for (const t of tags) {
    const clean = String(t || "").trim();
    if (clean && !uniqueTags.includes(clean)) uniqueTags.push(clean);
  }

  return {
    title: `[目录] ${sourceName}`,
    sourceType: "dir_ref",
    filePath: rootPath,
    summary: `${kindLabel}「${sourceName}」总览索引，共 ${docs.length} 份资料（${extSummary || "多格式"}）。包含完整子目录结构与全部子文档 [[wikilinks]] 导航。`,
    outline,
    problems: [
      `${sourceName} 目录里有哪些文档和资料？`,
      `${sourceName} 知识包结构总览是什么？`,
    ],
    tags: uniqueTags.slice(0, 10),
    notes: noteLines.join("\n").trim(),
  };
}
