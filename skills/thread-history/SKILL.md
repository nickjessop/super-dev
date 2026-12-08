---
name: thread-history
description: "Use when the user asks about past Zed agent conversations, previous decisions, prior debugging sessions, or open sidebar threads, or when you need historical context from earlier sessions. Searches and reads Zed's local thread database via the `super-dev thread` CLI."
---

# Thread History

Search and inspect past Zed agent conversations and currently open sidebar threads stored in Zed's local thread database using the `super-dev thread` CLI.

## CLI Reference

All commands accept `--json` for structured machine-readable output.

```bash
# List recent threads (supports filtering by open sidebar state, project folder, or title text)
super-dev thread list [--active-only] [--project <filter>] [--search <text>] [--limit <n>]

# List currently open/active sidebar threads across Zed workspaces
super-dev thread active [--project <filter>] [--search <text>] [--limit <n>]

# Full-text search across decompressed message content of recent threads
super-dev thread search "<query>" [--project <filter>] [--include-subagents] [--count <n>]

# Read a thread by UUID (returns a TOC by default if the thread has >20 messages)
super-dev thread read <threadId> [--offset <n>] [--max-messages <n>] [--search <text>] [--include-tool-calls] [--max-chars <n>]
```

## Workflow

Follow a narrow-then-read workflow so you find exact historical context without flooding your context window:

### 1. Find candidate threads

Pick the narrowest discovery command for the question:

- **Open sidebar threads** ("what chats do I have open?", "check my other tab"):
  ```bash
  super-dev thread active --project <repo-name>
  ```
- **Recent threads by recency or title** ("what did we work on yesterday?", "find the auth refactor chat"):
  ```bash
  super-dev thread list --project <repo-name> --search "<keyword>" --limit 20
  ```
  Pass `--active-only` if you only want unarchived sidebar threads.
- **Specific symbol, error, file, or decision inside messages** ("where did we discuss `merge-state.json`?", "why did we drop Redis?"):
  ```bash
  super-dev thread search "<query>" --project <repo-name>
  ```
  - Omit `--project` only when the discussion may have happened in a different workspace.
  - Pass `--count <n>` to widen the scan window if the conversation is older.
  - Pass `--include-subagents` only if the detail might live solely inside a spawned sub-agent thread.

### 2. Inspect a thread without blowing up context

Call `super-dev thread read <threadId>`:

- **Small threads (<= 20 messages)**: returns the full conversation directly.
- **Large threads (> 20 messages)**: returns a **Table of Contents (TOC)** with message positions and previews rather than dumping everything.

### 3. Read targeted slices

From the TOC (or directly on a large thread), narrow down to only the relevant messages:

- **Filter by keyword** (fastest way to pull specific evidence with message positions):
  ```bash
  super-dev thread read <threadId> --search "<keyword>"
  ```
- **Read a specific message range** around a TOC entry or search hit:
  ```bash
  super-dev thread read <threadId> --offset <startIndex> --max-messages 15
  ```
- **Control verbosity**:
  - Leave `--include-tool-calls` **off** by default — tool payloads are large and rarely needed unless inspecting exact command output or edits.
  - Use `--max-chars <n>` to cap long messages (e.g. stack traces or logs) when skimming.
  - Add `--json` when you need exact fields (timestamps, IDs, folder paths, message indices) for structured parsing.

## Practical Guidelines

- **Scope by project first**: Pass `--project <repo-name>` whenever the question belongs to the current repository to avoid noise from unrelated workspaces.
- **Prefer `search` over guessing titles**: Thread titles are short summaries; `super-dev thread search` decompresses and searches the actual message bodies.
- **Cite your sources**: When answering the user from historical threads, reference the thread title/date (and thread ID if helpful) so they can jump back to it or verify recency.
- **Distinguish history from current code**: Past threads capture what was true *then*. If the user asks about current behavior, verify claims against the live files in the workspace.
