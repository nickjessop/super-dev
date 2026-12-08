import type { CliContext, CommandResult } from "../types.js";
import {
  todoClear,
  todoRead,
  todoWrite,
  type TodoTask,
} from "../lib/todo-tools.js";
import {
  CliError,
  parseSubcommandArgs,
  readStdin,
  rejectExtraPositionals,
} from "./args.js";

const TODO_USAGE = "super-dev todo <read|write|clear> [options]";
const READ_USAGE = "super-dev todo read [id]";
const WRITE_USAGE =
  "super-dev todo write (--goal <text> [--id <id>] [--task <text>]... [--done <text>]... | --stdin [--id <id>])";
const CLEAR_USAGE = "super-dev todo clear [--id <id> | --all]";

export const TODO_HELP = `Usage: ${TODO_USAGE}

Create, read, update, and clear persistent todo lists.

Subcommands:
  read [id]          Show all todo lists, or inspect one list by ID
  write              Create or replace a todo list via flags or JSON on stdin
  clear              Delete completed lists, a specific list, or all lists

Global options:
  --cwd <path>       Working directory
  --json             Output machine-readable JSON
  -h, --help         Show help (use with a subcommand for detailed options)

Examples:
  super-dev todo read
  super-dev todo write --goal "Ship CLI" --done "Design flags" --task "Add tests"
  super-dev todo clear --all
`;

const READ_HELP = `Usage: ${READ_USAGE}

Read a specific todo list by ID, or list all todo lists if no ID is provided.

Arguments:
  [id]               Optional todo list ID

Options:
  -h, --help         Show this help message

Example:
  super-dev todo read 1712345678901
`;

const WRITE_HELP = `Usage: ${WRITE_USAGE}

Create a new todo list (when --id is omitted) or replace an existing list.
Repeated --task and --done flags preserve exact interleaved ordering.

Options:
  --goal <text>      Goal summary for the todo list (required unless --stdin)
  --id <id>          Existing todo list ID to update
  --task <text>      Add an incomplete task (repeatable)
  --done <text>      Add a completed task (repeatable)
  --stdin            Read JSON payload { goal, id?, tasks: [{ description, done }] } from stdin
  -h, --help         Show this help message

Examples:
  super-dev todo write --goal "Release v2" --done "Update docs" --task "Run tests"
  printf '{"goal":"Release v2","tasks":[{"description":"Run tests","done":false}]}' | super-dev todo write --stdin
`;

const CLEAR_HELP = `Usage: ${CLEAR_USAGE}

Clear todo lists. With no flags, deletes only completed lists.

Options:
  --id <id>          Delete a single todo list by ID
  --all              Delete all todo lists
  -h, --help         Show this help message

Example:
  super-dev todo clear --id 1712345678901
`;

function parseStdinTodoPayload(
  raw: string,
  cliId: string | undefined,
): { id?: string; goal: string; tasks: TodoTask[] } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new CliError(`Invalid JSON on stdin: ${msg}`, { usage: WRITE_USAGE });
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new CliError(
      'Stdin JSON must be an object with "goal" (string) and "tasks" (array).',
      { usage: WRITE_USAGE },
    );
  }

  const record = parsed as Record<string, unknown>;

  if (typeof record.goal !== "string" || record.goal.trim().length === 0) {
    throw new CliError(
      'Stdin JSON must include a non-empty string "goal".',
      { usage: WRITE_USAGE },
    );
  }

  let jsonId: string | undefined;
  if (record.id !== undefined) {
    if (typeof record.id !== "string" || record.id.trim().length === 0) {
      throw new CliError(
        'Stdin JSON "id" must be a non-empty string when provided.',
        { usage: WRITE_USAGE },
      );
    }
    jsonId = record.id;
  }

  if (cliId !== undefined && jsonId !== undefined && cliId !== jsonId) {
    throw new CliError(
      `Conflicting todo list IDs: --id "${cliId}" differs from stdin JSON "id" "${jsonId}".`,
      { usage: WRITE_USAGE },
    );
  }

  if (!Array.isArray(record.tasks)) {
    throw new CliError(
      'Stdin JSON must include a "tasks" array.',
      { usage: WRITE_USAGE },
    );
  }

  const tasks: TodoTask[] = [];
  for (let i = 0; i < record.tasks.length; i++) {
    const item = record.tasks[i];
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new CliError(
        `Invalid task at index ${i}: expected an object with "description" (string) and "done" (boolean).`,
        { usage: WRITE_USAGE },
      );
    }
    const taskObj = item as Record<string, unknown>;
    if (
      typeof taskObj.description !== "string" ||
      typeof taskObj.done !== "boolean"
    ) {
      throw new CliError(
        `Invalid task at index ${i}: expected "description" (string) and "done" (boolean).`,
        { usage: WRITE_USAGE },
      );
    }
    tasks.push({ description: taskObj.description, done: taskObj.done });
  }

  return {
    id: cliId ?? jsonId,
    goal: record.goal,
    tasks,
  };
}

export async function runTodo(
  argv: string[],
  _ctx: CliContext,
  help: boolean,
): Promise<CommandResult | null> {
  const [subcommand, ...rest] = argv;

  if (!subcommand) {
    if (help) {
      process.stdout.write(TODO_HELP);
      return null;
    }
    throw new CliError("Missing todo subcommand.", { usage: TODO_USAGE });
  }

  switch (subcommand) {
    case "read": {
      if (help) {
        process.stdout.write(READ_HELP);
        return null;
      }
      const parsed = parseSubcommandArgs(rest, {}, READ_USAGE);
      rejectExtraPositionals(parsed.positionals, 1, READ_USAGE);
      const id = parsed.positionals[0];
      return todoRead(id !== undefined ? { id } : {});
    }

    case "write": {
      if (help) {
        process.stdout.write(WRITE_HELP);
        return null;
      }
      const parsed = parseSubcommandArgs(
        rest,
        {
          goal: { type: "string" },
          id: { type: "string" },
          task: { type: "string", multiple: true },
          done: { type: "string", multiple: true },
          stdin: { type: "boolean" },
        },
        WRITE_USAGE,
      );
      rejectExtraPositionals(parsed.positionals, 0, WRITE_USAGE);

      const useStdin = parsed.values.stdin === true;
      const goalVal = parsed.values.goal;
      const idVal = parsed.values.id;
      const cliId = typeof idVal === "string" ? idVal : undefined;

      if (cliId !== undefined && cliId.trim().length === 0) {
        throw new CliError("--id must be a non-empty string.", {
          usage: WRITE_USAGE,
        });
      }

      if (useStdin) {
        if (
          goalVal !== undefined ||
          parsed.values.task !== undefined ||
          parsed.values.done !== undefined
        ) {
          throw new CliError(
            "Cannot combine --stdin with --goal, --task, or --done.",
            { usage: WRITE_USAGE },
          );
        }
        const raw = await readStdin();
        const payload = parseStdinTodoPayload(raw, cliId);
        return todoWrite(payload);
      }

      if (typeof goalVal !== "string" || goalVal.trim().length === 0) {
        throw new CliError(
          "Missing or empty required option: --goal <text>.",
          { usage: WRITE_USAGE },
        );
      }

      const tasks: TodoTask[] = [];
      for (const token of parsed.tokens) {
        if (token.kind !== "option") continue;
        if (token.name === "task") {
          tasks.push({ description: String(token.value ?? ""), done: false });
        } else if (token.name === "done") {
          tasks.push({ description: String(token.value ?? ""), done: true });
        }
      }

      return todoWrite({
        id: cliId,
        goal: goalVal,
        tasks,
      });
    }

    case "clear": {
      if (help) {
        process.stdout.write(CLEAR_HELP);
        return null;
      }
      const parsed = parseSubcommandArgs(
        rest,
        {
          id: { type: "string" },
          all: { type: "boolean" },
        },
        CLEAR_USAGE,
      );
      rejectExtraPositionals(parsed.positionals, 0, CLEAR_USAGE);

      const id =
        typeof parsed.values.id === "string" ? parsed.values.id : undefined;
      const all = parsed.values.all === true;

      if (id !== undefined && id.trim().length === 0) {
        throw new CliError("--id must be a non-empty string.", {
          usage: CLEAR_USAGE,
        });
      }

      if (id !== undefined && all) {
        throw new CliError("Cannot combine --id and --all.", {
          usage: CLEAR_USAGE,
        });
      }

      return todoClear({ id, all: all || undefined });
    }

    default:
      throw new CliError(`Unknown todo subcommand: ${subcommand}.`, {
        usage: TODO_USAGE,
      });
  }
}
