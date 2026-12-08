import { execSync } from "child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "fs";
import { homedir } from "os";
import { delimiter, dirname, join, resolve, sep } from "path";
import { fileURLToPath } from "url";

import type { CommandResult } from "../types.js";
import { cmdErr, cmdOk } from "../types.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..", "..");

/** Skills unchecked by default in the interactive installer unless already installed. */
const OPT_IN_BY_DEFAULT = new Set([
  "upstream-merge",
  "design-system",
  "thread-history",
]);

export const AGENTS_MD_START_MARKER = "<!-- super-dev:start -->";
export const AGENTS_MD_END_MARKER = "<!-- super-dev:end -->";
export const AGENTS_MD_SNIPPET = [
  AGENTS_MD_START_MARKER,
  "## Persistent Todos (`super-dev todo`)",
  "- For multi-step ad-hoc tasks (3+ steps, no active `.specs/` task) or when asked to track, view, or update persistent todos across sessions, use `super-dev todo` (prefer `create`, `check`, `add`, `read`, `clear`; run `super-dev todo --help` or load the `todo` skill for full syntax).",
  "- Never run `super-dev todo write` without `--id <id>` when updating an existing list — prefer `super-dev todo check <id> <n>` or `super-dev todo update <id>`.",
  AGENTS_MD_END_MARKER,
].join("\n");

export interface AvailableSkill {
  name: string;
  summary: string;
  defaultSelected: boolean;
  installed: boolean;
}

export interface InstallConfig {
  skills: string[];
  manageAgentsMd?: boolean;
  agentsMdFiles?: string[];
}

export interface AgentsMdSyncResult {
  path: string;
  action: "created" | "added" | "updated" | "ok" | "removed" | "skipped" | "error";
  detail?: string;
}

export interface SkillSyncResult {
  name: string;
  action: "created" | "updated" | "removed" | "ok" | "error";
  detail?: string;
}

export interface SkillTargetSyncResult {
  dir: string;
  label: string;
  results: SkillSyncResult[];
}

export interface BinLinkResult {
  status: "created" | "updated" | "ok" | "blocked" | "error";
  linkPath: string;
  target: string;
  warning?: string;
  fixCommand?: string;
}

export interface PathCheckResult {
  localBinInPath: boolean;
  resolvedOnPath: string | null;
  pointsToRepo: boolean;
  shadowedBy: string | null;
  warnings: string[];
}

export interface UpdateOptions {
  skipPull?: boolean;
  /** Explicit skill names to install/sync (undefined = use saved config or all). */
  skills?: string[];
  skillsSrcDir?: string;
  /** Primary global skills directory (defaults to ~/.agents/skills). */
  skillsDestDir?: string;
  /**
   * Claude Code config directory (defaults to ~/.claude when skillsDestDir is not overridden).
   * When present on disk, skills are also symlinked into <claudeDir>/skills/.
   * Pass null to explicitly disable Claude Code skill syncing.
   */
  claudeDir?: string | null;
  /**
   * Kiro config directory (defaults to ~/.kiro when skillsDestDir is not overridden).
   * When present on disk, skills are also symlinked into <kiroDir>/skills/.
   * Pass null to explicitly disable Kiro skill syncing.
   */
  kiroDir?: string | null;
  /** Path to persisted install selection JSON (defaults to ~/.super-dev/install.json). */
  installConfigPath?: string | null;
  /** Explicitly enable (true) or disable (false) managed AGENTS.md snippet sync. Undefined = preserve saved config (do not auto-enable). */
  manageAgentsMd?: boolean;
  /** Explicit global instruction file paths to manage (overrides auto-detection). Pass [] to disable auto-detection. */
  agentsMdFiles?: string[];
  localBinDir?: string;
  cliShPath?: string;
  cliJsPath?: string;
  pathEnv?: string;
}

export interface UninstallRemovedSkill {
  name: string;
  dir: string;
  linkPath: string;
}

function getHomeDir(): string {
  return process.env.HOME || homedir();
}

function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function isInsideDir(candidate: string, parentDir: string): boolean {
  const realCandidate = safeRealpath(candidate);
  const realParent = safeRealpath(parentDir);
  const normCandidate = resolve(candidate);
  const normParent = resolve(parentDir);
  return (
    realCandidate === realParent ||
    realCandidate.startsWith(realParent + sep) ||
    normCandidate === normParent ||
    normCandidate.startsWith(normParent + sep)
  );
}

export function resolveInstallConfigPath(
  opts?: Pick<UpdateOptions, "installConfigPath" | "skillsDestDir">,
): string | null {
  if (opts?.installConfigPath !== undefined) {
    return opts.installConfigPath === null ? null : resolve(opts.installConfigPath);
  }
  if (process.env.SUPER_DEV_INSTALL_CONFIG) {
    return resolve(process.env.SUPER_DEV_INSTALL_CONFIG);
  }
  // Keep hermetic tests that override skillsDestDir from reading/writing real ~/.super-dev/install.json
  if (opts?.skillsDestDir !== undefined) {
    return null;
  }
  return join(getHomeDir(), ".super-dev", "install.json");
}

export function loadInstallConfig(
  configPath: string | null,
): InstallConfig | null {
  if (!configPath || !existsSync(configPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(configPath, "utf-8")) as unknown;
    if (
      typeof raw === "object" &&
      raw !== null &&
      Array.isArray((raw as { skills?: unknown }).skills)
    ) {
      const obj = raw as {
        skills: unknown[];
        manageAgentsMd?: unknown;
        agentsMdFiles?: unknown;
      };
      const skills = obj.skills.filter(
        (s): s is string => typeof s === "string",
      );
      const config: InstallConfig = { skills };
      if (typeof obj.manageAgentsMd === "boolean") {
        config.manageAgentsMd = obj.manageAgentsMd;
      }
      if (Array.isArray(obj.agentsMdFiles)) {
        config.agentsMdFiles = obj.agentsMdFiles.filter(
          (s): s is string => typeof s === "string",
        );
      }
      return config;
    }
    return null;
  } catch {
    return null;
  }
}

export function saveInstallConfig(
  configPath: string | null,
  skills: string[],
  extra?: Pick<InstallConfig, "manageAgentsMd" | "agentsMdFiles">,
): void {
  if (!configPath) return;
  mkdirSync(dirname(configPath), { recursive: true });
  const uniqueSorted = [...new Set(skills)].sort();
  const payload: InstallConfig = { skills: uniqueSorted };
  if (extra?.manageAgentsMd !== undefined) {
    payload.manageAgentsMd = extra.manageAgentsMd;
  }
  if (extra?.agentsMdFiles !== undefined) {
    payload.agentsMdFiles = [...new Set(extra.agentsMdFiles.map((p) => resolve(p)))];
  }
  writeFileSync(
    configPath,
    JSON.stringify(payload, null, 2) + "\n",
    "utf-8",
  );
}

export function loadSavedInstallConfig(
  opts?: Pick<UpdateOptions, "installConfigPath" | "skillsDestDir">,
): InstallConfig | null {
  return loadInstallConfig(resolveInstallConfigPath(opts));
}

function uniqueResolvedPaths(paths: string[]): string[] {
  return [...new Set(paths.map((p) => resolve(p)))];
}

export function resolveAgentsMdTargets(
  opts?: Pick<UpdateOptions, "agentsMdFiles" | "skillsDestDir">,
): string[] {
  if (opts?.agentsMdFiles !== undefined) {
    return uniqueResolvedPaths(opts.agentsMdFiles);
  }
  // Hermetic test safeguard: when skillsDestDir is explicitly overridden,
  // do not implicitly probe the real user's home directory.
  if (opts?.skillsDestDir !== undefined) {
    return [];
  }

  const home = getHomeDir();
  const candidates: Array<{ dir: string; file: string }> = [
    { dir: join(home, ".config", "zed"), file: join(home, ".config", "zed", "AGENTS.md") },
    { dir: join(home, ".claude"), file: join(home, ".claude", "CLAUDE.md") },
    { dir: join(home, ".codex"), file: join(home, ".codex", "AGENTS.md") },
    { dir: join(home, ".kiro"), file: join(home, ".kiro", "steering", "super-dev.md") },
  ];

  const targets: string[] = [];
  for (const c of candidates) {
    if (existsSync(c.dir)) {
      targets.push(resolve(c.file));
    }
  }
  return targets;
}

interface RawLine {
  text: string;
  eol: string;
}

function splitRawLines(content: string): RawLine[] {
  if (content.length === 0) return [];
  const lines: RawLine[] = [];
  let start = 0;
  for (let i = 0; i < content.length; i++) {
    if (content[i] === "\n") {
      const hasCr = i > start && content[i - 1] === "\r";
      const textEnd = hasCr ? i - 1 : i;
      lines.push({
        text: content.slice(start, textEnd),
        eol: hasCr ? "\r\n" : "\n",
      });
      start = i + 1;
    }
  }
  if (start < content.length) {
    lines.push({
      text: content.slice(start),
      eol: "",
    });
  }
  return lines;
}

function detectEol(content: string): "\r\n" | "\n" {
  return content.includes("\r\n") ? "\r\n" : "\n";
}

function normalizeEol(text: string, eol: "\r\n" | "\n"): string {
  return text.replace(/\r?\n/g, eol);
}

const START_MARKER_LINE_RE = /^[ \t]*<!-- super-dev:start -->[ \t]*$/;
const END_MARKER_LINE_RE = /^[ \t]*<!-- super-dev:end -->[ \t]*$/;
const BACKTICK_FENCE_OPEN_RE = /^[ \t]*(`{3,})[^`]*$/;
const TILDE_FENCE_OPEN_RE = /^[ \t]*(~{3,}).*$/;
const BACKTICK_FENCE_CLOSE_RE = /^[ \t]*(`{3,})[ \t]*$/;
const TILDE_FENCE_CLOSE_RE = /^[ \t]*(~{3,})[ \t]*$/;

/**
 * Scan lines for standalone start/end marker lines, ignoring any lines inside
 * fenced code blocks (backtick or tilde fences, matching char & >= length).
 */
function findStandaloneMarkerLines(lines: RawLine[]): {
  starts: number[];
  ends: number[];
} {
  const starts: number[] = [];
  const ends: number[] = [];
  let fence: { char: "`" | "~"; length: number } | null = null;

  for (let i = 0; i < lines.length; i++) {
    const text = lines[i].text;
    if (fence !== null) {
      const closeMatch =
        fence.char === "`"
          ? text.match(BACKTICK_FENCE_CLOSE_RE)
          : text.match(TILDE_FENCE_CLOSE_RE);
      if (closeMatch && closeMatch[1].length >= fence.length) {
        fence = null;
      }
      continue;
    }

    const backtickOpen = text.match(BACKTICK_FENCE_OPEN_RE);
    if (backtickOpen) {
      fence = { char: "`", length: backtickOpen[1].length };
      continue;
    }
    const tildeOpen = text.match(TILDE_FENCE_OPEN_RE);
    if (tildeOpen) {
      fence = { char: "~", length: tildeOpen[1].length };
      continue;
    }

    if (START_MARKER_LINE_RE.test(text)) {
      starts.push(i);
    } else if (END_MARKER_LINE_RE.test(text)) {
      ends.push(i);
    }
  }

  return { starts, ends };
}

export function syncAgentsMdFile(
  filePath: string,
  snippet: string = AGENTS_MD_SNIPPET,
): AgentsMdSyncResult {
  const resolvedPath = resolve(filePath);
  try {
    let lstat: ReturnType<typeof lstatSync> | null = null;
    try {
      lstat = lstatSync(resolvedPath);
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw e;
      }
    }

    if (lstat?.isSymbolicLink() && !existsSync(resolvedPath)) {
      return {
        path: resolvedPath,
        action: "error",
        detail: "Broken symlink; left untouched",
      };
    }

    if (!existsSync(resolvedPath)) {
      mkdirSync(dirname(resolvedPath), { recursive: true });
      const normalized = normalizeEol(snippet, "\n");
      writeFileSync(resolvedPath, `${normalized}\n`, "utf-8");
      return { path: resolvedPath, action: "created" };
    }

    const content = readFileSync(resolvedPath, "utf-8");
    const eol = detectEol(content);
    const normalizedSnippet = normalizeEol(snippet, eol);
    const lines = splitRawLines(content);
    const { starts, ends } = findStandaloneMarkerLines(lines);

    if (starts.length === 0 && ends.length === 0) {
      let lastNonBlank = lines.length - 1;
      while (lastNonBlank >= 0 && lines[lastNonBlank].text.trim().length === 0) {
        lastNonBlank--;
      }
      let nextContent: string;
      if (lastNonBlank < 0) {
        nextContent = `${normalizedSnippet}${eol}`;
      } else {
        const prefix = lines
          .slice(0, lastNonBlank + 1)
          .map((l, idx) =>
            idx === lastNonBlank ? `${l.text}${l.eol || eol}` : `${l.text}${l.eol}`,
          )
          .join("");
        nextContent = `${prefix}${eol}${normalizedSnippet}${eol}`;
      }
      writeFileSync(resolvedPath, nextContent, "utf-8");
      return { path: resolvedPath, action: "added" };
    }

    if (starts.length !== 1 || ends.length !== 1 || ends[0] < starts[0]) {
      return {
        path: resolvedPath,
        action: "error",
        detail: "Malformed super-dev marker block; left untouched",
      };
    }

    const startIdx = starts[0];
    const endIdx = ends[0];
    const existingBlock = lines
      .slice(startIdx, endIdx + 1)
      .map((l, idx, arr) => (idx === arr.length - 1 ? l.text : `${l.text}${l.eol}`))
      .join("");
    if (existingBlock === normalizedSnippet) {
      return { path: resolvedPath, action: "ok" };
    }

    const beforeStr = lines
      .slice(0, startIdx)
      .map((l) => `${l.text}${l.eol}`)
      .join("");
    const afterStr = lines
      .slice(endIdx + 1)
      .map((l) => `${l.text}${l.eol}`)
      .join("");
    const endEol = lines[endIdx].eol;
    const nextContent = `${beforeStr}${normalizedSnippet}${endEol}${afterStr}`;
    writeFileSync(resolvedPath, nextContent, "utf-8");
    return { path: resolvedPath, action: "updated" };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    return { path: resolvedPath, action: "error", detail: msg };
  }
}

export function removeAgentsMdSnippet(filePath: string): AgentsMdSyncResult {
  const resolvedPath = resolve(filePath);
  try {
    if (!existsSync(resolvedPath)) {
      return { path: resolvedPath, action: "skipped", detail: "file not found" };
    }

    const content = readFileSync(resolvedPath, "utf-8");
    const eol = detectEol(content);
    const lines = splitRawLines(content);
    const { starts, ends } = findStandaloneMarkerLines(lines);

    if (starts.length === 0 && ends.length === 0) {
      return { path: resolvedPath, action: "skipped", detail: "no managed block" };
    }

    if (starts.length !== 1 || ends.length !== 1 || ends[0] < starts[0]) {
      return {
        path: resolvedPath,
        action: "error",
        detail: "Malformed super-dev marker block; left untouched",
      };
    }

    const beforeLines = lines.slice(0, starts[0]);
    const afterLines = lines.slice(ends[0] + 1);
    const isBlank = (l: RawLine): boolean => l.text.trim().length === 0;

    // Trim only blank lines immediately adjacent to the splice point,
    // preserving every other line and blank line in the file byte-for-byte.
    let beforeEnd = beforeLines.length;
    while (beforeEnd > 0 && isBlank(beforeLines[beforeEnd - 1])) {
      beforeEnd--;
    }
    let afterStart = 0;
    while (afterStart < afterLines.length && isBlank(afterLines[afterStart])) {
      afterStart++;
    }

    const keptBefore = beforeLines.slice(0, beforeEnd);
    const keptAfter = afterLines.slice(afterStart);

    let nextContent: string;
    if (keptBefore.length === 0 && keptAfter.length === 0) {
      nextContent = "";
    } else if (keptAfter.length === 0) {
      nextContent = keptBefore
        .map((l, idx) =>
          idx === keptBefore.length - 1
            ? `${l.text}${l.eol || eol}`
            : `${l.text}${l.eol}`,
        )
        .join("");
    } else if (keptBefore.length === 0) {
      nextContent = keptAfter.map((l) => `${l.text}${l.eol}`).join("");
    } else {
      const hadAdjacentBlank =
        beforeEnd < beforeLines.length || afterStart > 0;
      const beforeStr = keptBefore
        .map((l, idx) =>
          idx === keptBefore.length - 1
            ? `${l.text}${l.eol || eol}`
            : `${l.text}${l.eol}`,
        )
        .join("");
      const afterStr = keptAfter.map((l) => `${l.text}${l.eol}`).join("");
      nextContent = hadAdjacentBlank
        ? `${beforeStr}${eol}${afterStr}`
        : `${beforeStr}${afterStr}`;
    }

    writeFileSync(resolvedPath, nextContent, "utf-8");
    return { path: resolvedPath, action: "removed" };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    return { path: resolvedPath, action: "error", detail: msg };
  }
}

function extractSkillSummary(skillMdPath: string): string {
  try {
    const content = readFileSync(skillMdPath, "utf-8");
    const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (fmMatch) {
      const descMatch = fmMatch[1].match(/^description:\s*(.+)$/m);
      if (descMatch) {
        let desc = descMatch[1].trim();
        if (
          (desc.startsWith('"') && desc.endsWith('"')) ||
          (desc.startsWith("'") && desc.endsWith("'"))
        ) {
          desc = desc.slice(1, -1);
        }
        // First sentence makes a crisp terminal picker summary
        const firstSentence = desc.split(/\.\s+/)[0]?.trim() || desc;
        return firstSentence.endsWith(".")
          ? firstSentence.slice(0, -1)
          : firstSentence;
      }
    }
  } catch {
    // ignore
  }
  return "";
}

export function resolveSkillTargets(
  opts?: Pick<UpdateOptions, "skillsDestDir" | "claudeDir" | "kiroDir">,
): Array<{ dir: string; label: string }> {
  const primaryDir = resolve(
    opts?.skillsDestDir ?? join(getHomeDir(), ".agents", "skills"),
  );
  const targets: Array<{ dir: string; label: string }> = [
    { dir: primaryDir, label: "~/.agents/skills" },
  ];

  // If skillsDestDir was explicitly overridden (e.g. hermetic tests) and claudeDir/kiroDir
  // weren't specified, do not touch the user's real ~/.claude or ~/.kiro directories.
  const claudeDir =
    opts?.claudeDir !== undefined
      ? opts.claudeDir
      : opts?.skillsDestDir !== undefined
        ? null
        : join(getHomeDir(), ".claude");

  if (claudeDir && existsSync(claudeDir)) {
    const claudeSkillsDir = resolve(join(claudeDir, "skills"));
    if (!targets.some((t) => t.dir === claudeSkillsDir)) {
      targets.push({ dir: claudeSkillsDir, label: "~/.claude/skills" });
    }
  }

  const kiroDir =
    opts?.kiroDir !== undefined
      ? opts.kiroDir
      : opts?.skillsDestDir !== undefined
        ? null
        : join(getHomeDir(), ".kiro");

  if (kiroDir && existsSync(kiroDir)) {
    const kiroSkillsDir = resolve(join(kiroDir, "skills"));
    if (!targets.some((t) => t.dir === kiroSkillsDir)) {
      targets.push({ dir: kiroSkillsDir, label: "~/.kiro/skills" });
    }
  }

  return targets;
}

/**
 * Discover all skills shipped in `skills/` along with whether each is currently
 * installed (linked into the primary skills dir or saved in install config).
 */
export function listAvailableSkills(
  opts?: Pick<UpdateOptions, "skillsSrcDir" | "skillsDestDir" | "claudeDir" | "installConfigPath">,
): AvailableSkill[] {
  const srcRoot = resolve(opts?.skillsSrcDir ?? join(REPO_ROOT, "skills"));
  if (!existsSync(srcRoot)) return [];

  const targets = resolveSkillTargets(opts);
  const configPath = resolveInstallConfigPath(opts);
  const saved = loadInstallConfig(configPath);
  const savedSet = saved ? new Set(saved.skills) : null;

  const installedOnDisk = new Set<string>();
  for (const t of targets) {
    if (!existsSync(t.dir)) continue;
    try {
      for (const name of readdirSync(t.dir)) {
        const p = join(t.dir, name);
        try {
          const st = lstatSync(p);
          if (!st.isSymbolicLink()) continue;
          const target = resolve(dirname(p), readlinkSync(p));
          if (isInsideDir(target, srcRoot)) {
            installedOnDisk.add(name);
          }
        } catch {
          // ignore
        }
      }
    } catch {
      // ignore
    }
  }

  const hasExistingSelection = savedSet !== null || installedOnDisk.size > 0;

  return readdirSync(srcRoot)
    .filter((name) => existsSync(join(srcRoot, name, "SKILL.md")))
    .sort()
    .map((name) => {
      const installed = installedOnDisk.has(name);
      const defaultSelected = savedSet
        ? savedSet.has(name)
        : hasExistingSelection
          ? installed
          : !OPT_IN_BY_DEFAULT.has(name);
      return {
        name,
        summary: extractSkillSummary(join(srcRoot, name, "SKILL.md")),
        defaultSelected,
        installed,
      };
    });
}

function syncSkillsToDir(
  skillsSrcDir: string,
  skillsDestDir: string,
  selectedSkills?: Set<string>,
): SkillSyncResult[] {
  const results: SkillSyncResult[] = [];
  const srcRoot = resolve(skillsSrcDir);
  const destRoot = resolve(skillsDestDir);

  if (!existsSync(srcRoot)) {
    return [{ name: "*", action: "error", detail: `skills/ directory not found at ${srcRoot}` }];
  }

  const allSkillDirs = readdirSync(srcRoot)
    .filter((name) => existsSync(join(srcRoot, name, "SKILL.md")))
    .sort();

  const shouldCreateDest =
    selectedSkills === undefined || selectedSkills.size > 0;
  if (shouldCreateDest) {
    try {
      mkdirSync(destRoot, { recursive: true });
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      return [{ name: "*", action: "error", detail: msg }];
    }
  }

  for (const name of allSkillDirs) {
    const src = join(srcRoot, name);
    const dest = join(destRoot, name);
    const wantInstalled =
      selectedSkills === undefined || selectedSkills.has(name);

    try {
      let existingStat: ReturnType<typeof lstatSync> | null = null;
      try {
        existingStat = lstatSync(dest);
      } catch (e: unknown) {
        if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") {
          throw e;
        }
      }

      if (!wantInstalled) {
        // Prune only if it's a symlink pointing into this repo's skills/ directory
        if (existingStat?.isSymbolicLink()) {
          const currentTarget = resolve(dirname(dest), readlinkSync(dest));
          if (isInsideDir(currentTarget, srcRoot)) {
            unlinkSync(dest);
            results.push({ name, action: "removed", detail: "deselected" });
          }
        }
        continue;
      }

      if (!existingStat) {
        symlinkSync(src, dest);
        results.push({ name, action: "created" });
      } else if (existingStat.isSymbolicLink()) {
        const currentTarget = readlinkSync(dest);
        if (resolve(dirname(dest), currentTarget) === src) {
          results.push({ name, action: "ok" });
        } else {
          unlinkSync(dest);
          symlinkSync(src, dest);
          results.push({ name, action: "updated", detail: "symlink target updated" });
        }
      } else {
        rmSync(dest, { recursive: true });
        symlinkSync(src, dest);
        results.push({ name, action: "updated", detail: "replaced with symlink" });
      }
    } catch (e: unknown) {
      const msg = e instanceof Error ? e.message : String(e);
      results.push({ name, action: "error", detail: msg });
    }
  }

  return results;
}

function syncAllSkillTargets(
  skillsSrcDir: string,
  targets: Array<{ dir: string; label: string }>,
  selectedSkills?: Set<string>,
): SkillTargetSyncResult[] {
  return targets.map((t) => ({
    dir: t.dir,
    label: t.label,
    results: syncSkillsToDir(skillsSrcDir, t.dir, selectedSkills),
  }));
}

function gitPull(): { success: boolean; output: string } {
  try {
    const output = execSync("git pull --ff-only", {
      cwd: REPO_ROOT,
      encoding: "utf-8",
      timeout: 30_000,
    }).trim();
    return { success: true, output };
  } catch (e: unknown) {
    const msg =
      e instanceof Error
        ? String((e as { stderr?: unknown }).stderr || e.message)
        : String(e);
    return { success: false, output: msg.trim() };
  }
}

function rebuild(): { success: boolean; output: string } {
  try {
    const output = execSync("npm install", {
      cwd: REPO_ROOT,
      encoding: "utf-8",
      timeout: 60_000,
    }).trim();
    return { success: true, output };
  } catch (e: unknown) {
    const msg =
      e instanceof Error
        ? String((e as { stderr?: unknown }).stderr || e.message)
        : String(e);
    return { success: false, output: msg.trim() };
  }
}

export function ensureBinSymlink(
  opts?: Pick<UpdateOptions, "localBinDir" | "cliShPath">,
): BinLinkResult {
  const localBinDir = resolve(opts?.localBinDir ?? join(getHomeDir(), ".local", "bin"));
  const target = resolve(opts?.cliShPath ?? join(REPO_ROOT, "cli.sh"));
  const linkPath = join(localBinDir, "super-dev");

  try {
    mkdirSync(localBinDir, { recursive: true });

    let stat: ReturnType<typeof lstatSync> | null = null;
    try {
      stat = lstatSync(linkPath);
    } catch (e: unknown) {
      if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") {
        throw e;
      }
    }

    if (!stat) {
      symlinkSync(target, linkPath);
      return { status: "created", linkPath, target };
    }

    if (stat.isSymbolicLink()) {
      const currentTarget = readlinkSync(linkPath);
      if (resolve(dirname(linkPath), currentTarget) === target) {
        return { status: "ok", linkPath, target };
      }

      const tmpPath = `${linkPath}.tmp.${process.pid}.${Date.now()}`;
      try {
        symlinkSync(target, tmpPath);
        renameSync(tmpPath, linkPath);
      } catch (replaceErr: unknown) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // Ignore cleanup errors
        }
        throw replaceErr;
      }
      return { status: "updated", linkPath, target };
    }

    const kind = stat.isDirectory() ? "directory" : "file";
    const rmCmd = stat.isDirectory() ? `rm -rf "${linkPath}"` : `rm "${linkPath}"`;
    return {
      status: "blocked",
      linkPath,
      target,
      warning: `Existing non-symlink ${kind} at ${linkPath} was not overwritten.`,
      fixCommand: `${rmCmd} && ln -s "${target}" "${linkPath}"`,
    };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    return {
      status: "error",
      linkPath,
      target,
      warning: `Failed to link ${linkPath} -> ${target}: ${msg}`,
      fixCommand: `mkdir -p "${localBinDir}" && ln -sf "${target}" "${linkPath}"`,
    };
  }
}

export function checkPathResolution(
  opts?: Pick<UpdateOptions, "localBinDir" | "cliShPath" | "cliJsPath" | "pathEnv">,
): PathCheckResult {
  const defaultLocalBin = resolve(join(getHomeDir(), ".local", "bin"));
  const localBinDir = resolve(opts?.localBinDir ?? defaultLocalBin);
  const cliShPath = resolve(opts?.cliShPath ?? join(REPO_ROOT, "cli.sh"));
  const cliJsPath = resolve(opts?.cliJsPath ?? join(REPO_ROOT, "dist", "cli.js"));
  const pathEnv = opts?.pathEnv ?? process.env.PATH ?? "";

  const pathDirs = pathEnv.split(delimiter).filter((d) => d.length > 0);
  const resolvedPathDirs = pathDirs.map((d) => resolve(d));
  const realLocalBin = safeRealpath(localBinDir);

  const localBinInPath = resolvedPathDirs.some(
    (d) => d === localBinDir || safeRealpath(d) === realLocalBin,
  );

  let resolvedOnPath: string | null = null;
  for (const dir of resolvedPathDirs) {
    const candidate = join(dir, "super-dev");
    try {
      const stat = statSync(candidate);
      if (stat.isFile()) {
        resolvedOnPath = candidate;
        break;
      }
    } catch {
      // Missing or broken symlink; continue scanning
    }
  }

  const repoTargets = new Set<string>([
    safeRealpath(cliShPath),
    cliShPath,
    safeRealpath(cliJsPath),
    cliJsPath,
  ]);

  let pointsToRepo = false;
  let shadowedBy: string | null = null;
  let realOnPath: string | null = null;

  if (resolvedOnPath !== null) {
    realOnPath = safeRealpath(resolvedOnPath);
    pointsToRepo =
      repoTargets.has(realOnPath) || repoTargets.has(resolve(resolvedOnPath));
    if (!pointsToRepo) {
      shadowedBy = resolvedOnPath;
    }
  }

  const warnings: string[] = [];
  if (!pointsToRepo) {
    const exportCmd =
      localBinDir === defaultLocalBin
        ? 'export PATH="$HOME/.local/bin:$PATH"'
        : `export PATH="${localBinDir}:$PATH"`;

    if (!localBinInPath) {
      warnings.push(
        `${localBinDir} is not in PATH. Add it to your shell profile (~/.zshrc or ~/.bashrc): ${exportCmd} (or run \`cd "${REPO_ROOT}" && npm link\`).`,
      );
    }

    if (shadowedBy !== null) {
      const targetInfo =
        realOnPath && realOnPath !== shadowedBy ? ` -> ${realOnPath}` : "";
      if (shadowedBy === join(localBinDir, "super-dev")) {
        warnings.push(
          `\`super-dev\` at ${shadowedBy}${targetInfo} does not point to this repo. Fix: rm "${shadowedBy}" && ln -s "${cliShPath}" "${shadowedBy}"`,
        );
      } else {
        warnings.push(
          `\`super-dev\` on PATH is shadowed by ${shadowedBy}${targetInfo}. Remove it (\`rm "${shadowedBy}"\`), prioritize ${localBinDir} (\`${exportCmd}\`), or run \`cd "${REPO_ROOT}" && npm link\`.`,
        );
      }
    } else if (localBinInPath && resolvedOnPath === null) {
      warnings.push(
        `No \`super-dev\` executable found on PATH. Link it with: ln -sf "${cliShPath}" "${join(localBinDir, "super-dev")}" (or run \`cd "${REPO_ROOT}" && npm link\`).`,
      );
    }
  }

  return {
    localBinInPath,
    resolvedOnPath,
    pointsToRepo,
    shadowedBy,
    warnings,
  };
}

function mergeSkillResults(
  initial: SkillSyncResult[],
  postPull: SkillSyncResult[],
): SkillSyncResult[] {
  const initialByName = new Map(initial.map((r) => [r.name, r]));
  return postPull.map((after) => {
    const before = initialByName.get(after.name);
    if (!before) return after;
    if (
      after.action === "error" ||
      after.action === "created" ||
      after.action === "updated" ||
      after.action === "removed"
    ) {
      return after;
    }
    if (
      before.action === "created" ||
      before.action === "updated" ||
      before.action === "removed"
    ) {
      return before;
    }
    return after;
  });
}

function formatSkillLines(results: SkillSyncResult[]): string[] {
  if (results.length === 0) {
    return ["No skills selected."];
  }
  return results.map((r) => {
    const icon =
      r.action === "created" ? "🆕" :
      r.action === "updated" ? "🔄" :
      r.action === "removed" ? "🗑️" :
      r.action === "ok" ? "✅" :
      "❌";
    const detail = r.detail ? ` (${r.detail})` : "";
    return `${icon} ${r.name}: ${r.action}${detail}`;
  });
}

function formatSkillTargetsSection(targetResults: SkillTargetSyncResult[]): string[] {
  const lines: string[] = [];
  if (targetResults.length === 1) {
    lines.push("## Skills");
    lines.push(...formatSkillLines(targetResults[0].results));
    return lines;
  }

  lines.push("## Skills");
  for (const t of targetResults) {
    lines.push(`### ${t.label} (\`${t.dir}\`)`);
    lines.push(...formatSkillLines(t.results));
  }
  return lines;
}

function formatBinLinkSection(binLink: BinLinkResult): string[] {
  const lines = ["## CLI Binary"];
  switch (binLink.status) {
    case "created":
      lines.push(`🆕 Created symlink: \`${binLink.linkPath}\` -> \`${binLink.target}\``);
      break;
    case "updated":
      lines.push(`🔄 Updated symlink: \`${binLink.linkPath}\` -> \`${binLink.target}\``);
      break;
    case "ok":
      lines.push(`✅ Symlink up to date: \`${binLink.linkPath}\` -> \`${binLink.target}\``);
      break;
    case "blocked":
    case "error":
      lines.push(`⚠️ ${binLink.warning}`);
      if (binLink.fixCommand) {
        lines.push(`Fix: \`${binLink.fixCommand}\``);
      }
      break;
  }
  return lines;
}

function formatPathCheckSection(pathCheck: PathCheckResult): string[] {
  const lines = ["## PATH Check"];
  if (pathCheck.pointsToRepo && pathCheck.warnings.length === 0) {
    lines.push(`✅ \`super-dev\` on PATH resolves to this repo (\`${pathCheck.resolvedOnPath}\`).`);
  } else {
    if (pathCheck.resolvedOnPath) {
      lines.push(`Resolved on PATH: \`${pathCheck.resolvedOnPath}\``);
    }
    for (const warning of pathCheck.warnings) {
      lines.push(`⚠️ ${warning}`);
    }
  }
  return lines;
}

function formatAgentsMdSection(results: AgentsMdSyncResult[]): string[] {
  const lines = ["## Global Instructions (AGENTS.md)"];
  if (results.length === 0) {
    lines.push("No global AGENTS.md/CLAUDE.md directories detected.");
    return lines;
  }
  for (const r of results) {
    const icon =
      r.action === "created" || r.action === "added"
        ? "🆕"
        : r.action === "updated"
          ? "🔄"
          : r.action === "removed"
            ? "🗑️"
            : r.action === "ok"
              ? "✅"
              : r.action === "skipped"
                ? "⏭️"
                : "❌";
    const detail = r.detail ? ` (${r.detail})` : "";
    lines.push(`${icon} \`${r.path}\`: ${r.action}${detail}`);
  }
  return lines;
}

export async function superDevInstall(
  opts?: Omit<UpdateOptions, "skipPull">,
): Promise<CommandResult> {
  const skillsSrcDir = opts?.skillsSrcDir ?? join(REPO_ROOT, "skills");
  const configPath = resolveInstallConfigPath(opts);
  const saved = loadInstallConfig(configPath);
  const available = listAvailableSkills(opts);
  const availableNames = new Set(available.map((s) => s.name));

  let selectedList: string[];
  if (opts?.skills !== undefined) {
    const unknown = opts.skills.filter((s) => !availableNames.has(s));
    if (unknown.length > 0) {
      return cmdErr(
        `Unknown skill(s): ${unknown.join(", ")}. Available: ${[...availableNames].join(", ")}.`,
        "UNKNOWN_SKILL",
        1,
      );
    }
    selectedList = [...new Set(opts.skills)].sort();
  } else {
    selectedList = saved
      ? saved.skills.filter((s) => availableNames.has(s))
      : available.map((s) => s.name);
  }

  const manageAgentsMd =
    opts?.manageAgentsMd !== undefined
      ? opts.manageAgentsMd
      : opts?.agentsMdFiles && opts.agentsMdFiles.length > 0
        ? true
        : (saved?.manageAgentsMd ?? false);

  const agentsMdTargets =
    opts?.agentsMdFiles !== undefined
      ? uniqueResolvedPaths(opts.agentsMdFiles)
      : opts?.manageAgentsMd === true
        ? resolveAgentsMdTargets(opts)
        : opts?.manageAgentsMd === false
          ? uniqueResolvedPaths([
              ...(saved?.agentsMdFiles ?? []),
              ...resolveAgentsMdTargets(opts),
            ])
          : saved?.agentsMdFiles !== undefined
            ? uniqueResolvedPaths(saved.agentsMdFiles)
            : resolveAgentsMdTargets(opts);

  const selectedSet = new Set(selectedList);
  const targets = resolveSkillTargets(opts);
  const skillTargets = syncAllSkillTargets(skillsSrcDir, targets, selectedSet);
  const skills = skillTargets[0]?.results ?? [];

  const hasSkillErrors = skillTargets.some((t) =>
    t.results.some((r) => r.action === "error"),
  );

  const lines: string[] = [];
  lines.push(...formatSkillTargetsSection(skillTargets));

  let agentsMd: AgentsMdSyncResult[] = [];
  if (!hasSkillErrors) {
    if (manageAgentsMd) {
      agentsMd = agentsMdTargets.map((p) => syncAgentsMdFile(p));
      lines.push("", ...formatAgentsMdSection(agentsMd));
    } else if (opts?.manageAgentsMd === false) {
      agentsMd = agentsMdTargets
        .filter((p) => existsSync(p))
        .map((p) => removeAgentsMdSnippet(p));
      if (agentsMd.length > 0) {
        lines.push("", ...formatAgentsMdSection(agentsMd));
      }
    }

    const persistedManageAgentsMd =
      opts?.manageAgentsMd !== undefined
        ? opts.manageAgentsMd
        : manageAgentsMd
          ? true
          : saved?.manageAgentsMd;

    let persistedAgentsMdFiles: string[] | undefined;
    if (opts?.agentsMdFiles !== undefined) {
      persistedAgentsMdFiles = uniqueResolvedPaths(opts.agentsMdFiles);
    } else if (opts?.manageAgentsMd === true) {
      // Explicit manageAgentsMd: true without agentsMdFiles clears stale custom paths
      persistedAgentsMdFiles = undefined;
    } else if (opts?.manageAgentsMd === false) {
      const hasRemovalErrors = agentsMd.some((r) => r.action === "error");
      if (hasRemovalErrors && saved?.agentsMdFiles !== undefined) {
        const failedSet = new Set(
          agentsMd.filter((r) => r.action === "error").map((r) => r.path),
        );
        const remainingCustom = uniqueResolvedPaths(saved.agentsMdFiles).filter(
          (p) => failedSet.has(p),
        );
        persistedAgentsMdFiles =
          remainingCustom.length > 0 ? remainingCustom : undefined;
      } else {
        persistedAgentsMdFiles = undefined;
      }
    } else {
      persistedAgentsMdFiles = saved?.agentsMdFiles;
    }

    saveInstallConfig(configPath, selectedList, {
      manageAgentsMd: persistedManageAgentsMd,
      agentsMdFiles: persistedAgentsMdFiles,
    });
  }

  const binLink = ensureBinSymlink({
    localBinDir: opts?.localBinDir,
    cliShPath: opts?.cliShPath,
  });
  lines.push("", ...formatBinLinkSection(binLink));

  const pathCheck = checkPathResolution({
    localBinDir: opts?.localBinDir,
    cliShPath: opts?.cliShPath,
    cliJsPath: opts?.cliJsPath,
    pathEnv: opts?.pathEnv,
  });
  lines.push("", ...formatPathCheckSection(pathCheck));

  if (hasSkillErrors) {
    lines.push("", "---", "❌ Install failed: one or more skills could not be synced.");
    return cmdErr(lines.join("\n"), "SKILL_SYNC_FAILED", 1);
  }

  const hasAgentsMdErrors = agentsMd.some((r) => r.action === "error");
  const hasWarnings =
    binLink.status === "blocked" ||
    binLink.status === "error" ||
    pathCheck.warnings.length > 0 ||
    hasAgentsMdErrors;
  lines.push(
    "",
    "---",
    hasWarnings
      ? "⚠️ Install complete with warnings above."
      : `✅ Super Dev installed (${selectedList.length}/${available.length} skills active).`,
  );

  return cmdOk(lines.join("\n"), {
    selectedSkills: selectedList,
    skills,
    skillTargets,
    agentsMd,
    binLink,
    pathCheck,
  });
}

export async function superDevUninstall(
  opts?: Pick<
    UpdateOptions,
    | "skillsSrcDir"
    | "skillsDestDir"
    | "claudeDir"
    | "kiroDir"
    | "installConfigPath"
    | "agentsMdFiles"
    | "localBinDir"
    | "cliShPath"
    | "cliJsPath"
  >,
): Promise<CommandResult> {
  const skillsSrcDir = resolve(opts?.skillsSrcDir ?? join(REPO_ROOT, "skills"));
  const localBinDir = resolve(opts?.localBinDir ?? join(getHomeDir(), ".local", "bin"));
  const cliShPath = resolve(opts?.cliShPath ?? join(REPO_ROOT, "cli.sh"));
  const cliJsPath = resolve(opts?.cliJsPath ?? join(REPO_ROOT, "dist", "cli.js"));
  const binLinkPath = join(localBinDir, "super-dev");

  const repoBinTargets = new Set<string>([
    safeRealpath(cliShPath),
    cliShPath,
    safeRealpath(cliJsPath),
    cliJsPath,
  ]);

  let removedBinLink = false;
  const skipped: string[] = [];
  const lines: string[] = ["## CLI Binary"];

  try {
    const stat = lstatSync(binLinkPath);
    if (stat.isSymbolicLink()) {
      const target = resolve(dirname(binLinkPath), readlinkSync(binLinkPath));
      if (repoBinTargets.has(target) || repoBinTargets.has(safeRealpath(target))) {
        unlinkSync(binLinkPath);
        removedBinLink = true;
        lines.push(`🗑️ Removed symlink: \`${binLinkPath}\``);
      } else {
        const msg = `Skipped \`${binLinkPath}\` (points elsewhere: \`${target}\`).`;
        skipped.push(msg);
        lines.push(`⏭️ ${msg}`);
      }
    } else {
      const msg = `Skipped \`${binLinkPath}\` (not a symlink).`;
      skipped.push(msg);
      lines.push(`⏭️ ${msg}`);
    }
  } catch (e: unknown) {
    if ((e as NodeJS.ErrnoException)?.code === "ENOENT") {
      lines.push(`Already removed: \`${binLinkPath}\``);
    } else {
      const msg = e instanceof Error ? e.message : String(e);
      return cmdErr(`Failed to inspect ${binLinkPath}: ${msg}`, "UNINSTALL_FAILED", 1);
    }
  }

  const removedSkills: UninstallRemovedSkill[] = [];
  const targets = resolveSkillTargets(opts);
  lines.push("", "## Skills");

  for (const t of targets) {
    if (!existsSync(t.dir)) continue;
    let entries: string[];
    try {
      entries = readdirSync(t.dir);
    } catch {
      continue;
    }

    for (const name of entries) {
      const linkPath = join(t.dir, name);
      try {
        const stat = lstatSync(linkPath);
        if (!stat.isSymbolicLink()) continue;
        const resolvedTarget = resolve(dirname(linkPath), readlinkSync(linkPath));
        if (isInsideDir(resolvedTarget, skillsSrcDir)) {
          unlinkSync(linkPath);
          removedSkills.push({ name, dir: t.dir, linkPath });
          lines.push(`🗑️ Removed \`${name}\` from \`${t.dir}\``);
        }
      } catch {
        // Ignore unreadable entries
      }
    }
  }

  if (removedSkills.length === 0) {
    lines.push("No super-dev skill symlinks found.");
  }

  // Load saved install config before deleting so we know any explicit AGENTS.md paths
  const configPath = resolveInstallConfigPath(opts);
  const savedConfig = loadInstallConfig(configPath);

  const agentsMdTargets =
    opts?.agentsMdFiles !== undefined
      ? uniqueResolvedPaths(opts.agentsMdFiles)
      : uniqueResolvedPaths([
          ...(savedConfig?.agentsMdFiles ?? []),
          ...resolveAgentsMdTargets(opts),
        ]);

  const agentsMd: AgentsMdSyncResult[] = [];
  const removedAgentsMd: AgentsMdSyncResult[] = [];
  for (const filePath of agentsMdTargets) {
    if (!existsSync(filePath)) continue;
    const res = removeAgentsMdSnippet(filePath);
    agentsMd.push(res);
    if (res.action === "removed") {
      removedAgentsMd.push(res);
    } else if (res.action === "error") {
      skipped.push(`Skipped \`${res.path}\` (${res.detail ?? "error"}).`);
    }
  }
  const agentsMdSectionEntries = agentsMd.filter(
    (r) => r.action === "removed" || r.action === "error",
  );
  if (agentsMdSectionEntries.length > 0) {
    lines.push("", ...formatAgentsMdSection(agentsMdSectionEntries));
  }

  const savedCustomSet = new Set(
    uniqueResolvedPaths(savedConfig?.agentsMdFiles ?? []),
  );
  const hasAgentsMdErrors = agentsMd.some((r) => r.action === "error");
  const hasCustomAgentsMdErrors = agentsMd.some(
    (r) => r.action === "error" && savedCustomSet.has(r.path),
  );

  // Remove saved install selection config unless a custom agentsMdFiles entry failed removal
  if (configPath && existsSync(configPath)) {
    if (hasCustomAgentsMdErrors) {
      const msg = `Kept \`${configPath}\` because one or more custom AGENTS.md entries failed cleanup.`;
      skipped.push(msg);
      lines.push("", `⚠️ ${msg}`);
    } else {
      try {
        unlinkSync(configPath);
      } catch {
        // ignore
      }
    }
  }

  const summary = `removed CLI link: ${removedBinLink ? "yes" : "no"}, removed ${removedSkills.length} skill symlink(s)${removedAgentsMd.length > 0 ? `, cleaned ${removedAgentsMd.length} global instruction file(s)` : ""}`;
  lines.push(
    "",
    "---",
    hasAgentsMdErrors
      ? `⚠️ Uninstall complete with warnings above (${summary}).`
      : `✅ Uninstall complete (${summary}).`,
  );

  return cmdOk(lines.join("\n"), {
    removedBinLink,
    removedSkills,
    agentsMd,
    removedAgentsMd,
    skipped,
  });
}

export async function superDevUpdate(opts?: UpdateOptions): Promise<CommandResult> {
  const skipPull = opts?.skipPull ?? false;
  const skillsSrcDir = opts?.skillsSrcDir ?? join(REPO_ROOT, "skills");
  const targets = resolveSkillTargets(opts);
  const configPath = resolveInstallConfigPath(opts);
  const savedConfig = loadInstallConfig(configPath);
  const selectedSet =
    opts?.skills !== undefined
      ? new Set(opts.skills)
      : savedConfig
        ? new Set(savedConfig.skills)
        : undefined;
  const lines: string[] = [];

  // 1. Sync skills (honoring saved selection if present)
  let skillTargets = syncAllSkillTargets(skillsSrcDir, targets, selectedSet);
  lines.push(...formatSkillTargetsSection(skillTargets));

  let pulled = false;
  let rebuilt = false;

  // 2. Git pull & 3. Rebuild
  if (skipPull) {
    lines.push("", "## Git Pull", "Skipped (skipPull: true).");
    lines.push("", "## Rebuild", "Skipped (skipPull: true).");
  } else {
    lines.push("", "## Git Pull");
    const pull = gitPull();
    lines.push(pull.output || "Already up to date.");
    if (!pull.success) {
      lines.push("", "⚠️ Git pull failed. Skills were synced but code was not updated.");
      return cmdErr(lines.join("\n"), "GIT_PULL_FAILED", 1);
    }
    pulled = true;

    lines.push("", "## Rebuild");
    const build = rebuild();
    if (!build.success) {
      lines.push(build.output);
      lines.push("", "⚠️ Build failed. Skills and code were updated but the build needs fixing.");
      return cmdErr(lines.join("\n"), "REBUILD_FAILED", 1);
    }
    lines.push("Build succeeded.");
    rebuilt = true;

    // Re-sync skills in case git pull updated selected skills
    const postPullTargets = syncAllSkillTargets(skillsSrcDir, targets, selectedSet);
    const newlyChanged = postPullTargets.flatMap((t) =>
      t.results
        .filter((r) => r.action === "created" || r.action === "updated")
        .map((r) => ({ ...r, name: postPullTargets.length > 1 ? `${t.label}/${r.name}` : r.name })),
    );
    if (newlyChanged.length > 0) {
      lines.push("", "### Post-pull skill updates");
      lines.push(...formatSkillLines(newlyChanged));
    }
    skillTargets = postPullTargets.map((after, idx) => ({
      ...after,
      results: mergeSkillResults(skillTargets[idx]?.results ?? [], after.results),
    }));
  }

  // Notify if user has a saved selection and there are unselected skills available
  const availableUnselected = selectedSet
    ? listAvailableSkills(opts)
        .map((s) => s.name)
        .filter((name) => !selectedSet.has(name))
    : [];
  if (availableUnselected.length > 0) {
    lines.push(
      "",
      `💡 Other available skills (not enabled): ${availableUnselected.join(", ")} — run \`super-dev install\` to configure.`,
    );
  }

  // 4. Managed global AGENTS.md / CLAUDE.md instructions (only if enabled)
  const manageAgentsMd = opts?.manageAgentsMd ?? savedConfig?.manageAgentsMd ?? false;
  let agentsMd: AgentsMdSyncResult[] = [];
  if (manageAgentsMd) {
    const agentsMdTargets =
      opts?.agentsMdFiles !== undefined
        ? resolveAgentsMdTargets({ agentsMdFiles: opts.agentsMdFiles })
        : savedConfig?.agentsMdFiles !== undefined
          ? resolveAgentsMdTargets({ agentsMdFiles: savedConfig.agentsMdFiles })
          : resolveAgentsMdTargets(opts);
    agentsMd = agentsMdTargets.map((p) => syncAgentsMdFile(p));
    lines.push("", ...formatAgentsMdSection(agentsMd));
  }

  // 5. CLI binary symlink
  const binLink = ensureBinSymlink({
    localBinDir: opts?.localBinDir,
    cliShPath: opts?.cliShPath,
  });
  lines.push("", ...formatBinLinkSection(binLink));

  // 6. PATH verification
  const pathCheck = checkPathResolution({
    localBinDir: opts?.localBinDir,
    cliShPath: opts?.cliShPath,
    cliJsPath: opts?.cliJsPath,
    pathEnv: opts?.pathEnv,
  });
  lines.push("", ...formatPathCheckSection(pathCheck));

  const skills = skillTargets[0]?.results ?? [];
  const hasSkillErrors = skillTargets.some((t) =>
    t.results.some((r) => r.action === "error"),
  );
  if (hasSkillErrors) {
    lines.push("", "---", "❌ Update failed: one or more skills could not be synced.");
    return cmdErr(lines.join("\n"), "SKILL_SYNC_FAILED", 1);
  }

  const hasAgentsMdErrors = agentsMd.some((r) => r.action === "error");
  const hasWarnings =
    binLink.status === "blocked" ||
    binLink.status === "error" ||
    pathCheck.warnings.length > 0 ||
    hasAgentsMdErrors;
  lines.push(
    "",
    "---",
    hasWarnings
      ? "⚠️ Update complete with warnings above."
      : "✅ Update complete. CLI and skills take effect immediately.",
  );

  return cmdOk(lines.join("\n"), {
    skills,
    skillTargets,
    agentsMd,
    availableUnselected,
    pulled,
    rebuilt,
    binLink,
    pathCheck,
  });
}
