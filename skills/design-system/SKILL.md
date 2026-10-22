---
name: design-system
description: "Living auto-building design system manager. Use when establishing, updating, capturing, or checking design rules, UI conventions, component sizing standards, copy patterns, good vs bad examples, or anti-patterns in docs/design-system."
---

# Living Design System

Manage and evolve the project's living design system located in `docs/design-system/` (or legacy `.zed/super-dev/design-system/`).

Unlike static brand guidelines, this design system is **emergent and bottom-up**: it captures concrete design decisions, component pairing rules, and copy patterns as you build, using **Good vs. Bad / Anti-Pattern** pairs.

---

## Directory Structure

Inspired by Material Design 3 (M3), all design memory is maintained under `docs/design-system/`:

```
docs/design-system/
├── INDEX.md             # Hub: Core Design Laws, Quick Cheatsheet, Rule Registry
├── foundations.md       # Colors, typography, spacing scale, elevation, border-radius
├── components.md        # Component sizing, pairing, states, inputs, buttons, cards
├── patterns.md          # Layout compositions, forms, empty states, modals vs inline
└── copy.md              # Voice, tone, action labels, AI slop anti-patterns vs product copy
```

---

## Initialization & Scaffolding

Before reading or writing rules in any project, check if `docs/design-system/INDEX.md` (or `.zed/super-dev/design-system/INDEX.md`) exists.

**If missing:**
1. Create directory `<project-root>/docs/design-system/`.
2. Scaffold the 5 files (`INDEX.md`, `components.md`, `copy.md`, `foundations.md`, `patterns.md`).
3. Check if the project has an `AGENTS.md`. If it does and lacks a design reference, append:

```markdown
## Design System & UI Conventions
Before creating or modifying UI components, styling, or copy, read `docs/design-system/INDEX.md` and the relevant category document (`components.md`, `copy.md`, etc.). Always follow documented Good patterns and strictly avoid Anti-Patterns.
```

---

## Operation Modes

### 1. Capture / Update Rule (Auto-Detected or Explicit)

Triggered whenever the user:
- States a design preference or rule (e.g., *"inputs on the same line as buttons must match height"*)
- Corrects UI styling, spacing, or sizing
- Criticizes or corrects AI copy (e.g., *"don't write robotic AI messages"*, *"use sentence case"*)
- Shows a before/after improvement and wants it remembered
- Explicitly runs `/design-system` or says *"remember this design rule"*

#### Capture Workflow:
1. **Identify the Target Directory**:
   - Prefer `docs/design-system/` if it exists (or by default for new setups).
   - If `.zed/super-dev/design-system/` exists, maintain continuity there.

2. **Identify the Category**:
   - `components.md`: Sizing, pairing (e.g., button + input), interactive states, variants.
   - `copy.md`: UI copy, action labels, success/error toasts, empty-state text, AI boilerplate anti-patterns.
   - `foundations.md`: Color palette, typography scale, border-radius tokens, elevation/shadows.
   - `patterns.md`: Layout rhythms, form layout, modals vs progressive disclosure, notifications.

3. **Format as a Concrete Good vs. Bad Comparison**:
   Always provide exact code or copy snippets showing what AI typically outputs wrong vs. the correct standard.

   ```markdown
   ### Rule: <Concise Descriptive Title>
   <One sentence explaining the rule and why it exists.>

   ❌ **Bad / Anti-Pattern (What AI often outputs):**
   ```tsx
   // Code or text showing the mistake
   ```

   ✅ **Good / Expected:**
   ```tsx
   // Code or text showing the expected pattern
   ```
   ```

4. **Check for Existing Rules**:
   - Read the target category file first to see if a similar rule already exists.
   - If it exists, update or refine it.
   - If new, append it under the appropriate section.

5. **Update `INDEX.md` Rule Registry**:
   Add or update the row in the quick-reference table in `INDEX.md`.

6. **Confirm Concisely**:
   Provide a 1–2 line confirmation with the rule title and file path. Do not be overly verbose.

---

### 2. Pre-flight Check (Before Implementing UI)

Whenever writing or modifying UI components, pages, or styling:
1. **Read `INDEX.md`** first to review the Universal Design Laws.
2. **Read the relevant category file** (e.g., `components.md` for inputs/buttons, `copy.md` for text/dialogs).
3. **Apply the recorded Good patterns** and avoid any listed Anti-Patterns.
4. If a design decision made during implementation creates a new reusable convention, record it.

---

### 3. Design Audit / Review

When asked to review, critique, or audit UI surfaces:
1. Read `INDEX.md` and the category files.
2. Inspect the component or page code against the recorded rules.
3. Call out specific violations by line number, referencing the matching rule in `docs/design-system/`.
4. Provide the exact fix based on the ✅ Good pattern.
