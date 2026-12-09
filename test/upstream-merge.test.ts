import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import {
  upstreamStatus,
  upstreamCategorize,
  upstreamDiff,
  upstreamResolve,
  upstreamResolveBatch,
  upstreamVerify,
  upstreamComplete,
  upstreamAbort,
  upstreamTempAdd,
  upstreamTempList,
  upstreamTempRemove,
  loadConfig,
  loadMergeState,
  getEffectivePolicies,
  getPolicyForFile,
  resolveBase,
  validateConfig,
  normalizeConfig,
} from "../src/lib/upstream-tools.js";
import { runUpstream } from "../src/cli/upstream.js";
import { CliError } from "../src/cli/args.js";
import {
  getSuperDevDir,
  getSuperDevGitignorePath,
  getZedSuperDevDir,
  SUPER_DEV_GITIGNORE_ENTRIES,
} from "../src/lib/settings.js";
import type { CommandResult } from "../src/types.js";

// Keep the developer's global git config (hooks, signing, aliases) out of the fixtures.
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

function g(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function initRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  g(dir, "init", "-q", "-b", "main");
  configureRepo(dir);
}

function configureRepo(dir: string): void {
  g(dir, "config", "user.name", "Test");
  g(dir, "config", "user.email", "test@example.com");
  g(dir, "config", "commit.gpgsign", "false");
}

function commitFiles(dir: string, files: Record<string, string | null>, message: string): string {
  for (const [path, content] of Object.entries(files)) {
    const abs = join(dir, path);
    if (content === null) {
      unlinkSync(abs);
    } else {
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content);
    }
  }
  g(dir, "add", "-A");
  g(dir, "commit", "-q", "-m", message);
  return g(dir, "rev-parse", "HEAD");
}

type UpstreamFn = (
  args: Record<string, unknown>,
  ctx: { projectRoot: string },
) => Promise<CommandResult>;

const upstreamFns: Record<string, UpstreamFn> = {
  upstream_status: upstreamStatus as UpstreamFn,
  upstream_categorize_changes: upstreamCategorize as UpstreamFn,
  upstream_diff_file: upstreamDiff as UpstreamFn,
  upstream_resolve_file: upstreamResolve as UpstreamFn,
  upstream_resolve_batch: upstreamResolveBatch as UpstreamFn,
  upstream_verify: upstreamVerify as UpstreamFn,
  upstream_complete: upstreamComplete as UpstreamFn,
  upstream_abort: upstreamAbort as UpstreamFn,
};

function text(result: CommandResult): string {
  return result.text;
}

async function call(
  name: string,
  args: Record<string, unknown>,
  projectRoot: string,
): Promise<CommandResult> {
  const fn = upstreamFns[name];
  assert.ok(fn, `tool ${name} exists`);
  return fn(args, { projectRoot });
}

function tempDir(): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), "super-dev-upstream-merge-"));
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

const handWrittenConfig = {
  _comment: ["Hand-written merge policy.", "Kept verbatim by the tool."],
  paths: [
    { path: "db/migrations/**", policy: "ours", why: "Migrations describe our database." },
    { path: "db/schema/**", policy: "manual-review", why: "Our grants differ from upstream." },
    { path: "db/seed.sql", policy: "ours", why: "Demo data." },
    { path: "package.json", policy: "manual-review", why: "Keep our dependency pins." },
  ],
  verify: ["npm run typecheck", { command: "npm run db:diff", expect_empty: true }],
};

interface RewrittenFixture {
  fork: string;
  /** Upstream commit equivalent to the one the fork last merged, on the rewritten history. */
  rewrittenBase: string;
  /** The only new upstream commit after the rewrite. */
  upstreamTip: string;
  forkMain: string;
  cleanup: () => void;
}

/**
 * Upstream has A-B; the fork cloned at B and diverged. Upstream then recreates
 * its history as A'-B' (same trees, new SHAs) and adds C. The fork records
 * B' as `base` in a committed .upstream/config.json.
 */
function buildRewrittenFixture(): RewrittenFixture {
  const { root, cleanup } = tempDir();
  const up = join(root, "up");
  const fork = join(root, "fork");

  initRepo(up);
  const a = commitFiles(up, { "shared.txt": "line1\nline2\nline3\n", "a.txt": "a\n" }, "A");
  const b = commitFiles(up, { "b.txt": "b\n" }, "B");

  g(root, "clone", "-q", "-o", "upstream", up, fork);
  configureRepo(fork);
  commitFiles(fork, { "shared.txt": "line1-fork\nline2\nline3\n", "fork.txt": "fork\n" }, "fork change");

  // Rewrite upstream history: same trees, different commits.
  g(up, "checkout", "-q", "--orphan", "rewritten", a);
  g(up, "commit", "-q", "-m", "A (rewritten)");
  g(up, "checkout", "-q", b, "--", ".");
  g(up, "commit", "-q", "-m", "B (rewritten)");
  const rewrittenBase = g(up, "rev-parse", "HEAD");
  assert.notEqual(rewrittenBase, b);
  assert.equal(g(up, "rev-parse", `${rewrittenBase}^{tree}`), g(up, "rev-parse", `${b}^{tree}`));
  const upstreamTip = commitFiles(
    up,
    {
      "shared.txt": "line1-up\nline2\nline3\n",
      "newfile.txt": "new\n",
      "migrations/20990101000000_upstream.sql": "select 1;\n",
    },
    "C",
  );
  g(up, "checkout", "-q", "-B", "main");

  const forkMain = commitFiles(
    fork,
    {
      ".upstream/config.json":
        JSON.stringify(
          {
            _comment: ["fixture"],
            base: rewrittenBase,
            paths: [{ path: "migrations/**", policy: "ours", why: "our migrations" }],
          },
          null,
          2,
        ) + "\n",
    },
    "add upstream config",
  );

  return { fork, rewrittenBase, upstreamTip, forkMain, cleanup };
}

test("loadConfig normalizes a hand-written config with path rules", () => {
  const { root, cleanup } = tempDir();
  try {
    mkdirSync(join(root, ".upstream"));
    writeFileSync(join(root, ".upstream", "config.json"), JSON.stringify(handWrittenConfig, null, 2));

    const config = loadConfig(root);
    assert.ok(config);
    assert.equal(config.remote, "upstream");
    assert.equal(config.branch, "main");
    assert.deepEqual(config.categories, {});
    assert.deepEqual(config._comment, handWrittenConfig._comment);
    assert.deepEqual(config.verify, handWrittenConfig.verify);

    const policies = getEffectivePolicies(config);
    assert.deepEqual(policies.always_ours, ["db/migrations/**", "db/seed.sql"]);
    assert.deepEqual(policies.always_theirs, []);
    assert.deepEqual(policies.manual_review, ["db/schema/**", "package.json"]);

    assert.equal(getPolicyForFile("db/migrations/2026_x.sql", config), "ours");
    assert.equal(getPolicyForFile("db/schema/03-accounts.sql", config), "manual");
    assert.equal(getPolicyForFile("src/app/page.tsx", config), null);
  } finally {
    cleanup();
  }
});

test("loadConfig still reads the legacy policies map alongside paths", () => {
  const { root, cleanup } = tempDir();
  try {
    mkdirSync(join(root, ".upstream"));
    writeFileSync(
      join(root, ".upstream", "config.json"),
      JSON.stringify({
        policies: { always_ours: ["legacy/**"], always_theirs: ["vendor/**"], manual_review: [] },
        paths: [{ path: "db/migrations/**", policy: "ours" }],
      }),
    );

    const config = loadConfig(root);
    assert.ok(config);
    assert.equal(getPolicyForFile("legacy/x.ts", config), "ours");
    assert.equal(getPolicyForFile("vendor/x.ts", config), "theirs");
    assert.equal(getPolicyForFile("db/migrations/1.sql", config), "ours");
  } finally {
    cleanup();
  }
});

test("init with remote_url preserves hand-written keys and does not shadow .upstream/config.json", async () => {
  const { root, cleanup } = tempDir();
  try {
    initRepo(root);
    mkdirSync(join(root, ".upstream"));
    const configPath = join(root, ".upstream", "config.json");
    writeFileSync(configPath, JSON.stringify(handWrittenConfig, null, 2) + "\n");

    const result = await call("upstream_status", { remote_url: "https://example.com/kit.git" }, root);
    assert.equal(result.ok, true, text(result));

    const saved = JSON.parse(readFileSync(configPath, "utf-8"));
    assert.deepEqual(saved._comment, handWrittenConfig._comment);
    assert.deepEqual(saved.paths, handWrittenConfig.paths);
    assert.deepEqual(saved.verify, handWrittenConfig.verify);
    assert.equal(saved.remote, "upstream");
    assert.equal(saved.branch, "main");
    assert.equal("policies" in saved, false, "policies were not passed, so none are written");
    assert.equal("categories" in saved, false);

    assert.equal(existsSync(join(getZedSuperDevDir(root), "config.json")), false);
    assert.equal(g(root, "remote", "get-url", "upstream"), "https://example.com/kit.git");
  } finally {
    cleanup();
  }
});

test("an option-like remote name is rejected with the config file named", async () => {
  const { root, cleanup } = tempDir();
  try {
    mkdirSync(join(root, ".upstream"));
    writeFileSync(join(root, ".upstream", "config.json"), JSON.stringify({ remote: "--upload-pack=x" }));

    const result = await call("upstream_status", { verbose: false }, root);
    assert.equal(result.ok, false);
    assert.match(text(result), /\.upstream[/\\]config\.json/);
    assert.match(text(result), /remote/);
    assert.doesNotMatch(text(result), /undefined/);
  } finally {
    cleanup();
  }
});

test("rewritten upstream history: recorded base gives a real two-parent merge of only new commits", async () => {
  const fx = buildRewrittenFixture();
  try {
    // HEAD and upstream/main share no history; only the recorded base makes this work.
    const status = await call("upstream_status", { verbose: true }, fx.fork);
    assert.equal(status.ok, true, text(status));
    assert.match(text(status), /Commits behind: 1\n/);
    assert.match(text(status), /recorded base from config/);

    const started = await call("upstream_status", { start_merge: true, merge_branch: "sync" }, fx.fork);
    assert.equal(started.ok, true, text(started));
    assert.equal(g(fx.fork, "branch", "--show-current"), "sync");

    const state = loadMergeState(fx.fork);
    assert.ok(state);
    assert.deepEqual(state.conflicts, ["shared.txt"]);
    assert.equal(state.upstreamSha, fx.upstreamTip);
    assert.equal(state.base, fx.rewrittenBase);
    assert.equal(state.baseSource, "config");
    assert.equal(state.createdBranch, true);
    assert.ok(state.allChangedFiles.includes("newfile.txt"));
    assert.equal(state.allChangedFiles.includes("fork.txt"), false, "fork-only files are not upstream changes");

    // Conflict stages exist, so --ours/--theirs work like a normal merge.
    g(fx.fork, "checkout", "--theirs", "--", "shared.txt");
    assert.equal(readFileSync(join(fx.fork, "shared.txt"), "utf-8"), "line1-up\nline2\nline3\n");
    g(fx.fork, "checkout", "--ours", "--", "shared.txt");
    assert.equal(readFileSync(join(fx.fork, "shared.txt"), "utf-8"), "line1-fork\nline2\nline3\n");
    assert.match(g(fx.fork, "status"), /All conflicts fixed but you are still merging|You have unmerged paths/);

    const resolved = await call(
      "upstream_resolve_file",
      { file: "shared.txt", strategy: "manual", manual_content: "line1-both\nline2\nline3\n" },
      fx.fork,
    );
    assert.equal(resolved.ok, true, text(resolved));

    const done = await call("upstream_complete", { message: "chore: sync upstream" }, fx.fork);
    assert.equal(done.ok, true, text(done));

    const parents = g(fx.fork, "rev-list", "--parents", "-n", "1", "HEAD").split(" ");
    assert.equal(parents.length, 3, "merge commit has two parents");
    assert.equal(parents[1], fx.forkMain);
    assert.equal(parents[2], fx.upstreamTip);
    assert.equal(g(fx.fork, "branch", "--show-current"), "sync", "complete stays on the merge branch");
    assert.equal(g(fx.fork, "rev-parse", "main"), fx.forkMain, "main is untouched");
    assert.equal(loadMergeState(fx.fork), null);

    // The recorded base is now stale: merge-base takes over.
    const config = loadConfig(fx.fork);
    assert.ok(config);
    const base = await resolveBase(config, fx.fork);
    assert.equal(base.source, "merge-base");
    assert.equal(base.sha, fx.upstreamTip);

    const after = await call("upstream_status", {}, fx.fork);
    assert.match(text(after), /Commits behind: 0\n/);
  } finally {
    fx.cleanup();
  }
});

test("resolve_batch ours removes an upstream-added, non-conflicted file under an ours path", async () => {
  const fx = buildRewrittenFixture();
  try {
    const started = await call("upstream_status", { start_merge: true }, fx.fork);
    assert.equal(started.ok, true, text(started));
    const mergeBranch = g(fx.fork, "branch", "--show-current");
    assert.match(mergeBranch, /^upstream-merge-/);

    const migration = "migrations/20990101000000_upstream.sql";
    const state = loadMergeState(fx.fork);
    assert.ok(state);
    assert.ok(state.allChangedFiles.includes(migration));
    assert.equal(state.conflicts.includes(migration), false);

    const batch = await call("upstream_resolve_batch", { strategy: "ours" }, fx.fork);
    assert.equal(batch.ok, true, text(batch));
    assert.match(text(batch), /20990101000000_upstream\.sql \(removed\)/);
    assert.equal(existsSync(join(fx.fork, migration)), false);
    assert.equal(g(fx.fork, "ls-files", "--", "migrations"), "");

    // Abort returns to main and deletes the branch the tool created.
    const aborted = await call("upstream_abort", {}, fx.fork);
    assert.equal(aborted.ok, true, text(aborted));
    assert.equal(g(fx.fork, "branch", "--show-current"), "main");
    assert.equal(g(fx.fork, "branch", "--list", mergeBranch), "");
    assert.equal(g(fx.fork, "status", "--porcelain", "--untracked-files=no"), "");
  } finally {
    fx.cleanup();
  }
});

test("untracked files neither block start_merge nor get committed; messages are literal", async () => {
  const { root, cleanup } = tempDir();
  try {
    const up = join(root, "up");
    const fork = join(root, "fork");
    initRepo(up);
    commitFiles(up, { "base.txt": "base\n" }, "initial");
    g(root, "clone", "-q", "-o", "upstream", up, fork);
    configureRepo(fork);
    // An empty committed config: remote and branch fall back to upstream/main.
    const forkMain = commitFiles(fork, { ".upstream/config.json": "{}\n", "mine.txt": "mine\n" }, "fork");
    const upstreamTip = commitFiles(up, { "up.txt": "up\n" }, "upstream change");

    writeFileSync(join(fork, "scratch.txt"), "do not commit me\n");

    const started = await call("upstream_status", { start_merge: true }, fork);
    assert.equal(started.ok, true, text(started));
    assert.match(text(started), /git merge-base/);
    const mergeBranch = g(fork, "branch", "--show-current");

    const message = 'chore: merge $HOME `echo pwned` "quoted" \'single\'';
    const done = await call("upstream_complete", { message }, fork);
    assert.equal(done.ok, true, text(done));

    assert.equal(g(fork, "log", "-1", "--format=%B"), message);
    const parents = g(fork, "rev-list", "--parents", "-n", "1", "HEAD").split(" ");
    assert.deepEqual(parents.slice(1), [forkMain, upstreamTip]);
    assert.equal(g(fork, "ls-files", "--", "scratch.txt"), "");
    assert.equal(readFileSync(join(fork, "scratch.txt"), "utf-8"), "do not commit me\n");
    assert.equal(g(fork, "branch", "--show-current"), mergeBranch);
    assert.equal(g(fork, "rev-parse", "main"), forkMain);
  } finally {
    cleanup();
  }
});

test("verify runs config gates and enforces expect_empty / expect_output", async () => {
  const { root, cleanup } = tempDir();
  try {
    mkdirSync(join(root, ".upstream"));
    writeFileSync(
      join(root, ".upstream", "config.json"),
      JSON.stringify({
        verify: [
          { command: "echo drift", expect_empty: true },
          { command: "echo 'Result: PASS'", expect_output: "Result: PASS" },
          { command: "echo nope", expect_output: "Result: PASS" },
          "true",
        ],
      }),
    );

    const result = await call("upstream_verify", {}, root);
    const out = text(result);
    assert.match(out, /`echo drift`\n\n❌ FAILED \(expected empty output\)/);
    assert.match(out, /`echo nope`\n\n❌ FAILED \(expected output to contain "Result: PASS"\)/);
    assert.equal(out.match(/✅ PASSED/g)?.length, 2);
    assert.match(out, /❌ Some checks failed\./);
  } finally {
    cleanup();
  }
});

test("strategy no longer offers rebase", async () => {
  await assert.rejects(
    () =>
      runUpstream(
        ["status", "--strategy", "rebase"],
        { projectRoot: process.cwd(), json: false },
        false,
      ),
    (err: unknown) => err instanceof CliError && err.exitCode === 2,
  );
});

/** Upstream and a fork cloned from it, both sharing `baseFiles`. */
function buildForkPair(baseFiles: Record<string, string>): {
  root: string;
  up: string;
  fork: string;
  cleanup: () => void;
} {
  const { root, cleanup } = tempDir();
  const up = join(root, "up");
  const fork = join(root, "fork");
  initRepo(up);
  commitFiles(up, baseFiles, "initial");
  g(root, "clone", "-q", "-o", "upstream", up, fork);
  configureRepo(fork);
  return { root, up, fork, cleanup };
}

test("resolve_batch by category only touches conflicts, not files that merged cleanly", async () => {
  const fx = buildForkPair({
    "a/package.json": "1\n2\n3\n4\n5\n",
    "b/package.json": "x\n",
  });
  try {
    commitFiles(
      fx.fork,
      {
        ".upstream/config.json": JSON.stringify({ categories: { dependencies: ["**/package.json"] } }) + "\n",
        "a/package.json": "1-fork\n2\n3\n4\n5\n",
        "b/package.json": "x-fork\n",
      },
      "fork",
    );
    commitFiles(fx.up, { "a/package.json": "1\n2\n3\n4\n5-up\n", "b/package.json": "x-up\n" }, "upstream");

    const started = await call("upstream_status", { start_merge: true }, fx.fork);
    assert.equal(started.ok, true, text(started));
    const state = loadMergeState(fx.fork);
    assert.ok(state);
    assert.deepEqual(state.conflicts, ["b/package.json"]);
    assert.ok(state.allChangedFiles.includes("a/package.json"));

    const batch = await call("upstream_resolve_batch", { strategy: "theirs", category: "dependencies" }, fx.fork);
    assert.equal(batch.ok, true, text(batch));
    assert.match(text(batch), /Files resolved: 1\n/);
    assert.equal(readFileSync(join(fx.fork, "b/package.json"), "utf-8"), "x-up\n");
    assert.equal(
      readFileSync(join(fx.fork, "a/package.json"), "utf-8"),
      "1-fork\n2\n3\n4\n5-up\n",
      "the clean three-way merge keeps the fork's change",
    );
  } finally {
    fx.cleanup();
  }
});

test("re-timestamping renames upstream-added migrations but leaves untracked local ones alone", async () => {
  const fx = buildForkPair({ "migrations/20000101000000_init.sql": "select 0;\n" });
  try {
    commitFiles(
      fx.fork,
      {
        ".upstream/config.json": JSON.stringify({ migrationsDir: "migrations" }) + "\n",
        "migrations/20300101000000_local.sql": "select 'local';\n",
      },
      "fork",
    );
    commitFiles(fx.up, { "migrations/20200101000000_up.sql": "-- 20200101000000_up\nselect 1;\n" }, "upstream");
    const wip = join(fx.fork, "migrations", "20250101000000_wip.sql");
    writeFileSync(wip, "-- 20250101000000 work in progress\n");

    const started = await call("upstream_status", { start_merge: true }, fx.fork);
    assert.equal(started.ok, true, text(started));

    const staged = g(fx.fork, "diff", "--cached", "--name-only", "HEAD", "--", "migrations").split("\n");
    assert.deepEqual(staged, ["migrations/20300101000001_up.sql"]);
    assert.equal(
      readFileSync(join(fx.fork, "migrations/20300101000001_up.sql"), "utf-8"),
      "-- 20300101000001_up\nselect 1;\n",
    );
    assert.equal(readFileSync(wip, "utf-8"), "-- 20250101000000 work in progress\n");
    assert.equal(g(fx.fork, "ls-files", "--", "migrations/20250101000000_wip.sql"), "");
  } finally {
    fx.cleanup();
  }
});

test("re-timestamping catches an upstream migration that git would detect as a rename", async () => {
  const body = "create table a (id int);\ncreate table b (id int);\ncreate table c (id int);\ncreate table d (id int);\n";
  const fx = buildForkPair({ "migrations/20000101000000_init.sql": body });
  try {
    commitFiles(
      fx.fork,
      {
        ".upstream/config.json": JSON.stringify({ migrationsDir: "migrations" }) + "\n",
        "migrations/20300101000000_local.sql": "select 'local';\n",
      },
      "fork",
    );
    commitFiles(
      fx.up,
      {
        "migrations/20000101000000_init.sql": null,
        "migrations/20200101000000_init.sql": body + "create table e (id int);\n",
      },
      "upstream renames init",
    );

    const started = await call("upstream_status", { start_merge: true }, fx.fork);
    assert.equal(started.ok, true, text(started));

    const added = g(fx.fork, "diff", "--cached", "--name-only", "--no-renames", "--diff-filter=A", "HEAD", "--", "migrations");
    assert.deepEqual(added.split("\n"), ["migrations/20300101000001_init.sql"]);
    assert.equal(existsSync(join(fx.fork, "migrations/20200101000000_init.sql")), false);
  } finally {
    fx.cleanup();
  }
});

test("resolve_batch ours restores the source of an upstream rename under an ours path", async () => {
  const body = "create table a (id int);\ncreate table b (id int);\ncreate table c (id int);\ncreate table d (id int);\n";
  const fx = buildForkPair({ "migrations/20000101000000_init.sql": body });
  try {
    commitFiles(
      fx.fork,
      {
        ".upstream/config.json":
          JSON.stringify({
            reTimestampMigrations: false,
            paths: [{ path: "migrations/**", policy: "ours", why: "our migrations" }],
          }) + "\n",
      },
      "fork",
    );
    commitFiles(
      fx.up,
      {
        "migrations/20000101000000_init.sql": null,
        "migrations/20200101000000_init.sql": body + "create table e (id int);\n",
      },
      "upstream renames init",
    );

    const started = await call("upstream_status", { start_merge: true }, fx.fork);
    assert.equal(started.ok, true, text(started));
    const state = loadMergeState(fx.fork);
    assert.ok(state);
    assert.ok(state.allChangedFiles.includes("migrations/20000101000000_init.sql"));

    const batch = await call("upstream_resolve_batch", { strategy: "ours" }, fx.fork);
    assert.equal(batch.ok, true, text(batch));
    assert.equal(g(fx.fork, "ls-files", "--", "migrations"), "migrations/20000101000000_init.sql");
    assert.equal(readFileSync(join(fx.fork, "migrations/20000101000000_init.sql"), "utf8"), body);
    assert.equal(existsSync(join(fx.fork, "migrations/20200101000000_init.sql")), false);
    assert.equal(g(fx.fork, "status", "--porcelain", "--untracked-files=no", "--", "migrations"), "");
  } finally {
    fx.cleanup();
  }
});

test("complete refuses to report success after the merge was aborted outside the tool", async () => {
  const fx = buildForkPair({ "base.txt": "base\n" });
  try {
    const forkMain = commitFiles(fx.fork, { ".upstream/config.json": "{}\n", "mine.txt": "mine\n" }, "fork");
    const upstreamTip = commitFiles(fx.up, { "up.txt": "up\n" }, "upstream");

    const started = await call("upstream_status", { start_merge: true, merge_branch: "main" }, fx.fork);
    assert.equal(started.ok, true, text(started));
    g(fx.fork, "merge", "--abort");

    const refused = await call("upstream_complete", {}, fx.fork);
    assert.equal(refused.ok, false, text(refused));
    assert.match(text(refused), /aborted or reset outside the tool/);
    assert.ok(loadMergeState(fx.fork), "tool state is kept so upstream_abort can clean up");
    assert.equal(g(fx.fork, "rev-parse", "HEAD"), forkMain);

    // A merge the user committed by hand is still recognised as done.
    g(fx.fork, "merge", "--no-ff", "--no-edit", "upstream/main");
    const done = await call("upstream_complete", {}, fx.fork);
    assert.equal(done.ok, true, text(done));
    assert.match(text(done), new RegExp(`Parents: ${forkMain} ${upstreamTip}`));
    assert.equal(loadMergeState(fx.fork), null);
  } finally {
    fx.cleanup();
  }
});

test("abort after a recorded-base merge with conflicts restores the fork exactly", async () => {
  const fx = buildRewrittenFixture();
  try {
    const started = await call("upstream_status", { start_merge: true, merge_branch: "sync" }, fx.fork);
    assert.equal(started.ok, true, text(started));
    assert.equal(loadMergeState(fx.fork)?.baseSource, "config");
    assert.match(g(fx.fork, "ls-files", "-u"), /shared\.txt/, "conflict stages exist");
    assert.ok(existsSync(join(fx.fork, ".git", "MERGE_HEAD")));

    const aborted = await call("upstream_abort", {}, fx.fork);
    assert.equal(aborted.ok, true, text(aborted));
    assert.match(text(aborted), /^Merge aborted\./);

    assert.equal(g(fx.fork, "branch", "--show-current"), "main");
    assert.equal(g(fx.fork, "branch", "--list", "sync"), "");
    assert.equal(g(fx.fork, "rev-parse", "HEAD"), fx.forkMain);
    assert.equal(g(fx.fork, "ls-files", "-u"), "");
    // Only the tool's own untracked .super-dev/.gitignore remains.
    assert.equal(g(fx.fork, "status", "--porcelain", "--untracked-files=no"), "");
    assert.equal(existsSync(join(fx.fork, ".git", "MERGE_HEAD")), false);
    assert.equal(readFileSync(join(fx.fork, "shared.txt"), "utf-8"), "line1-fork\nline2\nline3\n");
    assert.equal(existsSync(join(fx.fork, "newfile.txt")), false);
    assert.equal(loadMergeState(fx.fork), null);
  } finally {
    fx.cleanup();
  }
});

test("abort still cleans up a recorded-base merge whose MERGE_HEAD went missing", async () => {
  const fx = buildRewrittenFixture();
  try {
    const started = await call("upstream_status", { start_merge: true }, fx.fork);
    assert.equal(started.ok, true, text(started));
    unlinkSync(join(fx.fork, ".git", "MERGE_HEAD"));
    assert.match(g(fx.fork, "ls-files", "-u"), /shared\.txt/);

    const aborted = await call("upstream_abort", {}, fx.fork);
    assert.equal(aborted.ok, true, text(aborted));
    assert.match(text(aborted), /git reset --merge/);
    assert.equal(g(fx.fork, "branch", "--show-current"), "main");
    assert.equal(g(fx.fork, "rev-parse", "HEAD"), fx.forkMain);
    assert.equal(g(fx.fork, "ls-files", "-u"), "");
    assert.equal(g(fx.fork, "status", "--porcelain", "--untracked-files=no"), "");
    assert.equal(g(fx.fork, "branch", "--list", "upstream-merge-*"), "");
  } finally {
    fx.cleanup();
  }
});
// ---------------------------------------------------------------------------
// Baseline gates and diff-artifact approval
// ---------------------------------------------------------------------------

/** A fork one upstream commit behind, with `upstream` as its committed config. */
function buildGateFixture(upstream: Record<string, unknown>): {
  fork: string;
  forkMain: string;
  upstreamTip: string;
  cleanup: () => void;
} {
  const fx = buildForkPair({ "base.txt": "base\n" });
  const forkMain = commitFiles(
    fx.fork,
    {
      ".gitignore": "out/\n.gate-*\n",
      ".upstream/config.json": JSON.stringify(upstream, null, 2) + "\n",
      "mine.txt": "mine\n",
    },
    "fork",
  );
  const upstreamTip = commitFiles(fx.up, { "up.txt": "up\n" }, "upstream change");
  return { fork: fx.fork, forkMain, upstreamTip, cleanup: fx.cleanup };
}

test("baseline gates run on the pre-merge commit and see the phase", async () => {
  const fx = buildGateFixture({
    baseline: [
      "git rev-parse HEAD > .gate-baseline-sha",
      "echo $SUPER_DEV_UPSTREAM_PHASE > .gate-baseline-phase",
    ],
    verify: ["echo $SUPER_DEV_UPSTREAM_PHASE > .gate-verify-phase"],
  });
  try {
    const started = await call("upstream_status", { start_merge: true, merge_branch: "sync" }, fx.fork);
    assert.equal(started.ok, true, text(started));
    assert.match(text(started), /### Baseline/);
    assert.equal(readFileSync(join(fx.fork, ".gate-baseline-sha"), "utf-8").trim(), fx.forkMain);
    assert.equal(readFileSync(join(fx.fork, ".gate-baseline-phase"), "utf-8").trim(), "baseline");
    assert.equal(g(fx.fork, "rev-parse", "MERGE_HEAD"), fx.upstreamTip);

    const verified = await call("upstream_verify", {}, fx.fork);
    assert.match(text(verified), /✅ All checks passed!/);
    assert.equal(readFileSync(join(fx.fork, ".gate-verify-phase"), "utf-8").trim(), "verify");
  } finally {
    fx.cleanup();
  }
});

for (const [name, gate, pattern] of [
  ["a failing baseline gate", "echo broken && exit 1", /Baseline gates failed/],
  ["a baseline gate that modifies tracked files", "echo changed > mine.txt", /modified tracked files[\s\S]*mine\.txt/],
  [
    "a baseline gate that commits",
    "git -c user.name=t -c user.email=t@example.com commit --allow-empty -q -m snapshots",
    /moved HEAD/,
  ],
  ["a baseline gate that switches branches", "git checkout -q -b elsewhere", /moved HEAD[\s\S]*After: elsewhere/],
] as const) {
  test(`${name} starts nothing`, async () => {
    const fx = buildGateFixture({ baseline: [gate] });
    const movesHead = /moved HEAD/.test(pattern.source);
    try {
      const started = await call("upstream_status", { start_merge: true }, fx.fork);
      assert.equal(started.ok, false, text(started));
      assert.match(text(started), pattern);
      if (!movesHead) {
        assert.equal(g(fx.fork, "branch", "--show-current"), "main");
        assert.equal(g(fx.fork, "rev-parse", "HEAD"), fx.forkMain);
      }
      assert.equal(g(fx.fork, "branch", "--list", "upstream-merge-*"), "");
      assert.equal(existsSync(join(fx.fork, ".git", "MERGE_HEAD")), false);
      assert.equal(loadMergeState(fx.fork), null);
    } finally {
      fx.cleanup();
    }
  });
}

test("complete refuses until the user approves every diff artifact", async () => {
  const fx = buildGateFixture({
    verify: ["mkdir -p out/diff && printf one > out/diff/home-diff.png"],
    artifacts: "out/**/*-diff.png",
  });
  try {
    const started = await call("upstream_status", { start_merge: true }, fx.fork);
    assert.equal(started.ok, true, text(started));
    const startHead = g(fx.fork, "rev-parse", "HEAD");
    const artifact = join(fx.fork, "out", "diff", "home-diff.png");

    const verified = text(await call("upstream_verify", {}, fx.fork));
    assert.match(verified, /### Visual differences/);
    assert.ok(verified.includes(`${artifact} (NOT approved)`), verified);
    assert.doesNotMatch(verified, /All checks passed/);
    assert.match(verified, /1 visual difference\(s\) are regressions until the user approves them/);

    const refused = await call("upstream_complete", {}, fx.fork);
    assert.equal(refused.ok, false, text(refused));
    assert.ok(text(refused).includes(artifact), text(refused));
    assert.equal(g(fx.fork, "rev-parse", "HEAD"), startHead);

    const unknown = await call("upstream_complete", { approve_artifacts: ["out/diff/other-diff.png"] }, fx.fork);
    assert.equal(unknown.ok, false, text(unknown));
    assert.match(text(unknown), /not current diff artifacts[\s\S]*other-diff\.png/);
    assert.equal(g(fx.fork, "rev-parse", "HEAD"), startHead);

    const done = await call("upstream_complete", { approve_artifacts: [artifact] }, fx.fork);
    assert.equal(done.ok, true, text(done));
    assert.match(text(done), /Approved visual differences:\n  - out\/diff\/home-diff\.png/);
    const parents = g(fx.fork, "rev-list", "--parents", "-n", "1", "HEAD").split(" ");
    assert.deepEqual(parents.slice(1), [fx.forkMain, fx.upstreamTip]);
  } finally {
    fx.cleanup();
  }
});

test("an artifact that changed after approval needs approving again", async () => {
  const fx = buildGateFixture({ artifacts: ["out/**/*-diff.png"] });
  try {
    const started = await call("upstream_status", { start_merge: true }, fx.fork);
    assert.equal(started.ok, true, text(started));
    mkdirSync(join(fx.fork, "out", "diff"), { recursive: true });
    writeFileSync(join(fx.fork, "out", "diff", "first-diff.png"), "first");
    writeFileSync(join(fx.fork, "out", "diff", "second-diff.png"), "second");
    const startHead = g(fx.fork, "rev-parse", "HEAD");

    // Approves the first; refuses because the second is still unapproved.
    const partial = await call("upstream_complete", { approve_artifacts: ["out/diff/first-diff.png"] }, fx.fork);
    assert.equal(partial.ok, false, text(partial));
    assert.match(text(partial), /second-diff\.png/);
    assert.doesNotMatch(text(partial), /first-diff\.png/);
    assert.ok(loadMergeState(fx.fork)?.approvedArtifacts?.["out/diff/first-diff.png"]);

    writeFileSync(join(fx.fork, "out", "diff", "first-diff.png"), "first, regenerated");
    const verified = text(await call("upstream_verify", { commands: ["true"] }, fx.fork));
    assert.match(verified, /first-diff\.png \(NOT approved\)/);

    const stale = await call("upstream_complete", { approve_artifacts: ["out/diff/second-diff.png"] }, fx.fork);
    assert.equal(stale.ok, false, text(stale));
    assert.match(text(stale), /first-diff\.png/);
    assert.doesNotMatch(text(stale), /second-diff\.png/);
    assert.equal(g(fx.fork, "rev-parse", "HEAD"), startHead);

    const done = await call("upstream_complete", { approve_artifacts: ["out/diff/first-diff.png"] }, fx.fork);
    assert.equal(done.ok, true, text(done));
  } finally {
    fx.cleanup();
  }
});

test("validateConfig rejects artifact globs that leave the project root", () => {
  for (const artifacts of ["../shots/*.png", "/tmp/shots/*.png", ["out/*.png", "out/../../x.png"]]) {
    const problem = validateConfig(normalizeConfig({ artifacts }));
    assert.match(problem ?? "", /"artifacts"/, JSON.stringify(artifacts));
  }
  assert.equal(validateConfig(normalizeConfig({ artifacts: ["out/**/*-diff.png"] })), null);
  assert.match(validateConfig(normalizeConfig({ baseline: "npm test" })) ?? "", /"baseline"/);
});

test("a ./-prefixed artifact glob still gates complete", async () => {
  const fx = buildGateFixture({ artifacts: "./out/**/*-diff.png" });
  try {
    const started = await call("upstream_status", { start_merge: true }, fx.fork);
    assert.equal(started.ok, true, text(started));
    mkdirSync(join(fx.fork, "out", "diff"), { recursive: true });
    writeFileSync(join(fx.fork, "out", "diff", "home-diff.png"), "one");
    const startHead = g(fx.fork, "rev-parse", "HEAD");

    const verified = text(await call("upstream_verify", { commands: ["true"] }, fx.fork));
    assert.match(verified, /home-diff\.png \(NOT approved\)/);

    const refused = await call("upstream_complete", {}, fx.fork);
    assert.equal(refused.ok, false, text(refused));
    assert.equal(g(fx.fork, "rev-parse", "HEAD"), startHead);

    const done = await call("upstream_complete", { approve_artifacts: ["./out/diff/home-diff.png"] }, fx.fork);
    assert.equal(done.ok, true, text(done));
  } finally {
    fx.cleanup();
  }
});

for (const [name, artifacts] of [
  ["a number", 5],
  ["an object", {}],
  ["an empty array", []],
  ["an empty string", ""],
] as const) {
  test(`artifacts set to ${name} mid-merge fails closed in verify and complete`, async () => {
    const fx = buildGateFixture({ artifacts: "out/**/*-diff.png" });
    try {
      const started = await call("upstream_status", { start_merge: true }, fx.fork);
      assert.equal(started.ok, true, text(started));
      const startHead = g(fx.fork, "rev-parse", "HEAD");
      writeFileSync(join(fx.fork, ".upstream", "config.json"), JSON.stringify({ artifacts }) + "\n");

      const verified = await call("upstream_verify", { commands: ["true"] }, fx.fork);
      assert.equal(verified.ok, false, text(verified));
      assert.match(text(verified), /"artifacts"/);

      const refused = await call("upstream_complete", {}, fx.fork);
      assert.equal(refused.ok, false, text(refused));
      assert.match(text(refused), /"artifacts"/);
      assert.equal(g(fx.fork, "rev-parse", "HEAD"), startHead);
    } finally {
      fx.cleanup();
    }
  });
}

test("start_merge refuses a malformed artifacts value", async () => {
  const fx = buildGateFixture({ artifacts: 5 });
  try {
    const started = await call("upstream_status", { start_merge: true }, fx.fork);
    assert.equal(started.ok, false, text(started));
    assert.match(text(started), /"artifacts"/);
    assert.equal(loadMergeState(fx.fork), null);
  } finally {
    fx.cleanup();
  }
});

for (const [name, config] of [
  ["removed from the config", "{}\n"],
  ["in a config that no longer parses", "{ not json\n"],
] as const) {
  test(`artifact globs ${name} mid-merge still gate complete`, async () => {
    const fx = buildGateFixture({ artifacts: "out/**/*-diff.png" });
    try {
      const started = await call("upstream_status", { start_merge: true }, fx.fork);
      assert.equal(started.ok, true, text(started));
      assert.deepEqual(loadMergeState(fx.fork)?.artifactGlobs, ["out/**/*-diff.png"]);
      mkdirSync(join(fx.fork, "out", "diff"), { recursive: true });
      writeFileSync(join(fx.fork, "out", "diff", "home-diff.png"), "one");
      writeFileSync(join(fx.fork, ".upstream", "config.json"), config);
      const startHead = g(fx.fork, "rev-parse", "HEAD");

      const verified = text(await call("upstream_verify", { commands: ["true"] }, fx.fork));
      assert.match(verified, /home-diff\.png \(NOT approved\)/);

      const refused = await call("upstream_complete", {}, fx.fork);
      assert.equal(refused.ok, false, text(refused));
      assert.match(text(refused), /home-diff\.png/);
      assert.equal(g(fx.fork, "rev-parse", "HEAD"), startHead);
    } finally {
      fx.cleanup();
    }
  });
}

test("validateConfig rejects artifact globs that would match nothing", () => {
  for (const artifacts of [5, {}, [], "", "./", "out//*.png", "out/./*.png", "out/", "out\\*.png"]) {
    const problem = validateConfig(normalizeConfig({ artifacts }));
    assert.match(problem ?? "", /"artifacts"/, JSON.stringify(artifacts));
  }
  assert.equal(validateConfig(normalizeConfig({ artifacts: "./out/**/*-diff.png" })), null);
});

test("init with remote_url on a fresh repo creates .super-dev/config.json and .super-dev/.gitignore without modifying root .gitignore", async () => {
  const { root, cleanup } = tempDir();
  try {
    initRepo(root);
    writeFileSync(join(root, ".gitignore"), "node_modules/\n");

    const result = await call("upstream_status", { remote_url: "https://example.com/kit.git" }, root);
    assert.equal(result.ok, true, text(result));
    assert.match(text(result), /\.super-dev[/\\]config\.json/);

    const configPath = join(getSuperDevDir(root), "config.json");
    assert.ok(existsSync(configPath));
    const saved = JSON.parse(readFileSync(configPath, "utf-8"));
    assert.equal(saved.upstream.remote, "upstream");
    assert.equal(saved.upstream.branch, "main");
    assert.deepEqual(saved.upstream.paths, []);

    const superDevGitignore = readFileSync(getSuperDevGitignorePath(root), "utf-8");
    for (const entry of SUPER_DEV_GITIGNORE_ENTRIES) {
      assert.ok(superDevGitignore.includes(entry));
    }

    assert.equal(readFileSync(join(root, ".gitignore"), "utf-8"), "node_modules/\n");
    assert.equal(existsSync(join(root, ".zed")), false);
    assert.equal(existsSync(join(root, ".upstream")), false);
  } finally {
    cleanup();
  }
});

test("init with remote_url preserves hand-written keys in .super-dev/config.json", async () => {
  const { root, cleanup } = tempDir();
  try {
    initRepo(root);
    mkdirSync(getSuperDevDir(root), { recursive: true });
    const configPath = join(getSuperDevDir(root), "config.json");
    writeFileSync(
      configPath,
      JSON.stringify(
        {
          architecture: { source: "docs/arch", reference: "AGENTS.md" },
          upstream: handWrittenConfig,
        },
        null,
        2,
      ) + "\n",
    );

    const result = await call("upstream_status", { remote_url: "https://example.com/kit.git" }, root);
    assert.equal(result.ok, true, text(result));

    const saved = JSON.parse(readFileSync(configPath, "utf-8"));
    assert.deepEqual(saved.architecture, { source: "docs/arch", reference: "AGENTS.md" });
    assert.deepEqual(saved.upstream._comment, handWrittenConfig._comment);
    assert.deepEqual(saved.upstream.paths, handWrittenConfig.paths);
    assert.deepEqual(saved.upstream.verify, handWrittenConfig.verify);
    assert.equal(saved.upstream.remote, "upstream");
    assert.equal(saved.upstream.branch, "main");
  } finally {
    cleanup();
  }
});

test("committed .super-dev/config.json and .super-dev/.gitignore keep git status clean across start_merge and upstream_complete", async () => {
  const { root, cleanup } = tempDir();
  try {
    const up = join(root, "up");
    const fork = join(root, "fork");
    initRepo(up);
    commitFiles(up, { "base.txt": "base\n" }, "initial");
    g(root, "clone", "-q", "-o", "upstream", up, fork);
    configureRepo(fork);

    commitFiles(
      fork,
      {
        ".gitignore": "node_modules/\n",
        ".super-dev/config.json":
          JSON.stringify(
            {
              upstream: {
                remote: "upstream",
                branch: "main",
                paths: [],
              },
            },
            null,
            2,
          ) + "\n",
        ".super-dev/.gitignore": SUPER_DEV_GITIGNORE_ENTRIES.join("\n") + "\n",
        "mine.txt": "mine\n",
      },
      "commit .super-dev config and gitignore",
    );

    commitFiles(up, { "up.txt": "up\n" }, "upstream change");

    assert.equal(g(fork, "status", "--porcelain"), "", "clean before start_merge");

    const started = await call("upstream_status", { start_merge: true, merge_branch: "sync" }, fork);
    assert.equal(started.ok, true, text(started));

    // Merge state exists at .super-dev/merge-state.json and is ignored by .super-dev/.gitignore
    assert.ok(existsSync(join(fork, ".super-dev", "merge-state.json")));
    // No untracked files (only the staged merge change up.txt)
    assert.equal(g(fork, "status", "--porcelain"), "A  up.txt");
    assert.equal(readFileSync(join(fork, ".gitignore"), "utf-8"), "node_modules/\n");
    assert.equal(existsSync(join(fork, ".zed")), false);
    assert.equal(existsSync(join(fork, ".upstream")), false);

    const done = await call("upstream_complete", { message: "chore: sync upstream" }, fork);
    assert.equal(done.ok, true, text(done));

    assert.equal(existsSync(join(fork, ".super-dev", "merge-state.json")), false);
    assert.equal(g(fork, "status", "--porcelain"), "", "completely clean after upstream_complete");
  } finally {
    cleanup();
  }
});

// ---------------------------------------------------------------------------
// Temporary fixes registry (temp add / list / remove)
// ---------------------------------------------------------------------------

interface TempFixFixture {
  repo: string;
  fixSha: string;
  configPath: string;
  cleanup: () => void;
}

function buildTempFixFixture(): TempFixFixture {
  const { root, cleanup } = tempDir();
  const repo = join(root, "repo");
  initRepo(repo);
  commitFiles(
    repo,
    {
      ".super-dev/config.json":
        JSON.stringify(
          {
            upstream: {
              _comment: "Hand-written.",
              remote: "upstream",
              branch: "main",
              paths: [{ path: "db/**", policy: "ours" }],
            },
          },
          null,
          2,
        ) + "\n",
      ".super-dev/.gitignore": SUPER_DEV_GITIGNORE_ENTRIES.join("\n") + "\n",
      "lib/vendor.js": "export const x = null.y;\n",
    },
    "init",
  );
  const fixSha = commitFiles(
    repo,
    { "lib/vendor.js": "export const x = null?.y;\n", "lib/other.js": "export {};\n" },
    "fix: guard vendor null deref",
  );
  return { repo, fixSha, configPath: join(repo, ".super-dev", "config.json"), cleanup };
}

function readUpstreamSection(configPath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(configPath, "utf-8")).upstream as Record<string, unknown>;
}

test("temp add stores full SHAs and addedAt and preserves other upstream keys", async () => {
  const { repo, fixSha, configPath, cleanup } = buildTempFixFixture();
  try {
    const res = await upstreamTempAdd(
      {
        id: "vendor-null",
        reason: "Vendor crashes on null",
        commits: [fixSha.slice(0, 8), fixSha],
        pr: 123,
        upstream_commit: "deadbeef",
        test_command: "node test/null.js",
      },
      { projectRoot: repo },
    );
    assert.equal(res.ok, true, res.text);
    assert.deepEqual(res.data?.warnings, []);
    assert.deepEqual(res.data?.files, ["lib/other.js", "lib/vendor.js"]);

    const upstream = readUpstreamSection(configPath);
    assert.equal(upstream._comment, "Hand-written.");
    assert.deepEqual(upstream.paths, [{ path: "db/**", policy: "ours" }]);
    const fixes = upstream.tempFixes as Array<Record<string, unknown>>;
    assert.equal(fixes.length, 1);
    assert.equal(fixes[0].id, "vendor-null");
    assert.deepEqual(fixes[0].commits, [fixSha], "full SHA, deduplicated");
    assert.deepEqual(fixes[0].removeWhen, { upstreamCommit: "deadbeef", pr: 123 });
    assert.equal(fixes[0].testCommand, "node test/null.js");
    assert.ok(!Number.isNaN(Date.parse(String(fixes[0].addedAt))));
    assert.equal(validateConfig(normalizeConfig(upstream)), null);
    assert.equal(readFileSync(join(repo, "lib", "vendor.js"), "utf-8"), "export const x = null?.y;\n");
  } finally {
    cleanup();
  }
});

test("temp add without a test command succeeds with a NO_TEST_COMMAND warning", async () => {
  const { repo, fixSha, cleanup } = buildTempFixFixture();
  try {
    const res = await upstreamTempAdd(
      { id: "no-test", reason: "Bug", commits: [fixSha] },
      { projectRoot: repo },
    );
    assert.equal(res.ok, true, res.text);
    assert.deepEqual(res.data?.warnings, ["NO_TEST_COMMAND"]);
    assert.match(res.text, /No --test-command given/);
    assert.match(res.text, /temp remove no-test/);
    assert.match(res.text, /--test-command/);
  } finally {
    cleanup();
  }
});

test("temp add rejects duplicate ids, unknown commits, and invalid ids", async () => {
  const { repo, fixSha, configPath, cleanup } = buildTempFixFixture();
  try {
    const first = await upstreamTempAdd({ id: "dup", reason: "Bug", commits: [fixSha] }, { projectRoot: repo });
    assert.equal(first.ok, true, first.text);

    const dup = await upstreamTempAdd({ id: "dup", reason: "Bug", commits: [fixSha] }, { projectRoot: repo });
    assert.equal(dup.ok, false);
    assert.equal(dup.errorCode, "TEMP_FIX_EXISTS");
    assert.equal(dup.exitCode, 1);

    const missing = await upstreamTempAdd(
      { id: "other", reason: "Bug", commits: ["0123456789abcdef0123456789abcdef01234567"] },
      { projectRoot: repo },
    );
    assert.equal(missing.errorCode, "COMMIT_NOT_FOUND");
    assert.equal(missing.exitCode, 1);

    for (const id of ["", "-bad", "has space", "a/b"]) {
      const bad = await upstreamTempAdd({ id, reason: "Bug", commits: [fixSha] }, { projectRoot: repo });
      assert.equal(bad.errorCode, "INVALID_ARGUMENT", `id ${JSON.stringify(id)}`);
      assert.equal(bad.exitCode, 2);
    }
    const noReason = await upstreamTempAdd({ id: "x", reason: " ", commits: [fixSha] }, { projectRoot: repo });
    assert.equal(noReason.errorCode, "INVALID_ARGUMENT");
    const noCommits = await upstreamTempAdd({ id: "x", reason: "Bug", commits: [] }, { projectRoot: repo });
    assert.equal(noCommits.errorCode, "INVALID_ARGUMENT");

    const fixes = readUpstreamSection(configPath).tempFixes as unknown[];
    assert.equal(fixes.length, 1, "failed adds leave the registry untouched");
  } finally {
    cleanup();
  }
});

test("temp commands report CONFIG_NOT_FOUND without an upstream config", async () => {
  const { root, cleanup } = tempDir();
  try {
    initRepo(root);
    commitFiles(root, { "a.txt": "a\n" }, "init");
    const res = await upstreamTempList({}, { projectRoot: root });
    assert.equal(res.errorCode, "CONFIG_NOT_FOUND");
    assert.equal(res.exitCode, 1);
  } finally {
    cleanup();
  }
});

test("temp list shows derived files and marks commits that no longer resolve", async () => {
  const { repo, fixSha, configPath, cleanup } = buildTempFixFixture();
  try {
    const empty = await upstreamTempList({}, { projectRoot: repo });
    assert.equal(empty.ok, true);
    assert.deepEqual(empty.data?.tempFixes, []);
    assert.match(empty.text, /temp add/);

    await upstreamTempAdd({ id: "vendor-null", reason: "Bug", commits: [fixSha] }, { projectRoot: repo });
    const upstream = readUpstreamSection(configPath);
    (upstream.tempFixes as unknown[]).push({
      id: "gone",
      reason: "Commit was rewritten",
      commits: ["0123456789abcdef0123456789abcdef01234567"],
    });
    writeFileSync(configPath, JSON.stringify({ upstream }, null, 2) + "\n");

    const res = await upstreamTempList({}, { projectRoot: repo });
    assert.equal(res.ok, true, res.text);
    const listed = res.data?.tempFixes as Array<{ id: string; files: string[] }>;
    assert.deepEqual(listed.map((f) => f.id), ["vendor-null", "gone"]);
    assert.deepEqual(listed[0].files, ["lib/other.js", "lib/vendor.js"]);
    assert.deepEqual(listed[1].files, []);
    assert.match(res.text, /lib\/vendor\.js/);
    assert.match(res.text, /\(missing\)/);
    assert.match(res.text, /Test command: none/);
  } finally {
    cleanup();
  }
});

test("temp remove deletes only the registry entry and touches no other file", async () => {
  const { repo, fixSha, configPath, cleanup } = buildTempFixFixture();
  try {
    const added = await upstreamTempAdd({ id: "vendor-null", reason: "Bug", commits: [fixSha] }, { projectRoot: repo });
    assert.equal(added.ok, true, added.text);
    g(repo, "add", "-A");
    g(repo, "commit", "-q", "-m", "register temp fix");
    const head = g(repo, "rev-parse", "HEAD");
    const vendorBefore = readFileSync(join(repo, "lib", "vendor.js"), "utf-8");

    const res = await upstreamTempRemove({ id: "vendor-null" }, { projectRoot: repo });
    assert.equal(res.ok, true, res.text);
    assert.match(res.text, /NOT reverted/);
    assert.equal((res.data?.removed as { id: string }).id, "vendor-null");

    assert.equal(g(repo, "status", "--porcelain"), "M .super-dev/config.json");
    assert.equal(g(repo, "rev-parse", "HEAD"), head);
    assert.equal(readFileSync(join(repo, "lib", "vendor.js"), "utf-8"), vendorBefore);
    const upstream = readUpstreamSection(configPath);
    assert.deepEqual(upstream.tempFixes, []);
    assert.equal(upstream._comment, "Hand-written.");

    const unknown = await upstreamTempRemove({ id: "vendor-null" }, { projectRoot: repo });
    assert.equal(unknown.errorCode, "TEMP_FIX_NOT_FOUND");
    assert.equal(unknown.exitCode, 1);
  } finally {
    cleanup();
  }
});

test("validateConfig rejects malformed tempFixes entries", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const good = { id: "a", reason: "r", commits: [sha] };
  assert.equal(validateConfig(normalizeConfig({ tempFixes: [good] })), null);
  assert.equal(
    validateConfig(normalizeConfig({ tempFixes: [{ ...good, removeWhen: { pr: 7, upstreamCommit: "abc123" } }] })),
    null,
  );
  assert.match(validateConfig(normalizeConfig({ tempFixes: {} })) ?? "", /"tempFixes" must be an array/);
  assert.match(validateConfig(normalizeConfig({ tempFixes: [{ id: "a", reason: "r" }] })) ?? "", /"commits"/);
  assert.match(validateConfig(normalizeConfig({ tempFixes: [{ ...good, commits: [] }] })) ?? "", /"commits"/);
  assert.match(validateConfig(normalizeConfig({ tempFixes: [{ ...good, commits: ["--upload-pack=x"] }] })) ?? "", /"commits"/);
  assert.match(validateConfig(normalizeConfig({ tempFixes: [good, good] })) ?? "", /duplicate id/);
  assert.match(validateConfig(normalizeConfig({ tempFixes: [{ ...good, id: "-x" }] })) ?? "", /"id"/);
  assert.match(validateConfig(normalizeConfig({ tempFixes: [{ ...good, reason: "" }] })) ?? "", /"reason"/);
  assert.match(validateConfig(normalizeConfig({ tempFixes: [{ ...good, removeWhen: { pr: 1.5 } }] })) ?? "", /removeWhen\.pr/);
  assert.match(validateConfig(normalizeConfig({ tempFixes: [{ ...good, removeWhen: { pr: 0 } }] })) ?? "", /removeWhen\.pr/);
  assert.match(
    validateConfig(normalizeConfig({ tempFixes: [{ ...good, removeWhen: { upstreamCommit: "a..b" } }] })) ?? "",
    /removeWhen\.upstreamCommit/,
  );
  assert.match(validateConfig(normalizeConfig({ tempFixes: [{ ...good, testCommand: 5 }] })) ?? "", /testCommand/);
});

// ---------------------------------------------------------------------------
// Temporary fix detection (status / --verify-temp / verify)
// ---------------------------------------------------------------------------

type TempFixData = {
  id: string;
  verdict: string;
  evidence: string[];
  files: string[];
  overlappingFiles: string[];
  patchIdMatches: { fixSha: string; upstreamSha: string }[];
  contentMatches: string[];
  referenceLanded: { kind: string; ref: string; upstreamSha?: string } | null;
  test: { ran: boolean; result?: string; detail?: string };
};

function vendorFile(line2: string, line9 = "nine"): string {
  return ["one", line2, "three", "four", "five", "six", "seven", "eight", line9, ""].join("\n");
}

/** Exit 0 means the bug is absent: the fork's guard or upstream's lib/guard.js. */
const BUG_ABSENT_TEST = `grep -qF "?.y" lib/vendor.js || test -f lib/guard.js`;

interface DetectFixture {
  root: string;
  up: string;
  fork: string;
  fixSha: string;
  cleanup: () => void;
}

/** Upstream with lib/vendor.js; a fork that committed a super-dev config and a one-line fix. */
function buildDetectFixture(): DetectFixture {
  const fx = buildForkPair({ "lib/vendor.js": vendorFile("const x = a.y;"), "README.md": "# up\n" });
  commitFiles(
    fx.fork,
    {
      ".super-dev/config.json":
        JSON.stringify({ upstream: { remote: "upstream", branch: "main" } }, null, 2) + "\n",
      ".super-dev/.gitignore": SUPER_DEV_GITIGNORE_ENTRIES.join("\n") + "\n",
    },
    "chore: super-dev config",
  );
  const fixSha = commitFiles(fx.fork, { "lib/vendor.js": vendorFile("const x = a?.y;") }, "fix: guard null deref");
  return { ...fx, fixSha };
}

/** Registers the fix and commits the config so the fork's working tree stays clean. */
async function registerFix(fx: DetectFixture, extra: Record<string, unknown> = {}): Promise<void> {
  const added = await upstreamTempAdd(
    { id: "vendor-null", reason: "upstream crashes on null", commits: [fx.fixSha], ...extra } as Parameters<
      typeof upstreamTempAdd
    >[0],
    { projectRoot: fx.fork },
  );
  assert.equal(added.ok, true, added.text);
  g(fx.fork, "add", ".super-dev/config.json");
  g(fx.fork, "commit", "-q", "-m", "chore: register temp fix");
}

function setConfigKey(fork: string, key: string, value: unknown): void {
  const path = join(fork, ".super-dev", "config.json");
  const raw = JSON.parse(readFileSync(path, "utf-8"));
  raw.upstream[key] = value;
  writeFileSync(path, JSON.stringify(raw, null, 2) + "\n");
  g(fork, "add", ".super-dev/config.json");
  g(fork, "commit", "-q", "-m", `chore: set ${key}`);
}

async function statusTempFixes(
  fork: string,
  args: Record<string, unknown> = {},
): Promise<{ res: CommandResult; fixes: TempFixData[] }> {
  const res = await upstreamStatus(args as Parameters<typeof upstreamStatus>[0], { projectRoot: fork });
  assert.equal(res.ok, true, res.text);
  return { res, fixes: (res.data?.tempFixes ?? []) as TempFixData[] };
}

/**
 * Everything --verify-temp must leave untouched in the project. Fetches first
 * because status itself fetches and so moves the remote-tracking refs.
 */
function projectSnapshot(fork: string): Record<string, string | null> {
  g(fork, "fetch", "-q", "upstream");
  const statePath = join(fork, ".super-dev", "merge-state.json");
  return {
    worktrees: g(fork, "worktree", "list", "--porcelain")
      .split("\n")
      .filter((l) => l.startsWith("worktree "))
      .join("\n"),
    head: g(fork, "rev-parse", "HEAD"),
    branch: g(fork, "rev-parse", "--abbrev-ref", "HEAD"),
    porcelain: g(fork, "status", "--porcelain"),
    refs: g(fork, "for-each-ref", "--format=%(refname) %(objectname)"),
    index: g(fork, "ls-files", "-s"),
    mergeState: existsSync(statePath) ? readFileSync(statePath, "utf-8") : null,
  };
}

test("temp fix detection: unrelated upstream change gives unknown with evidence", async () => {
  const fx = buildDetectFixture();
  try {
    await registerFix(fx);
    commitFiles(fx.up, { "README.md": "# up v2\n" }, "docs");
    const { res, fixes } = await statusTempFixes(fx.fork);
    assert.equal(fixes.length, 1);
    assert.equal(fixes[0].verdict, "unknown");
    assert.deepEqual(fixes[0].files, ["lib/vendor.js"]);
    assert.deepEqual(fixes[0].overlappingFiles, []);
    assert.ok(fixes[0].evidence.includes("no overlap with upstream changes"));
    assert.equal(fixes[0].test.ran, false);
    assert.equal(fixes[0].test.result, "skipped");
    assert.match(res.text, /### Temporary Fixes/);
    assert.match(res.text, /vendor-null: unknown/);
    assert.match(res.text, /never removes temporary fixes/);
  } finally {
    fx.cleanup();
  }
});

test("temp fix detection: upstream changing a fixed file gives needs-review", async () => {
  const fx = buildDetectFixture();
  try {
    await registerFix(fx);
    commitFiles(fx.up, { "lib/vendor.js": vendorFile("const x = a.y;", "nine-up") }, "tweak");
    const { fixes } = await statusTempFixes(fx.fork);
    assert.equal(fixes[0].verdict, "needs-review");
    assert.deepEqual(fixes[0].overlappingFiles, ["lib/vendor.js"]);
  } finally {
    fx.cleanup();
  }
});

test("temp fix detection: byte-identical upstream patch gives obsolete and skips the test", async () => {
  const fx = buildDetectFixture();
  try {
    await registerFix(fx, { test_command: BUG_ABSENT_TEST });
    const upSha = commitFiles(fx.up, { "lib/vendor.js": vendorFile("const x = a?.y;") }, "upstream fix");
    const { fixes } = await statusTempFixes(fx.fork, { verify_temp: true });
    assert.equal(fixes[0].verdict, "obsolete");
    assert.deepEqual(fixes[0].patchIdMatches, [{ fixSha: fx.fixSha, upstreamSha: upSha }]);
    assert.equal(fixes[0].test.ran, false);
    assert.equal(fixes[0].test.result, "skipped");
    assert.match(fixes[0].test.detail ?? "", /exact patch already upstream/);
  } finally {
    fx.cleanup();
  }
});

test("temp fix detection: referenced upstream commit that landed gives likely-obsolete", async () => {
  const fx = buildDetectFixture();
  try {
    const upSha = commitFiles(fx.up, { "README.md": "# fixed upstream\n" }, "real fix");
    g(fx.fork, "fetch", "-q", "upstream");
    await registerFix(fx, { upstream_commit: upSha });
    const { fixes } = await statusTempFixes(fx.fork);
    assert.equal(fixes[0].verdict, "likely-obsolete");
    assert.deepEqual(fixes[0].referenceLanded, { kind: "commit", ref: upSha, upstreamSha: upSha });
  } finally {
    fx.cleanup();
  }
});

test("temp fix detection: referenced PR number in upstream history gives likely-obsolete", async () => {
  const fx = buildDetectFixture();
  try {
    await registerFix(fx, { pr: 123 });
    commitFiles(fx.up, { "README.md": "# other\n" }, "Unrelated (#1234)");
    const { fixes: before } = await statusTempFixes(fx.fork);
    assert.equal(before[0].verdict, "unknown", "#1234 must not match #123");
    const hit = commitFiles(fx.up, { "lib/guard.js": "export {};\n" }, "Fix thing (#123)");
    const { fixes } = await statusTempFixes(fx.fork);
    assert.equal(fixes[0].verdict, "likely-obsolete");
    assert.deepEqual(fixes[0].referenceLanded, { kind: "pr", ref: "#123", upstreamSha: hit });
  } finally {
    fx.cleanup();
  }
});

test("plain status never runs a temp fix testCommand or creates a worktree", async () => {
  const fx = buildDetectFixture();
  try {
    const marker = join(fx.root, "marker-should-not-exist");
    await registerFix(fx, { test_command: `touch ${JSON.stringify(marker)}` });
    commitFiles(fx.up, { "README.md": "# up v2\n" }, "docs");
    const before = projectSnapshot(fx.fork);
    const { res, fixes } = await statusTempFixes(fx.fork);
    assert.equal(existsSync(marker), false);
    assert.equal(fixes[0].test.ran, false);
    assert.match(fixes[0].test.detail ?? "", /--verify-temp/);
    assert.match(res.text, /--verify-temp/);
    assert.deepEqual(projectSnapshot(fx.fork), before);
  } finally {
    fx.cleanup();
  }
});

test("--verify-temp: upstream fixed the bug differently gives obsolete; project untouched", async () => {
  const fx = buildDetectFixture();
  try {
    await registerFix(fx, { test_command: BUG_ABSENT_TEST });
    commitFiles(fx.up, { "lib/guard.js": "export const guard = true;\n" }, "upstream guard");
    const before = projectSnapshot(fx.fork);
    const { fixes } = await statusTempFixes(fx.fork, { verify_temp: true });
    assert.equal(fixes[0].test.ran, true);
    assert.equal(fixes[0].test.result, "passed-without-fix", fixes[0].test.detail);
    assert.equal(fixes[0].verdict, "obsolete");
    assert.deepEqual(projectSnapshot(fx.fork), before);
  } finally {
    fx.cleanup();
  }
});

test("--verify-temp: test failing without the fix gives still-needed, even when the reference landed", async () => {
  const fx = buildDetectFixture();
  try {
    const upSha = commitFiles(fx.up, { "README.md": "# claimed fix\n" }, "claimed fix");
    g(fx.fork, "fetch", "-q", "upstream");
    await registerFix(fx, { test_command: BUG_ABSENT_TEST, upstream_commit: upSha });
    const before = projectSnapshot(fx.fork);
    const { fixes: plain } = await statusTempFixes(fx.fork);
    assert.equal(plain[0].verdict, "likely-obsolete");
    const { fixes } = await statusTempFixes(fx.fork, { verify_temp: true });
    assert.equal(fixes[0].test.result, "failed-without-fix", fixes[0].test.detail);
    assert.equal(fixes[0].verdict, "still-needed");
    assert.ok(fixes[0].referenceLanded);
    assert.deepEqual(projectSnapshot(fx.fork), before);
  } finally {
    fx.cleanup();
  }
});

test("--verify-temp: a fix that cannot be reverted cleanly gives needs-review, never obsolete", async () => {
  const fx = buildDetectFixture();
  try {
    await registerFix(fx, { test_command: BUG_ABSENT_TEST });
    commitFiles(fx.up, { "lib/vendor.js": vendorFile("const x = b.y;") }, "upstream rewrites the line");
    // Merge upstream by hand, resolving the conflict to a different line than the fix wrote.
    g(fx.fork, "fetch", "-q", "upstream");
    try {
      g(fx.fork, "merge", "-q", "--no-edit", "upstream/main");
    } catch {
      // expected conflict
    }
    writeFileSync(join(fx.fork, "lib/vendor.js"), vendorFile("const x = b?.y;"));
    g(fx.fork, "add", "lib/vendor.js");
    g(fx.fork, "commit", "-q", "--no-edit");
    const before = projectSnapshot(fx.fork);
    const { fixes } = await statusTempFixes(fx.fork, { verify_temp: true });
    assert.equal(fixes[0].test.result, "revert-conflict", fixes[0].test.detail);
    assert.equal(fixes[0].verdict, "needs-review");
    assert.deepEqual(projectSnapshot(fx.fork), before);
  } finally {
    fx.cleanup();
  }
});

test("--verify-temp: a test that fails with the fix applied gives needs-review", async () => {
  const fx = buildDetectFixture();
  try {
    await registerFix(fx, { test_command: "exit 3" });
    commitFiles(fx.up, { "lib/guard.js": "export {};\n" }, "upstream guard");
    const before = projectSnapshot(fx.fork);
    const { fixes } = await statusTempFixes(fx.fork, { verify_temp: true });
    assert.equal(fixes[0].test.result, "fails-with-fix");
    assert.equal(fixes[0].verdict, "needs-review");
    assert.deepEqual(projectSnapshot(fx.fork), before);
  } finally {
    fx.cleanup();
  }
});

test("--verify-temp: a trial merge that conflicts gives needs-review", async () => {
  const fx = buildDetectFixture();
  try {
    await registerFix(fx, { test_command: BUG_ABSENT_TEST });
    commitFiles(fx.up, { "lib/vendor.js": vendorFile("const x = b.y;") }, "upstream rewrites the line");
    const before = projectSnapshot(fx.fork);
    const { fixes } = await statusTempFixes(fx.fork, { verify_temp: true });
    assert.equal(fixes[0].test.result, "setup-failed");
    assert.match(fixes[0].test.detail ?? "", /trial merge/);
    assert.equal(fixes[0].verdict, "needs-review");
    assert.deepEqual(projectSnapshot(fx.fork), before);
  } finally {
    fx.cleanup();
  }
});

test("--verify-temp and verifyTempFixes use the uncommitted merge result during an active merge", async () => {
  const fx = buildDetectFixture();
  try {
    await registerFix(fx, { test_command: BUG_ABSENT_TEST });
    setConfigKey(fx.fork, "verify", ["true"]);
    setConfigKey(fx.fork, "verifyTempFixes", true);
    commitFiles(fx.up, { "lib/guard.js": "export {};\n" }, "upstream guard");
    const started = await upstreamStatus({ start_merge: true }, { projectRoot: fx.fork });
    assert.equal(started.ok, true, started.text);
    assert.ok(existsSync(join(fx.fork, ".git", "MERGE_HEAD")), "merge is left uncommitted");
    assert.ok(existsSync(join(fx.fork, "lib/guard.js")));

    const before = projectSnapshot(fx.fork);
    const { fixes } = await statusTempFixes(fx.fork, { verify_temp: true });
    assert.equal(fixes[0].test.result, "passed-without-fix", fixes[0].test.detail);
    assert.equal(fixes[0].verdict, "obsolete");
    assert.deepEqual(projectSnapshot(fx.fork), before);
    assert.ok(existsSync(join(fx.fork, ".git", "MERGE_HEAD")));

    const verified = await upstreamVerify({}, { projectRoot: fx.fork });
    assert.equal(verified.ok, true, verified.text);
    const verifyFixes = verified.data?.tempFixes as TempFixData[];
    assert.equal(verifyFixes[0].verdict, "obsolete");
    assert.match(verified.text, /### Temporary Fixes/);
    assert.deepEqual(projectSnapshot(fx.fork), before);
  } finally {
    fx.cleanup();
  }
});

test("verify without verifyTempFixes or verify_temp does not run temp fix tests", async () => {
  const fx = buildDetectFixture();
  try {
    const marker = join(fx.root, "marker-should-not-exist");
    await registerFix(fx, { test_command: `touch ${JSON.stringify(marker)}` });
    setConfigKey(fx.fork, "verify", ["true"]);
    const verified = await upstreamVerify({}, { projectRoot: fx.fork });
    assert.equal(verified.ok, true, verified.text);
    assert.deepEqual(verified.data?.tempFixes, []);
    assert.equal(existsSync(marker), false);
  } finally {
    fx.cleanup();
  }
});

test("validateConfig requires verifyTempFixes to be boolean", () => {
  assert.equal(validateConfig(normalizeConfig({ verifyTempFixes: true })), null);
  assert.match(validateConfig(normalizeConfig({ verifyTempFixes: "yes" })) ?? "", /verifyTempFixes/);
});

test("temp fix detection: upstream squashing the fix's hunks into a larger PR gives obsolete and skips the revert test", async () => {
  const fx = buildDetectFixture();
  try {
    await registerFix(fx, { test_command: BUG_ABSENT_TEST, pr: 123 });
    // Same edit as the fix plus an unrelated file, so the patch-id differs.
    commitFiles(
      fx.up,
      { "lib/vendor.js": vendorFile("const x = a?.y;"), "README.md": "# up, with fix\n" },
      "Fix null deref (#123)",
    );
    const before = projectSnapshot(fx.fork);
    const { fixes: plain } = await statusTempFixes(fx.fork);
    assert.equal(plain[0].verdict, "obsolete");
    assert.deepEqual(plain[0].patchIdMatches, []);
    assert.deepEqual(plain[0].contentMatches, [fx.fixSha]);

    const { fixes } = await statusTempFixes(fx.fork, { verify_temp: true });
    assert.equal(fixes[0].verdict, "obsolete", fixes[0].evidence.join("\n"));
    assert.equal(fixes[0].test.ran, false);
    assert.equal(fixes[0].test.result, "skipped");
    assert.match(fixes[0].test.detail ?? "", /already contains every change/);
    assert.ok(fixes[0].evidence.some((e) => /already contains every change the fix makes/.test(e)));
    assert.deepEqual(projectSnapshot(fx.fork), before);
  } finally {
    fx.cleanup();
  }
});

test("temp fix detection: partial patch-id match skips the revert test and gives needs-review", async () => {
  const fx = buildDetectFixture();
  try {
    const second = commitFiles(fx.fork, { "lib/extra.js": "export const extra = 1;\n" }, "fix: extra guard");
    await registerFix(fx, { test_command: BUG_ABSENT_TEST, commits: [fx.fixSha, second] });
    const upSha = commitFiles(fx.up, { "lib/vendor.js": vendorFile("const x = a?.y;") }, "upstream fix");
    const { fixes } = await statusTempFixes(fx.fork, { verify_temp: true });
    assert.deepEqual(fixes[0].patchIdMatches, [{ fixSha: fx.fixSha, upstreamSha: upSha }]);
    assert.equal(fixes[0].test.ran, false);
    assert.match(fixes[0].test.detail ?? "", /part of the fix/);
    assert.equal(fixes[0].verdict, "needs-review");
  } finally {
    fx.cleanup();
  }
});

test("--verify-temp: a multi-commit fix registered out of order is reverted as a whole", async () => {
  const fx = buildDetectFixture();
  try {
    const second = commitFiles(fx.fork, { "lib/vendor.js": vendorFile("const x = a?.y;", "nine-fork") }, "fix: follow-up");
    await registerFix(fx, { test_command: BUG_ABSENT_TEST, commits: [second, fx.fixSha] });
    commitFiles(fx.up, { "lib/guard.js": "export {};\n" }, "upstream guard");
    const before = projectSnapshot(fx.fork);
    const { fixes } = await statusTempFixes(fx.fork, { verify_temp: true });
    assert.equal(fixes[0].test.result, "passed-without-fix", fixes[0].test.detail);
    assert.equal(fixes[0].verdict, "obsolete");
    assert.deepEqual(projectSnapshot(fx.fork), before);
  } finally {
    fx.cleanup();
  }
});

test("temp fix detection: a referenced PR that upstream reverted gives needs-review; a re-land counts again", async () => {
  const fx = buildDetectFixture();
  try {
    await registerFix(fx, { pr: 123 });
    const landed = commitFiles(fx.up, { "README.md": "# fixed\n" }, "Fix thing (#123)");
    const reverted = commitFiles(fx.up, { "README.md": "# up\n" }, 'Revert "Fix thing (#123)"');
    const { fixes } = await statusTempFixes(fx.fork);
    assert.equal(fixes[0].verdict, "needs-review");
    assert.equal(fixes[0].referenceLanded, null);
    assert.ok(
      fixes[0].evidence.some((e) => e.includes(`landed (commit ${landed.slice(0, 12)}) but was reverted (commit ${reverted.slice(0, 12)})`)),
      fixes[0].evidence.join("\n"),
    );

    const reland = commitFiles(fx.up, { "README.md": "# fixed again\n" }, "Reland: Fix thing (#123)");
    const { fixes: after } = await statusTempFixes(fx.fork);
    assert.equal(after[0].verdict, "likely-obsolete");
    assert.deepEqual(after[0].referenceLanded, { kind: "pr", ref: "#123", upstreamSha: reland });
  } finally {
    fx.cleanup();
  }
});

test("temp fix detection: status after the merge is complete says the range is empty", async () => {
  const fx = buildDetectFixture();
  try {
    await registerFix(fx);
    commitFiles(fx.up, { "README.md": "# up v2\n" }, "docs");
    g(fx.fork, "fetch", "-q", "upstream");
    g(fx.fork, "merge", "-q", "--no-edit", "upstream/main");
    const { res, fixes } = await statusTempFixes(fx.fork);
    assert.equal(fixes[0].verdict, "unknown");
    assert.ok(
      fixes[0].evidence.some((e) => /upstream already merged\), so file overlap and patch-id were not checked/.test(e)),
      fixes[0].evidence.join("\n"),
    );
    assert.ok(!fixes[0].evidence.includes("no overlap with upstream changes"));
    assert.ok(!fixes[0].evidence.some((e) => /no identical patch among/.test(e)));
    assert.equal(res.data?.tempFixesError, null);
  } finally {
    fx.cleanup();
  }
});

test("verify reports a temp fix assessment failure in data.tempFixesError", async () => {
  const fx = buildDetectFixture();
  try {
    await registerFix(fx, { test_command: "true" });
    setConfigKey(fx.fork, "verify", ["true"]);
    setConfigKey(fx.fork, "base", "0123456789abcdef0123456789abcdef01234567");
    const verified = await upstreamVerify({ verify_temp: true }, { projectRoot: fx.fork });
    assert.equal(verified.ok, true, verified.text);
    assert.deepEqual(verified.data?.tempFixes, []);
    assert.match(String(verified.data?.tempFixesError ?? ""), /base/);
    assert.match(verified.text, /Could not assess temporary fixes/);
  } finally {
    fx.cleanup();
  }
});

test("temp fix detection from a subdirectory config checks hunks outside it and runs the test from the subdirectory", async () => {
  const fx = buildForkPair({
    "lib/vendor.js": vendorFile("const x = a.y;"),
    "pkg/marker.txt": "pkg\n",
    "README.md": "# up\n",
  });
  try {
    const pkg = join(fx.fork, "pkg");
    commitFiles(
      fx.fork,
      {
        "pkg/.super-dev/config.json":
          JSON.stringify({ upstream: { remote: "upstream", branch: "main" } }, null, 2) + "\n",
        "pkg/.super-dev/.gitignore": SUPER_DEV_GITIGNORE_ENTRIES.join("\n") + "\n",
      },
      "chore: super-dev config in pkg",
    );
    // The fix lives outside pkg/, where `git apply` would silently skip it.
    const fixSha = commitFiles(fx.fork, { "lib/vendor.js": vendorFile("const x = a?.y;") }, "fix: guard null deref");
    // Passes only when run from pkg/ and the bug is absent.
    const testCommand = `test -f marker.txt && (grep -qF "?.y" ../lib/vendor.js || test -f ../lib/guard.js)`;
    const added = await upstreamTempAdd(
      { id: "vendor-null", reason: "upstream crashes on null", commits: [fixSha], test_command: testCommand } as Parameters<
        typeof upstreamTempAdd
      >[0],
      { projectRoot: pkg },
    );
    assert.equal(added.ok, true, added.text);
    g(fx.fork, "add", "pkg/.super-dev/config.json");
    g(fx.fork, "commit", "-q", "-m", "chore: register temp fix");
    commitFiles(fx.up, { "c.txt": "unrelated\n" }, "unrelated");

    const { fixes: plain } = await statusTempFixes(pkg);
    assert.deepEqual(plain[0].contentMatches, [], plain[0].evidence.join("\n"));
    assert.equal(plain[0].verdict, "unknown");

    const { fixes } = await statusTempFixes(pkg, { verify_temp: true });
    assert.equal(fixes[0].test.result, "failed-without-fix", fixes[0].test.detail);
    assert.equal(fixes[0].verdict, "still-needed");
  } finally {
    fx.cleanup();
  }
});

test("temp fix detection: a partial content match outranks a landed PR and gives needs-review", async () => {
  const fx = buildDetectFixture();
  try {
    const second = commitFiles(fx.fork, { "lib/extra.js": "export const extra = 1;\n" }, "fix: extra guard");
    await registerFix(fx, { test_command: BUG_ABSENT_TEST, commits: [fx.fixSha, second], pr: 123 });
    // Upstream lands only the first commit's change, squashed with an unrelated edit.
    commitFiles(
      fx.up,
      { "lib/vendor.js": vendorFile("const x = a?.y;"), "README.md": "# up, with fix\n" },
      "Fix null deref (#123)",
    );
    const { fixes } = await statusTempFixes(fx.fork, { verify_temp: true });
    assert.deepEqual(fixes[0].patchIdMatches, []);
    assert.deepEqual(fixes[0].contentMatches, [fx.fixSha]);
    assert.equal(fixes[0].referenceLanded?.ref, "#123");
    assert.equal(fixes[0].test.ran, false);
    assert.match(fixes[0].test.detail ?? "", /part of the fix/);
    assert.equal(fixes[0].verdict, "needs-review", fixes[0].evidence.join("\n"));
  } finally {
    fx.cleanup();
  }
});
