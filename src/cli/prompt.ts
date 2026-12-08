import { emitKeypressEvents, type Key } from "readline";

export interface SelectOption {
  value: string;
  label: string;
  description: string;
  selected: boolean;
}

/**
 * Zero-dependency interactive multi-select checklist for a TTY terminal.
 * Returns the selected option values, or `null` if cancelled (Ctrl+C / Esc / q).
 */
export async function promptMultiSelect(
  title: string,
  options: SelectOption[],
): Promise<string[] | null> {
  if (options.length === 0) return [];

  const stdin = process.stdin;
  const stdout = process.stdout;
  if (!stdin.isTTY || !stdout.isTTY) {
    return options.filter((o) => o.selected).map((o) => o.value);
  }

  const state = options.map((o) => ({ ...o }));
  let cursor = 0;
  let renderedLines = 0;

  const maxLabelLen = Math.max(...state.map((o) => o.label.length));

  function truncate(text: string, maxWidth: number): string {
    if (maxWidth <= 3) return text.slice(0, Math.max(0, maxWidth));
    return text.length > maxWidth ? text.slice(0, maxWidth - 1) + "…" : text;
  }

  function render(): void {
    const cols = stdout.columns || 80;
    if (renderedLines > 0) {
      stdout.write(`\x1b[${renderedLines}A\x1b[J`);
    }

    const lines: string[] = [];
    lines.push(title);
    lines.push(
      "  (↑/↓ move, Space toggle, a all/none, Enter confirm, Esc/q cancel)",
    );

    for (let i = 0; i < state.length; i++) {
      const item = state[i];
      const pointer = i === cursor ? "❯" : " ";
      const box = item.selected ? "[x]" : "[ ]";
      const label = item.label.padEnd(maxLabelLen);
      const prefix = `${pointer} ${box} ${label}  `;
      const availDesc = Math.max(10, cols - prefix.length - 1);
      const desc = item.description ? truncate(item.description, availDesc) : "";
      lines.push(desc ? `${prefix}${desc}` : prefix.trimEnd());
    }

    const selectedCount = state.filter((s) => s.selected).length;
    lines.push(`  Selected: ${selectedCount}/${state.length}`);

    stdout.write(lines.join("\n") + "\n");
    renderedLines = lines.length;
  }

  return new Promise<string[] | null>((resolve) => {
    const wasRaw = Boolean(stdin.isRaw);
    emitKeypressEvents(stdin);
    stdin.setRawMode(true);
    stdin.resume();
    stdout.write("\x1b[?25l"); // hide cursor

    let finished = false;
    function finish(result: string[] | null): void {
      if (finished) return;
      finished = true;
      stdin.removeListener("keypress", onKeypress);
      stdin.removeListener("end", onClose);
      stdin.removeListener("close", onClose);
      try {
        stdin.setRawMode(wasRaw);
      } catch {
        // ignore
      }
      stdin.pause();
      stdout.write("\x1b[?25h"); // show cursor
      resolve(result);
    }

    function onClose(): void {
      finish(null);
    }

    function onKeypress(_ch: string, key: Key): void {
      if (!key) return;

      if (
        (key.ctrl && (key.name === "c" || key.name === "d")) ||
        key.name === "escape" ||
        key.name === "q"
      ) {
        finish(null);
        return;
      }

      if (key.name === "return" || key.name === "enter") {
        finish(state.filter((s) => s.selected).map((s) => s.value));
        return;
      }

      if (key.name === "up" || key.name === "k") {
        cursor = (cursor - 1 + state.length) % state.length;
        render();
        return;
      }

      if (key.name === "down" || key.name === "j") {
        cursor = (cursor + 1) % state.length;
        render();
        return;
      }

      if (key.name === "space") {
        state[cursor].selected = !state[cursor].selected;
        render();
        return;
      }

      if (key.name === "a") {
        const allSelected = state.every((s) => s.selected);
        for (const item of state) {
          item.selected = !allSelected;
        }
        render();
      }
    }

    stdin.on("keypress", onKeypress);
    stdin.once("end", onClose);
    stdin.once("close", onClose);
    render();
  });
}

/**
 * Zero-dependency interactive yes/no confirmation prompt for a TTY terminal.
 * Enter accepts `defaultYes`, `y`/`Y` returns `true`, `n`/`N` returns `false`,
 * and Ctrl+C / Ctrl+D / Esc / EOF returns `null`. Non-TTY returns `defaultYes`.
 */
export async function promptConfirm(
  question: string,
  defaultYes = true,
): Promise<boolean | null> {
  const stdin = process.stdin;
  const stdout = process.stdout;
  if (!stdin.isTTY || !stdout.isTTY) {
    return defaultYes;
  }

  const hint = defaultYes ? "[Y/n]" : "[y/N]";
  stdout.write(`${question} ${hint} `);

  return new Promise<boolean | null>((resolve) => {
    const wasRaw = Boolean(stdin.isRaw);
    emitKeypressEvents(stdin);
    stdin.setRawMode(true);
    stdin.resume();

    let finished = false;
    function finish(result: boolean | null, echo?: string): void {
      if (finished) return;
      finished = true;
      stdin.removeListener("keypress", onKeypress);
      stdin.removeListener("end", onClose);
      stdin.removeListener("close", onClose);
      try {
        stdin.setRawMode(wasRaw);
      } catch {
        // ignore
      }
      stdin.pause();
      stdout.write(echo !== undefined ? `${echo}\n` : "\n");
      resolve(result);
    }

    function onClose(): void {
      finish(null);
    }

    function onKeypress(ch: string, key: Key): void {
      if (
        (key?.ctrl && (key.name === "c" || key.name === "d")) ||
        key?.name === "escape"
      ) {
        finish(null);
        return;
      }

      if (key?.name === "return" || key?.name === "enter") {
        finish(defaultYes, defaultYes ? "yes" : "no");
        return;
      }

      if (!key?.ctrl && !key?.meta) {
        const lower = (ch || key?.name || "").toLowerCase();
        if (lower === "y") {
          finish(true, "yes");
          return;
        }
        if (lower === "n") {
          finish(false, "no");
          return;
        }
      }
    }

    stdin.on("keypress", onKeypress);
    stdin.once("end", onClose);
    stdin.once("close", onClose);
  });
}
