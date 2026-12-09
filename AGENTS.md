# Super Dev — Agent Instructions

## Project Reference Docs
- [Architecture Overview](docs/architecture/overview.md)

## Overview
Super Dev is a **CLI-first workflow toolkit + Agent Skills library + lean MCP server** for AI coding agents:
- **`src/cli.ts` + `src/cli/`** (`dist/cli.js`, wrapped by `cli.sh`): zero-dependency Node CLI (`util.parseArgs`) exposing `upstream`, `spec`, `thread`, `todo`, `install`, `uninstall`, `update`.
- **`src/lib/`**: typed core domain modules returning `CommandResult<T>` (`cmdOk` / `cmdErr`), plus the 2 interactive MCP modules (`arch-tools.ts`, `tts-tools.ts`).
- **`skills/`**: Agent Skills (`SKILL.md`) symlinked into `~/.agents/skills/` (plus `~/.claude/skills/` when `~/.claude` exists and `~/.kiro/skills/` when `~/.kiro` exists) by `super-dev install` / `super-dev update`.
- **`src/index.ts`** (`dist/index.js`, wrapped by `run.sh`): lean MCP server registering strictly `arch_view`, `voice_mode`, and prompts `arch` and `toggle-voice-mode` (`prompts/`).

## Build & Validation
- `npm run build` — compiles `src/` → `dist/` via `tsc` and sets executable bits on `dist/cli.js`, `dist/index.js`, `cli.sh`, `run.sh`.
- `npm test` — runs `tsx --test test/*.test.ts` (Node's built-in test runner).
- Always run `npm run build && npm test` before committing; never commit with a failing build or tests.

## TypeScript & Code Conventions
- **Strict ESM** (`"type": "module"`, `"strict": true`, `NodeNext`): always use `.js` extensions on relative imports (e.g., `"../types.js"`), never `require()`.
- **No implicit `any`**: annotate parameters/returns; type `catch (e: unknown)` and narrow before accessing `.message`.
- **Zero extra CLI dependencies**: use Node built-ins (`node:util` `parseArgs`, `node:test`, `node:child_process`).
- **Shared primitives (`src/types.ts`)**:
  - CLI modules return `CommandResult<T>` via `cmdOk(text, data)` / `cmdErr(text, errorCode, exitCode)`.
  - MCP modules (`arch-tools.ts`, `tts-tools.ts`) return `ToolResult` via `ok(text)` / `err(text)`.
- **CLI contract**: exit `0` on success/help, `1` on operational errors, `2` on invalid args/flags; `--json` emits `{ ok: true, ... }` or `{ ok: false, code, error }` on `stdout` and routes all logs/streaming to `stderr`.
- **Hermetic tests**: use `mkdtempSync` and env/option overrides (`SUPER_DEV_TODO_DIR`, `SUPER_DEV_THREADS_DB`, temp dirs for `superDevUpdate`) so tests never mutate `~`.

## Git Conventions
- Conventional commits: `feat(scope):`, `fix(scope):`, `docs:`, `chore:`.
- Never commit `dist/`, `.specs/`, `node_modules/`, `.zed/`, or `.agents/`.
