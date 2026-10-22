# Copy & Tone

> Writing guidelines, microcopy standards, feedback messaging, and AI copy anti-patterns.

---

## Action Feedback & Status Messages

### Rule: Punchy Action Feedback

Avoid robotic, passive, wordy AI boilerplate. State what happened concisely in direct past tense or plain English.

❌ **Bad / Anti-Pattern (What AI often outputs):**
- "Your changes have been successfully saved to the server."
- "The item was successfully deleted from your workspace."
- "Operation completed successfully."
- "Please note that the process has finished."

✅ **Good / Expected:**
- "Changes saved."
- "Item deleted."
- "Workspace updated."
- "Saved."

**Key Takeaways:**
- Never use "successfully". If the notification appears, success is implicit.
- Strip conversational filler ("Please note", "Feel free to", "We have updated...").

---

## Button & Action Labels

### Rule: Action Button Sentence Case

Action buttons, links, and tab triggers should use **sentence case**, not Title Case or ALL CAPS (unless an established brand acronym).

❌ **Bad / Anti-Pattern:**
```tsx
<Button>Save All Changes</Button>
<Button>Create New Project</Button>
<Button>SEND INVITATION</Button>
```

✅ **Good / Expected:**
```tsx
<Button>Save changes</Button>
<Button>Create project</Button>
<Button>Send invitation</Button>
```

**Key Takeaways:**
- Only capitalize the first word and proper nouns.
- Keep verb + noun minimal. Don't add unnecessary filler words ("Save all your profile changes" → "Save profile").

---

## Error Handling & Recovery

### Rule: Blameless, Actionable Errors

Don't blame the user, output raw system errors, or write vague dead ends ("An error occurred"). Explain what happened in 1 sentence and provide an immediate remedy.

❌ **Bad / Anti-Pattern:**
- "Error 500: Failed to fetch resources."
- "You entered an invalid email address."
- "Something went wrong. Please contact system administrator."

✅ **Good / Expected:**
- "Couldn't save changes. Check your internet connection and try again."
- "Enter a valid email address (e.g. name@example.com)."
- "Couldn't load projects. [Try again]"
