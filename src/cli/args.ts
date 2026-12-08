import { existsSync, statSync } from "fs";
import { resolve } from "path";
import { parseArgs, type ParseArgsConfig } from "util";
import type { CommandResult } from "../types.js";

export class CliError extends Error {
  readonly code: string;
  readonly exitCode: number;
  readonly usage?: string;

  constructor(
    message: string,
    options?: { code?: string; exitCode?: number; usage?: string },
  ) {
    super(message);
    this.name = "CliError";
    this.code = options?.code ?? "INVALID_ARGS";
    this.exitCode = options?.exitCode ?? 2;
    this.usage = options?.usage;
  }
}

export interface GlobalFlags {
  cwd: string;
  cwdExplicit: boolean;
  json: boolean;
  help: boolean;
  rest: string[];
}

const TOP_USAGE = "super-dev [--cwd <path>] [--json] <upstream|spec|thread|todo|install|uninstall|update> [subcommand] [options]";

/**
 * Extract global flags (--cwd, --json, -h/--help) from anywhere before `--`
 * so agents can place them either before or after the subcommand.
 */
export function extractGlobalFlags(rawArgv: string[]): GlobalFlags {
  let cwdRaw: string | undefined;
  let json = false;
  let help = false;
  const rest: string[] = [];

  for (let i = 0; i < rawArgv.length; i++) {
    const arg = rawArgv[i];
    if (arg === "--") {
      rest.push(...rawArgv.slice(i));
      break;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }
    if (arg === "-h" || arg === "--help") {
      help = true;
      continue;
    }
    if (arg === "--cwd") {
      const next = rawArgv[i + 1];
      if (!next || next === "--") {
        throw new CliError("Missing value for --cwd.", {
          usage: TOP_USAGE,
        });
      }
      cwdRaw = next;
      i++;
      continue;
    }
    if (arg.startsWith("--cwd=")) {
      const val = arg.slice("--cwd=".length);
      if (!val) {
        throw new CliError("Missing value for --cwd.", {
          usage: TOP_USAGE,
        });
      }
      cwdRaw = val;
      continue;
    }
    rest.push(arg);
  }

  let cwd = process.cwd();
  if (cwdRaw !== undefined) {
    const resolved = resolve(cwdRaw);
    if (!existsSync(resolved)) {
      throw new CliError(`Directory does not exist for --cwd: ${cwdRaw}`, {
        usage: TOP_USAGE,
      });
    }
    let isDir = false;
    try {
      isDir = statSync(resolved).isDirectory();
    } catch {
      isDir = false;
    }
    if (!isDir) {
      throw new CliError(`Path is not a directory for --cwd: ${cwdRaw}`, {
        usage: TOP_USAGE,
      });
    }
    cwd = resolved;
  }

  return {
    cwd,
    cwdExplicit: cwdRaw !== undefined,
    json,
    help,
    rest,
  };
}

export type SubcommandOptions = NonNullable<ParseArgsConfig["options"]>;

export interface ParsedSubcommand {
  values: Record<string, string | boolean | (string | boolean)[] | undefined>;
  positionals: string[];
  tokens: NonNullable<ReturnType<typeof parseArgs>["tokens"]>;
}

/**
 * Wrap Node's built-in `util.parseArgs` with strict validation and crisp CliError formatting.
 */
export function parseSubcommandArgs(
  args: string[],
  options: SubcommandOptions,
  usage: string,
  allowPositionals = true,
): ParsedSubcommand {
  try {
    const parsed = parseArgs({
      args,
      options,
      strict: true,
      allowPositionals,
      tokens: true,
    });
    return {
      values: parsed.values as Record<
        string,
        string | boolean | (string | boolean)[] | undefined
      >,
      positionals: parsed.positionals,
      tokens: parsed.tokens ?? [],
    };
  } catch (e: unknown) {
    const msg = e instanceof Error ? e.message : String(e);
    throw new CliError(msg, { usage });
  }
}

export function requirePositional(
  positionals: string[],
  index: number,
  name: string,
  usage: string,
): string {
  const val = positionals[index];
  if (!val) {
    throw new CliError(`Missing required argument: <${name}>.`, { usage });
  }
  return val;
}

export function rejectExtraPositionals(
  positionals: string[],
  maxCount: number,
  usage: string,
): void {
  if (positionals.length > maxCount) {
    throw new CliError(
      `Unexpected positional argument: ${positionals[maxCount]}.`,
      { usage },
    );
  }
}

export function parseIntFlag(
  raw: string | boolean | (string | boolean)[] | undefined,
  flagName: string,
  usage: string,
  bounds?: { min?: number; max?: number },
): number | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== "string" || !/^-?\d+$/.test(raw.trim())) {
    throw new CliError(`Invalid integer for ${flagName}: ${String(raw)}.`, {
      usage,
    });
  }
  const n = Number.parseInt(raw.trim(), 10);
  if (bounds?.min !== undefined && n < bounds.min) {
    throw new CliError(
      `Value for ${flagName} must be >= ${bounds.min} (got ${n}).`,
      { usage },
    );
  }
  if (bounds?.max !== undefined && n > bounds.max) {
    throw new CliError(
      `Value for ${flagName} must be <= ${bounds.max} (got ${n}).`,
      { usage },
    );
  }
  return n;
}

export function stringList(
  raw: string | boolean | (string | boolean)[] | undefined,
): string[] {
  if (raw === undefined) return [];
  if (Array.isArray(raw)) return raw.filter((v): v is string => typeof v === "string");
  return typeof raw === "string" ? [raw] : [];
}

export function readStdin(): Promise<string> {
  return new Promise((resolvePromise, reject) => {
    const chunks: Buffer[] = [];
    process.stdin.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    process.stdin.on("end", () => {
      resolvePromise(Buffer.concat(chunks).toString("utf-8"));
    });
    process.stdin.on("error", reject);
  });
}

export function emitResult(result: CommandResult, json: boolean): number {
  const exitCode = result.exitCode ?? (result.ok ? 0 : 1);

  if (json) {
    if (result.ok) {
      const payload = result.data
        ? { ok: true, ...result.data }
        : { ok: true, message: result.text };
      process.stdout.write(JSON.stringify(payload) + "\n");
    } else {
      const payload: Record<string, unknown> = {
        ok: false,
        code: result.errorCode ?? "ERROR",
        error: result.text,
      };
      if (result.data) {
        Object.assign(payload, result.data);
      }
      process.stdout.write(JSON.stringify(payload) + "\n");
    }
    return exitCode;
  }

  if (result.text) {
    const out = result.ok ? process.stdout : process.stderr;
    out.write(result.text.endsWith("\n") ? result.text : result.text + "\n");
  }
  return exitCode;
}

export function emitCliError(error: unknown, json: boolean): number {
  if (error instanceof CliError) {
    if (json) {
      const payload: Record<string, unknown> = {
        ok: false,
        code: error.code,
        error: error.message,
      };
      if (error.usage) payload.usage = error.usage;
      process.stdout.write(JSON.stringify(payload) + "\n");
    } else {
      process.stderr.write(`Error: ${error.message}\n`);
      if (error.usage) {
        process.stderr.write(`\nUsage: ${error.usage}\n`);
      }
    }
    return error.exitCode;
  }

  const msg = error instanceof Error ? error.message : String(error);
  if (json) {
    process.stdout.write(
      JSON.stringify({ ok: false, code: "INTERNAL_ERROR", error: msg }) + "\n",
    );
  } else {
    process.stderr.write(`Error: ${msg}\n`);
  }
  return 1;
}
