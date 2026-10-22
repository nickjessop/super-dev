# Components

> Component-level conventions, sizing standards, interactive states, and component pairings.

---

## Control Sizing & Alignment

### Rule: Inline Input and Button Heights

When an input and a button share the same row, flex container, or input group, they must have identical explicit heights and aligned vertical metrics. Do not rely on browser default padding or line-heights, which almost always produce a 2–6px height mismatch.

❌ **Bad / Anti-Pattern (What AI often outputs):**
```tsx
// Unequal heights: standard py-2 input (~38px) paired with default button (40px)
<div className="flex gap-2">
  <input
    type="text"
    placeholder="Search projects..."
    className="px-3 py-2 border rounded-md border-input bg-background"
  />
  <button className="h-10 px-4 py-2 bg-primary text-primary-foreground rounded-md">
    Search
  </button>
</div>
```

✅ **Good / Expected:**
```tsx
// Explicit, identical height (e.g. h-10 / 40px) and optical alignment
<div className="flex items-center gap-2">
  <input
    type="text"
    placeholder="Search projects..."
    className="h-10 px-3 text-sm border rounded-md border-input bg-background focus:outline-none focus:ring-2 focus:ring-ring"
  />
  <button className="h-10 px-4 inline-flex items-center justify-center text-sm font-medium rounded-md bg-primary text-primary-foreground hover:bg-primary/90">
    Search
  </button>
</div>
```

**Key Takeaways:**
- If using Tailwind, lock both with the same height class (`h-9` = 36px, `h-10` = 40px, or `h-11` = 44px).
- Always include `items-center` on the parent flex container to prevent cross-axis stretching.
- When using component libraries (e.g. shadcn/ui), ensure corresponding size variants match (e.g. `size="default"` on both).
