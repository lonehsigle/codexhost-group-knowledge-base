import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, "..");
const distDir = path.join(root, "dist");
const pkgDir = path.join(distDir, "package");

const manifest = JSON.parse(readFileSync(path.join(root, "manifest.json"), "utf8"));
const pkgJson = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));

if (manifest.manifestVersion !== 2 || !manifest.id || !manifest.version) {
  throw new Error("Invalid manifest.json");
}
if (pkgJson.version !== manifest.version) {
  throw new Error(`Version mismatch: package.json (${pkgJson.version}) !== manifest.json (${manifest.version})`);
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

// Mirror CodexHost Extensions Registry static safety checks across packaged source files
const BLOCKED_PATTERNS = [
  ["eval", /\beval\s*\(/u],
  ["Function constructor", /\bnew\s+Function\b/u],
  ["child_process", /\bchild_process\b/u],
];

function walkFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else if (/\.(?:mjs|js|cjs)$/u.test(entry.name)) out.push(full);
  }
  return out;
}

for (const sub of ["backend", "shared", "web", "page"]) {
  for (const file of walkFiles(path.join(root, sub))) {
    const content = readFileSync(file, "utf8");
    for (const [label, re] of BLOCKED_PATTERNS) {
      if (re.test(content)) {
        throw new Error(`Static safety scan blocked ${path.relative(root, file)}: matched ${label}`);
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
const iconSize = statSync(path.join(pkgDir, manifest.icon)).size;
if (iconSize > MAX_ICON_BYTES) {
  throw new Error(`Icon exceeds 128 KiB limit: ${iconSize} bytes`);
}
for (const shot of manifest.screenshots ?? []) {
  const shotSize = statSync(path.join(pkgDir, shot)).size;
  if (shotSize > MAX_SCREENSHOT_BYTES) {
    throw new Error(`Screenshot ${shot} exceeds 512 KiB limit: ${shotSize} bytes`);
  }
}
console.log(`Packed ${zipPath} (${zipSize} bytes, icon ${iconSize} bytes, static scan & size limits OK)`);
