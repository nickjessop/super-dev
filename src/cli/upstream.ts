import { existsSync, readFileSync } from "fs";
import { resolve } from "path";
import {
  upstreamAbort,
  upstreamCategorize,
  upstreamComplete,
  upstreamDiff,
  upstreamResolve,
  upstreamResolveBatch,
  upstreamStatus,
  upstreamVerify,
} from "../lib/upstream-tools.js";
import {
  cmdErr,
  type CliContext,
  type CommandResult,
  type GateStream,
} from "../types.js";
import {
  CliError,
  parseIntFlag,
  parseSubcommandArgs,
  readStdin,
  rejectExtraPositionals,
  requirePositional,
  stringList,
} from "./args.js";

const UPSTREAM_USAGE =
  "super-dev upstream <status|categorize|diff|resolve|resolve-batch|verify|complete|abort> [options]";

export const UPSTREAM_HELP = `Usage: ${UPSTREAM_USAGE}

Manage upstream fork synchronization and conflict resolution.

Subcommands:
  status          Check upstream status, initialize config, or start a merge
  categorize      Group changed files by category, conflict status, and policy
  diff <file>     Show conflict markers or upstream diff for a single file
  resolve <file>  Resolve a file using ours, theirs, or manual strategy
  resolve-batch   Apply ours or theirs to multiple files by policy, category, or list
  verify          Run verification gates and list diff artifacts
  complete        Commit the merge and optionally merge into a target branch
  abort           Abort an in-progress merge and clean up merge state

Examples:
  super-dev upstream status --remote-url https://github.com/org/repo.git
  super-dev upstream status --start-merge
  super-dev upstream categorize --diff-stats
  super-dev upstream resolve-batch --strategy theirs
  super-dev upstream verify
  super-dev upstream complete --merge-to main

Run 'super-dev upstream <subcommand> --help' for subcommand options.
`;

type UpstreamSubcommand =
  | "status"
  | "categorize"
  | "diff"
  | "resolve"
  | "resolve-batch"
  | "verify"
  | "complete"
  | "abort";

const USAGE: Record<UpstreamSubcommand, string> = {
  status:
    "super-dev upstream status [--remote <name>] [--branch <name>] [--remote-url <url>] [--base <commit>] [--verbose] [--start-merge] [--merge-branch <name>]",
  categorize: "super-dev upstream categorize [--diff-stats]",
  diff: "super-dev upstream diff <file> [--context <lines>]",
  resolve:
    "super-dev upstream resolve <file> --strategy <ours|theirs|manual> [--stdin | --content-file <path>]",
  "resolve-batch":
    "super-dev upstream resolve-batch --strategy <ours|theirs> [--category <name> | --file <path>...]",
  verify:
    "super-dev upstream verify [--command <cmd>...] [--deps-installed] [--fix]",
  complete:
    "super-dev upstream complete [--message <msg>] [--merge-to <branch>] [--no-cleanup] [--approve-artifact <path>...]",
  abort: "super-dev upstream abort",
};

const SUBCOMMAND_HELP: Record<UpstreamSubcommand, string> = {
  status: `Usage: ${USAGE.status}

Check how many commits behind upstream you are, initialize upstream config, or start a merge.

Options:
  --remote <name>         Git remote name (default: upstream)
  --branch <name>         Upstream branch to track (default: main)
  --remote-url <url>      Initialize upstream config and add the git remote if missing
  --base <commit>         Override last-synced upstream commit (for rewritten history)
  --verbose               Show additional details
  --start-merge           Run baseline gates and start merging upstream
  --merge-branch <name>   Branch to merge on (default: new upstream-merge-<timestamp>)

Example:
  super-dev upstream status --start-merge --merge-branch sync/upstream
`,
  categorize: `Usage: ${USAGE.categorize}

List all changed files grouped by category with conflict status and applicable path policies.

Options:
  --diff-stats            Include line addition/deletion counts per file

Example:
  super-dev upstream categorize --diff-stats
`,
  diff: `Usage: ${USAGE.diff}

Show conflict markers for a conflicted file, or upstream changes since the merge base.

Options:
  --context <lines>       Number of context lines (>= 0, default: 5)

Example:
  super-dev upstream diff src/app.ts --context 10
`,
  resolve: `Usage: ${USAGE.resolve}

Resolve a single file using ours, theirs, or manual strategy.

Options:
  --strategy <mode>       Required: ours, theirs, or manual
  --stdin                 Read manual file content from stdin (manual strategy only)
  --content-file <path>   Read manual file content from a file (manual strategy only)

When --strategy manual is used without --stdin or --content-file, stages the file as-is on disk.

Example:
  super-dev upstream resolve package.json --strategy manual --content-file /tmp/package.json
`,
  "resolve-batch": `Usage: ${USAGE["resolve-batch"]}

Apply ours or theirs to multiple files at once by path policy, category, or explicit file list.
With neither --category nor --file, resolves all changed files whose path policy matches --strategy.

Options:
  --strategy <mode>       Required: ours or theirs
  --category <name>       Resolve unresolved conflicts in this category
  --file <path>           Specific file to resolve (repeatable; mutually exclusive with --category)

Example:
  super-dev upstream resolve-batch --strategy theirs --category dependencies
`,
  verify: `Usage: ${USAGE.verify}

Run verification gates to validate the merge result and list diff artifacts.

Options:
  --command <cmd>         Verification command to run (repeatable; overrides config)
  --deps-installed        Indicate dependencies have already been installed
  --fix                   Append ' -- --fix' to lint commands

Example:
  super-dev upstream verify --command "npm run typecheck" --command "npm test"
`,
  complete: `Usage: ${USAGE.complete}

Commit the merge on the merge branch and optionally merge into another branch.

Options:
  --message <msg>             Custom merge commit message
  --merge-to <branch>         Target branch to merge the result into afterwards
  --no-cleanup                Keep the merge branch after merging into --merge-to
  --approve-artifact <path>   Approve a diff artifact path (repeatable)

Example:
  super-dev upstream complete --merge-to main --approve-artifact test-results/home-diff.png
`,
  abort: `Usage: ${USAGE.abort}

Abort the in-progress merge, return to the previous branch, and clean up merge state.

Example:
  super-dev upstream abort
`,
};

function resolveGateStream(ctx: CliContext): GateStream {
  return (
    ctx.stream ??
    (ctx.json
      ? { stdout: process.stderr, stderr: process.stderr }
      : { stdout: process.stdout, stderr: process.stderr })
  );
}

export async function runUpstream(
  argv: string[],
  ctx: CliContext,
  help: boolean,
): Promise<CommandResult | null> {
  const sub = argv[0];

  if (!sub) {
    if (help) {
      process.stdout.write(UPSTREAM_HELP);
      return null;
    }
    throw new CliError("Missing subcommand for upstream.", {
      usage: UPSTREAM_USAGE,
    });
  }

  if (!Object.prototype.hasOwnProperty.call(SUBCOMMAND_HELP, sub)) {
    throw new CliError(`Unknown upstream subcommand: ${sub}.`, {
      usage: UPSTREAM_USAGE,
    });
  }

  const subcommand = sub as UpstreamSubcommand;
  if (help) {
    process.stdout.write(SUBCOMMAND_HELP[subcommand]);
    return null;
  }

  const rest = argv.slice(1);
  const usage = USAGE[subcommand];

  switch (subcommand) {
    case "status": {
      const { values, positionals } = parseSubcommandArgs(
        rest,
        {
          remote: { type: "string" },
          branch: { type: "string" },
          "remote-url": { type: "string" },
          base: { type: "string" },
          verbose: { type: "boolean" },
          "start-merge": { type: "boolean" },
          "merge-branch": { type: "string" },
        },
        usage,
      );
      rejectExtraPositionals(positionals, 0, usage);

      const startMerge = values["start-merge"] === true;
      return upstreamStatus(
        {
          remote: typeof values.remote === "string" ? values.remote : undefined,
          branch: typeof values.branch === "string" ? values.branch : undefined,
          remote_url:
            typeof values["remote-url"] === "string"
              ? values["remote-url"]
              : undefined,
          base: typeof values.base === "string" ? values.base : undefined,
          verbose: values.verbose === true ? true : undefined,
          start_merge: startMerge ? true : undefined,
          merge_branch:
            typeof values["merge-branch"] === "string"
              ? values["merge-branch"]
              : undefined,
        },
        {
          projectRoot: ctx.projectRoot,
          stream: startMerge ? resolveGateStream(ctx) : undefined,
        },
      );
    }

    case "categorize": {
      const { values, positionals } = parseSubcommandArgs(
        rest,
        {
          "diff-stats": { type: "boolean" },
        },
        usage,
      );
      rejectExtraPositionals(positionals, 0, usage);

      return upstreamCategorize(
        { include_diff_stats: values["diff-stats"] === true },
        { projectRoot: ctx.projectRoot },
      );
    }

    case "diff": {
      const { values, positionals } = parseSubcommandArgs(
        rest,
        {
          context: { type: "string" },
        },
        usage,
      );
      const file = requirePositional(positionals, 0, "file", usage);
      rejectExtraPositionals(positionals, 1, usage);

      const contextLines = parseIntFlag(values.context, "--context", usage, {
        min: 0,
      });

      return upstreamDiff(
        { file, context_lines: contextLines },
        { projectRoot: ctx.projectRoot },
      );
    }

    case "resolve": {
      const { values, positionals } = parseSubcommandArgs(
        rest,
        {
          strategy: { type: "string" },
          stdin: { type: "boolean" },
          "content-file": { type: "string" },
        },
        usage,
      );
      const file = requirePositional(positionals, 0, "file", usage);
      rejectExtraPositionals(positionals, 1, usage);

      const rawStrategy = values.strategy;
      if (rawStrategy === undefined) {
        throw new CliError(
          "Missing required option: --strategy <ours|theirs|manual>.",
          { usage },
        );
      }
      if (
        rawStrategy !== "ours" &&
        rawStrategy !== "theirs" &&
        rawStrategy !== "manual"
      ) {
        throw new CliError(
          `Invalid value for --strategy: ${String(rawStrategy)}. Must be one of: ours, theirs, manual.`,
          { usage },
        );
      }
      const strategy: "ours" | "theirs" | "manual" = rawStrategy;

      const useStdin = values.stdin === true;
      const contentFile =
        typeof values["content-file"] === "string"
          ? values["content-file"]
          : undefined;

      if (contentFile !== undefined && contentFile.length === 0) {
        throw new CliError("Missing value for --content-file.", { usage });
      }
      if (useStdin && contentFile !== undefined) {
        throw new CliError("Cannot use both --stdin and --content-file.", {
          usage,
        });
      }
      if (strategy !== "manual" && (useStdin || contentFile !== undefined)) {
        throw new CliError(
          `--stdin and --content-file can only be used with --strategy manual (got --strategy ${strategy}).`,
          { usage },
        );
      }

      let manualContent: string | undefined;
      if (strategy === "manual") {
        if (useStdin) {
          manualContent = await readStdin();
        } else if (contentFile !== undefined) {
          const resolvedPath = resolve(ctx.projectRoot, contentFile);
          if (!existsSync(resolvedPath)) {
            return cmdErr(
              `Content file not found: ${contentFile}`,
              "FILE_NOT_FOUND",
              1,
            );
          }
          try {
            manualContent = readFileSync(resolvedPath, "utf-8");
          } catch (e: unknown) {
            return cmdErr(
              `Failed to read content file ${contentFile}: ${e instanceof Error ? e.message : String(e)}`,
              "FILE_READ_ERROR",
              1,
            );
          }
        }
      }

      return upstreamResolve(
        {
          file,
          strategy,
          manual_content: manualContent,
        },
        { projectRoot: ctx.projectRoot },
      );
    }

    case "resolve-batch": {
      const { values, positionals } = parseSubcommandArgs(
        rest,
        {
          strategy: { type: "string" },
          category: { type: "string" },
          file: { type: "string", multiple: true },
        },
        usage,
      );
      rejectExtraPositionals(positionals, 0, usage);

      const rawStrategy = values.strategy;
      if (rawStrategy === undefined) {
        throw new CliError(
          "Missing required option: --strategy <ours|theirs>.",
          { usage },
        );
      }
      if (rawStrategy !== "ours" && rawStrategy !== "theirs") {
        throw new CliError(
          `Invalid value for --strategy: ${String(rawStrategy)}. Must be one of: ours, theirs.`,
          { usage },
        );
      }
      const strategy: "ours" | "theirs" = rawStrategy;

      const category =
        typeof values.category === "string" ? values.category : undefined;
      const files = stringList(values.file);

      if (category !== undefined && files.length > 0) {
        throw new CliError("Cannot use both --category and --file.", { usage });
      }

      return upstreamResolveBatch(
        {
          strategy,
          category,
          files: files.length > 0 ? files : undefined,
        },
        { projectRoot: ctx.projectRoot },
      );
    }

    case "verify": {
      const { values, positionals } = parseSubcommandArgs(
        rest,
        {
          command: { type: "string", multiple: true },
          "deps-installed": { type: "boolean" },
          fix: { type: "boolean" },
        },
        usage,
      );
      rejectExtraPositionals(positionals, 0, usage);

      const commands = stringList(values.command);
      return upstreamVerify(
        {
          commands: commands.length > 0 ? commands : undefined,
          deps_installed: values["deps-installed"] === true ? true : undefined,
          fix: values.fix === true,
        },
        {
          projectRoot: ctx.projectRoot,
          stream: resolveGateStream(ctx),
        },
      );
    }

    case "complete": {
      const { values, positionals } = parseSubcommandArgs(
        rest,
        {
          message: { type: "string" },
          "merge-to": { type: "string" },
          "no-cleanup": { type: "boolean" },
          "approve-artifact": { type: "string", multiple: true },
        },
        usage,
      );
      rejectExtraPositionals(positionals, 0, usage);

      const noCleanup = values["no-cleanup"] === true;
      const approveArtifacts = stringList(values["approve-artifact"]);

      return upstreamComplete(
        {
          message:
            typeof values.message === "string" ? values.message : undefined,
          merge_to:
            typeof values["merge-to"] === "string"
              ? values["merge-to"]
              : undefined,
          cleanup: !noCleanup,
          approve_artifacts:
            approveArtifacts.length > 0 ? approveArtifacts : undefined,
        },
        { projectRoot: ctx.projectRoot },
      );
    }

    case "abort": {
      const { positionals } = parseSubcommandArgs(rest, {}, usage);
      rejectExtraPositionals(positionals, 0, usage);

      return upstreamAbort({}, { projectRoot: ctx.projectRoot });
    }
  }
}
