---
name: todo
description: "Use when undertaking a multi-step ad-hoc task (3+ steps) without an active spec, or when the user asks to track, view, update, or clear persistent todo lists across sessions via the `super-dev todo` CLI. Do not use when executing a spec — specs have their own task tracking."
---

# Persistent Todo Lists (`super-dev todo`)

Use `super-dev todo` to create, update, read, and clear persistent todo lists stored in `~/.super-dev/todo-lists/`.

> **When NOT to use:** Do not use `super-dev todo` when executing a spec under `.specs/` — specs track tasks directly in `tasks.md` via `super-dev spec task-complete`.

## Commands

### Create a new list

Pass `--goal` and repeatable `--task` (incomplete) / `--done` (completed) flags in exact order:

```bash
super-dev todo write \
  --goal "Refactor auth middleware" \
  --done "Audit existing routes" \
  --task "Extract token verifier" \
  --task "Add unit tests"
```

### Update an existing list

Pass `--id <id>` with the complete updated goal and tasks (full replacement; interleaved `--done`/`--task` order is preserved):

```bash
super-dev todo write \
  --id 1712345678901 \
  --goal "Refactor auth middleware" \
  --done "Audit existing routes" \
  --done "Extract token verifier" \
  --task "Add unit tests"
```

For programmatic or multi-line updates, pipe JSON via `--stdin`:

```bash
printf '%s' '{"goal":"Ship feature","tasks":[{"description":"Step 1","done":true},{"description":"Step 2","done":false}]}' \
  | super-dev todo write --stdin
```

### Read lists

```bash
super-dev todo read           # Summary of all todo lists
super-dev todo read <id>      # Full checklist for one list
super-dev todo read --json    # Structured JSON output
```

### Clear lists

```bash
super-dev todo clear          # Delete only completed lists
super-dev todo clear --id <id>
super-dev todo clear --all
```
