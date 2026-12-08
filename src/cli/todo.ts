import type { CliContext, CommandResult } from "../types.js";
import {
  todoAdd,
  todoCheck,
  todoClear,
  todoCreate,
  todoRead,
  todoRemove,
  todoUncheck,
  todoUpdate,
  todoWrite,
  type TodoTask,
} from "../lib/todo-tools.js";
import {
  CliError,
  parseSubcommandArgs,
  readStdin,
  rejectExtraPositionals,
  type ParsedSubcommand,
} from "./args.js";

const TODO_USAGE =
  "super-dev todo <read|create|update|check|uncheck|add|remove|write|clear> [options]";
const READ_USAGE =
  "super-dev todo read [id] [--all] [--project <name> | --here]";
const CREATE_USAGE =
  "super-dev todo create --goal <text> [--task <text>]... [--done <text>]... [--force]";
const UPDATE_USAGE =
  "super-dev todo update <id> [--goal <text>] [--task <text>]... [--done <text>]...";
const CHECK_USAGE = "super-dev todo check <id> <target>...";
const UNCHECK_USAGE = "super-dev todo uncheck <id> <target>...";
const ADD_USAGE = "super-dev todo add <id> <task>... [--done]";
const REMOVE_USAGE = "super-dev todo remove <id> <target>...";
const WRITE_USAGE =
  "super-dev todo write (--goal <text> [--id <id>] [--task <text>]... [--done <text>]... [--force] | --stdin [--id <id>] [--force])";
const CLEAR_USAGE = "super-dev todo clear [--id <id> | --all]";

export const TODO_HELP = `Usage: ${TODO_USAGE}

Create, read, update, and clear persistent todo lists.

Subcommands:
  read [id]          Show open todo lists (or all with --all), or inspect one list by ID
  create             Create a new todo list (rejects duplicate open goals unless --force)
  update <id>        Update an existing list's goal and/or tasks
  check <id> <t>...  Mark one or more tasks complete by 1-based index or unique substring
  uncheck <id> <t>.. Mark one or more tasks incomplete by 1-based index or unique substring
  add <id> <task>... Append one or more tasks to an existing list
  remove <id> <t>... Remove one or more tasks by 1-based index or unique substring
  write              Create or replace a todo list via flags or JSON on stdin
  clear              Delete completed lists, a specific list, or all lists

Global options:
  --cwd <path>       Working directory
  --json             Output machine-readable JSON
  -h, --help         Show help (use with a subcommand for detailed options)

Examples:
  super-dev todo read
  super-dev todo create --goal "Ship CLI" --done "Design flags" --task "Add tests"
  super-dev todo check ship-cli 2
  super-dev todo add ship-cli "Update changelog"
  super-dev todo clear
`;

const READ_HELP = `Usage: ${READ_USAGE}

Read a specific todo list by ID (or unique prefix), or list open todo lists if no ID is provided.

Arguments:
  [id]               Optional todo list ID or unambiguous prefix

Options:
  --all              Include completed lists when listing all todo lists
  --project <name>   Filter lists by project name
  --here             Filter lists to the current directory's project name
  -h, --help         Show this help message

Examples:
  super-dev todo read
  super-dev todo read --all --here
  super-dev todo read ship-cli
`;

const CREATE_HELP = `Usage: ${CREATE_USAGE}

Create a new todo list. Rejects if an open list with the same goal already exists
unless --force is passed. Repeated --task and --done flags preserve interleaved order.

Options:
  --goal <text>      Goal summary for the todo list (required)
  --task <text>      Add an incomplete task (repeatable)
  --done <text>      Add a completed task (repeatable)
  --force            Create a separate list even if an open list has the same goal
  -h, --help         Show this help message

Example:
  super-dev todo create --goal "Ship CLI" --done "Design flags" --task "Add tests"
`;

const UPDATE_HELP = `Usage: ${UPDATE_USAGE}

Update an existing todo list's goal and/or tasks. Preserves tasks if only --goal is
given, or preserves the goal if only --task/--done flags are given. Never creates a new list.

Arguments:
  <id>               Todo list ID or unambiguous prefix (or use --id <id>)

Options:
  --id <id>          Existing todo list ID (alternative to positional <id>)
  --goal <text>      New goal summary
  --task <text>      Replace tasks with an incomplete task (repeatable)
  --done <text>      Replace tasks with a completed task (repeatable)
  -h, --help         Show this help message

Examples:
  super-dev todo update ship-cli --goal "Ship CLI v2"
  super-dev todo update ship-cli --done "Design" --task "Implement"
`;

const CHECK_HELP = `Usage: ${CHECK_USAGE}

Mark one or more tasks as complete by 1-based task number or unique case-insensitive substring.

Arguments:
  <id>               Todo list ID or unambiguous prefix
  <target>...        One or more 1-based task numbers or unique description substrings

Options:
  -h, --help         Show this help message

Examples:
  super-dev todo check ship-cli 1 2
  super-dev todo check ship-cli "add tests"
`;

const UNCHECK_HELP = `Usage: ${UNCHECK_USAGE}

Mark one or more tasks as incomplete by 1-based task number or unique case-insensitive substring.

Arguments:
  <id>               Todo list ID or unambiguous prefix
  <target>...        One or more 1-based task numbers or unique description substrings

Options:
  -h, --help         Show this help message

Example:
  super-dev todo uncheck ship-cli 2
`;

const ADD_HELP = `Usage: ${ADD_USAGE}

Append one or more tasks to an existing todo list.

Arguments:
  <id>               Todo list ID or unambiguous prefix
  <task>...          One or more task descriptions to append

Options:
  --done             Add the new task(s) as already completed
  -h, --help         Show this help message

Examples:
  super-dev todo add ship-cli "Write docs" "Publish release"
  super-dev todo add ship-cli "Tag v1.0" --done
`;

const REMOVE_HELP = `Usage: ${REMOVE_USAGE}

Remove one or more tasks by 1-based task number or unique case-insensitive substring.

Arguments:
  <id>               Todo list ID or unambiguous prefix
  <target>...        One or more 1-based task numbers or unique description substrings

Options:
  -h, --help         Show this help message

Example:
  super-dev todo remove ship-cli 2 "draft notes"
`;

const WRITE_HELP = `Usage: ${WRITE_USAGE}

Create a new todo list (when --id is omitted) or replace an existing list.
When --id is omitted and an open list with the same goal exists, updates it in place unless --force is set.
Repeated --task and --done flags preserve exact interleaved ordering.

Options:
  --goal <text>      Goal summary for the todo list (required unless --stdin)
  --id <id>          Existing todo list ID (or prefix) to update
  --task <text>      Add an incomplete task (repeatable)
  --done <text>      Add a completed task (repeatable)
  --force            Create a separate list even if an open list matches the goal
  --stdin            Read JSON payload { goal, id?, tasks: [{ description, done }] } from stdin
  -h, --help         Show this help message

Examples:
  super-dev todo write --goal "Release v2" --done "Update docs" --task "Run tests"
  printf '{"goal":"Release v2","tasks":[{"description":"Run tests","done":false}]}' | super-dev todo write --stdin
`;

const CLEAR_HELP = `Usage: ${CLEAR_USAGE}

Clear todo lists. With no flags, deletes only completed lists.

Options:
  --id <id>          Delete a single todo list by ID or unambiguous prefix
  --all              Delete all todo lists
  -h, --help         Show this help message

Example:
  super-dev todo clear --id ship-cli
`;

function extractInterleavedTasks(
  tokens: ParsedSubcommand["tokens"],
  usage: string,
): TodoTask[] {
  const tasks: TodoTask[] = [];
  for (const token of tokens) {
    if (token.kind !== "option") continue;
    if (token.name === "task" || token.name === "done") {
      const description = String(token.value ?? "");
      if (description.trim().length === 0) {
        throw new CliError(`--${token.name} must be a non-empty string.`, {
          usage,
        });
      }
      tasks.push({ description, done: token.name === "done" });
    }
  }
  return tasks;
}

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
      taskObj.description.trim().length === 0 ||
      typeof taskObj.done !== "boolean"
    ) {
      throw new CliError(
        `Invalid task at index ${i}: expected non-empty "description" (string) and "done" (boolean).`,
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

function parseIdAndTargets(
  positionals: string[],
  itemLabel: string,
  usage: string,
): { id: string; items: string[] } {
  const id = positionals[0];
  if (!id || id.trim().length === 0) {
    throw new CliError("Missing required argument: <id>.", { usage });
  }
  const items = positionals.slice(1);
  if (items.length === 0) {
    throw new CliError(`Missing required argument: <${itemLabel}>...`, { usage });
  }
  for (const item of items) {
    if (item.trim().length === 0) {
      throw new CliError(`<${itemLabel}> must be a non-empty string.`, { usage });
    }
  }
  return { id, items };
}

export async function runTodo(
  argv: string[],
  ctx: CliContext,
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
      const parsed = parseSubcommandArgs(
        rest,
        {
          all: { type: "boolean" },
          project: { type: "string" },
          here: { type: "boolean" },
        },
        READ_USAGE,
      );
      rejectExtraPositionals(parsed.positionals, 1, READ_USAGE);

      const id = parsed.positionals[0];
      const all = parsed.values.all === true;
      const here = parsed.values.here === true;
      const project =
        typeof parsed.values.project === "string"
          ? parsed.values.project
          : undefined;

      if (project !== undefined && project.trim().length === 0) {
        throw new CliError("--project must be a non-empty string.", {
          usage: READ_USAGE,
        });
      }

      if (project !== undefined && here) {
        throw new CliError("Cannot combine --project and --here.", {
          usage: READ_USAGE,
        });
      }

      if (id !== undefined) {
        if (all || here || project !== undefined) {
          throw new CliError(
            "Cannot combine <id> with --all, --project, or --here.",
            { usage: READ_USAGE },
          );
        }
        return todoRead({ id, cwd: ctx.projectRoot });
      }

      return todoRead({
        all: all || undefined,
        project,
        here: here || undefined,
        cwd: ctx.projectRoot,
      });
    }

    case "create": {
      if (help) {
        process.stdout.write(CREATE_HELP);
        return null;
      }
      const parsed = parseSubcommandArgs(
        rest,
        {
          goal: { type: "string" },
          task: { type: "string", multiple: true },
          done: { type: "string", multiple: true },
          force: { type: "boolean" },
        },
        CREATE_USAGE,
      );
      rejectExtraPositionals(parsed.positionals, 0, CREATE_USAGE);

      const goalVal = parsed.values.goal;
      if (typeof goalVal !== "string" || goalVal.trim().length === 0) {
        throw new CliError(
          "Missing or empty required option: --goal <text>.",
          { usage: CREATE_USAGE },
        );
      }

      const tasks = extractInterleavedTasks(parsed.tokens, CREATE_USAGE);
      const force = parsed.values.force === true;

      return todoCreate({
        goal: goalVal,
        tasks,
        force: force || undefined,
        cwd: ctx.projectRoot,
      });
    }

    case "update": {
      if (help) {
        process.stdout.write(UPDATE_HELP);
        return null;
      }
      const parsed = parseSubcommandArgs(
        rest,
        {
          id: { type: "string" },
          goal: { type: "string" },
          task: { type: "string", multiple: true },
          done: { type: "string", multiple: true },
        },
        UPDATE_USAGE,
      );
      rejectExtraPositionals(parsed.positionals, 1, UPDATE_USAGE);

      const posId = parsed.positionals[0];
      const flagId =
        typeof parsed.values.id === "string" ? parsed.values.id : undefined;

      if (posId !== undefined && flagId !== undefined) {
        throw new CliError("Cannot combine positional <id> with --id.", {
          usage: UPDATE_USAGE,
        });
      }

      const id = posId ?? flagId;
      if (id === undefined || id.trim().length === 0) {
        throw new CliError("Missing required argument: <id>.", {
          usage: UPDATE_USAGE,
        });
      }

      const goalRaw = parsed.values.goal;
      let goal: string | undefined;
      if (goalRaw !== undefined) {
        if (typeof goalRaw !== "string" || goalRaw.trim().length === 0) {
          throw new CliError("--goal must be a non-empty string.", {
            usage: UPDATE_USAGE,
          });
        }
        goal = goalRaw;
      }

      const hasTasks =
        parsed.values.task !== undefined || parsed.values.done !== undefined;
      if (goal === undefined && !hasTasks) {
        throw new CliError(
          "At least one of --goal, --task, or --done is required.",
          { usage: UPDATE_USAGE },
        );
      }

      const tasks = hasTasks
        ? extractInterleavedTasks(parsed.tokens, UPDATE_USAGE)
        : undefined;

      return todoUpdate({
        id,
        goal,
        tasks,
        cwd: ctx.projectRoot,
      });
    }

    case "check": {
      if (help) {
        process.stdout.write(CHECK_HELP);
        return null;
      }
      const parsed = parseSubcommandArgs(rest, {}, CHECK_USAGE);
      const { id, items } = parseIdAndTargets(
        parsed.positionals,
        "target",
        CHECK_USAGE,
      );
      return todoCheck({ id, targets: items, cwd: ctx.projectRoot });
    }

    case "uncheck": {
      if (help) {
        process.stdout.write(UNCHECK_HELP);
        return null;
      }
      const parsed = parseSubcommandArgs(rest, {}, UNCHECK_USAGE);
      const { id, items } = parseIdAndTargets(
        parsed.positionals,
        "target",
        UNCHECK_USAGE,
      );
      return todoUncheck({ id, targets: items, cwd: ctx.projectRoot });
    }

    case "add": {
      if (help) {
        process.stdout.write(ADD_HELP);
        return null;
      }
      const parsed = parseSubcommandArgs(
        rest,
        {
          done: { type: "boolean" },
        },
        ADD_USAGE,
      );
      const { id, items } = parseIdAndTargets(
        parsed.positionals,
        "task",
        ADD_USAGE,
      );
      const done = parsed.values.done === true;
      return todoAdd({
        id,
        tasks: items,
        done: done || undefined,
        cwd: ctx.projectRoot,
      });
    }

    case "remove": {
      if (help) {
        process.stdout.write(REMOVE_HELP);
        return null;
      }
      const parsed = parseSubcommandArgs(rest, {}, REMOVE_USAGE);
      const { id, items } = parseIdAndTargets(
        parsed.positionals,
        "target",
        REMOVE_USAGE,
      );
      return todoRemove({ id, targets: items, cwd: ctx.projectRoot });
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
          force: { type: "boolean" },
          stdin: { type: "boolean" },
        },
        WRITE_USAGE,
      );
      rejectExtraPositionals(parsed.positionals, 0, WRITE_USAGE);

      const useStdin = parsed.values.stdin === true;
      const force = parsed.values.force === true;
      const goalVal = parsed.values.goal;
      const idVal = parsed.values.id;
      const cliId = typeof idVal === "string" ? idVal : undefined;

      if (cliId !== undefined && cliId.trim().length === 0) {
        throw new CliError("--id must be a non-empty string.", {
          usage: WRITE_USAGE,
        });
      }

      if (cliId !== undefined && force) {
        throw new CliError("Cannot combine --id and --force.", {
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
        if (payload.id !== undefined && force) {
          throw new CliError("Cannot combine --id and --force.", {
            usage: WRITE_USAGE,
          });
        }
        return todoWrite({
          ...payload,
          force: force || undefined,
          cwd: ctx.projectRoot,
        });
      }

      if (typeof goalVal !== "string" || goalVal.trim().length === 0) {
        throw new CliError(
          "Missing or empty required option: --goal <text>.",
          { usage: WRITE_USAGE },
        );
      }

      const tasks = extractInterleavedTasks(parsed.tokens, WRITE_USAGE);

      return todoWrite({
        id: cliId,
        goal: goalVal,
        tasks,
        force: force || undefined,
        cwd: ctx.projectRoot,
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
