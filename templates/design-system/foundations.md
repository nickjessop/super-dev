# Foundations

> Core visual primitives: colors, typography scales, elevation, shadows, border radii, and spacing tokens.

---

## Color & Contrast

### Rule: Intentional Dark / Light Neutral Tinting

Avoid pure `#000000` or `#ffffff` backgrounds and text where possible. Tint neutrals slightly toward the brand accent hue for richer optical depth.

❌ **Bad / Anti-Pattern:**
```css
/* Harsh stark black/white */
body {
  background-color: #000000;
  color: #ffffff;
}
```

✅ **Good / Expected:**
```css
/* Subtly tinted neutrals (slate / zinc / warm gray depending on brand) */
body {
  background-color: hsl(222.2 84% 4.9%);
  color: hsl(210 40% 98%);
}
```

---

## Spacing & Density

### Rule: Consistent Layout Density

Interactive touch targets must be at least 36px (dense desktop) to 44px (touch/mobile). Spacing between related fields should be 12–16px (`gap-3` to `gap-4`), while section spacing should be 24–32px (`gap-6` to `gap-8`).
