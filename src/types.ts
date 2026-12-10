// Shared type definitions for super-dev.

import type { z } from "zod";

// ---------------------------------------------------------------------------
// CLI command primitives
// ---------------------------------------------------------------------------

/** Standard CLI command result carrying human text and structured JSON payload */
export interface CommandResult<
  T extends Record<string, unknown> = Record<string, unknown>,
> {
  ok: boolean;
  text: string;
  data?: T;
  errorCode?: string;
  exitCode?: number;
}

/** Optional live output streams for long-running shell gates */
export interface GateStream {
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
}

/** Context object passed to CLI command handlers */
export interface CliContext {
  readonly projectRoot: string;
  readonly json: boolean;
  readonly stream?: GateStream;
}

// ---------------------------------------------------------------------------
// MCP tool primitives (used by interactive MCP tools: arch_view, voice_mode)
// ---------------------------------------------------------------------------

/** MCP text content item */
export interface TextContent {
  type: "text";
  text: string;
}

/** Standard MCP tool handler result */
export interface ToolResult {
  content: TextContent[];
  isError?: boolean;
}

/** Context object passed to every tool handler */
export interface AppContext {
  readonly projectRoot: string;
}

/** Tool definition shape exported by all lib modules */
export interface ToolDef {
  name: string;
  description: string;
  schema: Record<string, z.ZodType>;
  handler: (
    args: Record<string, unknown>,
    ctx: AppContext,
  ) => Promise<ToolResult>;
}

// ---------------------------------------------------------------------------
// Spec state (.specs/<name>/state.json)
// ---------------------------------------------------------------------------

export type SpecPhase =
  | "requirements"
  | "design"
  | "tasks"
  | "implementation"
  | "done";

export interface SpecState {
  phase: SpecPhase;
  approved: {
    requirements: boolean;
    design: boolean;
    tasks: boolean;
  };
  description: string;
  createdAt: string;
  adoptedAt?: string;
  autoCommit?: boolean;
  specVersion?: number;            // 2 for new specs, absent for legacy
  specType?: "feature" | "bugfix"; // absent means "feature"
}

// ---------------------------------------------------------------------------
// Upstream config (.super-dev/config.json `upstream` section, legacy .upstream/config.json)
// ---------------------------------------------------------------------------

/**
 * Legacy per-path policy map. Still read for existing configs; new configs
 * should use `paths` (UpstreamPathRule[]) instead.
 */
export interface UpstreamPolicies {
  always_ours: string[];
  always_theirs: string[];
  manual_review: string[];
}

/**
 * Per-path merge rule. `paths` is the canonical way to express per-path
 * policy in `.super-dev/config.json` (under `upstream`).
 */
export interface UpstreamPathRule {
  path: string;
  policy: "ours" | "theirs" | "manual-review";
  why?: string;
}

/**
 * A verification gate. A plain string passes when the command exits 0. The
 * object form can also require empty stdout or a substring in stdout+stderr.
 */
export type UpstreamVerifyCommand =
  | string
  | { command: string; expect_empty?: boolean; expect_output?: string };

/** Optional condition under which a temporary fix may be removed. */
export interface UpstreamTempFixRemoveWhen {
  /** Upstream commit expected to contain the real fix. */
  upstreamCommit?: string;
  /** Upstream pull request number expected to contain the real fix. */
  pr?: number;
  /** Upstream issue reference (free-form, e.g. "org/repo#123"). */
  issue?: string;
  /** Upstream version expected to contain the real fix. */
  version?: string;
  /** Free-text removal note. */
  note?: string;
}

/**
 * A temporary local fix to upstream code. Tracked only in the config
 * registry: nothing is ever written into source files.
 */
export interface UpstreamTempFix {
  id: string;
  reason: string;
  /** Full fix SHAs. Primary locator; files are derived from them, never stored. */
  commits: string[];
  removeWhen?: UpstreamTempFixRemoveWhen;
  /** Regression test reproducing the bug. Exit 0 means the bug is absent. */
  testCommand?: string;
  /** ISO timestamp of when the entry was registered. */
  addedAt?: string;
}

/** Verdict on whether a temporary fix is still needed after upstream changes. */
export type TempFixVerdict = "obsolete" | "likely-obsolete" | "needs-review" | "still-needed" | "unknown";

/** Result of assessing one temporary fix against incoming upstream changes. */
export interface TempFixAssessment {
  id: string;
  verdict: TempFixVerdict;
  /** Human-readable evidence for every check that ran. */
  evidence: string[];
  /** Files touched by the fix commits. */
  files: string[];
  /** Fix files that upstream also changed in the compared range. */
  overlappingFiles: string[];
  patchIdMatches: { fixSha: string; upstreamSha: string }[];
  /** Fix commits without an identical upstream patch whose changes upstream's tree already contains. */
  contentMatches: string[];
  referenceLanded: { kind: "commit" | "pr"; ref: string; upstreamSha?: string } | null;
  test: {
    ran: boolean;
    result?:
      | "passed-without-fix"
      | "failed-without-fix"
      | "fails-with-fix"
      | "revert-conflict"
      | "setup-failed"
      | "skipped";
    detail?: string;
  };
}

export interface UpstreamConfig {
  /** Git remote name. Defaults to "upstream" when the file omits it. */
  remote: string;
  /** Upstream branch. Defaults to "main" when the file omits it. */
  branch: string;
  /** Legacy form of `paths`, still read for existing configs. */
  policies: UpstreamPolicies;
  categories: Record<string, string[]>;
  reTimestampMigrations?: boolean;
  /** Per-path rules. Merged with legacy `policies` when deciding a file's policy. */
  paths?: UpstreamPathRule[];
  /**
   * Last-synced upstream commit. Needed when upstream rewrote its history so
   * `git merge-base` no longer finds the previous sync point.
   */
  base?: string;
  /** Verification gates run by upstream_verify. */
  verify?: UpstreamVerifyCommand[];
  /**
   * Gates run by start_merge on the pre-merge commit, before any branch is
   * created or anything is merged (e.g. capturing screenshot baselines). A
   * failing gate, or one that modifies tracked files, stops the merge start.
   * Gates see SUPER_DEV_UPSTREAM_PHASE=baseline; verify gates see `verify`.
   */
  baseline?: UpstreamVerifyCommand[];
  /**
   * Globs, relative to the project root, matching diff artifacts the gates
   * write (e.g. `test-results/**\/*-diff.png`). upstream_verify lists them and
   * upstream_complete refuses until the user has approved each one. Start each
   * glob with a fixed directory: the scan walks only that directory, so a glob
   * that starts with a wildcard walks the whole project on every call.
   */
  artifacts?: string | string[];
  verify_timeout_ms?: number;
  /** Directory holding SQL migrations. Defaults to "supabase/migrations". */
  migrationsDir?: string;
  /**
   * Registry of temporary local fixes to upstream code that may become
   * obsolete when upstream lands its own fix. `upstream status` reports a
   * verdict per entry; removal is always the user's decision.
   */
  tempFixes?: UpstreamTempFix[];
  /**
   * Makes `upstream verify` run the regression-test check for every temp fix
   * that has a testCommand (in a throwaway git worktree with the fix reverted).
   */
  verifyTempFixes?: boolean;
  /** Unknown keys (e.g. `_comment`) are kept as-is. */
  [key: string]: unknown;
}

// ---------------------------------------------------------------------------
// Super Dev unified config (.super-dev/config.json)
// ---------------------------------------------------------------------------

export interface SuperDevArchConfig {
  source: string;      // default: "docs/architecture"
  reference: string;   // default: "AGENTS.md"
}

export interface SuperDevConfig {
  architecture?: Partial<SuperDevArchConfig>;
  upstream?: UpstreamConfig;
}

// ---------------------------------------------------------------------------
// Architecture Viewer Data Models & Events
// ---------------------------------------------------------------------------

export interface DiagramSection {
  id: string;          // e.g. "5" or "placement-chain"
  title: string;       // e.g. "5. Placement Chain"
  status?: string;     // e.g. "new", "existing", "deprecated"
  summary?: string;    // Brief description
  rawContent: string;  // Full section markdown
}

export interface ArchitectureDiagram {
  id: string;          // Filename without .md (e.g. "credit-pipeline")
  filename: string;    // Filename with .md (e.g. "credit-pipeline.md")
  title: string;       // Display title from frontmatter or first # Heading
  mermaid: string;     // Mermaid diagram source code
  sections: Record<string, DiagramSection>; // Keyed by section ID/title
  updatedAt: number;   // Timestamp of file mtime
}

export interface ViewerInitialPayload {
  activeId: string;
  projectName?: string;
  diagrams: ArchitectureDiagram[];
}

export type ArchServerEvent =
  | { type: "file_change"; id: string; diagram: ArchitectureDiagram }
  | { type: "dir_change"; diagrams: ArchitectureDiagram[] };

export interface CommentMessage {
  id: string;
  author: "user" | "agent";
  text: string;
  createdAt: number;
}

export interface CommentThread {
  id: string;
  doc: string;          // e.g. "overview.md"
  nodeId?: string;      // e.g. "Queue" or "API Gateway"
  x: number;            // Normalized canvas coordinate X
  y: number;            // Normalized canvas coordinate Y
  status: "open" | "resolved";
  messages: CommentMessage[];
  createdAt: number;
  updatedAt: number;
}

export interface CommentsDocumentPayload {
  doc: string;
  threads: CommentThread[];
}

export interface NodeContext {
  nodeId: string;
  label?: string;
  statusClass?: string;       // e.g. "existing" | "new" | "deprecated"
  upstreamNodes: string[];     // nodes pointing to this node
  downstreamNodes: string[];   // nodes this node points to
}

export interface ThreadListenEvent {
  event: "comment_added" | "session_ended" | "timeout";
  thread?: CommentThread;
  latestMessage?: CommentMessage;
  context?: {
    doc: string;
    diagramTitle: string;
    mermaid: string;
    node?: NodeContext;
    section?: DiagramSection;
  };
}

export type ArchDiscussEvent =
  | { type: "comment_added"; thread: CommentThread }
  | { type: "agent_typing"; commentId: string }
  | { type: "agent_reply"; commentId: string; message: CommentMessage }
  | { type: "thread_resolved"; commentId: string }
  | { type: "session_ended"; summary: string }
  | { type: "agent_status"; listening: boolean; sessionEnded?: boolean };

export interface ArchitectureDiscussionFrontmatter {
  title: string;
  date: string;
  doc: string;
  nodes: string[];
  summary: string;
}

export interface ArchitectureDiscussionRecord {
  filename: string;
  filePath: string;
  frontmatter: ArchitectureDiscussionFrontmatter;
  content: string;
}

// ---------------------------------------------------------------------------
// Upstream merge state (.super-dev/merge-state.json)
// ---------------------------------------------------------------------------

export interface MergeState {
  branch: string;
  previousBranch: string;
  remote: string;
  remoteBranch: string;
  startedAt: string;
  conflicts: string[];
  allChangedFiles: string[];
  resolved: Record<string, true>;
  status: "in_progress" | "no_conflicts";
  /** Upstream commit being merged. */
  upstreamSha?: string;
  /** Merge base used for the three-way merge. */
  base?: string;
  baseSource?: "config" | "argument" | "merge-base";
  /** False when the merge ran in place on an existing branch. Absent in old states means true. */
  createdBranch?: boolean;
  strategy?: "merge";
  /**
   * Diff artifacts the user approved, keyed by path relative to the project
   * root (forward slashes), valued by the sha256 of the content approved. An
   * artifact whose content changed since needs approving again.
   */
  approvedArtifacts?: Record<string, string>;
  /**
   * The config's `artifacts` globs as they were when the merge started.
   * upstream_verify and upstream_complete enforce these together with any in
   * the live config, so editing or breaking the config mid-merge cannot drop
   * the approval gate.
   */
  artifactGlobs?: string[];
}

// ---------------------------------------------------------------------------
// Thread data (Zed threads.db)
// ---------------------------------------------------------------------------

export interface ThreadRow {
  id: string;
  summary: string;
  updated_at: string;
  folder_paths?: string;
  created_at?: string;
}

/** Content parts within a message — intentionally loose since Zed's format varies */
export type ContentPart =
  | string
  | { Text: string }
  | { ToolUse: unknown }
  | { ToolResult: unknown }
  | { Thinking: unknown };

export interface ThreadMessage {
  User?: { content: ContentPart[] };
  Agent?: { content: ContentPart[] };
}

export interface ThreadData {
  messages: ThreadMessage[];
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

export function ok(text: string): ToolResult {
  return { content: [{ type: "text", text }] };
}

export function err(text: string): ToolResult {
  return { content: [{ type: "text", text }], isError: true };
}

export function cmdOk<T extends Record<string, unknown>>(
  text: string,
  data?: T,
): CommandResult<T> {
  return { ok: true, text, data, exitCode: 0 };
}

export function cmdErr(
  text: string,
  errorCode = "ERROR",
  exitCode = 1,
): CommandResult {
  return { ok: false, text, errorCode, exitCode };
}
