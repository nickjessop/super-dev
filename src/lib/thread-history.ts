import { execFileSync, execSync } from "child_process";
import { existsSync } from "fs";
import { join } from "path";
import zlib from "zlib";
import { z } from "zod";

import type {
  ToolDef,
  ToolResult,
  ThreadRow,
  ThreadMessage,
  ThreadData,
  ContentPart,
} from "../types.js";

const THREADS_DB = join(
  process.env.HOME!,
  "Library/Application Support/Zed/threads/threads.db",
);

const ZED_STATE_DB = join(
  process.env.HOME!,
  "Library/Application Support/Zed/db/0-stable/db.sqlite",
);

interface ActiveThreadRow {
  session_id: string;
  title: string;
  folder_paths?: string;
  interacted_at?: string;
  updated_at?: string;
  data_size?: number;
}

function queryActiveThreads(options?: {
  project_filter?: string;
  search?: string;
  limit?: number;
}): ActiveThreadRow[] {
  if (!existsSync(ZED_STATE_DB) || !existsSync(THREADS_DB)) {
    return [];
  }

  const conditions = [
    "s.archived = 0",
    "s.session_id IS NOT NULL",
    "s.session_id != ''",
  ];

  if (options?.project_filter) {
    const filter = options.project_filter.replace(/'/g, "''");
    conditions.push(`s.folder_paths LIKE '%${filter}%'`);
  }

  if (options?.search) {
    const search = options.search.replace(/'/g, "''");
    conditions.push(
      `(s.title LIKE '%${search}%' OR t.summary LIKE '%${search}%')`,
    );
  }

  const limit = Math.min(options?.limit || 20, 100);
  const whereClause = `WHERE ${conditions.join(" AND ")}`;

  try {
    const sql = `ATTACH DATABASE '${ZED_STATE_DB}' AS zed_state; SELECT s.session_id, COALESCE(NULLIF(s.title, ''), NULLIF(t.summary, ''), 'Untitled Conversation') as title, s.folder_paths, s.interacted_at, s.updated_at, length(t.data) as data_size FROM zed_state.sidebar_threads s LEFT JOIN threads t ON s.session_id = t.id ${whereClause} ORDER BY s.interacted_at DESC LIMIT ${limit};`;
    const result = execSync(
      `sqlite3 -json -readonly "${THREADS_DB}" ${JSON.stringify(sql)}`,
      {
        encoding: "utf-8",
        maxBuffer: 10 * 1024 * 1024,
        timeout: 10000,
      },
    );
    const trimmed = result.trim();
    if (!trimmed) return [];
    return JSON.parse(trimmed) as ActiveThreadRow[];
  } catch {
    // Fallback: query zed_state directly without attach if join fails
    try {
      const fallbackConditions = [
        "archived = 0",
        "session_id IS NOT NULL",
        "session_id != ''",
      ];
      if (options?.project_filter) {
        const filter = options.project_filter.replace(/'/g, "''");
        fallbackConditions.push(`folder_paths LIKE '%${filter}%'`);
      }
      if (options?.search) {
        const search = options.search.replace(/'/g, "''");
        fallbackConditions.push(`title LIKE '%${search}%'`);
      }
      const sql = `SELECT session_id, COALESCE(NULLIF(title, ''), 'Untitled Conversation') as title, folder_paths, interacted_at, updated_at FROM sidebar_threads WHERE ${fallbackConditions.join(" AND ")} ORDER BY interacted_at DESC LIMIT ${limit};`;
      const result = execSync(
        `sqlite3 -json -readonly "${ZED_STATE_DB}" ${JSON.stringify(sql)}`,
        {
          encoding: "utf-8",
          maxBuffer: 10 * 1024 * 1024,
          timeout: 10000,
        },
      );
      const trimmed = result.trim();
      if (!trimmed) return [];
      return JSON.parse(trimmed) as ActiveThreadRow[];
    } catch {
      return [];
    }
  }
}

function formatActiveThreads(rows: ActiveThreadRow[]): string {
  if (rows.length === 0) {
    return "No active Zed threads found in the sidebar matching your criteria.";
  }

  const lines = rows.map((r, i) => {
    const interacted = r.interacted_at
      ? new Date(r.interacted_at).toLocaleString()
      : "unknown";
    const project = r.folder_paths || "unknown";
    const sizeKb = r.data_size ? Math.round(r.data_size / 1024) : 0;
    const estMessages = r.data_size
      ? Math.round(r.data_size / 2048) || 1
      : "?";
    return `${i + 1}. **${r.title}**\n   ID: \`${r.session_id}\`\n   Active in: \`${project}\`\n   Last Interaction: ${interacted} | ~${sizeKb}KB (~${estMessages} msgs)`;
  });

  return `## Active Zed Agent Threads (${rows.length} open in sidebar)\n\n${lines.join("\n\n")}`;
}

function queryDb(sql: string): string {
  if (!existsSync(THREADS_DB)) {
    throw new Error(
      `Zed threads database not found at: ${THREADS_DB}\n` +
        `Make sure Zed is installed and has been used for at least one agent conversation.`,
    );
  }

  const result = execSync(
    `sqlite3 -json -readonly "${THREADS_DB}" ${JSON.stringify(sql)}`,
    {
      encoding: "utf-8",
      maxBuffer: 10 * 1024 * 1024,
      timeout: 10000,
    },
  );
  return result.trim();
}

const THREAD_ID_RE = /^[a-f0-9-]{36}$/i;

const STOPWORDS = new Set(
  "a an and are as at be by for from how i in is it of on or the to was what when where which who why with".split(
    " ",
  ),
);

function decompressZstd(buf: Buffer): Buffer {
  // Node 22.15+ / 23.8+ ship zstd in zlib; fall back to the zstd CLI otherwise.
  const zstdDecompressSync = (
    zlib as unknown as { zstdDecompressSync?: (b: Buffer) => Buffer }
  ).zstdDecompressSync;
  if (typeof zstdDecompressSync === "function") {
    return zstdDecompressSync(buf);
  }
  return execFileSync("zstd", ["-d", "-c", "-q"], {
    input: buf,
    maxBuffer: 512 * 1024 * 1024,
    timeout: 10000,
  });
}

function readThreadData(threadId: string): ThreadData & { title?: string } {
  if (!existsSync(THREADS_DB)) {
    throw new Error(`Zed threads database not found at: ${THREADS_DB}`);
  }
  if (!THREAD_ID_RE.test(threadId)) {
    throw new Error(`Invalid thread ID: ${threadId}`);
  }

  // One sqlite3 process; blob comes back as hex on stdout, no temp files.
  const hex = execFileSync(
    "sqlite3",
    [
      "-readonly",
      THREADS_DB,
      `SELECT data_type, hex(data) FROM threads WHERE id = '${threadId}'`,
    ],
    { encoding: "utf-8", maxBuffer: 256 * 1024 * 1024, timeout: 10000 },
  ).trim();

  if (!hex) throw new Error(`Thread not found: ${threadId}`);
  const sep = hex.indexOf("|");
  const dataType = hex.slice(0, sep);
  const raw = Buffer.from(hex.slice(sep + 1), "hex");
  const json = dataType === "zstd" ? decompressZstd(raw) : raw;

  return JSON.parse(json.toString("utf-8")) as ThreadData & { title?: string };
}

function extractThreadText(
  threadData: ThreadData & { title?: string },
  summary?: string,
): string {
  const parts: string[] = [];
  if (summary) {
    parts.push(`# ${summary}`);
  }
  if (threadData.title && threadData.title !== summary) {
    parts.push(`# ${threadData.title}`);
  }

  for (const msg of threadData.messages || []) {
    const role = msg.User ? "User" : msg.Agent ? "Agent" : null;
    if (!role) continue;

    const entry = msg[role as "User" | "Agent"]!;
    const contentParts: ContentPart[] = entry.content || [];

    for (const part of contentParts) {
      if (typeof part === "string") {
        parts.push(`[${role}]: ${part}`);
      } else if ("Text" in part) {
        parts.push(`[${role}]: ${(part as { Text: string }).Text}`);
      } else if ("Thinking" in part) {
        // Skip thinking blocks for search
      } else if ("ToolUse" in part) {
        const toolUse = part.ToolUse as { name?: string };
        if (toolUse.name) {
          parts.push(`[${role} tool]: ${toolUse.name}`);
        }
      } else if ("ToolResult" in part) {
        // Skip tool results to keep text manageable
      }
    }
  }

  return parts.join("\n");
}

interface SummarizeOptions {
  maxMessages?: number;
  maxCharsPerMessage?: number;
}

function summarizeMessages(
  threadData: ThreadData & { title?: string },
  { maxMessages = 50, maxCharsPerMessage = 2000 }: SummarizeOptions = {},
): { role: string; text: string }[] {
  const messages: { role: string; text: string }[] = [];

  for (const msg of (threadData.messages || []).slice(-maxMessages)) {
    const role = msg.User ? "User" : msg.Agent ? "Agent" : null;
    if (!role) continue;

    const entry = msg[role as "User" | "Agent"]!;
    const contentParts: ContentPart[] = entry.content || [];
    const textParts: string[] = [];

    for (const part of contentParts) {
      if (typeof part === "string") {
        textParts.push(part);
      } else if ("Text" in part) {
        textParts.push((part as { Text: string }).Text);
      }
    }

    const text = textParts.join("\n").slice(0, maxCharsPerMessage);
    if (text.trim()) {
      messages.push({ role, text: text.trim() });
    }
  }

  return messages;
}

const threadActiveSchema = {
  limit: z
    .number()
    .optional()
    .describe("Max number of active threads to return (default: 20, max: 100)"),
  project_filter: z
    .string()
    .optional()
    .describe(
      "Filter active threads to those used in a specific project folder path " +
        "(substring match on folder_paths). E.g. 'my-app' or 'super-dev'",
    ),
  search: z
    .string()
    .optional()
    .describe(
      "Search active thread titles/summaries for this text (case-insensitive substring match)",
    ),
};

const threadListSchema = {
  active_only: z
    .boolean()
    .optional()
    .describe(
      "If true, only return active/open threads currently in the Zed sidebar (unarchived). Default: false",
    ),
  limit: z
    .number()
    .optional()
    .describe("Max number of threads to return (default: 20, max: 100)"),
  project_filter: z
    .string()
    .optional()
    .describe(
      "Filter threads to those used in a specific project folder path " +
        "(substring match on folder_paths). E.g. 'kowiki' or 'super-dev'",
    ),
  search: z
    .string()
    .optional()
    .describe(
      "Search thread summaries/titles for this text (case-insensitive substring match)",
    ),
};

const threadSearchSchema = {
  query: z
    .string()
    .describe("Text to search for in conversation messages (case-insensitive)"),
  thread_count: z
    .number()
    .optional()
    .describe(
      "How many recent threads to scan full content of (default: 100, max: 500). " +
        "Up to the same number of older threads whose title matches the query are scanned in addition.",
    ),
  project_filter: z
    .string()
    .optional()
    .describe("Only search threads from this project folder (substring match)"),
  include_subagents: z
    .boolean()
    .optional()
    .describe(
      "Include sub-agent threads (spawned by another thread). Default: false",
    ),
};

const TOC_THRESHOLD = 20;

const threadReadSchema = {
  thread_id: z
    .string()
    .describe(
      "The UUID of the thread to read (get this from thread_list or thread_search)",
    ),
  max_messages: z
    .number()
    .optional()
    .describe(
      "Maximum number of messages to read per call (default: 20, max: 50). " +
        "Must be used with offset to read message content from large threads.",
    ),
  offset: z
    .number()
    .optional()
    .describe(
      "Start reading from this message number (0-based). " +
        "For large threads (>" +
        TOC_THRESHOLD +
        " messages), you MUST provide offset to read content — " +
        "otherwise you get a table of contents. Use the TOC to pick which range to read.",
    ),
  search: z
    .string()
    .optional()
    .describe(
      "Filter to only messages containing this text (case-insensitive). " +
        "Returns matching messages with their position in the conversation. " +
        "Best way to find specific evidence without reading the entire thread.",
    ),
  include_tool_calls: z
    .boolean()
    .optional()
    .describe(
      "Whether to include tool call details in the output (default: false). " +
        "Tool calls can be very verbose.",
    ),
  max_chars_per_message: z
    .number()
    .optional()
    .describe(
      "Truncate each message to this many characters (default: 3000). " +
        "Helps control context usage on threads with large log outputs.",
    ),
};

export const threadHistoryTools: ToolDef[] = [
  {
    name: "thread_active",
    description:
      "List currently open/active agent chat threads in the Zed sidebar across all workspaces, " +
      "showing their IDs, titles, project folder paths, and last interaction timestamps.",
    schema: threadActiveSchema,
    handler: async (args, _ctx): Promise<ToolResult> => {
      const rows = queryActiveThreads({
        project_filter: args.project_filter as string | undefined,
        search: args.search as string | undefined,
        limit: args.limit as number | undefined,
      });

      return {
        content: [
          {
            type: "text" as const,
            text: formatActiveThreads(rows),
          },
        ],
      };
    },
  },

  {
    name: "thread_list",
    description:
      "List recent Zed agent conversation threads. Shows thread ID, summary/title, " +
      "last updated time, and which project folder it was used in. " +
      "Supports filtering by active_only to show only open sidebar chats. " +
      "Use this to find past conversations you want to search or reference.",
    schema: threadListSchema,
    handler: async (args, _ctx): Promise<ToolResult> => {
      if (args.active_only) {
        const rows = queryActiveThreads({
          project_filter: args.project_filter as string | undefined,
          search: args.search as string | undefined,
          limit: args.limit as number | undefined,
        });

        return {
          content: [
            {
              type: "text" as const,
              text: formatActiveThreads(rows),
            },
          ],
        };
      }

      const limit = Math.min((args.limit as number) || 20, 100);

      let whereClause = "";
      const conditions: string[] = [];

      if (args.project_filter) {
        const filter = (args.project_filter as string).replace(/'/g, "''");
        conditions.push(`folder_paths LIKE '%${filter}%'`);
      }

      if (args.search) {
        const search = (args.search as string).replace(/'/g, "''");
        conditions.push(`summary LIKE '%${search}%'`);
      }

      if (conditions.length > 0) {
        whereClause = `WHERE ${conditions.join(" AND ")}`;
      }

      const sql = `SELECT id, summary, updated_at, created_at, folder_paths, length(data) as data_size FROM threads ${whereClause} ORDER BY updated_at DESC LIMIT ${limit}`;
      const raw = queryDb(sql);

      if (!raw) {
        return {
          content: [
            {
              type: "text" as const,
              text: "No threads found matching your criteria.",
            },
          ],
        };
      }

      const rows = JSON.parse(raw) as (ThreadRow & { data_size?: number })[];

      const lines = rows.map((r, i) => {
        const updated = r.updated_at
          ? new Date(r.updated_at).toLocaleString()
          : "unknown";
        const project = r.folder_paths || "unknown";
        const sizeKb = Math.round((r.data_size || 0) / 1024);
        const estMessages = Math.round((r.data_size || 0) / 2048) || "?";
        return `${i + 1}. **${r.summary}**\n   ID: \`${r.id}\`\n   Updated: ${updated} | Project: ${project} | ~${sizeKb}KB (~${estMessages} msgs)`;
      });

      return {
        content: [
          {
            type: "text" as const,
            text: `## Zed Agent Thread History (${rows.length} threads)\n\n${lines.join("\n\n")}`,
          },
        ],
      };
    },
  },

  {
    name: "thread_search",
    description:
      "Full-text search across the actual message content of recent Zed agent threads. " +
      "Unlike thread_list (which only searches titles), this decompresses and searches " +
      "the full conversation text. Useful for finding where a specific topic, file, " +
      "function, or decision was discussed across past conversations.",
    schema: threadSearchSchema,
    handler: async (args, _ctx): Promise<ToolResult> => {
      const query = (args.query as string).toLowerCase();
      const threadCount = Math.min((args.thread_count as number) || 100, 500);

      const conditions: string[] = [];
      if (!args.include_subagents) {
        conditions.push("parent_id IS NULL");
      }
      if (args.project_filter) {
        const filter = (args.project_filter as string).replace(/'/g, "''");
        conditions.push(`folder_paths LIKE '%${filter}%'`);
      }

      const queryTerms = [...new Set(query.split(/\s+/).filter(Boolean))];
      const significantTerms = queryTerms.filter((t) => !STOPWORDS.has(t));
      const rankTerms =
        significantTerms.length > 0 ? significantTerms : queryTerms;
      // Partial matches must hit at least half of the meaningful terms.
      const minHits = Math.max(1, Math.ceil(rankTerms.length / 2));

      // Recent window, plus any older thread whose title mentions a term.
      const titleMatch = rankTerms
        .map((t) => `summary LIKE '%${t.replace(/'/g, "''")}%'`)
        .join(" OR ");
      const baseWhere = conditions.length
        ? `WHERE ${conditions.join(" AND ")}`
        : "";
      const titleWhere = `WHERE ${[...conditions, `(${titleMatch})`].join(" AND ")}`;
      const sql =
        `SELECT id, summary, updated_at, folder_paths FROM (` +
        `SELECT * FROM (SELECT id, summary, updated_at, folder_paths FROM threads ${baseWhere} ORDER BY updated_at DESC LIMIT ${threadCount}) ` +
        `UNION SELECT * FROM (SELECT id, summary, updated_at, folder_paths FROM threads ${titleWhere} ORDER BY updated_at DESC LIMIT ${threadCount})` +
        `) ORDER BY updated_at DESC`;
      const raw = queryDb(sql);

      if (!raw) {
        return {
          content: [
            { type: "text" as const, text: "No threads found to search." },
          ],
        };
      }

      const rows = JSON.parse(raw) as ThreadRow[];
      interface SearchMatch {
        id: string;
        summary: string;
        updated_at: string;
        folder_paths?: string;
        hits: number;
        titleHits: number;
        snippets: string[];
      }
      const matches: SearchMatch[] = [];

      for (const row of rows) {
        try {
          const data = readThreadData(row.id);
          const text = extractThreadText(data, row.summary);
          const lowerText = text.toLowerCase();

          const hits = rankTerms.filter((t) => lowerText.includes(t)).length;
          if (hits < minHits) continue;

          // Prefer lines that contain the most terms.
          const lines = text.split("\n");
          const scored: { i: number; score: number }[] = [];
          for (let i = 0; i < lines.length; i++) {
            const lowerLine = lines[i].toLowerCase();
            const score = rankTerms.filter((t) => lowerLine.includes(t)).length;
            if (score > 0) scored.push({ i, score });
          }
          scored.sort((a, b) => b.score - a.score || a.i - b.i);
          const snippets = scored.slice(0, 5).map(({ i }) =>
            lines
              .slice(Math.max(0, i - 1), Math.min(lines.length, i + 2))
              .map((l) => l.slice(0, 200))
              .join("\n"),
          );

          const lowerSummary = (row.summary || "").toLowerCase();
          const titleHits = rankTerms.filter((t) =>
            lowerSummary.includes(t),
          ).length;

          matches.push({
            id: row.id,
            summary: row.summary,
            updated_at: row.updated_at,
            folder_paths: row.folder_paths,
            hits,
            titleHits,
            snippets,
          });
        } catch (searchErr: unknown) {
          const message =
            searchErr instanceof Error ? searchErr.message : String(searchErr);
          process.stderr.write(
            `[thread-history] Failed to read thread ${row.id}: ${message}\n`,
          );
        }
      }

      if (matches.length === 0) {
        return {
          content: [
            {
              type: "text" as const,
              text: `No matches for "${args.query}" in ${rows.length} threads searched.`,
            },
          ],
        };
      }

      // Most terms matched, then title matches, then most recent
      // (rows are already recent-first and sort is stable).
      matches.sort((a, b) => b.hits - a.hits || b.titleHits - a.titleHits);
      const shown = matches.slice(0, 20);

      const output = shown.map((m) => {
        const updated = new Date(m.updated_at).toLocaleString();
        const snippetText = m.snippets
          .map((s) => `  > ${s.replace(/\n/g, "\n  > ")}`)
          .join("\n  ---\n");
        const matchLabel =
          m.hits === rankTerms.length
            ? "all terms"
            : `${m.hits}/${rankTerms.length} terms`;
        return `### ${m.summary}\nID: \`${m.id}\` | Updated: ${updated} | Project: ${m.folder_paths} | Matched: ${matchLabel}\n\n${snippetText}`;
      });

      const more =
        matches.length > shown.length
          ? `\n\n> _Showing top ${shown.length} of ${matches.length} matches. Refine the query or use project_filter._`
          : "";

      return {
        content: [
          {
            type: "text" as const,
            text: `## Search Results for "${args.query}" (${matches.length} matches in ${rows.length} threads)\n\n${output.join("\n\n---\n\n")}${more}`,
          },
        ],
      };
    },
  },

  {
    name: "thread_read",
    description:
      "Read a Zed agent thread by ID. For large threads (>" +
      TOC_THRESHOLD +
      " messages), returns a table of contents by default — " +
      "use offset or search to read actual message content. " +
      "Small threads return full content directly. " +
      "Use thread_list or thread_search first to find the thread ID.",
    schema: threadReadSchema,
    handler: async (args, _ctx): Promise<ToolResult> => {
      const threadId = args.thread_id as string;
      const includeToolCalls = (args.include_tool_calls as boolean) || false;
      const searchFilter = args.search
        ? (args.search as string).toLowerCase()
        : null;
      const maxCharsPerMessage = (args.max_chars_per_message as number) || 3000;
      const maxMessages = Math.min((args.max_messages as number) || 20, 50);
      const hasExplicitOffset = args.offset != null;
      const offset = (args.offset as number) || 0;

      if (!/^[a-f0-9-]{36}$/i.test(threadId)) {
        return {
          content: [
            {
              type: "text" as const,
              text: "Invalid thread ID format. Expected a UUID like: 7875b92f-b4e1-4d9c-a196-a392573bbeab",
            },
          ],
          isError: true,
        };
      }

      let data: ThreadData & { title?: string };
      try {
        data = readThreadData(threadId);
      } catch (readErr: unknown) {
        const message =
          readErr instanceof Error ? readErr.message : String(readErr);
        return {
          content: [
            {
              type: "text" as const,
              text: `Failed to read thread ${threadId}: ${message}`,
            },
          ],
          isError: true,
        };
      }

      const allMessages = data.messages || [];
      const totalCount = allMessages.length;
      const threadTitle = data.title || "Untitled";

      function extractMessageText(
        msg: ThreadMessage,
      ): { role: string; text: string } | null {
        const role = msg.User ? "User" : msg.Agent ? "Agent" : null;
        if (!role) return null;

        const entry = msg[role as "User" | "Agent"]!;
        const contentParts: ContentPart[] = entry.content || [];
        const textParts: string[] = [];

        for (const part of contentParts) {
          if (typeof part === "string") {
            textParts.push(part);
          } else if ("Text" in part) {
            textParts.push((part as { Text: string }).Text);
          } else if ("ToolUse" in part && includeToolCalls) {
            const toolUse = part.ToolUse as { name?: string; input?: unknown };
            textParts.push(
              `[Tool: ${toolUse.name}](${JSON.stringify(toolUse.input || {}).slice(0, 200)})`,
            );
          } else if ("ToolResult" in part && includeToolCalls) {
            const toolResult = part.ToolResult as { content?: unknown };
            const resultText =
              typeof toolResult.content === "string"
                ? toolResult.content.slice(0, 500)
                : JSON.stringify(toolResult.content || "").slice(0, 500);
            textParts.push(`[Tool Result]: ${resultText}`);
          }
        }

        const fullText = textParts.join("\n").trim();
        if (!fullText) return null;

        return { role, text: fullText };
      }

      function truncateText(text: string): string {
        if (text.length <= maxCharsPerMessage) return text;

        const lines = text.split("\n");
        const totalLines = lines.length;
        const totalChars = text.length;

        if (totalLines > 20) {
          const headLines = lines.slice(0, 5);
          const tailLines = lines.slice(-15);
          const omitted = totalLines - 20;
          return (
            headLines.join("\n") +
            `\n\n… [${omitted} lines / ${totalChars} chars omitted — use search:"keyword" to find specific content]\n\n` +
            tailLines.join("\n")
          );
        }

        return (
          text.slice(0, maxCharsPerMessage) +
          `\n\n… [truncated, ${totalChars} chars total]`
        );
      }

      function tocPreview(text: string, maxLen = 90): string {
        const firstLine = text.split("\n")[0].trim();
        if (firstLine.length <= maxLen) return firstLine;
        return firstLine.slice(0, maxLen - 1) + "…";
      }

      function sizeLabel(chars: number): string {
        if (chars < 1000) return `${chars}`;
        return `${(chars / 1024).toFixed(1)}KB`;
      }

      // MODE 1: Search
      if (searchFilter) {
        const matches: string[] = [];

        for (let i = 0; i < allMessages.length; i++) {
          const extracted = extractMessageText(allMessages[i]);
          if (!extracted) continue;

          const searchTerms = searchFilter.split(/\s+/).filter(Boolean);
          const lowerText = extracted.text.toLowerCase();
          if (searchTerms.every((term) => lowerText.includes(term))) {
            matches.push(
              `## ${extracted.role} (message ${i + 1}/${totalCount})\n\n${truncateText(extracted.text)}`,
            );
          }
        }

        if (matches.length === 0) {
          return {
            content: [
              {
                type: "text" as const,
                text: `# Thread: ${threadTitle} (${totalCount} messages)\n\nNo messages matched search: "${args.search}"`,
              },
            ],
          };
        }

        const capped = matches.slice(0, 30);
        const note =
          matches.length > 30
            ? `\n\n> _Showing 30 of ${matches.length} matching messages._`
            : "";

        return {
          content: [
            {
              type: "text" as const,
              text: `# Thread: ${threadTitle} (${totalCount} messages, ${matches.length} matched "${args.search}")\n\n${capped.join("\n\n---\n\n")}${note}`,
            },
          ],
        };
      }

      // MODE 2: TOC
      if (totalCount > TOC_THRESHOLD && !hasExplicitOffset) {
        const tocLines: string[] = [];

        for (let i = 0; i < allMessages.length; i++) {
          const extracted = extractMessageText(allMessages[i]);
          if (!extracted) continue;

          const size = sizeLabel(extracted.text.length);
          const warn = extracted.text.length > 3000 ? " ⚠" : "";
          const preview = tocPreview(extracted.text);
          tocLines.push(
            `| ${String(i + 1).padStart(3)} | ${extracted.role.padEnd(5)} | ${preview.padEnd(90)} | ${(size + warn).padStart(8)} |`,
          );
        }

        const header =
          `| #   | Role  | Preview${" ".repeat(83)} | Size     |\n` +
          `|-----|-------|${"-".repeat(90)}|----------|`;

        return {
          content: [
            {
              type: "text" as const,
              text:
                `# Thread: ${threadTitle} (${totalCount} messages)\n\n` +
                `${header}\n${tocLines.join("\n")}\n\n` +
                `> **To read messages:** use \`offset\` + \`max_messages\` (e.g. offset:0, max_messages:10 for the first 10).\n` +
                `> **To find specific content:** use \`search:"keyword"\`.\n` +
                `> ⚠ = large message (pasted logs, etc.) — will be auto-truncated when read.`,
            },
          ],
        };
      }

      // MODE 3: Read
      const slice = allMessages.slice(offset, offset + maxMessages);
      const messages: string[] = [];

      for (let i = 0; i < slice.length; i++) {
        const extracted = extractMessageText(slice[i]);
        if (!extracted) continue;
        messages.push(
          `## ${extracted.role} (message ${offset + i + 1}/${totalCount})\n\n${truncateText(extracted.text)}`,
        );
      }

      const showingStart = offset + 1;
      const showingEnd = Math.min(offset + maxMessages, totalCount);
      const paginationNote =
        totalCount > showingEnd
          ? `\n\n> _Showing messages ${showingStart}–${showingEnd} of ${totalCount}. Use offset:${showingEnd} to continue._`
          : totalCount > maxMessages
            ? `\n\n> _Showing messages ${showingStart}–${showingEnd} of ${totalCount}._`
            : "";

      return {
        content: [
          {
            type: "text" as const,
            text: `# Thread: ${threadTitle} (${totalCount} messages)\n\n${messages.join("\n\n---\n\n")}${paginationNote}`,
          },
        ],
      };
    },
  },
];
