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
Summary: 10 progressive-disclosure SKILL.md workflows in `skills/` selectively symlinked to `~/.agents/skills/` (and `~/.claude/skills/` when present) by `super-dev install` / `super-dev update`, loaded on demand with minimal standing context cost.

## 2. CLI-First Layer
Status: new
Summary: Zero-dependency Node CLI (`src/cli.ts` + `src/cli/*`, wrapped by Node-version-safe `cli.sh`) providing deterministic exit codes (`0`/`1`/`2`), `--cwd`, `--json`, and live-streaming verification gates without MCP timeouts.

## 3. Domain Modules
Status: existing
Summary: Pure typed workflow engines in `src/lib/` (`upstream-tools`, `spec-tools`, `thread-history`, `todo-tools`, `update-tools`) returning structured `CommandResult<T>` payloads.

## 4. Lean MCP Server
Status: existing
Summary: Dedicated minimal MCP server (`src/index.ts`, wrapped by `run.sh`) exposing strictly the 2 interactive stateful tools (`arch_view`, `voice_mode`) and 2 allowlisted prompts (`arch`, `toggle-voice-mode`).
