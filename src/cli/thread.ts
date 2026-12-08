import type { CliContext, CommandResult } from "../types.js";
import {
  threadActive,
  threadList,
  threadRead,
  threadSearch,
} from "../lib/thread-history.js";
import {
  CliError,
  parseIntFlag,
  parseSubcommandArgs,
  rejectExtraPositionals,
  requirePositional,
} from "./args.js";

const THREAD_USAGE = "super-dev thread <list|active|search|read> [options]";
const LIST_USAGE =
  "super-dev thread list [--active-only] [--project <filter>] [--search <text>] [--limit <1-100>]";
const ACTIVE_USAGE =
  "super-dev thread active [--project <filter>] [--search <text>] [--limit <1-100>]";
const SEARCH_USAGE =
  "super-dev thread search <query> [--project <filter>] [--include-subagents] [--count <1-500>]";
const READ_USAGE =
  "super-dev thread read <threadId> [--offset <n>] [--max-messages <1-50>] [--search <text>] [--include-tool-calls] [--max-chars <n>]";

export const THREAD_HELP = `Usage: ${THREAD_USAGE}

Inspect and search past Zed agent conversation threads.

Subcommands:
  list               List recent Zed agent threads
  active             List currently open/active sidebar threads
  search <query>     Full-text search across thread message contents
  read <threadId>    Read messages (or table of contents) from a thread

Global options:
  --cwd <path>       Working directory
  --json             Output machine-readable JSON
  -h, --help         Show help (use with a subcommand for detailed options)

Examples:
  super-dev thread list --project super-dev --limit 10
  super-dev thread active
  super-dev thread search "upstream verify" --count 50
  super-dev thread read 7875b92f-b4e1-4d9c-a196-a392573bbeab --offset 0 --max-messages 10
`;

const LIST_HELP = `Usage: ${LIST_USAGE}

List recent Zed agent conversation threads.

Options:
  --active-only        Only return threads currently open in the Zed sidebar
  --project <filter>   Filter by project folder path (substring match)
  --search <text>      Filter thread titles/summaries (case-insensitive substring)
  --limit <1-100>      Maximum number of threads to return (default: 20, max: 100)
  -h, --help           Show this help message

Example:
  super-dev thread list --project super-dev --search "cli" --limit 10
`;

const ACTIVE_HELP = `Usage: ${ACTIVE_USAGE}

List currently open/active agent threads in the Zed sidebar across all workspaces.

Options:
  --project <filter>   Filter by project folder path (substring match)
  --search <text>      Filter active thread titles/summaries (case-insensitive substring)
  --limit <1-100>      Maximum number of active threads to return (default: 20, max: 100)
  -h, --help           Show this help message

Example:
  super-dev thread active --project super-dev --limit 5
`;

const SEARCH_HELP = `Usage: ${SEARCH_USAGE}

Full-text search across the message contents of recent Zed agent threads.

Arguments:
  <query>              Text to search for in conversation messages (case-insensitive)

Options:
  --project <filter>   Only search threads from this project folder (substring match)
  --include-subagents  Include sub-agent threads spawned by another thread
  --count <1-500>      Number of recent threads to scan (default: 100, max: 500)
  -h, --help           Show this help message

Example:
  super-dev thread search "parseSubcommandArgs" --project super-dev --count 200
`;

const READ_HELP = `Usage: ${READ_USAGE}

Read a Zed agent thread by UUID. For large threads (>20 messages), returns a
table of contents by default unless --offset or --search is provided.

Arguments:
  <threadId>           Thread UUID (from \`super-dev thread list\` or \`search\`)

Options:
  --offset <n>         Start reading from 0-based message index (>= 0)
  --max-messages <n>   Maximum messages to return (1-50, default: 20)
  --search <text>      Return only messages matching this text (case-insensitive)
  --include-tool-calls Include tool call inputs and outputs
  --max-chars <n>      Truncate each message to this many characters (>= 100, default: 3000)
  -h, --help           Show this help message

Example:
  super-dev thread read 7875b92f-b4e1-4d9c-a196-a392573bbeab --offset 0 --max-messages 15
`;

export async function runThread(
  argv: string[],
  _ctx: CliContext,
  help: boolean,
): Promise<CommandResult | null> {
  const [subcommand, ...rest] = argv;

  if (!subcommand) {
    if (help) {
      process.stdout.write(THREAD_HELP);
      return null;
    }
    throw new CliError("Missing thread subcommand.", { usage: THREAD_USAGE });
  }

  switch (subcommand) {
    case "list": {
      if (help) {
        process.stdout.write(LIST_HELP);
        return null;
      }
      const parsed = parseSubcommandArgs(
        rest,
        {
          "active-only": { type: "boolean" },
          project: { type: "string" },
          search: { type: "string" },
          limit: { type: "string" },
        },
        LIST_USAGE,
      );
      rejectExtraPositionals(parsed.positionals, 0, LIST_USAGE);

      const active_only =
        typeof parsed.values["active-only"] === "boolean"
          ? parsed.values["active-only"]
          : undefined;
      const project_filter =
        typeof parsed.values.project === "string"
          ? parsed.values.project
          : undefined;
      const search =
        typeof parsed.values.search === "string"
          ? parsed.values.search
          : undefined;
      const limit = parseIntFlag(parsed.values.limit, "--limit", LIST_USAGE, {
        min: 1,
        max: 100,
      });

      return threadList({ active_only, project_filter, search, limit });
    }

    case "active": {
      if (help) {
        process.stdout.write(ACTIVE_HELP);
        return null;
      }
      const parsed = parseSubcommandArgs(
        rest,
        {
          project: { type: "string" },
          search: { type: "string" },
          limit: { type: "string" },
        },
        ACTIVE_USAGE,
      );
      rejectExtraPositionals(parsed.positionals, 0, ACTIVE_USAGE);

      const project_filter =
        typeof parsed.values.project === "string"
          ? parsed.values.project
          : undefined;
      const search =
        typeof parsed.values.search === "string"
          ? parsed.values.search
          : undefined;
      const limit = parseIntFlag(parsed.values.limit, "--limit", ACTIVE_USAGE, {
        min: 1,
        max: 100,
      });

      return threadActive({ project_filter, search, limit });
    }

    case "search": {
      if (help) {
        process.stdout.write(SEARCH_HELP);
        return null;
      }
      const parsed = parseSubcommandArgs(
        rest,
        {
          project: { type: "string" },
          "include-subagents": { type: "boolean" },
          count: { type: "string" },
        },
        SEARCH_USAGE,
      );
      const query = requirePositional(
        parsed.positionals,
        0,
        "query",
        SEARCH_USAGE,
      );
      rejectExtraPositionals(parsed.positionals, 1, SEARCH_USAGE);

      const project_filter =
        typeof parsed.values.project === "string"
          ? parsed.values.project
          : undefined;
      const include_subagents =
        typeof parsed.values["include-subagents"] === "boolean"
          ? parsed.values["include-subagents"]
          : undefined;
      const thread_count = parseIntFlag(
        parsed.values.count,
        "--count",
        SEARCH_USAGE,
        { min: 1, max: 500 },
      );

      return threadSearch({
        query,
        project_filter,
        include_subagents,
        thread_count,
      });
    }

    case "read": {
      if (help) {
        process.stdout.write(READ_HELP);
        return null;
      }
      const parsed = parseSubcommandArgs(
        rest,
        {
          offset: { type: "string" },
          "max-messages": { type: "string" },
          search: { type: "string" },
          "include-tool-calls": { type: "boolean" },
          "max-chars": { type: "string" },
        },
        READ_USAGE,
      );
      const threadId = requirePositional(
        parsed.positionals,
        0,
        "threadId",
        READ_USAGE,
      );
      rejectExtraPositionals(parsed.positionals, 1, READ_USAGE);

      const offset = parseIntFlag(
        parsed.values.offset,
        "--offset",
        READ_USAGE,
        { min: 0 },
      );
      const max_messages = parseIntFlag(
        parsed.values["max-messages"],
        "--max-messages",
        READ_USAGE,
        { min: 1, max: 50 },
      );
      const search =
        typeof parsed.values.search === "string"
          ? parsed.values.search
          : undefined;
      const include_tool_calls =
        typeof parsed.values["include-tool-calls"] === "boolean"
          ? parsed.values["include-tool-calls"]
          : undefined;
      const max_chars_per_message = parseIntFlag(
        parsed.values["max-chars"],
        "--max-chars",
        READ_USAGE,
        { min: 100 },
      );

      return threadRead({
        thread_id: threadId,
        offset,
        max_messages,
        search,
        include_tool_calls,
        max_chars_per_message,
      });
    }

    default:
      throw new CliError(`Unknown thread subcommand: ${subcommand}.`, {
        usage: THREAD_USAGE,
      });
  }
}
