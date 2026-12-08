import { randomBytes } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  readdirSync,
  unlinkSync,
} from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";

import type { CommandResult } from "../types.js";
import { cmdOk, cmdErr } from "../types.js";

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

export function resolveTodoDir(override?: string): string {
  return (
    override ||
    process.env.SUPER_DEV_TODO_DIR ||
    join(process.env.HOME || homedir(), ".super-dev", "todo-lists")
  );
}

function ensureDir(todoDir: string): void {
  if (!existsSync(todoDir)) mkdirSync(todoDir, { recursive: true });
}

// ---------------------------------------------------------------------------
// Data model
// ---------------------------------------------------------------------------

export interface TodoTask {
  description: string;
  done: boolean;
}

export interface TodoList {
  id: string;
  goal: string;
  tasks: TodoTask[];
  createdAt: string;
  updatedAt: string;
  cwd?: string;
  project?: string;
}

export interface TodoNextAction {
  command: string;
  description: string;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const SAFE_ID_RE = /^[A-Za-z0-9._-]+$/;

function isValidId(id: string): boolean {
  if (!id || id === "." || id === "..") return false;
  return SAFE_ID_RE.test(id);
}

function isValidTodoList(v: unknown, expectedId?: string): v is TodoList {
  if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
  const obj = v as Record<string, unknown>;
  if (typeof obj.id !== "string" || !isValidId(obj.id)) return false;
  if (expectedId !== undefined && obj.id !== expectedId) return false;
  if (typeof obj.goal !== "string") return false;
  if (!Array.isArray(obj.tasks)) return false;
  for (const item of obj.tasks) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return false;
    }
    const task = item as Record<string, unknown>;
    if (typeof task.description !== "string" || typeof task.done !== "boolean") {
      return false;
    }
  }
  if (typeof obj.createdAt !== "string" || typeof obj.updatedAt !== "string") {
    return false;
  }
  if (obj.cwd !== undefined && typeof obj.cwd !== "string") return false;
  if (obj.project !== undefined && typeof obj.project !== "string") return false;
  return true;
}

function listPath(todoDir: string, id: string): string {
  return join(todoDir, `${id}.json`);
}

function loadList(todoDir: string, id: string): TodoList | null {
  const p = listPath(todoDir, id);
  if (!existsSync(p)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(p, "utf-8"));
    return isValidTodoList(parsed, id) ? parsed : null;
  } catch {
    return null;
  }
}

function saveList(todoDir: string, list: TodoList): void {
  ensureDir(todoDir);
  writeFileSync(listPath(todoDir, list.id), JSON.stringify(list, null, 2), "utf-8");
}

function loadAllLists(todoDir: string): TodoList[] {
  if (!existsSync(todoDir)) return [];
  const files = readdirSync(todoDir).filter((f: string) => f.endsWith(".json"));
  return files
    .map((f: string) => {
      const expectedId = basename(f, ".json");
      try {
        const parsed: unknown = JSON.parse(readFileSync(join(todoDir, f), "utf-8"));
        return isValidTodoList(parsed, expectedId) ? parsed : null;
      } catch {
        return null;
      }
    })
    .filter((l: TodoList | null): l is TodoList => l !== null);
}

function slugifyGoal(goal: string): string {
  const slug = goal
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 16)
    .replace(/-+$/g, "");
  return slug || "todo";
}

function generateUniqueId(todoDir: string, goal: string): string {
  const slug = slugifyGoal(goal);
  let candidate = `${slug}-${randomBytes(2).toString("hex")}`;
  while (existsSync(listPath(todoDir, candidate))) {
    candidate = `${slug}-${randomBytes(2).toString("hex")}`;
  }
  return candidate;
}

function projectFromCwd(cwd?: string): string | undefined {
  if (!cwd) return undefined;
  const name = basename(cwd);
  return name || undefined;
}

function populateProjectIfAbsent(list: TodoList, cwd?: string): void {
  if (!cwd) return;
  if (!list.cwd) {
    list.cwd = cwd;
  }
  if (!list.project) {
    const project = projectFromCwd(cwd);
    if (project) list.project = project;
  }
}

function normalizeGoal(goal: string): string {
  return goal.trim().toLowerCase().replace(/\s+/g, " ");
}

function isCompleted(list: TodoList): boolean {
  return list.tasks.length > 0 && list.tasks.every((t) => t.done);
}

function findMatchingActiveList(
  todoDir: string,
  goal: string,
  project?: string,
): TodoList | undefined {
  const target = normalizeGoal(goal);
  const matches = loadAllLists(todoDir)
    .filter((list) => {
      if (isCompleted(list)) return false;
      if (normalizeGoal(list.goal) !== target) return false;
      if (project && list.project && list.project !== project) return false;
      return true;
    })
    .sort(
      (a, b) =>
        b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id),
    );
  return matches[0];
}

function detectActiveSpecWarning(cwd?: string): string | undefined {
  if (!cwd) return undefined;
  const specsDir = join(cwd, ".specs");
  if (!existsSync(specsDir)) return undefined;

  let entries;
  try {
    entries = readdirSync(specsDir, { withFileTypes: true });
  } catch {
    return undefined;
  }

  const activeSpecNames: string[] = [];
  for (const entry of entries) {
    const entryPath = join(specsDir, entry.name);
    let isDir = entry.isDirectory();
    if (!isDir && entry.isSymbolicLink()) {
      try {
        isDir = statSync(entryPath).isDirectory();
      } catch {
        isDir = false;
      }
    }
    if (!isDir) continue;
    const tasksFile = join(entryPath, "tasks.md");
    if (!existsSync(tasksFile)) continue;
    try {
      const content = readFileSync(tasksFile, "utf-8");
      if (/^\s*-\s*\[ \]/m.test(content)) {
        activeSpecNames.push(entry.name);
      }
    } catch {
      // Ignore unreadable tasks.md
    }
  }

  if (activeSpecNames.length === 0) return undefined;
  activeSpecNames.sort();
  return `Note: active spec(s) detected in .specs/ (${activeSpecNames.join(", ")}) — use \`super-dev spec task-complete\` for spec tasks instead of \`super-dev todo\`.`;
}

type ResolveListResult =
  | { ok: true; list: TodoList }
  | { ok: false; error: CommandResult };

export function resolveList(todoDir: string, idInput: string): ResolveListResult {
  if (!isValidId(idInput)) {
    return {
      ok: false,
      error: cmdErr(`Invalid todo list ID: ${idInput}`, "INVALID_ID", 1),
    };
  }

  const exact = loadList(todoDir, idInput);
  if (exact) {
    return { ok: true, list: exact };
  }

  const matches = loadAllLists(todoDir)
    .filter((l) => l.id.startsWith(idInput))
    .sort((a, b) => a.id.localeCompare(b.id));

  if (matches.length === 1) {
    return { ok: true, list: matches[0] };
  }

  if (matches.length > 1) {
    return {
      ok: false,
      error: cmdErr(
        `Ambiguous todo list ID "${idInput}" matches ${matches.length} lists: ${matches.map((m) => m.id).join(", ")}`,
        "AMBIGUOUS_ID",
        1,
      ),
    };
  }

  return {
    ok: false,
    error: cmdErr(`Todo list not found: ${idInput}`, "NOT_FOUND", 1),
  };
}

type ResolveTargetsResult =
  | { ok: true; indices: number[] }
  | { ok: false; error: CommandResult };

function resolveTaskTargets(
  list: TodoList,
  targets: string[],
): ResolveTargetsResult {
  if (targets.length === 0) {
    return {
      ok: false,
      error: cmdErr("At least one task target is required.", "TASK_NOT_FOUND", 1),
    };
  }

  const resolvedIndices: number[] = [];

  for (const rawTarget of targets) {
    const trimmed = rawTarget.trim();
    if (trimmed.length === 0) {
      return {
        ok: false,
        error: cmdErr(
          "Task target must be a non-empty string.",
          "TASK_NOT_FOUND",
          1,
        ),
      };
    }
    if (/^\d+$/.test(trimmed)) {
      const num = Number.parseInt(trimmed, 10);
      if (num < 1 || num > list.tasks.length) {
        return {
          ok: false,
          error: cmdErr(
            `Task #${num} not found in list ${list.id} (list has ${list.tasks.length} task(s)).`,
            "TASK_NOT_FOUND",
            1,
          ),
        };
      }
      resolvedIndices.push(num - 1);
      continue;
    }

    const needle = rawTarget.toLowerCase();
    const matchedIndices: number[] = [];
    for (let i = 0; i < list.tasks.length; i++) {
      if (list.tasks[i].description.toLowerCase().includes(needle)) {
        matchedIndices.push(i);
      }
    }

    if (matchedIndices.length === 1) {
      resolvedIndices.push(matchedIndices[0]);
    } else if (matchedIndices.length > 1) {
      const listing = matchedIndices
        .map(
          (idx) =>
            `  ${idx + 1}. [${list.tasks[idx].done ? "x" : " "}] ${list.tasks[idx].description}`,
        )
        .join("\n");
      return {
        ok: false,
        error: cmdErr(
          `Ambiguous task target "${rawTarget}" matches ${matchedIndices.length} tasks:\n${listing}`,
          "AMBIGUOUS_TASK",
          1,
        ),
      };
    } else {
      return {
        ok: false,
        error: cmdErr(
          `Task not found matching "${rawTarget}" in list ${list.id}.`,
          "TASK_NOT_FOUND",
          1,
        ),
      };
    }
  }

  return { ok: true, indices: resolvedIndices };
}

function buildListNextActions(list: TodoList): TodoNextAction[] {
  if (list.tasks.length === 0) {
    return [
      {
        command: `super-dev todo add ${list.id} "<task>"`,
        description: "Add a task to this list",
      },
    ];
  }

  const firstOpenIdx = list.tasks.findIndex((t) => !t.done);
  if (firstOpenIdx === -1) {
    return [
      {
        command: `super-dev todo clear --id ${list.id}`,
        description: "Clear this completed list",
      },
    ];
  }

  const nextNum = firstOpenIdx + 1;
  return [
    {
      command: `super-dev todo check ${list.id} ${nextNum}`,
      description: `Mark task #${nextNum} complete`,
    },
    {
      command: `super-dev todo add ${list.id} "<task>"`,
      description: "Add another task",
    },
  ];
}

function buildSummaryNextActions(
  lists: TodoList[],
  hiddenCompletedCount: number,
  filter?: { here?: boolean; project?: string },
): TodoNextAction[] {
  const actions: TodoNextAction[] = [];
  if (lists.length > 0) {
    actions.push({
      command: `super-dev todo read ${lists[0].id}`,
      description: "Inspect the top todo list",
    });
  }
  if (hiddenCompletedCount > 0) {
    let viewAllCmd = "super-dev todo read --all";
    if (filter?.project !== undefined) {
      const projArg = /\s/.test(filter.project)
        ? JSON.stringify(filter.project)
        : filter.project;
      viewAllCmd = `super-dev todo read --project ${projArg} --all`;
    } else if (filter?.here) {
      viewAllCmd = "super-dev todo read --here --all";
    }
    actions.push({
      command: viewAllCmd,
      description: "View hidden completed lists",
    });
    actions.push({
      command: "super-dev todo clear",
      description: "Prune completed lists",
    });
  }
  actions.push({
    command: 'super-dev todo create --goal "<goal>" --task "<task>"',
    description: "Create a new todo list",
  });
  return actions;
}

function formatList(list: TodoList): string {
  const lines: string[] = [];
  const projectTag = list.project ? ` (${list.project})` : "";
  lines.push(`📋 TODO [id: ${list.id}]${projectTag}`);
  lines.push(`Goal: ${list.goal}`);
  lines.push("");

  if (list.tasks.length > 0) {
    for (let i = 0; i < list.tasks.length; i++) {
      const t = list.tasks[i];
      lines.push(`${i + 1}. ${t.done ? "[x]" : "[ ]"} ${t.description}`);
    }
    lines.push("");
  }

  const done = list.tasks.filter((t) => t.done).length;
  lines.push(`Progress: ${done}/${list.tasks.length}`);

  const nextActions = buildListNextActions(list);
  lines.push(`Next: ${nextActions.map((a) => a.command).join(" | ")}`);
  return lines.join("\n");
}

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

function formatSummary(lists: TodoList[], hiddenCompletedCount: number): string {
  const lines: string[] = [];
  if (lists.length === 0) {
    lines.push("No todo lists found.");
  } else {
    lines.push("Todo Lists:");
    for (const list of lists) {
      const done = list.tasks.filter((t) => t.done).length;
      const date = list.updatedAt.slice(0, 10);
      const projectTag = list.project ? `  [${list.project}]` : "";
      lines.push(
        `  ${list.id}${projectTag}  ${truncate(list.goal, 35).padEnd(35)}  ${done}/${list.tasks.length}  ${date}`,
      );
    }
  }
  if (hiddenCompletedCount > 0) {
    lines.push(
      `(${hiddenCompletedCount} completed list(s) hidden — pass --all to view, or \`super-dev todo clear\` to prune)`,
    );
  }
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export async function todoRead(args?: {
  id?: string;
  all?: boolean;
  project?: string;
  here?: boolean;
  cwd?: string;
  todoDir?: string;
}): Promise<CommandResult> {
  const dir = resolveTodoDir(args?.todoDir);
  const id = args?.id;

  if (id !== undefined) {
    const resolved = resolveList(dir, id);
    if (!resolved.ok) return resolved.error;
    const nextActions = buildListNextActions(resolved.list);
    return cmdOk(formatList(resolved.list), { list: resolved.list, nextActions });
  }

  const currentProject = projectFromCwd(args?.cwd);

  let lists = loadAllLists(dir);
  if (args?.project !== undefined) {
    lists = lists.filter((l) => l.project === args.project);
  } else if (args?.here) {
    const hereProject = projectFromCwd(args?.cwd ?? process.cwd());
    lists =
      hereProject === undefined
        ? []
        : lists.filter((l) => l.project === hereProject);
  }

  let hiddenCompletedCount = 0;
  let visibleLists: TodoList[];
  if (args?.all) {
    visibleLists = lists;
  } else {
    visibleLists = lists.filter((l) => !isCompleted(l));
    hiddenCompletedCount = lists.length - visibleLists.length;
  }

  visibleLists.sort((a, b) => {
    if (currentProject) {
      const aMatch = a.project === currentProject ? 0 : 1;
      const bMatch = b.project === currentProject ? 0 : 1;
      if (aMatch !== bMatch) return aMatch - bMatch;
    }
    return (
      b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id)
    );
  });

  const nextActions = buildSummaryNextActions(
    visibleLists,
    hiddenCompletedCount,
    { here: args?.here, project: args?.project },
  );
  return cmdOk(formatSummary(visibleLists, hiddenCompletedCount), {
    lists: visibleLists,
    hiddenCompletedCount,
    nextActions,
  });
}

export async function todoCreate(args: {
  goal: string;
  tasks?: TodoTask[];
  force?: boolean;
  cwd?: string;
  todoDir?: string;
}): Promise<CommandResult> {
  const dir = resolveTodoDir(args.todoDir);
  const { goal, force, cwd } = args;
  const tasks = args.tasks ?? [];
  const project = projectFromCwd(cwd);

  if (!force) {
    const existing = findMatchingActiveList(dir, goal, project);
    if (existing) {
      return cmdErr(
        `An open todo list with the same goal already exists: ${existing.id} ("${existing.goal}").\n` +
          `Inspect it with \`super-dev todo read ${existing.id}\`, update tasks with \`super-dev todo check ${existing.id} <n>\`, ` +
          `or pass \`--force\` to create a separate list.`,
        "DUPLICATE_GOAL",
        1,
      );
    }
  }

  const now = new Date().toISOString();
  const newId = generateUniqueId(dir, goal);
  const list: TodoList = {
    id: newId,
    goal,
    tasks,
    createdAt: now,
    updatedAt: now,
    ...(cwd ? { cwd } : {}),
    ...(project ? { project } : {}),
  };
  saveList(dir, list);

  const nextActions = buildListNextActions(list);
  const specWarning = detectActiveSpecWarning(cwd);
  const text = specWarning
    ? `${formatList(list)}\n${specWarning}`
    : formatList(list);
  const data: Record<string, unknown> = { list, nextActions };
  if (specWarning) data.specWarning = specWarning;

  return cmdOk(text, data);
}

export async function todoWrite(args: {
  id?: string;
  goal: string;
  tasks: TodoTask[];
  force?: boolean;
  cwd?: string;
  todoDir?: string;
}): Promise<CommandResult> {
  const dir = resolveTodoDir(args.todoDir);
  const { id, goal, tasks, force, cwd } = args;
  const now = new Date().toISOString();

  if (id !== undefined) {
    const resolved = resolveList(dir, id);
    if (!resolved.ok) return resolved.error;
    const existing = resolved.list;
    existing.goal = goal;
    existing.tasks = tasks;
    existing.updatedAt = now;
    populateProjectIfAbsent(existing, cwd);
    saveList(dir, existing);
    const nextActions = buildListNextActions(existing);
    return cmdOk(formatList(existing), { list: existing, nextActions });
  }

  const project = projectFromCwd(cwd);

  if (!force) {
    const existing = findMatchingActiveList(dir, goal, project);
    if (existing) {
      existing.goal = goal;
      existing.tasks = tasks;
      existing.updatedAt = now;
      populateProjectIfAbsent(existing, cwd);
      saveList(dir, existing);
      const nextActions = buildListNextActions(existing);
      const note = `Updated existing open list ${existing.id} (matched goal; pass --force to create a separate list).`;
      return cmdOk(`${note}\n\n${formatList(existing)}`, {
        list: existing,
        reusedExistingId: true,
        nextActions,
      });
    }
  }

  const newId = generateUniqueId(dir, goal);
  const list: TodoList = {
    id: newId,
    goal,
    tasks,
    createdAt: now,
    updatedAt: now,
    ...(cwd ? { cwd } : {}),
    ...(project ? { project } : {}),
  };
  saveList(dir, list);

  const nextActions = buildListNextActions(list);
  const specWarning = detectActiveSpecWarning(cwd);
  const text = specWarning
    ? `${formatList(list)}\n${specWarning}`
    : formatList(list);
  const data: Record<string, unknown> = { list, nextActions };
  if (specWarning) data.specWarning = specWarning;

  return cmdOk(text, data);
}

export async function todoUpdate(args: {
  id: string;
  goal?: string;
  tasks?: TodoTask[];
  cwd?: string;
  todoDir?: string;
}): Promise<CommandResult> {
  const dir = resolveTodoDir(args.todoDir);
  const resolved = resolveList(dir, args.id);
  if (!resolved.ok) return resolved.error;

  const list = resolved.list;
  if (args.goal !== undefined) {
    list.goal = args.goal;
  }
  if (args.tasks !== undefined) {
    list.tasks = args.tasks;
  }
  list.updatedAt = new Date().toISOString();
  populateProjectIfAbsent(list, args.cwd);
  saveList(dir, list);

  const nextActions = buildListNextActions(list);
  return cmdOk(formatList(list), { list, nextActions });
}

async function setTasksDone(args: {
  id: string;
  targets: string[];
  done: boolean;
  cwd?: string;
  todoDir?: string;
}): Promise<CommandResult> {
  const dir = resolveTodoDir(args.todoDir);
  const resolved = resolveList(dir, args.id);
  if (!resolved.ok) return resolved.error;

  const list = resolved.list;
  const targetResult = resolveTaskTargets(list, args.targets);
  if (!targetResult.ok) return targetResult.error;

  const uniqueIndices = Array.from(new Set(targetResult.indices));
  for (const idx of uniqueIndices) {
    list.tasks[idx].done = args.done;
  }
  list.updatedAt = new Date().toISOString();
  populateProjectIfAbsent(list, args.cwd);
  saveList(dir, list);

  const nextActions = buildListNextActions(list);
  return cmdOk(formatList(list), {
    list,
    updatedIndices: uniqueIndices.map((i) => i + 1),
    nextActions,
  });
}

export async function todoCheck(args: {
  id: string;
  targets: string[];
  cwd?: string;
  todoDir?: string;
}): Promise<CommandResult> {
  return setTasksDone({ ...args, done: true });
}

export async function todoUncheck(args: {
  id: string;
  targets: string[];
  cwd?: string;
  todoDir?: string;
}): Promise<CommandResult> {
  return setTasksDone({ ...args, done: false });
}

export async function todoAdd(args: {
  id: string;
  tasks: string[];
  done?: boolean;
  cwd?: string;
  todoDir?: string;
}): Promise<CommandResult> {
  const dir = resolveTodoDir(args.todoDir);
  const resolved = resolveList(dir, args.id);
  if (!resolved.ok) return resolved.error;

  const list = resolved.list;
  const markDone = args.done === true;
  for (const description of args.tasks) {
    list.tasks.push({ description, done: markDone });
  }
  list.updatedAt = new Date().toISOString();
  populateProjectIfAbsent(list, args.cwd);
  saveList(dir, list);

  const nextActions = buildListNextActions(list);
  return cmdOk(formatList(list), {
    list,
    addedCount: args.tasks.length,
    nextActions,
  });
}

export async function todoRemove(args: {
  id: string;
  targets: string[];
  cwd?: string;
  todoDir?: string;
}): Promise<CommandResult> {
  const dir = resolveTodoDir(args.todoDir);
  const resolved = resolveList(dir, args.id);
  if (!resolved.ok) return resolved.error;

  const list = resolved.list;
  const targetResult = resolveTaskTargets(list, args.targets);
  if (!targetResult.ok) return targetResult.error;

  const indexSet = new Set(targetResult.indices);
  const removedTasks = list.tasks.filter((_, idx) => indexSet.has(idx));
  list.tasks = list.tasks.filter((_, idx) => !indexSet.has(idx));
  list.updatedAt = new Date().toISOString();
  populateProjectIfAbsent(list, args.cwd);
  saveList(dir, list);

  const nextActions = buildListNextActions(list);
  return cmdOk(formatList(list), {
    list,
    removedCount: removedTasks.length,
    removedTasks,
    nextActions,
  });
}

export async function todoClear(args?: {
  id?: string;
  all?: boolean;
  todoDir?: string;
}): Promise<CommandResult> {
  const dir = resolveTodoDir(args?.todoDir);
  const id = args?.id;
  const all = args?.all;

  // Delete a specific list (supports prefix resolution)
  if (id !== undefined) {
    const resolved = resolveList(dir, id);
    if (!resolved.ok) return resolved.error;
    const p = listPath(dir, resolved.list.id);
    if (!existsSync(p)) {
      return cmdErr(`Todo list not found: ${resolved.list.id}`, "NOT_FOUND", 1);
    }
    unlinkSync(p);
    return cmdOk(`Deleted todo list ${resolved.list.id}.`, {
      deletedCount: 1,
      deletedIds: [resolved.list.id],
    });
  }

  // Delete all lists
  if (all) {
    const lists = loadAllLists(dir);
    const deletedIds: string[] = [];
    for (const list of lists) {
      const p = listPath(dir, list.id);
      if (existsSync(p)) {
        unlinkSync(p);
        deletedIds.push(list.id);
      }
    }
    return cmdOk(`Deleted ${deletedIds.length} todo list(s).`, {
      deletedCount: deletedIds.length,
      deletedIds,
    });
  }

  // Delete only completed lists
  const lists = loadAllLists(dir);
  const completed = lists.filter(isCompleted);
  const deletedIds: string[] = [];
  for (const list of completed) {
    const p = listPath(dir, list.id);
    if (existsSync(p)) {
      unlinkSync(p);
      deletedIds.push(list.id);
    }
  }
  return cmdOk(`Deleted ${deletedIds.length} completed todo list(s).`, {
    deletedCount: deletedIds.length,
    deletedIds,
  });
}
