<img src=".github/logo.png" alt="SuperDev" width="350">

Give your AI coding workflow super powers.

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Super Dev is a **CLI-first workflow toolkit + Agent Skills library + lean MCP server** for AI coding agents (**Claude Code**, **Codex**, **Zed**, **Kiro CLI**, and other terminal-capable agents). It adds structured planning, selective upstream merges, deep code review, bug hunting, design system capture, interactive architecture review, task tracking, conversation history search, and voice feedback on top of your agent.

- 🔨 **Spec-driven development**: go from idea to implementation with structured requirements → design → tasks phases (`spec-plan`, `spec-execute`, `super-dev spec`)
- 🔀 **Upstream merges**: policy-based fork synchronization with live-streaming verification gates and visual diff approval guardrails (`upstream-merge`, `super-dev upstream`)
- 🔍 **Code review**: adversarial dual-track review with architecture audit and security/logic hunt (`code-review`)
- 🐛 **Bug hunting**: multi-stage vulnerability discovery with parallel hunters and adversarial validation (`bug-hunt`, `bug-hunt-diff`)
- 🎨 **Living design system**: auto-building, bottom-up design system that captures rules and Good vs. Bad / Anti-Pattern pairs as you build UI (`design-system`)
- 🤝 **Multi-agent collaboration**: autonomous multi-turn debates between specialized sub-agents (`agent-collab`)
- ✅ **Task tracking**: lightweight persistent todo lists for ad-hoc multi-step work outside of specs (`todo`, `super-dev todo`)
- 📊 **Architecture viewer & canvas discussion**: interactive multi-diagram canvas with pan/zoom, live reload, side-by-side node inspector, bidirectional canvas commenting, and ADR history (`arch_view`, `/arch`)
- 🧵 **Conversation history** (Zed, macOS only): search and read past Zed agent sessions and active sidebar threads (`thread-history`, `super-dev thread`)
- 🔊 **Voice mode** (Zed, macOS only): hands-free TTS feedback with Siri neural voices (`voice_mode`, `/toggle-voice-mode`)
- 🔄 **Self-updating**: sync skills, pull latest, rebuild, and verify CLI symlinks in one command (`super-dev update`)

> **Compatibility:** The `super-dev` CLI (`upstream`, `spec`, `todo`, `install`, `uninstall`, `update`), 9 of the 10 Agent Skills, and the `arch_view` MCP server work with **any** coding agent or terminal workflow. Only `super-dev thread` / `thread-history` and `voice_mode` / `/toggle-voice-mode` are **(Zed, macOS only)** (they read Zed's local SQLite thread store).

---

## Architecture: CLI + Skills + Lean MCP

Super Dev splits responsibilities into three deliberate layers:

| Layer | What lives here | Why |
|---|---|---|
| **1. `super-dev` CLI** (`cli.sh` / `dist/cli.js`) | `upstream`, `spec`, `todo`, `install`, `uninstall`, `update`, `thread` (Zed, macOS only) | **Zero MCP schema tax** for everyday workflows, **live stdout/stderr streaming** for long-running verification gates without MCP request timeouts, and **universal portability** across Zed, Claude Code, Codex, and Kiro CLI. |
| **2. 10 Agent Skills** (`skills/` → `~/.agents/skills/`) | `upstream-merge`, `spec-plan`, `spec-execute`, `todo`, `agent-collab`, `bug-hunt`, `bug-hunt-diff`, `code-review`, `design-system`, `thread-history` (Zed, macOS only) | Loaded on demand by any Agent Skills–compatible client only when triggered. Pure markdown instructions orchestrating either the `super-dev` CLI or native sub-agents with no MCP round-trips. |
| **3. Lean MCP Server** (`run.sh` / `dist/index.js`) | Strictly 2 interactive tools (`arch_view`, `voice_mode` (Zed, macOS only)) and 2 prompts (`arch`, `toggle-voice-mode` (Zed, macOS only)) | Reserved exclusively for stateful, long-lived interactive sessions (ephemeral local HTTP/SSE canvas server with long-poll comments, and detached macOS TTS watcher) that genuinely benefit from MCP lifecycle and slash prompts. |

---

## Installation

### 1. CLI & Agent Skills (Recommended)

**One-line install** (clones to `~/.super-dev/src`, builds, links `~/.local/bin/super-dev`, and syncs skills):

```bash
curl -fsSL https://raw.githubusercontent.com/nickjessop/super-dev/main/install.sh | bash
```

**Or from a local clone** (recommended if you plan to edit or contribute):

```bash
git clone https://github.com/nickjessop/super-dev.git
cd super-dev
./install.sh
```

What this does:
- Builds TypeScript to `dist/` and sets executable bits (`npm install`).
- Opens an **interactive skill checklist** in your terminal so you choose only the skills you want (`todo` is included by default; Space to toggle, `a` for all/none, Enter to confirm). Your selection is saved in `~/.super-dev/install.json` so future `super-dev update` runs respect your choices and never re-install skills you unchecked.
- Prompts (in interactive TTY sessions) whether to install a compact passive `super-dev todo` instructions snippet into detected global instruction files (`~/.config/zed/AGENTS.md`, `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, `~/.kiro/steering/super-dev.md`).
- Symlinks your selected skills into `~/.agents/skills/` (Zed, Codex, Cursor, Cline), `~/.claude/skills/` if Claude Code (`~/.claude/`) is installed, **and** `~/.kiro/skills/` if Kiro (`~/.kiro/`) is installed.
- Creates a Node-version-safe symlink at `~/.local/bin/super-dev -> <repo>/cli.sh` and checks your `PATH`.

**Non-interactive / selective install flags** (for CI, scripts, or reconfiguring anytime):

```bash
super-dev install                                  # Interactive skill picker + AGENTS.md prompt (TTY)
super-dev install --all                            # Install all 10 skills without prompting
super-dev install --skills spec-plan,code-review   # Install an exact subset
super-dev install --no-skills                      # CLI binary only, zero skills
super-dev install --list-skills                    # Show available skills & installed status
super-dev install --agents-md                      # Enable managed AGENTS.md / CLAUDE.md snippet
super-dev install --no-agents-md                   # Disable & remove managed AGENTS.md snippet
super-dev install --agents-md-file <path>          # Target explicit file path (repeatable)
```

#### Optional Managed `AGENTS.md` / `CLAUDE.md` Snippet

Skills load on demand, which means an agent may not think to check existing cross-session todos on turn 1 unless prompted. Enabling the optional managed snippet injects a compact passive `super-dev todo` reminder into your global agent instruction files alongside the `todo` skill:

- **Non-destructive markers**: Wrapped strictly between `<!-- super-dev:start -->` and `<!-- super-dev:end -->` so all of your own rules stay untouched.
- **Auto-detected targets**: `~/.config/zed/AGENTS.md`, `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, and `~/.kiro/steering/super-dev.md` (or pass one or more explicit paths with `--agents-md-file <path>`).
- **Lifecycle**: Opt in/out via the interactive `super-dev install` prompt or `--agents-md` / `--no-agents-md`. When enabled in `~/.super-dev/install.json`, `super-dev update` keeps the block synced automatically; `super-dev uninstall` cleanly strips only the marker-delimited block.

You can also pass flags directly to the one-line installer:

```bash
curl -fsSL https://raw.githubusercontent.com/nickjessop/super-dev/main/install.sh | bash -s -- --all
```

> **Why `cli.sh` instead of a direct `node` symlink?** `cli.sh` resolves nvm/fnm/volta and common Homebrew/local bin paths before running `dist/cli.js`, so `super-dev` keeps working even if you switch Node versions or run from a GUI-launched agent with a minimal `PATH`.

If `~/.local/bin` is not yet on your `PATH`, add it to `~/.zshrc` or `~/.bashrc`:

```bash
export PATH="$HOME/.local/bin:$PATH"
```

Verify the install:

```bash
super-dev --help
```

#### Alternative: Standard `npm link`

If you manage a single system-wide Node installation and prefer standard npm global linking:

```bash
git clone https://github.com/nickjessop/super-dev.git
cd super-dev
npm install
npm link
super-dev install
```

#### Uninstall

```bash
super-dev uninstall
```

Safely removes `~/.local/bin/super-dev`, skill symlinks pointing into this repository (without touching user-authored or third-party skills), and any managed `<!-- super-dev:start -->` ... `<!-- super-dev:end -->` block from global instruction files while preserving all user rules.

---

### 2. Lean MCP Server Setup (Optional — for `arch_view` & `voice_mode`)

You only need the MCP server if you want the interactive **Architecture Viewer** (`arch_view` / `/arch`) or **Voice Mode** (`voice_mode` / `/toggle-voice-mode`, Zed, macOS only). All CLI commands and all 10 skills work without running the MCP server.

**Claude Code:**

```bash
claude mcp add super-dev -- /path/to/super-dev/run.sh
```

Or in `.mcp.json` / generic MCP clients (`mcpServers`):

```json
{
  "mcpServers": {
    "super-dev": {
      "command": "/path/to/super-dev/run.sh",
      "args": []
    }
  }
}
```

**Zed** (`~/.config/zed/settings.json` or project `.zed/settings.json`):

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

> **Why `run.sh`?** GUI-launched editors don't inherit your shell's nvm/fnm/volta setup. `run.sh` bootstraps Node safely and keeps `stdout` strictly clean for MCP JSON-RPC. You can also run `node /path/to/super-dev/dist/index.js` directly if your environment `PATH` already includes Node.

#### Disabling MCP Feature Groups

The lean MCP server exposes only two groups (`arch` and `voice`). Disable either one with `SUPER_DEV_DISABLE` in your MCP server `env` (for example, set `"SUPER_DEV_DISABLE": "voice"` if you aren't on Zed/macOS):

```json
{
  "env": {
    "SUPER_DEV_DISABLE": "voice"
  }
}
```

| `SUPER_DEV_DISABLE` Group | Tool | Prompt |
|---|---|---|
| `arch` | `arch_view` | `arch` (`/arch`) |
| `voice` | `voice_mode` (Zed, macOS only) | `toggle-voice-mode` (`/toggle-voice-mode`) (Zed, macOS only) |

#### Project Root Resolution (MCP `arch_view`)

The MCP server resolves the target project root in priority order:

1. `SUPER_DEV_PROJECT_ROOT` env var
2. MCP `roots/list` from the client
3. `process.cwd()` fallback (refusing `/` or `$HOME`)

If multiple workspace roots are open in the same window, `arch_view` returns a structured error showing how to pin `SUPER_DEV_PROJECT_ROOT` in your MCP client config.

---

## CLI Command Reference

### Global Flags & Exit Codes

```bash
super-dev [--cwd <path>] [--json] <command> [subcommand] [options]
```

**Global flags** (accepted anywhere before `--`):
- `--cwd <path>` — Project root directory (defaults to the current working directory)
- `--json` — Emit structured JSON (`{ ok: true, ... }` or `{ ok: false, code, error }`) to `stdout`; routes live progress and gate output to `stderr`
- `-h`, `--help` — Show usage help for the top-level CLI, any command group, or any subcommand

**Exit codes:**
- `0` — Success
- `1` — Operational error (git/gate failure, missing file, validation failure, etc.)
- `2` — Invalid arguments or usage error

---

### `super-dev upstream`

Policy-based synchronization and conflict resolution for repositories forked from an upstream template.

| Subcommand | Description |
|---|---|
| `status` | Check commits behind upstream, initialize config (`--remote-url`), start a merge (`--start-merge`), and report temporary fix verdicts (`--verify-temp` also runs their regression tests) |
| `categorize` | Group changed files by category, conflict status, and path policy (`--diff-stats`) |
| `diff <file>` | Show conflict markers or upstream diff since merge base (`--context <lines>`) |
| `resolve <file>` | Resolve a single file with `--strategy <ours\|theirs\|manual>` (`--stdin` or `--content-file <path>`) |
| `resolve-batch` | Apply `--strategy <ours\|theirs>` by path policy, `--category <name>`, or repeatable `--file <path>` |
| `verify` | Run configured verification gates with live output streaming (`--command <cmd>...`, `--deps-installed`, `--fix`, `--verify-temp`) and list diff artifacts |
| `complete` | Commit tracked files on the merge branch (`--message`, `--merge-to <branch>`, `--no-cleanup`, `--approve-artifact <path>...`) |
| `abort` | Abort the in-progress merge, restore the previous branch, and clean up merge state |
| `temp add <id>` | Register a temporary local fix to upstream code (`--reason <text>`, repeatable `--commit <sha>`, `--upstream-commit <sha>`, `--pr <n>`, `--issue <ref>`, `--version <v>`, `--note <text>`, strongly recommended `--test-command <cmd>`) |
| `temp list` | List registered temporary fixes with the files derived from their commits |
| `temp remove <id>` | Remove a fix from the registry only; the code in its commits is not reverted |

```bash
super-dev upstream status --remote-url https://github.com/org/template.git
super-dev upstream status --verbose
super-dev upstream status --start-merge
super-dev upstream categorize --diff-stats
super-dev upstream resolve-batch --strategy ours
super-dev upstream diff src/app.ts --context 10
super-dev upstream resolve src/app.ts --strategy manual
super-dev upstream verify
super-dev upstream complete --merge-to main --approve-artifact test-results/home-diff.png
super-dev upstream temp add fix-null-deref --reason "Crash on empty input" --commit abc1234 --pr 123 --test-command "npm test -- null-deref"
super-dev upstream status --verify-temp
super-dev upstream temp remove fix-null-deref
```

---

### `super-dev spec`

Manage spec-driven development artifacts in `.specs/<name>/`.

| Subcommand | Description |
|---|---|
| `create <name>` | Scaffold `.specs/<name>/` (`--description <text>`, `--type <feature\|bugfix>`, `--no-auto-commit`) |
| `status [name]` | List all specs or inspect phase, approvals, and task progress for one spec |
| `read <name> <file>` | Read `requirements`, `design`, or `tasks` |
| `analyze <name>` | Return `requirements.md` alongside the requirements quality analysis rubric |
| `approve <name> <phase>` | Validate format/coverage and approve `requirements`, `design`, or `tasks` |
| `task-complete <name> <taskId>` | Mark a task complete in `tasks.md`; parent tasks auto-commit when enabled |

```bash
super-dev spec create user-auth --description "OAuth2 login flow" --type feature
super-dev spec status user-auth
super-dev spec read user-auth requirements
super-dev spec analyze user-auth
super-dev spec approve user-auth requirements
super-dev spec task-complete user-auth 1.1
```

---

### `super-dev thread` (Zed, macOS only)

Search and inspect local Zed agent conversations and active sidebar threads (reads Zed's local SQLite thread and workspace databases).

| Subcommand | Description |
|---|---|
| `list` | List recent threads (`--active-only`, `--project <filter>`, `--search <text>`, `--limit <1-100>`) |
| `active` | List currently open/active sidebar threads (`--project <filter>`, `--search <text>`, `--limit <1-100>`) |
| `search <query>` | Full-text search across zstd-compressed conversation messages (`--project <filter>`, `--include-subagents`, `--count <1-500>`) |
| `read <threadId>` | Read messages or table of contents (`--offset <n>`, `--max-messages <1-50>`, `--search <text>`, `--include-tool-calls`, `--max-chars <n>`) |

```bash
super-dev thread active
super-dev thread list --project super-dev --limit 10
super-dev thread search "rate limit" --project super-dev --count 100
super-dev thread read 7875b92f-b4e1-4d9c-a196-a392573bbeab --offset 0 --max-messages 15
```

---

### `super-dev todo`

Create, inspect, incrementally update, and clear persistent todo lists for ad-hoc multi-step work. Lists use short readable IDs (`<slug>-<4hex>`, e.g., `refactor-auth-a3f2`), and subcommands accept unambiguous ID prefixes.

| Subcommand | Description |
|---|---|
| `create` | Create a new list (`--goal <text> [--task <text>]... [--done <text>]... [--force]`). Rejects duplicate active goals unless `--force`; shows a soft warning if active `.specs/` tasks exist in `--cwd`. |
| `check <id> <target>...` | Mark one or more tasks done by 1-based index (e.g., `1 2`) or unique case-insensitive substring |
| `uncheck <id> <target>...` | Mark one or more tasks incomplete by 1-based index or unique case-insensitive substring |
| `add <id> <task>...` | Append one or more tasks to an existing list (`--done` marks appended tasks completed) |
| `remove <id> <target>...` | Remove one or more tasks by 1-based index or unique case-insensitive substring |
| `update <id>` | Update goal (`--goal <text>`) and/or replace tasks (`--task` / `--done`) on an existing list (requires `<id>`, never creates a duplicate) |
| `read [id]` | Without `[id]`, lists active (incomplete) lists sorted with current project first (`--all` includes completed, `--here` / `--project <name>` filters). With `[id]`, shows a numbered checklist + `Next:` command hint (`nextActions` in `--json`). |
| `write` | Create or full-replace via `--goal <text> [--id <id>] [--task <text>]... [--done <text>]... [--force]` or `--stdin [--id <id>] [--force]`. When `--id` is omitted and an open list matches the normalized goal, updates it in place unless `--force`. |
| `clear` | Delete completed lists (default), a specific list (`--id <id>` or prefix), or everything (`--all`) |

```bash
super-dev todo create --goal "Ship CLI" --done "Design flags" --task "Add tests" --task "Update README"
super-dev todo read
super-dev todo check ship-cli 2
super-dev todo add ship-cli "Cut release"
super-dev todo clear
```

---

### `super-dev install` / `uninstall` / `update`

Manage CLI symlinks, selective multi-agent skill syncing (`~/.agents/skills/` and `~/.claude/skills/` when `~/.claude` exists; `todo` installed by default), optional managed `AGENTS.md` / `CLAUDE.md` passive todo instructions, and self-updates.

```bash
super-dev install                                  # Interactive skill picker + AGENTS.md prompt, link CLI, verify PATH
super-dev install --all                            # Install all skills non-interactively
super-dev install --skills spec-plan,code-review   # Install specific skills (prunes deselected ones)
super-dev install --no-skills                      # CLI binary only, no skills
super-dev install --list-skills                    # List available skills and status
super-dev install --agents-md                      # Enable managed AGENTS.md / CLAUDE.md snippet
super-dev install --no-agents-md                   # Disable & remove managed AGENTS.md snippet
super-dev install --agents-md-file <path>          # Explicit instruction file path (repeatable)
super-dev update                                   # Pull latest, rebuild, re-sync selected skills & AGENTS.md snippet
super-dev update --skip-pull                       # Re-sync selected skills, AGENTS.md snippet, and verify PATH only
super-dev uninstall                                # Remove CLI, repo skill symlinks, and managed AGENTS.md block
```

---

## Agent Skills Reference

All 10 skills live under `skills/` and are selectively symlinked into `~/.agents/skills/` (and `~/.claude/skills/` if installed) by `super-dev install` / `super-dev update`.

| Skill | CLI / Backend | Purpose |
|---|---|---|
| `upstream-merge` | `super-dev upstream` | Guided 7-phase selective upstream merge with exhaustive file review and visual diff approval guardrails |
| `spec-plan` | `super-dev spec` | Pressure-test ideas, write EARS requirements, run requirements analysis, research design, and plan wave-based tasks |
| `spec-execute` | `super-dev spec` | Orchestrate approved spec tasks across parallel sub-agents in wave dependency order with auto-commits |
| `thread-history` | `super-dev thread` | Search and read past Zed agent conversations and active sidebar threads (Zed, macOS only) |
| `todo` | `super-dev todo` | Create, check off, update, read, and clear persistent todo lists for ad-hoc multi-step tasks outside of specs (installed by default) |
| `agent-collab` | Native sub-agents (+ optional `super-dev thread`) | Autonomous multi-turn collaboration/debate between two specialized sub-agents, synthesized into an ADR |
| `code-review` | Pure instructions | Adversarial dual-track review: parallel architecture audit + diff-scoped security/logic hunt with consensus synthesis |
| `bug-hunt` | Pure instructions | Deep 8-stage adversarial vulnerability sweep with parallel hunters and independent disprovers |
| `bug-hunt-diff` | Pure instructions | Fast diff-scoped adversarial bug hunt on uncommitted changes or the last commit |
| `design-system` | Pure instructions | Emergent, bottom-up design system manager in `docs/design-system/` capturing Good vs. Bad / Anti-Pattern pairs |

---

## Lean MCP Server Reference

When configured, the MCP server (`run.sh` / `dist/index.js`) exposes strictly 2 tools and 2 prompts:

| Type | Name | Group | Purpose |
|---|---|---|---|
| Tool | `arch_view` | `arch` | Launch interactive browser architecture viewer (`view`, `listen`, `reply`, `end`, `history`) with live reload, node inspector, canvas comments, and ADR archiving |
| Tool | `voice_mode` | `voice` | Toggle macOS TTS speech feedback (`say` with Siri neural voices via `"system"` voice) (Zed, macOS only) |
| Prompt | `arch` (`/arch`) | `arch` | Launch the architecture viewer and conduct an interactive canvas discussion session (delegated to a sub-agent to keep main thread context clean) |
| Prompt | `toggle-voice-mode` (`/toggle-voice-mode`) | `voice` | Enable or disable voice mode (Zed, macOS only) |

---

## Feature Details

### Spec-Driven Development

Go from a rough idea to shipped code with structured phases and approval gates:

1. **Plan (`spec-plan` skill + `super-dev spec`)**: Describe your feature or bugfix. The agent pressure-tests the idea, scaffolds `.specs/<name>/` (`requirements.md`, `design.md`, `tasks.md`, `state.json`) in `feature` (EARS notation) or `bugfix` (Bug Condition / Preservation Checks / Fix Checks) mode, runs `super-dev spec analyze` to surface ambiguity/conflicts/gaps as concrete questions, and gates each phase behind `super-dev spec approve` (validating required sections and bidirectional requirement-to-task coverage).
2. **Execute (`spec-execute` skill + `super-dev spec task-complete`)**: Orchestrates implementation by delegating wave-ordered tasks (`[T1]`/`[T2]`/`[T3]` verification tiers) to sub-agents while keeping the main thread clean. When a parent task completes, `super-dev spec task-complete` automatically commits the work with a conventional commit message (opt out with `--no-auto-commit`).

### Upstream Merges

For projects that fork or customize an upstream template repository, trigger the `upstream-merge` skill or run `super-dev upstream` directly.

Configure upstream behavior under the `upstream` key in `.super-dev/config.json` (fallbacks: `.upstream/config.json` → `.zed/super-dev/config.json`):

```json
{
  "upstream": {
    "_comment": ["Kept as-is by super-dev."],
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

Key config options:
- **`paths`**: `[{ "path": "<glob>", "policy": "ours" | "theirs" | "manual-review", "why": "..." }]` (legacy `policies` map is still read and merged for backwards compatibility).
- **`base`**: Optional last-synced upstream commit when upstream rewrote history and `git merge-base` no longer finds the previous sync.
- **`baseline` & `verify`**: Shell commands (pass on exit `0`) or `{ "command", "expect_empty": true, "expect_output": "..." }`. `baseline` runs on the pre-merge commit during `super-dev upstream status --start-merge`; `verify` runs during `super-dev upstream verify` with live output streaming. Every gate receives `SUPER_DEV_UPSTREAM_PHASE` (`baseline` or `verify`).
- **`artifacts`**: Relative glob(s) starting with a fixed directory (e.g. `test-results/**/*-diff.png`). `super-dev upstream verify` lists every matching artifact with its approval status, and `super-dev upstream complete` refuses to commit until each artifact's content hash is explicitly approved via `--approve-artifact`.
- **`migrationsDir` & `reTimestampMigrations`**: Defaults to `supabase/migrations` and `true`, dynamically re-timestamping upstream SQL migrations to prevent chronological CI/CD errors.
- **`categories`**: Glob-based file categories for grouped conflict resolution (`resolve-batch --category`).
- **`tempFixes`**: Registry of temporary local fixes to upstream code that upstream may later fix itself, managed with `super-dev upstream temp add|list|remove`. Tracking is registry-only: nothing is ever written into source files. Each entry stores `id`, `reason`, `commits` (full fix SHAs; files are derived from them), optional `removeWhen` (`upstreamCommit`, `pr`, `issue`, `version`, `note`), optional `testCommand` (exit `0` when the bug is absent), and `addedAt`.
- **`verifyTempFixes`**: When `true`, `super-dev upstream verify` also runs the regression test of every temporary fix that has a `testCommand`. Verdicts never change the gate result.

```json
{
  "upstream": {
    "tempFixes": [
      {
        "id": "fix-null-deref",
        "reason": "Crash on empty input",
        "commits": ["3f9c2a1d0b7e4c5a8f6d2e1b0a9c8d7e6f5a4b3c"],
        "removeWhen": { "pr": 123, "note": "Upstream fix expected in v2.4" },
        "testCommand": "npm test -- null-deref",
        "addedAt": "2025-01-15T10:00:00.000Z"
      }
    ],
    "verifyTempFixes": true
  }
}
```

`super-dev upstream status` assesses each temporary fix against incoming upstream changes, cheapest check first, and lists a verdict with evidence (`tempFixes` in `--json`; `tempFixesError` holds the message when the assessment itself failed):

| Check | Runs | Result |
|---|---|---|
| File overlap | Always | Upstream changed files the fix touches: `needs-review` |
| Patch-ID match | Always | Every fix commit's exact patch is upstream: `obsolete` |
| Content match | Always | Upstream's tree already contains every change the fix makes, for example inside a squashed PR (the fix's diff reverse-applies cleanly): `obsolete`; only some fix commits: `needs-review` |
| Referenced commit/PR landed | When `removeWhen.upstreamCommit` or `removeWhen.pr` is set | Commit is an ancestor of upstream, or the PR number appears in upstream history: `likely-obsolete`. A PR whose newest match is a `Revert "..."` commit: `needs-review` |
| Regression test without the fix | Opt-in via `--verify-temp` or `verifyTempFixes` | Passes with the fix reverted: `obsolete`; fails: `still-needed` |

The regression test outranks every other check, so a `still-needed` fix stays even if its referenced PR landed. With no evidence the verdict is `unknown`. The test runs on the merge result in a throwaway `git worktree`: a control run with the fix applied, then `git revert --no-commit` of the fix commits and a second run. A failing control run, a revert conflict, or a trial merge conflict gives `needs-review`, never `obsolete`. When upstream already contains the fix's changes (patch-ID or content match), the test is skipped, because reverting the fix would also remove upstream's identical lines. After the merge is complete, the compared range is empty, so the evidence says that file overlap and patch-ID were not checked. The command runs in the worktree directory that matches the project root, so a config in a subdirectory package runs its test from that package. Interrupting `--verify-temp` with Ctrl-C or SIGTERM stops the test command and every process it started, then removes the worktree. Git commands in the worktree run with hooks disabled, and the worktree has no untracked files such as `node_modules`. The command sees `SUPER_DEV_UPSTREAM_PHASE=temp-verify`, `SUPER_DEV_TEMP_FIX_ID`, and `SUPER_DEV_PROJECT_ROOT`. The merge branch is never modified. The CLI only reports: removing a fix is always the user's decision, followed by `super-dev upstream temp remove <id>`.

### Architecture Viewer (`arch_view` / `/arch`)

Interactive multi-diagram canvas for exploring, inspecting, and discussing system architectures:

- **Multi-diagram discovery & sidebar**: Automatically discovers `*.md` files in `docs/architecture/` (or configured `architecture.source`), switching diagrams without page reloads and syncing `?doc=...`.
- **FigJam-style canvas & node inspector**: Two-finger trackpad pan, Spacebar grab, cursor-centered zoom, and a slide-over node inspector drawer showing structured status, summary, invariants, and constraints.
- **Ephemeral local server & live reload**: Localhost-only (`127.0.0.1`) HTTP/SSE server with debounced `fs.watch` live reload and 15-minute inactivity auto-shutdown, plus client-side **Export HTML** and **Export SVG**.
- **Zero-config auto-scaffolding**: If no architecture docs exist yet, scaffolds `docs/architecture/overview.md` and links it from `AGENTS.md`.
- **Canvas discussions & ADRs (`/arch`)**: Press <kbd>C</kbd> in the browser to drop comment pins directly on nodes or canvas areas, conduct a live back-and-forth review, and archive the transcript to `docs/architecture/discussions/YYYY-MM-DD-<slug>.md` with automatic links under `## Architecture Decision History`. Search past discussions via `arch_view({ action: "history", ... })`.

### Voice Mode (`voice_mode` / `/toggle-voice-mode`) (Zed, macOS only)

Hands-free TTS feedback using macOS speech synthesis (`say` with Siri neural voices via `"system"`). Spawns a detached background watcher that monitors Zed's thread database for new agent responses, skips sub-agent results by default, and interrupts active speech when you send a new message.

Configure defaults via env vars in your MCP server config: `SUPER_DEV_VOICE`, `SUPER_DEV_VOICE_RATE`, `SUPER_DEV_SPEECH_MODE` (`summary` or `full`).

### Project Directory & Configuration (`.super-dev/`)

Super Dev stores per-project configuration and ephemeral state in an editor-agnostic `.super-dev/` directory:

- `.super-dev/config.json` — committable project config (`architecture`, `upstream`, etc.)
- `.super-dev/.gitignore` — automatically created and maintained so ephemeral files (`merge-state.json`, `comments/`, `flags.json`, `config.local.json`) stay untracked without ignoring `.super-dev/` at the repo root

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

Project conventions live in standard files (`AGENTS.md`, `CLAUDE.md`, `DESIGN.md`) that agents read directly with normal file tools.

---

## Updating

From any project, run:

```bash
super-dev update
```

This syncs your selected skills to `~/.agents/skills/` (and `~/.claude/skills/` if installed), refreshes the managed `AGENTS.md` / `CLAUDE.md` todo snippet if enabled in `~/.super-dev/install.json`, pulls latest from git, rebuilds `dist/`, and verifies the `~/.local/bin/super-dev` symlink and `PATH`. Skills update immediately through symlinks; if you use the lean MCP server, restart it in your editor after MCP code or prompt changes.

---

## Extending

- **Add a CLI command**: Add core logic in `src/lib/`, wire subcommand parsing in `src/cli/`, and register the command group in `src/cli.ts`.
- **Add an Agent Skill**: Create `skills/<name>/SKILL.md` and run `super-dev install` to symlink it into `~/.agents/skills/` (and `~/.claude/skills/` if installed).
- **Add an interactive MCP tool or prompt** (only for stateful/long-lived interactive sessions): Implement the tool in `src/lib/`, add the allowlisted prompt in `prompts/`, and register both in `src/index.ts`.

---

## Scripts

| Command | Description |
|---|---|
| `npm run build` | Compile TypeScript to `dist/` and ensure executable bits on `dist/cli.js`, `dist/index.js`, `cli.sh`, `run.sh`, `install.sh` |
| `npm test` | Run the test suite (`tsx --test test/*.test.ts`) |
| `npm run dev` | Run the lean MCP server directly via `tsx` |
| `npm start` | Run the compiled lean MCP server (`node dist/index.js`) |

## License

[MIT](LICENSE)
