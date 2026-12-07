import { exec, execFile } from "child_process";
import { promisify } from "util";
import { createHash } from "crypto";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  unlinkSync,
  readdirSync,
  lstatSync,
  type Dirent,
} from "fs";
import { join, dirname, relative, resolve, isAbsolute, sep } from "path";
import { z } from "zod";
import {
  ToolDef,
  ToolResult,
  AppContext,
  UpstreamConfig,
  UpstreamPolicies,
  UpstreamPathRule,
  UpstreamVerifyCommand,
  MergeState,
  ok,
  err,
} from "../types.js";
import {
  getSuperDevDir,
  getZedSuperDevDir,
  getPrimarySuperDevConfigPath,
  getLegacyZedConfigPath,
  loadSuperDevConfig,
  loadSuperDevConfigFromPath,
  updateSuperDevConfig,
  ensureSuperDevGitignore,
  SUPER_DEV_DIR,
  SUPER_DEV_CONFIG_FILE,
  MERGE_STATE_FILE,
} from "./settings.js";

// --- Legacy Super Dev merge state filename ---
const LEGACY_SUPER_DEV_MERGE_STATE_FILE = "upstream-merge-state.json";

// --- Legacy upstream directory and file paths ---
const UPSTREAM_DIR = ".upstream";
const UPSTREAM_CONFIG_FILE = "config.json";
const UPSTREAM_MERGE_STATE_FILE = "merge-state.json";

// --- Legacy root paths (for backward compatibility) ---
const LEGACY_CONFIG_FILE = ".upstream.json";
const LEGACY_MERGE_STATE_FILE = ".upstream-merge-state.json";

// --- Defaults ---
const DEFAULT_REMOTE = "upstream";
const DEFAULT_BRANCH = "main";
const DEFAULT_MIGRATIONS_DIR = "supabase/migrations";
const DEFAULT_VERIFY_TIMEOUT_MS = 600_000;
/** Above this many pending commits with no recorded base, history was probably rewritten. */
const REWRITTEN_HISTORY_HINT_THRESHOLD = 500;

function getSuperDevMergeStatePath(projectRoot: string): string {
  return join(getSuperDevDir(projectRoot), MERGE_STATE_FILE);
}

function getUpstreamDir(projectRoot: string): string {
  return join(projectRoot, UPSTREAM_DIR);
}

function getLegacyConfigPath(projectRoot: string): string {
  return join(getUpstreamDir(projectRoot), UPSTREAM_CONFIG_FILE);
}

function getLegacyMergeStatePath(projectRoot: string): string {
  return join(getUpstreamDir(projectRoot), UPSTREAM_MERGE_STATE_FILE);
}

function migrateFromLegacy(projectRoot: string): void {
  // Migrate root .upstream.json if present
  const legacyConfig = join(projectRoot, LEGACY_CONFIG_FILE);
  if (existsSync(legacyConfig)) {
    try {
      const config = JSON.parse(readFileSync(legacyConfig, "utf-8"));
      const current = loadSuperDevConfig(projectRoot);
      if (!current.upstream) {
        updateSuperDevConfig(projectRoot, { upstream: config });
      }
      unlinkSync(legacyConfig);
      console.error(
        `[upstream] Migrated ${LEGACY_CONFIG_FILE} to ${SUPER_DEV_DIR}/${SUPER_DEV_CONFIG_FILE}`,
      );
    } catch (err) {
      console.warn(`[upstream] Failed to migrate ${LEGACY_CONFIG_FILE}:`, err);
    }
  }

  // Migrate root .upstream-merge-state.json if present
  const legacyState = join(projectRoot, LEGACY_MERGE_STATE_FILE);
  if (existsSync(legacyState)) {
    try {
      const state = JSON.parse(readFileSync(legacyState, "utf-8")) as MergeState;
      const targetPath = getSuperDevMergeStatePath(projectRoot);
      saveMergeState(projectRoot, state);
      unlinkSync(legacyState);
      console.error(`[upstream] Migrated ${LEGACY_MERGE_STATE_FILE} to ${targetPath}`);
    } catch (err) {
      console.warn(`[upstream] Failed to migrate ${LEGACY_MERGE_STATE_FILE}:`, err);
    }
  }
}

// ---------------------------------------------------------------------------
// Config: normalization, validation, loading, saving
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
}

/**
 * Fills defaults for a config read from disk. Unknown keys (`_comment`,
 * ...) are kept so the object can be written back.
 * `paths` is not folded into `policies` here; see getEffectivePolicies().
 */
function normalizeConfig(raw: Record<string, unknown>): UpstreamConfig {
  const policies = isRecord(raw.policies) ? raw.policies : {};
  const categories: Record<string, string[]> = {};
  if (isRecord(raw.categories)) {
    for (const [name, patterns] of Object.entries(raw.categories)) {
      categories[name] = stringArray(patterns);
    }
  }
  return {
    ...raw,
    remote: typeof raw.remote === "string" && raw.remote ? raw.remote : DEFAULT_REMOTE,
    branch: typeof raw.branch === "string" && raw.branch ? raw.branch : DEFAULT_BRANCH,
    policies: {
      ...policies,
      always_ours: stringArray(policies.always_ours),
      always_theirs: stringArray(policies.always_theirs),
      manual_review: stringArray(policies.manual_review),
    },
    categories,
  };
}

/**
 * A conservative ref-name check. Values reach git as separate argv entries,
 * so this mainly stops option injection (`--upload-pack=...`) and typos.
 */
function isSafeRefName(value: string): boolean {
  return (
    /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(value) &&
    !value.includes("..") &&
    !value.includes("//") &&
    !value.endsWith("/") &&
    !value.endsWith(".") &&
    !value.endsWith(".lock")
  );
}

const PATH_POLICIES = new Set(["ours", "theirs", "manual-review"]);

/** Returns a human-readable problem with the config, or null when it is usable. */
function validateConfig(config: UpstreamConfig): string | null {
  if (!isSafeRefName(config.remote)) {
    return `"remote" is not a valid remote name: ${JSON.stringify(config.remote)}`;
  }
  if (!isSafeRefName(config.branch)) {
    return `"branch" is not a valid branch name: ${JSON.stringify(config.branch)}`;
  }
  if (config.base !== undefined && (typeof config.base !== "string" || !isSafeRefName(config.base))) {
    return `"base" must be a commit SHA or ref name, got ${JSON.stringify(config.base)}`;
  }
  if (config.paths !== undefined) {
    if (!Array.isArray(config.paths)) return `"paths" must be an array`;
    for (const rule of config.paths) {
      if (!isRecord(rule) || typeof rule.path !== "string" || !PATH_POLICIES.has(String(rule.policy))) {
        return `every "paths" entry needs a string "path" and a "policy" of ours, theirs or manual-review; got ${JSON.stringify(rule)}`;
      }
    }
  }
  if (config.migrationsDir !== undefined && typeof config.migrationsDir !== "string") {
    return `"migrationsDir" must be a string`;
  }
  if (config.baseline !== undefined) {
    if (!Array.isArray(config.baseline)) return `"baseline" must be an array of commands`;
    for (const gate of config.baseline) {
      if (typeof gate !== "string" && !(isRecord(gate) && typeof gate.command === "string")) {
        return `every "baseline" entry must be a command string or an object with a string "command"; got ${JSON.stringify(gate)}`;
      }
    }
  }
  if (config.artifacts !== undefined) {
    const problem = validateArtifacts(config.artifacts);
    if (problem) return problem;
  }
  return null;
}

/** Strips a leading `./` so a glob compares against the walked `a/b` paths. */
function normalizeArtifactGlob(pattern: string): string {
  return pattern.replace(/^(?:\.\/)+/, "");
}

/** Returns a human-readable problem with an `artifacts` value, or null when it is usable. */
function validateArtifacts(value: unknown): string | null {
  const patterns = typeof value === "string" ? [value] : value;
  if (
    !Array.isArray(patterns) ||
    patterns.length === 0 ||
    !patterns.every((p) => typeof p === "string" && normalizeArtifactGlob(p) !== "")
  ) {
    return `"artifacts" must be a non-empty glob or a non-empty array of non-empty globs; got ${JSON.stringify(value)}`;
  }
  for (const pattern of patterns as string[]) {
    if (isAbsolute(pattern) || pattern.startsWith("/") || pattern.split(/[\\/]/).includes("..")) {
      return `every "artifacts" glob must be relative to the project root without ".." segments; got ${JSON.stringify(pattern)}`;
    }
    // Paths are matched as `a/b/c`, so an empty or `.` segment (after a
    // leading `./`) or a backslash would make the glob match nothing.
    const segments = normalizeArtifactGlob(pattern).split("/");
    if (pattern.includes("\\") || segments.some((s) => s === "" || s === ".")) {
      return `every "artifacts" glob must use "/" separators without empty or "." segments; got ${JSON.stringify(pattern)}`;
    }
  }
  return null;
}

interface ConfigEntry {
  config: UpstreamConfig;
  /** Path of the file the config came from, relative to the project root. */
  source: string;
}

function readJsonObject(path: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(readFileSync(path, "utf-8"));
  if (!isRecord(parsed)) {
    throw new Error(`${path} does not contain a JSON object`);
  }
  return parsed;
}

function loadConfigEntry(projectRoot: string): ConfigEntry | null {
  const primaryConfigPath = getPrimarySuperDevConfigPath(projectRoot);
  const upstreamConfigPath = getLegacyConfigPath(projectRoot);
  const zedConfigPath = getLegacyZedConfigPath(projectRoot);

  // 1. .super-dev/config.json (primary, committable unified config), `upstream` key
  const primaryConfig = loadSuperDevConfigFromPath(primaryConfigPath);
  if (primaryConfig && isRecord(primaryConfig.upstream)) {
    const entry = {
      config: normalizeConfig(primaryConfig.upstream),
      source: relative(projectRoot, primaryConfigPath),
    };
    if (existsSync(upstreamConfigPath)) {
      console.warn(
        `[upstream] Ignoring legacy ${relative(projectRoot, upstreamConfigPath)}: ${entry.source} takes priority. Remove ${relative(projectRoot, upstreamConfigPath)} to silence this warning.`,
      );
    }
    return entry;
  }

  // 2. .upstream/config.json (legacy fallback)
  if (existsSync(upstreamConfigPath)) {
    try {
      const entry = {
        config: normalizeConfig(readJsonObject(upstreamConfigPath)),
        source: relative(projectRoot, upstreamConfigPath),
      };
      console.warn(
        `[upstream] Using legacy ${entry.source}. Consider moving its contents under the "upstream" key in ${SUPER_DEV_DIR}/${SUPER_DEV_CONFIG_FILE}.`,
      );
      return entry;
    } catch (err) {
      console.warn(`[upstream] Failed to parse config at ${upstreamConfigPath}:`, err);
    }
  }

  // 3. .zed/super-dev/config.json (legacy fallback), `upstream` key
  const zedConfig = loadSuperDevConfigFromPath(zedConfigPath);
  if (zedConfig && isRecord(zedConfig.upstream)) {
    const entry = {
      config: normalizeConfig(zedConfig.upstream),
      source: relative(projectRoot, zedConfigPath),
    };
    console.warn(
      `[upstream] Using legacy ${entry.source}. Consider migrating it to ${SUPER_DEV_DIR}/${SUPER_DEV_CONFIG_FILE}.`,
    );
    return entry;
  }

  // 4. Root legacy .upstream.json (migrated on first read)
  const oldLegacyConfig = join(projectRoot, LEGACY_CONFIG_FILE);
  if (existsSync(oldLegacyConfig)) {
    migrateFromLegacy(projectRoot);
    const afterMigration = loadSuperDevConfigFromPath(primaryConfigPath);
    if (afterMigration && isRecord(afterMigration.upstream)) {
      return {
        config: normalizeConfig(afterMigration.upstream),
        source: relative(projectRoot, primaryConfigPath),
      };
    }
  }

  return null;
}

function loadConfig(projectRoot: string): UpstreamConfig | null {
  return loadConfigEntry(projectRoot)?.config ?? null;
}

/** Loads and validates the config, or returns the error result to hand back. */
function requireConfig(projectRoot: string): ConfigEntry | { error: ToolResult } {
  const entry = loadConfigEntry(projectRoot);
  if (!entry) {
    return {
      error: err(
        `No upstream config found. Call upstream_status with remote_url to configure your upstream remote, or commit a ${SUPER_DEV_DIR}/${SUPER_DEV_CONFIG_FILE} with an "upstream" section.`,
      ),
    };
  }
  const problem = validateConfig(entry.config);
  if (problem) {
    return { error: err(`Invalid upstream config in ${entry.source}: ${problem}`) };
  }
  return entry;
}

function withoutUndefined<T extends Record<string, unknown>>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}

/**
 * Writes config changes and returns the path written (relative to the root).
 *
 * The argument is a patch: its keys are shallow-merged into what is already
 * on disk, so keys the caller does not pass (`_comment`, `paths`, `verify`,
 * ...) survive. Writes to `.super-dev/config.json` (maintaining
 * `.super-dev/.gitignore`) unless a legacy `.upstream/config.json` exists
 * without an `upstream` section in `.super-dev/config.json`, in which case
 * `.upstream/config.json` is updated in place to avoid shadowing it.
 */
function saveConfig(projectRoot: string, patch: Partial<UpstreamConfig>): string {
  const changes = withoutUndefined(patch);
  const primaryConfigPath = getPrimarySuperDevConfigPath(projectRoot);
  const upstreamConfigPath = getLegacyConfigPath(projectRoot);

  // Throws on unparseable JSON rather than clobbering a hand-written file.
  const primaryRaw = existsSync(primaryConfigPath) ? readJsonObject(primaryConfigPath) : null;
  if (!existsSync(upstreamConfigPath) || (primaryRaw && isRecord(primaryRaw.upstream))) {
    const baseDoc: Record<string, unknown> = primaryRaw ?? (loadSuperDevConfig(projectRoot) as Record<string, unknown>);
    const currentUpstream = isRecord(baseDoc.upstream) ? baseDoc.upstream : {};
    const nextDoc = {
      ...baseDoc,
      upstream: { ...currentUpstream, ...changes },
    };
    const dir = dirname(primaryConfigPath);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }
    ensureSuperDevGitignore(projectRoot);
    writeFileSync(primaryConfigPath, JSON.stringify(nextDoc, null, 2) + "\n", "utf-8");
    return relative(projectRoot, primaryConfigPath);
  }

  const current = readJsonObject(upstreamConfigPath);
  writeFileSync(
    upstreamConfigPath,
    JSON.stringify({ ...current, ...changes }, null, 2) + "\n",
  );
  return relative(projectRoot, upstreamConfigPath);
}

// ---------------------------------------------------------------------------
// Merge state
// ---------------------------------------------------------------------------

function loadMergeState(projectRoot: string): MergeState | null {
  const candidates = [
    getSuperDevMergeStatePath(projectRoot),
    getLegacyMergeStatePath(projectRoot),
    join(getZedSuperDevDir(projectRoot), LEGACY_SUPER_DEV_MERGE_STATE_FILE),
    join(getSuperDevDir(projectRoot), LEGACY_SUPER_DEV_MERGE_STATE_FILE),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      try {
        return JSON.parse(readFileSync(candidate, "utf-8")) as MergeState;
      } catch (err) {
        console.warn(`[upstream] Failed to parse merge state at ${candidate}:`, err);
      }
    }
  }

  // Root legacy .upstream-merge-state.json (migrated on first read)
  const oldLegacyState = join(projectRoot, LEGACY_MERGE_STATE_FILE);
  if (existsSync(oldLegacyState)) {
    migrateFromLegacy(projectRoot);
    const primaryPath = getSuperDevMergeStatePath(projectRoot);
    if (existsSync(primaryPath)) {
      try {
        return JSON.parse(readFileSync(primaryPath, "utf-8")) as MergeState;
      } catch {
        // Ignore
      }
    }
  }

  return null;
}

function saveMergeState(projectRoot: string, state: MergeState): void {
  const targetPath = getSuperDevMergeStatePath(projectRoot);
  const targetDir = dirname(targetPath);
  if (!existsSync(targetDir)) {
    mkdirSync(targetDir, { recursive: true });
  }

  ensureSuperDevGitignore(projectRoot);
  writeFileSync(targetPath, JSON.stringify(state, null, 2) + "\n");
}

function removeMergeState(projectRoot: string): void {
  const paths = [
    getSuperDevMergeStatePath(projectRoot),
    getLegacyMergeStatePath(projectRoot),
    join(getZedSuperDevDir(projectRoot), LEGACY_SUPER_DEV_MERGE_STATE_FILE),
    join(getSuperDevDir(projectRoot), LEGACY_SUPER_DEV_MERGE_STATE_FILE),
    join(projectRoot, LEGACY_MERGE_STATE_FILE),
  ];

  for (const p of paths) {
    if (existsSync(p)) {
      try {
        unlinkSync(p);
      } catch (err) {
        console.warn(`[upstream] Failed to remove merge state at ${p}:`, err);
      }
    }
  }
}

const clearMergeState = removeMergeState;

// ---------------------------------------------------------------------------
// Policies and categories
// ---------------------------------------------------------------------------

function matchesGlob(filePath: string, pattern: string): boolean {
  let regexStr = "^";
  let i = 0;
  while (i < pattern.length) {
    if (pattern[i] === "*" && pattern[i + 1] === "*") {
      if (pattern[i + 2] === "/") {
        regexStr += "(?:.+/)?";
        i += 3;
      } else {
        regexStr += ".*";
        i += 2;
      }
    } else if (pattern[i] === "*") {
      regexStr += "[^/]*";
      i++;
    } else if (pattern[i] === "?") {
      regexStr += "[^/]";
      i++;
    } else {
      // Everything except the glob tokens above is literal: escape regex
      // metacharacters so paths like `app/[locale]/(user)/a+b.ts` match as-is.
      regexStr += pattern[i].replace(/[.+^${}()|[\]\\]/g, "\\$&");
      i++;
    }
  }
  regexStr += "$";
  return new RegExp(regexStr).test(filePath);
}

function categorizeFile(
  filePath: string,
  categories: Record<string, string[]> | undefined,
): string | null {
  if (!categories) return null;
  for (const [category, patterns] of Object.entries(categories)) {
    for (const pattern of patterns) {
      if (matchesGlob(filePath, pattern)) return category;
    }
  }
  return null;
}

/** Legacy `policies` plus the patterns from `paths`, in one structure. */
function getEffectivePolicies(config: UpstreamConfig): UpstreamPolicies {
  const effective: UpstreamPolicies = {
    always_ours: [...(config.policies?.always_ours ?? [])],
    always_theirs: [...(config.policies?.always_theirs ?? [])],
    manual_review: [...(config.policies?.manual_review ?? [])],
  };
  for (const rule of config.paths ?? []) {
    if (rule.policy === "ours") effective.always_ours.push(rule.path);
    else if (rule.policy === "theirs") effective.always_theirs.push(rule.path);
    else if (rule.policy === "manual-review") effective.manual_review.push(rule.path);
  }
  return effective;
}

type FilePolicy = "ours" | "theirs" | "manual";

interface PolicyMatch {
  policy: FilePolicy;
  pattern: string;
  why?: string;
}

/** First match wins in the order ours, theirs, manual (unchanged precedence). */
function getPolicyMatch(filePath: string, config: UpstreamConfig): PolicyMatch | null {
  const effective = getEffectivePolicies(config);
  const whyFor = (pattern: string, policy: UpstreamPathRule["policy"]) =>
    config.paths?.find((r) => r.path === pattern && r.policy === policy)?.why;

  for (const pattern of effective.always_ours) {
    if (matchesGlob(filePath, pattern)) return { policy: "ours", pattern, why: whyFor(pattern, "ours") };
  }
  for (const pattern of effective.always_theirs) {
    if (matchesGlob(filePath, pattern)) return { policy: "theirs", pattern, why: whyFor(pattern, "theirs") };
  }
  for (const pattern of effective.manual_review) {
    if (matchesGlob(filePath, pattern)) {
      return { policy: "manual", pattern, why: whyFor(pattern, "manual-review") };
    }
  }
  return null;
}

function getPolicyForFile(filePath: string, config: UpstreamConfig): FilePolicy | null {
  return getPolicyMatch(filePath, config)?.policy ?? null;
}

// ---------------------------------------------------------------------------
// git helpers (argv arrays, never a shell)
// ---------------------------------------------------------------------------

interface GitResult {
  code: number;
  stdout: string;
  stderr: string;
}

const GIT_MAX_BUFFER = 50 * 1024 * 1024;

/** Runs git with an argv array. Never throws; retries when index.lock is held. */
async function runGit(
  args: string[],
  projectRoot: string,
  opts: { timeout?: number } = {},
): Promise<GitResult> {
  const MAX_ATTEMPTS = 3;
  for (let attempt = 1; ; attempt++) {
    const result = await new Promise<GitResult>((done) => {
      execFile(
        "git",
        ["-c", "core.quotepath=off", ...args],
        { cwd: projectRoot, maxBuffer: GIT_MAX_BUFFER, timeout: opts.timeout ?? 60_000 },
        (error, stdout, stderr) => {
          let code = 0;
          if (error) {
            code = typeof error.code === "number" ? error.code : -1;
          }
          done({
            code,
            stdout: String(stdout),
            stderr: String(stderr) || (error && code === -1 ? error.message : ""),
          });
        },
      );
    });
    if (result.code !== 0 && result.stderr.includes("index.lock") && attempt < MAX_ATTEMPTS) {
      // Non-blocking backoff: 500ms, 1000ms
      await new Promise((r) => setTimeout(r, attempt * 500));
      continue;
    }
    return result;
  }
}

/** Runs git and returns trimmed stdout; throws with stderr on a non-zero exit. */
async function git(
  args: string[],
  projectRoot: string,
  opts: { timeout?: number } = {},
): Promise<string> {
  const result = await runGit(args, projectRoot, opts);
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim();
    throw new Error(`git ${args.join(" ")} failed (exit ${result.code})${detail ? `: ${detail}` : ""}`);
  }
  return result.stdout.trim();
}

/** Runs a git command that was given `-z` and returns the NUL-separated paths. */
async function gitPaths(args: string[], projectRoot: string): Promise<string[]> {
  const result = await runGit(args, projectRoot);
  if (result.code !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${result.stderr.trim()}`);
  }
  return result.stdout.split("\0").filter(Boolean);
}

async function revParseCommit(ref: string, projectRoot: string): Promise<string | null> {
  const result = await runGit(["rev-parse", "--verify", "--quiet", `${ref}^{commit}`], projectRoot);
  return result.code === 0 ? result.stdout.trim() : null;
}

async function isAncestor(ancestor: string, descendant: string, projectRoot: string): Promise<boolean> {
  return (await runGit(["merge-base", "--is-ancestor", ancestor, descendant], projectRoot)).code === 0;
}

async function getGitPath(name: string, projectRoot: string): Promise<string> {
  const p = await git(["rev-parse", "--git-path", name], projectRoot);
  return isAbsolute(p) ? p : resolve(projectRoot, p);
}

async function listConflicts(projectRoot: string): Promise<string[]> {
  return gitPaths(["diff", "--name-only", "--diff-filter=U", "-z"], projectRoot);
}

function upstreamRefOf(config: { remote: string; branch: string }): string {
  return `${config.remote}/${config.branch}`;
}

function short(sha: string): string {
  return sha.slice(0, 12);
}

// ---------------------------------------------------------------------------
// Effective merge base
// ---------------------------------------------------------------------------

interface ResolvedBase {
  sha: string;
  source: "config" | "argument" | "merge-base";
  upstreamSha: string;
  /** `git merge-base HEAD <upstream>`, or null when histories are unrelated. */
  mergeBase: string | null;
}

/**
 * Picks the base for comparing against and merging from upstream. Does not
 * fetch. A recorded base (config `base` or the `override` argument) is used
 * until a real merge makes `git merge-base` reach it or a later commit; from
 * then on the merge-base is authoritative and the recorded value is stale.
 */
async function resolveBase(
  config: UpstreamConfig,
  projectRoot: string,
  override?: string,
): Promise<ResolvedBase> {
  const upstreamRef = upstreamRefOf(config);
  const upstreamSha = await revParseCommit(upstreamRef, projectRoot);
  if (!upstreamSha) {
    throw new Error(`${upstreamRef} does not resolve to a commit. Fetch ${config.remote} first.`);
  }

  const mbResult = await runGit(["merge-base", "HEAD", upstreamSha], projectRoot);
  const mergeBase = mbResult.code === 0 ? mbResult.stdout.trim() : null;

  const recorded = override ?? config.base;
  if (recorded) {
    if (!isSafeRefName(recorded)) {
      throw new Error(`base ${JSON.stringify(recorded)} is not a valid commit or ref name.`);
    }
    const sha = await revParseCommit(recorded, projectRoot);
    if (!sha) {
      throw new Error(
        `base ${recorded} does not resolve to a commit. It should be the last upstream commit you synced; fetch ${config.remote} and check the SHA.`,
      );
    }
    if (!(await isAncestor(sha, upstreamSha, projectRoot))) {
      throw new Error(
        `base ${recorded} is not an ancestor of ${upstreamRef}. Set base to the commit on the current ${upstreamRef} history that matches your last sync.`,
      );
    }
    if (mergeBase && (await isAncestor(sha, mergeBase, projectRoot))) {
      return { sha: mergeBase, source: "merge-base", upstreamSha, mergeBase };
    }
    return { sha, source: override ? "argument" : "config", upstreamSha, mergeBase };
  }

  if (!mergeBase) {
    throw new Error(
      `HEAD and ${upstreamRef} have no common ancestor. Set "base" in the upstream config to the upstream commit you last synced.`,
    );
  }
  return { sha: mergeBase, source: "merge-base", upstreamSha, mergeBase };
}

function describeBaseSource(source: ResolvedBase["source"]): string {
  if (source === "config") return "recorded base from config";
  if (source === "argument") return "base argument";
  return "git merge-base";
}

// ---------------------------------------------------------------------------
// Migration re-timestamping
// ---------------------------------------------------------------------------

function formatTimestamp(date: Date): string {
  const pad = (n: number) => n.toString().padStart(2, "0");
  return `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

async function handleReTimestampMigrations(
  projectRoot: string,
  config: UpstreamConfig,
): Promise<string[]> {
  if (config.reTimestampMigrations === false) {
    return [];
  }

  const migrationsDir = (config.migrationsDir || DEFAULT_MIGRATIONS_DIR)
    .replace(/^(\.\/)+/, "")
    .replace(/\/+$/, "");
  const absMigrationsDir = join(projectRoot, migrationsDir);

  if (!existsSync(absMigrationsDir)) {
    return [];
  }

  let headMigrations: string[] = [];
  try {
    headMigrations = await gitPaths(
      ["ls-tree", "-r", "--name-only", "-z", "HEAD", "--", migrationsDir],
      projectRoot,
    );
  } catch {
    // Ignore errors
  }

  let maxLocalTimestamp = "00000000000000";
  const timestampRegex = /^(\d{14})_/;

  for (const file of headMigrations) {
    const filename = file.split("/").pop() || "";
    const match = filename.match(timestampRegex);
    if (match && match[1] > maxLocalTimestamp) {
      maxLocalTimestamp = match[1];
    }
  }

  // Incoming = migrations the merge staged as new. Untracked local files on
  // disk are not upstream's and must never be renamed or staged here.
  // --no-renames: an upstream rename or delete-plus-add pair would otherwise
  // show as R and be skipped by --diff-filter=A.
  let addedByMerge: string[] = [];
  try {
    addedByMerge = await gitPaths(
      ["diff", "--cached", "--name-only", "-z", "--no-renames", "--diff-filter=A", "HEAD", "--", migrationsDir],
      projectRoot,
    );
  } catch {
    return [];
  }

  const incomingFiles = addedByMerge
    .filter((p) => p.endsWith(".sql") && p === `${migrationsDir}/${p.split("/").pop()}`)
    .map((p) => p.slice(migrationsDir.length + 1));

  if (incomingFiles.length === 0) {
    return [];
  }

  incomingFiles.sort();

  const needsRetimestamping = incomingFiles.some((file) => {
    const match = file.match(timestampRegex);
    return Boolean(match && match[1] < maxLocalTimestamp);
  });

  if (!needsRetimestamping) {
    return [];
  }

  console.error(`[upstream_status] Re-timestamping incoming migrations...`);
  const renamedLogs: string[] = [];
  let baseDate = new Date();

  // Guarantee the new baseDate is strictly greater than the maxLocalTimestamp
  if (maxLocalTimestamp !== "00000000000000") {
    const y = parseInt(maxLocalTimestamp.slice(0, 4), 10);
    const m = parseInt(maxLocalTimestamp.slice(4, 6), 10) - 1; // 0-indexed
    const d = parseInt(maxLocalTimestamp.slice(6, 8), 10);
    const h = parseInt(maxLocalTimestamp.slice(8, 10), 10);
    const min = parseInt(maxLocalTimestamp.slice(10, 12), 10);
    const s = parseInt(maxLocalTimestamp.slice(12, 14), 10);
    const maxDate = new Date(Date.UTC(y, m, d, h, min, s));

    if (baseDate <= maxDate) {
      baseDate = new Date(maxDate.getTime() + 1000);
    }
  }

  for (let i = 0; i < incomingFiles.length; i++) {
    const oldFilename = incomingFiles[i];
    const oldMatch = oldFilename.match(timestampRegex);
    if (!oldMatch) continue;

    const oldTimestamp = oldMatch[1];

    const newDate = new Date(baseDate.getTime() + i * 1000);
    const newTimestamp = formatTimestamp(newDate);
    const newFilename = oldFilename.replace(oldTimestamp, newTimestamp);

    const oldPath = join(absMigrationsDir, oldFilename);
    const newPath = join(absMigrationsDir, newFilename);

    try {
      let content = readFileSync(oldPath, "utf-8");
      content = content.split(oldFilename).join(newFilename);
      content = content.split(oldTimestamp).join(newTimestamp);

      writeFileSync(newPath, content, "utf-8");
      unlinkSync(oldPath);

      await git(
        ["rm", "--cached", "-q", "--ignore-unmatch", "--", `${migrationsDir}/${oldFilename}`],
        projectRoot,
      );
      await git(["add", "--", `${migrationsDir}/${newFilename}`], projectRoot);

      renamedLogs.push(`Renamed ${oldFilename} -> ${newFilename}`);
    } catch (err) {
      console.error(`[upstream_status] Failed to re-timestamp file ${oldFilename}:`, err);
    }
  }

  return renamedLogs;
}

// ---------------------------------------------------------------------------
// upstream_status (init / status / start_merge)
// ---------------------------------------------------------------------------

const upstreamStatusSchema = {
  // Init params — only needed when setting up for the first time
  remote_url: z
    .string()
    .optional()
    .describe(
      "Git URL of the upstream repository. Adds the git remote if missing and records remote/branch. " +
        "Writes to the `upstream` section of .super-dev/config.json (shared, committable; other keys such as architecture, _comment, paths and verify are kept). " +
        "If a legacy .upstream/config.json exists without an `upstream` section in .super-dev/config.json, it is updated in place. " +
        "Existing policies/categories are only replaced when passed. " +
        "Per-path policy belongs in the config's `paths` array; edit .super-dev/config.json to add rules.",
    ),
  remote: z.string().optional().describe("Git remote name (default: upstream)"),
  branch: z
    .string()
    .optional()
    .describe("Upstream branch to track (default: main)"),
  policies: z
    .record(z.array(z.string()))
    .optional()
    .describe(
      "Legacy per-path policy map ({ always_ours, always_theirs, manual_review }: glob[]). Still honored for existing configs; " +
        "prefer the config's `paths` array: [{ path, policy: \"ours\" | \"theirs\" | \"manual-review\", why? }].",
    ),
  categories: z.record(z.array(z.string())).optional(),
  // Status params
  verbose: z.boolean().optional(),
  base: z
    .string()
    .optional()
    .describe(
      "Upstream commit last synced, overriding config `base` for this call. Use when upstream rewrote history and git merge-base no longer finds the previous sync.",
    ),
  // Merge params
  start_merge: z
    .boolean()
    .optional()
    .describe("Set to true to start a merge (on a new branch unless merge_branch is the current branch)"),
  merge_branch: z
    .string()
    .optional()
    .describe(
      "Branch to merge on. The current branch merges in place; a missing branch is created from HEAD; an existing non-current branch is an error. Default: a new upstream-merge-<timestamp> branch.",
    ),
  strategy: z
    .enum(["merge"])
    .optional()
    .describe("Merge strategy. Only 'merge' is supported (rebase was never implemented and was removed)."),
};

async function upstreamStatus(
  args: Record<string, unknown>,
  { projectRoot }: AppContext,
): Promise<ToolResult> {
  const {
    remote_url,
    remote: remoteArg,
    branch: branchArg,
    policies,
    categories,
    verbose,
    base: baseArg,
    start_merge,
    merge_branch,
  } = args as {
    remote_url?: string;
    remote?: string;
    branch?: string;
    policies?: Record<string, string[]>;
    categories?: Record<string, string[]>;
    verbose?: boolean;
    base?: string;
    start_merge?: boolean;
    merge_branch?: string;
  };

  if (remote_url) {
    return initUpstream(projectRoot, { remote_url, remoteArg, branchArg, policies, categories });
  }

  const entry = requireConfig(projectRoot);
  if ("error" in entry) return entry.error;
  const { config } = entry;

  if (baseArg !== undefined && !isSafeRefName(baseArg)) {
    return err(`base ${JSON.stringify(baseArg)} is not a valid commit or ref name.`);
  }

  if (start_merge) {
    return startMerge(projectRoot, config, { baseArg, merge_branch });
  }

  const { remote, branch } = config;
  const upstreamRef = upstreamRefOf(config);

  try {
    console.error(`[upstream_status] Fetching ${upstreamRef}...`);
    await git(["fetch", remote, branch], projectRoot, { timeout: 300_000 });

    const resolved = await resolveBase(config, projectRoot, baseArg);
    const range = `${resolved.sha}..${resolved.upstreamSha}`;

    const behind = parseInt((await git(["rev-list", "--count", range], projectRoot)) || "0", 10);
    const ahead = parseInt(
      (await git(["rev-list", "--count", `${resolved.upstreamSha}..HEAD`], projectRoot)) || "0",
      10,
    );

    let output = `## Upstream Status\n\n`;
    output += `Remote: ${upstreamRef} (${short(resolved.upstreamSha)})\n`;
    output += `Base: ${short(resolved.sha)} (${describeBaseSource(resolved.source)})\n`;
    output += `Commits behind: ${behind}\n`;
    output += `Commits ahead (not in upstream): ${ahead}\n`;

    if (behind === 0) {
      output += `\n✅ You are up to date with upstream.`;
    } else {
      const commits = await git(["log", "--oneline", "-50", range], projectRoot);
      output += `\n### Upstream Commits (newest first${behind > 50 ? ", first 50" : ""})\n\n`;
      output += commits
        .split("\n")
        .map((l) => `  ${l}`)
        .join("\n");

      if (verbose) {
        const diffStat = await git(["diff", "--stat", resolved.sha, resolved.upstreamSha], projectRoot);
        output += `\n\n### File Changes Summary\n\n`;
        output += diffStat;
      }

      if (
        resolved.source === "merge-base" &&
        !config.base &&
        behind > REWRITTEN_HISTORY_HINT_THRESHOLD
      ) {
        output +=
          `\n\n💡 ${behind} commits behind with no recorded base. If upstream rewrote its history, ` +
          `git merge-base finds a very old commit. Set "base" in ${entry.source} to the upstream commit ` +
          `that matches your last sync (or pass base for one call).`;
      }
    }

    const mergeState = loadMergeState(projectRoot);
    if (mergeState) {
      output += `\n\n### ⚠️ Active Merge in Progress\n`;
      output += `Branch: ${mergeState.branch}\n`;
      output += `Merging: ${mergeState.remote}/${mergeState.remoteBranch}\n`;
      output += `Conflicts: ${mergeState.conflicts.length} files\n\n`;
    }

    return ok(output);
  } catch (e: unknown) {
    return err(
      `Failed to check upstream status: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

async function initUpstream(
  projectRoot: string,
  opts: {
    remote_url: string;
    remoteArg?: string;
    branchArg?: string;
    policies?: Record<string, string[]>;
    categories?: Record<string, string[]>;
  },
): Promise<ToolResult> {
  const existing = loadConfigEntry(projectRoot);
  const remote = opts.remoteArg || existing?.config.remote || DEFAULT_REMOTE;
  const branch = opts.branchArg || existing?.config.branch || DEFAULT_BRANCH;

  if (!isSafeRefName(remote)) return err(`Invalid remote name: ${JSON.stringify(remote)}`);
  if (!isSafeRefName(branch)) return err(`Invalid branch name: ${JSON.stringify(branch)}`);
  if (opts.remote_url.startsWith("-")) return err(`Invalid remote_url: ${JSON.stringify(opts.remote_url)}`);

  try {
    const current = await runGit(["remote", "get-url", remote], projectRoot);
    const remoteExists = current.code === 0;
    if (!remoteExists) {
      await git(["remote", "add", remote, opts.remote_url], projectRoot);
    }
    const existingUrl = current.stdout.trim();

    const policiesPatch = opts.policies
      ? {
          always_ours: stringArray(opts.policies.always_ours),
          always_theirs: stringArray(opts.policies.always_theirs),
          manual_review: stringArray(opts.policies.manual_review),
        }
      : undefined;

    const patch: Partial<UpstreamConfig> = existing
      ? { remote, branch, policies: policiesPatch, categories: opts.categories }
      : {
          remote,
          branch,
          // New configs get the canonical `paths` array; legacy `policies` only when passed.
          paths: [],
          policies: policiesPatch,
          categories: opts.categories || {
            dependencies: ["package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"],
            ui_components: ["src/components/**"],
            infrastructure: ["*.config.*", "tsconfig.*", ".env*"],
          },
        };

    const written = saveConfig(projectRoot, patch);
    const writtenToPrimary =
      written === join(SUPER_DEV_DIR, SUPER_DEV_CONFIG_FILE) ||
      written === `${SUPER_DEV_DIR}/${SUPER_DEV_CONFIG_FILE}`;
    const legacyUpstreamPath = getLegacyConfigPath(projectRoot);
    const legacyZedPath = getLegacyZedConfigPath(projectRoot);
    const hasLegacyUpstream = existsSync(legacyUpstreamPath);
    const legacyZedConfig = loadSuperDevConfigFromPath(legacyZedPath);
    const hasLegacyZedUpstream = Boolean(legacyZedConfig && isRecord(legacyZedConfig.upstream));

    let output =
      `Upstream configured successfully!\n\n` +
      `Remote: ${remote} → ${remoteExists ? existingUrl : opts.remote_url}${remoteExists ? " (already existed)" : ""}\n` +
      `Branch: ${branch}\n` +
      `Config written to: ${written}${
        writtenToPrimary
          ? " (shared, committable — ephemeral files are ignored by .super-dev/.gitignore)"
          : ` (legacy — consider migrating under the "upstream" key in ${SUPER_DEV_DIR}/${SUPER_DEV_CONFIG_FILE})`
      }\n`;
    if (remoteExists && existingUrl !== opts.remote_url) {
      output += `\n⚠️ Remote ${remote} already points to ${existingUrl}, not ${opts.remote_url}. It was left unchanged.\n`;
    }
    if (writtenToPrimary && hasLegacyUpstream) {
      output += `\n⚠️ Legacy ${relative(projectRoot, legacyUpstreamPath)} also exists and is ignored because ${written} takes priority; remove it to avoid confusion.\n`;
    }
    if (hasLegacyZedUpstream) {
      output += `\n⚠️ Legacy ${relative(projectRoot, legacyZedPath)} also has an "upstream" key and is ignored because ${written} takes priority; remove it to avoid confusion.\n`;
    }
    output += `\nNext step: Run upstream_status (without remote_url) to fetch and check upstream status.`;
    return ok(output);
  } catch (e: unknown) {
    return err(
      `Failed to initialize upstream: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

/** Puts the repo back after a failed merge start. Best effort. */
async function rollbackMergeStart(
  projectRoot: string,
  previousBranch: string,
  mergeBranch: string,
  createdBranch: boolean,
): Promise<void> {
  await runGit(["reset", "--merge"], projectRoot);
  if (createdBranch) {
    await runGit(["checkout", previousBranch], projectRoot);
    await runGit(["branch", "-D", mergeBranch], projectRoot);
  }
}

async function startMerge(
  projectRoot: string,
  config: UpstreamConfig,
  opts: { baseArg?: string; merge_branch?: string },
): Promise<ToolResult> {
  const { remote, branch } = config;
  const upstreamRef = upstreamRefOf(config);

  const activeState = loadMergeState(projectRoot);
  if (activeState) {
    return err(
      `A merge is already in progress on ${activeState.branch}. Finish it with upstream_complete or cancel it with upstream_abort.`,
    );
  }

  try {
    // Untracked files never block: the merge refuses on its own if it would overwrite one.
    const dirty = await git(["status", "--porcelain", "--untracked-files=no"], projectRoot);
    if (dirty) {
      return err(
        `Working tree has uncommitted changes to tracked files. Commit or stash them first.\n\nDirty files:\n${dirty}`,
      );
    }

    console.error(`[upstream_status] Fetching latest from ${upstreamRef}...`);
    await git(["fetch", remote, branch], projectRoot, { timeout: 300_000 });

    const resolved = await resolveBase(config, projectRoot, opts.baseArg);
    const { upstreamSha } = resolved;

    if (resolved.sha === upstreamSha || (await isAncestor(upstreamSha, "HEAD", projectRoot))) {
      return ok(`✅ Already up to date with ${upstreamRef} (${short(upstreamSha)}). Nothing to merge.`);
    }

    const previousBranch = await git(["branch", "--show-current"], projectRoot);
    if (!previousBranch) {
      return err("HEAD is detached. Check out a branch before starting an upstream merge.");
    }

    let mergeBranch: string;
    let createdBranch: boolean;
    if (opts.merge_branch) {
      const check = await runGit(["check-ref-format", "--branch", opts.merge_branch], projectRoot);
      if (check.code !== 0 || opts.merge_branch.startsWith("-")) {
        return err(`merge_branch ${JSON.stringify(opts.merge_branch)} is not a valid branch name.`);
      }
      mergeBranch = opts.merge_branch;
      if (mergeBranch === previousBranch) {
        createdBranch = false;
      } else if (await revParseCommit(`refs/heads/${mergeBranch}`, projectRoot)) {
        return err(
          `Branch ${mergeBranch} already exists and is not checked out. Check it out first to merge in place, or pick a new name.`,
        );
      } else {
        createdBranch = true;
      }
    } else {
      const timestamp = new Date()
        .toISOString()
        .replace(/[T:]/g, "-")
        .replace(/\..+/, "");
      mergeBranch = `upstream-merge-${timestamp}`;
      createdBranch = true;
    }

    let baselineOutput: string | null = null;
    const baselineGates = toVerifyGates(config.baseline);
    if (baselineGates) {
      // Recorded before the gates run: a gate that commits or switches
      // branches would otherwise move the commit the baseline describes.
      const headBeforeBaseline = await git(["rev-parse", "HEAD"], projectRoot);
      console.error(`[upstream_status] Running ${baselineGates.length} baseline gate(s) on ${previousBranch}...`);
      const baseline = await runGates({
        gates: baselineGates,
        projectRoot,
        timeout: gateTimeout(config),
        phase: "baseline",
      });
      if (!baseline.allPassed) {
        return err(
          `Baseline gates failed on the pre-merge commit, so the merge was not started. Nothing was changed.\n\n${baseline.output}`,
        );
      }
      const headAfterBaseline = (await runGit(["rev-parse", "HEAD"], projectRoot)).stdout.trim();
      const branchAfterBaseline = (await runGit(["branch", "--show-current"], projectRoot)).stdout.trim();
      if (headAfterBaseline !== headBeforeBaseline || branchAfterBaseline !== previousBranch) {
        return err(
          `Baseline gates moved HEAD, so the merge was not started. ` +
            `Baseline gates must not commit or switch branches.\n\n` +
            `Before: ${previousBranch} at ${short(headBeforeBaseline)}\n` +
            `After: ${branchAfterBaseline || "(detached HEAD)"} at ${headAfterBaseline ? short(headAfterBaseline) : "(unknown)"}\n\n` +
            `Return to ${previousBranch} at ${short(headBeforeBaseline)} and try again.`,
        );
      }
      const dirtyAfterBaseline = await git(["status", "--porcelain", "--untracked-files=no"], projectRoot);
      if (dirtyAfterBaseline) {
        return err(
          `Baseline gates modified tracked files, so the merge was not started. ` +
            `Baseline gates must only write untracked or ignored files. Restore these files and try again:\n\n${dirtyAfterBaseline}`,
        );
      }
      baselineOutput =
        `Baseline gates passed on the pre-merge commit (${short(headBeforeBaseline)}).\n\n${baseline.output}`;
    }

    if (createdBranch) {
      console.error(`[upstream_status] Creating merge branch ${mergeBranch}...`);
      await git(["checkout", "-b", mergeBranch], projectRoot);
    }

    const explicitBase = resolved.source !== "merge-base";
    console.error(
      `[upstream_status] Merging ${upstreamRef} (${short(upstreamSha)}) with base ${short(resolved.sha)}...`,
    );

    let mergeResult: GitResult;
    if (explicitBase) {
      // Three-way merge against the recorded base, then mark it as an ordinary
      // in-progress merge so status, --abort and commit (two parents) all work.
      mergeResult = await runGit(
        ["merge-recursive", resolved.sha, "--", "HEAD", upstreamSha],
        projectRoot,
        { timeout: 300_000 },
      );
    } else {
      mergeResult = await runGit(
        ["merge", "--no-commit", "--no-ff", upstreamRef],
        projectRoot,
        { timeout: 300_000 },
      );
    }

    const conflicts = await listConflicts(projectRoot);
    const mergeFailed =
      explicitBase
        ? mergeResult.code !== 0 && !(mergeResult.code === 1 && conflicts.length > 0)
        : mergeResult.code !== 0 && conflicts.length === 0;
    if (mergeFailed) {
      await rollbackMergeStart(projectRoot, previousBranch, mergeBranch, createdBranch);
      return err(
        `Merge could not start (exit ${mergeResult.code}). Repository was restored to ${previousBranch}.\n\n` +
          (mergeResult.stderr || mergeResult.stdout).trim(),
      );
    }

    if (explicitBase) {
      try {
        writeFileSync(await getGitPath("MERGE_HEAD", projectRoot), `${upstreamSha}\n`);
        writeFileSync(await getGitPath("MERGE_MODE", projectRoot), "no-ff");
        writeFileSync(
          await getGitPath("MERGE_MSG", projectRoot),
          `Merge ${upstreamRef} (${short(upstreamSha)}) using base ${short(resolved.sha)}\n`,
        );
      } catch (e: unknown) {
        // Without MERGE_HEAD, `git merge --abort` would refuse to clear the
        // conflict stages merge-recursive left, so undo the start now.
        await rollbackMergeStart(projectRoot, previousBranch, mergeBranch, createdBranch);
        return err(
          `Could not record the merge in progress (${e instanceof Error ? e.message : String(e)}). Repository was restored to ${previousBranch}.`,
        );
      }
    }

    // Handle sync-time re-timestamping of upstream migrations
    let reTimestampLogs: string[] = [];
    try {
      reTimestampLogs = await handleReTimestampMigrations(projectRoot, config);
    } catch (e) {
      console.error("[upstream_status] Failed to re-timestamp migrations:", e);
    }

    const finalConflicts = await listConflicts(projectRoot);
    // --no-renames: a rename would otherwise list only its destination, so a
    // path policy could never restore the deleted source.
    const allChangedFiles = await gitPaths(["diff", "--name-only", "-z", "--no-renames", "HEAD"], projectRoot);

    const artifactGlobs = artifactPatterns(config);
    const mergeState: MergeState = {
      branch: mergeBranch,
      previousBranch,
      remote,
      remoteBranch: branch,
      startedAt: new Date().toISOString(),
      conflicts: finalConflicts,
      allChangedFiles,
      resolved: {},
      status: finalConflicts.length > 0 ? "in_progress" : "no_conflicts",
      upstreamSha,
      base: resolved.sha,
      baseSource: resolved.source,
      createdBranch,
      strategy: "merge",
      ...(artifactGlobs ? { artifactGlobs } : {}),
    };
    saveMergeState(projectRoot, mergeState);

    const policyFiles = allChangedFiles.filter((f) => {
      const p = getPolicyForFile(f, config);
      return p === "ours" || p === "theirs";
    });

    let output = `## Merge Started\n\n`;
    output += `Branch: ${mergeBranch}${createdBranch ? " (new)" : " (in place)"}\n`;
    output += `Strategy: merge\n`;
    output += `Upstream: ${upstreamRef} (${short(upstreamSha)})\n`;
    output += `Base: ${short(resolved.sha)} (${describeBaseSource(resolved.source)})\n`;
    output += `Previous branch: ${previousBranch}\n`;
    output += `Total files changed: ${allChangedFiles.length}\n`;
    output += `Conflicts: ${finalConflicts.length}\n`;
    output += `Files with an ours/theirs policy (conflicted or not): ${policyFiles.length}\n`;

    if (baselineOutput !== null) {
      output += `\n### Baseline\n\n${baselineOutput}`;
    }
    if (reTimestampLogs.length > 0) {
      output += `\n### 🕒 Re-timestamped Migrations\n\n`;
      for (const log of reTimestampLogs) {
        output += `  - ${log}\n`;
      }
    }

    if (finalConflicts.length > 0) {
      output += `\n### Conflicted Files\n\n`;
      for (const file of finalConflicts) {
        const category = categorizeFile(file, config.categories);
        const policy = getPolicyForFile(file, config);
        output += `  - ${file}`;
        if (category) output += ` [${category}]`;
        if (policy) output += ` (policy: ${policy})`;
        output += `\n`;
      }
      output += `\n\nUse upstream_categorize_changes for a full breakdown.`;
    } else {
      output += `\n✅ No conflicts.`;
    }
    if (policyFiles.length > 0) {
      output += `\nRun upstream_resolve_batch with strategy ours and theirs to apply path policies to every changed file, including ones that did not conflict.`;
    }
    output += `\nThen run upstream_verify and upstream_complete.`;

    return ok(output);
  } catch (e: unknown) {
    return err(
      `Failed to start merge: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// upstream_categorize_changes
// ---------------------------------------------------------------------------

const upstreamCategorizeChangesSchema = {
  include_diff_stats: z.boolean().optional().default(false),
};

async function upstreamCategorizeChanges(
  args: Record<string, unknown>,
  { projectRoot }: AppContext,
): Promise<ToolResult> {
  const { include_diff_stats } = args as { include_diff_stats?: boolean };

  const state = loadMergeState(projectRoot);
  if (!state) {
    return err("No active merge. Call upstream_status with start_merge first.");
  }

  const entry = requireConfig(projectRoot);
  if ("error" in entry) return entry.error;
  const { config } = entry;

  const { allChangedFiles, conflicts } = state;
  const conflictSet = new Set(conflicts);

  interface ChangeEntry {
    file: string;
    match: PolicyMatch | null;
    isConflicted: boolean;
    diffStat?: string;
  }

  // One numstat call for all files (much faster than per-file)
  const diffStatsMap = new Map<string, string>();
  if (include_diff_stats && allChangedFiles.length > 0) {
    try {
      const upstream = state.upstreamSha ?? `${state.remote}/${state.remoteBranch}`;
      const raw = await runGit(["diff", "--numstat", "--no-renames", "-z", "HEAD", upstream], projectRoot);
      for (const record of raw.stdout.split("\0")) {
        const [added, deleted, ...rest] = record.split("\t");
        const file = rest.join("\t");
        if (file) {
          diffStatsMap.set(file, added === "-" ? "binary" : `+${added} -${deleted}`);
        }
      }
    } catch (e) {
      console.error(`[upstream_categorize_changes] Warning: Could not get diff stats: ${e}`);
    }
  }

  const grouped: Record<string, ChangeEntry[]> = {};
  const uncategorized: ChangeEntry[] = [];
  let autoResolvable = 0;
  let needManual = 0;

  for (const file of allChangedFiles) {
    const category = categorizeFile(file, config.categories);
    const match = getPolicyMatch(file, config);
    const isConflicted = conflictSet.has(file);

    const changeEntry: ChangeEntry = { file, match, isConflicted };
    if (include_diff_stats) {
      changeEntry.diffStat = diffStatsMap.get(file) || "(no changes)";
    }

    if (category) {
      if (!grouped[category]) grouped[category] = [];
      grouped[category].push(changeEntry);
    } else {
      uncategorized.push(changeEntry);
    }

    if (match && match.policy !== "manual" && !state.resolved[file]) autoResolvable++;
    if (match?.policy === "manual") needManual++;
  }

  const renderTable = (entries: ChangeEntry[]) => {
    let table = include_diff_stats
      ? `| File | Policy | Conflicted | Diff |\n|------|--------|------------|------|\n`
      : `| File | Policy | Conflicted |\n|------|--------|------------|\n`;
    for (const { file, match, isConflicted, diffStat } of entries) {
      const policy = match ? match.policy : "-";
      table += `| ${file} | ${policy} | ${isConflicted ? "⚠️ YES" : "No"} |`;
      table += include_diff_stats ? ` ${diffStat} |\n` : `\n`;
    }
    const reasons = entries.filter((e) => e.match?.policy === "manual" && e.match.why);
    if (reasons.length > 0) {
      table += `\nManual review notes:\n`;
      const seen = new Set<string>();
      for (const { match } of reasons) {
        if (!match || seen.has(match.pattern)) continue;
        seen.add(match.pattern);
        table += `  - ${match.pattern}: ${match.why}\n`;
      }
    }
    return table + `\n`;
  };

  let output = `## Upstream Changes Report\n\n`;
  output += `- Total files changed: ${allChangedFiles.length}\n`;
  output += `- Conflicted: ${conflicts.length}\n`;
  output += `- Auto-resolvable (ours/theirs policy, not yet resolved): ${autoResolvable}\n`;
  output += `- Need manual review (policy): ${needManual}\n\n`;

  for (const [category, files] of Object.entries(grouped)) {
    output += `## Category: ${category} (${files.length} files)\n\n`;
    output += renderTable(files);
  }

  if (uncategorized.length > 0) {
    output += `## Uncategorized (${uncategorized.length} files)\n\n`;
    output += renderTable(uncategorized);
  }

  return ok(output);
}

// ---------------------------------------------------------------------------
// Resolution
// ---------------------------------------------------------------------------

type SideAction = "restored" | "removed";

/**
 * Makes a file match one side of the merge. "ours" is the HEAD version and
 * "theirs" is the upstream commit's version; a file missing on that side is
 * removed. Works for conflicted and non-conflicted files alike.
 */
async function applySide(
  file: string,
  side: "ours" | "theirs",
  state: MergeState,
  projectRoot: string,
): Promise<SideAction> {
  const ref = side === "ours" ? "HEAD" : state.upstreamSha ?? `${state.remote}/${state.remoteBranch}`;
  const exists = (await runGit(["cat-file", "-e", `${ref}:${file}`], projectRoot)).code === 0;
  if (exists) {
    await git(["checkout", ref, "--", file], projectRoot);
    return "restored";
  }
  await git(["rm", "-f", "-q", "--ignore-unmatch", "--", file], projectRoot);
  return "removed";
}

function isInsideRoot(projectRoot: string, file: string): boolean {
  const abs = resolve(projectRoot, file);
  const rel = relative(resolve(projectRoot), abs);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

const upstreamResolveFileSchema = {
  file: z.string().describe("Path to the file, relative to the project root"),
  strategy: z
    .enum(["ours", "theirs", "manual"])
    .describe(
      "ours = the version on HEAD, theirs = the upstream version (a file missing on that side is removed), manual = your content",
    ),
  manual_content: z
    .string()
    .optional()
    .describe("Content to write if strategy is 'manual'. If omitted, you must use 'edits' or have already manually modified the file."),
  edits: z
    .array(
      z.object({
        old_text: z.string().describe("Exact text to find"),
        new_text: z.string().describe("Text to replace it with"),
      })
    )
    .optional()
    .describe("List of find-and-replace edits to apply if strategy is 'manual'"),
};

async function upstreamResolveFile(
  args: Record<string, unknown>,
  { projectRoot }: AppContext,
): Promise<ToolResult> {
  const { file, strategy, manual_content, edits } = args as {
    file: string;
    strategy: "ours" | "theirs" | "manual";
    manual_content?: string;
    edits?: Array<{ old_text: string; new_text: string }>;
  };

  const state = loadMergeState(projectRoot);
  if (!state) {
    return err("No active merge. Call upstream_status with start_merge first.");
  }
  if (!isInsideRoot(projectRoot, file)) {
    return err(`File ${file} is outside the project root.`);
  }

  try {
    let action = "";
    if (strategy === "ours" || strategy === "theirs") {
      action = await applySide(file, strategy, state, projectRoot);
    } else {
      const filePath = join(projectRoot, file);

      if (manual_content !== undefined) {
        mkdirSync(dirname(filePath), { recursive: true });
        writeFileSync(filePath, manual_content);
      } else if (edits && edits.length > 0) {
        if (!existsSync(filePath)) {
          return err(`File ${file} does not exist to apply edits to.`);
        }
        let content = readFileSync(filePath, "utf-8");
        for (const edit of edits) {
          if (!content.includes(edit.old_text)) {
            return err(`Could not find old_text in ${file}:\n${edit.old_text}`);
          }
          content = content.replace(edit.old_text, edit.new_text);
        }
        writeFileSync(filePath, content);
      }
      // Otherwise the file was edited (or deleted) with other tools; stage what is there.
      await git(["add", "-A", "--", file], projectRoot);
      action = "staged";
    }

    state.resolved[file] = true as const;
    saveMergeState(projectRoot, state);

    const remaining = state.conflicts.filter((f) => !state.resolved[f]).length;
    return ok(
      `✅ Resolved: ${file} (strategy: ${strategy}, ${action})\n\nRemaining unresolved conflicts: ${remaining}`,
    );
  } catch (e: unknown) {
    return err(
      `Failed to resolve ${file}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

const upstreamResolveBatchSchema = {
  strategy: z
    .enum(["ours", "theirs"])
    .describe("ours = HEAD version, theirs = upstream version; files missing on that side are removed"),
  files: z
    .array(z.string())
    .optional()
    .describe(
      "Specific files. If omitted (and no category), applies to every changed file, conflicted or not, whose path policy matches the strategy.",
    ),
  category: z
    .string()
    .optional()
    .describe("Resolve every unresolved conflict in this category. Files that merged cleanly are left alone; name them in `files` to override them."),
};

async function upstreamResolveBatch(
  args: Record<string, unknown>,
  { projectRoot }: AppContext,
): Promise<ToolResult> {
  const { strategy, files, category } = args as {
    strategy: "ours" | "theirs";
    files?: string[];
    category?: string;
  };

  const state = loadMergeState(projectRoot);
  if (!state) {
    return err("No active merge. Call upstream_status with start_merge first.");
  }

  const entry = requireConfig(projectRoot);
  if ("error" in entry) return entry.error;
  const { config } = entry;

  let targetFiles: string[];
  if (files && files.length > 0) {
    targetFiles = files;
  } else if (category) {
    // Conflicts only: a category is broad (e.g. every package.json), so taking
    // one side for it must not overwrite files that already merged cleanly.
    targetFiles = state.conflicts.filter(
      (f) => categorizeFile(f, config.categories) === category && !state.resolved[f],
    );
  } else {
    targetFiles = state.allChangedFiles.filter(
      (f) => getPolicyForFile(f, config) === strategy && !state.resolved[f],
    );
  }

  if (targetFiles.length === 0) {
    return ok("No files matched the criteria for batch resolution.");
  }

  const applied: string[] = [];
  const errors: string[] = [];

  for (const file of targetFiles) {
    if (!isInsideRoot(projectRoot, file)) {
      errors.push(`${file}: outside the project root`);
      continue;
    }
    try {
      const action = await applySide(file, strategy, state, projectRoot);
      state.resolved[file] = true as const;
      applied.push(`${file} (${action})`);
    } catch (e: unknown) {
      errors.push(`${file}: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  saveMergeState(projectRoot, state);

  const remaining = state.conflicts.filter((f) => !state.resolved[f]).length;
  let output = `## Batch Resolution Complete\n\n`;
  output += `Strategy: ${strategy}\n`;
  output += `Files resolved: ${applied.length}\n`;
  output += `Remaining unresolved conflicts: ${remaining}\n`;

  if (applied.length > 0) {
    output += `\n### Files\n\n`;
    for (const line of applied) {
      output += `  - ${line}\n`;
    }
  }

  if (errors.length > 0) {
    output += `\n### Errors\n\n`;
    for (const e of errors) {
      output += `  - ${e}\n`;
    }
  }

  return ok(output);
}

// ---------------------------------------------------------------------------
// upstream_diff_file
// ---------------------------------------------------------------------------

const upstreamDiffFileSchema = {
  file: z.string(),
  context_lines: z.number().int().min(0).optional().default(5),
};

async function upstreamDiffFile(
  args: Record<string, unknown>,
  { projectRoot }: AppContext,
): Promise<ToolResult> {
  const { file, context_lines } = args as {
    file: string;
    context_lines?: number;
  };

  const state = loadMergeState(projectRoot);
  const entry = requireConfig(projectRoot);
  if ("error" in entry) return entry.error;
  const { config } = entry;

  try {
    let diff: string;
    const isConflicted = Boolean(state && state.conflicts.includes(file));

    if (isConflicted) {
      diff = await git(["diff", "--", file], projectRoot);
    } else {
      let base = state?.base;
      let upstream = state?.upstreamSha;
      if (!base || !upstream) {
        const resolved = await resolveBase(config, projectRoot);
        base = resolved.sha;
        upstream = resolved.upstreamSha;
      }
      diff = await git(
        ["diff", `-U${context_lines ?? 5}`, base, upstream, "--", file],
        projectRoot,
      );
    }

    if (!diff) {
      return ok(`No differences found for ${file}`);
    }

    const lines = diff.split("\n");
    if (lines.length > 500) {
      diff =
        lines.slice(0, 500).join("\n") +
        `\n\n... (truncated, ${lines.length - 500} more lines)`;
    }

    return ok(
      `## Diff: ${file}${isConflicted ? " (CONFLICTED)" : " (upstream changes since base)"}\n\n\`\`\`diff\n${diff}\n\`\`\``,
    );
  } catch (e: unknown) {
    return err(
      `Failed to get diff for ${file}: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

// ---------------------------------------------------------------------------
// upstream_verify
// ---------------------------------------------------------------------------

interface VerifyGate {
  command: string;
  expect_empty?: boolean;
  expect_output?: string;
}

function toVerifyGates(entries: UpstreamVerifyCommand[] | undefined): VerifyGate[] | null {
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const gates: VerifyGate[] = [];
  for (const e of entries) {
    if (typeof e === "string") gates.push({ command: e });
    else if (isRecord(e) && typeof e.command === "string") gates.push(e);
  }
  return gates.length > 0 ? gates : null;
}

function defaultVerifyCommands(projectRoot: string): string[] {
  if (existsSync(join(projectRoot, "pnpm-lock.yaml"))) return ["pnpm typecheck", "pnpm lint"];
  if (existsSync(join(projectRoot, "yarn.lock"))) return ["yarn typecheck", "yarn lint"];
  return ["npm run typecheck", "npm run lint"];
}

function headLines(text: string, max: number): string {
  const lines = text.split("\n");
  return lines.length > max
    ? lines.slice(0, max).join("\n") + `\n... (${lines.length - max} more lines)`
    : text;
}

function tailLines(text: string, max: number): string {
  const lines = text.split("\n");
  return lines.length > max
    ? `... (${lines.length - max} earlier lines)\n` + lines.slice(-max).join("\n")
    : text;
}

const execAsync = promisify(exec);

type GatePhase = "baseline" | "verify";

/**
 * Runs gates in order from the project root and formats their results.
 * Gates see SUPER_DEV_UPSTREAM_PHASE so one script can serve both phases.
 */
async function runGates(opts: {
  gates: VerifyGate[];
  projectRoot: string;
  timeout: number;
  phase: GatePhase;
}): Promise<{ output: string; allPassed: boolean }> {
  const { gates, projectRoot, timeout, phase } = opts;
  const env = { ...process.env, SUPER_DEV_UPSTREAM_PHASE: phase };
  let output = "";
  let allPassed = true;

  for (const gate of gates) {
    output += `### \`${gate.command}\`\n\n`;
    let stdout = "";
    let stderr = "";
    let failure: string | null = null;
    try {
      // Commands are shell strings by design: they come from the caller or the project's committed config.
      const result = await execAsync(gate.command, {
        cwd: projectRoot,
        env,
        maxBuffer: GIT_MAX_BUFFER,
        timeout,
      });
      stdout = String(result.stdout);
      stderr = String(result.stderr);
      if (gate.expect_empty && stdout.trim()) {
        failure = "expected empty output";
      } else if (gate.expect_output && !`${stdout}\n${stderr}`.includes(gate.expect_output)) {
        failure = `expected output to contain ${JSON.stringify(gate.expect_output)}`;
      }
    } catch (e: unknown) {
      const execErr = e as {
        stderr?: string | Buffer;
        stdout?: string | Buffer;
        code?: number | string;
        killed?: boolean;
        signal?: string;
      };
      stdout = String(execErr.stdout || "");
      stderr = String(execErr.stderr || "");
      failure = execErr.killed
        ? `timed out after ${timeout}ms`
        : `exit code: ${execErr.code ?? execErr.signal ?? "unknown"}`;
    }

    if (failure) {
      allPassed = false;
      const combined = `${stdout}\n${stderr}`.trim();
      output += `❌ FAILED (${failure})\n\n`;
      if (combined) {
        output += `\`\`\`\n${tailLines(combined, 200)}\n\`\`\`\n\n`;
      }
    } else {
      output += `✅ PASSED\n\n`;
      if (stdout.trim()) {
        output += `\`\`\`\n${headLines(stdout.trim(), 200)}\n\`\`\`\n\n`;
      }
    }
  }

  return { output, allPassed };
}

function gateTimeout(config: UpstreamConfig | null): number {
  return typeof config?.verify_timeout_ms === "number" && config.verify_timeout_ms > 0
    ? config.verify_timeout_ms
    : DEFAULT_VERIFY_TIMEOUT_MS;
}

// ---------------------------------------------------------------------------
// Diff artifacts (config `artifacts`)
// ---------------------------------------------------------------------------

const ARTIFACT_SKIP_DIRS = new Set([".git", "node_modules"]);

/** The config's artifact globs, normalised; null when the key is absent or unusable. */
function artifactPatterns(config: UpstreamConfig | null): string[] | null {
  const raw = config?.artifacts;
  if (raw === undefined || validateArtifacts(raw)) return null;
  const patterns = typeof raw === "string" ? [raw] : raw;
  return patterns.map(normalizeArtifactGlob);
}

/**
 * The artifact globs the approval gate enforces: those snapshotted into merge
 * state by start_merge plus any in the live config. Removing, breaking or
 * failing to parse the live config mid-merge therefore never drops the gate,
 * and a live `artifacts` value that is present but invalid is an error rather
 * than an empty gate.
 */
function gateArtifactPatterns(
  projectRoot: string,
  state: MergeState | null,
): { patterns: string[] } | { error: ToolResult } {
  const config = loadConfig(projectRoot);
  if (config?.artifacts !== undefined) {
    const problem = validateArtifacts(config.artifacts);
    if (problem) {
      return {
        error: err(
          `Invalid upstream config: ${problem}\n\nThe diff artifact gate cannot tell which files to check, so nothing was done. Fix "artifacts" and try again.`,
        ),
      };
    }
  }
  const patterns = new Set([...(state?.artifactGlobs ?? []), ...(artifactPatterns(config) ?? [])]);
  return { patterns: [...patterns] };
}

/** The path segments of a glob before the first one containing a wildcard. */
function staticGlobPrefix(pattern: string): string {
  const segments = pattern.split("/");
  const fixed: string[] = [];
  for (const segment of segments.slice(0, -1)) {
    if (/[*?[]/.test(segment)) break;
    fixed.push(segment);
  }
  return fixed.filter((s) => s !== "" && s !== ".").join("/");
}

/**
 * Regular files under the project root matching any artifact glob, as sorted
 * relative paths with forward slashes. Symlinks are never followed.
 */
function listArtifacts(projectRoot: string, patterns: string[]): string[] {
  const found = new Set<string>();

  const walk = (relDir: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(join(projectRoot, relDir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!ARTIFACT_SKIP_DIRS.has(entry.name)) walk(rel);
      } else if (entry.isFile() && patterns.some((p) => matchesGlob(rel, p))) {
        found.add(rel);
      }
    }
  };

  for (const prefix of new Set(patterns.map(staticGlobPrefix))) {
    if (prefix && !isInsideRoot(projectRoot, prefix)) continue;
    // A symlinked prefix directory could point outside the root; skip it.
    if (prefix && hasSymlinkSegment(projectRoot, prefix)) continue;
    walk(prefix);
  }
  return [...found].sort();
}

function hasSymlinkSegment(projectRoot: string, relPath: string): boolean {
  let current = projectRoot;
  for (const segment of relPath.split("/")) {
    current = join(current, segment);
    try {
      if (lstatSync(current).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

function hashFile(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

/** Accepts the relative path or the absolute path upstream_verify printed. */
function toArtifactKey(projectRoot: string, path: string): string {
  const rel = isAbsolute(path) ? relative(resolve(projectRoot), path) : path;
  return rel.split(sep).join("/").replace(/^\.\//, "");
}

interface ArtifactStatus {
  path: string;
  absolutePath: string;
  hash: string;
  approved: boolean;
}

function artifactStatuses(
  projectRoot: string,
  patterns: string[],
  approvals: Record<string, string> | undefined,
): ArtifactStatus[] {
  return listArtifacts(projectRoot, patterns).map((path) => {
    const absolutePath = join(resolve(projectRoot), path);
    const hash = hashFile(absolutePath);
    return { path, absolutePath, hash, approved: approvals?.[path] === hash };
  });
}

const upstreamVerifySchema = {
  commands: z
    .array(z.string())
    .optional()
    .describe(
      "Shell commands to run. Defaults to config `verify`, else typecheck and lint for the detected package manager.",
    ),
  fix: z
    .boolean()
    .optional()
    .default(false)
    .describe("If true, append ' -- --fix' to lint commands"),
  deps_installed: z
    .boolean()
    .optional()
    .describe("Set to true if you have already run npm/pnpm install manually after dependency changes"),
};

async function upstreamVerify(
  args: Record<string, unknown>,
  { projectRoot }: AppContext,
): Promise<ToolResult> {
  const { commands, fix, deps_installed } = args as {
    commands?: string[];
    fix?: boolean;
    deps_installed?: boolean;
  };

  const state = loadMergeState(projectRoot);
  const config = loadConfig(projectRoot);

  let gates: VerifyGate[] =
    (commands && commands.length > 0 ? commands.map((command) => ({ command })) : null) ??
    toVerifyGates(config?.verify) ??
    defaultVerifyCommands(projectRoot).map((command) => ({ command }));

  if (fix) {
    gates = gates.map((g) => (g.command.includes("lint") ? { ...g, command: `${g.command} -- --fix` } : g));
  }

  const timeout = gateTimeout(config);

  let output = `## Verification Results\n\n`;
  let allPassed = true;

  if (state) {
    const dependencyFiles = ["package.json", "package-lock.json", "pnpm-lock.yaml", "yarn.lock", "pnpm-workspace.yaml"];
    const hasDependencyChanges = state.allChangedFiles.some((f) =>
      dependencyFiles.some((df) => f.endsWith(df)),
    );

    if (hasDependencyChanges && !deps_installed) {
      let installCmd = "npm install";
      if (existsSync(join(projectRoot, "pnpm-lock.yaml"))) {
        installCmd = "pnpm install";
      } else if (existsSync(join(projectRoot, "yarn.lock"))) {
        installCmd = "yarn install";
      }

      output += `⚠️ **Dependency changes detected in the merge!**\n`;
      output += `Dependencies are out of date. Do not continue until you run the \`terminal\` tool with the command \`${installCmd}\` to install them.\n`;
      output += `Once installed, run \`upstream_verify\` again with the parameter \`deps_installed: true\` to bypass this warning and run the actual verifications.\n\n`;
      return ok(output);
    }
  }

  const gatePatterns = gateArtifactPatterns(projectRoot, state);
  if ("error" in gatePatterns) return gatePatterns.error;
  const patterns = gatePatterns.patterns.length > 0 ? gatePatterns.patterns : null;

  const result = await runGates({ gates, projectRoot, timeout, phase: "verify" });
  output += result.output;
  allPassed = result.allPassed;
  const artifacts = patterns ? artifactStatuses(projectRoot, patterns, state?.approvedArtifacts) : [];
  const unapproved = artifacts.filter((a) => !a.approved);
  if (patterns) {
    output += `### Visual differences

`;
    if (artifacts.length === 0) {
      output += `No visual differences found (nothing matches ${patterns.map((p) => `\`${p}\``).join(", ")}).\n\n`;
    } else {
      for (const artifact of artifacts) {
        output += `  - ${artifact.absolutePath} (${artifact.approved ? "approved" : "NOT approved"})\n`;
      }
      output += `\n`;
    }
  }

  output += `---\n\n`;
  if (unapproved.length > 0) {
    output +=
      `${allPassed ? "⚠️ Gates passed, but" : "❌ Some checks failed, and"} ${unapproved.length} visual difference(s) are regressions until the user approves them. ` +
      `Show every listed artifact to the user and ask them to approve each one. ` +
      `upstream_complete refuses to commit until each is passed in \`approve_artifacts\` after the user approved it.`;
  } else {
    output += allPassed ? "✅ All checks passed!" : "❌ Some checks failed.";
  }

  return ok(output);
}

// ---------------------------------------------------------------------------
// upstream_complete / upstream_abort
// ---------------------------------------------------------------------------

const upstreamCompleteSchema = {
  message: z
    .string()
    .optional()
    .describe(
      "Commit message. Defaults to 'chore: merge upstream {remote}/{branch}'",
    ),
  merge_to: z
    .string()
    .optional()
    .describe(
      "Optional branch to merge the result into afterwards. Without it, the merge is committed on the merge branch and nothing else changes.",
    ),
  cleanup: z
    .boolean()
    .optional()
    .default(true)
    .describe("With merge_to: delete the merge branch afterwards, if the tool created it"),
  approve_artifacts: z
    .array(z.string())
    .optional()
    .describe(
      "Diff artifact paths (as listed by upstream_verify) that the user has explicitly approved after seeing them. Never approve on the user's behalf.",
    ),
};

/**
 * Records the user's approvals, then returns the error to hand back while any
 * current diff artifact lacks an approval matching its content, or else the
 * approved artifacts. Artifacts are scanned now, not taken from upstream_verify.
 */
function checkArtifactApprovals(
  projectRoot: string,
  state: MergeState,
  approve: string[] | undefined,
): { error: ToolResult } | { approved: ArtifactStatus[] } {
  const gatePatterns = gateArtifactPatterns(projectRoot, state);
  if ("error" in gatePatterns) return gatePatterns;
  const { patterns } = gatePatterns;
  if (patterns.length === 0) return { approved: [] };

  const current = artifactStatuses(projectRoot, patterns, state.approvedArtifacts);
  const byPath = new Map(current.map((a) => [a.path, a]));
  const requested = (approve ?? []).map((p) => ({ given: p, key: toArtifactKey(projectRoot, p) }));
  const unknown = requested.filter((r) => !byPath.has(r.key));
  if (unknown.length > 0) {
    return {
      error: err(
        `Nothing was committed. These approve_artifacts entries are not current diff artifacts:\n\n` +
          unknown.map((r) => `  - ${r.given}`).join("\n") +
          `\n\nRun upstream_verify to list the current artifacts.`,
      ),
    };
  }

  if (requested.length > 0) {
    const approvals = { ...(state.approvedArtifacts ?? {}) };
    for (const r of requested) {
      const artifact = byPath.get(r.key);
      if (!artifact) continue;
      approvals[artifact.path] = artifact.hash;
      artifact.approved = true;
    }
    state.approvedArtifacts = approvals;
    saveMergeState(projectRoot, state);
  }

  const unapproved = current.filter((a) => !a.approved);
  if (unapproved.length > 0) {
    return {
      error: err(
        `Nothing was committed. ${unapproved.length} visual difference(s) are regressions until the user approves them:\n\n` +
          unapproved.map((a) => `  - ${a.absolutePath}`).join("\n") +
          `\n\nShow each one to the user and ask for approval. Pass only the ones the user explicitly approved in approve_artifacts. ` +
          `An artifact whose content changed since it was approved needs approving again.`,
      ),
    };
  }
  return { approved: current };
}

async function upstreamComplete(
  args: Record<string, unknown>,
  { projectRoot }: AppContext,
): Promise<ToolResult> {
  const { message, merge_to, cleanup, approve_artifacts } = args as {
    message?: string;
    merge_to?: string;
    cleanup?: boolean;
    approve_artifacts?: string[];
  };

  const state = loadMergeState(projectRoot);
  if (!state) {
    return err("No active merge. Call upstream_status with start_merge first.");
  }
  if (merge_to !== undefined && !isSafeRefName(merge_to)) {
    return err(`merge_to ${JSON.stringify(merge_to)} is not a valid branch name.`);
  }

  try {
    const unresolvedConflicts = await listConflicts(projectRoot);
    if (unresolvedConflicts.length > 0) {
      return err(
        `Cannot complete merge — ${unresolvedConflicts.length} unresolved conflict(s):\n\n` +
          unresolvedConflicts.map((f) => `  - ${f}`).join("\n") +
          `\n\nResolve all conflicts first with upstream_resolve_file or upstream_resolve_batch.`,
      );
    }

    const approvals = checkArtifactApprovals(projectRoot, state, approve_artifacts);
    if ("error" in approvals) return approvals.error;

    const commitMsg =
      message || `chore: merge upstream ${state.remote}/${state.remoteBranch}`;

    // Tracked files only: untracked files are never swept into the merge commit.
    await git(["add", "-u"], projectRoot);

    const mergeHeadExists = existsSync(await getGitPath("MERGE_HEAD", projectRoot));
    const commit = await runGit(["commit", "-m", commitMsg], projectRoot, { timeout: 600_000 });
    if (commit.code !== 0) {
      const out = `${commit.stdout}\n${commit.stderr}`.trim();
      const alreadyCommitted = !mergeHeadExists && /nothing (added )?to commit/.test(out);
      if (!alreadyCommitted) {
        return err(
          `git commit failed; the merge is still in progress. Fix the problem and run upstream_complete again.\n\n${out}`,
        );
      }
    }

    const [sha, ...parents] = (await git(["rev-list", "--parents", "-n", "1", "HEAD"], projectRoot)).split(" ");

    if (commit.code !== 0) {
      // Nothing was committed now. Success only if HEAD already is this merge;
      // otherwise the merge was aborted or reset outside the tool.
      const headIsThisMerge =
        parents.length > 1 && (state.upstreamSha === undefined || parents[1] === state.upstreamSha);
      if (!headIsThisMerge) {
        return err(
          `No merge is in progress in git and HEAD (${short(sha)}) is not a merge of ` +
            `${state.upstreamSha ? short(state.upstreamSha) : `${state.remote}/${state.remoteBranch}`}. ` +
            `The merge was probably aborted or reset outside the tool. Nothing was committed. ` +
            `Run upstream_abort to clear the tool state, then start the merge again.`,
        );
      }
    }
    removeMergeState(projectRoot);

    const mergeBranch = state.branch;
    let output =
      `## Merge Complete! 🎉\n\n` +
      `Commit: ${sha}\n` +
      `Parents: ${parents.join(" ")}\n` +
      `Message: ${commitMsg}\n` +
      `Branch: ${mergeBranch}\n` +
      `Files changed: ${state.allChangedFiles.length}\n`;
    if (approvals.approved.length > 0) {
      output +=
        `Approved visual differences:\n` +
        approvals.approved.map((a) => `  - ${a.path}\n`).join("");
    }

    if (!merge_to) {
      output += `\nCommitted on ${mergeBranch}. No other branch was touched; open a PR or merge it yourself.`;
      return ok(output);
    }

    await git(["checkout", merge_to], projectRoot);
    let mergeMethod = "fast-forward";
    const ff = await runGit(["merge", "--ff-only", mergeBranch], projectRoot);
    if (ff.code !== 0) {
      const merged = await runGit(["merge", "--no-edit", mergeBranch], projectRoot);
      if (merged.code !== 0) {
        return err(
          `Merge commit ${short(sha)} is on ${mergeBranch}, but merging it into ${merge_to} failed:\n\n${(merged.stderr || merged.stdout).trim()}`,
        );
      }
      mergeMethod = "merge commit";
    }
    output += `Merged into: ${merge_to} (${mergeMethod})\n`;

    if (cleanup && state.createdBranch !== false && mergeBranch !== merge_to) {
      const deleted = await runGit(["branch", "-d", mergeBranch], projectRoot);
      if (deleted.code === 0) output += `Branch ${mergeBranch} deleted.\n`;
    }

    return ok(output);
  } catch (e: unknown) {
    return err(
      `Failed to complete merge: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

const upstreamAbortSchema = {};

async function upstreamAbort(
  _args: Record<string, unknown>,
  { projectRoot }: AppContext,
): Promise<ToolResult> {
  const state = loadMergeState(projectRoot);

  try {
    const aborted = await runGit(["merge", "--abort"], projectRoot);

    let output = `Merge aborted.\n`;
    if (aborted.code !== 0 && state && (await listConflicts(projectRoot)).length > 0) {
      // Conflict stages without MERGE_HEAD (e.g. it was deleted by hand): the
      // tree was clean when the merge started, so resetting it is safe.
      await runGit(["reset", "--merge"], projectRoot);
      output = `Merge aborted (git had no MERGE_HEAD; cleared the conflicts with git reset --merge).\n`;
    } else if (aborted.code !== 0) {
      output = `No merge in progress in git (${aborted.stderr.trim() || "merge --abort failed"}). Cleaned up tool state.\n`;
    }

    if (state) {
      const createdBranch = state.createdBranch !== false;
      const current = (await runGit(["branch", "--show-current"], projectRoot)).stdout.trim();
      if (createdBranch && state.previousBranch && current !== state.previousBranch) {
        await runGit(["checkout", state.previousBranch], projectRoot);
      }
      output += `Returned to branch: ${state.previousBranch}\n`;
      if (createdBranch && state.branch && state.branch !== state.previousBranch) {
        const deleted = await runGit(["branch", "-D", state.branch], projectRoot);
        if (deleted.code === 0) output += `Deleted branch: ${state.branch}\n`;
      }
    } else {
      output += "State cleaned up.";
    }

    removeMergeState(projectRoot);
    return ok(output);
  } catch (e: unknown) {
    return err(
      `Error during abort: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

export const upstreamTools: ToolDef[] = [
  {
    name: "upstream_status",
    description:
      "Check how many commits behind upstream you are since the last sync (git merge-base, or the recorded `base` when upstream rewrote history), and list pending upstream commits. Pass remote_url to initialize config. Pass start_merge to begin a merge; it first runs the config `baseline` gates on the pre-merge commit and starts nothing if they fail.",
    schema: upstreamStatusSchema,
    handler: upstreamStatus,
  },
  {
    name: "upstream_categorize_changes",
    description:
      "Show all changed files grouped by category with conflict status, applicable path policies and their reasons.",
    schema: upstreamCategorizeChangesSchema,
    handler: upstreamCategorizeChanges,
  },
  {
    name: "upstream_resolve_file",
    description:
      "Resolve a single file using ours (HEAD version) / theirs (upstream version) / manual strategy.",
    schema: upstreamResolveFileSchema,
    handler: upstreamResolveFile,
  },
  {
    name: "upstream_resolve_batch",
    description:
      "Apply ours/theirs to many files at once by path policy, category, or explicit list. Path-policy mode covers non-conflicted files too, so upstream-added files under an `ours` path are removed; category mode touches only conflicts.",
    schema: upstreamResolveBatchSchema,
    handler: upstreamResolveBatch,
  },
  {
    name: "upstream_diff_file",
    description: "Show conflict markers for a conflicted file, or upstream's changes to a file since the merge base.",
    schema: upstreamDiffFileSchema,
    handler: upstreamDiffFile,
  },
  {
    name: "upstream_verify",
    description:
      "Run verification gates (config `verify`, or typecheck and lint) to validate the merge result, then list the diff artifacts matching config `artifacts` with their approval status.",
    schema: upstreamVerifySchema,
    handler: upstreamVerify,
  },
  {
    name: "upstream_complete",
    description:
      "Commit the merge (tracked files only) on the merge branch. Refuses while any diff artifact matching config `artifacts` lacks the user's approval (approve_artifacts). Only merges into another branch when merge_to is passed.",
    schema: upstreamCompleteSchema,
    handler: upstreamComplete,
  },
  {
    name: "upstream_abort",
    description:
      "Abort the in-progress merge; if the tool created the merge branch, return to the previous branch and delete it.",
    schema: upstreamAbortSchema,
    handler: upstreamAbort,
  },
];

export {
  matchesGlob,
  loadConfig,
  saveConfig,
  normalizeConfig,
  validateConfig,
  getEffectivePolicies,
  getPolicyForFile,
  resolveBase,
  loadMergeState,
  saveMergeState,
  removeMergeState,
  clearMergeState,
  getSuperDevMergeStatePath,
  getLegacyMergeStatePath,
};
