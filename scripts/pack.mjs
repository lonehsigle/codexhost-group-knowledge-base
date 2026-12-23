import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const distDir = path.join(root, "dist");
const pkgDir = path.join(distDir, "package");

const manifest = JSON.parse(readFileSync(path.join(root, "manifest.json"), "utf8"));
const pkgJson = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));

// Align strictly with CodexHost v0.49–v0.56 hostExtensionManifestV2Schema & host-extension-package.ts
const EXT_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const WINDOWS_RESERVED_RE = /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/iu;
const PACKAGE_INDEX_NAME = ".host-extension-generation.json";
const ALLOWED_PACKAGE_SUFFIX_RE = /\.(?:js|mjs|cjs|css|json|png|jpe?g|webp|gif|woff2|md|txt|svg|ts|tsx|ya?ml)$/iu;
const ALLOWED_PACKAGE_BASENAME_RE = /^(?:licen[cs]e|notice|\.gitignore|\.gitattributes)$/iu;

function canonicalPath(relPath) {
  return String(relPath ?? "").normalize("NFC").toLowerCase();
}

function checkLocalizedTextLength(fieldName, value, maxLen, minLen = 1) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`manifest.${fieldName} must be localized object { en, "zh-CN" }`);
  }
  const keys = Object.keys(value);
  if (keys.length !== 2 || !Object.hasOwn(value, "en") || !Object.hasOwn(value, "zh-CN")) {
    throw new Error(`manifest.${fieldName} must contain strictly { en, "zh-CN" }`);
  }
  for (const k of ["en", "zh-CN"]) {
    const v = value[k];
    if (typeof v !== "string") {
      throw new Error(`manifest.${fieldName}.${k} must be a string`);
    }
    const trimmed = v.trim();
    if (trimmed.length < minLen || trimmed.length > maxLen) {
      throw new Error(`manifest.${fieldName}.${k} must be ${minLen}..${maxLen} chars (got ${trimmed.length})`);
    }
  }
}

function assertPortableRelPath(relPath, label = "path") {
  const norm = String(relPath ?? "").replace(/\\/gu, "/");
  if (!norm || norm.startsWith("/") || norm.endsWith("/")) {
    throw new Error(`Invalid relative ${label}: "${relPath}"`);
  }
  const segs = norm.split("/");
  if (segs.length > 32) {
    throw new Error(`Path depth exceeds 32 (${label}): "${relPath}"`);
  }
  for (const seg of segs) {
    if (!seg || seg === "." || seg === "..") {
      throw new Error(`Unsafe path segment in ${label}: "${relPath}"`);
    }
    if (/[\x00-\x1f<>:"|?*]/u.test(seg)) {
      throw new Error(`Illegal character in ${label}: "${relPath}"`);
    }
    if (seg.endsWith(".") || seg.endsWith(" ")) {
      throw new Error(`Trailing dot/space in ${label}: "${relPath}"`);
    }
    if (WINDOWS_RESERVED_RE.test(seg)) {
      throw new Error(`Windows reserved segment in ${label}: "${relPath}"`);
    }
  }
}

function assertImageMagic(absPath, relPath) {
  const buf = readFileSync(absPath);
  const ext = path.extname(relPath).toLowerCase();
  if (ext === ".png") {
    const ok = buf.length >= 8 && buf.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"));
    if (!ok) throw new Error(`Invalid PNG magic bytes: ${relPath}`);
  } else if (ext === ".jpg" || ext === ".jpeg") {
    const ok = buf.length >= 3 && buf.subarray(0, 3).equals(Buffer.from("ffd8ff", "hex"));
    if (!ok) throw new Error(`Invalid JPEG magic bytes: ${relPath}`);
  } else if (ext === ".webp") {
    const ok =
      buf.length >= 12 &&
      buf.subarray(0, 4).toString("ascii") === "RIFF" &&
      buf.subarray(8, 12).toString("ascii") === "WEBP";
    if (!ok) throw new Error(`Invalid WebP magic bytes: ${relPath}`);
  } else {
    throw new Error(`Unsupported image extension for ${relPath} (expected png/jpeg/webp)`);
  }
  return buf.length;
}

if (manifest.manifestVersion !== 2 || !manifest.id || !manifest.version) {
  throw new Error("Invalid manifest.json");
}
if (!EXT_ID_RE.test(manifest.id) || WINDOWS_RESERVED_RE.test(manifest.id)) {
  throw new Error(`Invalid manifest.id "${manifest.id}" (must match ${EXT_ID_RE} and not be Windows-reserved)`);
}
if (typeof manifest.version !== "string" || !manifest.version.trim() || manifest.version.trim().length > 128) {
  throw new Error(`Invalid manifest.version "${manifest.version}"`);
}
if (pkgJson.version !== manifest.version) {
  throw new Error(`Version mismatch: package.json (${pkgJson.version}) !== manifest.json (${manifest.version})`);
}
checkLocalizedTextLength("name", manifest.name, 128, 1);
if (manifest.description !== undefined) checkLocalizedTextLength("description", manifest.description, 4096, 0);
if (manifest.details !== undefined) checkLocalizedTextLength("details", manifest.details, 16384, 0);
if (manifest.page?.title !== undefined) checkLocalizedTextLength("page.title", manifest.page.title, 128, 1);

// Hosts before v0.50 validate manifests strictly and reject the whole package on this field.
if (manifest.permissions !== undefined) {
  throw new Error("manifest.permissions would make the extension uninstallable on CodexHost < v0.50");
}

if (Array.isArray(manifest.screenshots) && manifest.screenshots.length > 4) {
  throw new Error(`Too many screenshots: ${manifest.screenshots.length} (max 4)`);
}

const frontendEntries = [manifest.web?.entry, manifest.page?.entry, manifest.widget?.entry]
  .filter(Boolean)
  .map(canonicalPath);
if (manifest.backend?.entry && frontendEntries.includes(canonicalPath(manifest.backend.entry))) {
  throw new Error(`backend.entry (${manifest.backend.entry}) must be distinct from frontend entries`);
}

const declaredPaths = [
  manifest.icon,
  ...(manifest.screenshots ?? []),
  manifest.web?.entry,
  manifest.web?.style,
  manifest.page?.entry,
  manifest.page?.style,
  manifest.backend?.entry,
].filter(Boolean);

for (const rel of declaredPaths) {
  assertPortableRelPath(rel, "manifest entry");
  if (!existsSync(path.join(root, rel))) {
    throw new Error(`Missing manifest-declared file: ${rel}`);
  }
}

for (const cssPath of [manifest.page?.style, manifest.web?.style].filter(Boolean)) {
  const css = readFileSync(path.join(root, cssPath), "utf8");
  if (/@import\b/iu.test(css)) {
    throw new Error(`${cssPath} must not use @import (incompatible with Desktop adoptedStyleSheets)`);
  }
}

// Guard: web/style.css must embed full page/style.css so CH Web main sidebar panels never render unstyled
const PAGE_SYNC_MARKER = "/* === SYNCED PAGE WORKBENCH STYLES (from page/style.css) === */";
const pageCss = readFileSync(path.join(root, manifest.page.style), "utf8").trim();
const webCss = readFileSync(path.join(root, manifest.web.style), "utf8");
const markerIdx = webCss.indexOf(PAGE_SYNC_MARKER);
if (markerIdx === -1) {
  throw new Error(`${manifest.web.style} is missing ${PAGE_SYNC_MARKER}; CH Web main sidebar panel requires synced page styles`);
}
const embeddedPageCss = webCss.slice(markerIdx + PAGE_SYNC_MARKER.length).trim();
if (embeddedPageCss !== pageCss) {
  throw new Error(`${manifest.web.style} embedded page styles are out of sync with ${manifest.page.style}`);
}

// Mirror CodexHost Extensions Registry & Desktop static linker checks across packaged source files
const BLOCKED_PATTERNS = [
  ["eval", /\beval\s*\(/u],
  ["Function constructor", /\bnew\s+Function\b/u],
  ["child_process", /\bchild_process\b/u],
];

function walkJsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkJsFiles(full));
    else if (/\.(?:mjs|js|cjs)$/u.test(entry.name)) out.push(full);
  }
  return out;
}

function stripSimpleComments(code) {
  return code
    .replace(/\/\*[\s\S]*?\*\//gu, "")
    .replace(/(^|[^:\\])\/\/[^\n]*/gu, "$1");
}

for (const sub of ["backend", "shared", "web", "page"]) {
  for (const file of walkJsFiles(path.join(root, sub))) {
    const content = readFileSync(file, "utf8");
    const rel = path.relative(root, file);
    for (const [label, re] of BLOCKED_PATTERNS) {
      if (re.test(content)) {
        throw new Error(`Static safety scan blocked ${rel}: matched ${label}`);
      }
    }
    // CodexHost Desktop surface linker forbids dynamic import() and bare package specifiers in frontend ESM
    if (sub !== "backend") {
      const stripped = stripSimpleComments(content);
      if (/\bimport\s*\(/u.test(stripped)) {
        throw new Error(`Desktop surface linker forbids dynamic import() in frontend module: ${rel}`);
      }
      const importFromRe = /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?["']([^"']+)["']/gu;
      let m;
      while ((m = importFromRe.exec(stripped)) !== null) {
        const spec = m[1];
        if (!spec.startsWith("./") && !spec.startsWith("../")) {
          throw new Error(`Desktop surface linker forbids non-relative specifier "${spec}" in ${rel}`);
        }
      }
    }
  }
}

rmSync(distDir, { recursive: true, force: true });
mkdirSync(pkgDir, { recursive: true });

const copyTargets = ["manifest.json", "README.md", "LICENSE", "COPYING.GPL-3.0.txt", "assets", "backend", "shared", "web", "page"];
for (const rel of copyTargets) {
  cpSync(path.join(root, rel), path.join(pkgDir, rel), {
    recursive: true,
    filter: (src) => path.basename(src) !== ".DS_Store",
  });
}

// Walk all packaged files: verify portable paths, case/NFC uniqueness, and allowed extensions
const seenNormalizedPaths = new Set();
let packagedFileCount = 0;
function auditPackageTree(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = path.relative(pkgDir, full).replace(/\\/gu, "/");
    assertPortableRelPath(rel, "packaged file");
    const dedupeKey = rel.normalize("NFC").toLowerCase();
    if (seenNormalizedPaths.has(dedupeKey)) {
      throw new Error(`Case/NFC duplicate path in package: ${rel}`);
    }
    seenNormalizedPaths.add(dedupeKey);
    if (entry.isDirectory()) {
      auditPackageTree(full);
    } else {
      packagedFileCount += 1;
      if (
        dedupeKey === PACKAGE_INDEX_NAME ||
        !(ALLOWED_PACKAGE_SUFFIX_RE.test(rel) || ALLOWED_PACKAGE_BASENAME_RE.test(entry.name))
      ) {
        throw new Error(`Disallowed file in extension package: ${rel}`);
      }
    }
  }
}
auditPackageTree(pkgDir);

const zipName = `${manifest.id}-v${manifest.version}.zip`;
const zipPath = path.join(distDir, zipName);
execFileSync("zip", ["-rq", zipPath, ".", "-x", "*.DS_Store"], {
  cwd: pkgDir,
  stdio: "inherit",
});

const MAX_ZIP_BYTES = 64 * 1024 * 1024;
const MAX_MANIFEST_BYTES = 128 * 1024;
const MAX_SCRIPT_BYTES = 2 * 1024 * 1024;
const MAX_STYLE_BYTES = 256 * 1024;
const MAX_ICON_BYTES = 128 * 1024;
const MAX_SCREENSHOT_BYTES = 512 * 1024;
const MAX_TOTAL_SCREENSHOTS_BYTES = 2 * 1024 * 1024;

const manifestSize = statSync(path.join(pkgDir, "manifest.json")).size;
if (manifestSize > MAX_MANIFEST_BYTES) {
  throw new Error(`manifest.json exceeds 128 KiB limit: ${manifestSize} bytes`);
}
for (const scriptPath of [manifest.web?.entry, manifest.page?.entry, manifest.backend?.entry].filter(Boolean)) {
  const sz = statSync(path.join(pkgDir, scriptPath)).size;
  if (sz > MAX_SCRIPT_BYTES) {
    throw new Error(`Script ${scriptPath} exceeds 2 MiB limit: ${sz} bytes`);
  }
}
for (const stylePath of [manifest.web?.style, manifest.page?.style].filter(Boolean)) {
  const sz = statSync(path.join(pkgDir, stylePath)).size;
  if (sz > MAX_STYLE_BYTES) {
    throw new Error(`Style ${stylePath} exceeds 256 KiB limit: ${sz} bytes`);
  }
}

const zipSize = statSync(zipPath).size;
if (zipSize > MAX_ZIP_BYTES) {
  throw new Error(`Zip exceeds 64 MiB limit: ${zipSize} bytes`);
}
const iconSize = assertImageMagic(path.join(pkgDir, manifest.icon), manifest.icon);
if (iconSize > MAX_ICON_BYTES) {
  throw new Error(`Icon exceeds 128 KiB limit: ${iconSize} bytes`);
}
let totalScreenshotsBytes = 0;
for (const shot of manifest.screenshots ?? []) {
  const shotSize = assertImageMagic(path.join(pkgDir, shot), shot);
  if (shotSize > MAX_SCREENSHOT_BYTES) {
    throw new Error(`Screenshot ${shot} exceeds 512 KiB limit: ${shotSize} bytes`);
  }
  totalScreenshotsBytes += shotSize;
}
if (totalScreenshotsBytes > MAX_TOTAL_SCREENSHOTS_BYTES) {
  throw new Error(`Total screenshots size exceeds 2 MiB limit: ${totalScreenshotsBytes} bytes`);
}

const zipSha256 = createHash("sha256").update(readFileSync(zipPath)).digest("hex");
console.log(
  `Packed ${zipPath} (${zipSize} bytes, ${packagedFileCount} files, icon ${iconSize} bytes, sha256=${zipSha256}, static scan & v0.56 package schema OK)`,
);
