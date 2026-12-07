import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  matchesGlob,
  loadConfig,
  saveConfig,
  loadMergeState,
  saveMergeState,
  removeMergeState,
  clearMergeState,
  getSuperDevMergeStatePath,
  getLegacyMergeStatePath,
} from "../src/lib/upstream-tools.js";
import {
  saveSuperDevConfig,
  loadSuperDevConfig,
  getSuperDevDir,
  getSuperDevGitignorePath,
  getZedSuperDevDir,
  SUPER_DEV_GITIGNORE_ENTRIES,
} from "../src/lib/settings.js";
import type { UpstreamConfig, MergeState } from "../src/types.js";

function createTempProject(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "super-dev-upstream-test-"));
  return {
    root,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

const mockConfig: UpstreamConfig = {
  remote: "upstream",
  branch: "main",
  policies: {
    always_ours: ["package.json"],
    always_theirs: [],
    manual_review: [],
  },
  categories: {
    dependencies: ["package.json"],
  },
};

const mockMergeState: MergeState = {
  branch: "upstream-merge-test",
  previousBranch: "main",
  remote: "upstream",
  remoteBranch: "main",
  startedAt: new Date().toISOString(),
  conflicts: ["foo.txt"],
  allChangedFiles: ["foo.txt", "bar.txt"],
  resolved: {},
  status: "in_progress",
};

test("loadConfig returns null when no configuration files exist", () => {
  const { root, cleanup } = createTempProject();
  try {
    const config = loadConfig(root);
    assert.equal(config, null);
  } finally {
    cleanup();
  }
});

test("loadConfig loads from .super-dev/config.json when upstream key is present", () => {
  const { root, cleanup } = createTempProject();
  try {
    saveSuperDevConfig(root, { upstream: mockConfig });
    const loaded = loadConfig(root);
    assert.deepEqual(loaded, mockConfig);
    assert.ok(existsSync(join(getSuperDevDir(root), "config.json")));
  } finally {
    cleanup();
  }
});

test("loadConfig falls back to legacy .upstream/config.json when .super-dev/config.json lacks upstream key", () => {
  const { root, cleanup } = createTempProject();
  try {
    saveSuperDevConfig(root, { architecture: { source: "docs/architecture" } });

    const upstreamDir = join(root, ".upstream");
    mkdirSync(upstreamDir, { recursive: true });
    writeFileSync(join(upstreamDir, "config.json"), JSON.stringify(mockConfig, null, 2) + "\n");

    const loaded = loadConfig(root);
    assert.deepEqual(loaded, mockConfig);
  } finally {
    cleanup();
  }
});

test("loadConfig falls back to legacy .upstream/config.json when neither .super-dev nor .zed exists", () => {
  const { root, cleanup } = createTempProject();
  try {
    const upstreamDir = join(root, ".upstream");
    mkdirSync(upstreamDir, { recursive: true });
    writeFileSync(join(upstreamDir, "config.json"), JSON.stringify(mockConfig, null, 2) + "\n");

    const loaded = loadConfig(root);
    assert.deepEqual(loaded, mockConfig);
  } finally {
    cleanup();
  }
});

test("loadConfig falls back to legacy .zed/super-dev/config.json when .super-dev and .upstream are absent", () => {
  const { root, cleanup } = createTempProject();
  try {
    const zedDir = getZedSuperDevDir(root);
    mkdirSync(zedDir, { recursive: true });
    writeFileSync(
      join(zedDir, "config.json"),
      JSON.stringify({ upstream: mockConfig }, null, 2) + "\n",
    );

    const loaded = loadConfig(root);
    assert.deepEqual(loaded, mockConfig);
  } finally {
    cleanup();
  }
});

test("loadConfig resolution order: .super-dev/config.json > .upstream/config.json > .zed/super-dev/config.json", () => {
  const { root, cleanup } = createTempProject();
  try {
    const primaryConfig: UpstreamConfig = { ...mockConfig, branch: "primary-branch" };
    const upstreamConfig: UpstreamConfig = { ...mockConfig, branch: "legacy-upstream-branch" };
    const zedConfig: UpstreamConfig = { ...mockConfig, branch: "legacy-zed-branch" };

    // 1. Only .zed/super-dev/config.json
    const zedDir = getZedSuperDevDir(root);
    mkdirSync(zedDir, { recursive: true });
    writeFileSync(join(zedDir, "config.json"), JSON.stringify({ upstream: zedConfig }, null, 2) + "\n");
    assert.equal(loadConfig(root)?.branch, "legacy-zed-branch");

    // 2. Add .upstream/config.json -> takes precedence over .zed/super-dev/config.json
    const upstreamDir = join(root, ".upstream");
    mkdirSync(upstreamDir, { recursive: true });
    writeFileSync(join(upstreamDir, "config.json"), JSON.stringify(upstreamConfig, null, 2) + "\n");
    assert.equal(loadConfig(root)?.branch, "legacy-upstream-branch");

    // 3. Add .super-dev/config.json -> takes precedence over both legacy locations
    saveSuperDevConfig(root, { upstream: primaryConfig });
    assert.equal(loadConfig(root)?.branch, "primary-branch");
  } finally {
    cleanup();
  }
});

test("loadConfig falls back to legacy root .upstream.json and migrates to .super-dev/config.json", () => {
  const { root, cleanup } = createTempProject();
  try {
    writeFileSync(join(root, ".upstream.json"), JSON.stringify(mockConfig, null, 2) + "\n");
    const loaded = loadConfig(root);
    assert.deepEqual(loaded, mockConfig);
    assert.equal(existsSync(join(root, ".upstream.json")), false);
    assert.ok(existsSync(join(getSuperDevDir(root), "config.json")));
    assert.ok(existsSync(getSuperDevGitignorePath(root)));
  } finally {
    cleanup();
  }
});

test("saveConfig writes to .super-dev/config.json by default, preserves settings, manages .super-dev/.gitignore, and does not touch root .gitignore", () => {
  const { root, cleanup } = createTempProject();
  try {
    writeFileSync(join(root, ".gitignore"), "node_modules/\n");
    saveSuperDevConfig(root, { architecture: { source: "custom/arch", reference: "CUSTOM.md" } });

    const written = saveConfig(root, mockConfig);
    assert.equal(written, join(".super-dev", "config.json"));

    const superDevConfig = loadSuperDevConfig(root);
    assert.deepEqual(superDevConfig.upstream, mockConfig);
    assert.equal(superDevConfig.architecture?.source, "custom/arch");

    // Root .gitignore must remain untouched
    const rootGitignore = readFileSync(join(root, ".gitignore"), "utf-8");
    assert.equal(rootGitignore, "node_modules/\n");

    // .super-dev/.gitignore must exist with ephemeral entries
    const superDevGitignore = readFileSync(getSuperDevGitignorePath(root), "utf-8");
    for (const entry of SUPER_DEV_GITIGNORE_ENTRIES) {
      assert.ok(superDevGitignore.includes(entry), `expected .super-dev/.gitignore to contain ${entry}`);
    }

    // Legacy directories should not have been created
    assert.equal(existsSync(join(root, ".zed")), false);
    assert.equal(existsSync(join(root, ".upstream")), false);
  } finally {
    cleanup();
  }
});

test("saveConfig updates legacy .upstream/config.json in place when it exists without an upstream section in .super-dev/config.json", () => {
  const { root, cleanup } = createTempProject();
  try {
    const upstreamDir = join(root, ".upstream");
    mkdirSync(upstreamDir, { recursive: true });
    writeFileSync(
      join(upstreamDir, "config.json"),
      JSON.stringify({ _comment: ["keep me"], paths: [] }, null, 2) + "\n",
    );

    const written = saveConfig(root, mockConfig);
    assert.equal(written, join(".upstream", "config.json"));

    const sharedContent = JSON.parse(readFileSync(join(upstreamDir, "config.json"), "utf-8"));
    assert.deepEqual(sharedContent._comment, ["keep me"]);
    assert.equal(sharedContent.remote, mockConfig.remote);
    assert.equal(sharedContent.branch, mockConfig.branch);

    // No shadowing upstream key created in .super-dev/config.json or .zed/
    assert.equal(existsSync(join(getSuperDevDir(root), "config.json")), false);
    assert.equal(existsSync(join(root, ".zed")), false);
  } finally {
    cleanup();
  }
});

test("saveConfig writes to .super-dev/config.json when .super-dev/config.json already has an upstream section even if .upstream/config.json exists", () => {
  const { root, cleanup } = createTempProject();
  try {
    saveSuperDevConfig(root, { upstream: { ...mockConfig, branch: "old" } });
    const upstreamDir = join(root, ".upstream");
    mkdirSync(upstreamDir, { recursive: true });
    writeFileSync(join(upstreamDir, "config.json"), JSON.stringify({ branch: "legacy" }, null, 2) + "\n");

    const written = saveConfig(root, { branch: "new" });
    assert.equal(written, join(".super-dev", "config.json"));
    assert.equal(loadConfig(root)?.branch, "new");
  } finally {
    cleanup();
  }
});

test("loadMergeState returns null when no state exists", () => {
  const { root, cleanup } = createTempProject();
  try {
    assert.equal(loadMergeState(root), null);
  } finally {
    cleanup();
  }
});

test("loadMergeState loads from primary .super-dev/merge-state.json", () => {
  const { root, cleanup } = createTempProject();
  try {
    const superDevDir = getSuperDevDir(root);
    mkdirSync(superDevDir, { recursive: true });
    writeFileSync(getSuperDevMergeStatePath(root), JSON.stringify(mockMergeState, null, 2) + "\n");

    const loaded = loadMergeState(root);
    assert.deepEqual(loaded, mockMergeState);
  } finally {
    cleanup();
  }
});

test("loadMergeState falls back to legacy .upstream/merge-state.json", () => {
  const { root, cleanup } = createTempProject();
  try {
    const legacyPath = getLegacyMergeStatePath(root);
    mkdirSync(join(root, ".upstream"), { recursive: true });
    writeFileSync(legacyPath, JSON.stringify(mockMergeState, null, 2) + "\n");

    const loaded = loadMergeState(root);
    assert.deepEqual(loaded, mockMergeState);
  } finally {
    cleanup();
  }
});

test("loadMergeState falls back to legacy .zed/super-dev/upstream-merge-state.json", () => {
  const { root, cleanup } = createTempProject();
  try {
    const zedDir = getZedSuperDevDir(root);
    mkdirSync(zedDir, { recursive: true });
    writeFileSync(join(zedDir, "upstream-merge-state.json"), JSON.stringify(mockMergeState, null, 2) + "\n");

    const loaded = loadMergeState(root);
    assert.deepEqual(loaded, mockMergeState);
  } finally {
    cleanup();
  }
});

test("loadMergeState prioritizes .super-dev/merge-state.json over legacy locations", () => {
  const { root, cleanup } = createTempProject();
  try {
    const statePrimary: MergeState = { ...mockMergeState, branch: "primary-merge" };
    const stateUpstream: MergeState = { ...mockMergeState, branch: "upstream-merge" };
    const stateZed: MergeState = { ...mockMergeState, branch: "zed-merge" };

    mkdirSync(getSuperDevDir(root), { recursive: true });
    writeFileSync(getSuperDevMergeStatePath(root), JSON.stringify(statePrimary, null, 2) + "\n");

    mkdirSync(join(root, ".upstream"), { recursive: true });
    writeFileSync(getLegacyMergeStatePath(root), JSON.stringify(stateUpstream, null, 2) + "\n");

    const zedDir = getZedSuperDevDir(root);
    mkdirSync(zedDir, { recursive: true });
    writeFileSync(join(zedDir, "upstream-merge-state.json"), JSON.stringify(stateZed, null, 2) + "\n");

    const loaded = loadMergeState(root);
    assert.equal(loaded?.branch, "primary-merge");
  } finally {
    cleanup();
  }
});

test("saveMergeState writes to .super-dev/merge-state.json, maintains .super-dev/.gitignore, and does not touch root .gitignore or .upstream/", () => {
  const { root, cleanup } = createTempProject();
  try {
    writeFileSync(join(root, ".gitignore"), "node_modules/\n");
    saveMergeState(root, mockMergeState);

    const statePath = getSuperDevMergeStatePath(root);
    assert.equal(statePath, join(root, ".super-dev", "merge-state.json"));
    assert.ok(existsSync(statePath));
    const loaded = JSON.parse(readFileSync(statePath, "utf-8"));
    assert.deepEqual(loaded, mockMergeState);

    // .super-dev/.gitignore must ignore merge-state.json
    const superDevGitignore = readFileSync(getSuperDevGitignorePath(root), "utf-8");
    assert.ok(superDevGitignore.includes("merge-state.json"));

    // Root .gitignore must not be modified
    assert.equal(readFileSync(join(root, ".gitignore"), "utf-8"), "node_modules/\n");

    // Legacy directories must not be created
    assert.equal(existsSync(join(root, ".zed")), false);
    assert.equal(existsSync(join(root, ".upstream")), false);
  } finally {
    cleanup();
  }
});

test("removeMergeState and clearMergeState clean up all merge state locations", () => {
  const { root, cleanup } = createTempProject();
  try {
    const superDevDir = getSuperDevDir(root);
    const zedDir = getZedSuperDevDir(root);
    mkdirSync(superDevDir, { recursive: true });
    mkdirSync(zedDir, { recursive: true });
    mkdirSync(join(root, ".upstream"), { recursive: true });

    const primaryPath = getSuperDevMergeStatePath(root);
    const oldSuperPath = join(superDevDir, "upstream-merge-state.json");
    const zedPath = join(zedDir, "upstream-merge-state.json");
    const legacyUpstreamPath = getLegacyMergeStatePath(root);
    const rootLegacyPath = join(root, ".upstream-merge-state.json");

    for (const p of [primaryPath, oldSuperPath, zedPath, legacyUpstreamPath, rootLegacyPath]) {
      writeFileSync(p, JSON.stringify(mockMergeState));
      assert.ok(existsSync(p));
    }

    removeMergeState(root);

    for (const p of [primaryPath, oldSuperPath, zedPath, legacyUpstreamPath, rootLegacyPath]) {
      assert.equal(existsSync(p), false, `expected ${p} to be removed`);
    }

    // Verify alias clearMergeState works too
    writeFileSync(primaryPath, JSON.stringify(mockMergeState));
    clearMergeState(root);
    assert.equal(existsSync(primaryPath), false);
  } finally {
    cleanup();
  }
});

test("matchesGlob treats regex metacharacters in patterns as literals", () => {
  assert.equal(matchesGlob("src/app/[locale]/auth/x/page.tsx", "src/app/[locale]/auth/**"), true);
  assert.equal(matchesGlob("src/app/l/auth/x/page.tsx", "src/app/[locale]/auth/**"), false);
  assert.equal(matchesGlob("app/(user)/page.tsx", "app/(user)/*.tsx"), true);
  assert.equal(matchesGlob("app/user/page.tsx", "app/(user)/*.tsx"), false);
  assert.equal(matchesGlob("src/a+b.ts", "src/a+b.ts"), true);
  assert.equal(matchesGlob("src/aab.ts", "src/a+b.ts"), false);
  assert.equal(matchesGlob("x/{a}|$^.ts", "x/{a}|$^.ts"), true);
  assert.equal(matchesGlob("x\\y.ts", "x\\y.ts"), true);
});

test("matchesGlob keeps glob tokens working", () => {
  assert.equal(matchesGlob("a/b/c.sql", "a/**/*.sql"), true);
  assert.equal(matchesGlob("a/c.sql", "a/**/*.sql"), true);
  assert.equal(matchesGlob("a/b/c.sql", "a/*.sql"), false);
  assert.equal(matchesGlob("a/bc.ts", "a/b?.ts"), true);
  assert.equal(matchesGlob("a/bcd.ts", "a/b?.ts"), false);
  assert.equal(matchesGlob("aXsql", "a.sql"), false);
});
