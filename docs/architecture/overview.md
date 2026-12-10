---
title: Super Dev Architecture Overview
---

# Super Dev Architecture Overview

```mermaid
flowchart TD
  subgraph Agents [AI Coding Agents]
    Client[Claude Code / Codex / Zed / Kiro CLI]:::existing
    Skills[Agent Skills ~/.agents/skills/]:::new
  end

  subgraph CLI [CLI-First Layer]
    Launcher[cli.sh / dist/cli.js]:::new
    Dispatch[src/cli/* Dispatchers]:::new
    CoreLib[src/lib/* Domain Modules]:::existing
  end

  subgraph MCP [Lean MCP Server]
    McpSrv[run.sh / dist/index.js]:::existing
    Arch[arch_view + Local Canvas Server]:::existing
    Voice[voice_mode + TTS Watcher]:::existing
  end

  Client --> Skills
  Skills --> Launcher
  Client --> Launcher
  Launcher --> Dispatch
  Dispatch --> CoreLib
  Client --> McpSrv
  McpSrv --> Arch
  McpSrv --> Voice

  classDef existing fill:#1e293b,stroke:#64748b,stroke-width:2px,color:#f8fafc;
  classDef new fill:#1e3a8a,stroke:#3b82f6,stroke-width:2px,color:#f8fafc;
```

## 1. Agent Skills
Status: new
Summary: 10 progressive-disclosure SKILL.md workflows in `skills/` selectively symlinked to `~/.agents/skills/` (and `~/.claude/skills/` when present) by `super-dev install` / `super-dev update` (`todo` included by default), loaded on demand with minimal standing context cost. `super-dev install` / `update` also optionally manages a marker-delimited (`<!-- super-dev:start -->` / `<!-- super-dev:end -->`) passive `super-dev todo` snippet in global agent instruction files (`~/.config/zed/AGENTS.md`, `~/.claude/CLAUDE.md`, `~/.codex/AGENTS.md`, or `--agents-md-file`), which `super-dev uninstall` cleanly strips while preserving user rules.

## 2. CLI-First Layer
Status: new
Summary: Zero-dependency Node CLI (`src/cli.ts` + `src/cli/*`, wrapped by Node-version-safe `cli.sh`) providing deterministic exit codes (`0`/`1`/`2`), `--cwd`, `--json`, and live-streaming verification gates without MCP timeouts.

## 3. Domain Modules
Status: existing
Summary: Pure typed workflow engines in `src/lib/` (`upstream-tools`, `spec-tools`, `thread-history`, `todo-tools`, `update-tools`) returning structured `CommandResult<T>` payloads. `upstream-tools` also tracks temporary local fixes to upstream code in a config registry (`upstream.tempFixes`) and reports a verdict per fix in `status` without ever removing one automatically. `todo-tools` supports short readable IDs (`<slug>-<4hex>`), duplicate-goal protection, active-first reads, and incremental mutations (`create`, `check`, `uncheck`, `add`, `remove`, `update`, `read`, `write`, `clear`); `update-tools` manages `install.json`, skill symlinks, and optional `AGENTS.md` snippet syncing/removal.

## 4. Lean MCP Server
Status: existing
Summary: Dedicated minimal MCP server (`src/index.ts`, wrapped by `run.sh`) exposing strictly the 2 interactive stateful tools (`arch_view`, `voice_mode`) and 2 allowlisted prompts (`arch`, `toggle-voice-mode`).
