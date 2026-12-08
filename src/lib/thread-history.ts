import { execFileSync } from "child_process";
import { existsSync } from "fs";
import { join } from "path";
import zlib from "zlib";

import { cmdErr, cmdOk } from "../types.js";
import type {
  CommandResult,
  ContentPart,
  ThreadData,
  ThreadMessage,
  ThreadRow,
} from "../types.js";

// ---------------------------------------------------------------------------
// Database path resolution
// ---------------------------------------------------------------------------

export function getThreadsDbPath(override?: string): string {
  return (
    override ||
    process.env.SUPER_DEV_THREADS_DB ||
    join(
      process.env.HOME!,
      "Library/Application Support/Zed/threads/threads.db",
    )
  );
}

export function getZedStateDbPath(override?: string): string {
  return (
    override ||
    process.env.SUPER_DEV_ZED_STATE_DB ||
    join(
      process.env.HOME!,
      "Library/Application Support/Zed/db/0-stable/db.sqlite",
    )
  );
}

// ---------------------------------------------------------------------------
// Public argument and payload types
// ---------------------------------------------------------------------------

export interface ThreadSummaryItem {
  id: string;
  title: string;
  folderPaths?: string;
  updatedAt?: string;
  interactedAt?: string;
  active?: boolean;
}

export interface ThreadSearchMatchItem {
  id: string;
  title: string;
  updatedAt?: string;
  folderPaths?: string;
  snippets: string[];
}

export interface ThreadReadMessageItem {
  index: number;
  role: string;
  text: string;
}

export interface ThreadReadTocItem {
  index: number;
  role: string;
  preview: string;
  chars: number;
}

export interface ThreadListArgs {
  active_only?: boolean;
  project_filter?: string;
  search?: string;
  limit?: number;
  threadsDbPath?: string;
  zedStateDbPath?: string;
}

export interface ThreadActiveArgs {
  project_filter?: string;
  search?: string;
  limit?: number;
  threadsDbPath?: string;
  zedStateDbPath?: string;
}

export interface ThreadSearchArgs {
  query: string;
  project_filter?: string;
  include_subagents?: boolean;
  thread_count?: number;
  threadsDbPath?: string;
}

export interface ThreadReadArgs {
  thread_id: string;
  offset?: number;
  max_messages?: number;
  search?: string;
  include_tool_calls?: boolean;
  max_chars_per_message?: number;
  threadsDbPath?: string;
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

interface ActiveThreadRow {
  session_id: string;
  title: string;
  folder_paths?: string;
  interacted_at?: string;
  updated_at?: string;
  data_size?: number;
}

const THREAD_ID_RE = /^[a-f0-9-]{36}$/i;

const STOPWORDS = new Set(
  "a an and are as at be by for from how i in is it of on or the to was what when where which who why with".split(
    " ",
  ),
);

const TOC_THRESHOLD = 20;

function queryActiveThreads(options: {
  threadsDb: string;
  zedStateDb: string;
  project_filter?: string;
  search?: string;
  limit?: number;
}): ActiveThreadRow[] {
  const { threadsDb, zedStateDb } = options;
  if (!existsSync(zedStateDb) || !existsSync(threadsDb)) {
    return [];
  }

  const conditions = [
    "s.archived = 0",
    "s.session_id IS NOT NULL",
    "s.session_id != ''",
  ];

  if (options.project_filter) {
    const filter = options.project_filter.replace(/'/g, "''");
    conditions.push(`s.folder_paths LIKE '%${filter}%'`);
  }

  if (options.search) {
    const search = options.search.replace(/'/g, "''");
    conditions.push(
      `(s.title LIKE '%${search}%' OR t.summary LIKE '%${search}%')`,
    );
  }

  const limit = Math.min(options.limit || 20, 100);
  const whereClause = `WHERE ${conditions.join(" AND ")}`;

  try {
    const escapedStateDb = zedStateDb.replace(/'/g, "''");
    const sql = `ATTACH DATABASE '${escapedStateDb}' AS zed_state; SELECT s.session_id, COALESCE(NULLIF(s.title, ''), NULLIF(t.summary, ''), 'Untitled Conversation') as title, s.folder_paths, s.interacted_at, s.updated_at, length(t.data) as data_size FROM zed_state.sidebar_threads s LEFT JOIN threads t ON s.session_id = t.id ${whereClause} ORDER BY s.interacted_at DESC LIMIT ${limit};`;
    const result = execFileSync(
      "sqlite3",
      ["-json", "-readonly", threadsDb, sql],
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
      if (options.project_filter) {
        const filter = options.project_filter.replace(/'/g, "''");
        fallbackConditions.push(`folder_paths LIKE '%${filter}%'`);
      }
      if (options.search) {
        const search = options.search.replace(/'/g, "''");
        fallbackConditions.push(`title LIKE '%${search}%'`);
      }
      const sql = `SELECT session_id, COALESCE(NULLIF(title, ''), 'Untitled Conversation') as title, folder_paths, interacted_at, updated_at FROM sidebar_threads WHERE ${fallbackConditions.join(" AND ")} ORDER BY interacted_at DESC LIMIT ${limit};`;
      const result = execFileSync(
        "sqlite3",
        ["-json", "-readonly", zedStateDb, sql],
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

function mapActiveThreadRows(rows: ActiveThreadRow[]): ThreadSummaryItem[] {
  return rows.map((r) => ({
    id: r.session_id,
    title: r.title,
    ...(r.folder_paths != null ? { folderPaths: r.folder_paths } : {}),
    ...(r.updated_at != null ? { updatedAt: r.updated_at } : {}),
    ...(r.interacted_at != null ? { interactedAt: r.interacted_at } : {}),
    active: true,
  }));
}

function queryDb(sql: string, threadsDb: string): string {
  const result = execFileSync(
    "sqlite3",
    ["-json", "-readonly", threadsDb, sql],
    {
      encoding: "utf-8",
      maxBuffer: 10 * 1024 * 1024,
      timeout: 10000,
    },
  );
  return result.trim();
}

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

function readThreadData(
  threadId: string,
  threadsDb: string,
): (ThreadData & { title?: string }) | null {
  if (!THREAD_ID_RE.test(threadId)) {
    throw new Error(`Invalid thread ID: ${threadId}`);
  }

  // One sqlite3 process; blob comes back as hex on stdout, no temp files.
  const hex = execFileSync(
    "sqlite3",
    [
      "-readonly",
      threadsDb,
      `SELECT data_type, hex(data) FROM threads WHERE id = '${threadId}'`,
    ],
    { encoding: "utf-8", maxBuffer: 256 * 1024 * 1024, timeout: 10000 },
  ).trim();

  if (!hex) return null;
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

// ---------------------------------------------------------------------------
// Exported CLI command functions
// ---------------------------------------------------------------------------

export async function threadActive(
  args?: ThreadActiveArgs,
): Promise<CommandResult> {
  const threadsDb = getThreadsDbPath(args?.threadsDbPath);
  if (!existsSync(threadsDb)) {
    return cmdErr(
      `Zed threads database not found at: ${threadsDb}`,
      "DB_NOT_FOUND",
      1,
    );
  }

  const zedStateDb = getZedStateDbPath(args?.zedStateDbPath);
  const rows = queryActiveThreads({
    threadsDb,
    zedStateDb,
    project_filter: args?.project_filter,
    search: args?.search,
    limit: args?.limit,
  });

  return cmdOk(formatActiveThreads(rows), {
    threads: mapActiveThreadRows(rows),
  });
}

export async function threadList(
  args?: ThreadListArgs,
): Promise<CommandResult> {
  const threadsDb = getThreadsDbPath(args?.threadsDbPath);
  if (!existsSync(threadsDb)) {
    return cmdErr(
      `Zed threads database not found at: ${threadsDb}`,
      "DB_NOT_FOUND",
      1,
    );
  }

  if (args?.active_only) {
    const zedStateDb = getZedStateDbPath(args.zedStateDbPath);
    const rows = queryActiveThreads({
      threadsDb,
      zedStateDb,
      project_filter: args.project_filter,
      search: args.search,
      limit: args.limit,
    });

    return cmdOk(formatActiveThreads(rows), {
      threads: mapActiveThreadRows(rows),
    });
  }

  const limit = Math.min(args?.limit || 20, 100);

  let whereClause = "";
  const conditions: string[] = [];

  if (args?.project_filter) {
    const filter = args.project_filter.replace(/'/g, "''");
    conditions.push(`folder_paths LIKE '%${filter}%'`);
  }

  if (args?.search) {
    const search = args.search.replace(/'/g, "''");
    conditions.push(`summary LIKE '%${search}%'`);
  }

  if (conditions.length > 0) {
    whereClause = `WHERE ${conditions.join(" AND ")}`;
  }

  const sql = `SELECT id, summary, updated_at, created_at, folder_paths, length(data) as data_size FROM threads ${whereClause} ORDER BY updated_at DESC LIMIT ${limit}`;

  let raw: string;
  try {
    raw = queryDb(sql, threadsDb);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return cmdErr(
      `Failed to query threads database: ${message}`,
      "QUERY_ERROR",
      1,
    );
  }

  if (!raw) {
    return cmdOk("No threads found matching your criteria.", { threads: [] });
  }

  let rows: (ThreadRow & { data_size?: number })[];
  try {
    rows = JSON.parse(raw) as (ThreadRow & { data_size?: number })[];
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return cmdErr(
      `Failed to parse threads query result: ${message}`,
      "QUERY_ERROR",
      1,
    );
  }

  if (rows.length === 0) {
    return cmdOk("No threads found matching your criteria.", { threads: [] });
  }

  const lines = rows.map((r, i) => {
    const updated = r.updated_at
      ? new Date(r.updated_at).toLocaleString()
      : "unknown";
    const project = r.folder_paths || "unknown";
    const sizeKb = Math.round((r.data_size || 0) / 1024);
    const estMessages = Math.round((r.data_size || 0) / 2048) || "?";
    return `${i + 1}. **${r.summary}**\n   ID: \`${r.id}\`\n   Updated: ${updated} | Project: ${project} | ~${sizeKb}KB (~${estMessages} msgs)`;
  });

  const threads: ThreadSummaryItem[] = rows.map((r) => ({
    id: r.id,
    title: r.summary || "Untitled",
    ...(r.folder_paths != null ? { folderPaths: r.folder_paths } : {}),
    ...(r.updated_at != null ? { updatedAt: r.updated_at } : {}),
  }));

  return cmdOk(
    `## Zed Agent Thread History (${rows.length} threads)\n\n${lines.join("\n\n")}`,
    { threads },
  );
}

export async function threadSearch(
  args: ThreadSearchArgs,
): Promise<CommandResult> {
  const threadsDb = getThreadsDbPath(args.threadsDbPath);
  if (!existsSync(threadsDb)) {
    return cmdErr(
      `Zed threads database not found at: ${threadsDb}`,
      "DB_NOT_FOUND",
      1,
    );
  }

  const query = args.query.toLowerCase();
  const threadCount = Math.min(args.thread_count || 100, 500);

  const queryTerms = [...new Set(query.split(/\s+/).filter(Boolean))];
  if (queryTerms.length === 0) {
    return cmdErr("Search query must not be empty.", "QUERY_ERROR", 1);
  }

  const conditions: string[] = [];
  if (!args.include_subagents) {
    conditions.push("parent_id IS NULL");
  }
  if (args.project_filter) {
    const filter = args.project_filter.replace(/'/g, "''");
    conditions.push(`folder_paths LIKE '%${filter}%'`);
  }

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

  let raw: string;
  try {
    raw = queryDb(sql, threadsDb);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return cmdErr(
      `Failed to query threads database: ${message}`,
      "QUERY_ERROR",
      1,
    );
  }

  if (!raw) {
    return cmdOk("No threads found to search.", {
      query: args.query,
      matches: [],
    });
  }

  let rows: ThreadRow[];
  try {
    rows = JSON.parse(raw) as ThreadRow[];
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return cmdErr(
      `Failed to parse threads query result: ${message}`,
      "QUERY_ERROR",
      1,
    );
  }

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
      const data = readThreadData(row.id, threadsDb);
      if (!data) continue;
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
    return cmdOk(
      `No matches for "${args.query}" in ${rows.length} threads searched.`,
      {
        query: args.query,
        matches: [],
      },
    );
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
      ? `\n\n> _Showing top ${shown.length} of ${matches.length} matches. Refine the query or filter with \`super-dev thread search --project <name>\`._`
      : "";

  const matchItems: ThreadSearchMatchItem[] = shown.map((m) => ({
    id: m.id,
    title: m.summary || "Untitled",
    ...(m.updated_at != null ? { updatedAt: m.updated_at } : {}),
    ...(m.folder_paths != null ? { folderPaths: m.folder_paths } : {}),
    snippets: m.snippets,
  }));

  return cmdOk(
    `## Search Results for "${args.query}" (${matches.length} matches in ${rows.length} threads)\n\n${output.join("\n\n---\n\n")}${more}`,
    {
      query: args.query,
      matches: matchItems,
    },
  );
}

export async function threadRead(
  args: ThreadReadArgs,
): Promise<CommandResult> {
  const threadsDb = getThreadsDbPath(args.threadsDbPath);
  if (!existsSync(threadsDb)) {
    return cmdErr(
      `Zed threads database not found at: ${threadsDb}`,
      "DB_NOT_FOUND",
      1,
    );
  }

  const threadId = args.thread_id;
  const includeToolCalls = args.include_tool_calls || false;
  const searchFilter = args.search ? args.search.toLowerCase() : null;
  const maxCharsPerMessage = args.max_chars_per_message || 3000;
  const maxMessages = Math.min(args.max_messages || 20, 50);
  const hasExplicitOffset = args.offset != null;
  const offset = args.offset || 0;

  if (!THREAD_ID_RE.test(threadId)) {
    return cmdErr(
      "Invalid thread ID format. Expected a UUID like: 7875b92f-b4e1-4d9c-a196-a392573bbeab (find IDs with `super-dev thread list` or `super-dev thread search`).",
      "INVALID_THREAD_ID",
      1,
    );
  }

  let data: (ThreadData & { title?: string }) | null;
  try {
    data = readThreadData(threadId, threadsDb);
  } catch (readErr: unknown) {
    const message =
      readErr instanceof Error ? readErr.message : String(readErr);
    return cmdErr(
      `Failed to read thread ${threadId}: ${message}`,
      "QUERY_ERROR",
      1,
    );
  }

  if (!data) {
    return cmdErr(`Thread not found: ${threadId}`, "THREAD_NOT_FOUND", 1);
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
        `\n\n… [${omitted} lines / ${totalChars} chars omitted — run \`super-dev thread read ${threadId} --search "keyword"\` to find specific content]\n\n` +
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
    const matchSections: string[] = [];
    const matchMessages: ThreadReadMessageItem[] = [];
    const searchTerms = searchFilter.split(/\s+/).filter(Boolean);

    for (let i = 0; i < allMessages.length; i++) {
      const extracted = extractMessageText(allMessages[i]);
      if (!extracted) continue;

      const lowerText = extracted.text.toLowerCase();
      if (searchTerms.every((term) => lowerText.includes(term))) {
        const truncated = truncateText(extracted.text);
        matchSections.push(
          `## ${extracted.role} (message ${i + 1}/${totalCount})\n\n${truncated}`,
        );
        matchMessages.push({
          index: i + 1,
          role: extracted.role,
          text: truncated,
        });
      }
    }

    if (matchSections.length === 0) {
      return cmdOk(
        `# Thread: ${threadTitle} (${totalCount} messages)\n\nNo messages matched search: "${args.search}"`,
        {
          threadId,
          title: threadTitle,
          totalMessages: totalCount,
          mode: "messages" as const,
          messages: [],
        },
      );
    }

    const capped = matchSections.slice(0, 30);
    const cappedMessages = matchMessages.slice(0, 30);
    const note =
      matchSections.length > 30
        ? `\n\n> _Showing 30 of ${matchSections.length} matching messages._`
        : "";

    return cmdOk(
      `# Thread: ${threadTitle} (${totalCount} messages, ${matchSections.length} matched "${args.search}")\n\n${capped.join("\n\n---\n\n")}${note}`,
      {
        threadId,
        title: threadTitle,
        totalMessages: totalCount,
        mode: "messages" as const,
        messages: cappedMessages,
      },
    );
  }

  // MODE 2: TOC
  if (totalCount > TOC_THRESHOLD && !hasExplicitOffset) {
    const tocLines: string[] = [];
    const tocItems: ThreadReadTocItem[] = [];

    for (let i = 0; i < allMessages.length; i++) {
      const extracted = extractMessageText(allMessages[i]);
      if (!extracted) continue;

      const size = sizeLabel(extracted.text.length);
      const warn = extracted.text.length > 3000 ? " ⚠" : "";
      const preview = tocPreview(extracted.text);
      tocLines.push(
        `| ${String(i + 1).padStart(3)} | ${extracted.role.padEnd(5)} | ${preview.padEnd(90)} | ${(size + warn).padStart(8)} |`,
      );
      tocItems.push({
        index: i + 1,
        role: extracted.role,
        preview,
        chars: extracted.text.length,
      });
    }

    const header =
      `| #   | Role  | Preview${" ".repeat(83)} | Size     |\n` +
      `|-----|-------|${"-".repeat(90)}|----------|`;

    return cmdOk(
      `# Thread: ${threadTitle} (${totalCount} messages)\n\n` +
        `${header}\n${tocLines.join("\n")}\n\n` +
        `> **To read messages:** run \`super-dev thread read ${threadId} --offset 0 --max-messages 10\`.\n` +
        `> **To find specific content:** run \`super-dev thread read ${threadId} --search "keyword"\`.\n` +
        `> ⚠ = large message (pasted logs, etc.) — will be auto-truncated when read.`,
      {
        threadId,
        title: threadTitle,
        totalMessages: totalCount,
        mode: "toc" as const,
        messages: tocItems,
      },
    );
  }

  // MODE 3: Read
  const slice = allMessages.slice(offset, offset + maxMessages);
  const messageSections: string[] = [];
  const messageItems: ThreadReadMessageItem[] = [];

  for (let i = 0; i < slice.length; i++) {
    const extracted = extractMessageText(slice[i]);
    if (!extracted) continue;
    const truncated = truncateText(extracted.text);
    const index = offset + i + 1;
    messageSections.push(
      `## ${extracted.role} (message ${index}/${totalCount})\n\n${truncated}`,
    );
    messageItems.push({
      index,
      role: extracted.role,
      text: truncated,
    });
  }

  const showingStart = offset + 1;
  const showingEnd = Math.min(offset + maxMessages, totalCount);
  const paginationNote =
    totalCount > showingEnd
      ? `\n\n> _Showing messages ${showingStart}–${showingEnd} of ${totalCount}. Run \`super-dev thread read ${threadId} --offset ${showingEnd}\` to continue._`
      : totalCount > maxMessages
        ? `\n\n> _Showing messages ${showingStart}–${showingEnd} of ${totalCount}._`
        : "";

  return cmdOk(
    `# Thread: ${threadTitle} (${totalCount} messages)\n\n${messageSections.join("\n\n---\n\n")}${paginationNote}`,
    {
      threadId,
      title: threadTitle,
      totalMessages: totalCount,
      mode: "messages" as const,
      messages: messageItems,
    },
  );
}
