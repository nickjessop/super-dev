---
name: upstream-merge
description: "Use when syncing or merging changes from an upstream template repository into a fork, reviewing upstream diffs, resolving merge conflicts, or running upstream verification gates. Drives a safe 7-phase selective upstream merge via the `super-dev upstream` CLI with exhaustive file review and visual diff approval guardrails."
---

# Selective Upstream Merge

You are now in upstream merge mode. Guide the user through a safe, informed, selective merge from their upstream/template repository using the `super-dev upstream` CLI. Pause for user input at every decision gate.

## CLI Reference

```bash
super-dev upstream status [--verbose] [--remote-url <url>] [--base <sha>] [--verify-temp]
super-dev upstream status --start-merge [--merge-branch <name>]
super-dev upstream categorize [--diff-stats]
super-dev upstream diff <file> [--context <n>]
super-dev upstream resolve <file> --strategy <ours|theirs|manual> [--stdin | --content-file <path>]
super-dev upstream resolve-batch --strategy <ours|theirs> [--category <cat>] [--file <path>...]
super-dev upstream verify [--command <cmd>...] [--deps-installed] [--fix] [--verify-temp]
super-dev upstream complete [--message <msg>] [--approve-artifact <path>...] [--merge-to <branch>] [--no-cleanup]
super-dev upstream abort
super-dev upstream temp add <id> --reason <text> --commit <sha> [--commit <sha>...] [--upstream-commit <sha>] [--pr <n>] [--issue <ref>] [--version <v>] [--note <text>] [--test-command <cmd>]
super-dev upstream temp list
super-dev upstream temp remove <id>
```

> Tip: For `--strategy manual`, you can edit the target file natively with your editor/file tools and then run `super-dev upstream resolve <file> --strategy manual` directly, or provide the merged content via `--stdin` or `--content-file <path>`.

## Prerequisites

The upstream config is read from the `upstream` key in `.super-dev/config.json` (committed and shared with the team; `.super-dev/.gitignore` is automatically maintained so ephemeral files like `merge-state.json` stay untracked). For backwards compatibility, legacy `.upstream/config.json` and `.zed/super-dev/config.json` are still read as fallbacks in that order (`.super-dev/config.json` → `.upstream/config.json` → `.zed/super-dev/config.json`). The config may be hand-written: `remote` defaults to `upstream` and `branch` to `main`, and keys the CLI does not use (such as `_comment` or top-level `architecture`) are kept when it writes the file. Useful fields:

- `paths`: per-path merge policy, `[{ "path": "<glob>", "policy": "ours" | "theirs" | "manual-review", "why": "<reason>" }]`. Show the `why` text to the user when a file matches. Record new policies here.
- `policies` (legacy): the older `{ "always_ours", "always_theirs", "manual_review" }` map. It is still read and merged with `paths` for existing configs; do not add new entries to it.
- `base`: the upstream commit you last synced. Only needed when upstream rewrote its history, so `git merge-base` finds a very old commit (`status` warns when you look hundreds of commits behind).
- `verify`: gates for `super-dev upstream verify`, either shell strings or `{ "command", "expect_empty", "expect_output" }`.
- `baseline`: gates in the same format that `--start-merge` runs on the pre-merge commit before merging anything, for example to capture screenshot baselines. Baselines are captured automatically; you do not run them yourself. Gates see `SUPER_DEV_UPSTREAM_PHASE` set to `baseline` or `verify`.
- `artifacts`: globs matching the diff artifacts the gates write (for example `test-results/**/*-diff.png`). `super-dev upstream verify` lists them and `super-dev upstream complete` refuses to commit until the user has approved each one.
- `tempFixes`: registry of temporary local fixes to upstream code, managed with `super-dev upstream temp add|list|remove`. Each entry has `id`, `reason`, `commits` (full fix SHAs; files are derived from them), optional `removeWhen` (`upstreamCommit`, `pr`, `issue`, `version`, `note`), optional `testCommand`, and `addedAt`. Fixes are tracked only here, never with markers in code.
- `verifyTempFixes`: when `true`, `super-dev upstream verify` also runs the regression test of every temporary fix that has a `testCommand`.

### Registering a temporary fix

When the user patches upstream-owned code as a stopgap (for example, a bug fix that upstream may later ship itself):

1. Commit the fix on its own, then register it: `super-dev upstream temp add <id> --reason "<why>" --commit <sha>`. Add `--upstream-commit <sha>` or `--pr <n>` when the user knows where upstream's real fix lives, and `--issue`, `--version`, or `--note` for other removal conditions.
2. Strongly encourage a `--test-command` that reproduces the bug and exits `0` when the bug is absent. Without one, the CLI can only report `needs-review`, `likely-obsolete`, or `unknown`, never a confident `still-needed`.
3. Never add inline marker comments (such as `// temp fix, remove when...`) to code. The registry is the only record.
4. The test runs in a clean throwaway git worktree. It has no untracked files (such as `node_modules`) unless the command sets them up. `SUPER_DEV_PROJECT_ROOT` points at the real checkout, `SUPER_DEV_TEMP_FIX_ID` holds the fix id, and `SUPER_DEV_UPSTREAM_PHASE` is `temp-verify`.

If there is no config, ask the user for:
- The upstream repository URL
- The upstream branch to track (usually `main`)
- Any known customization policies (files to always keep, always take, etc.)

Then run `super-dev upstream status --remote-url <url>` to set things up. If a config already exists, this only adds the git remote and records `remote`/`branch`.

## Workflow

### Phase 1: Assessment

1. Run `super-dev upstream status --verbose` to see what's new upstream. Check the reported base: if it comes from `git merge-base` and the commit count is implausibly large, upstream probably rewrote history. Ask the user for the last-synced upstream commit and pass it via `super-dev upstream status --verbose --base <sha>` (or record it in the config).
2. Present the user with a changelog-style summary:
   - How many commits behind
   - Key themes (deps updates, new features, bug fixes, breaking changes)
   - Notable files that will change
   - Temporary fixes: `status` lists each registered fix with a verdict and evidence. These checks are fast and read-only. `--verify-temp` also runs each fix's regression test; it is opt-in because it executes code and can be slow.
3. Ask: **"Do you want to proceed with the merge? Or would you prefer a partial merge (e.g., deps only)?"**

### Phase 2: Start Merge

1. Run `super-dev upstream status --start-merge` to attempt the merge. It creates an `upstream-merge-<timestamp>` branch by default; pass `--merge-branch <name>` to use a named branch (the current branch merges in place, a missing one is created from `HEAD`). Untracked files do not block the merge. Only the `merge` strategy exists. If the config has `baseline` gates, they run first on the pre-merge commit; if one fails, modifies tracked files, commits, or switches branches, nothing is started. Report the failure to the user.
2. If there are conflicts, present them organized by category.
3. Run `super-dev upstream categorize` to get the full picture of ALL changed files.

### Phase 3: Conflict Resolution

Work through conflicts systematically:

1. **Apply path policies**: Run `super-dev upstream resolve-batch --strategy ours` and then `super-dev upstream resolve-batch --strategy theirs`. Without `--category` or `--file`, this applies to every changed file with a matching policy, conflicted or not:
   - `theirs` paths (legacy `always_theirs`) → take the upstream version
   - `ours` paths (legacy `always_ours`) → keep the `HEAD` version; files upstream added under these paths are removed

2. **Resolve by category**: For each remaining category, discuss with the user. `super-dev upstream resolve-batch --strategy <ours|theirs> --category <cat>` resolves only that category's conflicts; files that merged cleanly keep both sides' changes.
   - Show the conflict using `super-dev upstream diff <file>` (add `--context <n>` if more surrounding lines help)
   - Explain what upstream changed and what the user has customized
   - Recommend a strategy with reasoning
   - Ask for confirmation before resolving

3. **Manual review items**: For files marked `manual-review` (legacy `manual_review`) or complex conflicts:
   - Show both sides clearly
   - Propose a merged version if possible
   - Edit the file natively and run `super-dev upstream resolve <file> --strategy manual` (or pass the merged content via `--stdin` or `--content-file <path>`)

### Phase 4: Exhaustive Impact Analysis & Human Review

This is the most critical phase. After conflicts are resolved, you MUST produce a **comprehensive table of EVERY changed file** — not just conflicts — so the user can make informed decisions about the entire merge.

#### Step 1: Gather data

1. Run `super-dev upstream categorize --diff-stats`
2. For EVERY changed file, run `super-dev upstream diff <file>` to read what actually changed
3. Read the file's current content to understand what the user has customized
4. If the config has `tempFixes`, run `super-dev upstream status` to get each fix's verdict and evidence. When any fix has a `testCommand`, run `super-dev upstream status --verify-temp` instead, after all conflicts are resolved. The regression test runs on the merge result in a throwaway git worktree: first a control run with the fix applied, then again with the fix commits reverted (`git revert --no-commit`). Git commands in the worktree run with hooks disabled, the test command runs in the worktree directory that matches the project root, and the worktree is removed afterwards. On Ctrl-C or SIGTERM the test command and every process it started are stopped before the worktree is removed. The merge branch, its index, and its working tree are never modified. With `--json`, a non-null `tempFixesError` means the assessment itself failed and `tempFixes` is empty; report the error to the user instead of treating it as "no fixes".

#### Step 2: Produce the exhaustive review table

Group files by category and present them in tables like this:

---

**📦 Dependencies (3 files)**

| # | File | What Changed (Detail) | Recommendation |
|---|------|----------------------|----------------|
| 1 | `package.json` | Bumps React 18→19, adds `@auth/core`, removes `next-auth` | ⚠️ **Take** — but verify React 19 compat |
| 2 | `pnpm-lock.yaml` | Lock file regenerated | ✅ **Take** — must match package.json |
| 3 | `tsconfig.json` | Enables `strictNullChecks`, adds path alias `@/db` | ✅ **Take** — may surface new type errors |

**🧩 UI Components (45 files)**

| # | File | What Changed (Detail) | Recommendation |
|---|------|----------------------|----------------|
| 4 | `button.tsx` | Shrinks `lg` variant from `h-11 px-8` to `h-10 px-6` | ⚠️ **Take BUT override** — we want the larger buttons |
| 5 | `avatar.tsx` | Changes from `rounded-full` to `rounded-lg` | ❌ **Keep ours** — we intentionally use circular avatars |
| 6 | `card.tsx` | Adds `ring-1` border, new `variant="outline"` prop | ✅ **Take** — purely additive |
| ... | ... | ... | ... |

**🏗️ App Pages (28 files)**

| # | File | What Changed (Detail) | Recommendation |
|---|------|----------------------|----------------|
| 50 | `home-account-selector.tsx` | Removes `SidebarContext` dependency; defaults `collapsed` to `true` | ✅ **Take** — follows sidebar.tsx change |
| 51 | `dashboard-demo-charts.tsx` | Destructures & discards `content` prop from ChartTooltip render callback (3 places) — fixes type warning | ✅ **Take** — bug fix |
| ... | ... | ... | ... |

**🩹 Temporary Fixes (3 fixes)**

| # | Fix | Reason | Verdict & Evidence | Recommendation |
|---|-----|--------|--------------------|----------------|
| 52 | `fix-null-deref` | Crash on empty input | 🗑️ `obsolete`: regression test passes with our fix reverted | ✅ **Take** upstream's fix, remove ours |
| 53 | `pin-date-parse` | Wrong timezone in date parsing | ⚠ `likely-obsolete`: referenced PR #123 found in upstream history; no test registered | ⚠️ **Take BUT...** remove ours only after checking the bug is gone |
| 54 | `retry-fetch` | Flaky network retries | 📌 `still-needed`: regression test fails with our fix reverted; PR #456 landed, but upstream does not contain our change and its fix covers a different code path | ❌ **Keep ours** |

---

#### Step 3: Use these recommendation markers consistently

- ✅ **Take** — safe to accept, purely beneficial
- ⚠️ **Take BUT...** — accept with a noted caveat or follow-up action
- ❌ **Keep ours** — we've customized this intentionally
- 🔍 **Manual review** — needs human judgment, showing both sides
- ⏭️ **Defer** — skip for now, revisit later

For temporary fixes, map the verdict from `super-dev upstream status` onto these markers and cite the evidence:

| Verdict | Meaning | Recommendation |
|---------|---------|----------------|
| 🗑️ `obsolete` | Regression test passes with the fix reverted, upstream contains the exact patch (patch-ID match), or upstream's tree already contains every change the fix makes (for example inside a squashed PR) | ✅ **Take** upstream's fix, remove ours |
| ⚠ `likely-obsolete` | The referenced upstream commit or PR landed, but no test confirms the bug is gone | ⚠️ **Take BUT...** verify before removing |
| 🔍 `needs-review` | Upstream changed files the fix touches, upstream contains only some fix commits, the referenced PR landed and was then reverted, or the test could not run cleanly (revert conflict, test fails even with the fix, trial merge conflict) | 🔍 **Manual review** |
| 📌 `still-needed` | Regression test fails with the fix reverted | ❌ **Keep ours** |
| ❔ `unknown` | No evidence either way | 🔍 **Manual review** or ⏭️ **Defer** |

Verdict precedence: the regression test outranks everything. A `still-needed` fix stays even if the referenced PR landed. A revert conflict is `needs-review`, never `obsolete`. When upstream already contains the fix's changes (an exact patch-ID match, or the fix's diff reverse-applies cleanly to upstream's tree), the test is skipped and the verdict is `obsolete`, because reverting the fix would also remove upstream's identical lines. If upstream contains only some fix commits, the test is skipped too and the verdict is `needs-review`. A `still-needed` verdict next to a landed reference deserves a look at the evidence before you recommend **Keep ours**: if upstream landed the same lines with small differences in the surrounding context, the content check misses it, and reverting the fix still removes upstream's copy. Compare the fix's diff with upstream's commit, and recommend 🔍 **Manual review** when they make the same change.

#### Step 4: Present and wait for user decision

After presenting the full table:

1. Call out files that need special attention (⚠️ and 🔍 items)
2. Ask: **"Here's my analysis of all N changed files. Do you want to:**
   - **Accept all ✅ recommendations as-is?**
   - **Override any specific items?**
   - **Discuss any ⚠️/🔍 items in detail?"**
3. **DO NOT proceed until the user confirms.** This is the primary decision gate.
4. Apply the user's decisions using `super-dev upstream resolve <file> --strategy <ours|theirs|manual>` or `super-dev upstream resolve-batch --strategy <ours|theirs> --file <path>...`
5. For temporary fixes, you recommend with evidence and the user decides. Only after the user explicitly approves removing a fix, remove its code the way the user chose (revert the fix commits or resolve the files) and then run `super-dev upstream temp remove <id>`. That command removes only the registry entry and never reverts code. Never remove a fix on the user's behalf.

#### Step 5: Detect pattern migrations

After the user approves the file-level decisions, scan for cascading impacts:

1. Identify API/pattern changes in the accepted files:
   - Component prop renames or removals
   - Function signature changes
   - Import path changes
   - Removed exports that custom code depends on
   - New patterns replacing old patterns (e.g., `variant="success"` → `className={tokens.success}`)

2. Search the user's custom code (files NOT in the upstream diff) for usages of the old patterns

3. Present as a migration checklist:
   - "Upstream changed `Button` to remove the `variant='success'` prop. I found 6 files in your custom code still using it:"
   - List each file and the specific line

4. Ask: **"I found N call sites that need migration. Want me to update them?"**

### Phase 5: Migration

For each pattern change detected:
1. Show the old pattern vs new pattern
2. List all files using the old pattern
3. Propose the migration for each file
4. Apply changes with user approval

### Phase 6: Verification

1. Run `super-dev upstream verify`. It runs the config's `verify` gates, falling back to typecheck and lint for the detected package manager. (Pass `--command <cmd>...` to override commands, or `--deps-installed` if you already ran a fresh install after dependency changes.)
2. If errors exist, categorize them:
   - **Caused by upstream changes** (new stricter types, removed APIs) → fix them
   - **Pre-existing issues** (the code had these before) → note but don't block
   - **Caused by dependency upgrades** (new Node/TS version) → may need clean install first
3. Fix upstream-caused errors iteratively (max 3 passes).
4. If lint errors occur, run `super-dev upstream verify --fix`.
5. **Visual differences (MANDATORY USER APPROVAL)**: If `super-dev upstream verify` lists any artifacts under "Visual differences", **every single one is a regression until the user explicitly approves it**. Do not classify a diff as acceptable because you can explain its cause; an explained change is still a change the user has not seen. Show every changed screen (each listed artifact, by its absolute path) to the user, describe what differs, and ask the user to approve or reject each one individually.
6. Report final status to the user.

### Phase 7: Complete

1. Ask the user: **"All checks pass. Ready to commit the merge?"**
2. Run `super-dev upstream complete --message "<descriptive commit message>"`.
   - If there are diff artifacts, pass **only** the ones the user explicitly approved after seeing them via repeatable `--approve-artifact <path>` flags (e.g., `--approve-artifact path/a.png --approve-artifact path/b.png`). **Never approve on the user's behalf.**
   - The CLI refuses to commit while any artifact is unapproved, and an artifact whose content changed since its approval must be shown and approved again.
   - For a rejected diff, fix the cause and run `super-dev upstream verify` again.
   - `complete` stages tracked files only (`git add -u`) and commits on the merge branch; the commit has upstream as its second parent. It does not touch any other branch unless you pass `--merge-to <branch>`.
3. Suggest pushing the merge branch and opening a PR. Only pass `--merge-to <branch>` (and optionally `--no-cleanup` to keep the merge branch) if the user explicitly asks to merge into another branch locally.

## Decision Heuristics

When recommending resolution strategies, apply these principles:

| File Type | Default Strategy | Reasoning |
|-----------|-----------------|-----------|
| Package manifests (package.json) | Take theirs, review scripts | You want upstream deps, but your scripts may differ |
| Lock files | Take theirs + reinstall | Must match package.json |
| Framework config (next.config, tsconfig) | Take theirs carefully | Usually safe, but check for custom settings |
| UI components (shadcn-style) | Take theirs | You get bug fixes; customize via overrides |
| Layout/page files you've customized | Keep ours | Your branding/customization is intentional |
| Auth flows | Manual review | Security-sensitive, can't blindly accept |
| Marketing/landing pages | Keep ours | Entirely custom content |
| Utility/lib files | Take theirs | Bug fixes and improvements |
| Types/schemas | Take theirs | Need to stay in sync with upstream |
| Environment/deploy config | Keep ours | Environment-specific |

## Important Rules

- **Never resolve a conflict without explaining what both sides contain.** The user needs to understand what they're accepting or rejecting.
- **Always check for pattern migrations.** The most dangerous upstream changes aren't conflicts — they're API changes in files that merge cleanly but leave your custom code calling a now-defunct API.
- **Run verification before completing.** Never merge without a typecheck passing.
- **Any visual difference is a regression until the user approves it.** Never decide a diff is acceptable because you can explain its cause. Show every changed screen to the user, ask for approval of each one, and pass to `--approve-artifact` only the artifacts the user explicitly approved.
- **If in doubt, keep ours.** It's safer to miss an upstream improvement than to break something that's working.
- **Track what was skipped.** If the user defers changes, note them so they can be revisited later.
- **Temporary fixes are never removed automatically and never tracked with inline code markers.** The CLI only reports verdicts; the user decides, and the registry in the config is the only record.

## Handling Partial Merges

If the user wants only specific changes:
1. Start the merge normally (`super-dev upstream status --start-merge`)
2. For files outside the desired scope, resolve all as `ours` (`super-dev upstream resolve-batch --strategy ours --file <path>...`)
3. Only take `theirs` for the subset they want
4. Note in the commit message (`--message`) what was taken and what was deferred

## Handling Dependency Upgrades

Dependency changes often cascade:
1. After resolving `package.json`/lockfile conflicts, suggest running `rm -rf node_modules && npm install` (or equivalent for pnpm/yarn/bun)
2. Check if Node version changed (look at `.nvmrc`, `.node-version`, `engines` field)
3. Check if TypeScript version bumped significantly (may need `@ts-ignore` cleanup or stricter type fixes)
4. After reinstall, run `super-dev upstream verify --deps-installed` — some errors disappear with fresh deps

## Recovery

If anything goes wrong:
- Run `super-dev upstream abort` to undo the merge (`git merge --abort`)
- If the CLI created the merge branch, it returns to the previous branch and deletes it; an in-place merge stays on its branch
- You can start fresh with `super-dev upstream status --start-merge`

Begin by checking whether an upstream config exists (the `upstream` key in `.super-dev/config.json`, or legacy `.upstream/config.json` / `.zed/super-dev/config.json`). If not, help the user set it up with `super-dev upstream status --remote-url <url>`. Then run `super-dev upstream status --verbose` to assess what's available upstream.
