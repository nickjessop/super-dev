<p align="center">
  <img src=".github/logo.png" alt="Super Dev" width="500">
</p>
<p align="center">
  Give your dev workflow super powers.
</p>

Super Dev is an [MCP server](https://modelcontextprotocol.io/) for **Zed** that adds structured planning, deep code review, and design workflows on top of your AI coding agent.

🔨 **Spec-driven development**: go from idea to implementation with structured requirements → design → tasks phases

🔍 **Code review**: adversarial dual-track review with architecture audit and security/logic hunt (Zed skills)

🐛 **Bug hunting**: multi-stage vulnerability discovery with parallel hunters and adversarial validation (Zed skills)

🎨 **Living design system**: auto-building, bottom-up design system that captures rules and Good vs Bad / Anti-Pattern pairs as you build UI (Zed skill)

📊 **Architecture viewer & canvas discussion**: interactive multi-diagram canvas with pan/zoom, live reload, side-by-side node inspector, bidirectional canvas commenting, and ADR history (`/arch`)

✅ **Task tracking**: lightweight todo lists for ad-hoc multi-step work outside of specs

🔄 **Self-updating**: sync skills, pull latest, and rebuild from any project with a single command

🧵 **Conversation history**: search and reference past coding sessions

🔊 **Voice mode**: hands-free TTS feedback with Siri neural voices (macOS)

🔀 **Upstream merges**: policy-based conflict resolution for forks

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

---

## Quick Start

```bash
git clone https://github.com/nickjessop/super-dev.git
cd super-dev
npm install
```

`npm install` automatically builds the project via the `prepare` script.

Then install the Zed skills:

```bash
# From within Zed, run /super-dev-update
# Or manually symlink skills into ~/.agents/skills/
```

## Setup

Add to your project's `.zed/settings.json`:

```json
{
  "context_servers": {
    "super-dev": {
      "command": "/path/to/super-dev/run.sh",
      "args": []
    }
  }
}
```

> **Why `run.sh`?** GUI-launched editors don't inherit your shell's nvm/fnm setup. The wrapper sources your shell profile so Node resolves correctly. You can also point directly at `node /path/to/super-dev/dist/index.js` if your PATH is set up.

### Project Root Resolution

The server determines which project it's operating on (in priority order):

1. `SUPER_DEV_PROJECT_ROOT` env var
2. MCP `roots/list`: asks Zed for workspace roots
3. `process.cwd()` fallback

When multiple workspace roots are detected (e.g. multiple projects open in the same Zed window), project-scoped tools return a structured error with the detected roots and a ready-to-copy `SUPER_DEV_PROJECT_ROOT` snippet. Set the env var to resolve the ambiguity.

### Disabling Features

All features are enabled by default. Disable what you don't need with the `SUPER_DEV_DISABLE` env var to reduce tool clutter and context overhead:

```json
{
  "context_servers": {
    "super-dev": {
      "command": "/path/to/super-dev/run.sh",
      "env": {
        "SUPER_DEV_DISABLE": "voice,upstream,threads"
      }
    }
  }
}
```

| Group | Tools | Prompts |
|-------|-------|--------|
| `spec` | spec_create, spec_read, spec_status, spec_approve, spec_task_complete, spec_analyze | /spec-plan, /spec-execute |
| `update` | super_dev_update | /super-dev-update |
| `rules` | rule:// resources | — |
| `threads` | thread_active, thread_list, thread_read, thread_search | — |
| `voice` | voice_mode | /toggle-voice-mode |
| `upstream` | upstream_status + all merge tools | /upstream-merge |
| `todo` | todo_write, todo_read, todo_clear | — |
| `arch` | arch_view | /arch |

## Quick Reference

### Slash Commands

| Command | Purpose |
|---------|---------|
| `/agent-collab` | Orchestrate autonomous multi-turn debate/collaboration between sub-agents |
| `/arch` | Launch architecture viewer and conduct interactive canvas discussion session with live speech bubbles and ADR archiving |
| `/spec-plan` | Drive a requirements → design → tasks workflow with idea pressure-testing and web research |
| `/spec-execute` | Orchestrate implementation using sub-agents for each task |
| `/super-dev-update` | Sync skills, pull latest, and rebuild |
| `/toggle-voice-mode` | Enable/disable TTS voice feedback |
| `/upstream-merge` | Guided upstream merge workflow |

### Tools

| Tool | Purpose |
|------|--------|
| `spec_create` | Scaffold a new spec (feature or bugfix) with requirements/design/tasks |
| `spec_read` | Read a spec file (requirements, design, or tasks) |
| `spec_status` | List all specs or get details on one |
| `spec_approve` | Approve current phase and advance to the next |
| `spec_task_complete` | Mark a task complete; parent tasks auto-commit |
| `spec_analyze` | Analyze requirements for quality issues (ambiguity, conflicts, completeness, testability) |
| `arch_view` | Launch interactive architecture diagram viewer in browser with multi-diagram sidebar, pan/zoom canvas, live reload, node inspector, live canvas discussion, and ADR history |
| `thread_active` | List open/active sidebar threads across all workspaces with live status |
| `thread_list` | List recent Zed agent conversation threads (supports `active_only`) |
| `thread_read` | Read a thread by ID with pagination and search |
| `thread_search` | Full-text search across conversation content |
| `voice_mode` | Toggle TTS with macOS speech synthesis |
| `super_dev_update` | Sync Zed skills, pull latest from git, and rebuild |
| `upstream_status` | Check upstream status, initialize config, or start a merge |
| `todo_write` | Create or update a todo list for ad-hoc multi-step tasks |
| `todo_read` | Read a todo list by ID, or list all todo lists |
| `todo_clear` | Clear todo lists by ID, completed-only, or all |

Upstream merge-resolution tools (`upstream_categorize_changes`, `upstream_resolve_file`, `upstream_resolve_batch`, `upstream_diff_file`, `upstream_verify`, `upstream_complete`, `upstream_abort`) appear only during active merges.

### Resources

Every rule in `.rules/` is exposed as a `rule://<name>` MCP Resource. Agents also read conventions directly using standard file inspection (`AGENTS.md`, `CLAUDE.md`, `.rules/`).

---

## Features

### Spec-Driven Development

Go from a rough idea to shipped code with structured phases and approval gates.

1. **`/spec-plan`**: describe your feature (or bug). The agent pressure-tests the idea, does web research, and helps you think through edge cases before any code is written.
2. **`spec_create`**: scaffolds `.specs/<name>/` in your project with `requirements.md`, `design.md`, `tasks.md`, and `state.json`. Supports two variants:
   - **Feature** (default): functional/non-functional requirements in EARS notation
   - **Bugfix** (`specType: "bugfix"`): Bug Condition / Preservation Checks / Fix Checks template
3. **Requirements → Design → Tasks**: each phase must be explicitly approved before the next unlocks. Approval runs validation checks:
   - **Format validation**: verifies required sections exist per phase and spec type
   - **Coverage validation**: bidirectional check that every requirement criterion is cited by at least one task, and every task reference resolves to a real criterion
   - **`spec_analyze`**: checks for ambiguity, conflicts, completeness gaps, solution leakage, and testability — surfacing findings as A/B questions you answer before approval
4. **`/spec-execute`**: orchestrates implementation by delegating tasks to sub-agents. Tasks are organized into **waves** (dependency graph) with **tiers** (`[T1]`/`[T2]`/`[T3]`) for proportional verification effort. The main thread stays clean for coordination while sub-agents do the coding.
5. **Auto-commit**: when a parent task is marked complete, the agent automatically commits the work with a conventional commit message. Opt out per-spec with `autoCommit: false`.

Specs live in `.specs/<name>/` in the consuming project (gitignored by default).

### Code Review

> **Zed skill** — lives in `skills/code-review/`, auto-detected by the agent or invoked via `/code-review`. No MCP server dependency.

Adversarial dual-track review that runs two independent analysis passes and synthesizes the results:

- **Track A — Quality & Architecture**: senior-engineer review covering correctness, performance, error handling, naming, and maintainability. Searches the web for similar implementations and official documentation to validate patterns.
- **Track B — Hunt & Disprove**: adversarial pass that actively tries to break the code — looking for security vulnerabilities, race conditions, edge cases, and logic flaws. Forms hypotheses and attempts to disprove them.
- **Consensus synthesis**: merges findings from both tracks, resolves disagreements, and delivers a unified report with what's done well, what's concerning, and concrete recommendations.

### Bug Hunting

> **Zed skills** — `skills/bug-hunt/` and `skills/bug-hunt-diff/`, invoked via `/bug-hunt` and `/bug-hunt-diff` or auto-detected. No MCP server dependency.

Two skills for proactive vulnerability discovery:

**`/bug-hunt`**: deep, multi-stage sweep across the codebase. Runs 8 stages with parallel hunters, adversarial validation, and exploit chaining. Supports quick/standard/deep scan modes. Stack-agnostic.

**`/bug-hunt-diff`**: lightweight, diff-scoped variant. Runs on uncommitted changes or the last commit. Use after finishing a feature for a fast security/logic pass. Also used as Track B of `/code-review`.

### Living Design System

> **Zed skill** — lives in `skills/design-system/`, invoked via `/design-system` or auto-detected when UI rules, sizing, or copy patterns are discussed. No MCP server dependency.

An auto-building, bottom-up design system that captures concrete UI conventions, component pairing rules, and copy standards as you develop:

- **Material Design 3 (M3) Hierarchy**: Organizes rules under `docs/design-system/` into `INDEX.md`, `foundations.md`, `components.md`, `patterns.md`, and `copy.md`.
- **Good vs. Bad / Anti-Pattern Pairs**: Every documented rule pairs the mistake (what AI typically outputs) with the exact expected implementation or copy standard.
- **Autonomous Capture**: When you correct styling, align heights (e.g. inline inputs + buttons), or adjust copy tone during chat, the agent records the rule automatically.
- **Pre-flight & Audit**: Agents consult `INDEX.md` and category files before writing UI code, preventing drift and repetitive corrections across sessions.

### Project Rules & Convention Cascade

Project standards live in standard files (`AGENTS.md`, `CLAUDE.md`, `DESIGN.md`, or the `.rules/` directory). Agents discover and inspect them directly using standard file reading without requiring extra tool round-trips.

Rules in `.rules/` are also exposed as `rule://<name>` MCP resources for clients that support active resource binding. Each rule can have YAML front-matter:

```yaml
---
description: TypeScript conventions and strict mode patterns
fileMatchPattern: "src/**/*.ts"
---
```

### Conversation History

Search and read past Zed agent threads directly from the agent panel. Useful for recovering context from previous sessions, finding where a decision was made, or referencing past work.

> **macOS only.** Reads from Zed's `threads.db` SQLite database with zstd decompression and `0-stable/db.sqlite` for active sidebar state.

- **`thread_active`**: view currently open, unarchived chats across all Zed workspaces, with titles, projects, and last-interaction times.
- **`thread_list`**: browse recent threads with summaries, timestamps, and project folders. Filter by project, search query, or `active_only: true`.
- **`thread_search`**: full-text search across conversation content and titles. Decompresses zstd-compressed thread data and searches the actual messages. Scans the 100 most recent threads (`thread_count`, max 500) plus older threads whose title matches. Threads matching at least half the query's non-stopword terms are returned, ranked by terms matched, then title match, then recency. Sub-agent threads are excluded unless `include_subagents: true`.
- **`thread_read`**: read a specific thread. Large threads (20+ messages) return a table of contents first; use offset or search to navigate to specific sections. Supports message truncation to manage context usage.

### Multi-Agent Collaboration (`/agent-collab`)

Work out tough architectural decisions, API contracts, refactors, or bug investigations autonomously using Zed's native `spawn_agent`.

- Initiates a 2-to-3 round structured debate between specialized personas (e.g. Systems Architect vs SRE, Backend vs Frontend, Builder vs Adversary).
- Uses `session_id` to maintain stateful context across turns for each sub-agent without human copy-pasting.
- Synthesizes findings into an ADR-style deliverable with agreed direction, accepted trade-offs, and concrete next steps.
- Can ingest context from existing or active threads via `thread_active` and `thread_read`.

### Voice Mode

Hands-free TTS feedback using macOS speech synthesis. Run `/toggle-voice-mode` or call the `voice_mode` tool directly.

> **macOS only.** Monitors the conversation database and uses the macOS `say` command.

- Uses the macOS `say` command with support for Siri neural voices (via the "system" voice option)
- Spawns a detached watcher process that monitors the conversation file for new agent responses
- Scoped to the current project to prevent cross-project interference
- Skips reading sub-agent results by default to avoid noise during multi-agent workflows
- Interrupts active speech immediately when you send a new message

Configure via env vars in your Zed settings: `SUPER_DEV_VOICE` (voice name), `SUPER_DEV_VOICE_RATE` (words per minute), `SUPER_DEV_SPEECH_MODE` (summary or full).

### Upstream Merges

For projects that fork or customize an upstream template repository. Run `/upstream-merge` to start a guided merge workflow.

**Setup**: call `upstream_status` with `remote_url` to add the git remote and record the config under the `upstream` key in `.super-dev/config.json`. `.super-dev/config.json` is the unified, committable project config: Super Dev preserves unknown keys (such as `_comment` or `architecture`) and maintains `.super-dev/.gitignore` automatically so ephemeral files (`merge-state.json`, `comments/`, `flags.json`, `config.local.json`) stay untracked without putting `.super-dev/` in the repository's root `.gitignore`. For backwards compatibility, legacy `.upstream/config.json` and `.zed/super-dev/config.json` files are still read as fallbacks (resolution order: `.super-dev/config.json` → `.upstream/config.json` → `.zed/super-dev/config.json`). The file can be hand-written; `remote` defaults to `upstream` and `branch` to `main`.

- **paths**: per-path merge policy, `[{ "path": "<glob>", "policy": "ours" | "theirs" | "manual-review", "why": "..." }]`. `ours` keeps your version, `theirs` takes upstream, `manual-review` always stops and asks. The `why` text is shown for manual-review files.
- **policies** (legacy): the older map form, `{ "always_ours": [...], "always_theirs": [...], "manual_review": [...] }`. It is still read and merged with `paths` so existing configs keep working, but new configs should use `paths`.
- **base**: the upstream commit you last synced. Only needed when upstream rewrote its history and `git merge-base` finds a very old commit. The tool then three-way merges against `base` and records a normal merge with upstream as the second parent, so later syncs find the right merge-base on their own and `base` goes stale harmlessly.
- **verify**: gates for `upstream_verify`. Each entry is a shell string (passes on exit 0) or `{ "command", "expect_empty": true, "expect_output": "..." }`. Defaults to typecheck and lint for the detected package manager. `verify_timeout_ms` defaults to 600000. These commands run through a shell by design, because they come from your committed config; all git calls run without a shell.
- **baseline**: gates run by `start_merge` on the pre-merge commit, before any branch is created or anything is merged, in the same format as `verify`. Use them to capture whatever the verify gates compare against, such as screenshot baselines. If a baseline gate fails, modifies tracked files, commits or switches branches, the merge does not start and the tool changes nothing. Every gate gets a `SUPER_DEV_UPSTREAM_PHASE` environment variable (`baseline` or `verify`), so one script can serve both phases.
- **artifacts**: a glob or array of globs, relative to the project root, matching the diff artifacts your gates write (for example `test-results/**/*-diff.png`). `upstream_verify` lists every match with its absolute path and approval status, and does not report success while any is unapproved. `upstream_complete` refuses to commit until the user has approved each one, passed in `approve_artifacts`. Approval is tied to the artifact's content hash, so an artifact regenerated with different content needs approving again. Gates should delete stale artifacts from earlier runs themselves. Start each glob with a fixed directory, as in the example: the scan walks only that directory (skipping `.git` and `node_modules`), so a glob such as `**/*-diff.png` walks the whole project on every `upstream_verify` and `upstream_complete`. A leading `./` is ignored. The globs are recorded when the merge starts, and both tools keep enforcing them even if `artifacts` is edited or removed mid-merge. An `artifacts` value that is present but invalid is an error, never an empty gate.
- **migrationsDir**: where SQL migrations live (default `supabase/migrations`).
- **reTimestampMigrations**: By default (`true`), upstream Supabase database migrations are dynamically re-timestamped to the moment of the merge to prevent chronological execution errors in your CI/CD pipelines. Set to `false` to disable this behavior.
- **Categories**: group files by type (dependencies, UI components, infrastructure) with glob patterns

```json
{
  "upstream": {
    "_comment": ["Kept as-is by the tool."],
    "base": "d58f6b277c333c41f8066b89fb3dc187fdf73b0a",
    "paths": [
      { "path": "supabase/migrations/**", "policy": "ours", "why": "Our database history." }
    ],
    "verify": [
      "pnpm typecheck",
      { "command": "pnpm supabase db diff", "expect_empty": true },
      "pnpm screenshots:compare"
    ],
    "baseline": ["pnpm screenshots:baseline"],
    "artifacts": "test-results/**/*-diff.png"
  }
}
```

**Merge workflow:**

1. **Assessment**: check how many commits you're behind since the base, review what changed
2. **Start merge**: runs the `baseline` gates on the pre-merge commit, then merges on a new `upstream-merge-<timestamp>` branch, or on `merge_branch` (the current branch merges in place). Untracked files do not block it. Only the `merge` strategy exists; `rebase` was never implemented and has been removed.
3. **Resolution**: `upstream_resolve_batch` applies ours/theirs path policies to every changed file, not only conflicts, so files upstream adds under an `ours` path are removed. Resolving by `category` touches only conflicts, so files in that category that merged cleanly keep your changes. Then work through manual conflicts one by one with diffs and recommendations
4. **Verification**: run the configured gates (or typecheck and lint) and list any diff artifacts matching `artifacts`
5. **Approval**: show every listed artifact to the user. Any visual difference is a regression until the user approves it; pass only the approved ones to `upstream_complete` as `approve_artifacts`
6. **Complete**: commits tracked files only (`git add -u`) on the merge branch and stops. It merges into another branch only when you pass `merge_to`; it no longer merges into `main` by default.

Merge-resolution tools (`upstream_categorize_changes`, `upstream_resolve_file`, `upstream_resolve_batch`, `upstream_diff_file`, `upstream_verify`, `upstream_complete`, `upstream_abort`) are hidden until a merge is active, then disappear when it completes.

### Architecture Viewer

Interactive multi-diagram canvas for exploring, inspecting, and presenting system architectures. Run the `arch_view` tool to launch the browser viewer.

- **Multi-diagram discovery & sidebar navigation**: Automatically discovers all `*.md` files in `docs/architecture/` (or your configured source directory) and renders them as a clickable sidebar navigation list with diagram titles, filenames, and item counts. Switch between architecture diagrams instantly without page reloads, with active diagrams synced to URL query params (`?doc=...`).
- **FigJam-style dynamic canvas navigation**: Two-finger trackpad panning with native momentum and diagonal freedom, Spacebar grab tool, and middle-click drag. Gentle, natural cursor-centered exponential pinch zoom (and <kbd>Cmd</kbd>/<kbd>Ctrl</kbd> + wheel) that eliminates jarring leaps. Intelligent aspect-ratio framing ensures tall vertical architectures (like pipeline flows) start comfortably readable and top-aligned without shrinking to a tiny ribbon.
- **Side-by-side node inspector drawer**: Click any node or subgraph in the active diagram to slide open a dedicated right-side inspector drawer (~400px wide) displaying structured status badges, summary, invariants, and constraints rendered from markdown via Marked.js. Clicked nodes receive an active `.node-selected` highlight ring and drop shadow, and the canvas smoothly auto-pans left if a clicked node is positioned underneath the drawer. Dismiss on `✕`, <kbd>Escape</kbd>, or clicking the canvas background.
- **Ephemeral local HTTP server & debounced live watcher**: Spawns an ephemeral Node.js HTTP server bound strictly to `127.0.0.1` with a 15-minute inactivity auto-shutdown and graceful process exit hooks. Watches markdown files with `fs.watch` debounced at 150ms. Real-time changes push to connected clients via Server-Sent Events (SSE), updating diagrams in real-time while preserving your active zoom and pan coordinates.
- **Client-side export**: Header controls allow one-click **Export HTML** (a standalone, self-contained portable HTML bundle for offline viewing) and **Export SVG** (vector graphic with embedded styling). Both run entirely in the browser with zero server roundtrips.
- **Zero-config auto-scaffolding**: If called when no architecture documentation exists, `arch_view` automatically scaffolds `docs/architecture/overview.md` with a clean starter Mermaid template and links it under `## Project Reference Docs` in `AGENTS.md`.
- **Live canvas discussion & speech bubbles (`/arch`)**: Run the `/arch` slash command to launch the viewer and enter an interactive review loop. Press <kbd>C</kbd> (or click the Comment button) to enter Comment Mode and drop comment pins directly on any node or canvas area. Comments broadcast instantly via REST and SSE, sending rich architectural context (node ID, label, upstream/downstream connections, section constraints, and conversation history) to the agent.
- **Context preservation via sub-agents**: When `/arch` is invoked during an active planning or coding session, the live review loop is delegated to an isolated sub-agent. The sub-agent manages the multi-turn discussion on the canvas and returns an executive briefing to the parent thread upon conclusion, keeping the main context window 100% clean for implementation.
- **Discussion archiving & Architecture Decision Records (ADRs)**: Conclude discussions by clicking **End Discussion** in the viewer or calling `arch_view({ action: "end", text: "..." })`. The full transcript is archived to `docs/architecture/discussions/YYYY-MM-DD-<slug>.md` with structured YAML frontmatter, executive summary, key trade-offs, and threaded conversation transcript. Super Dev automatically appends or updates an entry linking to the discussion under `## Architecture Decision History` in the active document.
- **Discussion history & search (`action: "history"`)**: Query past architectural decisions and discussion transcripts with `arch_view({ action: "history", doc: "overview.md", query: "keyword" })`. Filters by document and searches across titles, summaries, discussed nodes, and discussion content.

### Project Directory & Configuration (`.super-dev/`)

Super Dev stores all per-project config and runtime state in a single editor-agnostic `.super-dev/` directory:

- `.super-dev/config.json` — unified, committable project config (`architecture`, `upstream`, etc.)
- `.super-dev/.gitignore` — automatically created and maintained by Super Dev to ignore ephemeral/local files (`merge-state.json`, `comments/`, `flags.json`, `config.local.json`) so `.super-dev/config.json` can be committed without adding `.super-dev/` to your root `.gitignore`
- `.super-dev/merge-state.json` — transient active upstream merge state (gitignored)
- `.super-dev/comments/` — live `arch_view` canvas comment cache (gitignored)
- `.super-dev/flags.json` — local deprecation watch flags (gitignored)

For backwards compatibility with existing repos, Super Dev falls back to legacy `.upstream/config.json` (for `upstream` config) and `.zed/super-dev/config.json` when `.super-dev/config.json` does not define the setting, as well as legacy `.upstream/merge-state.json`, `.zed/super-dev/comments/`, and `.super-dev-flags.json`.

#### Configuration Schema (`.super-dev/config.json`)

```json
{
  "architecture": {
    "source": "docs/architecture",
    "reference": "AGENTS.md"
  },
  "upstream": {
    "remote": "upstream",
    "branch": "main",
    "paths": [],
    "categories": {}
  }
}
```

- `architecture.source`: Directory containing architecture markdown files, or a specific file path (defaults to `"docs/architecture"`).
- `architecture.reference`: Markdown documentation file where architecture links are referenced (defaults to `"AGENTS.md"`).

---

## Updating

Run `/super-dev-update` from any project, or call the `super_dev_update` tool directly. It:

1. **Symlinks skills** from the repo's `skills/` into `~/.agents/skills/`
2. **Pulls latest** from git
3. **Rebuilds** the MCP server

Skills update immediately via symlinks — edits to files in `skills/` are reflected in Zed without any restart. MCP tool and prompt changes require an MCP server restart to take effect.

On first run, the tool creates the symlinks. After that, `git pull && npm install` also works since symlinks are already in place.

---

## Architecture

A few deliberate design choices:

**Minimal tool surface.** MCP tools consume context window and decision-making overhead for the agent. Every always-visible tool has to justify its presence. Related actions are consolidated into single tools with optional parameters (e.g. `upstream_status` handles init, status checks, and merge starts) rather than exposing three separate tools.

**Progressive tool exposure.** Tools that only make sense during a specific workflow are hidden until needed. The 7 upstream merge-resolution tools only appear after a merge is started, then disappear when it completes or aborts. Similarly, `spec_analyze` only appears when a spec is in the requirements phase. This keeps the agent focused.

**Consolidated prompts.** Slash commands are kept to a minimum by combining related workflows. `/design` handles both building new UI and refining existing surfaces rather than splitting into separate build/polish/setup commands. The agent figures out the mode from context.

**Skills vs. MCP prompts.** Pure-instruction prompts with no MCP tool dependencies live as Zed skills in `skills/` (code-review, design-system, bug-hunt, bug-hunt-diff, agent-collab). They're symlinked to `~/.agents/skills/` so Zed can auto-invoke them without a server round-trip. Tool-coupled prompts that orchestrate MCP tools stay in `prompts/` as MCP prompts (spec-plan, spec-execute, upstream-merge, etc.).

**Prompts for orchestration, tools for mechanics.** Multi-step workflows like spec planning, code review, and design are driven by prompts (markdown instructions) that let the agent adapt to context. Tools handle the mechanical parts: creating files, managing state transitions, marking tasks complete, git operations. The spec workflow is the most tool-heavy, with 5 tools for managing the lifecycle, but the actual planning and decision-making happens in the prompt.

## Extending

**Add an MCP prompt** (tool-coupled): drop a `.md` file in `prompts/`. The first `# Heading` becomes the description. Use this when the prompt needs to orchestrate MCP tools.

**Add a Zed skill** (pure instructions): create a directory in `skills/<name>/` with a `SKILL.md` file. Run `/super-dev-update` to symlink it into `~/.agents/skills/`. Use this for instruction-only prompts with no MCP tool dependencies — they auto-invoke and don't require the server.

**Add a tool**: create a module in `src/lib/`, export a `ToolDef[]` array, register in `src/index.ts`.

**Add a rule**: create a `.md` file in your project's `.rules/` with YAML front-matter (see [Project Rules](#project-rules)).

## Scripts

| Command | Description |
|---------|-------------|
| `npm run build` | Compile TypeScript to `dist/` |
| `npm run dev` | Run directly via tsx |
| `npm start` | Run the compiled server |

## License

[MIT](LICENSE)
