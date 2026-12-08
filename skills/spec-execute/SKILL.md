---
name: spec-execute
description: "Use when executing or resuming implementation tasks for an approved spec under `.specs/`. Orchestrates parallel sub-agent execution in wave dependency order and tracks task completion and parent auto-commits via the `super-dev spec` CLI."
---

# Execute Spec Tasks

You are executing the implementation tasks for a spec. Your role is **orchestrator** — you delegate work to sub-agents, review results, and track progress via the `super-dev spec` CLI. You do NOT implement tasks directly in this thread.

## CLI Reference

```bash
super-dev spec status [name]
super-dev spec read <name> <requirements|design|tasks>
super-dev spec approve <name> <requirements|design|tasks>
super-dev spec task-complete <name> <taskId>
```

## Step 1: Identify the spec

If the user provided a spec name (e.g. `split-sharepoint-onedrive`), use that name and skip straight to Step 2.

Otherwise, run `super-dev spec status` (with no name) to list all specs, then:

- **One or more specs in `implementation` phase** → suggest the most likely one and ask the user to confirm (e.g. "I see `split-sharepoint-onedrive` is ready for implementation. Start executing?")
- **No specs in `implementation` phase** → tell the user and stop (tasks need to be approved first via `spec-plan`)

## Step 2: Load full context

Run these commands to load the spec state and blueprint:
- `super-dev spec status <name>` — get current phase, task progress, and task list
- `super-dev spec read <name> design` — load the implementation blueprint
- `super-dev spec read <name> requirements` — load acceptance criteria

Before proceeding, check:
- **All tasks already complete** → tell the user (e.g. "All 12/12 tasks for `xyz` are already done. Did you mean a different spec?") and stop.
- **Not yet in `implementation` phase** → the spec has unapproved phases. Since the user is asking to execute, that's implicit approval. Run `super-dev spec approve <name> <phase>` for each remaining phase to advance to `implementation` (e.g. if in `tasks` phase, run `super-dev spec approve <name> tasks`; if in `design`, approve `design` then `tasks`). Then continue.

## Step 3: Assess progress

Review the task list. Identify:
- **Completed tasks** — already marked `[x]`, skip these
- **Next incomplete Agent Tasks** — the ones to execute now
- **User Actions** — reference notes for the user (no checkboxes); ignore them during execution
- **Independent tasks** — tasks with no dependency on each other (can run in parallel)
- **Dependent tasks** — tasks that must wait for others to finish first
- **Wave graph** — if `tasks.md` has a `## Task Dependency Graph` section, read the wave JSON. Execute waves in dependency order. Within a wave, parallelize tasks unless the wave notes say `[serial]`.

Present a brief summary:
> "Spec `xyz`: 4/12 agent tasks complete. Next up: tasks 2.1, 2.2 (parallel), then 2.3 (depends on 2.1). Ready to start?"

Wait for user confirmation before executing.

## Step 4: Execute via sub-agents

For each task (or group of independent tasks), delegate to sub-agents.

**Each sub-agent message MUST include:**
1. The specific task ID and description
2. The relevant section(s) from `design.md` — architecture, data model, API shape, whatever the task needs
3. The relevant requirement numbers and their acceptance criteria from `requirements.md`
4. The file paths and project conventions the task will touch
5. Any context from previously completed tasks that this task depends on
6. The full task body (Files, Constraint, Failure mode) — not just the title line

**Parallel execution:** If tasks 2.1 and 2.2 are independent, delegate both simultaneously. Wait for both to complete before moving to 2.3 if it depends on them.

**Scope each delegation tightly.** A sub-agent should be able to complete its task without reading the entire codebase. Give it exactly the files and context it needs.

**Match verification to task tier:**
- **[T1] Mechanical** — verify the change compiles. No test required.
- **[T2] Implementation** (default if no tier marker) — run targeted tests + compile + lint for the changed files.
- **[T3] Gate** — run the full verification pipeline (all tests, typecheck, lint). Must pass before proceeding.

## Step 5: Review and complete

After each sub-agent finishes:
1. Briefly review what it did (check the summary it returns)
2. If the work looks correct, run `super-dev spec task-complete <name> <taskId>` for each subtask
3. When all subtasks under a parent are done, run `super-dev spec task-complete <name> <taskId>` for the parent — **this auto-commits with a meaningful message**
4. If something looks wrong, either fix it with a follow-up delegation or flag it for the user

## Step 6: Repeat

Move to the next wave of tasks. Continue until all tasks are complete or you hit a blocker.

## Special task types

- **"Run: `<command>`"** — execute the command yourself, don't delegate
- **User Actions section** — ignore this section; it contains reference notes for the user, not tasks to execute

## Rules

- **Do NOT implement tasks directly in this thread.** Delegate to sub-agents. This thread is for orchestration only.
- **Do NOT skip tasks or reorder them** unless you've verified there are no dependencies.
- **Do NOT manually run `git commit`.** `super-dev spec task-complete` handles commits automatically on parent task completion.
- **Do NOT mark a task complete without verifying the work.**
- **Do NOT scan the full codebase.** Read only the files relevant to the current task.
- **Park blocked tasks, don't stop.** If a task is ambiguous or blocked:
  1. Record the blocking question as a comment in the task body
  2. Skip the task and continue with tasks that do not depend on it
  3. When execution pauses or completes, surface all blocked tasks and their questions in a summary
  - Only stop entirely if the design itself needs revision (fundamental architecture issue).
- **Do NOT use todo list tools** (`todo_write`, `todo_read`, `todo_clear`) during spec execution. Specs have their own task tracking via `tasks.md` and `super-dev spec task-complete`.

Begin by identifying the spec (Step 1), then load context and assess progress before executing.
