import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { TOP_HELP } from "../src/cli.js";
import {
  superDevInstall,
  superDevUninstall,
  superDevUpdate,
} from "../src/lib/update-tools.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const CLI_JS = join(REPO_ROOT, "dist", "cli.js");
const CLI_SH = join(REPO_ROOT, "cli.sh");

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function createTempDir(prefix: string): { root: string; cleanup: () => void } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  return {
    root,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function baseHermeticEnv(overrides?: Record<string, string | undefined>): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    SUPER_DEV_TODO_DIR: join(tmpdir(), "super-dev-test-unused-todos"),
    SUPER_DEV_THREADS_DB: join(tmpdir(), "super-dev-test-nonexistent-threads.db"),
    SUPER_DEV_ZED_STATE_DB: join(tmpdir(), "super-dev-test-nonexistent-state.sqlite"),
    ...overrides,
  };
}

function runCli(
  args: string[],
  opts?: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    input?: string;
  },
): RunResult {
  const res = spawnSync(process.execPath, [CLI_JS, ...args], {
    cwd: opts?.cwd ?? REPO_ROOT,
    env: baseHermeticEnv(opts?.env),
    input: opts?.input,
    encoding: "utf-8",
    timeout: 30_000,
  });
  if (res.error) throw res.error;
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

function parseJsonStdout(res: RunResult): Record<string, unknown> {
  assert.ok(
    res.stdout.trim().length > 0,
    `Expected JSON on stdout, got empty stdout (stderr: ${JSON.stringify(res.stderr)})`,
  );
  try {
    return JSON.parse(res.stdout) as Record<string, unknown>;
  } catch (err) {
    throw new assert.AssertionError({
      message: `Expected valid JSON on stdout, got parse error: ${err}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`,
    });
  }
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    env: baseHermeticEnv(),
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true });
  git(dir, "init", "-q", "-b", "main");
  git(dir, "config", "user.name", "CLI Test");
  git(dir, "config", "user.email", "cli-test@example.com");
  git(dir, "config", "commit.gpgsign", "false");
}

function commitFiles(
  dir: string,
  files: Record<string, string | null>,
  message: string,
): string {
  for (const [relPath, content] of Object.entries(files)) {
    const abs = join(dir, relPath);
    if (content === null) {
      unlinkSync(abs);
    } else {
      mkdirSync(dirname(abs), { recursive: true });
      writeFileSync(abs, content, "utf-8");
    }
  }
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", message);
  return git(dir, "rev-parse", "HEAD");
}

// ===========================================================================
// 1. Help & exit codes
// ===========================================================================

describe("CLI help & exit codes", () => {
  test("bare super-dev prints top-level help to stdout and exits 0", () => {
    const res = runCli([]);
    assert.equal(res.status, 0);
    assert.equal(res.stdout, TOP_HELP);
    assert.equal(res.stderr, "");
  });

  test("command and subcommand --help flags print usage + examples to stdout and exit 0", () => {
    const cases: Array<{ args: string[]; expectedUsageFragment: string }> = [
      { args: ["--help"], expectedUsageFragment: "super-dev [--cwd <path>] [--json]" },
      { args: ["upstream", "--help"], expectedUsageFragment: "super-dev upstream" },
      { args: ["upstream", "verify", "--help"], expectedUsageFragment: "super-dev upstream verify" },
      { args: ["spec", "create", "--help"], expectedUsageFragment: "super-dev spec create" },
      { args: ["todo", "write", "--help"], expectedUsageFragment: "super-dev todo write" },
      { args: ["thread", "search", "--help"], expectedUsageFragment: "super-dev thread search" },
      { args: ["update", "--help"], expectedUsageFragment: "super-dev update" },
    ];

    for (const { args, expectedUsageFragment } of cases) {
      const res = runCli(args);
      assert.equal(res.status, 0, `Expected exit 0 for ${args.join(" ")}, stderr: ${res.stderr}`);
      assert.equal(res.stderr, "", `Expected empty stderr for ${args.join(" ")}`);
      assert.match(res.stdout, /Usage:/, `Expected Usage in stdout for ${args.join(" ")}`);
      assert.match(res.stdout, /Examples?:/, `Expected Example(s) in stdout for ${args.join(" ")}`);
      assert.ok(
        res.stdout.includes(expectedUsageFragment),
        `Expected '${expectedUsageFragment}' in help for ${args.join(" ")}`,
      );
    }
  });

  test("unknown command exits 2 with error and usage on stderr", () => {
    const res = runCli(["bogus"]);
    assert.equal(res.status, 2);
    assert.equal(res.stdout, "");
    assert.match(res.stderr, /Unknown command: bogus/);
    assert.match(res.stderr, /Usage:/);
  });

  test("unknown flag exits 2 with error and usage on stderr", () => {
    const res = runCli(["spec", "status", "--nope"]);
    assert.equal(res.status, 2);
    assert.equal(res.stdout, "");
    assert.match(res.stderr, /Error:/);
    assert.match(res.stderr, /--nope/);
    assert.match(res.stderr, /Usage:/);
  });

  test("invalid args with --json exit 2 with structured JSON on stdout and empty stderr", () => {
    for (const args of [
      ["bogus", "--json"],
      ["spec", "create", "--json"],
      ["spec", "status", "--nope", "--json"],
    ]) {
      const res = runCli(args);
      assert.equal(res.status, 2, `Expected exit 2 for ${args.join(" ")}`);
      assert.equal(res.stderr, "", `Expected empty stderr for ${args.join(" ")}`);
      const payload = parseJsonStdout(res);
      assert.equal(payload.ok, false);
      assert.equal(payload.code, "INVALID_ARGS");
      assert.equal(typeof payload.error, "string");
      assert.ok((payload.error as string).length > 0);
      assert.equal(typeof payload.usage, "string");
      assert.ok((payload.usage as string).length > 0);
    }
  });

  test("non-existent --cwd exits 2 in both text and --json modes", () => {
    const missingDir = "/tmp/definitely-does-not-exist-xyz";

    const textRes = runCli(["--cwd", missingDir, "spec", "status"]);
    assert.equal(textRes.status, 2);
    assert.equal(textRes.stdout, "");
    assert.match(textRes.stderr, /Directory does not exist for --cwd/);
    assert.match(textRes.stderr, /Usage:/);

    const jsonRes = runCli(["--cwd", missingDir, "spec", "status", "--json"]);
    assert.equal(jsonRes.status, 2);
    assert.equal(jsonRes.stderr, "");
    const payload = parseJsonStdout(jsonRes);
    assert.equal(payload.ok, false);
    assert.equal(payload.code, "INVALID_ARGS");
    assert.match(String(payload.error), /Directory does not exist for --cwd/);
    assert.equal(typeof payload.usage, "string");
  });

  test("global flags before and after subcommand behave identically", () => {
    const { root, cleanup } = createTempDir("super-dev-cli-globals-");
    try {
      const created = runCli([
        "--cwd",
        root,
        "spec",
        "create",
        "flag-order",
        "--description",
        "Verify global flag order",
        "--no-auto-commit",
        "--json",
      ]);
      assert.equal(created.status, 0);

      const beforeRes = runCli(["--cwd", root, "--json", "spec", "status"]);
      const afterRes = runCli(["spec", "status", "--cwd", root, "--json"]);

      assert.equal(beforeRes.status, 0);
      assert.equal(afterRes.status, 0);
      assert.equal(beforeRes.stderr, "");
      assert.equal(afterRes.stderr, "");

      const beforeJson = parseJsonStdout(beforeRes);
      const afterJson = parseJsonStdout(afterRes);
      assert.deepEqual(beforeJson, afterJson);
      assert.equal(beforeJson.ok, true);
      assert.ok(Array.isArray(beforeJson.specs));
      assert.equal((beforeJson.specs as Array<{ name: string }>)[0]?.name, "flag-order");
    } finally {
      cleanup();
    }
  });
});

// ===========================================================================
// 2. `spec` CLI end-to-end
// ===========================================================================

describe("spec CLI end-to-end", () => {
  test("full spec lifecycle: create, status, analyze, read, approve, task-complete", () => {
    const { root, cleanup } = createTempDir("super-dev-cli-spec-");
    try {
      // Invalid spec name -> exit 2
      const badName = runCli([
        "--cwd",
        root,
        "spec",
        "create",
        "Bad_Name",
        "--description",
        "x",
      ]);
      assert.equal(badName.status, 2);
      assert.match(badName.stderr, /Invalid spec name/);

      // Create valid spec with --no-auto-commit --json
      const created = runCli([
        "--cwd",
        root,
        "spec",
        "create",
        "my-feat",
        "--description",
        "Test feature",
        "--no-auto-commit",
        "--json",
      ]);
      assert.equal(created.status, 0, created.stderr);
      assert.equal(created.stderr, "");
      const createdJson = parseJsonStdout(created);
      assert.equal(createdJson.ok, true);
      assert.equal(createdJson.name, "my-feat");
      assert.equal(createdJson.phase, "requirements");
      assert.equal(createdJson.autoCommit, false);

      // List status --json
      const statusAll = runCli(["--cwd", root, "spec", "status", "--json"]);
      assert.equal(statusAll.status, 0);
      const statusAllJson = parseJsonStdout(statusAll);
      assert.equal(statusAllJson.ok, true);
      assert.ok(Array.isArray(statusAllJson.specs));
      const entry = (statusAllJson.specs as Array<Record<string, unknown>>).find(
        (s) => s.name === "my-feat",
      );
      assert.ok(entry);
      assert.equal(entry?.phase, "requirements");

      // Single spec status --json
      const statusOne = runCli(["--cwd", root, "spec", "status", "my-feat", "--json"]);
      assert.equal(statusOne.status, 0);
      const statusOneJson = parseJsonStdout(statusOne);
      assert.equal(statusOneJson.ok, true);
      assert.equal(statusOneJson.name, "my-feat");
      assert.equal(statusOneJson.phase, "requirements");
      assert.deepEqual(statusOneJson.approved, {
        requirements: false,
        design: false,
        tasks: false,
      });

      // spec analyze includes requirements analysis rubric
      const analyze = runCli(["--cwd", root, "spec", "analyze", "my-feat"]);
      assert.equal(analyze.status, 0);
      assert.match(analyze.stdout, /Requirements Analysis Rubric/);
      assert.match(analyze.stdout, /Check 1: Ambiguity/);

      // spec read valid and invalid docs
      const readReqs = runCli(["--cwd", root, "spec", "read", "my-feat", "requirements"]);
      assert.equal(readReqs.status, 0);
      assert.match(readReqs.stdout, /Test feature/);

      const readBogus = runCli(["--cwd", root, "spec", "read", "my-feat", "bogus"]);
      assert.equal(readBogus.status, 2);
      assert.match(readBogus.stderr, /Invalid file 'bogus'/);

      // Populate valid v2 requirements.md, design.md, and tasks.md
      const specDir = join(root, ".specs", "my-feat");
      writeFileSync(
        join(specDir, "requirements.md"),
        [
          "# Requirements: my-feat",
          "",
          "Test feature",
          "",
          "### Story 1: Core capability",
          "- [ ] 1.1 WHEN the user triggers the feature, the system SHALL return a valid response.",
          "",
        ].join("\n"),
        "utf-8",
      );

      writeFileSync(
        join(specDir, "design.md"),
        [
          "# Design: my-feat",
          "",
          "## Architecture",
          "Simple request-response pipeline.",
          "",
          "## API Design",
          "`execute(): Result`",
          "",
          "## Error Handling",
          "Return structured error codes on invalid inputs.",
          "",
          "## Security",
          "Validate and sanitize all user inputs.",
          "",
          "## Correctness Properties",
          "- Property 1: Valid inputs always produce valid responses.",
          "  **Validates:** 1.1",
          "",
        ].join("\n"),
        "utf-8",
      );

      writeFileSync(
        join(specDir, "tasks.md"),
        [
          "# Tasks: my-feat",
          "",
          "- [ ] 1. Implement core capability",
          "  - [ ] 1.1 Implement handler logic (Requirements: 1.1)",
          "",
          "## Task Dependency Graph",
          "```json",
          JSON.stringify(
            {
              waves: [
                {
                  wave: 1,
                  name: "Core",
                  tasks: ["1.1"],
                  dependsOn: [],
                },
              ],
            },
            null,
            2,
          ),
          "```",
          "",
        ].join("\n"),
        "utf-8",
      );

      // Approve requirements -> design -> tasks
      const approveReqs = runCli([
        "--cwd",
        root,
        "spec",
        "approve",
        "my-feat",
        "requirements",
        "--json",
      ]);
      assert.equal(approveReqs.status, 0, approveReqs.stdout + approveReqs.stderr);
      assert.equal(parseJsonStdout(approveReqs).phase, "design");

      const approveDesign = runCli([
        "--cwd",
        root,
        "spec",
        "approve",
        "my-feat",
        "design",
        "--json",
      ]);
      assert.equal(approveDesign.status, 0, approveDesign.stdout + approveDesign.stderr);
      assert.equal(parseJsonStdout(approveDesign).phase, "tasks");

      const approveTasks = runCli([
        "--cwd",
        root,
        "spec",
        "approve",
        "my-feat",
        "tasks",
        "--json",
      ]);
      assert.equal(approveTasks.status, 0, approveTasks.stdout + approveTasks.stderr);
      assert.equal(parseJsonStdout(approveTasks).phase, "implementation");

      // Completing parent task 1 before child 1.1 fails with exit 1
      const parentEarly = runCli([
        "--cwd",
        root,
        "spec",
        "task-complete",
        "my-feat",
        "1",
        "--json",
      ]);
      assert.equal(parentEarly.status, 1);
      const parentEarlyJson = parseJsonStdout(parentEarly);
      assert.equal(parentEarlyJson.ok, false);
      assert.equal(parentEarlyJson.code, "INCOMPLETE_CHILDREN");

      // Complete child task 1.1 -> succeeds
      const childDone = runCli([
        "--cwd",
        root,
        "spec",
        "task-complete",
        "my-feat",
        "1.1",
        "--json",
      ]);
      assert.equal(childDone.status, 0, childDone.stdout + childDone.stderr);
      const childDoneJson = parseJsonStdout(childDone);
      assert.equal(childDoneJson.ok, true);
      assert.equal(childDoneJson.taskId, "1.1");
      assert.equal(childDoneJson.phase, "implementation");

      // Complete parent task 1 -> succeeds and transitions spec to done
      const parentDone = runCli([
        "--cwd",
        root,
        "spec",
        "task-complete",
        "my-feat",
        "1",
        "--json",
      ]);
      assert.equal(parentDone.status, 0, parentDone.stdout + parentDone.stderr);
      const parentDoneJson = parseJsonStdout(parentDone);
      assert.equal(parentDoneJson.ok, true);
      assert.equal(parentDoneJson.taskId, "1");
      assert.equal(parentDoneJson.phase, "done");
    } finally {
      cleanup();
    }
  });
});

// ===========================================================================
// 3. `todo` CLI end-to-end
// ===========================================================================

describe("todo CLI end-to-end", () => {
  test("interleaved flags, read, stdin, error handling, and clear modes", () => {
    const { root, cleanup } = createTempDir("super-dev-cli-todo-");
    const env = { SUPER_DEV_TODO_DIR: root };

    try {
      // Interleaved --done / --task order preservation
      const writeInterleaved = runCli(
        [
          "todo",
          "write",
          "--goal",
          "Ship",
          "--done",
          "Step 1",
          "--task",
          "Step 2",
          "--done",
          "Step 3",
          "--json",
        ],
        { env },
      );
      assert.equal(writeInterleaved.status, 0, writeInterleaved.stderr);
      const interleavedJson = parseJsonStdout(writeInterleaved);
      assert.equal(interleavedJson.ok, true);
      const list1 = interleavedJson.list as {
        id: string;
        goal: string;
        tasks: Array<{ description: string; done: boolean }>;
      };
      assert.equal(list1.goal, "Ship");
      assert.deepEqual(list1.tasks, [
        { description: "Step 1", done: true },
        { description: "Step 2", done: false },
        { description: "Step 3", done: true },
      ]);

      // todo read <id> --json
      const readOne = runCli(["todo", "read", list1.id, "--json"], { env });
      assert.equal(readOne.status, 0);
      const readOneJson = parseJsonStdout(readOne);
      assert.equal(readOneJson.ok, true);
      assert.equal((readOneJson.list as { id: string }).id, list1.id);

      // todo read --json
      const readAll = runCli(["todo", "read", "--json"], { env });
      assert.equal(readAll.status, 0);
      const readAllJson = parseJsonStdout(readAll);
      assert.equal(readAllJson.ok, true);
      assert.equal((readAllJson.lists as unknown[]).length, 1);

      // todo write --stdin --json with valid JSON (completed list so we can test clear)
      const stdinPayload = JSON.stringify({
        goal: "Completed list",
        tasks: [
          { description: "Done A", done: true },
          { description: "Done B", done: true },
        ],
      });
      const writeStdin = runCli(["todo", "write", "--stdin", "--json"], {
        env,
        input: stdinPayload,
      });
      assert.equal(writeStdin.status, 0, writeStdin.stderr);
      const stdinJson = parseJsonStdout(writeStdin);
      assert.equal(stdinJson.ok, true);
      const list2 = stdinJson.list as { id: string; goal: string; tasks: unknown[] };
      assert.equal(list2.goal, "Completed list");
      assert.equal(list2.tasks.length, 2);

      // todo write --stdin --goal "conflict" -> exit 2
      const conflictFlags = runCli(["todo", "write", "--stdin", "--goal", "conflict"], {
        env,
        input: stdinPayload,
      });
      assert.equal(conflictFlags.status, 2);
      assert.match(conflictFlags.stderr, /Cannot combine --stdin/);

      // todo write --stdin with malformed JSON -> exit 2
      const malformedStdin = runCli(["todo", "write", "--stdin"], {
        env,
        input: "{not valid json",
      });
      assert.equal(malformedStdin.status, 2);
      assert.match(malformedStdin.stderr, /Invalid JSON on stdin/);

      // todo write --id nonexistent --goal "x" -> exit 1
      const missingId = runCli(
        ["todo", "write", "--id", "nonexistent", "--goal", "x", "--json"],
        { env },
      );
      assert.equal(missingId.status, 1);
      const missingIdJson = parseJsonStdout(missingId);
      assert.equal(missingIdJson.ok, false);
      assert.equal(missingIdJson.code, "NOT_FOUND");

      // todo clear (no flags) deletes only completed lists (list2), keeps list1
      const clearCompleted = runCli(["todo", "clear", "--json"], { env });
      assert.equal(clearCompleted.status, 0);
      const clearCompletedJson = parseJsonStdout(clearCompleted);
      assert.equal(clearCompletedJson.ok, true);
      assert.equal(clearCompletedJson.deletedCount, 1);
      assert.deepEqual(clearCompletedJson.deletedIds, [list2.id]);

      const remainingAfterCompleted = parseJsonStdout(
        runCli(["todo", "read", "--json"], { env }),
      );
      assert.deepEqual(
        (remainingAfterCompleted.lists as Array<{ id: string }>).map((l) => l.id),
        [list1.id],
      );

      // Create two more lists to test --id and --all
      const list3 = (
        parseJsonStdout(
          runCli(["todo", "write", "--goal", "Third", "--task", "T", "--json"], { env }),
        ).list as { id: string }
      ).id;
      const list4 = (
        parseJsonStdout(
          runCli(["todo", "write", "--goal", "Fourth", "--task", "T", "--json"], { env }),
        ).list as { id: string }
      ).id;

      // todo clear --id <id>
      const clearById = runCli(["todo", "clear", "--id", list3, "--json"], { env });
      assert.equal(clearById.status, 0);
      assert.deepEqual(parseJsonStdout(clearById).deletedIds, [list3]);

      // todo clear --id x --all -> exit 2
      const clearConflict = runCli(["todo", "clear", "--id", "x", "--all"], { env });
      assert.equal(clearConflict.status, 2);
      assert.match(clearConflict.stderr, /Cannot combine --id and --all/);

      // todo clear --all -> removes remaining lists (list1 and list4)
      const clearAll = runCli(["todo", "clear", "--all", "--json"], { env });
      assert.equal(clearAll.status, 0);
      const clearAllJson = parseJsonStdout(clearAll);
      assert.equal(clearAllJson.deletedCount, 2);
      assert.deepEqual(
        new Set(clearAllJson.deletedIds as string[]),
        new Set([list1.id, list4]),
      );

      const emptyRead = parseJsonStdout(runCli(["todo", "read", "--json"], { env }));
      assert.deepEqual(emptyRead.lists, []);
    } finally {
      cleanup();
    }
  });
});

// ===========================================================================
// 4. `thread` CLI missing-DB behavior
// ===========================================================================

describe("thread CLI missing-DB behavior", () => {
  test("list, active, search, and read all exit 1 with DB_NOT_FOUND when threads DB is missing", () => {
    const env = {
      SUPER_DEV_THREADS_DB: "/tmp/nonexistent-threads.db",
      SUPER_DEV_ZED_STATE_DB: "/tmp/nonexistent-zed-state.sqlite",
    };

    const commands: string[][] = [
      ["thread", "list"],
      ["thread", "active"],
      ["thread", "search", "foo"],
      ["thread", "read", "00000000-0000-0000-0000-000000000000"],
    ];

    for (const cmd of commands) {
      const textRes = runCli(cmd, { env });
      assert.equal(textRes.status, 1, `Expected exit 1 for ${cmd.join(" ")}`);
      assert.equal(textRes.stdout, "");
      assert.match(textRes.stderr, /not found/i);

      const jsonRes = runCli([...cmd, "--json"], { env });
      assert.equal(jsonRes.status, 1, `Expected exit 1 for ${cmd.join(" ")} --json`);
      assert.equal(jsonRes.stderr, "");
      const payload = parseJsonStdout(jsonRes);
      assert.equal(payload.ok, false);
      assert.equal(payload.code, "DB_NOT_FOUND");
      assert.match(String(payload.error), /\/tmp\/nonexistent-threads\.db/);
    }
  });
});

// ===========================================================================
// 5. `upstream` CLI & live gate streaming
// ===========================================================================

describe("upstream CLI & live gate streaming", () => {
  test("upstream temp add/list/remove via CLI with --json and exit codes", () => {
    const { root, cleanup } = createTempDir("super-dev-cli-temp-");
    try {
      initGitRepo(root);
      mkdirSync(join(root, ".super-dev"), { recursive: true });
      writeFileSync(
        join(root, ".super-dev", "config.json"),
        JSON.stringify({ upstream: { _comment: "keep", remote: "upstream", branch: "main" } }, null, 2) + "\n",
        "utf-8",
      );
      commitFiles(root, { "README.md": "# test\n" }, "init");
      const fixSha = commitFiles(root, { "src/fix.js": "fixed\n" }, "fix");

      const added = runCli([
        "--cwd", root, "upstream", "temp", "add", "fix-1",
        "--reason", "Crash", "--commit", fixSha, "--pr", "42", "--json",
      ]);
      assert.equal(added.status, 0, added.stderr);
      const payload = parseJsonStdout(added);
      assert.equal(payload.ok, true);
      assert.equal((payload.tempFix as { id: string; commits: string[] }).id, "fix-1");
      assert.deepEqual((payload.tempFix as { commits: string[] }).commits, [fixSha]);
      assert.deepEqual(payload.warnings, ["NO_TEST_COMMAND"]);
      assert.deepEqual(payload.files, ["src/fix.js"]);

      const config = JSON.parse(readFileSync(join(root, ".super-dev", "config.json"), "utf-8"));
      assert.equal(config.upstream._comment, "keep");
      assert.equal(config.upstream.tempFixes[0].removeWhen.pr, 42);

      const dup = runCli(["--cwd", root, "upstream", "temp", "add", "fix-1", "--reason", "x", "--commit", fixSha, "--json"]);
      assert.equal(dup.status, 1);
      assert.equal(parseJsonStdout(dup).code, "TEMP_FIX_EXISTS");

      const listed = runCli(["--cwd", root, "upstream", "temp", "list"]);
      assert.equal(listed.status, 0, listed.stderr);
      assert.match(listed.stdout, /fix-1/);
      assert.match(listed.stdout, /src\/fix\.js/);

      const removed = runCli(["--cwd", root, "upstream", "temp", "remove", "fix-1", "--json"]);
      assert.equal(removed.status, 0, removed.stderr);
      assert.equal((parseJsonStdout(removed).removed as { id: string }).id, "fix-1");

      const unknown = runCli(["--cwd", root, "upstream", "temp", "remove", "fix-1", "--json"]);
      assert.equal(unknown.status, 1);
      assert.equal(parseJsonStdout(unknown).code, "TEMP_FIX_NOT_FOUND");

      const missingCommit = runCli(["--cwd", root, "upstream", "temp", "add", "fix-2", "--reason", "x"]);
      assert.equal(missingCommit.status, 2);
      assert.match(missingCommit.stderr, /--commit/);

      const missingReason = runCli(["--cwd", root, "upstream", "temp", "add", "fix-2", "--commit", fixSha]);
      assert.equal(missingReason.status, 2);

      const badPr = runCli(["--cwd", root, "upstream", "temp", "add", "fix-2", "--reason", "x", "--commit", fixSha, "--pr", "0"]);
      assert.equal(badPr.status, 2);
    } finally {
      cleanup();
    }
  });

  test("upstream temp without an action exits 2 and help exits 0", () => {
    const noAction = runCli(["upstream", "temp"]);
    assert.equal(noAction.status, 2);
    assert.match(noAction.stderr, /super-dev upstream temp/);

    const unknownAction = runCli(["upstream", "temp", "frob"]);
    assert.equal(unknownAction.status, 2);

    const help = runCli(["upstream", "temp", "--help"]);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /super-dev upstream temp/);

    const addHelp = runCli(["upstream", "temp", "add", "--help"]);
    assert.equal(addHelp.status, 0, addHelp.stderr);
    assert.match(addHelp.stdout, /super-dev upstream temp add/);
    assert.match(addHelp.stdout, /Strongly recommended/);
    assert.match(addHelp.stdout, /worktree/);

    const topHelp = runCli(["upstream", "--help"]);
    assert.match(topHelp.stdout, /temp/);
  });

  for (const [sig, exitCode] of [["SIGTERM", 143], ["SIGINT", 130]] as const) {
  test(`upstream status --verify-temp stops the test's process tree and removes the worktree on ${sig}`, async () => {
    const { root, cleanup } = createTempDir("super-dev-cli-temp-signal-");
    try {
      const up = join(root, "up");
      const fork = join(root, "fork");
      initGitRepo(up);
      commitFiles(up, { "lib/vendor.js": "const x = a.y;\n", "README.md": "# up\n" }, "init");
      git(root, "clone", "-q", "-o", "upstream", up, fork);
      git(fork, "config", "user.name", "CLI Test");
      git(fork, "config", "user.email", "cli-test@example.com");
      mkdirSync(join(fork, ".super-dev"), { recursive: true });
      writeFileSync(
        join(fork, ".super-dev", "config.json"),
        JSON.stringify({ upstream: { remote: "upstream", branch: "main" } }, null, 2) + "\n",
        "utf-8",
      );
      commitFiles(fork, { ".super-dev/.gitignore": "*.json\n!config.json\n" }, "config");
      const fixSha = commitFiles(fork, { "lib/vendor.js": "const x = a?.y;\n" }, "fix");
      commitFiles(up, { "lib/guard.js": "export {};\n" }, "upstream guard");
      const started = join(root, "test-started");
      const pidFile = join(root, "grandchild-pid");
      // `sleep` runs as a grandchild of the CLI (child of the test's shell).
      const added = runCli([
        "--cwd", fork, "upstream", "temp", "add", "slow", "--reason", "crash", "--commit", fixSha,
        "--test-command",
        `sleep 30 & echo $! > ${JSON.stringify(pidFile)} && touch ${JSON.stringify(started)} && wait`,
        "--json",
      ]);
      assert.equal(added.status, 0, added.stderr);

      const child = spawn(process.execPath, [CLI_JS, "--cwd", fork, "upstream", "status", "--verify-temp", "--json"], {
        env: baseHermeticEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      });
      const exited = new Promise<number | null>((done) => child.on("exit", (code) => done(code)));
      const deadline = Date.now() + 20_000;
      while (!existsSync(started) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(existsSync(started), "the test command started");
      const worktrees = (): string[] =>
        git(fork, "worktree", "list", "--porcelain")
          .split("\n")
          .filter((l) => l.startsWith("worktree "))
          .map((l) => l.slice("worktree ".length));
      const during = worktrees();
      assert.equal(during.length, 2, "the throwaway worktree exists while the test runs");
      const sandbox = during.find((p) => realpathSync(p) !== realpathSync(fork)) ?? "";

      const grandchild = Number(readFileSync(pidFile, "utf-8").trim());
      assert.ok(grandchild > 0, "the grandchild pid was recorded");
      const alive = (pid: number): boolean => {
        try {
          process.kill(pid, 0);
          return true;
        } catch {
          return false;
        }
      };
      assert.ok(alive(grandchild), "the grandchild runs before the interrupt");

      child.kill(sig);
      assert.equal(await exited, exitCode);
      assert.equal(existsSync(sandbox), false, "the worktree directory is removed");
      assert.deepEqual(worktrees().map((p) => realpathSync(p)), [realpathSync(fork)]);
      const goneBy = Date.now() + 5_000;
      while (alive(grandchild) && Date.now() < goneBy) {
        await new Promise((r) => setTimeout(r, 50));
      }
      const survived = alive(grandchild);
      if (survived) process.kill(grandchild, "SIGKILL");
      assert.equal(survived, false, "the test's grandchild process is stopped too");
    } finally {
      cleanup();
    }
  });
  }

  test("upstream status --verify-temp --json emits tempFixes with verdicts; test output goes to stderr", () => {
    const { root, cleanup } = createTempDir("super-dev-cli-temp-status-");
    try {
      const up = join(root, "up");
      const fork = join(root, "fork");
      initGitRepo(up);
      commitFiles(up, { "lib/vendor.js": "const x = a.y;\n", "README.md": "# up\n" }, "init");
      git(root, "clone", "-q", "-o", "upstream", up, fork);
      git(fork, "config", "user.name", "CLI Test");
      git(fork, "config", "user.email", "cli-test@example.com");
      mkdirSync(join(fork, ".super-dev"), { recursive: true });
      writeFileSync(
        join(fork, ".super-dev", "config.json"),
        JSON.stringify({ upstream: { remote: "upstream", branch: "main" } }, null, 2) + "\n",
        "utf-8",
      );
      commitFiles(fork, { ".super-dev/.gitignore": "*.json\n!config.json\n" }, "config");
      const fixSha = commitFiles(fork, { "lib/vendor.js": "const x = a?.y;\n" }, "fix");
      commitFiles(up, { "lib/guard.js": "export {};\n" }, "upstream guard");

      const added = runCli([
        "--cwd", fork, "upstream", "temp", "add", "vendor-null", "--reason", "crash", "--commit", fixSha,
        "--test-command", "echo temp-test-output && (grep -qF '?.y' lib/vendor.js || test -f lib/guard.js)",
        "--json",
      ]);
      assert.equal(added.status, 0, added.stderr);

      const plain = runCli(["--cwd", fork, "upstream", "status", "--json"]);
      assert.equal(plain.status, 0, plain.stderr);
      const plainFixes = parseJsonStdout(plain).tempFixes as Array<{ id: string; verdict: string; test: { ran: boolean } }>;
      assert.equal(plainFixes.length, 1);
      assert.equal(plainFixes[0].id, "vendor-null");
      assert.equal(plainFixes[0].verdict, "unknown");
      assert.equal(plainFixes[0].test.ran, false);
      assert.doesNotMatch(plain.stderr, /temp-test-output/);

      const verified = runCli(["--cwd", fork, "upstream", "status", "--verify-temp", "--json"]);
      assert.equal(verified.status, 0, verified.stderr);
      const payload = parseJsonStdout(verified);
      assert.equal(payload.ok, true);
      const fixes = payload.tempFixes as Array<{ verdict: string; evidence: string[]; test: { result: string } }>;
      assert.equal(fixes[0].test.result, "passed-without-fix");
      assert.equal(fixes[0].verdict, "obsolete");
      assert.ok(fixes[0].evidence.length > 0);
      assert.match(verified.stderr, /temp-test-output/);
      assert.doesNotMatch(verified.stdout, /temp-test-output\n/);
    } finally {
      cleanup();
    }
  });

  test("conflicting resolve flags exit 2", () => {
    const res1 = runCli(["upstream", "resolve", "foo.txt", "--strategy", "ours", "--stdin"]);
    assert.equal(res1.status, 2);
    assert.match(res1.stderr, /--stdin and --content-file can only be used with --strategy manual/);

    const res2 = runCli([
      "upstream",
      "resolve",
      "foo.txt",
      "--strategy",
      "manual",
      "--stdin",
      "--content-file",
      "x.txt",
    ]);
    assert.equal(res2.status, 2);
    assert.match(res2.stderr, /Cannot use both --stdin and --content-file/);
  });

  test("upstream verify live gate streaming in text and --json modes (passing and failing)", () => {
    const { root, cleanup } = createTempDir("super-dev-cli-verify-");
    try {
      initGitRepo(root);
      mkdirSync(join(root, ".super-dev"), { recursive: true });
      writeFileSync(
        join(root, ".super-dev", "config.json"),
        JSON.stringify(
          {
            upstream: {
              remote: "upstream",
              branch: "main",
              policies: { always_ours: [], always_theirs: [], manual_review: [] },
              categories: {},
            },
          },
          null,
          2,
        ) + "\n",
        "utf-8",
      );
      commitFiles(root, { "README.md": "# test\n" }, "init");

      const cmd = "echo LIVE_LINE_1; echo LIVE_ERR_2 >&2";

      // Text mode: LIVE_LINE_1 is streamed ONCE to stdout (not duplicated in trailing summary),
      // and LIVE_ERR_2 is streamed to stderr.
      const textRes = runCli(["--cwd", root, "upstream", "verify", "--command", cmd]);
      assert.equal(textRes.status, 0, textRes.stderr);
      const streamedStdoutLines = textRes.stdout.split("\n").filter((line) => line === "LIVE_LINE_1");
      assert.equal(
        streamedStdoutLines.length,
        1,
        `Expected LIVE_LINE_1 line exactly once in stdout, got ${streamedStdoutLines.length}:\n${textRes.stdout}`,
      );
      const summaryIndex = textRes.stdout.indexOf("## Verification Results");
      assert.ok(summaryIndex > 0, "Expected live output before trailing summary");
      const summaryPart = textRes.stdout.slice(summaryIndex);
      assert.doesNotMatch(
        summaryPart,
        /^LIVE_LINE_1$/m,
        "Trailing summary must not duplicate streamed gate stdout",
      );
      assert.equal(
        textRes.stderr.split("\n").filter((line) => line === "LIVE_ERR_2").length,
        1,
        "Expected LIVE_ERR_2 line once in stderr",
      );
      assert.equal(
        textRes.stdout.split("\n").filter((line) => line === "LIVE_ERR_2").length,
        0,
        "Did not expect LIVE_ERR_2 line in stdout",
      );

      // JSON mode: stdout is a single pure JSON line with zero leaked gate lines;
      // both gate stdout and stderr stream to stderr.
      const jsonRes = runCli(["--cwd", root, "upstream", "verify", "--command", cmd, "--json"]);
      assert.equal(jsonRes.status, 0, jsonRes.stderr);
      assert.equal(
        jsonRes.stdout.trim().split("\n").length,
        1,
        `Expected a single pure JSON line on stdout, got:\n${jsonRes.stdout}`,
      );
      assert.equal(
        jsonRes.stdout.split("\n").filter((line) => line === "LIVE_LINE_1" || line === "LIVE_ERR_2").length,
        0,
        "stdout must not contain leaked gate lines in --json mode",
      );
      const jsonPayload = parseJsonStdout(jsonRes);
      assert.equal(jsonPayload.ok, true);
      assert.equal(jsonPayload.allPassed, true);
      assert.ok(Array.isArray(jsonPayload.gates));
      assert.equal((jsonPayload.gates as Array<{ passed: boolean }>)[0]?.passed, true);
      assert.equal(
        jsonRes.stderr.split("\n").filter((line) => line === "LIVE_LINE_1").length,
        1,
        "Expected LIVE_LINE_1 streamed to stderr in --json mode",
      );
      assert.equal(
        jsonRes.stderr.split("\n").filter((line) => line === "LIVE_ERR_2").length,
        1,
        "Expected LIVE_ERR_2 streamed to stderr in --json mode",
      );

      // Failing gate in --json mode -> exit 1, pure valid JSON on stdout with ok: false, allPassed: false
      const failRes = runCli([
        "--cwd",
        root,
        "upstream",
        "verify",
        "--command",
        "echo FAIL_DETAIL; exit 1",
        "--json",
      ]);
      assert.equal(failRes.status, 1);
      assert.equal(failRes.stdout.trim().split("\n").length, 1);
      assert.equal(
        failRes.stdout.split("\n").filter((line) => line === "FAIL_DETAIL").length,
        0,
      );
      assert.equal(
        failRes.stderr.split("\n").filter((line) => line === "FAIL_DETAIL").length,
        1,
      );
      const failPayload = parseJsonStdout(failRes);
      assert.equal(failPayload.ok, false);
      assert.equal(failPayload.allPassed, false);
      assert.equal(failPayload.code, "GATE_FAILED");
    } finally {
      cleanup();
    }
  });

  test("upstream resolve --strategy manual --stdin resolves a real git conflict cleanly", () => {
    const { root, cleanup } = createTempDir("super-dev-cli-conflict-");
    try {
      const upstreamRepo = join(root, "upstream-repo");
      const localRepo = join(root, "local-repo");

      // Create upstream repo with base commit
      initGitRepo(upstreamRepo);
      commitFiles(upstreamRepo, { "shared.txt": "base line\n" }, "base commit");

      // Clone to local fork
      execFileSync("git", ["clone", "-q", upstreamRepo, localRepo], {
        env: baseHermeticEnv(),
        stdio: ["ignore", "pipe", "pipe"],
      });
      git(localRepo, "config", "user.name", "CLI Test");
      git(localRepo, "config", "user.email", "cli-test@example.com");
      git(localRepo, "config", "commit.gpgsign", "false");

      // Diverge upstream and local on shared.txt
      commitFiles(upstreamRepo, { "shared.txt": "upstream version\n" }, "upstream change");
      commitFiles(localRepo, { "shared.txt": "local version\n" }, "local change");

      // Initialize upstream config and start merge via CLI
      const initRes = runCli([
        "--cwd",
        localRepo,
        "upstream",
        "status",
        "--remote-url",
        upstreamRepo,
        "--json",
      ]);
      assert.equal(initRes.status, 0, initRes.stdout + initRes.stderr);

      const mergeRes = runCli([
        "--cwd",
        localRepo,
        "upstream",
        "status",
        "--start-merge",
        "--json",
      ]);
      assert.equal(mergeRes.status, 0, mergeRes.stdout + mergeRes.stderr);

      // Verify conflict actually exists before resolving
      const conflicted = git(localRepo, "diff", "--name-only", "--diff-filter=U");
      assert.equal(conflicted, "shared.txt");

      // Resolve via manual + --stdin
      const resolvedContent = "merged manually via stdin\n";
      const resolveRes = runCli(
        [
          "--cwd",
          localRepo,
          "upstream",
          "resolve",
          "shared.txt",
          "--strategy",
          "manual",
          "--stdin",
          "--json",
        ],
        { input: resolvedContent },
      );
      assert.equal(resolveRes.status, 0, resolveRes.stdout + resolveRes.stderr);
      const resolveJson = parseJsonStdout(resolveRes);
      assert.equal(resolveJson.ok, true);
      assert.equal(resolveJson.file, "shared.txt");
      assert.equal(resolveJson.strategy, "manual");
      assert.equal(resolveJson.remainingConflicts, 0);

      assert.equal(readFileSync(join(localRepo, "shared.txt"), "utf-8"), resolvedContent);
      assert.equal(git(localRepo, "diff", "--name-only", "--diff-filter=U"), "");
    } finally {
      cleanup();
    }
  });
});

// ===========================================================================
// 6. `update` (`superDevUpdate` unit tests with temp dirs)
// ===========================================================================

describe("superDevUpdate unit tests", () => {
  test("symlink creation, idempotent re-run, atomic stale update, non-clobbering regular file, and PATH shadowing", async () => {
    const { root, cleanup } = createTempDir("super-dev-cli-update-");
    try {
      const skillsSrcDir = join(root, "skills-src");
      const skillsDestDir = join(root, "skills-dest");
      const localBinDir = join(root, "local-bin");
      const cliShPath = join(root, "cli.sh");
      const cliJsPath = join(root, "dist", "cli.js");

      mkdirSync(join(skillsSrcDir, "demo-skill"), { recursive: true });
      writeFileSync(join(skillsSrcDir, "demo-skill", "SKILL.md"), "# Demo Skill\n", "utf-8");
      writeFileSync(cliShPath, "#!/bin/sh\necho ok\n", "utf-8");
      chmodSync(cliShPath, 0o755);

      const linkPath = join(localBinDir, "super-dev");

      // 1. Symlink creation
      const created = await superDevUpdate({
        skipPull: true,
        skillsSrcDir,
        skillsDestDir,
        localBinDir,
        cliShPath,
        cliJsPath,
        pathEnv: localBinDir,
      });
      assert.equal(created.ok, true);
      assert.equal((created.data?.binLink as { status: string }).status, "created");
      assert.equal(lstatSync(linkPath).isSymbolicLink(), true);
      assert.equal(readlinkSync(linkPath), resolve(cliShPath));
      assert.equal((created.data?.pathCheck as { pointsToRepo: boolean }).pointsToRepo, true);
      assert.deepEqual((created.data?.pathCheck as { warnings: string[] }).warnings, []);
      assert.equal((created.data?.skills as Array<{ action: string }>)[0]?.action, "created");

      // 2. Idempotent re-run
      const rerun = await superDevUpdate({
        skipPull: true,
        skillsSrcDir,
        skillsDestDir,
        localBinDir,
        cliShPath,
        cliJsPath,
        pathEnv: localBinDir,
      });
      assert.equal(rerun.ok, true);
      assert.equal((rerun.data?.binLink as { status: string }).status, "ok");
      assert.equal((rerun.data?.skills as Array<{ action: string }>)[0]?.action, "ok");
      assert.equal((rerun.data?.pathCheck as { pointsToRepo: boolean }).pointsToRepo, true);

      // 3. Atomic update of stale symlink
      const staleTarget = join(root, "old-cli.sh");
      unlinkSync(linkPath);
      symlinkSync(staleTarget, linkPath);

      const updated = await superDevUpdate({
        skipPull: true,
        skillsSrcDir,
        skillsDestDir,
        localBinDir,
        cliShPath,
        cliJsPath,
        pathEnv: localBinDir,
      });
      assert.equal(updated.ok, true);
      assert.equal((updated.data?.binLink as { status: string }).status, "updated");
      assert.equal(readlinkSync(linkPath), resolve(cliShPath));
      const binEntries = readdirSync(localBinDir);
      assert.deepEqual(binEntries, ["super-dev"], "No leftover temporary symlink files");

      // 4. Non-clobbering warning when super-dev is a regular file
      unlinkSync(linkPath);
      writeFileSync(linkPath, "#!/bin/sh\necho custom-binary\n", "utf-8");
      chmodSync(linkPath, 0o755);

      const blocked = await superDevUpdate({
        skipPull: true,
        skillsSrcDir,
        skillsDestDir,
        localBinDir,
        cliShPath,
        cliJsPath,
        pathEnv: localBinDir,
      });
      assert.equal(blocked.ok, true);
      const blockedLink = blocked.data?.binLink as {
        status: string;
        warning?: string;
        fixCommand?: string;
      };
      assert.equal(blockedLink.status, "blocked");
      assert.match(blockedLink.warning ?? "", /not overwritten/i);
      assert.ok(blockedLink.fixCommand);
      assert.equal(lstatSync(linkPath).isSymbolicLink(), false);
      assert.equal(readFileSync(linkPath, "utf-8"), "#!/bin/sh\necho custom-binary\n");
      assert.match(blocked.text, /warnings/i);

      // 5. PATH shadowing warning
      unlinkSync(linkPath);
      symlinkSync(cliShPath, linkPath);

      const shadowBinDir = join(root, "shadow-bin");
      mkdirSync(shadowBinDir, { recursive: true });
      const shadowBin = join(shadowBinDir, "super-dev");
      writeFileSync(shadowBin, "#!/bin/sh\necho shadow\n", "utf-8");
      chmodSync(shadowBin, 0o755);

      const shadowed = await superDevUpdate({
        skipPull: true,
        skillsSrcDir,
        skillsDestDir,
        localBinDir,
        cliShPath,
        cliJsPath,
        pathEnv: `${shadowBinDir}${delimiter}${localBinDir}`,
      });
      assert.equal(shadowed.ok, true);
      assert.equal((shadowed.data?.binLink as { status: string }).status, "ok");
      const pathCheck = shadowed.data?.pathCheck as {
        pointsToRepo: boolean;
        shadowedBy: string | null;
        warnings: string[];
      };
      assert.equal(pathCheck.pointsToRepo, false);
      assert.equal(pathCheck.shadowedBy, shadowBin);
      assert.ok(
        pathCheck.warnings.some((w) => w.includes("shadowed")),
        `Expected shadowing warning, got: ${JSON.stringify(pathCheck.warnings)}`,
      );
      assert.match(shadowed.text, /shadowed/i);
    } finally {
      cleanup();
    }
  });

  test("superDevInstall syncs ~/.claude/skills only when ~/.claude exists, and superDevUninstall removes only repo symlinks", async () => {
    const { root, cleanup } = createTempDir("super-dev-install-uninstall-");
    try {
      const skillsSrcDir = join(root, "skills-src");
      const skillsDestDir = join(root, "agents-skills");
      const claudeDir = join(root, ".claude");
      const localBinDir = join(root, "local-bin");
      const cliShPath = join(root, "cli.sh");
      const cliJsPath = join(root, "dist", "cli.js");

      mkdirSync(join(skillsSrcDir, "my-skill"), { recursive: true });
      writeFileSync(join(skillsSrcDir, "my-skill", "SKILL.md"), "# My Skill\n", "utf-8");
      writeFileSync(cliShPath, "#!/bin/sh\necho ok\n", "utf-8");
      chmodSync(cliShPath, 0o755);

      // Add an unrelated user-authored skill in ~/.agents/skills that must NEVER be touched
      mkdirSync(join(skillsDestDir, "custom-user-skill"), { recursive: true });
      writeFileSync(join(skillsDestDir, "custom-user-skill", "SKILL.md"), "# Custom\n", "utf-8");

      // 1. When ~/.claude does NOT exist, install only syncs ~/.agents/skills (does NOT create ~/.claude)
      const withoutClaude = await superDevInstall({
        skillsSrcDir,
        skillsDestDir,
        claudeDir,
        localBinDir,
        cliShPath,
        cliJsPath,
        pathEnv: localBinDir,
      });
      assert.equal(withoutClaude.ok, true);
      assert.equal(existsSync(claudeDir), false, "Must not create ~/.claude when absent");
      assert.equal(lstatSync(join(skillsDestDir, "my-skill")).isSymbolicLink(), true);
      assert.equal(lstatSync(join(localBinDir, "super-dev")).isSymbolicLink(), true);

      // 2. When ~/.claude DOES exist, install also syncs into ~/.claude/skills/
      mkdirSync(claudeDir, { recursive: true });
      const withClaude = await superDevInstall({
        skillsSrcDir,
        skillsDestDir,
        claudeDir,
        localBinDir,
        cliShPath,
        cliJsPath,
        pathEnv: localBinDir,
      });
      assert.equal(withClaude.ok, true);
      const claudeSkillLink = join(claudeDir, "skills", "my-skill");
      assert.equal(lstatSync(claudeSkillLink).isSymbolicLink(), true);
      assert.equal(readlinkSync(claudeSkillLink), resolve(skillsSrcDir, "my-skill"));

      // Put a third-party symlink in ~/.claude/skills pointing outside skillsSrcDir
      const thirdPartySkill = join(root, "third-party-skill");
      mkdirSync(thirdPartySkill, { recursive: true });
      const thirdPartyLink = join(claudeDir, "skills", "third-party");
      symlinkSync(thirdPartySkill, thirdPartyLink);

      // 3. Uninstall removes CLI link + repo skill links in both dirs, leaving user & third-party skills intact
      const uninstalled = await superDevUninstall({
        skillsSrcDir,
        skillsDestDir,
        claudeDir,
        localBinDir,
        cliShPath,
        cliJsPath,
      });
      assert.equal(uninstalled.ok, true);
      assert.equal(uninstalled.data?.removedBinLink, true);
      assert.equal((uninstalled.data?.removedSkills as unknown[]).length, 2);
      assert.equal(existsSync(join(localBinDir, "super-dev")), false);
      assert.equal(existsSync(join(skillsDestDir, "my-skill")), false);
      assert.equal(existsSync(claudeSkillLink), false);
      assert.equal(
        existsSync(join(skillsDestDir, "custom-user-skill", "SKILL.md")),
        true,
        "User-authored skill must be preserved",
      );
      assert.equal(
        lstatSync(thirdPartyLink).isSymbolicLink(),
        true,
        "Third-party skill symlink must be preserved",
      );

      // 4. Help flags, --list-skills, and validation errors for install & uninstall
      const installHelp = runCli(["install", "--help"]);
      assert.equal(installHelp.status, 0);
      assert.match(installHelp.stdout, /super-dev install/);

      const uninstallHelp = runCli(["uninstall", "--help"]);
      assert.equal(uninstallHelp.status, 0);
      assert.match(uninstallHelp.stdout, /super-dev uninstall/);

      const listSkills = runCli(["install", "--list-skills", "--json"]);
      assert.equal(listSkills.status, 0, listSkills.stderr);
      const listed = parseJsonStdout(listSkills);
      assert.equal(listed.ok, true);
      assert.ok(Array.isArray(listed.skills));
      assert.ok((listed.skills as Array<{ name: string }>).some((s) => s.name === "spec-plan"));

      const unknownSkill = runCli(["install", "--skill", "does-not-exist", "--json"]);
      assert.equal(unknownSkill.status, 2);
      assert.equal(parseJsonStdout(unknownSkill).code, "INVALID_ARGS");

      const conflictingFlags = runCli(["install", "--all", "--no-skills", "--json"]);
      assert.equal(conflictingFlags.status, 2);
      assert.equal(parseJsonStdout(conflictingFlags).code, "INVALID_ARGS");
    } finally {
      cleanup();
    }
  });

  test("superDevInstall and superDevUpdate sync ~/.kiro/skills only when ~/.kiro exists, and superDevUninstall removes only repo symlinks", async () => {
    const { root, cleanup } = createTempDir("super-dev-kiro-skills-");
    try {
      const skillsSrcDir = join(root, "skills-src");
      const skillsDestDir = join(root, "agents-skills");
      const kiroDir = join(root, ".kiro");
      const installConfigPath = join(root, "install.json");
      const localBinDir = join(root, "local-bin");
      const cliShPath = join(root, "cli.sh");
      const cliJsPath = join(root, "dist", "cli.js");

      mkdirSync(join(skillsSrcDir, "spec-execute"), { recursive: true });
      writeFileSync(
        join(skillsSrcDir, "spec-execute", "SKILL.md"),
        "---\nname: spec-execute\ndescription: Execute spec tasks.\n---\n# Spec Execute\n",
        "utf-8",
      );
      writeFileSync(cliShPath, "#!/bin/sh\necho ok\n", "utf-8");
      chmodSync(cliShPath, 0o755);

      // 1. When ~/.kiro does NOT exist, install must NOT create ~/.kiro
      const withoutKiro = await superDevInstall({
        skillsSrcDir,
        skillsDestDir,
        kiroDir,
        installConfigPath,
        localBinDir,
        cliShPath,
        cliJsPath,
        pathEnv: localBinDir,
      });
      assert.equal(withoutKiro.ok, true);
      assert.equal(existsSync(kiroDir), false, "Must not create ~/.kiro when absent");

      // 2. When ~/.kiro DOES exist, install and update sync selected skills into ~/.kiro/skills/
      mkdirSync(kiroDir, { recursive: true });
      const withKiro = await superDevUpdate({
        skipPull: true,
        skillsSrcDir,
        skillsDestDir,
        kiroDir,
        installConfigPath,
        localBinDir,
        cliShPath,
        cliJsPath,
        pathEnv: localBinDir,
      });
      assert.equal(withKiro.ok, true);
      const kiroSkillLink = join(kiroDir, "skills", "spec-execute");
      assert.equal(lstatSync(kiroSkillLink).isSymbolicLink(), true);
      assert.equal(readlinkSync(kiroSkillLink), resolve(skillsSrcDir, "spec-execute"));

      // Put a user-authored skill and a third-party symlink in ~/.kiro/skills/
      mkdirSync(join(kiroDir, "skills", "user-kiro-skill"), { recursive: true });
      writeFileSync(join(kiroDir, "skills", "user-kiro-skill", "SKILL.md"), "# User\n", "utf-8");
      const thirdPartySkill = join(root, "third-party-skill");
      mkdirSync(thirdPartySkill, { recursive: true });
      const thirdPartyLink = join(kiroDir, "skills", "third-party");
      symlinkSync(thirdPartySkill, thirdPartyLink);

      // 3. Uninstall removes repo skill links in both dirs while keeping user & third-party Kiro skills
      const uninstalled = await superDevUninstall({
        skillsSrcDir,
        skillsDestDir,
        kiroDir,
        installConfigPath,
        localBinDir,
        cliShPath,
        cliJsPath,
      });
      assert.equal(uninstalled.ok, true);
      assert.equal((uninstalled.data?.removedSkills as unknown[]).length, 2);
      assert.equal(existsSync(kiroSkillLink), false);
      assert.equal(existsSync(join(kiroDir, "skills", "user-kiro-skill", "SKILL.md")), true);
      assert.equal(lstatSync(thirdPartyLink).isSymbolicLink(), true);
    } finally {
      cleanup();
    }
  });

  test("selective skill install persists selection, prunes deselected repo symlinks, and superDevUpdate honors it", async () => {
    const { root, cleanup } = createTempDir("super-dev-selective-skills-");
    try {
      const skillsSrcDir = join(root, "skills-src");
      const skillsDestDir = join(root, "agents-skills");
      const installConfigPath = join(root, "install.json");
      const localBinDir = join(root, "local-bin");
      const cliShPath = join(root, "cli.sh");
      const cliJsPath = join(root, "dist", "cli.js");

      for (const name of ["alpha", "beta", "gamma"]) {
        mkdirSync(join(skillsSrcDir, name), { recursive: true });
        writeFileSync(
          join(skillsSrcDir, name, "SKILL.md"),
          `---\nname: ${name}\ndescription: "Skill ${name}."\n---\n`,
          "utf-8",
        );
      }
      writeFileSync(cliShPath, "#!/bin/sh\necho ok\n", "utf-8");
      chmodSync(cliShPath, 0o755);

      // User's own skill must never be pruned
      mkdirSync(join(skillsDestDir, "user-owned"), { recursive: true });
      writeFileSync(join(skillsDestDir, "user-owned", "SKILL.md"), "# User\n", "utf-8");

      // 1. Install only alpha and beta
      const first = await superDevInstall({
        skills: ["alpha", "beta"],
        skillsSrcDir,
        skillsDestDir,
        installConfigPath,
        localBinDir,
        cliShPath,
        cliJsPath,
        pathEnv: localBinDir,
      });
      assert.equal(first.ok, true);
      assert.deepEqual(first.data?.selectedSkills, ["alpha", "beta"]);
      assert.equal(lstatSync(join(skillsDestDir, "alpha")).isSymbolicLink(), true);
      assert.equal(lstatSync(join(skillsDestDir, "beta")).isSymbolicLink(), true);
      assert.equal(existsSync(join(skillsDestDir, "gamma")), false);

      // 2. Re-install with only alpha -> prunes beta, preserves user-owned
      const narrowed = await superDevInstall({
        skills: ["alpha"],
        skillsSrcDir,
        skillsDestDir,
        installConfigPath,
        localBinDir,
        cliShPath,
        cliJsPath,
        pathEnv: localBinDir,
      });
      assert.equal(narrowed.ok, true);
      assert.equal(lstatSync(join(skillsDestDir, "alpha")).isSymbolicLink(), true);
      assert.equal(existsSync(join(skillsDestDir, "beta")), false, "Deselected beta must be pruned");
      assert.equal(existsSync(join(skillsDestDir, "user-owned", "SKILL.md")), true);

      // 3. superDevUpdate honors saved selection (only alpha) and notifies about beta & gamma
      const updated = await superDevUpdate({
        skipPull: true,
        skillsSrcDir,
        skillsDestDir,
        installConfigPath,
        localBinDir,
        cliShPath,
        cliJsPath,
        pathEnv: localBinDir,
      });
      assert.equal(updated.ok, true);
      assert.equal(lstatSync(join(skillsDestDir, "alpha")).isSymbolicLink(), true);
      assert.equal(existsSync(join(skillsDestDir, "beta")), false, "Update must not re-install unchecked beta");
      assert.equal(existsSync(join(skillsDestDir, "gamma")), false, "Update must not force-install gamma");
      assert.deepEqual(updated.data?.availableUnselected, ["beta", "gamma"]);
      assert.match(updated.text, /super-dev install/);

      // 4. Install with empty skills (--no-skills) removes alpha and saves []
      const none = await superDevInstall({
        skills: [],
        skillsSrcDir,
        skillsDestDir,
        installConfigPath,
        localBinDir,
        cliShPath,
        cliJsPath,
        pathEnv: localBinDir,
      });
      assert.equal(none.ok, true);
      assert.deepEqual(none.data?.selectedSkills, []);
      assert.equal(existsSync(join(skillsDestDir, "alpha")), false);
      assert.equal(existsSync(join(skillsDestDir, "user-owned", "SKILL.md")), true);
    } finally {
      cleanup();
    }
  });
});

// ===========================================================================
// 7. `cli.sh` smoke test
// ===========================================================================

describe("cli.sh smoke test", () => {
  test("direct ./cli.sh --help and symlinked invocation exit 0 with clean TOP_HELP on stdout", () => {
    const { root, cleanup } = createTempDir("super-dev-cli-sh-");
    try {
      assert.ok(existsSync(CLI_SH), "cli.sh must exist");

      // Direct invocation
      const direct = spawnSync(CLI_SH, ["--help"], {
        cwd: REPO_ROOT,
        env: baseHermeticEnv(),
        encoding: "utf-8",
        timeout: 30_000,
      });
      if (direct.error) throw direct.error;
      assert.equal(direct.status, 0, direct.stderr);
      assert.equal(direct.stdout, TOP_HELP);
      assert.equal(direct.stderr, "");

      // Symlinked invocation from a temp directory
      const symlinkPath = join(root, "super-dev");
      symlinkSync(CLI_SH, symlinkPath);

      const viaSymlink = spawnSync(symlinkPath, ["--help"], {
        cwd: root,
        env: baseHermeticEnv(),
        encoding: "utf-8",
        timeout: 30_000,
      });
      if (viaSymlink.error) throw viaSymlink.error;
      assert.equal(viaSymlink.status, 0, viaSymlink.stderr);
      assert.equal(viaSymlink.stdout, TOP_HELP);
      assert.equal(viaSymlink.stderr, "");
    } finally {
      cleanup();
    }
  });
});
