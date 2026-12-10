import { execFile, spawn, spawnSync } from "child_process";
import { createHash } from "crypto";
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  unlinkSync,
  readdirSync,
  lstatSync,
  mkdtempSync,
  rmSync,
  type Dirent,
} from "fs";
import { tmpdir } from "os";
import { join, dirname, relative, resolve, isAbsolute, sep } from "path";
import {
  CommandResult,
  GateStream,
  UpstreamConfig,
  UpstreamPolicies,
  UpstreamPathRule,
  UpstreamVerifyCommand,
  UpstreamTempFix,
  UpstreamTempFixRemoveWhen,
  TempFixAssessment,
  TempFixVerdict,
  MergeState,
  cmdOk,
  cmdErr,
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
  if (config.tempFixes !== undefined) {
    const problem = validateTempFixes(config.tempFixes);
    if (problem) return problem;
  }
  if (config.verifyTempFixes !== undefined && typeof config.verifyTempFixes !== "boolean") {
    return `"verifyTempFixes" must be true or false`;
  }
  return null;
}

const TEMP_FIX_ID_RE = /^[a-z0-9][a-z0-9._-]*$/i;

/** Returns a human-readable problem with a `tempFixes` value, or null when it is usable. */
function validateTempFixes(value: unknown): string | null {
  if (!Array.isArray(value)) return `"tempFixes" must be an array`;
  const seen = new Set<string>();
  for (const entry of value) {
    if (!isRecord(entry)) {
      return `every "tempFixes" entry must be an object; got ${JSON.stringify(entry)}`;
    }
    const id = entry.id;
    if (typeof id !== "string" || !TEMP_FIX_ID_RE.test(id)) {
      return `every "tempFixes" entry needs an "id" of letters, digits, ".", "_" or "-" (starting with a letter or digit); got ${JSON.stringify(id)}`;
    }
    if (seen.has(id)) return `"tempFixes" has a duplicate id: ${JSON.stringify(id)}`;
    seen.add(id);
    if (typeof entry.reason !== "string" || entry.reason.trim() === "") {
      return `"tempFixes" entry ${JSON.stringify(id)} needs a non-empty string "reason"`;
    }
    const commits = entry.commits;
    if (
      !Array.isArray(commits) ||
      commits.length === 0 ||
      !commits.every((c) => typeof c === "string" && isSafeRefName(c))
    ) {
      return `"tempFixes" entry ${JSON.stringify(id)} needs a non-empty "commits" array of commit SHAs; got ${JSON.stringify(commits)}`;
    }
    if (entry.testCommand !== undefined && typeof entry.testCommand !== "string") {
      return `"tempFixes" entry ${JSON.stringify(id)} has a non-string "testCommand"`;
    }
    if (entry.removeWhen !== undefined) {
      const rw = entry.removeWhen;
      if (!isRecord(rw)) {
        return `"tempFixes" entry ${JSON.stringify(id)} has a "removeWhen" that is not an object`;
      }
      if (
        rw.upstreamCommit !== undefined &&
        (typeof rw.upstreamCommit !== "string" || !isSafeRefName(rw.upstreamCommit))
      ) {
        return `"tempFixes" entry ${JSON.stringify(id)} has an invalid "removeWhen.upstreamCommit": ${JSON.stringify(rw.upstreamCommit)}`;
      }
      if (rw.pr !== undefined && !(typeof rw.pr === "number" && Number.isInteger(rw.pr) && rw.pr > 0)) {
        return `"tempFixes" entry ${JSON.stringify(id)} has a "removeWhen.pr" that is not a positive integer: ${JSON.stringify(rw.pr)}`;
      }
      for (const key of ["issue", "version", "note"] as const) {
        if (rw[key] !== undefined && typeof rw[key] !== "string") {
          return `"tempFixes" entry ${JSON.stringify(id)} has a non-string "removeWhen.${key}"`;
        }
      }
    }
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
function requireConfig(projectRoot: string): ConfigEntry | { error: CommandResult } {
  const entry = loadConfigEntry(projectRoot);
  if (!entry) {
    return {
      error: cmdErr(
        `No upstream config found. Run \`super-dev upstream status --remote-url <url>\` to configure your upstream remote, or commit a ${SUPER_DEV_DIR}/${SUPER_DEV_CONFIG_FILE} with an "upstream" section.`,
        "CONFIG_NOT_FOUND",
      ),
    };
  }
  const problem = validateConfig(entry.config);
  if (problem) {
    return {
      error: cmdErr(`Invalid upstream config in ${entry.source}: ${problem}`, "INVALID_CONFIG"),
    };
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
  opts: { timeout?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<GitResult> {
  const MAX_ATTEMPTS = 3;
  for (let attempt = 1; ; attempt++) {
    const result = await new Promise<GitResult>((done) => {
      execFile(
        "git",
        ["-c", "core.quotepath=off", ...args],
        {
          cwd: projectRoot,
          maxBuffer: GIT_MAX_BUFFER,
          timeout: opts.timeout ?? 60_000,
          env: opts.env ? { ...process.env, ...opts.env } : undefined,
        },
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

/** Like runGit, but writes `input` to the child's stdin. Never throws. */
async function runGitWithInput(
  args: string[],
  projectRoot: string,
  input: string,
  opts: { timeout?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<GitResult> {
  return new Promise<GitResult>((done) => {
    const child = execFile(
      "git",
      ["-c", "core.quotepath=off", ...args],
      {
        cwd: projectRoot,
        maxBuffer: GIT_MAX_BUFFER,
        timeout: opts.timeout ?? 60_000,
        env: opts.env ? { ...process.env, ...opts.env } : undefined,
      },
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
    // A child that exits before reading all input raises EPIPE; the exit callback reports it.
    child.stdin?.on("error", () => {});
    child.stdin?.end(input);
  });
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

  console.error(`[super-dev upstream] Re-timestamping incoming migrations...`);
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
      console.error(`[super-dev upstream] Failed to re-timestamp file ${oldFilename}:`, err);
    }
  }

  return renamedLogs;
}

// ---------------------------------------------------------------------------
// upstream status (init / status / --start-merge)
// ---------------------------------------------------------------------------

export async function upstreamStatus(
  args: {
    remote?: string;
    branch?: string;
    remote_url?: string;
    base?: string;
    verbose?: boolean;
    start_merge?: boolean;
    merge_branch?: string;
    policies?: UpstreamPolicies;
    categories?: Record<string, string[]>;
    verify_temp?: boolean;
  },
  ctx: { projectRoot: string; stream?: GateStream },
): Promise<CommandResult> {
  const { projectRoot, stream } = ctx;
  const {
    verify_temp,
    remote_url,
    remote: remoteArg,
    branch: branchArg,
    policies,
    categories,
    verbose,
    base: baseArg,
    start_merge,
    merge_branch,
  } = args;

  if (remote_url) {
    return initUpstream(projectRoot, { remote_url, remoteArg, branchArg, policies, categories });
  }

  const entry = requireConfig(projectRoot);
  if ("error" in entry) return entry.error;
  const { config } = entry;

  if (baseArg !== undefined && !isSafeRefName(baseArg)) {
    return cmdErr(
      `base ${JSON.stringify(baseArg)} is not a valid commit or ref name.`,
      "INVALID_ARGUMENT",
    );
  }

  if (start_merge) {
    return startMerge(projectRoot, config, { baseArg, merge_branch, stream });
  }

  const { remote, branch } = config;
  const upstreamRef = upstreamRefOf(config);

  try {
    console.error(`[super-dev upstream status] Fetching ${upstreamRef}...`);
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

    let commitLines: string[] = [];
    if (behind === 0) {
      output += `\n✅ You are up to date with upstream.`;
    } else {
      const commits = await git(["log", "--oneline", "-50", range], projectRoot);
      commitLines = commits ? commits.split("\n").filter(Boolean) : [];
      output += `\n### Upstream Commits (newest first${behind > 50 ? ", first 50" : ""})\n\n`;
      output += commitLines.map((l) => `  ${l}`).join("\n");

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
          `that matches your last sync (or pass --base for one call).`;
      }
    }

    let tempFixes: TempFixAssessment[] = [];
    let tempFixesError: string | null = null;
    const registered = tempFixesOf(config);
    if (registered.length > 0) {
      try {
        tempFixes = await assessTempFixes(
          config,
          projectRoot,
          { base: resolved.sha, upstreamSha: resolved.upstreamSha },
          { runTests: verify_temp === true, timeout: gateTimeout(config), stream },
        );
        output += `\n\n` + formatTempFixSection(tempFixes, {
          testsRequested: verify_temp === true,
          fixes: registered,
        });
      } catch (e: unknown) {
        tempFixesError = e instanceof Error ? e.message : String(e);
        output += `\n\n### Temporary Fixes\n\n⚠️ Could not assess temporary fixes: ${tempFixesError}\n`;
      }
    }

    const mergeState = loadMergeState(projectRoot);
    if (mergeState) {
      output += `\n\n### ⚠️ Active Merge in Progress\n`;
      output += `Branch: ${mergeState.branch}\n`;
      output += `Merging: ${mergeState.remote}/${mergeState.remoteBranch}\n`;
      output += `Conflicts: ${mergeState.conflicts.length} files\n\n`;
    }

    return cmdOk(output, {
      mode: "status",
      remote,
      branch,
      upstreamSha: resolved.upstreamSha,
      behind,
      ahead,
      base: resolved.sha,
      baseSource: resolved.source,
      commits: commitLines,
      tempFixes,
      tempFixesError,
      activeMerge: mergeState
        ? {
            branch: mergeState.branch,
            remote: mergeState.remote,
            remoteBranch: mergeState.remoteBranch,
            conflictCount: mergeState.conflicts.length,
          }
        : null,
    });
  } catch (e: unknown) {
    return cmdErr(
      `Failed to check upstream status: ${e instanceof Error ? e.message : String(e)}`,
      "GIT_ERROR",
    );
  }
}

async function initUpstream(
  projectRoot: string,
  opts: {
    remote_url: string;
    remoteArg?: string;
    branchArg?: string;
    policies?: UpstreamPolicies;
    categories?: Record<string, string[]>;
  },
): Promise<CommandResult> {
  const existing = loadConfigEntry(projectRoot);
  const remote = opts.remoteArg || existing?.config.remote || DEFAULT_REMOTE;
  const branch = opts.branchArg || existing?.config.branch || DEFAULT_BRANCH;

  if (!isSafeRefName(remote)) {
    return cmdErr(`Invalid remote name: ${JSON.stringify(remote)}`, "INVALID_ARGUMENT");
  }
  if (!isSafeRefName(branch)) {
    return cmdErr(`Invalid branch name: ${JSON.stringify(branch)}`, "INVALID_ARGUMENT");
  }
  if (opts.remote_url.startsWith("-")) {
    return cmdErr(`Invalid remote_url: ${JSON.stringify(opts.remote_url)}`, "INVALID_ARGUMENT");
  }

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
    output += `\nNext step: Run \`super-dev upstream status\` (without --remote-url) to fetch and check upstream status.`;
    return cmdOk(output, {
      mode: "init",
      remote,
      branch,
      remoteUrl: remoteExists ? existingUrl : opts.remote_url,
      remoteExisted: remoteExists,
      configPath: written,
    });
  } catch (e: unknown) {
    return cmdErr(
      `Failed to initialize upstream: ${e instanceof Error ? e.message : String(e)}`,
      "GIT_ERROR",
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
  opts: { baseArg?: string; merge_branch?: string; stream?: GateStream },
): Promise<CommandResult> {
  const { remote, branch } = config;
  const upstreamRef = upstreamRefOf(config);

  const activeState = loadMergeState(projectRoot);
  if (activeState) {
    return cmdErr(
      `A merge is already in progress on ${activeState.branch}. Finish it with \`super-dev upstream complete\` or cancel it with \`super-dev upstream abort\`.`,
      "MERGE_IN_PROGRESS",
    );
  }

  try {
    // Untracked files never block: the merge refuses on its own if it would overwrite one.
    const dirty = await git(["status", "--porcelain", "--untracked-files=no"], projectRoot);
    if (dirty) {
      return cmdErr(
        `Working tree has uncommitted changes to tracked files. Commit or stash them first.\n\nDirty files:\n${dirty}`,
        "DIRTY_WORKING_TREE",
      );
    }

    console.error(`[super-dev upstream status] Fetching latest from ${upstreamRef}...`);
    await git(["fetch", remote, branch], projectRoot, { timeout: 300_000 });

    const resolved = await resolveBase(config, projectRoot, opts.baseArg);
    const { upstreamSha } = resolved;

    if (resolved.sha === upstreamSha || (await isAncestor(upstreamSha, "HEAD", projectRoot))) {
      return cmdOk(
        `✅ Already up to date with ${upstreamRef} (${short(upstreamSha)}). Nothing to merge.`,
        {
          mode: "start_merge",
          upToDate: true,
          remote,
          branch,
          upstreamSha,
          base: resolved.sha,
          baseSource: resolved.source,
        },
      );
    }

    const previousBranch = await git(["branch", "--show-current"], projectRoot);
    if (!previousBranch) {
      return cmdErr(
        "HEAD is detached. Check out a branch before starting an upstream merge.",
        "DETACHED_HEAD",
      );
    }

    let mergeBranch: string;
    let createdBranch: boolean;
    if (opts.merge_branch) {
      const check = await runGit(["check-ref-format", "--branch", opts.merge_branch], projectRoot);
      if (check.code !== 0 || opts.merge_branch.startsWith("-")) {
        return cmdErr(
          `merge_branch ${JSON.stringify(opts.merge_branch)} is not a valid branch name.`,
          "INVALID_ARGUMENT",
        );
      }
      mergeBranch = opts.merge_branch;
      if (mergeBranch === previousBranch) {
        createdBranch = false;
      } else if (await revParseCommit(`refs/heads/${mergeBranch}`, projectRoot)) {
        return cmdErr(
          `Branch ${mergeBranch} already exists and is not checked out. Check it out first to merge in place, or pick a new name.`,
          "BRANCH_EXISTS",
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
      console.error(
        `[super-dev upstream status] Running ${baselineGates.length} baseline gate(s) on ${previousBranch}...`,
      );
      const baseline = await runGates({
        gates: baselineGates,
        projectRoot,
        timeout: gateTimeout(config),
        phase: "baseline",
        stream: opts.stream,
      });
      if (!baseline.allPassed) {
        return {
          ...cmdErr(
            `Baseline gates failed on the pre-merge commit, so the merge was not started. Nothing was changed.\n\n${baseline.output}`,
            "GATE_FAILED",
          ),
          data: {
            allPassed: false,
            gates: baseline.results,
          },
        };
      }
      const headAfterBaseline = (await runGit(["rev-parse", "HEAD"], projectRoot)).stdout.trim();
      const branchAfterBaseline = (await runGit(["branch", "--show-current"], projectRoot)).stdout.trim();
      if (headAfterBaseline !== headBeforeBaseline || branchAfterBaseline !== previousBranch) {
        return cmdErr(
          `Baseline gates moved HEAD, so the merge was not started. ` +
            `Baseline gates must not commit or switch branches.\n\n` +
            `Before: ${previousBranch} at ${short(headBeforeBaseline)}\n` +
            `After: ${branchAfterBaseline || "(detached HEAD)"} at ${headAfterBaseline ? short(headAfterBaseline) : "(unknown)"}\n\n` +
            `Return to ${previousBranch} at ${short(headBeforeBaseline)} and try again.`,
          "GATE_FAILED",
        );
      }
      const dirtyAfterBaseline = await git(["status", "--porcelain", "--untracked-files=no"], projectRoot);
      if (dirtyAfterBaseline) {
        return cmdErr(
          `Baseline gates modified tracked files, so the merge was not started. ` +
            `Baseline gates must only write untracked or ignored files. Restore these files and try again:\n\n${dirtyAfterBaseline}`,
          "GATE_FAILED",
        );
      }
      baselineOutput =
        `Baseline gates passed on the pre-merge commit (${short(headBeforeBaseline)}).\n\n${baseline.output}`;
    }

    if (createdBranch) {
      console.error(`[super-dev upstream status] Creating merge branch ${mergeBranch}...`);
      await git(["checkout", "-b", mergeBranch], projectRoot);
    }

    const explicitBase = resolved.source !== "merge-base";
    console.error(
      `[super-dev upstream status] Merging ${upstreamRef} (${short(upstreamSha)}) with base ${short(resolved.sha)}...`,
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
      return cmdErr(
        `Merge could not start (exit ${mergeResult.code}). Repository was restored to ${previousBranch}.\n\n` +
          (mergeResult.stderr || mergeResult.stdout).trim(),
        "GIT_ERROR",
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
        return cmdErr(
          `Could not record the merge in progress (${e instanceof Error ? e.message : String(e)}). Repository was restored to ${previousBranch}.`,
          "GIT_ERROR",
        );
      }
    }

    // Handle sync-time re-timestamping of upstream migrations
    let reTimestampLogs: string[] = [];
    try {
      reTimestampLogs = await handleReTimestampMigrations(projectRoot, config);
    } catch (e) {
      console.error("[super-dev upstream status] Failed to re-timestamp migrations:", e);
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
      output += `\n\nUse \`super-dev upstream categorize\` for a full breakdown.`;
    } else {
      output += `\n✅ No conflicts.`;
    }
    if (policyFiles.length > 0) {
      output += `\nRun \`super-dev upstream resolve-batch --strategy ours\` and \`--strategy theirs\` to apply path policies to every changed file, including ones that did not conflict.`;
    }
    output += `\nThen run \`super-dev upstream verify\` and \`super-dev upstream complete\`.`;

    return cmdOk(output, {
      mode: "start_merge",
      upToDate: false,
      branch: mergeBranch,
      createdBranch,
      previousBranch,
      remote,
      remoteBranch: branch,
      upstreamSha,
      base: resolved.sha,
      baseSource: resolved.source,
      totalFiles: allChangedFiles.length,
      conflicts: finalConflicts,
      conflictCount: finalConflicts.length,
      policyFilesCount: policyFiles.length,
      reTimestampedMigrations: reTimestampLogs,
    });
  } catch (e: unknown) {
    return cmdErr(
      `Failed to start merge: ${e instanceof Error ? e.message : String(e)}`,
      "GIT_ERROR",
    );
  }
}

// ---------------------------------------------------------------------------
// upstream categorize
// ---------------------------------------------------------------------------

export async function upstreamCategorize(
  args: { include_diff_stats?: boolean },
  { projectRoot }: { projectRoot: string },
): Promise<CommandResult> {
  const { include_diff_stats = false } = args;

  const state = loadMergeState(projectRoot);
  if (!state) {
    return cmdErr(
      "No active merge. Run `super-dev upstream status --start-merge` first.",
      "NO_MERGE_IN_PROGRESS",
    );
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
      console.error(`[super-dev upstream categorize] Warning: Could not get diff stats: ${e}`);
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

  const serializeEntry = (e: ChangeEntry) => ({
    file: e.file,
    policy: e.match?.policy ?? null,
    pattern: e.match?.pattern ?? null,
    why: e.match?.why ?? null,
    conflicted: e.isConflicted,
    ...(include_diff_stats ? { diffStat: e.diffStat } : {}),
  });

  const categoriesData: Record<string, ReturnType<typeof serializeEntry>[]> = {};
  for (const [category, files] of Object.entries(grouped)) {
    categoriesData[category] = files.map(serializeEntry);
  }
  if (uncategorized.length > 0) {
    categoriesData.uncategorized = uncategorized.map(serializeEntry);
  }

  return cmdOk(output, {
    totalFiles: allChangedFiles.length,
    conflictCount: conflicts.length,
    autoResolvable,
    needManual,
    categories: categoriesData,
  });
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

export async function upstreamResolve(
  args: {
    file: string;
    strategy: "ours" | "theirs" | "manual";
    manual_content?: string;
    edits?: Array<{ old_text: string; new_text: string }>;
  },
  { projectRoot }: { projectRoot: string },
): Promise<CommandResult> {
  const { file, strategy, manual_content, edits } = args;

  const state = loadMergeState(projectRoot);
  if (!state) {
    return cmdErr(
      "No active merge. Run `super-dev upstream status --start-merge` first.",
      "NO_MERGE_IN_PROGRESS",
    );
  }
  if (!isInsideRoot(projectRoot, file)) {
    return cmdErr(`File ${file} is outside the project root.`, "INVALID_ARGUMENT");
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
          return cmdErr(`File ${file} does not exist to apply edits to.`, "FILE_NOT_FOUND");
        }
        let content = readFileSync(filePath, "utf-8");
        for (const edit of edits) {
          if (!content.includes(edit.old_text)) {
            return cmdErr(`Could not find old_text in ${file}:\n${edit.old_text}`, "EDIT_NOT_FOUND");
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
    return cmdOk(
      `✅ Resolved: ${file} (strategy: ${strategy}, ${action})\n\nRemaining unresolved conflicts: ${remaining}`,
      {
        file,
        strategy,
        action,
        remainingConflicts: remaining,
      },
    );
  } catch (e: unknown) {
    return cmdErr(
      `Failed to resolve ${file}: ${e instanceof Error ? e.message : String(e)}`,
      "GIT_ERROR",
    );
  }
}

export async function upstreamResolveBatch(
  args: {
    strategy: "ours" | "theirs";
    category?: string;
    files?: string[];
  },
  { projectRoot }: { projectRoot: string },
): Promise<CommandResult> {
  const { strategy, files, category } = args;

  const state = loadMergeState(projectRoot);
  if (!state) {
    return cmdErr(
      "No active merge. Run `super-dev upstream status --start-merge` first.",
      "NO_MERGE_IN_PROGRESS",
    );
  }

  const entry = requireConfig(projectRoot);
  if ("error" in entry) return entry.error;
  const { config } = entry;

  let mode: "files" | "category" | "policy";
  let targetFiles: string[];
  if (files && files.length > 0) {
    mode = "files";
    targetFiles = files;
  } else if (category) {
    mode = "category";
    // Conflicts only: a category is broad (e.g. every package.json), so taking
    // one side for it must not overwrite files that already merged cleanly.
    targetFiles = state.conflicts.filter(
      (f) => categorizeFile(f, config.categories) === category && !state.resolved[f],
    );
  } else {
    mode = "policy";
    targetFiles = state.allChangedFiles.filter(
      (f) => getPolicyForFile(f, config) === strategy && !state.resolved[f],
    );
  }

  if (targetFiles.length === 0) {
    const remaining = state.conflicts.filter((f) => !state.resolved[f]).length;
    return cmdOk("No files matched the criteria for batch resolution.", {
      strategy,
      mode,
      resolvedCount: 0,
      files: [],
      errors: [],
      remainingConflicts: remaining,
    });
  }

  const applied: string[] = [];
  const appliedFiles: string[] = [];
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
      appliedFiles.push(file);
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

  return cmdOk(output, {
    strategy,
    mode,
    resolvedCount: applied.length,
    files: appliedFiles,
    errors,
    remainingConflicts: remaining,
  });
}

// ---------------------------------------------------------------------------
// upstream diff
// ---------------------------------------------------------------------------

export async function upstreamDiff(
  args: { file: string; context_lines?: number },
  { projectRoot }: { projectRoot: string },
): Promise<CommandResult> {
  const { file, context_lines } = args;
  const contextLines = Math.max(0, Math.floor(context_lines ?? 5));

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
        ["diff", `-U${contextLines}`, base, upstream, "--", file],
        projectRoot,
      );
    }

    if (!diff) {
      return cmdOk(`No differences found for ${file}`, {
        file,
        conflicted: isConflicted,
        diff: "",
        truncated: false,
      });
    }

    const lines = diff.split("\n");
    let truncated = false;
    if (lines.length > 500) {
      truncated = true;
      diff =
        lines.slice(0, 500).join("\n") +
        `\n\n... (truncated, ${lines.length - 500} more lines)`;
    }

    return cmdOk(
      `## Diff: ${file}${isConflicted ? " (CONFLICTED)" : " (upstream changes since base)"}\n\n\`\`\`diff\n${diff}\n\`\`\``,
      {
        file,
        conflicted: isConflicted,
        diff,
        truncated,
      },
    );
  } catch (e: unknown) {
    return cmdErr(
      `Failed to get diff for ${file}: ${e instanceof Error ? e.message : String(e)}`,
      "GIT_ERROR",
    );
  }
}

// ---------------------------------------------------------------------------
// upstream verify
// ---------------------------------------------------------------------------

interface VerifyGate {
  command: string;
  expect_empty?: boolean;
  expect_output?: string;
}

interface GateRunResult {
  command: string;
  passed: boolean;
  failure?: string;
  durationMs: number;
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

interface ShellRun {
  stdout: string;
  stderr: string;
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  spawnError?: Error;
}

/**
 * Runs one shell command with a timeout (SIGTERM, then SIGKILL after 2s),
 * capturing output and optionally streaming it live. Never rejects.
 *
 * With `signal`, the command runs in its own process group (POSIX) and both
 * abort and timeout signal the whole group, so the command's own children
 * die too. The caller must handle SIGINT/SIGTERM and abort, because a
 * terminal Ctrl-C no longer reaches a detached group. Without `signal`, the
 * command stays in the CLI's group so Ctrl-C reaches it directly.
 */
function runShellCommand(
  command: string,
  opts: { cwd: string; env: NodeJS.ProcessEnv; timeout: number; stream?: GateStream; signal?: AbortSignal },
): Promise<ShellRun> {
  const { cwd, env, timeout, stream, signal } = opts;
  const ownGroup = signal !== undefined && process.platform !== "win32";
  return new Promise<ShellRun>((resolveRun) => {
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let timedOut = false;
    let settled = false;
    let killTimer: NodeJS.Timeout | undefined;

    // Commands are shell strings by design: they come from the caller or the project's committed config.
    const child = spawn(command, {
      cwd,
      env,
      shell: true,
      stdio: ["ignore", "pipe", "pipe"],
      detached: ownGroup,
    });

    const kill = (sig: NodeJS.Signals): void => {
      if (ownGroup && child.pid !== undefined) {
        try {
          process.kill(-child.pid, sig);
          return;
        } catch {
          // Group already gone; fall back to the direct child
        }
      }
      try {
        child.kill(sig);
      } catch {
        // Process may have already exited
      }
    };
    const onAbort = (): void => kill("SIGTERM");
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }

    const finish = (res: {
      code: number | null;
      signal: NodeJS.Signals | null;
      spawnError?: Error;
    }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      signal?.removeEventListener("abort", onAbort);
      resolveRun({
        stdout: Buffer.concat(stdoutChunks).toString("utf-8"),
        stderr: Buffer.concat(stderrChunks).toString("utf-8"),
        code: res.code,
        signal: res.signal,
        timedOut,
        spawnError: res.spawnError,
      });
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      kill("SIGTERM");
      killTimer = setTimeout(() => kill("SIGKILL"), 2000);
      killTimer.unref();
    }, timeout);

    child.stdout?.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stream) {
        stream.stdout.write(buf);
      }
      if (stdoutBytes < GIT_MAX_BUFFER) {
        const remaining = GIT_MAX_BUFFER - stdoutBytes;
        const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
        stdoutChunks.push(slice);
        stdoutBytes += slice.length;
      }
    });

    child.stderr?.on("data", (chunk: Buffer | string) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stream) {
        stream.stderr.write(buf);
      }
      if (stderrBytes < GIT_MAX_BUFFER) {
        const remaining = GIT_MAX_BUFFER - stderrBytes;
        const slice = buf.length > remaining ? buf.subarray(0, remaining) : buf;
        stderrChunks.push(slice);
        stderrBytes += slice.length;
      }
    });

    child.on("error", (spawnError) => {
      finish({ code: null, signal: null, spawnError });
    });

    child.on("close", (code, signal) => {
      finish({ code, signal });
    });
  });
}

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
  stream?: GateStream;
}): Promise<{ output: string; allPassed: boolean; results: GateRunResult[] }> {
  const { gates, projectRoot, timeout, phase, stream } = opts;
  const env = { ...process.env, SUPER_DEV_UPSTREAM_PHASE: phase };
  let output = "";
  let allPassed = true;
  const results: GateRunResult[] = [];

  for (const gate of gates) {
    output += `### \`${gate.command}\`\n\n`;
    if (stream) {
      stream.stderr.write(`\n▶ [${phase}] ${gate.command}\n`);
    }

    const startMs = Date.now();
    const run = await runShellCommand(gate.command, { cwd: projectRoot, env, timeout, stream });

    const durationMs = Date.now() - startMs;
    const { stdout, stderr } = run;
    let failure: string | null = null;

    if (run.timedOut) {
      failure = `timed out after ${timeout}ms`;
    } else if (run.spawnError) {
      failure = run.spawnError.message;
    } else if (run.code !== 0) {
      failure = `exit code: ${run.code ?? run.signal ?? "unknown"}`;
    } else if (gate.expect_empty && stdout.trim()) {
      failure = "expected empty output";
    } else if (gate.expect_output && !`${stdout}\n${stderr}`.includes(gate.expect_output)) {
      failure = `expected output to contain ${JSON.stringify(gate.expect_output)}`;
    }

    if (failure) {
      allPassed = false;
      results.push({ command: gate.command, passed: false, failure, durationMs });
      output += `❌ FAILED (${failure})\n\n`;
      if (!stream) {
        const combined = `${stdout}\n${stderr}`.trim();
        if (combined) {
          output += `\`\`\`\n${tailLines(combined, 200)}\n\`\`\`\n\n`;
        }
      }
    } else {
      results.push({ command: gate.command, passed: true, durationMs });
      if (stream) {
        output += `✅ PASSED (${(durationMs / 1000).toFixed(1)}s)\n\n`;
      } else {
        output += `✅ PASSED\n\n`;
        if (stdout.trim()) {
          output += `\`\`\`\n${headLines(stdout.trim(), 200)}\n\`\`\`\n\n`;
        }
      }
    }
  }

  return { output, allPassed, results };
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
 * state by --start-merge plus any in the live config. Removing, breaking or
 * failing to parse the live config mid-merge therefore never drops the gate,
 * and a live `artifacts` value that is present but invalid is an error rather
 * than an empty gate.
 */
function gateArtifactPatterns(
  projectRoot: string,
  state: MergeState | null,
): { patterns: string[] } | { error: CommandResult } {
  const config = loadConfig(projectRoot);
  if (config?.artifacts !== undefined) {
    const problem = validateArtifacts(config.artifacts);
    if (problem) {
      return {
        error: cmdErr(
          `Invalid upstream config: ${problem}\n\nThe diff artifact gate cannot tell which files to check, so nothing was done. Fix "artifacts" and try again.`,
          "INVALID_CONFIG",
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

/** Accepts the relative path or the absolute path `super-dev upstream verify` printed. */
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

export async function upstreamVerify(
  args: { commands?: string[]; fix?: boolean; deps_installed?: boolean; verify_temp?: boolean },
  ctx: { projectRoot: string; stream?: GateStream },
): Promise<CommandResult> {
  const { projectRoot, stream } = ctx;
  const { commands, fix = false, deps_installed, verify_temp } = args;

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
      output += `Dependencies are out of date. Run \`${installCmd}\` to install them first.\n`;
      output += `Once installed, run \`super-dev upstream verify --deps-installed\` to bypass this warning and run the actual verifications.\n\n`;
      return cmdOk(output, {
        allPassed: false,
        depsInstallRequired: true,
        installCommand: installCmd,
        gates: [],
        artifacts: [],
      });
    }
  }

  const gatePatterns = gateArtifactPatterns(projectRoot, state);
  if ("error" in gatePatterns) return gatePatterns.error;
  const patterns = gatePatterns.patterns.length > 0 ? gatePatterns.patterns : null;

  const result = await runGates({ gates, projectRoot, timeout, phase: "verify", stream });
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

  // Temp-fix verdicts are reported only; they never change allPassed.
  let tempFixes: TempFixAssessment[] = [];
  let tempFixesError: string | null = null;
  const registered = config ? tempFixesOf(config) : [];
  if (config && (verify_temp === true || config.verifyTempFixes === true)) {
    if (registered.length === 0) {
      output += `### Temporary Fixes\n\nNo temporary fixes registered.\n\n`;
    } else {
      try {
        let range: { base: string; upstreamSha: string };
        if (state?.base && state.upstreamSha) {
          range = { base: state.base, upstreamSha: state.upstreamSha };
        } else {
          const resolvedBase = await resolveBase(config, projectRoot);
          range = { base: resolvedBase.sha, upstreamSha: resolvedBase.upstreamSha };
        }
        tempFixes = await assessTempFixes(config, projectRoot, range, { runTests: true, timeout, stream });
        output += formatTempFixSection(tempFixes, { testsRequested: true, fixes: registered }) + `\n`;
      } catch (e: unknown) {
        tempFixesError = e instanceof Error ? e.message : String(e);
        output += `### Temporary Fixes\n\n⚠️ Could not assess temporary fixes: ${tempFixesError}\n\n`;
      }
    }
  }

  output += `---\n\n`;
  if (unapproved.length > 0) {
    output +=
      `${allPassed ? "⚠️ Gates passed, but" : "❌ Some checks failed, and"} ${unapproved.length} visual difference(s) are regressions until the user approves them. ` +
      `Show every listed artifact to the user and ask them to approve each one. ` +
      `\`super-dev upstream complete\` refuses to commit until each is passed via \`--approve-artifact\` after the user approved it.`;
  } else {
    output += allPassed ? "✅ All checks passed!" : "❌ Some checks failed.";
  }

  const data = {
    allPassed,
    gates: result.results,
    artifacts,
    tempFixes,
    tempFixesError,
  };

  if (!allPassed) {
    return {
      ...cmdErr(output, "GATE_FAILED"),
      data,
    };
  }

  return cmdOk(output, data);
}

// ---------------------------------------------------------------------------
// upstream complete / upstream abort
// ---------------------------------------------------------------------------

/**
 * Records the user's approvals, then returns the error to hand back while any
 * current diff artifact lacks an approval matching its content, or else the
 * approved artifacts. Artifacts are scanned now, not taken from `super-dev upstream verify`.
 */
function checkArtifactApprovals(
  projectRoot: string,
  state: MergeState,
  approve: string[] | undefined,
): { error: CommandResult } | { approved: ArtifactStatus[] } {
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
      error: cmdErr(
        `Nothing was committed. These --approve-artifact entries are not current diff artifacts:\n\n` +
          unknown.map((r) => `  - ${r.given}`).join("\n") +
          `\n\nRun \`super-dev upstream verify\` to list the current artifacts.`,
        "INVALID_ARGUMENT",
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
      error: cmdErr(
        `Nothing was committed. ${unapproved.length} visual difference(s) are regressions until the user approves them:\n\n` +
          unapproved.map((a) => `  - ${a.absolutePath}`).join("\n") +
          `\n\nShow each one to the user and ask for approval. Pass only the ones the user explicitly approved via \`--approve-artifact\`. ` +
          `An artifact whose content changed since it was approved needs approving again.`,
        "UNAPPROVED_ARTIFACTS",
      ),
    };
  }
  return { approved: current };
}

export async function upstreamComplete(
  args: {
    message?: string;
    merge_to?: string;
    cleanup?: boolean;
    approve_artifacts?: string[];
  },
  { projectRoot }: { projectRoot: string },
): Promise<CommandResult> {
  const { message, merge_to, cleanup = true, approve_artifacts } = args;

  const state = loadMergeState(projectRoot);
  if (!state) {
    return cmdErr(
      "No active merge. Run `super-dev upstream status --start-merge` first.",
      "NO_MERGE_IN_PROGRESS",
    );
  }
  if (merge_to !== undefined && !isSafeRefName(merge_to)) {
    return cmdErr(
      `--merge-to ${JSON.stringify(merge_to)} is not a valid branch name.`,
      "INVALID_ARGUMENT",
    );
  }

  try {
    const unresolvedConflicts = await listConflicts(projectRoot);
    if (unresolvedConflicts.length > 0) {
      return cmdErr(
        `Cannot complete merge — ${unresolvedConflicts.length} unresolved conflict(s):\n\n` +
          unresolvedConflicts.map((f) => `  - ${f}`).join("\n") +
          `\n\nResolve all conflicts first with \`super-dev upstream resolve\` or \`super-dev upstream resolve-batch\`.`,
        "UNRESOLVED_CONFLICTS",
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
        return cmdErr(
          `git commit failed; the merge is still in progress. Fix the problem and run \`super-dev upstream complete\` again.\n\n${out}`,
          "GIT_ERROR",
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
        return cmdErr(
          `No merge is in progress in git and HEAD (${short(sha)}) is not a merge of ` +
            `${state.upstreamSha ? short(state.upstreamSha) : `${state.remote}/${state.remoteBranch}`}. ` +
            `The merge was probably aborted or reset outside the tool. Nothing was committed. ` +
            `Run \`super-dev upstream abort\` to clear the tool state, then start the merge again.`,
          "GIT_ERROR",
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
      return cmdOk(output, {
        branch: mergeBranch,
        commitSha: sha,
        parents,
        message: commitMsg,
        filesChanged: state.allChangedFiles.length,
        approvedArtifacts: approvals.approved.map((a) => a.path),
        mergedTo: null,
        cleanedUp: false,
      });
    }

    await git(["checkout", merge_to], projectRoot);
    let mergeMethod = "fast-forward";
    const ff = await runGit(["merge", "--ff-only", mergeBranch], projectRoot);
    if (ff.code !== 0) {
      const merged = await runGit(["merge", "--no-edit", mergeBranch], projectRoot);
      if (merged.code !== 0) {
        return cmdErr(
          `Merge commit ${short(sha)} is on ${mergeBranch}, but merging it into ${merge_to} failed:\n\n${(merged.stderr || merged.stdout).trim()}`,
          "GIT_ERROR",
        );
      }
      mergeMethod = "merge commit";
    }
    output += `Merged into: ${merge_to} (${mergeMethod})\n`;

    let cleanedUp = false;
    if (cleanup && state.createdBranch !== false && mergeBranch !== merge_to) {
      const deleted = await runGit(["branch", "-d", mergeBranch], projectRoot);
      if (deleted.code === 0) {
        cleanedUp = true;
        output += `Branch ${mergeBranch} deleted.\n`;
      }
    }

    return cmdOk(output, {
      branch: mergeBranch,
      commitSha: sha,
      parents,
      message: commitMsg,
      filesChanged: state.allChangedFiles.length,
      approvedArtifacts: approvals.approved.map((a) => a.path),
      mergedTo: merge_to,
      mergeMethod,
      cleanedUp,
    });
  } catch (e: unknown) {
    return cmdErr(
      `Failed to complete merge: ${e instanceof Error ? e.message : String(e)}`,
      "GIT_ERROR",
    );
  }
}

export async function upstreamAbort(
  _args: Record<string, unknown>,
  { projectRoot }: { projectRoot: string },
): Promise<CommandResult> {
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

    let deletedBranch: string | null = null;
    if (state) {
      const createdBranch = state.createdBranch !== false;
      const current = (await runGit(["branch", "--show-current"], projectRoot)).stdout.trim();
      if (createdBranch && state.previousBranch && current !== state.previousBranch) {
        await runGit(["checkout", state.previousBranch], projectRoot);
      }
      output += `Returned to branch: ${state.previousBranch}\n`;
      if (createdBranch && state.branch && state.branch !== state.previousBranch) {
        const deleted = await runGit(["branch", "-D", state.branch], projectRoot);
        if (deleted.code === 0) {
          deletedBranch = state.branch;
          output += `Deleted branch: ${state.branch}\n`;
        }
      }
    } else {
      output += "State cleaned up.";
    }

    removeMergeState(projectRoot);
    return cmdOk(output, {
      previousBranch: state?.previousBranch ?? null,
      deletedBranch,
    });
  } catch (e: unknown) {
    return cmdErr(
      `Error during abort: ${e instanceof Error ? e.message : String(e)}`,
      "GIT_ERROR",
    );
  }
}

// ---------------------------------------------------------------------------
// Temporary fixes (config tempFixes)
// ---------------------------------------------------------------------------
//
// Registry-only tracking of local fixes to upstream code. These functions
// read and write the config file and nothing else: they never touch source
// files, never write markers, and never revert code.

interface TempFixFiles {
  files: string[];
  /** Stored commits that no longer resolve in this repository. */
  missing: string[];
}

/** Derives the files a fix touches from its commits. Never fails on a missing commit. */
async function tempFixFiles(commits: string[], projectRoot: string): Promise<TempFixFiles> {
  const files = new Set<string>();
  const missing: string[] = [];
  for (const sha of commits) {
    if (!isSafeRefName(sha) || !(await revParseCommit(sha, projectRoot))) {
      missing.push(sha);
      continue;
    }
    const result = await runGit(
      ["diff-tree", "--no-commit-id", "--name-only", "-r", "-z", "--root", sha],
      projectRoot,
    );
    if (result.code !== 0) {
      missing.push(sha);
      continue;
    }
    for (const file of result.stdout.split("\0").filter(Boolean)) files.add(file);
  }
  return { files: [...files].sort(), missing };
}

function tempFixesOf(config: UpstreamConfig): UpstreamTempFix[] {
  return Array.isArray(config.tempFixes) ? config.tempFixes : [];
}

function describeRemoveWhen(removeWhen: UpstreamTempFixRemoveWhen | undefined): string[] {
  if (!removeWhen) return [];
  const lines: string[] = [];
  if (removeWhen.upstreamCommit) lines.push(`upstream commit ${removeWhen.upstreamCommit}`);
  if (removeWhen.pr !== undefined) lines.push(`upstream PR #${removeWhen.pr}`);
  if (removeWhen.issue) lines.push(`issue ${removeWhen.issue}`);
  if (removeWhen.version) lines.push(`version ${removeWhen.version}`);
  if (removeWhen.note) lines.push(`note: ${removeWhen.note}`);
  return lines;
}

const NO_TEST_COMMAND_WARNING = "NO_TEST_COMMAND";

export async function upstreamTempAdd(
  args: {
    id: string;
    reason: string;
    commits: string[];
    upstream_commit?: string;
    pr?: number;
    issue?: string;
    version?: string;
    note?: string;
    test_command?: string;
  },
  ctx: { projectRoot: string },
): Promise<CommandResult> {
  const { projectRoot } = ctx;
  const id = typeof args.id === "string" ? args.id : "";
  if (!TEMP_FIX_ID_RE.test(id)) {
    return cmdErr(
      `Invalid temporary fix id ${JSON.stringify(id)}: use letters, digits, ".", "_" or "-", starting with a letter or digit.`,
      "INVALID_ARGUMENT",
      2,
    );
  }
  const reason = typeof args.reason === "string" ? args.reason.trim() : "";
  if (!reason) {
    return cmdErr("A non-empty --reason is required.", "INVALID_ARGUMENT", 2);
  }
  const commitRefs = Array.isArray(args.commits) ? args.commits : [];
  if (commitRefs.length === 0) {
    return cmdErr("At least one --commit <sha> is required.", "INVALID_ARGUMENT", 2);
  }
  for (const ref of commitRefs) {
    if (typeof ref !== "string" || !isSafeRefName(ref)) {
      return cmdErr(`Invalid commit ref: ${JSON.stringify(ref)}`, "INVALID_ARGUMENT", 2);
    }
  }
  if (args.upstream_commit !== undefined && !isSafeRefName(args.upstream_commit)) {
    return cmdErr(
      `Invalid --upstream-commit: ${JSON.stringify(args.upstream_commit)}`,
      "INVALID_ARGUMENT",
      2,
    );
  }
  if (args.pr !== undefined && !(Number.isInteger(args.pr) && args.pr > 0)) {
    return cmdErr(`--pr must be a positive integer, got ${JSON.stringify(args.pr)}`, "INVALID_ARGUMENT", 2);
  }
  const testCommand =
    typeof args.test_command === "string" && args.test_command.trim() !== ""
      ? args.test_command
      : undefined;

  const loaded = requireConfig(projectRoot);
  if ("error" in loaded) return loaded.error;
  const existing = tempFixesOf(loaded.config);
  if (existing.some((fix) => fix.id === id)) {
    return cmdErr(
      `A temporary fix with id "${id}" already exists. Run \`super-dev upstream temp remove ${id}\` first to replace it.`,
      "TEMP_FIX_EXISTS",
    );
  }

  const commits: string[] = [];
  for (const ref of commitRefs) {
    const sha = await revParseCommit(ref, projectRoot);
    if (!sha) {
      return cmdErr(`Commit not found: ${ref}`, "COMMIT_NOT_FOUND");
    }
    if (!commits.includes(sha)) commits.push(sha);
  }

  const removeWhen = withoutUndefined({
    upstreamCommit: args.upstream_commit,
    pr: args.pr,
    issue: args.issue || undefined,
    version: args.version || undefined,
    note: args.note || undefined,
  }) as UpstreamTempFixRemoveWhen;

  const tempFix: UpstreamTempFix = withoutUndefined({
    id,
    reason,
    commits,
    removeWhen: Object.keys(removeWhen).length > 0 ? removeWhen : undefined,
    testCommand,
    addedAt: new Date().toISOString(),
  }) as UpstreamTempFix;

  let written: string;
  try {
    written = saveConfig(projectRoot, { tempFixes: [...existing, tempFix] });
  } catch (e: unknown) {
    return cmdErr(
      `Failed to save upstream config: ${e instanceof Error ? e.message : String(e)}`,
      "CONFIG_WRITE_ERROR",
    );
  }

  let files: string[] = [];
  try {
    files = (await tempFixFiles(commits, projectRoot)).files;
  } catch {
    files = [];
  }

  const warnings: string[] = [];
  const lines = [
    `## Temporary fix registered: ${id}`,
    "",
    `Reason: ${reason}`,
    `Commits: ${commits.join(", ")}`,
    `Files (derived from the commits): ${files.length > 0 ? files.join(", ") : "none"}`,
  ];
  const conditions = describeRemoveWhen(tempFix.removeWhen);
  if (conditions.length > 0) lines.push(`Remove when: ${conditions.join("; ")}`);
  lines.push(`Test command: ${testCommand ?? "none"}`);
  lines.push(`Saved to ${written}. No source files were modified.`);

  if (!testCommand) {
    warnings.push(NO_TEST_COMMAND_WARNING);
    lines.push(
      "",
      "⚠️ No --test-command given. Without a regression test that reproduces the bug, `super-dev upstream status` can only report `needs-review`, `likely-obsolete`, or `unknown` for this fix, never a confident `still-needed`.",
      "To add one, re-register the fix:",
      `  super-dev upstream temp remove ${id}`,
      `  super-dev upstream temp add ${id} --reason <text> ${commits.map((c) => `--commit ${short(c)}`).join(" ")} --test-command "<cmd that exits 0 when the bug is absent>"`,
    );
  }

  return cmdOk(lines.join("\n"), { tempFix, files, warnings });
}

export async function upstreamTempList(
  _args: Record<string, unknown>,
  ctx: { projectRoot: string },
): Promise<CommandResult> {
  const { projectRoot } = ctx;
  const loaded = requireConfig(projectRoot);
  if ("error" in loaded) return loaded.error;
  const fixes = tempFixesOf(loaded.config);

  if (fixes.length === 0) {
    return cmdOk(
      "No temporary fixes registered. Use `super-dev upstream temp add <id> --reason <text> --commit <sha> --test-command <cmd>` to register one.",
      { tempFixes: [] },
    );
  }

  const listed: Array<UpstreamTempFix & { files: string[]; missingCommits: string[] }> = [];
  const lines = [`## Temporary fixes (${fixes.length})`];
  for (const fix of fixes) {
    let derived: TempFixFiles;
    try {
      derived = await tempFixFiles(fix.commits, projectRoot);
    } catch {
      derived = { files: [], missing: [...fix.commits] };
    }
    listed.push({ ...fix, files: derived.files, missingCommits: derived.missing });

    const shas = fix.commits
      .map((c) => (derived.missing.includes(c) ? `${short(c)} (missing)` : short(c)))
      .join(", ");
    lines.push("", `### ${fix.id}`, `Reason: ${fix.reason}`, `Commits: ${shas}`);
    lines.push(`Files: ${derived.files.length > 0 ? derived.files.join(", ") : "none"}`);
    const conditions = describeRemoveWhen(fix.removeWhen);
    if (conditions.length > 0) lines.push(`Remove when: ${conditions.join("; ")}`);
    lines.push(
      fix.testCommand
        ? `Test command: ${fix.testCommand}`
        : "Test command: none (add one with `temp remove` + `temp add --test-command` for a confident verdict)",
    );
    if (fix.addedAt) lines.push(`Added: ${fix.addedAt}`);
  }

  return cmdOk(lines.join("\n"), { tempFixes: listed });
}

export async function upstreamTempRemove(
  args: { id: string },
  ctx: { projectRoot: string },
): Promise<CommandResult> {
  const { projectRoot } = ctx;
  const loaded = requireConfig(projectRoot);
  if ("error" in loaded) return loaded.error;
  const fixes = tempFixesOf(loaded.config);
  const entry = fixes.find((fix) => fix.id === args.id);
  if (!entry) {
    return cmdErr(
      `No temporary fix with id "${args.id}". Run \`super-dev upstream temp list\` to see registered fixes.`,
      "TEMP_FIX_NOT_FOUND",
    );
  }

  let written: string;
  try {
    written = saveConfig(projectRoot, { tempFixes: fixes.filter((fix) => fix.id !== args.id) });
  } catch (e: unknown) {
    return cmdErr(
      `Failed to save upstream config: ${e instanceof Error ? e.message : String(e)}`,
      "CONFIG_WRITE_ERROR",
    );
  }

  return cmdOk(
    [
      `Removed temporary fix "${entry.id}" from the registry in ${written}.`,
      "",
      `Only the registry entry was removed. The code in the fix commits (${entry.commits.map(short).join(", ")}) was NOT reverted. If upstream now fixes the bug, revert or edit that code yourself.`,
    ].join("\n"),
    { removed: entry },
  );
}

// ---------------------------------------------------------------------------
// Temporary fix detection (upstream status / upstream verify)
// ---------------------------------------------------------------------------
//
// Reports a verdict per registered fix. Read-only for the project: the
// optional regression test runs only in a throwaway git worktree, and no code
// path here removes a registry entry or reverts code in the project.

type TempFixTest = TempFixAssessment["test"];

const EXACT_PATCH_SKIP_DETAIL =
  "exact patch already upstream; reverting the fix would also remove upstream's identical change, so the test cannot isolate it";

const CONTAINED_SKIP_DETAIL =
  "upstream already contains every change the fix makes; reverting the fix would also remove upstream's identical lines, so the test cannot isolate it";

const PARTIAL_SKIP_DETAIL =
  "upstream already contains part of the fix; reverting the fix would also remove upstream's identical lines, so the test cannot isolate it";

/**
 * Fix commits whose changes `upstreamSha`'s own tree already contains: the
 * commit's diff reverse-applies cleanly there. Catches upstream landing the
 * fix's hunks inside a larger or squashed commit, which patch-id misses.
 * Uses a throwaway index file, so the project's index is never touched.
 */
async function fixCommitsContainedIn(
  shas: string[],
  upstreamSha: string,
  projectRoot: string,
): Promise<string[]> {
  if (shas.length === 0) return [];
  // `git apply` silently skips patch paths outside its cwd and still exits 0,
  // so a config in a subdirectory would read every outside hunk as contained.
  // Run from the repository top level so the whole patch is checked.
  const top = await runGit(["rev-parse", "--show-toplevel"], projectRoot);
  const toplevel = top.code === 0 ? top.stdout.trim() : "";
  if (!toplevel) return [];
  const dir = mkdtempSync(join(tmpdir(), "super-dev-temp-fix-index-"));
  const env = { GIT_INDEX_FILE: join(dir, "index") };
  try {
    const read = await runGit(["read-tree", upstreamSha], toplevel, { env });
    if (read.code !== 0) return [];
    const contained: string[] = [];
    for (const sha of shas) {
      const patch = await runGit(
        ["diff-tree", "-p", "--binary", "--full-index", "--root", "--no-commit-id", sha],
        toplevel,
      );
      if (patch.code !== 0 || !patch.stdout.trim()) continue;
      const check = await runGitWithInput(["apply", "--cached", "--check", "-R"], toplevel, patch.stdout, {
        env,
      });
      if (check.code === 0) contained.push(sha);
    }
    return contained;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Disables hooks for git commands run inside the throwaway worktree. */
const NO_HOOKS = ["-c", "core.hooksPath=/dev/null"];

/** `<patch-id> <commit>` pairs for a stream of `commit <sha>` headers followed by diffs. */
async function patchIdsOf(
  patch: string,
  projectRoot: string,
): Promise<Array<{ patchId: string; sha: string }>> {
  if (!patch.trim()) return [];
  const result = await runGitWithInput(["patch-id", "--stable"], projectRoot, patch);
  if (result.code !== 0) return [];
  const pairs: Array<{ patchId: string; sha: string }> = [];
  for (const line of result.stdout.split("\n")) {
    const [patchId, sha] = line.trim().split(/\s+/);
    if (patchId && sha) pairs.push({ patchId, sha });
  }
  return pairs;
}

const PATCH_ARGS = ["-p", "--no-color", "--no-ext-diff", "--format=commit %H"];

function shellRunPassed(run: ShellRun): boolean {
  return !run.timedOut && !run.spawnError && run.code === 0;
}

function describeShellFailure(run: ShellRun, timeout: number): string {
  if (run.timedOut) return `timed out after ${timeout}ms`;
  if (run.spawnError) return run.spawnError.message;
  return `exit code ${run.code ?? run.signal ?? "unknown"}`;
}

function firstLine(text: string): string {
  return text.trim().split("\n")[0] ?? "";
}

/**
 * Runs a fix's testCommand on the merge result in a throwaway worktree, first
 * with the fix (control run) and then with the fix reverted. Never touches
 * the project's branch, index, working tree, refs, or merge state; the
 * worktree is always removed.
 */
async function runTempFixTest(
  fix: UpstreamTempFix,
  projectRoot: string,
  upstreamSha: string,
  timeout: number,
  stream?: GateStream,
): Promise<TempFixTest> {
  const command = fix.testCommand ?? "";
  let commit: string;
  let trialMerge = false;
  // projectRoot relative to the repository top level ("" at the top, "pkg/" below it).
  let prefix: string;
  try {
    prefix = await git(["rev-parse", "--show-prefix"], projectRoot);
    const state = loadMergeState(projectRoot);
    const mergeHead = await getGitPath("MERGE_HEAD", projectRoot);
    if (state && existsSync(mergeHead)) {
      if ((await listConflicts(projectRoot)).length > 0) {
        return { ran: false, result: "setup-failed", detail: "resolve conflicts first" };
      }
      // A dangling commit of the current tracked working tree (the uncommitted merge result).
      const stash = await runGit(["stash", "create"], projectRoot);
      if (stash.code !== 0) {
        return {
          ran: false,
          result: "setup-failed",
          detail: `git stash create failed: ${firstLine(stash.stderr)}`,
        };
      }
      commit = stash.stdout.trim() || (await git(["rev-parse", "HEAD"], projectRoot));
    } else {
      commit = await git(["rev-parse", "HEAD"], projectRoot);
      trialMerge = !(await isAncestor(upstreamSha, commit, projectRoot));
    }
  } catch (e: unknown) {
    return { ran: false, result: "setup-failed", detail: e instanceof Error ? e.message : String(e) };
  }

  const tmp = mkdtempSync(join(tmpdir(), "super-dev-temp-fix-"));
  let added = false;
  // Ctrl-C or SIGTERM skips `finally`, so remove the worktree synchronously
  // before exiting. Otherwise the directory and its .git/worktrees entry leak.
  const abort = new AbortController();
  const onSignal = (signal: NodeJS.Signals): void => {
    abort.abort();
    spawnSync("git", ["worktree", "remove", "--force", tmp], { cwd: projectRoot, stdio: "ignore" });
    rmSync(tmp, { recursive: true, force: true });
    spawnSync("git", ["worktree", "prune"], { cwd: projectRoot, stdio: "ignore" });
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    const add = await runGit([...NO_HOOKS, "worktree", "add", "--detach", tmp, commit], projectRoot, {
      timeout: 300_000,
    });
    if (add.code !== 0) {
      return {
        ran: false,
        result: "setup-failed",
        detail: `git worktree add failed: ${firstLine(add.stderr)}`,
      };
    }
    added = true;

    if (trialMerge) {
      const merge = await runGit(
        [
          ...NO_HOOKS,
          "-c",
          "user.name=super-dev",
          "-c",
          "user.email=super-dev@localhost",
          "merge",
          "--no-ff",
          "--no-edit",
          "--no-verify",
          upstreamSha,
        ],
        tmp,
        { timeout: 300_000 },
      );
      if (merge.code !== 0) {
        return { ran: false, result: "setup-failed", detail: "trial merge with upstream conflicts" };
      }
    }

    const env = {
      ...process.env,
      SUPER_DEV_UPSTREAM_PHASE: "temp-verify",
      SUPER_DEV_TEMP_FIX_ID: fix.id,
      SUPER_DEV_PROJECT_ROOT: projectRoot,
    };

    // Run where the project's config lives, so a command written for a
    // subdirectory package sees the same relative paths as in the project.
    const testCwd = prefix ? join(tmp, prefix) : tmp;
    if (!existsSync(testCwd)) {
      return {
        ran: false,
        result: "setup-failed",
        detail: `${prefix} does not exist in the merge result, so the test has nowhere to run`,
      };
    }

    stream?.stderr.write(`\n▶ [temp-verify ${fix.id}] with the fix: ${command}\n`);
    const control = await runShellCommand(command, { cwd: testCwd, env, timeout, stream, signal: abort.signal });
    if (!shellRunPassed(control)) {
      return {
        ran: true,
        result: "fails-with-fix",
        detail: `test fails even with the fix applied (${describeShellFailure(control, timeout)}), so it cannot show whether the fix is still needed`,
      };
    }

    const order = await runGit(["rev-list", "--no-walk", "--topo-order", ...fix.commits], tmp);
    const shas = order.code === 0 ? order.stdout.split("\n").filter(Boolean) : [];
    if (shas.length === 0) {
      return {
        ran: true,
        result: "setup-failed",
        detail: `could not order the fix commits: ${firstLine(order.stderr)}`,
      };
    }
    const revert = await runGit([...NO_HOOKS, "revert", "--no-commit", ...shas], tmp, {
      timeout: 300_000,
    });
    if (revert.code !== 0) {
      return {
        ran: true,
        result: "revert-conflict",
        detail: `the fix does not revert cleanly on the merge result: ${firstLine(revert.stderr || revert.stdout)}`,
      };
    }

    stream?.stderr.write(`\n▶ [temp-verify ${fix.id}] without the fix: ${command}\n`);
    const without = await runShellCommand(command, { cwd: testCwd, env, timeout, stream, signal: abort.signal });
    if (shellRunPassed(without)) {
      return {
        ran: true,
        result: "passed-without-fix",
        detail: "test passes with the fix reverted, so upstream no longer needs it",
      };
    }
    return {
      ran: true,
      result: "failed-without-fix",
      detail: `test fails with the fix reverted (${describeShellFailure(without, timeout)}), so the fix is still needed`,
    };
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    if (added) await runGit(["worktree", "remove", "--force", tmp], projectRoot);
    rmSync(tmp, { recursive: true, force: true });
    await runGit(["worktree", "prune"], projectRoot);
  }
}

function resolveTempFixVerdict(input: {
  test: TempFixTest;
  missingCommits: boolean;
  /** Whether upstream holds the fix's changes, by patch-id or by content. */
  upstreamContains: "all" | "some" | "none";
  referenceLanded: boolean;
  referenceReverted: boolean;
  overlap: boolean;
}): TempFixVerdict {
  const { test } = input;
  if (test.result === "failed-without-fix") return "still-needed";
  if (test.result === "passed-without-fix") return "obsolete";
  if (
    test.result === "revert-conflict" ||
    test.result === "fails-with-fix" ||
    test.result === "setup-failed"
  ) {
    return "needs-review";
  }
  if (input.missingCommits) return "needs-review";
  if (input.upstreamContains === "all") return "obsolete";
  if (input.referenceReverted) return "needs-review";
  // A partial match skipped the test because it cannot isolate the fix, so
  // it outranks a landed reference: the unmatched commits still need a look.
  if (input.upstreamContains === "some") return "needs-review";
  if (input.referenceLanded) return "likely-obsolete";
  if (input.overlap) return "needs-review";
  return "unknown";
}

/**
 * Assesses every registered temporary fix against upstream changes in
 * `base..upstreamSha`, cheapest checks first. The regression test runs only
 * when `opts.runTests` is set and the entry has a testCommand.
 */
async function assessTempFixes(
  config: UpstreamConfig,
  projectRoot: string,
  range: { base: string; upstreamSha: string },
  opts: { runTests: boolean; timeout: number; stream?: GateStream },
): Promise<TempFixAssessment[]> {
  const fixes = tempFixesOf(config);
  if (fixes.length === 0) return [];
  const { base, upstreamSha } = range;
  const upstreamLabel = upstreamRefOf(config);

  // After `upstream complete`, base is upstreamSha itself: nothing to compare.
  const count = await runGit(["rev-list", "--count", `${base}..${upstreamSha}`], projectRoot);
  const rangeEmpty = count.code === 0 && count.stdout.trim() === "0";

  const diff = rangeEmpty
    ? { code: 0, stdout: "", stderr: "" }
    : await runGit(["diff", "--name-only", "-z", base, upstreamSha], projectRoot);
  const upstreamFiles = new Set(diff.code === 0 ? diff.stdout.split("\0").filter(Boolean) : []);
  const upstreamFilesError = diff.code === 0 ? null : firstLine(diff.stderr);

  const upstreamLog = rangeEmpty
    ? { code: 1, stdout: "", stderr: "" }
    : await runGit(["log", "--no-merges", ...PATCH_ARGS, `${base}..${upstreamSha}`], projectRoot, {
        timeout: 300_000,
      });
  const upstreamPatchIds = new Map<string, string>();
  let upstreamCommitCount = 0;
  if (upstreamLog.code === 0) {
    const pairs = await patchIdsOf(upstreamLog.stdout, projectRoot);
    upstreamCommitCount = pairs.length;
    for (const { patchId, sha } of pairs) {
      if (!upstreamPatchIds.has(patchId)) upstreamPatchIds.set(patchId, sha);
    }
  }

  const assessments: TempFixAssessment[] = [];
  for (const fix of fixes) {
    const evidence: string[] = [];

    // (1) Files touched by the fix.
    const derived = await tempFixFiles(fix.commits, projectRoot);
    for (const sha of derived.missing) evidence.push(`fix commit ${sha} not found`);

    // (2) File overlap with upstream changes.
    const overlappingFiles = derived.files.filter((f) => upstreamFiles.has(f));
    if (rangeEmpty) {
      evidence.push(
        `no upstream commits in ${short(base)}..${short(upstreamSha)} (upstream already merged), so file overlap and patch-id were not checked`,
      );
    } else if (upstreamFilesError) {
      evidence.push(`could not list upstream changes: ${upstreamFilesError}`);
    } else if (overlappingFiles.length > 0) {
      evidence.push(`upstream changed ${overlappingFiles.length} file(s) the fix touches: ${overlappingFiles.join(", ")}`);
    } else {
      evidence.push("no overlap with upstream changes");
    }

    // (3) Patch-ID match.
    const patchIdMatches: { fixSha: string; upstreamSha: string }[] = [];
    const present = fix.commits.filter((sha) => !derived.missing.includes(sha));
    for (const sha of present) {
      const show = await runGit(["show", ...PATCH_ARGS, sha], projectRoot);
      const ids = show.code === 0 ? await patchIdsOf(show.stdout, projectRoot) : [];
      const hit = ids.length > 0 ? upstreamPatchIds.get(ids[0].patchId) : undefined;
      if (hit) patchIdMatches.push({ fixSha: sha, upstreamSha: hit });
    }
    const fullPatchMatch =
      derived.missing.length === 0 &&
      fix.commits.length > 0 &&
      patchIdMatches.length === fix.commits.length;
    const partialPatchMatch = !fullPatchMatch && patchIdMatches.length > 0;
    const matchList = patchIdMatches.map((m) => `${short(m.fixSha)} -> ${short(m.upstreamSha)}`).join(", ");
    if (fullPatchMatch) {
      evidence.push(`exact patch already upstream: ${matchList}`);
    } else if (partialPatchMatch) {
      evidence.push(
        `identical patch upstream for ${patchIdMatches.length} of ${fix.commits.length} fix commit(s): ${matchList}`,
      );
    } else if (!rangeEmpty) {
      evidence.push(`no identical patch among ${upstreamCommitCount} upstream commit(s)`);
    }

    // (3b) Content match: upstream's tree already holds the fix's changes
    // (for example inside a squashed PR), even without an identical patch.
    const patchMatched = new Set(patchIdMatches.map((m) => m.fixSha));
    const contentMatches = fullPatchMatch
      ? []
      : await fixCommitsContainedIn(
          present.filter((sha) => !patchMatched.has(sha)),
          upstreamSha,
          projectRoot,
        );
    const coveredCount = patchMatched.size + contentMatches.length;
    const upstreamContains: "all" | "some" | "none" =
      derived.missing.length === 0 && fix.commits.length > 0 && coveredCount === fix.commits.length
        ? "all"
        : coveredCount > 0
          ? "some"
          : "none";
    if (contentMatches.length > 0) {
      const list = contentMatches.map(short).join(", ");
      evidence.push(
        upstreamContains === "all"
          ? `${upstreamLabel} already contains every change the fix makes (the fix diff reverse-applies cleanly to upstream's tree): ${list}`
          : `${upstreamLabel} already contains the changes of ${coveredCount} of ${fix.commits.length} fix commit(s): ${list}`,
      );
    }

    // (4) Referenced upstream commit or PR landed.
    let referenceLanded: TempFixAssessment["referenceLanded"] = null;
    let referenceReverted = false;
    const removeWhen = fix.removeWhen;
    const refCommit = removeWhen?.upstreamCommit;
    if (refCommit) {
      const sha = isSafeRefName(refCommit) ? await revParseCommit(refCommit, projectRoot) : null;
      if (!sha) {
        evidence.push(`referenced upstream commit ${refCommit} not found (not fetched?)`);
      } else if (await isAncestor(sha, upstreamSha, projectRoot)) {
        referenceLanded = { kind: "commit", ref: refCommit, upstreamSha: sha };
        evidence.push(`referenced upstream commit ${refCommit} (${short(sha)}) is in ${upstreamLabel}`);
      } else {
        evidence.push(`referenced upstream commit ${refCommit} is not in ${upstreamLabel} yet`);
      }
    }
    const pr = removeWhen?.pr;
    if (!referenceLanded && typeof pr === "number" && Number.isInteger(pr) && pr > 0) {
      const n = String(pr);
      const found = await runGit(
        [
          "log",
          "-n",
          "50",
          "--format=%H%x09%s",
          "-E",
          "-i",
          `--grep=\\(#${n}\\)`,
          `--grep=(Merge pull request|Merged PR) #${n}([^0-9]|$)`,
          upstreamSha,
        ],
        projectRoot,
      );
      // Newest first. A `Revert "... (#N)"` commit also matches the grep.
      const hits = (found.code === 0 ? found.stdout.split("\n") : [])
        .filter(Boolean)
        .map((line) => {
          const tab = line.indexOf("\t");
          const subject = tab >= 0 ? line.slice(tab + 1) : "";
          return { sha: tab >= 0 ? line.slice(0, tab) : line, revert: /^revert\b/i.test(subject) };
        });
      const landIndex = hits.findIndex((h) => !h.revert);
      const revertIndex = hits.findIndex((h) => h.revert);
      if (revertIndex >= 0 && (landIndex < 0 || revertIndex < landIndex)) {
        referenceReverted = true;
        const revertSha = hits[revertIndex].sha;
        evidence.push(
          landIndex >= 0
            ? `upstream PR #${n} landed (commit ${short(hits[landIndex].sha)}) but was reverted (commit ${short(revertSha)})`
            : `upstream PR #${n} appears in ${upstreamLabel} history only as a revert (commit ${short(revertSha)})`,
        );
      } else if (landIndex >= 0) {
        const hit = hits[landIndex].sha;
        referenceLanded = { kind: "pr", ref: `#${n}`, upstreamSha: hit };
        evidence.push(`upstream PR #${n} found in ${upstreamLabel} history (commit ${short(hit)})`);
      } else {
        evidence.push(`upstream PR #${n} not found in ${upstreamLabel} history`);
      }
    }

    // (5) Regression test without the fix.
    let test: TempFixTest;
    if (!fix.testCommand) {
      test = { ran: false, result: "skipped", detail: "no testCommand registered" };
    } else if (!opts.runTests) {
      test = { ran: false, result: "skipped", detail: "not requested (run with --verify-temp)" };
    } else if (fullPatchMatch) {
      test = { ran: false, result: "skipped", detail: EXACT_PATCH_SKIP_DETAIL };
    } else if (upstreamContains === "all") {
      test = { ran: false, result: "skipped", detail: CONTAINED_SKIP_DETAIL };
    } else if (upstreamContains === "some") {
      test = { ran: false, result: "skipped", detail: PARTIAL_SKIP_DETAIL };
    } else if (derived.missing.length > 0) {
      test = { ran: false, result: "setup-failed", detail: "a fix commit was not found, so it cannot be reverted" };
    } else {
      test = await runTempFixTest(fix, projectRoot, upstreamSha, opts.timeout, opts.stream);
    }
    evidence.push(`regression test: ${test.result ?? "skipped"}${test.detail ? ` (${test.detail})` : ""}`);

    assessments.push({
      id: fix.id,
      verdict: resolveTempFixVerdict({
        test,
        missingCommits: derived.missing.length > 0,
        upstreamContains,
        referenceLanded: referenceLanded !== null,
        referenceReverted,
        overlap: overlappingFiles.length > 0,
      }),
      evidence,
      files: derived.files,
      overlappingFiles,
      patchIdMatches,
      contentMatches,
      referenceLanded,
      test,
    });
  }
  return assessments;
}

const VERDICT_ICONS: Record<TempFixVerdict, string> = {
  obsolete: "🗑️",
  "likely-obsolete": "⚠",
  "needs-review": "🔍",
  "still-needed": "📌",
  unknown: "❔",
};

/** Markdown `### Temporary Fixes` section for status and verify output. */
function formatTempFixSection(
  assessments: TempFixAssessment[],
  opts: { testsRequested: boolean; fixes: UpstreamTempFix[] },
): string {
  let out = `### Temporary Fixes\n\n`;
  for (const a of assessments) {
    out += `${VERDICT_ICONS[a.verdict]} ${a.id}: ${a.verdict}\n`;
    for (const line of a.evidence) out += `    - ${line}\n`;
  }
  out += `\nThe CLI never removes temporary fixes or reverts code; you decide. After review, revert or edit the fix's code yourself and run \`super-dev upstream temp remove <id>\`.\n`;
  if (!opts.testsRequested && opts.fixes.some((f) => f.testCommand)) {
    out += `💡 Some fixes have a testCommand. Run \`super-dev upstream status --verify-temp\` to run them in a throwaway git worktree with the fix reverted.\n`;
  }
  return out;
}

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
  assessTempFixes,
};
