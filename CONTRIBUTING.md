# Contributing to super-dev

Thanks for your interest in contributing! Super Dev is a CLI-first workflow toolkit, Agent Skills library, and lean MCP server for AI coding agents.

## Quick Start

```bash
git clone https://github.com/nickjessop/super-dev.git
cd super-dev
npm install
npm run build   # compiles TypeScript → dist/ and sets executable bits
npm test        # runs the full test suite (node:test via tsx)
```

Entry points:
- **CLI**: `src/cli.ts` → `dist/cli.js` (wrapped by `cli.sh` for Node-version-safe execution)
- **Lean MCP server**: `src/index.ts` → `dist/index.js` (wrapped by `run.sh`)

## Architecture Overview

| Layer | Location | Purpose |
|---|---|---|
| Core domain logic | `src/lib/` | Typed functions returning `CommandResult<T>` (`cmdOk` / `cmdErr`) |
| CLI dispatchers | `src/cli/` + `src/cli.ts` | Zero-dependency arg parsing (`node:util` `parseArgs`), help, exit codes (`0`/`1`/`2`), `--json`, `--cwd` |
| Agent Skills | `skills/<name>/SKILL.md` | Progressive-disclosure workflow instructions symlinked to `~/.agents/skills/` |
| Lean MCP server | `src/index.ts`, `prompts/` | Strictly interactive stateful tools (`arch_view`, `voice_mode`) and allowlisted prompts (`arch`, `toggle-voice-mode`) |

## Adding a CLI Command

1. **Core logic** in `src/lib/<domain>.ts`:
   - Export typed async functions returning `Promise<CommandResult<T>>` via `cmdOk(text, data)` / `cmdErr(text, errorCode, exitCode)` from `../types.js`.
   - Include structured `data` on `cmdOk` so `--json` returns typed domain fields (`{ ok: true, ...data }`).
   - Do not import `zod` or MCP `ToolDef` into CLI-only modules.
2. **CLI dispatcher** in `src/cli/<domain>.ts`:
   - Use `parseSubcommandArgs`, `CliError`, `parseIntFlag`, `requirePositional`, and `rejectExtraPositionals` from `./args.js` (zero third-party CLI frameworks).
   - Provide concise `--help` text with usage, flags, and at least one concrete example.
   - Return exit code `2` (`CliError`) on invalid flags/arguments and `1` on operational errors.
3. **Register** the command group in `src/cli.ts` (`TOP_HELP` + `switch (group)`).
4. **Tests & docs**: Add tests in `test/cli.test.ts` and update `README.md`.

## Adding an Agent Skill

Skills live under `skills/<name>/SKILL.md` and work across any Agent Skills–compatible client (Claude Code, Codex, Zed, Kiro CLI, etc.):

1. Create `skills/<name>/SKILL.md` with valid YAML frontmatter:
   ```markdown
   ---
   name: my-skill
   description: "Use when <user intent and trigger conditions>. <= 1024 characters."
   ---
   ```
   - `name` must match the directory name (lowercase letters, numbers, single hyphens).
   - Double-quote `description` so colons never break YAML frontmatter parsers.
   - Use imperative phrasing focused on user intent, and keep the body concise (< 500 lines; move bulky references into `references/`).
2. Run `super-dev install` (or `./install.sh`) to symlink it into `~/.agents/skills/` (and `~/.claude/skills/` if present).
3. Document it in the Agent Skills table in `README.md`.

## Adding an Interactive MCP Tool or Prompt

Only add to the MCP server when a feature genuinely requires a persistent server or editor-session lifecycle (like `arch_view`'s local HTTP/SSE canvas server or `voice_mode`'s background watcher). Regular request/response workflows belong in the CLI + Skills.

1. Implement a `ToolDef[]` in `src/lib/` using `ok()` / `err()` from `../types.js`.
2. Add the tool to `TOOL_GROUPS` and the prompt (if any) to `ALLOWED_PROMPTS` + `PROMPT_GROUPS` in `src/index.ts`.
3. Update `test/mcp-server.test.ts` and `README.md`.

## Code Style

- **TypeScript strict mode** — no implicit `any`; ESM (`"type": "module"`) with `.js` extensions on relative imports.
- **Minimal dependencies** — use Node built-ins (`node:util` `parseArgs`, `node:test`, `node:child_process`) rather than adding packages.
- **Conventional commits** — `feat(scope):`, `fix(scope):`, `docs:`, `chore:`, etc.
- **Prefer early returns** over deep nesting.

## Testing

Run the build and full test suite before opening a PR:

```bash
npm run build
npm test
```

Ensure tests are hermetic (use `mkdtempSync` and env overrides like `SUPER_DEV_TODO_DIR` / `SUPER_DEV_THREADS_DB` rather than mutating the developer's home directory).

## Submitting a PR

1. Fork the repo and create a branch from `main`.
2. Keep commits focused and conventional.
3. Run `npm run build && npm test` and confirm zero errors.
4. Open a PR against `main` describing what changed and why.

## License

By contributing, you agree that your contributions will be licensed under the same MIT license as the project.
