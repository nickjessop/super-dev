#!/usr/bin/env node
import { realpathSync } from "fs";
import { fileURLToPath } from "url";
import type { CliContext } from "./types.js";
import {
  CliError,
  emitCliError,
  emitResult,
  extractGlobalFlags,
} from "./cli/args.js";
import { runUpstream } from "./cli/upstream.js";
import { runSpec } from "./cli/spec.js";
import { runThread } from "./cli/thread.js";
import { runTodo } from "./cli/todo.js";
import { runInstall, runUninstall, runUpdate } from "./cli/update.js";

export const TOP_HELP = `super-dev — CLI-first workflow toolkit for AI coding agents

Usage:
  super-dev [--cwd <path>] [--json] <command> [subcommand] [options]

Commands:
  upstream    Selective upstream template merge workflow (status, categorize, diff, resolve, resolve-batch, verify, complete, abort)
  spec        Spec-driven development workflow (create, status, read, analyze, approve, task-complete)
  thread      Search and read local Zed conversation history (list, active, search, read)
  todo        Manage persistent task lists (read, create, update, check, uncheck, add, remove, write, clear)
  install     Link ~/.local/bin/super-dev, sync skills, optionally update AGENTS.md, and verify PATH
  uninstall   Remove super-dev CLI, skill symlinks, and managed AGENTS.md snippet
  update      Sync skills, pull latest, rebuild, refresh managed AGENTS.md snippet, and verify PATH

Global options:
  --cwd <path>   Project root directory (defaults to current working directory)
  --json         Emit structured JSON to stdout (routes live logs/progress to stderr)
  -h, --help     Show help for any command or subcommand

Examples:
  super-dev upstream status --verbose
  super-dev spec status
  super-dev thread search "rate limit" --count 50
  super-dev todo create --goal "Ship CLI" --done "Design" --task "Implement"
  super-dev install
  super-dev update
`;

const TOP_USAGE =
  "super-dev [--cwd <path>] [--json] <upstream|spec|thread|todo|install|uninstall|update> [subcommand] [options]";

export async function runCli(rawArgv: string[]): Promise<number> {
  // Pre-detect --json so even errors during global flag parsing honor --json.
  const preJson = rawArgv.includes("--json");

  try {
    const globals = extractGlobalFlags(rawArgv);
    const { cwd, json, help, rest } = globals;

    // Bare `super-dev` or `super-dev --help` -> print top-level help and exit 0.
    if (rest.length === 0) {
      process.stdout.write(TOP_HELP);
      return 0;
    }

    const [group, ...subArgv] = rest;
    const ctx: CliContext = {
      projectRoot: cwd,
      json,
    };

    let result;
    switch (group) {
      case "upstream":
        result = await runUpstream(subArgv, ctx, help);
        break;
      case "spec":
        result = await runSpec(subArgv, ctx, help);
        break;
      case "thread":
        result = await runThread(subArgv, ctx, help);
        break;
      case "todo":
        result = await runTodo(subArgv, ctx, help);
        break;
      case "install":
        result = await runInstall(subArgv, ctx, help);
        break;
      case "uninstall":
        result = await runUninstall(subArgv, ctx, help);
        break;
      case "update":
        result = await runUpdate(subArgv, ctx, help);
        break;
      default:
        throw new CliError(`Unknown command: ${group}.`, { usage: TOP_USAGE });
    }

    if (result === null) {
      return 0;
    }

    return emitResult(result, json);
  } catch (err: unknown) {
    return emitCliError(err, preJson);
  }
}

function isMainModule(): boolean {
  try {
    if (!process.argv[1]) return false;
    return (
      realpathSync(fileURLToPath(import.meta.url)) ===
      realpathSync(process.argv[1])
    );
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runCli(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
