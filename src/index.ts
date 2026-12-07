#!/usr/bin/env node
import {
  McpServer,
  ResourceTemplate,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { existsSync, readFileSync, readdirSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import { z } from "zod";
import type { AppContext } from "./types.js";
import { createDeprecationWatch } from "./lib/deprecation-watch.js";
import { listAllRules, readRule } from "./lib/rules.js";
import {
  specTools,
  specAnalyze,
  specAnalyzeSchema,
  anySpecInPhase,
} from "./lib/spec-tools.js";
import { threadHistoryTools } from "./lib/thread-history.js";
import { ttsTools } from "./lib/tts-tools.js";
import { updateTools } from "./lib/update-tools.js";
import { upstreamTools } from "./lib/upstream-tools.js";
import { todoTools } from "./lib/todo-tools.js";
import { archTools, stopAllArchServers, registerExitHooks } from "./lib/arch-tools.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const promptsDir = join(__dirname, "..", "prompts");

// --- Feature groups (SUPER_DEV_DISABLE) ---
const disabledGroups = new Set(
  (process.env.SUPER_DEV_DISABLE || "")
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
);

const TOOL_GROUPS: Record<string, string> = {
  spec_create: "spec",
  spec_read: "spec",
  spec_status: "spec",
  spec_approve: "spec",
  spec_task_complete: "spec",
  spec_analyze: "spec",
  thread_active: "threads",
  thread_list: "threads",
  thread_read: "threads",
  thread_search: "threads",
  voice_mode: "voice",
  super_dev_update: "update",
  upstream_status: "upstream",
  upstream_categorize_changes: "upstream",
  upstream_resolve_file: "upstream",
  upstream_resolve_batch: "upstream",
  upstream_diff_file: "upstream",
  upstream_verify: "upstream",
  upstream_complete: "upstream",
  upstream_abort: "upstream",
  todo_write: "todo",
  todo_read: "todo",
  todo_clear: "todo",
  arch_view: "arch",
};

const PROMPT_GROUPS: Record<string, string> = {
  "spec-plan": "spec",
  "spec-execute": "spec",
  "toggle-voice-mode": "voice",
  "super-dev-update": "update",
  "upstream-merge": "upstream",
  "arch": "arch",
};

function isToolEnabled(toolName: string): boolean {
  const group = TOOL_GROUPS[toolName];
  return !group || !disabledGroups.has(group);
}

function isPromptEnabled(promptName: string): boolean {
  const group = PROMPT_GROUPS[promptName];
  return !group || !disabledGroups.has(group);
}

if (disabledGroups.size > 0) {
  process.stderr.write(
    `[super-dev] disabled feature groups: ${[...disabledGroups].join(", ")}\n`,
  );
}

const server = new McpServer({
  name: "super-dev",
  version: "0.2.0",
});

let _resolvedProjectRoot: string | null = null;

/**
 * Whether we've successfully resolved a "good" project root (env var or
 * single-root workspace). When false, resolveProjectRoot() will keep
 * retrying roots/list on every tool call.
 */
let _rootIsConfirmed = false;

/** Set when roots/list returns multiple roots without SUPER_DEV_PROJECT_ROOT. */
let _multiRootDetected: string[] | null = null;

function looksLikeProjectRoot(p: string): boolean {
  const markers = [
    ".git",
    "package.json",
    "Cargo.toml",
    "pyproject.toml",
    "go.mod",
    "Makefile",
    ".specs",
    ".rules",
  ];
  return markers.some((m) => existsSync(join(p, m)));
}

function isUselessCwd(p: string): boolean {
  return p === "/" || p === process.env.HOME;
}

async function resolveProjectRoot(): Promise<string> {
  // If we have a confirmed-good root, return immediately.
  if (_resolvedProjectRoot && _rootIsConfirmed) return _resolvedProjectRoot;

  // 1. Env var — always trusted.
  if (process.env.SUPER_DEV_PROJECT_ROOT) {
    _resolvedProjectRoot = process.env.SUPER_DEV_PROJECT_ROOT;
    _rootIsConfirmed = true;
    return _resolvedProjectRoot;
  }

  // 2. MCP roots/list — retry on every call until it succeeds, because
  //    the client may not be ready on the first attempt.
  let rootsListFailed = false;
  try {
    const result = await server.server.listRoots();
    if (result?.roots?.length > 0) {
      const roots = result.roots
        .map((r: { uri: string }) => {
          try {
            return fileURLToPath(r.uri);
          } catch {
            return null;
          }
        })
        .filter((p: string | null): p is string => p !== null && existsSync(p));

      if (roots.length === 1) {
        const prev = _resolvedProjectRoot;
        _resolvedProjectRoot = roots[0];
        _rootIsConfirmed = true;
        if (prev && prev !== roots[0]) {
          process.stderr.write(
            `[super-dev] project root updated: ${prev} → ${roots[0]} (roots/list now available)\n`,
          );
        } else {
          process.stderr.write(
            `[super-dev] project root resolved via MCP roots/list: ${roots[0]}\n`,
          );
        }
        return _resolvedProjectRoot;
      }

      if (roots.length > 1) {
        // Multiple roots — record ambiguity so ensureProjectRoot() can block.
        _multiRootDetected = roots;
        const picked = roots[0];
        _resolvedProjectRoot = picked;
        // _rootIsConfirmed stays false — we'll re-check next call
        process.stderr.write(
          `[super-dev] multiple workspace roots detected: ${roots.join(", ")}\n` +
            `  Set SUPER_DEV_PROJECT_ROOT in your MCP server config (e.g. .zed/settings.json for Zed) for deterministic behavior.\n`,
        );
        return _resolvedProjectRoot;
      }
    }
  } catch {
    // Client doesn't support roots/list (yet) — will retry next call.
    rootsListFailed = true;
  }

  // 3. Fallback to cwd — but refuse to use "/" or $HOME.
  const cwd = process.cwd();
  if (isUselessCwd(cwd)) {
    // Don't cache this — we want to retry roots/list on the next call.
    throw new Error(
      `Cannot determine project root. ` +
        `cwd is '${cwd}' which is not a project directory. ` +
        `Set SUPER_DEV_PROJECT_ROOT env var in your MCP server config ` +
        `to the absolute path of your project.`,
    );
  }

  _resolvedProjectRoot = cwd;

  if (rootsListFailed) {
    // roots/list not available yet — use cwd temporarily but DON'T confirm,
    // so we retry roots/list on the next tool call.
    process.stderr.write(
      `[super-dev] project root tentatively set to cwd: ${cwd} (roots/list not yet available, will retry)\n`,
    );
  } else {
    // roots/list succeeded but returned no roots — cwd is our best option.
    _rootIsConfirmed = true;
    if (!looksLikeProjectRoot(cwd)) {
      process.stderr.write(
        `[super-dev] WARNING: cwd '${cwd}' does not look like a project root ` +
          `(no .git, package.json, etc.). Tools may write files in the wrong location.\n` +
          `  Set SUPER_DEV_PROJECT_ROOT to override.\n`,
      );
    } else {
      process.stderr.write(
        `[super-dev] project root resolved via cwd: ${cwd}\n`,
      );
    }
  }

  return _resolvedProjectRoot;
}

if (process.env.SUPER_DEV_PROJECT_ROOT) {
  _resolvedProjectRoot = process.env.SUPER_DEV_PROJECT_ROOT;
  _rootIsConfirmed = true;
}

/** Try to resolve the project root; returns an error ToolResult on failure, or null on success. */
async function ensureProjectRoot(): Promise<{
  content: [{ type: "text"; text: string }];
  isError: true;
} | null> {
  try {
    await resolveProjectRoot();
  } catch (e: any) {
    return {
      content: [{ type: "text" as const, text: e.message }],
      isError: true,
    };
  }

  // Block if multiple roots detected without an explicit project root set.
  if (_multiRootDetected && !_rootIsConfirmed) {
    const roots = _multiRootDetected;
    const example = roots[0];
    return {
      content: [
        {
          type: "text" as const,
          text:
            `Multiple workspace roots detected:\n${roots.map((r) => `  - ${r}`).join("\n")}\n\n` +
            `I can't be sure which project you're working in, so I'm stopping before writing files to the wrong place.\n\n` +
            `**Fix:** set \`SUPER_DEV_PROJECT_ROOT\` in your MCP server config (for example, in this project's \`.zed/settings.json\` for Zed):\n\n` +
            `\`\`\`json\n{\n  "context_servers": {\n    "super-dev": {\n      "command": "/path/to/super-dev/run.sh",\n      "env": {\n        "SUPER_DEV_PROJECT_ROOT": "${example}"\n      }\n    }\n  }\n}\n\`\`\`\n\n` +
            `Replace the path with the correct project root. ` +
            `After saving, restart the MCP server (or reopen the project) for it to take effect.`,
        },
      ],
      isError: true,
    };
  }

  return null;
}

const ctx: AppContext = {
  get projectRoot(): string {
    return _resolvedProjectRoot || process.cwd();
  },
};

const deprecationWatch = createDeprecationWatch({
  get projectRoot() {
    return ctx.projectRoot;
  },
  getClientInfo: () => (server.server as any).getClientVersion?.() ?? null,
});

// --- Prompts (slash commands) ---
const promptFiles = readdirSync(promptsDir).filter((f: string) =>
  f.endsWith(".md"),
);

for (const file of promptFiles) {
  const name = file.replace(".md", "");
  if (!isPromptEnabled(name)) continue;

  const content = readFileSync(join(promptsDir, file), "utf-8");
  const firstLine = content.split("\n")[0];
  const description = firstLine.startsWith("# ")
    ? firstLine.slice(2).trim()
    : name;

  server.registerPrompt(
    name,
    {
      title: description,
      description,
    },
    () => ({
      messages: [
        {
          role: "user" as const,
          content: { type: "text" as const, text: content },
        },
      ],
    }),
  );
}

// --- Tools ---

// --- spec_analyze: dynamic visibility (hidden until a spec is in requirements phase) ---
const PHASE_CHANGING_SPEC_TOOLS = new Set([
  "spec_create",
  "spec_status",
  "spec_approve",
]);

let _analyzeHandle: { enable(): void; disable(): void } | null = null;
let _analyzeEnabled = false;

function syncAnalyzeVisibility(): void {
  if (!_analyzeHandle) return;
  const shouldEnable = anySpecInPhase(ctx.projectRoot, "requirements");
  if (shouldEnable && !_analyzeEnabled) {
    _analyzeHandle.enable();
    _analyzeEnabled = true;
  } else if (!shouldEnable && _analyzeEnabled) {
    _analyzeHandle.disable();
    _analyzeEnabled = false;
  }
}

// Tools that need the project root resolved before running.
for (const tool of specTools) {
  if (!isToolEnabled(tool.name)) continue;

  // spec_analyze is registered separately with dynamic visibility
  if (tool.name === "spec_analyze") continue;

  const needsVisibilitySync = PHASE_CHANGING_SPEC_TOOLS.has(tool.name);

  server.registerTool(
    tool.name,
    {
      description: tool.description,
      inputSchema: tool.schema,
    },
    async (args) => {
      const rootErr = await ensureProjectRoot();
      if (rootErr) return rootErr;
      const result = await tool.handler(args as Record<string, unknown>, ctx);
      if (needsVisibilitySync) syncAnalyzeVisibility();
      return result as any;
    },
  );
}

// Register spec_analyze as disabled-by-default
if (isToolEnabled("spec_analyze")) {
  const handle = server.registerTool(
    "spec_analyze",
    {
      description:
        "Analyze requirements for ambiguity, conflicts, completeness gaps, solution leakage, and testability. Returns requirements content with an analysis rubric for the agent to follow. Use during requirements phase before approval.",
      inputSchema: specAnalyzeSchema,
    },
    async (args) => {
      const rootErr = await ensureProjectRoot();
      if (rootErr) return rootErr;
      return specAnalyze(args as { name: string }, ctx) as any;
    },
  );
  handle.disable();
  _analyzeHandle = handle;
}

// Tools that do NOT need the project root.
for (const tool of [...threadHistoryTools, ...ttsTools, ...updateTools, ...todoTools]) {
  if (!isToolEnabled(tool.name)) continue;

  server.registerTool(
    tool.name,
    {
      description: tool.description,
      inputSchema: tool.schema,
    },
    async (args) => tool.handler(args as Record<string, unknown>, ctx) as any,
  );
}

for (const tool of upstreamTools) {
  if (!isToolEnabled(tool.name)) continue;

  let wrappedHandler: (args: Record<string, unknown>) => Promise<any> = async (args) => {
    const rootErr = await ensureProjectRoot();
    if (rootErr) return rootErr;
    return tool.handler(args, ctx);
  };

  server.registerTool(
    tool.name,
    {
      description: tool.description,
      inputSchema: tool.schema,
    },
    wrappedHandler,
  );
}

for (const tool of archTools) {
  if (!isToolEnabled(tool.name)) continue;

  let wrappedHandler: (args: Record<string, unknown>) => Promise<any> = async (args) => {
    const rootErr = await ensureProjectRoot();
    if (rootErr) return rootErr;
    return tool.handler(args, ctx);
  };

  server.registerTool(
    tool.name,
    {
      description: tool.description,
      inputSchema: tool.schema,
    },
    wrappedHandler,
  );
}

// --- Resources ---
if (!disabledGroups.has("rules")) {
  server.registerResource(
    "rule",
    new ResourceTemplate("rule://{name}", {
      list: async () => {
        deprecationWatch.onResourcesUsed();
        await resolveProjectRoot();
        return {
          resources: listAllRules(ctx.projectRoot).map((rule) => ({
            uri: `rule://${rule.name}`,
            name: rule.name,
            description:
              rule.description ||
              `Project rule: ${rule.name} (inclusion: ${rule.inclusion})`,
            mimeType: "text/markdown" as const,
          })),
        };
      },
    }),
    {
      title: "Project rule",
      description: "A rule loaded from .rules/ in the consuming project",
      mimeType: "text/markdown",
    },
    async (uri, { name }) => {
      deprecationWatch.onResourcesUsed();
      await resolveProjectRoot();
      const rule = readRule(ctx.projectRoot, name as string);
      if (!rule) {
        throw new Error(`Rule not found: ${name}`);
      }
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "text/markdown" as const,
            text: rule.body,
          },
        ],
      };
    },
  );
}

registerExitHooks();

const transport = new StdioServerTransport();
await server.connect(transport);

process.stdin.on("close", async () => {
  try {
    await stopAllArchServers();
  } catch {}
  process.exit(0);
});
