import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  unlinkSync,
} from "fs";
import { join } from "path";

import type { CommandResult } from "../types.js";
import { cmdOk, cmdErr } from "../types.js";

// ---------------------------------------------------------------------------
// Storage
// ---------------------------------------------------------------------------

export function resolveTodoDir(override?: string): string {
  return (
    override ||
    process.env.SUPER_DEV_TODO_DIR ||
    join(process.env.HOME!, ".super-dev", "todo-lists")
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
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function listPath(todoDir: string, id: string): string {
  return join(todoDir, `${id}.json`);
}

function loadList(todoDir: string, id: string): TodoList | null {
  const p = listPath(todoDir, id);
  if (!existsSync(p)) return null;
  return JSON.parse(readFileSync(p, "utf-8")) as TodoList;
}

function saveList(todoDir: string, list: TodoList): void {
  ensureDir(todoDir);
  writeFileSync(listPath(todoDir, list.id), JSON.stringify(list, null, 2), "utf-8");
}

function formatList(list: TodoList): string {
  const lines: string[] = [];
  lines.push(`📋 TODO [id: ${list.id}]`);
  lines.push(`Goal: ${list.goal}`);
  lines.push("");
  for (const t of list.tasks) {
    lines.push(`${t.done ? "[x]" : "[ ]"} ${t.description}`);
  }
  const done = list.tasks.filter((t) => t.done).length;
  lines.push("");
  lines.push(`Progress: ${done}/${list.tasks.length}`);
  return lines.join("\n");
}

function loadAllLists(todoDir: string): TodoList[] {
  if (!existsSync(todoDir)) return [];
  const files = readdirSync(todoDir).filter((f: string) => f.endsWith(".json"));
  return files
    .map((f: string) => {
      try {
        return JSON.parse(readFileSync(join(todoDir, f), "utf-8")) as TodoList;
      } catch {
        return null;
      }
    })
    .filter((l: TodoList | null): l is TodoList => l !== null);
}

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max - 1) + "…" : s;
}

function formatSummary(lists: TodoList[]): string {
  if (lists.length === 0) return "No todo lists found.";
  const lines: string[] = ["Todo Lists:"];
  for (const list of lists) {
    const done = list.tasks.filter((t) => t.done).length;
    const date = list.updatedAt.slice(0, 10);
    lines.push(
      `  ${list.id}  ${truncate(list.goal, 35).padEnd(35)}  ${done}/${list.tasks.length}  ${date}`,
    );
  }
  return lines.join("\n");
}

function isCompleted(list: TodoList): boolean {
  return list.tasks.length > 0 && list.tasks.every((t) => t.done);
}

function generateUniqueId(todoDir: string): string {
  let candidate = Date.now();
  while (existsSync(listPath(todoDir, String(candidate)))) {
    candidate += 1;
  }
  return String(candidate);
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

export async function todoRead(args?: {
  id?: string;
  todoDir?: string;
}): Promise<CommandResult> {
  const dir = resolveTodoDir(args?.todoDir);
  const id = args?.id;

  if (id) {
    const list = loadList(dir, id);
    if (!list) return cmdErr(`Todo list not found: ${id}`, "NOT_FOUND", 1);
    return cmdOk(formatList(list), { list });
  }

  const lists = loadAllLists(dir);
  return cmdOk(formatSummary(lists), { lists });
}

export async function todoWrite(args: {
  id?: string;
  goal: string;
  tasks: TodoTask[];
  todoDir?: string;
}): Promise<CommandResult> {
  const dir = resolveTodoDir(args.todoDir);
  const { id, goal, tasks } = args;
  const now = new Date().toISOString();

  if (id) {
    const existing = loadList(dir, id);
    if (!existing) return cmdErr(`Todo list not found: ${id}`, "NOT_FOUND", 1);
    existing.goal = goal;
    existing.tasks = tasks;
    existing.updatedAt = now;
    saveList(dir, existing);
    return cmdOk(formatList(existing), { list: existing });
  }

  const newId = generateUniqueId(dir);
  const list: TodoList = {
    id: newId,
    goal,
    tasks,
    createdAt: now,
    updatedAt: now,
  };
  saveList(dir, list);
  return cmdOk(formatList(list), { list });
}

export async function todoClear(args?: {
  id?: string;
  all?: boolean;
  todoDir?: string;
}): Promise<CommandResult> {
  const dir = resolveTodoDir(args?.todoDir);
  const id = args?.id;
  const all = args?.all;

  // Delete a specific list
  if (id) {
    const p = listPath(dir, id);
    if (!existsSync(p)) return cmdErr(`Todo list not found: ${id}`, "NOT_FOUND", 1);
    unlinkSync(p);
    return cmdOk(`Deleted todo list ${id}.`, {
      deletedCount: 1,
      deletedIds: [id],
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
