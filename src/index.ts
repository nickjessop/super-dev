#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { existsSync, readFileSync, realpathSync } from "fs";
import { dirname, join } from "path";
import { fileURLToPath } from "url";
import type { AppContext } from "./types.js";
import { ttsTools } from "./lib/tts-tools.js";
import {
  archTools,
  stopAllArchServers,
  registerExitHooks,
} from "./lib/arch-tools.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const promptsDir = join(__dirname, "..", "prompts");

// --- Feature groups (SUPER_DEV_DISABLE) ---
const TOOL_GROUPS: Record<string, string> = {
  arch_view: "arch",
  voice_mode: "voice",
};

const ALLOWED_PROMPTS = ["arch", "toggle-voice-mode"] as const;

const PROMPT_GROUPS: Record<(typeof ALLOWED_PROMPTS)[number], string> = {
  "arch": "arch",
  "toggle-voice-mode": "voice",
};

function parseDisabledGroups(
  envValue = process.env.SUPER_DEV_DISABLE,
): Set<string> {
  return new Set(
    (envValue || "")
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
}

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

export function createMcpServer(options?: {
  disabledGroups?: Set<string>;
}): McpServer {
  const disabledGroups = options?.disabledGroups
    ? new Set(
        [...options.disabledGroups]
          .map((s) => s.trim().toLowerCase())
          .filter(Boolean),
      )
    : parseDisabledGroups();

  function isToolEnabled(toolName: string): boolean {
    const group = TOOL_GROUPS[toolName];
    if (!group) return false;
    return !disabledGroups.has(group);
  }

  const server = new McpServer({
    name: "super-dev",
    version: "0.2.0",
  });

  // Per-instance project root resolution state.
  let _resolvedProjectRoot: string | null = null;

  /**
   * Whether we've successfully resolved a "good" project root (env var or
   * single-root workspace). When false, resolveProjectRoot() will keep
   * retrying roots/list on every tool call.
   */
  let _rootIsConfirmed = false;

  /** Set when roots/list returns multiple roots without SUPER_DEV_PROJECT_ROOT. */
  let _multiRootDetected: string[] | null = null;

  if (process.env.SUPER_DEV_PROJECT_ROOT) {
    _resolvedProjectRoot = process.env.SUPER_DEV_PROJECT_ROOT;
    _rootIsConfirmed = true;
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
          .filter(
            (p: string | null): p is string => p !== null && existsSync(p),
          );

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

  /** Try to resolve the project root; returns an error ToolResult on failure, or null on success. */
  async function ensureProjectRoot(): Promise<{
    content: [{ type: "text"; text: string }];
    isError: true;
  } | null> {
    try {
      await resolveProjectRoot();
    } catch (e: unknown) {
      const message = e instanceof Error ? e.message : String(e);
      return {
        content: [{ type: "text" as const, text: message }],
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

  // --- Prompts (allowlisted slash commands) ---
  for (const name of ALLOWED_PROMPTS) {
    const group = PROMPT_GROUPS[name];
    if (disabledGroups.has(group)) continue;

    const filePath = join(promptsDir, `${name}.md`);
    if (!existsSync(filePath)) continue;

    const content = readFileSync(filePath, "utf-8");
    const firstLine = content.split("\n")[0] ?? "";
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

  // --- Tools (allowlisted) ---
  for (const tool of archTools) {
    if (!isToolEnabled(tool.name)) continue;

    server.registerTool(
      tool.name,
      {
        description: tool.description,
        inputSchema: tool.schema,
      },
      async (args) => {
        const rootErr = await ensureProjectRoot();
        if (rootErr) return rootErr;
        return tool.handler(args as Record<string, unknown>, ctx) as any;
      },
    );
  }

  for (const tool of ttsTools) {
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

  return server;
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

async function main(): Promise<void> {
  const disabledGroups = parseDisabledGroups();
  if (disabledGroups.size > 0) {
    process.stderr.write(
      `[super-dev] disabled feature groups: ${[...disabledGroups].join(", ")}\n`,
    );
  }

  const server = createMcpServer({ disabledGroups });

  registerExitHooks();

  const transport = new StdioServerTransport();
  await server.connect(transport);

  const enabledTools = Object.entries(TOOL_GROUPS)
    .filter(([, group]) => !disabledGroups.has(group))
    .map(([name]) => name);

  process.stderr.write(
    `[super-dev] MCP server started (tools: ${enabledTools.length > 0 ? enabledTools.join(", ") : "none"})\n`,
  );

  process.stdin.on("close", async () => {
    try {
      await stopAllArchServers();
    } catch {}
    process.exit(0);
  });
}

if (isMainModule()) {
  main().catch((err) => {
    process.stderr.write(
      `[super-dev] fatal error: ${err instanceof Error ? err.stack || err.message : String(err)}\n`,
    );
    process.exit(1);
  });
}
