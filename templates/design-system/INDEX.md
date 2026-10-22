# Living Design System

> Bottom-up, emergent design rules and conventions. Before writing UI code, consult the Universal Laws below and the relevant category document.

---

## Universal Design Laws

1. **Parity in Control Sizing**: Interactive controls sharing a row (e.g. inputs and buttons) must share identical explicit heights and vertical optical alignment.
2. **Concise Human Copy**: UI text must be direct and human. Eliminate passive AI boilerplate ("Operation completed successfully", "Please note that...").
3. **No Unintentional Generic Defaults**: Avoid raw unstyled browser form controls or uncalibrated default Tailwind heights.
4. **Concrete Good vs Bad Precedence**: Follow the documented examples in each category doc over generic LLM defaults.

---

## Category Directory

- [Components](components.md) — Sizing, states, interactive components, pairing rules.
- [Copy & Tone](copy.md) — Voice, tone, action labels, error/success messaging, AI anti-patterns.
- [Foundations](foundations.md) — Colors, typography scales, elevation, border radii, spacing tokens.
- [Patterns](patterns.md) — Form compositions, modal vs inline disclosure, layout rhythm, empty states.

---

## Rule Registry

| Rule Name | Category | Summary |
|---|---|---|
| [Inline Input and Button Heights](components.md#rule-inline-input-and-button-heights) | `components.md` | Controls on the same row must match height (`h-10`, `h-9`, etc.) |
| [Punchy Action Feedback](copy.md#rule-punchy-action-feedback) | `copy.md` | Avoid robot boilerplate; use direct past-tense status ("Changes saved") |
| [Action Button Sentence Case](copy.md#rule-action-button-sentence-case) | `copy.md` | Use sentence case for button labels ("Save changes", not "Save Changes") |
| [Blameless, Actionable Errors](copy.md#rule-blameless-actionable-errors) | `copy.md` | Explain what happened without jargon and provide a direct recovery path |
| [Intentional Dark / Light Neutral Tinting](foundations.md#rule-intentional-dark--light-neutral-tinting) | `foundations.md` | Tint neutrals toward brand hue; avoid stark `#000` / `#fff` |
| [Inline Disclosure Over Modals](patterns.md#rule-inline-disclosure-over-modals-for-simple-actions) | `patterns.md` | Avoid blocking modals for single-field actions or minor edits |
| [Actionable Empty States](patterns.md#rule-actionable-empty-states) | `patterns.md` | Pair empty message with context and a primary creation CTA |
