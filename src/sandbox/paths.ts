import { lstatSync, realpathSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { basename, dirname, isAbsolute, join, resolve } from "node:path"
import { macGetMandatoryDenyEntries } from "@anthropic-ai/sandbox-runtime/dist/sandbox/macos-sandbox-utils.js"
import { containsGlobChars, denyGlobRegex, expandTilde, globToRegex, isAtOrUnder, normalizePathForSandbox, removeTrailingGlobSuffix } from "@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-utils.js"

/**
 * Paths inside a workspace that stay read-only: whoever writes them changes
 * what runs next (git hooks and config, a project plugin that could replace
 * this sandbox, project permission rules, Claude's configuration).
 * sandbox-runtime protects git hooks and config only under the process's own
 * directory, not under each session's.
 */
export function protectedPaths(workspace: string): string[] {
  return [
    join(workspace, ".git", "hooks"),
    join(workspace, ".git", "config"),
    join(workspace, ".opencode"),
    join(workspace, "opencode.json"),
    join(workspace, "opencode.jsonc"),
    ...claudeProtectedPaths(workspace),
  ]
}

/*
 * What Claude Code's own sandbox keeps read-only or unreadable on top of the
 * sandbox settings (as of Claude Code 2.1.292), so a command here cannot do
 * what the same command there cannot: Claude's configuration in the session's
 * directory and every directory above it up to home, Claude's state under
 * ~/.claude, and the credentials it keeps there.
 */
const CLAUDE_CONFIG = [
  ".claude/skills", ".claude/hooks", ".claude/commands", ".claude/agents", ".claude/workflows", ".claude/routines", ".claude/output-styles",
  ".claude/settings.json", ".claude/settings.local.json", ".claude/launch.json", ".claude/scheduled_tasks.json", ".claude/loop.md", ".mcp.json",
]
const CLAUDE_STATE = [
  "shell-snapshots", "session-env", "plugins", "rules", "projects", "backups", "local", "jobs", "daemon", "state", "cowork_plugins",
  "CLAUDE.md", "daemon.json", "policy-limits.json", "seed-admin", "bridge-spawn",
]
const CLAUDE_SECRETS = ["seed-admin", "bridge-spawn", "ide"]

function claudeProtectedPaths(workspace: string): string[] {
  const home = homedir()
  const levels: string[] = []
  for (let dir = resolve(workspace); ; dir = dirname(dir)) {
    levels.push(dir)
    if (dir === home || dirname(dir) === dir) break
  }
  return [...levels.flatMap((dir) => CLAUDE_CONFIG.map((path) => join(dir, path))), ...CLAUDE_STATE.map((path) => join(home, ".claude", path))]
}

/** Paths Claude Code's sandbox does not let commands read. */
export function claudeUnreadable(): string[] {
  return CLAUDE_SECRETS.map((path) => join(homedir(), ".claude", path))
}

/** Resolve existing parents before appending a new file's missing suffix. */
function editTarget(path: string): string {
  const missing: string[] = []
  for (;;) {
    try {
      const real = realpathSync(path)
      const stat = statSync(real)
      if (missing.length ? !stat.isDirectory() : !stat.isFile() || stat.nlink > 1) throw new Error("Not an unambiguous file target")
      return join(real, ...missing)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      // A dangling symlink must not be treated as a new file at its own name.
      try { lstatSync(path); throw new Error("Unresolved symlink") } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
      }
      const name = basename(path)
      if (!name || name === "." || name === ".." || dirname(path) === path) throw new Error("Unresolved parent")
      missing.unshift(name)
      path = dirname(path)
    }
  }
}

type PathEntry = ReturnType<typeof macGetMandatoryDenyEntries>[number]

/** Use the pinned sandbox runtime's macOS matching rules, including anchored built-in denies. */
function pathMatcher(entry: PathEntry, deny: boolean): (path: string) => boolean {
  if (!entry.glob) return (path) => isAtOrUnder(deny ? path.toLowerCase() : path, deny ? entry.path.toLowerCase() : entry.path)
  const compile = deny ? denyGlobRegex : globToRegex
  const pattern = entry.anchor === undefined ? compile(entry.path) : `^${RegExp.escape(entry.anchor)}${compile(entry.path.slice(entry.anchor.length)).slice(1)}`
  const regex = new RegExp(pattern, deny ? "i" : "")
  return (path) => regex.test(path)
}

function writeEntry(path: string): PathEntry {
  path = removeTrailingGlobSuffix(path)
  if (!path || path.includes("\0")) throw new Error("Invalid write path")
  const glob = containsGlobChars(path)
  return { glob, path: normalizePathForSandbox(path, { literal: !glob }) }
}

/** Only grant an ask request when every actual file is within the shared writable scope. */
export function writableEdits(resources: readonly string[], workspace: string, scope: { readonly allowWrite: readonly string[]; readonly denyWrite: readonly string[] }): boolean {
  // This plugin's supported backend is macOS; do not approximate another backend's rules.
  if (process.platform !== "darwin" || resources.length === 0) return false
  try {
    const allows = scope.allowWrite.map((path) => pathMatcher(writeEntry(path), false))
    const denies = [...scope.denyWrite.map(writeEntry), ...macGetMandatoryDenyEntries()].map((entry) => pathMatcher(entry, true))
    return resources.every((resource) => {
      if (typeof resource !== "string" || !resource || resource.includes("\0")) return false
      const expanded = expandTilde(resource)
      // Do not fold '..' across a symlink before resolving it on disk.
      const full = isAbsolute(expanded) ? expanded : `${workspace}/${expanded}`
      const target = editTarget(full)
      const spelling = normalizePathForSandbox(full, { literal: true })
      return !denies.some((matches) => matches(spelling) || matches(target)) && allows.some((matches) => matches(target))
    })
  } catch {
    // An unreadable path, invalid pattern or ambiguous link keeps the original permission decision.
    return false
  }
}
