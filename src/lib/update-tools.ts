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
  "todo",
]);

export interface AvailableSkill {
  name: string;
  summary: string;
  defaultSelected: boolean;
  installed: boolean;
}

export interface InstallConfig {
  skills: string[];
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
  /** Path to persisted install selection JSON (defaults to ~/.super-dev/install.json). */
  installConfigPath?: string | null;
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
      const skills = (raw as { skills: unknown[] }).skills.filter(
        (s): s is string => typeof s === "string",
      );
      return { skills };
    }
    return null;
  } catch {
    return null;
  }
}

export function saveInstallConfig(
  configPath: string | null,
  skills: string[],
): void {
  if (!configPath) return;
  mkdirSync(dirname(configPath), { recursive: true });
  const uniqueSorted = [...new Set(skills)].sort();
  writeFileSync(
    configPath,
    JSON.stringify({ skills: uniqueSorted }, null, 2) + "\n",
    "utf-8",
  );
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
  opts?: Pick<UpdateOptions, "skillsDestDir" | "claudeDir">,
): Array<{ dir: string; label: string }> {
  const primaryDir = resolve(
    opts?.skillsDestDir ?? join(getHomeDir(), ".agents", "skills"),
  );
  const targets: Array<{ dir: string; label: string }> = [
    { dir: primaryDir, label: "~/.agents/skills" },
  ];

  // If skillsDestDir was explicitly overridden (e.g. hermetic tests) and claudeDir
  // wasn't specified, do not touch the user's real ~/.claude directory.
  const claudeDir =
    opts?.claudeDir !== undefined
      ? opts.claudeDir
      : opts?.skillsDestDir !== undefined
        ? null
        : join(getHomeDir(), ".claude");

  if (claudeDir && existsSync(claudeDir)) {
    const claudeSkillsDir = resolve(join(claudeDir, "skills"));
    if (claudeSkillsDir !== primaryDir) {
      targets.push({ dir: claudeSkillsDir, label: "~/.claude/skills" });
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

export async function superDevInstall(
  opts?: Omit<UpdateOptions, "skipPull">,
): Promise<CommandResult> {
  const skillsSrcDir = opts?.skillsSrcDir ?? join(REPO_ROOT, "skills");
  const configPath = resolveInstallConfigPath(opts);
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
    const saved = loadInstallConfig(configPath);
    selectedList = saved
      ? saved.skills.filter((s) => availableNames.has(s))
      : available.map((s) => s.name);
  }

  const selectedSet = new Set(selectedList);
  const targets = resolveSkillTargets(opts);
  const skillTargets = syncAllSkillTargets(skillsSrcDir, targets, selectedSet);
  const skills = skillTargets[0]?.results ?? [];

  const hasSkillErrors = skillTargets.some((t) =>
    t.results.some((r) => r.action === "error"),
  );
  if (!hasSkillErrors) {
    saveInstallConfig(configPath, selectedList);
  }

  const lines: string[] = [];
  lines.push(...formatSkillTargetsSection(skillTargets));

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

  const hasWarnings =
    binLink.status === "blocked" ||
    binLink.status === "error" ||
    pathCheck.warnings.length > 0;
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
    binLink,
    pathCheck,
  });
}

export async function superDevUninstall(
  opts?: Pick<
    UpdateOptions,
    "skillsSrcDir" | "skillsDestDir" | "claudeDir" | "installConfigPath" | "localBinDir" | "cliShPath" | "cliJsPath"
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

  // Remove saved install selection config if present
  const configPath = resolveInstallConfigPath(opts);
  if (configPath && existsSync(configPath)) {
    try {
      unlinkSync(configPath);
    } catch {
      // ignore
    }
  }

  lines.push(
    "",
    "---",
    `✅ Uninstall complete (removed CLI link: ${removedBinLink ? "yes" : "no"}, removed ${removedSkills.length} skill symlink(s)).`,
  );

  return cmdOk(lines.join("\n"), {
    removedBinLink,
    removedSkills,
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

  // 4. CLI binary symlink
  const binLink = ensureBinSymlink({
    localBinDir: opts?.localBinDir,
    cliShPath: opts?.cliShPath,
  });
  lines.push("", ...formatBinLinkSection(binLink));

  // 5. PATH verification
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

  const hasWarnings =
    binLink.status === "blocked" ||
    binLink.status === "error" ||
    pathCheck.warnings.length > 0;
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
    availableUnselected,
    pulled,
    rebuilt,
    binLink,
    pathCheck,
  });
}
