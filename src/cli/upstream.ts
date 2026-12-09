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
  upstreamTempAdd,
  upstreamTempList,
  upstreamTempRemove,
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
  "super-dev upstream <status|categorize|diff|resolve|resolve-batch|verify|complete|abort|temp> [options]";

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
  temp            Track temporary local fixes to upstream code (add, list, remove)

Examples:
  super-dev upstream status --remote-url https://github.com/org/repo.git
  super-dev upstream status --start-merge
  super-dev upstream categorize --diff-stats
  super-dev upstream resolve-batch --strategy theirs
  super-dev upstream verify
  super-dev upstream complete --merge-to main
  super-dev upstream temp add fix-null-deref --reason "Crash on empty input" --commit abc1234 --test-command "npm test -- null-deref"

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
  | "abort"
  | "temp";

const USAGE: Record<UpstreamSubcommand, string> = {
  status:
    "super-dev upstream status [--remote <name>] [--branch <name>] [--remote-url <url>] [--base <commit>] [--verbose] [--start-merge] [--merge-branch <name>] [--verify-temp]",
  categorize: "super-dev upstream categorize [--diff-stats]",
  diff: "super-dev upstream diff <file> [--context <lines>]",
  resolve:
    "super-dev upstream resolve <file> --strategy <ours|theirs|manual> [--stdin | --content-file <path>]",
  "resolve-batch":
    "super-dev upstream resolve-batch --strategy <ours|theirs> [--category <name> | --file <path>...]",
  verify:
    "super-dev upstream verify [--command <cmd>...] [--deps-installed] [--fix] [--verify-temp]",
  complete:
    "super-dev upstream complete [--message <msg>] [--merge-to <branch>] [--no-cleanup] [--approve-artifact <path>...]",
  abort: "super-dev upstream abort",
  temp: "super-dev upstream temp <add|list|remove> [options]",
};

type TempAction = "add" | "list" | "remove";

const TEMP_USAGE: Record<TempAction, string> = {
  add: "super-dev upstream temp add <id> --reason <text> --commit <sha> [--commit <sha>...] [--upstream-commit <sha>] [--pr <number>] [--issue <ref>] [--version <v>] [--note <text>] [--test-command <cmd>]",
  list: "super-dev upstream temp list",
  remove: "super-dev upstream temp remove <id>",
};

const TEMP_HELP: Record<TempAction, string> = {
  add: `Usage: ${TEMP_USAGE.add}

Register a temporary local fix to upstream code. Only the config registry is
written; source files are never modified.

Options:
  --reason <text>           Required: why the fix exists
  --commit <sha>            Required: commit containing the fix (repeatable)
  --upstream-commit <sha>   Upstream commit expected to contain the real fix
  --pr <number>             Upstream pull request expected to contain the real fix
  --issue <ref>             Upstream issue reference
  --version <v>             Upstream version expected to contain the real fix
  --note <text>             Free-text removal condition
  --test-command <cmd>      Strongly recommended: regression test that reproduces
                            the bug (exit 0 = bug absent). It runs in a throwaway
                            git worktree with the fix reverted, so the CLI can tell
                            whether the fix is still needed.

Example:
  super-dev upstream temp add fix-null-deref --reason "Crash on empty input" --commit abc1234 --pr 123 --test-command "npm test -- null-deref"
`,
  list: `Usage: ${TEMP_USAGE.list}

List registered temporary fixes with the files derived from their commits.

Example:
  super-dev upstream temp list
`,
  remove: `Usage: ${TEMP_USAGE.remove}

Remove a temporary fix from the registry. The code in its commits is NOT reverted.

Example:
  super-dev upstream temp remove fix-null-deref
`,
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
  --verify-temp           Run each temporary fix's --test-command in a throwaway git worktree with the fix reverted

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
  --verify-temp           Run each temporary fix's --test-command in a throwaway git worktree with the fix reverted
                          (always on when the upstream config sets "verifyTempFixes": true)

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
  temp: `Usage: ${USAGE.temp}

Track temporary local fixes to upstream code that may become obsolete when
upstream lands its own fix. Tracking is registry-only (the upstream config);
nothing is written into source files.

Actions:
  add <id>        Register a fix by its commit SHA(s); --test-command strongly recommended
  list            List registered fixes with files derived from their commits
  remove <id>     Remove a registry entry (does not revert the code)

Example:
  super-dev upstream temp add fix-null-deref --reason "Crash on empty input" --commit abc1234 --test-command "npm test -- null-deref"

Run 'super-dev upstream temp <action> --help' for action options.
`,
};

function isTempAction(value: string | undefined): value is TempAction {
  return value !== undefined && Object.prototype.hasOwnProperty.call(TEMP_HELP, value);
}

function optionalString(
  raw: string | boolean | (string | boolean)[] | undefined,
): string | undefined {
  return typeof raw === "string" ? raw : undefined;
}

async function runUpstreamTemp(
  argv: string[],
  ctx: CliContext,
  help: boolean,
): Promise<CommandResult | null> {
  const action = argv[0];
  if (help) {
    process.stdout.write(isTempAction(action) ? TEMP_HELP[action] : SUBCOMMAND_HELP.temp);
    return null;
  }
  if (!action) {
    throw new CliError("Missing action for upstream temp.", { usage: USAGE.temp });
  }
  if (!isTempAction(action)) {
    throw new CliError(`Unknown upstream temp action: ${action}.`, { usage: USAGE.temp });
  }

  const rest = argv.slice(1);
  const usage = TEMP_USAGE[action];

  switch (action) {
    case "add": {
      const { values, positionals } = parseSubcommandArgs(
        rest,
        {
          reason: { type: "string" },
          commit: { type: "string", multiple: true },
          "upstream-commit": { type: "string" },
          pr: { type: "string" },
          issue: { type: "string" },
          version: { type: "string" },
          note: { type: "string" },
          "test-command": { type: "string" },
        },
        usage,
      );
      const id = requirePositional(positionals, 0, "id", usage);
      rejectExtraPositionals(positionals, 1, usage);

      const reason = optionalString(values.reason);
      if (reason === undefined || reason.trim() === "") {
        throw new CliError("Missing required option: --reason <text>.", { usage });
      }
      const commits = stringList(values.commit);
      if (commits.length === 0) {
        throw new CliError("Missing required option: --commit <sha>.", { usage });
      }
      const pr = parseIntFlag(values.pr, "--pr", usage, { min: 1 });

      return upstreamTempAdd(
        {
          id,
          reason,
          commits,
          upstream_commit: optionalString(values["upstream-commit"]),
          pr,
          issue: optionalString(values.issue),
          version: optionalString(values.version),
          note: optionalString(values.note),
          test_command: optionalString(values["test-command"]),
        },
        { projectRoot: ctx.projectRoot },
      );
    }

    case "list": {
      const { positionals } = parseSubcommandArgs(rest, {}, usage);
      rejectExtraPositionals(positionals, 0, usage);
      return upstreamTempList({}, { projectRoot: ctx.projectRoot });
    }

    case "remove": {
      const { positionals } = parseSubcommandArgs(rest, {}, usage);
      const id = requirePositional(positionals, 0, "id", usage);
      rejectExtraPositionals(positionals, 1, usage);
      return upstreamTempRemove({ id }, { projectRoot: ctx.projectRoot });
    }
  }
}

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
  if (subcommand === "temp") {
    return runUpstreamTemp(argv.slice(1), ctx, help);
  }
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
          "verify-temp": { type: "boolean" },
        },
        usage,
      );
      rejectExtraPositionals(positionals, 0, usage);

      const startMerge = values["start-merge"] === true;
      const verifyTemp = values["verify-temp"] === true;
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
          verify_temp: verifyTemp ? true : undefined,
        },
        {
          projectRoot: ctx.projectRoot,
          stream: startMerge || verifyTemp ? resolveGateStream(ctx) : undefined,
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
          "verify-temp": { type: "boolean" },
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
          verify_temp: values["verify-temp"] === true ? true : undefined,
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
