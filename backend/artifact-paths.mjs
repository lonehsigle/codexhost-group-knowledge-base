/**
 * Path helpers for Group Task Board deliverables.
 *
 * CodexHost v0.56 moved managed Git worktrees from `<dataDir>/worktrees` to `<dataDir>-worktrees`
 * and lets users delete them in one click, so a zero-copy `file_ref` into a worktree can go
 * missing at any time. Relative artifact paths belong to a member's own workspace.
 */

import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";

const ARTIFACT_ORIGIN_RE = /artifact-origin:(\S+)/gu;
const URL_RE = /^https?:\/\//iu;

export function normalizeComparablePath(filePath) {
  const raw = String(filePath ?? "").trim();
  if (!raw) return "";
  if (URL_RE.test(raw)) return raw.toLowerCase();
  const resolved = path.isAbsolute(raw) ? path.resolve(raw) : raw;
  return resolved.replace(/\\/gu, "/").toLowerCase();
}

/** Stable identity of one task artifact; relative paths are only unique within their room. */
export function artifactOriginKey(scopeId, artifactPath) {
  const norm = normalizeComparablePath(artifactPath);
  if (!norm || URL_RE.test(norm) || path.isAbsolute(String(artifactPath).trim())) return norm;
  return `rel:${String(scopeId ?? "").trim().toLowerCase()}:${norm}`;
}

/** Marker kept in card notes whenever the stored file path differs from the board's artifact path. */
export function buildArtifactOriginMarker(scopeId, artifactPath) {
  return `artifact-origin:${encodeURIComponent(artifactOriginKey(scopeId, artifactPath))}`;
}

export function readArtifactOriginKeys(notes) {
  const keys = [];
  for (const match of String(notes ?? "").matchAll(ARTIFACT_ORIGIN_RE)) {
    try {
      keys.push(decodeURIComponent(match[1]));
    } catch {
      // Ignore markers damaged by manual edits.
    }
  }
  return keys;
}

function realPathOr(target) {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

function isInside(root, target) {
  const rel = path.relative(root, target);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/** Same roots as CodexHost v0.56 `configuredManagedWorktreesRoots`. */
export function managedWorktreeRoots(hostDataDir, env = process.env) {
  const roots = [`${hostDataDir}-worktrees`, path.join(hostDataDir, "worktrees")];
  try {
    const stored = JSON.parse(readFileSync(path.join(hostDataDir, "worktree-storage-v1.json"), "utf8"));
    if (stored?.version === 1 && typeof stored.worktreesDir === "string") {
      const dir = stored.worktreesDir.trim();
      if (path.isAbsolute(dir)) roots.push(dir);
    }
  } catch {
    // Hosts before v0.56, or no custom directory configured.
  }
  const override = env?.CODEXHOST_WORKTREES_DIR?.trim();
  if (override) roots.push(path.resolve(override));
  return roots;
}

export function isManagedWorktreePath(filePath, roots) {
  const raw = String(filePath ?? "").trim();
  if (!raw || !path.isAbsolute(raw)) return false;
  const resolved = path.resolve(raw);
  // Per-volume and parent-directory pools: `<volume or parent>/.codexhost-worktrees/<repo>/<branch>`.
  if (resolved.split(/[\\/]/u).slice(0, -1).includes(".codexhost-worktrees")) return true;
  const real = realPathOr(resolved);
  return roots.some((root) => isInside(path.resolve(root), resolved) || isInside(realPathOr(root), real));
}

/**
 * CodexHost v0.71.0+ (PR #3684/#3687) separates an Agent Artifact's physical execution/binding
 * directory (`workspaceRoot` / `cwd`) from its movable display project path (`projectPath`).
 * Reading, binding, syncing, and opening files must prefer `workspaceRoot` and only fall back
 * to `projectPath` for legacy records that did not store `workspaceRoot` separately.
 */
export function resolveCodexHostArtifactWorkspaceRoot(artifactRecord) {
  if (!artifactRecord || typeof artifactRecord !== "object") return "";
  const candidates = [
    artifactRecord.workspaceRoot,
    artifactRecord.cwd,
    artifactRecord.projectPath,
  ];
  for (const dir of candidates) {
    if (typeof dir === "string" && dir.trim() && path.isAbsolute(dir.trim())) {
      return dir.trim();
    }
  }
  return "";
}

/**
 * Find the file a relative artifact path refers to: an explicit CodexHost v0.71+ `workspaceRoot`
 * (when supplied), then the assignee's workspace, then the room's, then other members'.
 * Returns "" when nothing matches so callers keep the path verbatim.
 */
export function resolveRelativeArtifact(artifactPath, room, assigneeMemberId = "", options = null) {
  const members = (room?.members ?? []).filter((m) => m.status !== "removed" && m.cwd);
  const assignee = members.find((m) => m.memberId === assigneeMemberId);
  const explicitWorkspaceRoot =
    options && typeof options === "object"
      ? resolveCodexHostArtifactWorkspaceRoot(options)
      : "";
  const bases = [
    explicitWorkspaceRoot,
    assignee?.cwd,
    room?.defaultCwd,
    ...(room?.workspaceDirs ?? []),
    ...members.map((m) => m.cwd),
  ].filter((dir) => typeof dir === "string" && path.isAbsolute(dir));
  for (const base of new Set(bases)) {
    const candidate = path.resolve(base, artifactPath);
    if (!isInside(path.resolve(base), candidate) || !existsSync(candidate)) continue;
    // A symlink inside the workspace must not lead the card outside of it.
    if (isInside(realPathOr(base), realPathOr(candidate))) return candidate;
  }
  return "";
}

/** Size of a regular file, or -1 for directories and unreadable paths. */
export function regularFileSize(filePath) {
  try {
    const info = statSync(filePath);
    return info.isFile() ? info.size : -1;
  } catch {
    return -1;
  }
}
