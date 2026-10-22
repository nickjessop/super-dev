# Patterns

> Compound UI layouts, form flows, disclosure patterns, feedback mechanisms, and empty states.

---

## Disclosure & Overlays

### Rule: Inline Disclosure Over Modals for Simple Actions

Do not reach for a blocking modal dialog for single-field inputs or simple confirmations. Prefer inline expanders, popovers, or contextual toolbars.

❌ **Bad / Anti-Pattern (AI reflex):**
Opening a large centered `<Dialog>` or `<Modal>` just to ask the user to rename an item or enter a single tag.

✅ **Good / Expected:**
Use an inline editable text field (`<InlineEdit />`) or a lightweight anchor popover (`<Popover>`). Reserve modals for multi-step destructive confirmations or complex workflows.

---

## Empty States

### Rule: Actionable Empty States

Never show an empty container with just "No items found." Always explain what belongs here and offer a primary action to create the first item.

❌ **Bad / Anti-Pattern:**
```tsx
<div className="p-8 text-center text-muted-foreground">
  No items found.
</div>
```

✅ **Good / Expected:**
```tsx
<div className="flex flex-col items-center justify-center p-8 text-center border border-dashed rounded-lg">
  <FolderIcon className="w-10 h-10 text-muted-foreground mb-3" />
  <h3 className="text-sm font-semibold">No projects yet</h3>
  <p className="text-xs text-muted-foreground mt-1 mb-4">
    Create your first project to start organizing tasks.
  </p>
  <Button size="sm">Create project</Button>
</div>
```
