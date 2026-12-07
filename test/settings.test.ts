import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SUPER_DEV_GITIGNORE_ENTRIES,
  ensureSuperDevGitignore,
  getArchConfig,
  getCommentsDir,
  getFlagsFilePath,
  getLegacyCommentsDir,
  getPrimarySuperDevConfigPath,
  getSuperDevConfigPath,
  getSuperDevDir,
  getSuperDevGitignorePath,
  getZedSuperDevDir,
  loadSuperDevConfig,
  saveSuperDevConfig,
  updateSuperDevConfig,
} from "../src/lib/settings.js";

function createTempProject(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "super-dev-settings-test-"));
  return {
    root,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test("primary paths resolve inside .super-dev/", () => {
  const { root, cleanup } = createTempProject();
  try {
    assert.equal(getSuperDevDir(root), join(root, ".super-dev"));
    assert.equal(getPrimarySuperDevConfigPath(root), join(root, ".super-dev", "config.json"));
    assert.equal(getSuperDevGitignorePath(root), join(root, ".super-dev", ".gitignore"));
    assert.equal(getCommentsDir(root), join(root, ".super-dev", "comments"));
    assert.equal(getFlagsFilePath(root), join(root, ".super-dev", "flags.json"));
    assert.equal(getLegacyCommentsDir(root), join(root, ".zed", "super-dev", "comments"));
  } finally {
    cleanup();
  }
});

test("ensureSuperDevGitignore creates .super-dev/.gitignore with ephemeral entries and leaves root .gitignore untouched", () => {
  const { root, cleanup } = createTempProject();
  try {
    const rootGitignore = join(root, ".gitignore");
    writeFileSync(rootGitignore, "node_modules/\n");

    ensureSuperDevGitignore(root);

    const superDevGitignore = getSuperDevGitignorePath(root);
    assert.ok(existsSync(superDevGitignore));
    const lines = readFileSync(superDevGitignore, "utf-8").trim().split("\n");
    for (const entry of SUPER_DEV_GITIGNORE_ENTRIES) {
      assert.ok(lines.includes(entry), `expected .super-dev/.gitignore to contain ${entry}`);
    }

    // Root .gitignore must not be modified
    assert.equal(readFileSync(rootGitignore, "utf-8"), "node_modules/\n");
  } finally {
    cleanup();
  }
});

test("ensureSuperDevGitignore preserves custom lines, appends missing defaults, and is idempotent", () => {
  const { root, cleanup } = createTempProject();
  try {
    const dir = getSuperDevDir(root);
    mkdirSync(dir, { recursive: true });
    const gitignorePath = getSuperDevGitignorePath(root);
    writeFileSync(gitignorePath, "# custom rule\nscratch/\nmerge-state.json");

    ensureSuperDevGitignore(root);
    const afterFirst = readFileSync(gitignorePath, "utf-8");
    assert.ok(afterFirst.includes("# custom rule\nscratch/\n"));
    for (const entry of SUPER_DEV_GITIGNORE_ENTRIES) {
      assert.ok(afterFirst.includes(entry), `expected ${entry}`);
    }

    // Running again should not duplicate anything
    ensureSuperDevGitignore(root);
    const afterSecond = readFileSync(gitignorePath, "utf-8");
    assert.equal(afterSecond, afterFirst);
  } finally {
    cleanup();
  }
});

test("loadSuperDevConfig and getArchConfig prefer .super-dev/config.json and fall back to .zed/super-dev/config.json", () => {
  const { root, cleanup } = createTempProject();
  try {
    // 1. Legacy .zed/super-dev/config.json fallback
    const zedDir = getZedSuperDevDir(root);
    mkdirSync(zedDir, { recursive: true });
    writeFileSync(
      join(zedDir, "config.json"),
      JSON.stringify({ architecture: { source: "legacy/arch", reference: "LEGACY.md" } }, null, 2) + "\n",
    );

    assert.equal(getSuperDevConfigPath(root), join(zedDir, "config.json"));
    assert.deepEqual(getArchConfig(root), { source: "legacy/arch", reference: "LEGACY.md" });

    // 2. Primary .super-dev/config.json takes priority over legacy .zed/super-dev/config.json
    saveSuperDevConfig(root, { architecture: { source: "primary/arch", reference: "PRIMARY.md" } });
    assert.equal(getSuperDevConfigPath(root), getPrimarySuperDevConfigPath(root));
    assert.deepEqual(getArchConfig(root), { source: "primary/arch", reference: "PRIMARY.md" });
    assert.ok(existsSync(getSuperDevGitignorePath(root)));
  } finally {
    cleanup();
  }
});

test("saveSuperDevConfig and updateSuperDevConfig write to .super-dev/config.json without touching root .gitignore", () => {
  const { root, cleanup } = createTempProject();
  try {
    const rootGitignore = join(root, ".gitignore");
    writeFileSync(rootGitignore, "dist/\n");

    saveSuperDevConfig(root, { architecture: { source: "docs/arch" } });
    updateSuperDevConfig(root, { architecture: { reference: "CLAUDE.md" } });

    const loaded = loadSuperDevConfig(root);
    assert.deepEqual(loaded.architecture, { source: "docs/arch", reference: "CLAUDE.md" });
    assert.ok(existsSync(getPrimarySuperDevConfigPath(root)));
    assert.ok(existsSync(getSuperDevGitignorePath(root)));
    assert.equal(existsSync(join(root, ".zed")), false);
    assert.equal(readFileSync(rootGitignore, "utf-8"), "dist/\n");
  } finally {
    cleanup();
  }
});
