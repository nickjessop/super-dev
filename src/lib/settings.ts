import { existsSync, readFileSync, writeFileSync, mkdirSync } from "fs";
import { join } from "path";
import type { SuperDevArchConfig, SuperDevConfig } from "../types.js";

export type { SuperDevArchConfig, SuperDevConfig };

export const SUPER_DEV_DIR = ".super-dev";
export const SUPER_DEV_CONFIG_FILE = "config.json";
export const SUPER_DEV_GITIGNORE_FILE = ".gitignore";
export const COMMENTS_SUBDIR = "comments";
export const FLAGS_FILE = "flags.json";
export const MERGE_STATE_FILE = "merge-state.json";

// Legacy directory constants (for backwards-compatible read fallbacks)
export const ZED_DIR = ".zed";
export const SUPER_DEV_SUBDIR = "super-dev";

/**
 * Ephemeral/local entries maintained inside `<projectRoot>/.super-dev/.gitignore`
 * so `.super-dev/config.json` can be committed without adding `.super-dev/` to
 * the repository's root `.gitignore`.
 */
export const SUPER_DEV_GITIGNORE_ENTRIES = [
  "merge-state.json",
  "comments/",
  "flags.json",
  "config.local.json",
] as const;

export const DEFAULT_ARCH_CONFIG: SuperDevArchConfig = {
  source: "docs/architecture",
  reference: "AGENTS.md",
};

/**
 * Returns the path to the project's primary `.super-dev` directory.
 */
export function getSuperDevDir(projectRoot: string): string {
  return join(projectRoot, SUPER_DEV_DIR);
}

/**
 * Returns the path to the legacy `.zed/super-dev` directory.
 */
export function getZedSuperDevDir(projectRoot: string): string {
  return join(projectRoot, ZED_DIR, SUPER_DEV_SUBDIR);
}

/**
 * Returns the path to the comments storage directory:
 * `<projectRoot>/.super-dev/comments`
 */
export function getCommentsDir(projectRoot: string): string {
  return join(getSuperDevDir(projectRoot), COMMENTS_SUBDIR);
}

/**
 * Returns the path to the legacy comments storage directory:
 * `<projectRoot>/.zed/super-dev/comments`
 */
export function getLegacyCommentsDir(projectRoot: string): string {
  return join(getZedSuperDevDir(projectRoot), COMMENTS_SUBDIR);
}

/**
 * Returns the path to the deprecation watch flags file:
 * `<projectRoot>/.super-dev/flags.json`
 */
export function getFlagsFilePath(projectRoot: string): string {
  return join(getSuperDevDir(projectRoot), FLAGS_FILE);
}

/**
 * Returns the primary config file path: `<projectRoot>/.super-dev/config.json`.
 */
export function getPrimarySuperDevConfigPath(projectRoot: string): string {
  return join(getSuperDevDir(projectRoot), SUPER_DEV_CONFIG_FILE);
}

/**
 * Returns the legacy config file path: `<projectRoot>/.zed/super-dev/config.json`.
 */
export function getLegacyZedConfigPath(projectRoot: string): string {
  return join(getZedSuperDevDir(projectRoot), SUPER_DEV_CONFIG_FILE);
}

/**
 * Returns the path to `.super-dev/.gitignore`.
 */
export function getSuperDevGitignorePath(projectRoot: string): string {
  return join(getSuperDevDir(projectRoot), SUPER_DEV_GITIGNORE_FILE);
}

/**
 * Returns the active config file path for reading:
 * 1. `<projectRoot>/.super-dev/config.json` if it exists
 * 2. `<projectRoot>/.zed/super-dev/config.json` if it exists (legacy fallback)
 * 3. Defaults to `<projectRoot>/.super-dev/config.json` for new configs.
 */
export function getSuperDevConfigPath(projectRoot: string): string {
  const primaryConfig = getPrimarySuperDevConfigPath(projectRoot);
  if (existsSync(primaryConfig)) {
    return primaryConfig;
  }

  const legacyZedConfig = getLegacyZedConfigPath(projectRoot);
  if (existsSync(legacyZedConfig)) {
    return legacyZedConfig;
  }

  return primaryConfig;
}

/**
 * Safely loads and parses a Super Dev config file from a specific path.
 * Returns `null` if the file does not exist or cannot be parsed as a JSON object.
 */
export function loadSuperDevConfigFromPath(configPath: string): SuperDevConfig | null {
  try {
    if (!existsSync(configPath)) {
      return null;
    }

    const content = readFileSync(configPath, "utf-8");
    try {
      const parsed = JSON.parse(content);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed as SuperDevConfig;
      }
      console.warn(
        `[super-dev] Warning: Config at ${configPath} is not an object. Falling back to defaults.`,
      );
      return null;
    } catch (parseErr) {
      console.warn(
        `[super-dev] Warning: Failed to parse ${configPath}: ${
          parseErr instanceof Error ? parseErr.message : String(parseErr)
        }. Falling back to defaults.`,
      );
      return null;
    }
  } catch (err) {
    console.warn(
      `[super-dev] Warning: Error reading config at ${configPath}: ${
        err instanceof Error ? err.message : String(err)
      }. Falling back to defaults.`,
    );
    return null;
  }
}

/**
 * Safely loads and parses configuration from `.super-dev/config.json`
 * (with fallback to legacy `.zed/super-dev/config.json`).
 * If missing or invalid JSON, logs a warning and returns `{}`.
 * Never throws unhandled exceptions.
 */
export function loadSuperDevConfig(projectRoot: string): SuperDevConfig {
  try {
    const configPath = getSuperDevConfigPath(projectRoot);
    return loadSuperDevConfigFromPath(configPath) ?? {};
  } catch (err) {
    console.warn(
      `[super-dev] Warning: Error reading config from ${projectRoot}: ${
        err instanceof Error ? err.message : String(err)
      }. Falling back to defaults.`,
    );
    return {};
  }
}

/**
 * Resolves architecture configuration by merging config overrides with
 * defaults (`source: "docs/architecture"`, `reference: "AGENTS.md"`).
 * Guarantees a valid, non-empty `source` and `reference`.
 * Never throws unhandled exceptions.
 */
export function getArchConfig(projectRoot: string): SuperDevArchConfig {
  try {
    const config = loadSuperDevConfig(projectRoot);
    const arch = config.architecture;

    const source =
      typeof arch?.source === "string" && arch.source.trim().length > 0
        ? arch.source.trim()
        : DEFAULT_ARCH_CONFIG.source;

    const reference =
      typeof arch?.reference === "string" && arch.reference.trim().length > 0
        ? arch.reference.trim()
        : DEFAULT_ARCH_CONFIG.reference;

    return {
      source,
      reference,
    };
  } catch (err) {
    console.warn(
      `[super-dev] Warning: Error resolving architecture config: ${
        err instanceof Error ? err.message : String(err)
      }. Falling back to defaults.`,
    );
    return { ...DEFAULT_ARCH_CONFIG };
  }
}

function normalizeGitignoreEntry(entry: string): string {
  return entry.trim().replace(/^\/+|\/+$/g, "");
}

/**
 * Creates or maintains `<projectRoot>/.super-dev/.gitignore` so ephemeral/local
 * files inside `.super-dev/` are ignored while `.super-dev/config.json` can be
 * committed to git. Never modifies the repository's root `.gitignore`.
 */
export function ensureSuperDevGitignore(projectRoot: string): void {
  try {
    const superDevDir = getSuperDevDir(projectRoot);
    if (!existsSync(superDevDir)) {
      mkdirSync(superDevDir, { recursive: true });
    }

    const gitignorePath = getSuperDevGitignorePath(projectRoot);
    if (!existsSync(gitignorePath)) {
      writeFileSync(
        gitignorePath,
        SUPER_DEV_GITIGNORE_ENTRIES.join("\n") + "\n",
        "utf-8",
      );
      return;
    }

    const content = readFileSync(gitignorePath, "utf-8");
    const existingEntries = new Set(
      content
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("#"))
        .map(normalizeGitignoreEntry),
    );

    const missing = SUPER_DEV_GITIGNORE_ENTRIES.filter(
      (entry) => !existingEntries.has(normalizeGitignoreEntry(entry)),
    );

    if (missing.length === 0) {
      return;
    }

    const needsLeadingNewline = content.length > 0 && !content.endsWith("\n");
    const appendText = `${needsLeadingNewline ? "\n" : ""}${missing.join("\n")}\n`;
    writeFileSync(gitignorePath, content + appendText, "utf-8");
  } catch (err) {
    console.warn(
      `[super-dev] Warning: Failed to update .super-dev/.gitignore: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/**
 * Saves configuration to `<projectRoot>/.super-dev/config.json`.
 * Creates `.super-dev/` and maintains `.super-dev/.gitignore` as needed,
 * and writes formatted JSON with a trailing newline.
 */
export function saveSuperDevConfig(
  projectRoot: string,
  config: SuperDevConfig,
): void {
  try {
    const configPath = getPrimarySuperDevConfigPath(projectRoot);
    const dir = getSuperDevDir(projectRoot);
    if (!existsSync(dir)) {
      mkdirSync(dir, { recursive: true });
    }

    ensureSuperDevGitignore(projectRoot);
    writeFileSync(configPath, JSON.stringify(config, null, 2) + "\n", "utf-8");
  } catch (err) {
    console.error(
      `[super-dev] Error saving config: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

/**
 * Updates configuration by shallow merging top-level fields (and deep merging architecture).
 */
export function updateSuperDevConfig(
  projectRoot: string,
  updates: Partial<SuperDevConfig>,
): SuperDevConfig {
  try {
    const current = loadSuperDevConfig(projectRoot);
    const updated: SuperDevConfig = {
      ...current,
      ...updates,
      ...(updates.architecture || current.architecture
        ? {
            architecture: {
              ...current.architecture,
              ...updates.architecture,
            },
          }
        : {}),
    };
    saveSuperDevConfig(projectRoot, updated);
    return updated;
  } catch (err) {
    console.error(
      `[super-dev] Error updating config: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
    return loadSuperDevConfig(projectRoot);
  }
}
