---
name: todo
description: "Create, view, check off, update, or clear persistent todo lists via the `super-dev todo` CLI. Use when tracking follow-up tasks, reminders, or checklists across sessions, or undertaking multi-step ad-hoc work (3+ steps) without an active spec. Do not use when executing a spec under `.specs/` — specs track tasks in `tasks.md`."
---

# Persistent Todo Lists (`super-dev todo`)

Use `super-dev todo` to manage persistent todo lists stored in `~/.super-dev/todo-lists/`. Lists use short readable IDs (`<slug>-<4hex>`, e.g., `refactor-auth-a3f2`), and subcommands accept unambiguous ID prefixes.

> **When NOT to use:** Do not use `super-dev todo` when executing a spec under `.specs/` — specs track tasks directly in `tasks.md` via `super-dev spec task-complete`. (`create` also warns if active `.specs/` tasks exist in `--cwd`.)

## Recommended Workflow

Prefer `create` followed by incremental mutations (`check`, `uncheck`, `add`, `remove`) — this avoids re-sending entire lists and prevents duplicate lists.

### 1. Create a list

Rejects duplicate active goals unless `--force` is passed:

```bash
super-dev todo create \
  --goal "Refactor auth middleware" \
  --done "Audit existing routes" \
  --task "Extract token verifier" \
  --task "Add unit tests"
```

### 2. Read active lists or one checklist

Without an ID, `read` lists active (incomplete) lists sorted with the current project first (completed lists are hidden unless `--all` is passed). With an ID, it shows a numbered checklist and a `Next:` command hint (`nextActions` in `--json`):

```bash
super-dev todo read                    # Active lists (current project first)
super-dev todo read --all              # Include completed lists
super-dev todo read --here             # Only lists for current project
super-dev todo read --project my-app   # Filter by project name
super-dev todo read refactor-auth      # Numbered checklist + Next: hint (prefix OK)
super-dev todo read refactor-auth --json
```

### 3. Update tasks incrementally

Target tasks by 1-based index (e.g., `1 2`) or unique case-insensitive substring:

```bash
super-dev todo check refactor-auth-a3f2 2
super-dev todo check refactor-auth 2 "unit tests"
super-dev todo uncheck refactor-auth-a3f2 2
super-dev todo add refactor-auth-a3f2 "Update docs" "Remove dead helpers"
super-dev todo add refactor-auth-a3f2 "Backfill migration" --done
super-dev todo remove refactor-auth-a3f2 "dead helpers"
```

### 4. Replace a list or bulk-write

- `update <id>` edits the goal and/or replaces tasks on an existing list (requires `<id>`, never creates a duplicate):
  ```bash
  super-dev todo update refactor-auth-a3f2 \
    --goal "Refactor auth middleware (v2)" \
    --done "Audit existing routes" \
    --task "Extract token verifier"
  ```
- `write` creates or full-replaces a list (via flags or JSON on `--stdin`). If `--id` is omitted and an open list with the same normalized goal exists, `write` updates it in place instead of creating a duplicate (pass `--force` to create a new list anyway):
  ```bash
  super-dev todo write --id refactor-auth-a3f2 --goal "Ship feature" --done "Step 1" --task "Step 2"
  printf '%s' '{"goal":"Ship feature","tasks":[{"description":"Step 1","done":true},{"description":"Step 2","done":false}]}' \
    | super-dev todo write --stdin
  ```

### 5. Clear lists

```bash
super-dev todo clear                          # Delete completed lists only
super-dev todo clear --id refactor-auth-a3f2  # Delete one list (ID or prefix)
super-dev todo clear --all                    # Delete all lists
```
