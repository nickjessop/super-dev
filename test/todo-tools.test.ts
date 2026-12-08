import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  resolveList,
  todoAdd,
  todoCheck,
  todoClear,
  todoCreate,
  todoRead,
  todoRemove,
  todoUncheck,
  todoUpdate,
  todoWrite,
  type TodoList,
  type TodoNextAction,
} from "../src/lib/todo-tools.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, "..");
const CLI_JS = join(REPO_ROOT, "dist", "cli.js");

function createTempDir(prefix: string): { root: string; cleanup: () => void } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  return {
    root,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

interface RunResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

function runCli(
  args: string[],
  opts?: {
    cwd?: string;
    todoDir?: string;
    input?: string;
  },
): RunResult {
  const res = spawnSync(process.execPath, [CLI_JS, ...args], {
    cwd: opts?.cwd ?? REPO_ROOT,
    env: {
      ...process.env,
      ...(opts?.todoDir ? { SUPER_DEV_TODO_DIR: opts.todoDir } : {}),
    },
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
    `Expected JSON stdout, got empty (stderr: ${JSON.stringify(res.stderr)})`,
  );
  return JSON.parse(res.stdout) as Record<string, unknown>;
}

function writeRawList(todoDir: string, list: TodoList): void {
  mkdirSync(todoDir, { recursive: true });
  writeFileSync(join(todoDir, `${list.id}.json`), JSON.stringify(list, null, 2), "utf-8");
}

// ===========================================================================
// 1. Short ID generation & legacy numeric ID compatibility
// ===========================================================================

describe("todo ID generation and legacy compatibility", () => {
  test("generates short <slug>-<4hex> IDs with truncation and fallback", async () => {
    const { root, cleanup } = createTempDir("todo-id-gen-");
    try {
      const r1 = await todoCreate({ goal: "Ship CLI", tasks: [], todoDir: root });
      assert.equal(r1.ok, true);
      const id1 = (r1.data?.list as TodoList).id;
      assert.match(id1, /^ship-cli-[0-9a-f]{4}$/);

      // Long goal truncates to <= 16 chars and strips trailing hyphen before -<4hex>
      const r2 = await todoCreate({
        goal: "Fix the big bug now please",
        tasks: [],
        todoDir: root,
      });
      assert.equal(r2.ok, true);
      const id2 = (r2.data?.list as TodoList).id;
      // "fix-the-big-bug-now-please".slice(0, 16) === "fix-the-big-bug-" -> trimmed to "fix-the-big-bug"
      assert.match(id2, /^fix-the-big-bug-[0-9a-f]{4}$/);
      assert.ok(!id2.includes("--"), `Expected no double hyphen in ${id2}`);

      // Punctuation-only goal falls back to "todo"
      const r3 = await todoCreate({ goal: "!!! --- ???", tasks: [], todoDir: root });
      assert.equal(r3.ok, true);
      const id3 = (r3.data?.list as TodoList).id;
      assert.match(id3, /^todo-[0-9a-f]{4}$/);
    } finally {
      cleanup();
    }
  });

  test("legacy 13-digit numeric list without cwd/project reads, updates, and populates project metadata", async () => {
    const { root, cleanup } = createTempDir("todo-legacy-");
    const projectDir = join(root, "alpha-app");
    const todoDir = join(root, "todos");
    mkdirSync(projectDir, { recursive: true });

    try {
      const legacy: TodoList = {
        id: "1796762769517",
        goal: "Legacy task list",
        tasks: [
          { description: "Old step 1", done: false },
          { description: "Old step 2", done: true },
        ],
        createdAt: "2026-01-01T00:00:00.000Z",
        updatedAt: "2026-01-01T00:00:00.000Z",
      };
      writeRawList(todoDir, legacy);

      // Read without project tag in header
      const readRes = await todoRead({ id: "1796762769517", todoDir });
      assert.equal(readRes.ok, true);
      assert.match(readRes.text, /📋 TODO \[id: 1796762769517\]\nGoal: Legacy task list/);
      assert.match(readRes.text, /1\. \[ \] Old step 1/);
      assert.match(readRes.text, /2\. \[x\] Old step 2/);

      // Check using prefix and cwd -> populates cwd & project on legacy list
      const checkRes = await todoCheck({
        id: "179676",
        targets: ["1"],
        cwd: projectDir,
        todoDir,
      });
      assert.equal(checkRes.ok, true);
      const updated = checkRes.data?.list as TodoList;
      assert.equal(updated.id, "1796762769517");
      assert.equal(updated.cwd, projectDir);
      assert.equal(updated.project, "alpha-app");
      assert.equal(updated.tasks[0].done, true);
      assert.match(checkRes.text, /📋 TODO \[id: 1796762769517\] \(alpha-app\)/);
      assert.match(checkRes.text, /Next: super-dev todo clear --id 1796762769517/);

      // Updating from another cwd preserves original project/cwd
      const otherDir = join(root, "beta-app");
      mkdirSync(otherDir, { recursive: true });
      const uncheckRes = await todoUncheck({
        id: "179676",
        targets: ["1"],
        cwd: otherDir,
        todoDir,
      });
      assert.equal(uncheckRes.ok, true);
      assert.equal((uncheckRes.data?.list as TodoList).project, "alpha-app");
      assert.equal((uncheckRes.data?.list as TodoList).cwd, projectDir);
    } finally {
      cleanup();
    }
  });
});

// ===========================================================================
// 2. Prefix ID resolution & path traversal rejection
// ===========================================================================

describe("todo prefix ID resolution and safety", () => {
  test("supports exact match, unique prefix, ambiguous prefix, not found, and invalid IDs", async () => {
    const { root, cleanup } = createTempDir("todo-resolve-");
    try {
      const now = new Date().toISOString();
      writeRawList(root, {
        id: "ship",
        goal: "Exact ship",
        tasks: [],
        createdAt: now,
        updatedAt: now,
      });
      writeRawList(root, {
        id: "ship-cli-a1b2",
        goal: "Ship CLI",
        tasks: [],
        createdAt: now,
        updatedAt: now,
      });
      writeRawList(root, {
        id: "ship-cli-c3d4",
        goal: "Ship CLI 2",
        tasks: [],
        createdAt: now,
        updatedAt: now,
      });

      // Exact match wins even though other IDs start with "ship"
      const exact = resolveList(root, "ship");
      assert.equal(exact.ok, true);
      if (exact.ok) assert.equal(exact.list.id, "ship");

      // Unique prefix
      const unique = resolveList(root, "ship-cli-a1");
      assert.equal(unique.ok, true);
      if (unique.ok) assert.equal(unique.list.id, "ship-cli-a1b2");

      // Ambiguous prefix
      const ambig = resolveList(root, "ship-cli");
      assert.equal(ambig.ok, false);
      if (!ambig.ok) {
        assert.equal(ambig.error.errorCode, "AMBIGUOUS_ID");
        assert.equal(ambig.error.exitCode, 1);
        assert.match(ambig.error.text, /ship-cli-a1b2/);
        assert.match(ambig.error.text, /ship-cli-c3d4/);
      }

      // Not found
      const missing = resolveList(root, "does-not-exist");
      assert.equal(missing.ok, false);
      if (!missing.ok) {
        assert.equal(missing.error.errorCode, "NOT_FOUND");
        assert.equal(missing.error.exitCode, 1);
      }

      // Path traversal and invalid characters
      for (const bad of ["../etc/passwd", "a/b", "a\\b", ".", "..", "has space", ""]) {
        const res = resolveList(root, bad);
        assert.equal(res.ok, false, `Expected ${JSON.stringify(bad)} to be rejected`);
        if (!res.ok) {
          assert.equal(res.error.errorCode, "INVALID_ID");
          assert.equal(res.error.exitCode, 1);
        }
      }

      // Clear also uses prefix resolution
      const cleared = await todoClear({ id: "ship-cli-c3", todoDir: root });
      assert.equal(cleared.ok, true);
      assert.deepEqual(cleared.data?.deletedIds, ["ship-cli-c3d4"]);
    } finally {
      cleanup();
    }
  });
});

// ===========================================================================
// 3. Duplicate-goal guards (create & write)
// ===========================================================================

describe("todo duplicate-goal guards", () => {
  test("todoCreate rejects duplicate active goals unless --force, respects project & completion", async () => {
    const { root, cleanup } = createTempDir("todo-dup-create-");
    const projA = join(root, "proj-a");
    const projB = join(root, "proj-b");
    const todoDir = join(root, "todos");
    mkdirSync(projA, { recursive: true });
    mkdirSync(projB, { recursive: true });

    try {
      const first = await todoCreate({
        goal: "Ship   CLI",
        tasks: [{ description: "Implement", done: false }],
        cwd: projA,
        todoDir,
      });
      assert.equal(first.ok, true);
      const firstList = first.data?.list as TodoList;

      // Normalized duplicate in same project -> DUPLICATE_GOAL
      const dup = await todoCreate({
        goal: "  ship cli  ",
        tasks: [{ description: "Other", done: false }],
        cwd: projA,
        todoDir,
      });
      assert.equal(dup.ok, false);
      assert.equal(dup.errorCode, "DUPLICATE_GOAL");
      assert.equal(dup.exitCode, 1);
      assert.match(dup.text, new RegExp(firstList.id));
      assert.match(dup.text, /--force/);

      // Different project -> allowed
      const diffProj = await todoCreate({
        goal: "Ship CLI",
        tasks: [{ description: "Other proj", done: false }],
        cwd: projB,
        todoDir,
      });
      assert.equal(diffProj.ok, true);
      assert.notEqual((diffProj.data?.list as TodoList).id, firstList.id);

      // Same project with --force -> creates separate list
      const forced = await todoCreate({
        goal: "Ship CLI",
        tasks: [{ description: "Forced", done: false }],
        force: true,
        cwd: projA,
        todoDir,
      });
      assert.equal(forced.ok, true);
      assert.notEqual((forced.data?.list as TodoList).id, firstList.id);

      // Completed list does not block creating a new list with the same goal
      const completedCreate = await todoCreate({
        goal: "Done Goal",
        tasks: [{ description: "Already done", done: true }],
        cwd: projA,
        todoDir,
      });
      assert.equal(completedCreate.ok, true);

      const afterCompleted = await todoCreate({
        goal: "Done Goal",
        tasks: [{ description: "Fresh round", done: false }],
        cwd: projA,
        todoDir,
      });
      assert.equal(afterCompleted.ok, true);
      assert.notEqual(
        (afterCompleted.data?.list as TodoList).id,
        (completedCreate.data?.list as TodoList).id,
      );
    } finally {
      cleanup();
    }
  });

  test("todoWrite reuses existing active list in place unless --force, and updates via --id", async () => {
    const { root, cleanup } = createTempDir("todo-dup-write-");
    const projA = join(root, "proj-a");
    const todoDir = join(root, "todos");
    mkdirSync(projA, { recursive: true });

    try {
      const first = await todoWrite({
        goal: "Release v2",
        tasks: [{ description: "Step 1", done: false }],
        cwd: projA,
        todoDir,
      });
      assert.equal(first.ok, true);
      const firstList = first.data?.list as TodoList;
      assert.equal(first.data?.reusedExistingId, undefined);

      // Second write with same normalized goal updates in place
      const reused = await todoWrite({
        goal: "  release   v2 ",
        tasks: [
          { description: "Step 1", done: true },
          { description: "Step 2", done: false },
        ],
        cwd: projA,
        todoDir,
      });
      assert.equal(reused.ok, true);
      assert.equal(reused.data?.reusedExistingId, true);
      const reusedList = reused.data?.list as TodoList;
      assert.equal(reusedList.id, firstList.id);
      assert.equal(reusedList.createdAt, firstList.createdAt);
      assert.equal(reusedList.tasks.length, 2);
      assert.match(
        reused.text,
        new RegExp(`Updated existing open list ${firstList.id} \\(matched goal; pass --force to create a separate list\\)\\.`),
      );

      // With --force -> creates a brand-new list
      const forced = await todoWrite({
        goal: "Release v2",
        tasks: [{ description: "Separate list", done: false }],
        force: true,
        cwd: projA,
        todoDir,
      });
      assert.equal(forced.ok, true);
      assert.equal(forced.data?.reusedExistingId, undefined);
      assert.notEqual((forced.data?.list as TodoList).id, firstList.id);

      // Explicit --id update (using unique prefix)
      const byId = await todoWrite({
        id: firstList.id,
        goal: "Release v2.1",
        tasks: [{ description: "Updated by ID", done: false }],
        cwd: projA,
        todoDir,
      });
      assert.equal(byId.ok, true);
      assert.equal((byId.data?.list as TodoList).id, firstList.id);
      assert.equal((byId.data?.list as TodoList).goal, "Release v2.1");
    } finally {
      cleanup();
    }
  });
});

// ===========================================================================
// 4. Discrete incremental operations: update, check, uncheck, add, remove
// ===========================================================================

describe("todo discrete incremental operations", () => {
  test("todoUpdate supports goal-only, tasks-only, both, and never creates a new list", async () => {
    const { root, cleanup } = createTempDir("todo-update-");
    try {
      const created = await todoCreate({
        goal: "Initial goal",
        tasks: [
          { description: "Task A", done: false },
          { description: "Task B", done: true },
        ],
        todoDir: root,
      });
      const id = (created.data?.list as TodoList).id;

      // Goal-only preserves tasks
      const goalOnly = await todoUpdate({ id, goal: "Renamed goal", todoDir: root });
      assert.equal(goalOnly.ok, true);
      const l1 = goalOnly.data?.list as TodoList;
      assert.equal(l1.goal, "Renamed goal");
      assert.deepEqual(l1.tasks, [
        { description: "Task A", done: false },
        { description: "Task B", done: true },
      ]);

      // Tasks-only preserves goal
      const tasksOnly = await todoUpdate({
        id,
        tasks: [{ description: "Task C", done: false }],
        todoDir: root,
      });
      assert.equal(tasksOnly.ok, true);
      const l2 = tasksOnly.data?.list as TodoList;
      assert.equal(l2.goal, "Renamed goal");
      assert.deepEqual(l2.tasks, [{ description: "Task C", done: false }]);

      // Missing ID returns NOT_FOUND
      const missing = await todoUpdate({ id: "nope-1234", goal: "X", todoDir: root });
      assert.equal(missing.ok, false);
      assert.equal(missing.errorCode, "NOT_FOUND");
    } finally {
      cleanup();
    }
  });

  test("todoCheck and todoUncheck handle indices, substrings, ambiguity, and atomic failure", async () => {
    const { root, cleanup } = createTempDir("todo-check-");
    try {
      const created = await todoCreate({
        goal: "Check ops",
        tasks: [
          { description: "Write unit tests", done: false },
          { description: "Write integration tests", done: false },
          { description: "Update README", done: false },
        ],
        todoDir: root,
      });
      const id = (created.data?.list as TodoList).id;

      // Single index
      const c1 = await todoCheck({ id, targets: ["1"], todoDir: root });
      assert.equal(c1.ok, true);
      assert.equal((c1.data?.list as TodoList).tasks[0].done, true);
      assert.equal((c1.data?.list as TodoList).tasks[1].done, false);

      // Multiple targets: index + case-insensitive substring
      const c2 = await todoCheck({ id, targets: ["2", "readme"], todoDir: root });
      assert.equal(c2.ok, true);
      assert.deepEqual(
        (c2.data?.list as TodoList).tasks.map((t) => t.done),
        [true, true, true],
      );

      // Uncheck by substring and index
      const u1 = await todoUncheck({ id, targets: ["integration", "3"], todoDir: root });
      assert.equal(u1.ok, true);
      assert.deepEqual(
        (u1.data?.list as TodoList).tasks.map((t) => t.done),
        [true, false, false],
      );

      // Ambiguous substring returns AMBIGUOUS_TASK with numbered list, leaves file untouched
      const ambig = await todoCheck({ id, targets: ["3", "write"], todoDir: root });
      assert.equal(ambig.ok, false);
      assert.equal(ambig.errorCode, "AMBIGUOUS_TASK");
      assert.match(ambig.text, /1\. \[x\] Write unit tests/);
      assert.match(ambig.text, /2\. \[ \] Write integration tests/);

      // Verify atomicity: task 3 is still unchecked!
      const afterAmbig = JSON.parse(
        readFileSync(join(root, `${id}.json`), "utf-8"),
      ) as TodoList;
      assert.equal(afterAmbig.tasks[2].done, false);

      // Out-of-range index fails atomically
      const oob = await todoCheck({ id, targets: ["2", "99"], todoDir: root });
      assert.equal(oob.ok, false);
      assert.equal(oob.errorCode, "TASK_NOT_FOUND");
      const afterOob = JSON.parse(
        readFileSync(join(root, `${id}.json`), "utf-8"),
      ) as TodoList;
      assert.equal(afterOob.tasks[1].done, false);

      // Index 0 fails as out of range
      const zero = await todoCheck({ id, targets: ["0"], todoDir: root });
      assert.equal(zero.ok, false);
      assert.equal(zero.errorCode, "TASK_NOT_FOUND");
    } finally {
      cleanup();
    }
  });

  test("todoAdd and todoRemove handle multiple tasks, --done, indices, substrings, and atomicity", async () => {
    const { root, cleanup } = createTempDir("todo-add-remove-");
    try {
      const created = await todoCreate({
        goal: "Add Remove",
        tasks: [{ description: "First", done: false }],
        todoDir: root,
      });
      const id = (created.data?.list as TodoList).id;

      // Add multiple open tasks
      const added1 = await todoAdd({
        id,
        tasks: ["Second", "Third"],
        todoDir: root,
      });
      assert.equal(added1.ok, true);
      assert.equal(added1.data?.addedCount, 2);
      assert.equal((added1.data?.list as TodoList).tasks.length, 3);

      // Add completed task
      const added2 = await todoAdd({
        id,
        tasks: ["Fourth done"],
        done: true,
        todoDir: root,
      });
      assert.equal(added2.ok, true);
      assert.deepEqual((added2.data?.list as TodoList).tasks[3], {
        description: "Fourth done",
        done: true,
      });

      // Atomic failure on remove (valid target + missing target)
      const badRemove = await todoRemove({
        id,
        targets: ["1", "nonexistent"],
        todoDir: root,
      });
      assert.equal(badRemove.ok, false);
      assert.equal(badRemove.errorCode, "TASK_NOT_FOUND");
      const checkUnchanged = await todoRead({ id, todoDir: root });
      assert.equal((checkUnchanged.data?.list as TodoList).tasks.length, 4);

      // Remove by multiple indices + substring + duplicate index cleanly
      const removed = await todoRemove({
        id,
        targets: ["1", "third", "1"],
        todoDir: root,
      });
      assert.equal(removed.ok, true);
      assert.equal(removed.data?.removedCount, 2);
      assert.deepEqual(
        (removed.data?.list as TodoList).tasks.map((t) => t.description),
        ["Second", "Fourth done"],
      );
    } finally {
      cleanup();
    }
  });
});

// ===========================================================================
// 5. Enhanced read: filtering, sorting, hidden completed, HATEOAS nextActions
// ===========================================================================

describe("todoRead filtering, sorting, and HATEOAS nextActions", () => {
  test("hides completed lists by default, supports --all/--project/--here, sorts current project first", async () => {
    const { root, cleanup } = createTempDir("todo-read-");
    const projA = join(root, "project-alpha");
    const projB = join(root, "project-beta");
    const todoDir = join(root, "todos");
    mkdirSync(projA, { recursive: true });
    mkdirSync(projB, { recursive: true });

    try {
      // Create lists with controlled timestamps
      writeRawList(todoDir, {
        id: "alpha-old-0001",
        goal: "Alpha older",
        tasks: [{ description: "A1", done: false }],
        createdAt: "2026-12-01T10:00:00.000Z",
        updatedAt: "2026-12-01T10:00:00.000Z",
        cwd: projA,
        project: "project-alpha",
      });
      writeRawList(todoDir, {
        id: "alpha-done-0002",
        goal: "Alpha completed",
        tasks: [{ description: "Done", done: true }],
        createdAt: "2026-12-03T10:00:00.000Z",
        updatedAt: "2026-12-03T10:00:00.000Z",
        cwd: projA,
        project: "project-alpha",
      });
      writeRawList(todoDir, {
        id: "beta-new-0003",
        goal: "Beta newer",
        tasks: [{ description: "B1", done: false }],
        createdAt: "2026-12-05T10:00:00.000Z",
        updatedAt: "2026-12-05T10:00:00.000Z",
        cwd: projB,
        project: "project-beta",
      });
      writeRawList(todoDir, {
        id: "alpha-empty-0004",
        goal: "Alpha empty active",
        tasks: [],
        createdAt: "2026-12-02T10:00:00.000Z",
        updatedAt: "2026-12-02T10:00:00.000Z",
        cwd: projA,
        project: "project-alpha",
      });

      // Default read from projA: active only, project-alpha first (sorted desc), then project-beta
      const defRead = await todoRead({ cwd: projA, todoDir });
      assert.equal(defRead.ok, true);
      const defLists = defRead.data?.lists as TodoList[];
      assert.deepEqual(
        defLists.map((l) => l.id),
        ["alpha-empty-0004", "alpha-old-0001", "beta-new-0003"],
      );
      assert.equal(defRead.data?.hiddenCompletedCount, 1);
      assert.match(
        defRead.text,
        /\(1 completed list\(s\) hidden — pass --all to view, or `super-dev todo clear` to prune\)/,
      );
      assert.match(defRead.text, /\[project-alpha\]/);
      assert.match(defRead.text, /\[project-beta\]/);
      assert.ok(Array.isArray(defRead.data?.nextActions));
      assert.ok((defRead.data?.nextActions as TodoNextAction[]).length > 0);

      // --all includes completed lists
      const allRead = await todoRead({ all: true, cwd: projA, todoDir });
      assert.equal(allRead.ok, true);
      assert.equal((allRead.data?.lists as TodoList[]).length, 4);
      assert.equal(allRead.data?.hiddenCompletedCount, 0);
      assert.doesNotMatch(allRead.text, /completed list\(s\) hidden/);

      // --project filter
      const projBRead = await todoRead({ project: "project-beta", todoDir });
      assert.equal(projBRead.ok, true);
      assert.deepEqual(
        (projBRead.data?.lists as TodoList[]).map((l) => l.id),
        ["beta-new-0003"],
      );

      // --here filter from projA
      const hereRead = await todoRead({ here: true, cwd: projA, todoDir });
      assert.equal(hereRead.ok, true);
      assert.deepEqual(
        (hereRead.data?.lists as TodoList[]).map((l) => l.id),
        ["alpha-empty-0004", "alpha-old-0001"],
      );
      assert.equal(hereRead.data?.hiddenCompletedCount, 1);

      // Single-list HATEOAS Next footers for open, completed, and empty lists
      const openRead = await todoRead({ id: "alpha-old-0001", todoDir });
      assert.match(
        openRead.text,
        /Next: super-dev todo check alpha-old-0001 1 \| super-dev todo add alpha-old-0001 "<task>"/,
      );
      assert.equal((openRead.data?.nextActions as TodoNextAction[]).length, 2);

      const doneRead = await todoRead({ id: "alpha-done-0002", todoDir });
      assert.match(doneRead.text, /Next: super-dev todo clear --id alpha-done-0002/);
      assert.deepEqual(
        (doneRead.data?.nextActions as TodoNextAction[]).map((a) => a.command),
        ["super-dev todo clear --id alpha-done-0002"],
      );

      const emptyRead = await todoRead({ id: "alpha-empty-0004", todoDir });
      assert.match(emptyRead.text, /Next: super-dev todo add alpha-empty-0004 "<task>"/);
      assert.deepEqual(
        (emptyRead.data?.nextActions as TodoNextAction[]).map((a) => a.command),
        ['super-dev todo add alpha-empty-0004 "<task>"'],
      );
    } finally {
      cleanup();
    }
  });
});

// ===========================================================================
// 6. Soft .specs/ guard on creation
// ===========================================================================

describe("todo soft .specs/ guard", () => {
  test("warns non-blockingly when .specs/<name>/tasks.md has unchecked tasks, silent otherwise", async () => {
    const { root, cleanup } = createTempDir("todo-specs-guard-");
    const todoDir = join(root, "todos");
    const repoNoSpecs = join(root, "repo-none");
    const repoDoneSpecs = join(root, "repo-done");
    const repoActiveSpecs = join(root, "repo-active");

    mkdirSync(repoNoSpecs, { recursive: true });
    mkdirSync(join(repoDoneSpecs, ".specs", "finished-spec"), { recursive: true });
    writeFileSync(
      join(repoDoneSpecs, ".specs", "finished-spec", "tasks.md"),
      "# Tasks\n- [x] Task 1\n- [x] Task 2\n",
      "utf-8",
    );

    mkdirSync(join(repoActiveSpecs, ".specs", "zeta-spec"), { recursive: true });
    writeFileSync(
      join(repoActiveSpecs, ".specs", "zeta-spec", "tasks.md"),
      "# Tasks\n- [x] Done\n- [ ] Still open\n",
      "utf-8",
    );
    mkdirSync(join(repoActiveSpecs, ".specs", "alpha-spec"), { recursive: true });
    writeFileSync(
      join(repoActiveSpecs, ".specs", "alpha-spec", "tasks.md"),
      "# Tasks\n  - [ ] Nested unchecked\n",
      "utf-8",
    );

    try {
      // No .specs/ -> no warning
      const rNone = await todoCreate({
        goal: "No specs",
        tasks: [{ description: "T", done: false }],
        cwd: repoNoSpecs,
        todoDir,
      });
      assert.equal(rNone.ok, true);
      assert.equal(rNone.data?.specWarning, undefined);
      assert.doesNotMatch(rNone.text, /active spec/);

      // All tasks done in .specs/ -> no warning
      const rDone = await todoCreate({
        goal: "Done specs",
        tasks: [{ description: "T", done: false }],
        cwd: repoDoneSpecs,
        todoDir,
      });
      assert.equal(rDone.ok, true);
      assert.equal(rDone.data?.specWarning, undefined);

      // Active unchecked specs -> non-blocking warning in text & data (sorted)
      const rActive = await todoCreate({
        goal: "Active specs create",
        tasks: [{ description: "T", done: false }],
        cwd: repoActiveSpecs,
        todoDir,
      });
      assert.equal(rActive.ok, true);
      const expectedWarning =
        "Note: active spec(s) detected in .specs/ (alpha-spec, zeta-spec) — use `super-dev spec task-complete` for spec tasks instead of `super-dev todo`.";
      assert.equal(rActive.data?.specWarning, expectedWarning);
      assert.ok(rActive.text.includes(expectedWarning));

      // Also triggers on brand-new todoWrite, but NOT when reusing an existing list
      const rWriteNew = await todoWrite({
        goal: "Active specs write",
        tasks: [{ description: "T", done: false }],
        cwd: repoActiveSpecs,
        todoDir,
      });
      assert.equal(rWriteNew.ok, true);
      assert.equal(rWriteNew.data?.specWarning, expectedWarning);

      const rWriteReuse = await todoWrite({
        goal: "Active specs write",
        tasks: [{ description: "T updated", done: false }],
        cwd: repoActiveSpecs,
        todoDir,
      });
      assert.equal(rWriteReuse.ok, true);
      assert.equal(rWriteReuse.data?.reusedExistingId, true);
      assert.equal(rWriteReuse.data?.specWarning, undefined);
    } finally {
      cleanup();
    }
  });
});

// ===========================================================================
// 7. End-to-end CLI tests for new subcommands & flags
// ===========================================================================

describe("todo CLI Priority 2 & 3 end-to-end", () => {
  test("full CLI workflow: create, duplicate rejection, check, uncheck, add, remove, update, read filters, write --force", () => {
    const { root, cleanup } = createTempDir("todo-cli-p23-");
    const todoDir = join(root, "todos");
    const workDir = join(root, "my-service");
    mkdirSync(workDir, { recursive: true });

    try {
      // Subcommand --help exits 0
      for (const sub of ["create", "update", "check", "uncheck", "add", "remove", "read", "write", "clear"]) {
        const h = runCli(["todo", sub, "--help"], { cwd: workDir, todoDir });
        assert.equal(h.status, 0, `Help failed for todo ${sub}: ${h.stderr}`);
        assert.match(h.stdout, new RegExp(`super-dev todo ${sub}`));
      }

      // create with interleaved --done / --task
      const createRes = runCli(
        [
          "todo",
          "create",
          "--goal",
          "Launch Service",
          "--done",
          "Init repo",
          "--task",
          "Add metrics",
          "--task",
          "Deploy prod",
          "--json",
        ],
        { cwd: workDir, todoDir },
      );
      assert.equal(createRes.status, 0, createRes.stderr);
      const createJson = parseJsonStdout(createRes);
      assert.equal(createJson.ok, true);
      const list = createJson.list as TodoList;
      assert.match(list.id, /^launch-service-[0-9a-f]{4}$/);
      assert.equal(list.project, basename(workDir));
      assert.equal(list.cwd, workDir);
      assert.deepEqual(list.tasks, [
        { description: "Init repo", done: true },
        { description: "Add metrics", done: false },
        { description: "Deploy prod", done: false },
      ]);
      assert.ok(Array.isArray(createJson.nextActions));

      // duplicate create -> exit 1 DUPLICATE_GOAL
      const dupRes = runCli(
        ["todo", "create", "--goal", "launch service", "--json"],
        { cwd: workDir, todoDir },
      );
      assert.equal(dupRes.status, 1);
      const dupJson = parseJsonStdout(dupRes);
      assert.equal(dupJson.ok, false);
      assert.equal(dupJson.code, "DUPLICATE_GOAL");

      // check by prefix + index & substring
      const prefix = list.id.slice(0, 14);
      const checkRes = runCli(
        ["todo", "check", prefix, "2", "deploy", "--json"],
        { cwd: workDir, todoDir },
      );
      assert.equal(checkRes.status, 0, checkRes.stderr);
      const checkedList = parseJsonStdout(checkRes).list as TodoList;
      assert.deepEqual(
        checkedList.tasks.map((t) => t.done),
        [true, true, true],
      );

      // uncheck by index
      const uncheckRes = runCli(["todo", "uncheck", prefix, "3", "--json"], {
        cwd: workDir,
        todoDir,
      });
      assert.equal(uncheckRes.status, 0, uncheckRes.stderr);
      assert.equal((parseJsonStdout(uncheckRes).list as TodoList).tasks[2].done, false);

      // add open + --done, reject empty string (exit 2)
      const addEmpty = runCli(["todo", "add", prefix, "   "], {
        cwd: workDir,
        todoDir,
      });
      assert.equal(addEmpty.status, 2);

      const addRes = runCli(
        ["todo", "add", prefix, "Write runbook", "--done", "--json"],
        { cwd: workDir, todoDir },
      );
      assert.equal(addRes.status, 0, addRes.stderr);
      assert.deepEqual((parseJsonStdout(addRes).list as TodoList).tasks[3], {
        description: "Write runbook",
        done: true,
      });

      // remove by substring
      const removeRes = runCli(["todo", "remove", prefix, "runbook", "--json"], {
        cwd: workDir,
        todoDir,
      });
      assert.equal(removeRes.status, 0, removeRes.stderr);
      assert.equal((parseJsonStdout(removeRes).list as TodoList).tasks.length, 3);

      // update: missing fields -> exit 2, conflicting id -> exit 2, --id flag works
      const updNoFields = runCli(["todo", "update", prefix], {
        cwd: workDir,
        todoDir,
      });
      assert.equal(updNoFields.status, 2);

      const updConflictId = runCli(
        ["todo", "update", prefix, "--id", prefix, "--goal", "X"],
        { cwd: workDir, todoDir },
      );
      assert.equal(updConflictId.status, 2);

      const updGoal = runCli(
        ["todo", "update", "--id", prefix, "--goal", "Launch Service v2", "--json"],
        { cwd: workDir, todoDir },
      );
      assert.equal(updGoal.status, 0, updGoal.stderr);
      assert.equal((parseJsonStdout(updGoal).list as TodoList).goal, "Launch Service v2");
      assert.equal((parseJsonStdout(updGoal).list as TodoList).tasks.length, 3);

      // write --stdin duplicate reuse and --force
      const stdinReuse = runCli(["todo", "write", "--stdin", "--json"], {
        cwd: workDir,
        todoDir,
        input: JSON.stringify({
          goal: "Launch Service v2",
          tasks: [{ description: "Replaced via stdin", done: false }],
        }),
      });
      assert.equal(stdinReuse.status, 0, stdinReuse.stderr);
      const stdinReuseJson = parseJsonStdout(stdinReuse);
      assert.equal(stdinReuseJson.reusedExistingId, true);
      assert.equal((stdinReuseJson.list as TodoList).id, list.id);

      const stdinForce = runCli(["todo", "write", "--stdin", "--force", "--json"], {
        cwd: workDir,
        todoDir,
        input: JSON.stringify({
          goal: "Launch Service v2",
          tasks: [{ description: "Forced separate", done: true }],
        }),
      });
      assert.equal(stdinForce.status, 0, stdinForce.stderr);
      const forcedId = (parseJsonStdout(stdinForce).list as TodoList).id;
      assert.notEqual(forcedId, list.id);

      // read --here hides the completed forced list, --all reveals it
      const readHere = runCli(["todo", "read", "--here", "--json"], {
        cwd: workDir,
        todoDir,
      });
      assert.equal(readHere.status, 0, readHere.stderr);
      const readHereJson = parseJsonStdout(readHere);
      assert.equal((readHereJson.lists as TodoList[]).length, 1);
      assert.equal(readHereJson.hiddenCompletedCount, 1);

      const readAll = runCli(["todo", "read", "--here", "--all", "--json"], {
        cwd: workDir,
        todoDir,
      });
      assert.equal(readAll.status, 0, readAll.stderr);
      assert.equal((parseJsonStdout(readAll).lists as TodoList[]).length, 2);

      // read with conflicting --project and --here -> exit 2
      const readConflict = runCli(
        ["todo", "read", "--project", "foo", "--here"],
        { cwd: workDir, todoDir },
      );
      assert.equal(readConflict.status, 2);
    } finally {
      cleanup();
    }
  });
});

// ===========================================================================
// 8. Code-review regression tests (P1 & P2)
// ===========================================================================

describe("todo regression tests (JSON validation, targets, specs symlinks, filters, CLI flags)", () => {
  test("malformed, schema-invalid, and mismatched-id JSON files are safely ignored", async () => {
    const { root, cleanup } = createTempDir("todo-malformed-");
    const todoDir = join(root, "todos");
    const victimFile = join(root, "victim.json");
    mkdirSync(todoDir, { recursive: true });
    writeFileSync(victimFile, '{"keep":true}', "utf-8");

    try {
      const now = new Date().toISOString();
      // Valid list
      writeRawList(todoDir, {
        id: "valid-1234",
        goal: "Valid list",
        tasks: [{ description: "Do work", done: false }],
        createdAt: now,
        updatedAt: now,
      });

      // Stray invalid JSON files
      writeFileSync(join(todoDir, "empty-obj.json"), "{}", "utf-8");
      writeFileSync(join(todoDir, "array.json"), "[]", "utf-8");
      writeFileSync(join(todoDir, "null.json"), "null", "utf-8");
      writeFileSync(
        join(todoDir, "bad-tasks.json"),
        JSON.stringify({
          id: "bad-tasks",
          goal: "Bad",
          tasks: [{ description: 123, done: "nope" }],
          createdAt: now,
          updatedAt: now,
        }),
        "utf-8",
      );
      // Mismatched / path-traversal id inside file
      writeFileSync(
        join(todoDir, "escape.json"),
        JSON.stringify({
          id: "../victim",
          goal: "Malicious",
          tasks: [{ description: "T", done: true }],
          createdAt: now,
          updatedAt: now,
        }),
        "utf-8",
      );
      writeFileSync(
        join(todoDir, "mismatch.json"),
        JSON.stringify({
          id: "other-id",
          goal: "Mismatched",
          tasks: [],
          createdAt: now,
          updatedAt: now,
        }),
        "utf-8",
      );

      // todoRead returns only the valid list
      const readAll = await todoRead({ all: true, todoDir });
      assert.equal(readAll.ok, true);
      assert.deepEqual(
        (readAll.data?.lists as TodoList[]).map((l) => l.id),
        ["valid-1234"],
      );

      // Direct read of malformed or mismatched ID returns NOT_FOUND
      const readBad = await todoRead({ id: "empty-obj", todoDir });
      assert.equal(readBad.ok, false);
      assert.equal(readBad.errorCode, "NOT_FOUND");

      const readMismatch = await todoRead({ id: "mismatch", todoDir });
      assert.equal(readMismatch.ok, false);
      assert.equal(readMismatch.errorCode, "NOT_FOUND");

      // todoClear --all only deletes valid lists and never touches victimFile
      const clearAll = await todoClear({ all: true, todoDir });
      assert.equal(clearAll.ok, true);
      assert.deepEqual(clearAll.data?.deletedIds, ["valid-1234"]);
      assert.equal(existsSync(victimFile), true);
    } finally {
      cleanup();
    }
  });

  test("empty or whitespace target strings fail cleanly in todoCheck and todoRemove", async () => {
    const { root, cleanup } = createTempDir("todo-empty-target-");
    try {
      const created = await todoCreate({
        goal: "Guard targets",
        tasks: [{ description: "Only task", done: false }],
        todoDir: root,
      });
      const id = (created.data?.list as TodoList).id;

      for (const emptyTarget of ["", "   ", "\t\n"]) {
        const chk = await todoCheck({ id, targets: [emptyTarget], todoDir: root });
        assert.equal(chk.ok, false);
        assert.equal(chk.errorCode, "TASK_NOT_FOUND");

        const rem = await todoRemove({ id, targets: [emptyTarget], todoDir: root });
        assert.equal(rem.ok, false);
        assert.equal(rem.errorCode, "TASK_NOT_FOUND");
      }

      const after = await todoRead({ id, todoDir: root });
      assert.deepEqual((after.data?.list as TodoList).tasks, [
        { description: "Only task", done: false },
      ]);
    } finally {
      cleanup();
    }
  });

  test(".specs/ soft guard anchors checkbox regex and supports symlinked spec dirs", async () => {
    const { root, cleanup } = createTempDir("todo-specs-symlink-");
    const todoDir = join(root, "todos");
    const proseRepo = join(root, "prose-repo");
    const symlinkRepo = join(root, "symlink-repo");
    const externalSpec = join(root, "external-spec-dir");

    mkdirSync(join(proseRepo, ".specs", "prose-only"), { recursive: true });
    writeFileSync(
      join(proseRepo, ".specs", "prose-only", "tasks.md"),
      "# Tasks\nUse `- [ ]` syntax in markdown.\n- [x] Real task is done\n",
      "utf-8",
    );

    mkdirSync(externalSpec, { recursive: true });
    writeFileSync(
      join(externalSpec, "tasks.md"),
      "# Tasks\n  - [ ] Linked open task\n",
      "utf-8",
    );
    mkdirSync(join(symlinkRepo, ".specs"), { recursive: true });
    symlinkSync(externalSpec, join(symlinkRepo, ".specs", "linked-spec"), "dir");
    symlinkSync(
      join(root, "nonexistent-target"),
      join(symlinkRepo, ".specs", "broken-link"),
      "dir",
    );

    try {
      // Inline `- [ ]` in prose must NOT trigger warning
      const rProse = await todoCreate({
        goal: "Prose check",
        tasks: [],
        cwd: proseRepo,
        todoDir,
      });
      assert.equal(rProse.ok, true);
      assert.equal(rProse.data?.specWarning, undefined);

      // Symlinked spec dir triggers warning; broken symlink is safely skipped
      const rLink = await todoCreate({
        goal: "Symlink check",
        tasks: [],
        cwd: symlinkRepo,
        todoDir,
      });
      assert.equal(rLink.ok, true);
      assert.match(
        String(rLink.data?.specWarning),
        /active spec\(s\) detected in \.specs\/ \(linked-spec\)/,
      );
    } finally {
      cleanup();
    }
  });

  test("--here at '/' returns empty list, deterministic tie-breakers apply, and nextActions preserve filters", async () => {
    const { root, cleanup } = createTempDir("todo-here-root-");
    const projA = join(root, "proj-alpha");
    mkdirSync(projA, { recursive: true });

    try {
      const sameTs = "2026-12-08T12:00:00.000Z";
      writeRawList(root, {
        id: "z-list-0002",
        goal: "Zeta",
        tasks: [{ description: "T", done: false }],
        createdAt: sameTs,
        updatedAt: sameTs,
        cwd: projA,
        project: "proj-alpha",
      });
      writeRawList(root, {
        id: "a-list-0001",
        goal: "Alpha",
        tasks: [{ description: "T", done: false }],
        createdAt: sameTs,
        updatedAt: sameTs,
        cwd: projA,
        project: "proj-alpha",
      });
      writeRawList(root, {
        id: "done-list-0003",
        goal: "Completed",
        tasks: [{ description: "Done", done: true }],
        createdAt: sameTs,
        updatedAt: sameTs,
        cwd: projA,
        project: "proj-alpha",
      });

      // Equal updatedAt sorts deterministically by id ascending
      const tieRead = await todoRead({ cwd: projA, todoDir: root });
      assert.deepEqual(
        (tieRead.data?.lists as TodoList[]).map((l) => l.id),
        ["a-list-0001", "z-list-0002"],
      );

      // --here at "/" returns empty list instead of all projects
      const rootHere = await todoRead({ here: true, cwd: "/", todoDir: root });
      assert.equal(rootHere.ok, true);
      assert.deepEqual(rootHere.data?.lists, []);
      assert.equal(rootHere.data?.hiddenCompletedCount, 0);

      // nextActions preserve --here and --project on --all suggestion
      const hereRead = await todoRead({ here: true, cwd: projA, todoDir: root });
      const hereCommands = (hereRead.data?.nextActions as TodoNextAction[]).map(
        (a) => a.command,
      );
      assert.ok(hereCommands.includes("super-dev todo read --here --all"));

      const projRead = await todoRead({ project: "proj-alpha", todoDir: root });
      const projCommands = (projRead.data?.nextActions as TodoNextAction[]).map(
        (a) => a.command,
      );
      assert.ok(
        projCommands.includes("super-dev todo read --project proj-alpha --all"),
      );
    } finally {
      cleanup();
    }
  });

  test("CLI rejects write --id --force and empty --task/--done flags with exit 2", () => {
    const { root, cleanup } = createTempDir("todo-cli-flags-");
    try {
      const writeConflict = runCli(
        ["todo", "write", "--id", "abc", "--force", "--goal", "G"],
        { todoDir: root },
      );
      assert.equal(writeConflict.status, 2);
      assert.match(writeConflict.stderr, /Cannot combine --id and --force/);

      const stdinConflict = runCli(["todo", "write", "--stdin", "--force"], {
        todoDir: root,
        input: JSON.stringify({ id: "abc", goal: "G", tasks: [] }),
      });
      assert.equal(stdinConflict.status, 2);
      assert.match(stdinConflict.stderr, /Cannot combine --id and --force/);

      const createEmptyTask = runCli(
        ["todo", "create", "--goal", "G", "--task", "   "],
        { todoDir: root },
      );
      assert.equal(createEmptyTask.status, 2);

      const writeEmptyDone = runCli(
        ["todo", "write", "--goal", "G", "--done", ""],
        { todoDir: root },
      );
      assert.equal(writeEmptyDone.status, 2);

      const updateEmptyTask = runCli(
        ["todo", "update", "abc", "--task", "  "],
        { todoDir: root },
      );
      assert.equal(updateEmptyTask.status, 2);
    } finally {
      cleanup();
    }
  });
});
