import {
  CliError,
  parseSubcommandArgs,
  rejectExtraPositionals,
  requirePositional,
} from "./args.js";
import {
  specAnalyze,
  specApprove,
  specCreate,
  specRead,
  specStatus,
  specTaskComplete,
} from "../lib/spec-tools.js";
import type { CliContext, CommandResult } from "../types.js";

const SPEC_USAGE =
  "super-dev spec <create|status|read|analyze|approve|task-complete> [options]";

const CREATE_USAGE =
  "super-dev spec create <name> --description <text> [--type <feature|bugfix>] [--no-auto-commit]";
const STATUS_USAGE = "super-dev spec status [name]";
const READ_USAGE = "super-dev spec read <name> <requirements|design|tasks>";
const ANALYZE_USAGE = "super-dev spec analyze <name>";
const APPROVE_USAGE = "super-dev spec approve <name> <requirements|design|tasks>";
const TASK_COMPLETE_USAGE = "super-dev spec task-complete <name> <taskId>";

const SPEC_NAME_RE = /^[a-z0-9-]+$/;

type SpecDoc = "requirements" | "design" | "tasks";

export const SPEC_HELP = `Manage spec-driven development workflows in .specs/.

Usage:
  ${SPEC_USAGE}

Subcommands:
  create <name>                               Scaffold a new spec
  status [name]                               List specs or inspect one spec's status
  read <name> <requirements|design|tasks>     Read a spec document
  analyze <name>                              Return requirements with the analysis rubric
  approve <name> <requirements|design|tasks>  Validate and approve the current phase
  task-complete <name> <taskId>               Mark a task complete in tasks.md

Examples:
  super-dev spec create user-auth --description "OAuth2 login flow"
  super-dev spec status user-auth
  super-dev spec read user-auth requirements
  super-dev spec analyze user-auth
  super-dev spec approve user-auth requirements
  super-dev spec task-complete user-auth 1.1
`;

const SUBCOMMAND_HELP = {
  create: `Scaffold a new feature or bugfix spec in .specs/<name>/.

Usage:
  ${CREATE_USAGE}

Arguments:
  <name>                   Spec slug (lowercase letters, numbers, and hyphens only)

Options:
  --description <text>     One-line summary of the spec (required)
  --type <feature|bugfix>  Spec template type (default: feature)
  --no-auto-commit         Disable automatic git commits when parent tasks complete

Example:
  super-dev spec create user-auth --description "Add OAuth2 login" --type feature
`,
  status: `List all specs or show detailed status for a single spec.

Usage:
  ${STATUS_USAGE}

Arguments:
  [name]                   Optional spec name; omit to list all specs

Options:
  (none)

Example:
  super-dev spec status user-auth
`,
  read: `Read a spec document (requirements.md, design.md, or tasks.md).

Usage:
  ${READ_USAGE}

Arguments:
  <name>                   Spec name
  <file>                   Document to read: requirements, design, or tasks

Options:
  (none)

Example:
  super-dev spec read user-auth design
`,
  analyze: `Return a spec's requirements.md alongside the requirements analysis rubric.

Usage:
  ${ANALYZE_USAGE}

Arguments:
  <name>                   Spec name

Options:
  (none)

Example:
  super-dev spec analyze user-auth
`,
  approve: `Validate and approve the current phase, advancing the spec to the next phase.

Usage:
  ${APPROVE_USAGE}

Arguments:
  <name>                   Spec name
  <phase>                  Phase to approve: requirements, design, or tasks

Options:
  (none)

Example:
  super-dev spec approve user-auth requirements
`,
  "task-complete": `Mark a task complete in tasks.md (and auto-commit parent tasks if enabled).

Usage:
  ${TASK_COMPLETE_USAGE}

Arguments:
  <name>                   Spec name
  <taskId>                 Task ID to mark complete (e.g. 1 or 1.2)

Options:
  (none)

Example:
  super-dev spec task-complete user-auth 1.2
`,
} as const;

function parseSpecDoc(value: string, label: string, usage: string): SpecDoc {
  if (value === "requirements" || value === "design" || value === "tasks") {
    return value;
  }
  throw new CliError(
    `Invalid ${label} '${value}'. Expected one of: requirements, design, tasks.`,
    { usage },
  );
}

export async function runSpec(
  argv: string[],
  ctx: CliContext,
  help: boolean,
): Promise<CommandResult | null> {
  const [subcommand, ...rest] = argv;

  if (!subcommand) {
    if (help) {
      process.stdout.write(SPEC_HELP);
      return null;
    }
    throw new CliError("Missing subcommand for spec.", { usage: SPEC_USAGE });
  }

  switch (subcommand) {
    case "create": {
      if (help) {
        process.stdout.write(SUBCOMMAND_HELP.create);
        return null;
      }
      const { values, positionals } = parseSubcommandArgs(
        rest,
        {
          description: { type: "string" },
          type: { type: "string" },
          "no-auto-commit": { type: "boolean" },
        },
        CREATE_USAGE,
        true,
      );
      const name = requirePositional(positionals, 0, "name", CREATE_USAGE);
      rejectExtraPositionals(positionals, 1, CREATE_USAGE);

      if (!SPEC_NAME_RE.test(name)) {
        throw new CliError(
          `Invalid spec name '${name}': use lowercase letters, numbers, and hyphens only.`,
          { usage: CREATE_USAGE },
        );
      }

      const rawDescription = values.description;
      if (typeof rawDescription !== "string" || !rawDescription.trim()) {
        throw new CliError("Missing or empty required option: --description.", {
          usage: CREATE_USAGE,
        });
      }

      const rawType = values.type;
      let specType: "feature" | "bugfix" | undefined;
      if (rawType !== undefined) {
        if (rawType !== "feature" && rawType !== "bugfix") {
          throw new CliError(
            `Invalid --type '${String(rawType)}'. Expected 'feature' or 'bugfix'.`,
            { usage: CREATE_USAGE },
          );
        }
        specType = rawType;
      }

      const autoCommit = values["no-auto-commit"] === true ? false : undefined;

      return specCreate(
        {
          name,
          description: rawDescription.trim(),
          autoCommit,
          specType,
        },
        { projectRoot: ctx.projectRoot },
      );
    }

    case "status": {
      if (help) {
        process.stdout.write(SUBCOMMAND_HELP.status);
        return null;
      }
      const { positionals } = parseSubcommandArgs(rest, {}, STATUS_USAGE, true);
      rejectExtraPositionals(positionals, 1, STATUS_USAGE);
      return specStatus(
        { name: positionals[0] },
        { projectRoot: ctx.projectRoot },
      );
    }

    case "read": {
      if (help) {
        process.stdout.write(SUBCOMMAND_HELP.read);
        return null;
      }
      const { positionals } = parseSubcommandArgs(rest, {}, READ_USAGE, true);
      const name = requirePositional(positionals, 0, "name", READ_USAGE);
      const rawFile = requirePositional(
        positionals,
        1,
        "requirements|design|tasks",
        READ_USAGE,
      );
      rejectExtraPositionals(positionals, 2, READ_USAGE);
      const file = parseSpecDoc(rawFile, "file", READ_USAGE);
      return specRead({ name, file }, { projectRoot: ctx.projectRoot });
    }

    case "analyze": {
      if (help) {
        process.stdout.write(SUBCOMMAND_HELP.analyze);
        return null;
      }
      const { positionals } = parseSubcommandArgs(
        rest,
        {},
        ANALYZE_USAGE,
        true,
      );
      const name = requirePositional(positionals, 0, "name", ANALYZE_USAGE);
      rejectExtraPositionals(positionals, 1, ANALYZE_USAGE);
      return specAnalyze({ name }, { projectRoot: ctx.projectRoot });
    }

    case "approve": {
      if (help) {
        process.stdout.write(SUBCOMMAND_HELP.approve);
        return null;
      }
      const { positionals } = parseSubcommandArgs(
        rest,
        {},
        APPROVE_USAGE,
        true,
      );
      const name = requirePositional(positionals, 0, "name", APPROVE_USAGE);
      const rawPhase = requirePositional(
        positionals,
        1,
        "requirements|design|tasks",
        APPROVE_USAGE,
      );
      rejectExtraPositionals(positionals, 2, APPROVE_USAGE);
      const phase = parseSpecDoc(rawPhase, "phase", APPROVE_USAGE);
      return specApprove({ name, phase }, { projectRoot: ctx.projectRoot });
    }

    case "task-complete": {
      if (help) {
        process.stdout.write(SUBCOMMAND_HELP["task-complete"]);
        return null;
      }
      const { positionals } = parseSubcommandArgs(
        rest,
        {},
        TASK_COMPLETE_USAGE,
        true,
      );
      const name = requirePositional(
        positionals,
        0,
        "name",
        TASK_COMPLETE_USAGE,
      );
      const taskId = requirePositional(
        positionals,
        1,
        "taskId",
        TASK_COMPLETE_USAGE,
      );
      rejectExtraPositionals(positionals, 2, TASK_COMPLETE_USAGE);
      return specTaskComplete(
        { name, taskId },
        { projectRoot: ctx.projectRoot },
      );
    }

    default:
      throw new CliError(`Unknown spec subcommand: ${subcommand}.`, {
        usage: SPEC_USAGE,
      });
  }
}
