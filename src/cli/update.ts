import type { CliContext, CommandResult } from "../types.js";
import { cmdOk } from "../types.js";
import {
  listAvailableSkills,
  loadSavedInstallConfig,
  resolveAgentsMdTargets,
  superDevInstall,
  superDevUninstall,
  superDevUpdate,
  type UpdateOptions,
} from "../lib/update-tools.js";
import {
  CliError,
  parseSubcommandArgs,
  rejectExtraPositionals,
  stringList,
} from "./args.js";
import { promptConfirm, promptMultiSelect } from "./prompt.js";

const UPDATE_USAGE = "super-dev update [--skip-pull]";
const INSTALL_USAGE =
  "super-dev install [--all | --no-skills | --skill <name>... | --skills <a,b> | --list-skills] [--agents-md | --no-agents-md] [--agents-md-file <path>...]";
const UNINSTALL_USAGE = "super-dev uninstall";

export const UPDATE_HELP = `Usage: ${UPDATE_USAGE}

Update Super Dev: pull latest from git, rebuild, sync your selected skills to
~/.agents/skills/ (plus ~/.claude/skills/ and ~/.kiro/skills/ when installed),
re-sync managed global AGENTS.md/CLAUDE.md/Kiro steering instructions when
enabled, and verify the CLI binary symlink and PATH resolution.

Options:
  --skip-pull        Skip git pull and rebuild (only sync skills, managed AGENTS.md, and CLI link)
  --json             Output machine-readable JSON
  -h, --help         Show this help message

Examples:
  super-dev update
  super-dev update --skip-pull
`;

export const INSTALL_HELP = `Usage: ${INSTALL_USAGE}

Install Super Dev locally: link ~/.local/bin/super-dev, select and symlink
skills into ~/.agents/skills/ (plus ~/.claude/skills/ if ~/.claude exists and
~/.kiro/skills/ if ~/.kiro exists), optionally manage a compact \`super-dev todo\`
snippet in global AGENTS.md/CLAUDE.md/Kiro steering files, save your selection
to ~/.super-dev/install.json for future \`super-dev update\` runs, and verify PATH.

When run interactively in a terminal with no skill or --agents-md flags, opens
an interactive skill checklist followed by a confirmation prompt for detected
global AGENTS.md/CLAUDE.md files. Standalone --agents-md / --no-agents-md /
--agents-md-file runs preserve your current skill selection. When
non-interactive (CI, agents, --json), defaults to your saved selection or all
skills.

Options:
  --all              Install all available skills (non-interactive)
  --skill <name>     Install a specific skill (repeatable)
  --skills <a,b>     Install a comma-separated list of skills
  --no-skills        Install the CLI binary only (remove any repo skill symlinks)
  --list-skills      List available skills and exit
  --agents-md        Manage compact super-dev todo snippet in detected global AGENTS.md/CLAUDE.md
  --no-agents-md     Disable and remove managed snippet from global AGENTS.md/CLAUDE.md
  --agents-md-file <path>
                     Explicit global instruction file path to manage (repeatable; implies --agents-md)
  --json             Output machine-readable JSON
  -h, --help         Show this help message

Examples:
  super-dev install
  super-dev install --all
  super-dev install --all --agents-md
  super-dev install --agents-md
  super-dev install --skill spec-plan --skill spec-execute --skill code-review
  super-dev install --skills spec-plan,code-review,bug-hunt-diff
  super-dev install --no-skills
  super-dev install --no-agents-md
  super-dev install --list-skills
`;

export const UNINSTALL_HELP = `Usage: ${UNINSTALL_USAGE}

Uninstall Super Dev: remove ~/.local/bin/super-dev, skill symlinks in
~/.agents/skills/ (plus ~/.claude/skills/ and ~/.kiro/skills/) that point into
this repository, managed super-dev blocks from global AGENTS.md/CLAUDE.md/Kiro
steering files, and ~/.super-dev/install.json. User-authored skills and
unrelated files or rules are never touched.

Options:
  --json             Output machine-readable JSON
  -h, --help         Show this help message

Examples:
  super-dev uninstall
  super-dev uninstall --json
`;

export async function runUpdate(
  argv: string[],
  _ctx: CliContext,
  help: boolean,
): Promise<CommandResult | null> {
  if (help) {
    process.stdout.write(UPDATE_HELP);
    return null;
  }

  const parsed = parseSubcommandArgs(
    argv,
    {
      "skip-pull": { type: "boolean" },
    },
    UPDATE_USAGE,
  );
  rejectExtraPositionals(parsed.positionals, 0, UPDATE_USAGE);

  const skipPull = parsed.values["skip-pull"] === true;
  return superDevUpdate({ skipPull });
}

export async function runInstall(
  argv: string[],
  ctx: CliContext,
  help: boolean,
): Promise<CommandResult | null> {
  if (help) {
    process.stdout.write(INSTALL_HELP);
    return null;
  }

  const parsed = parseSubcommandArgs(
    argv,
    {
      all: { type: "boolean" },
      "no-skills": { type: "boolean" },
      "list-skills": { type: "boolean" },
      skill: { type: "string", multiple: true },
      skills: { type: "string" },
      "agents-md": { type: "boolean" },
      "no-agents-md": { type: "boolean" },
      "agents-md-file": { type: "string", multiple: true },
    },
    INSTALL_USAGE,
  );
  rejectExtraPositionals(parsed.positionals, 0, INSTALL_USAGE);

  const allFlag = parsed.values.all === true;
  const noSkillsFlag = parsed.values["no-skills"] === true;
  const listSkillsFlag = parsed.values["list-skills"] === true;
  const agentsMdFlag = parsed.values["agents-md"] === true;
  const noAgentsMdFlag = parsed.values["no-agents-md"] === true;
  const rawAgentsMdFiles = stringList(parsed.values["agents-md-file"]);
  const agentsMdFiles = rawAgentsMdFiles.map((s) => s.trim()).filter(Boolean);
  if (rawAgentsMdFiles.length > 0 && agentsMdFiles.length !== rawAgentsMdFiles.length) {
    throw new CliError("--agents-md-file requires a non-empty file path.", {
      usage: INSTALL_USAGE,
    });
  }
  if (agentsMdFlag && noAgentsMdFlag) {
    throw new CliError("Cannot combine --agents-md and --no-agents-md.", {
      usage: INSTALL_USAGE,
    });
  }
  if (noAgentsMdFlag && agentsMdFiles.length > 0) {
    throw new CliError("Cannot combine --no-agents-md and --agents-md-file.", {
      usage: INSTALL_USAGE,
    });
  }

  const hasAgentsMdFlag =
    agentsMdFlag || noAgentsMdFlag || agentsMdFiles.length > 0;
  const agentsMdOpts: Pick<UpdateOptions, "manageAgentsMd" | "agentsMdFiles"> = {};
  if (noAgentsMdFlag) {
    agentsMdOpts.manageAgentsMd = false;
  } else if (agentsMdFlag || agentsMdFiles.length > 0) {
    agentsMdOpts.manageAgentsMd = true;
  }
  if (agentsMdFiles.length > 0) {
    agentsMdOpts.agentsMdFiles = agentsMdFiles;
  }

  const skillFlags = stringList(parsed.values.skill);
  const skillsCsv =
    typeof parsed.values.skills === "string"
      ? parsed.values.skills
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : [];
  const explicitSkills = [...skillFlags, ...skillsCsv];
  const hasExplicitSkills =
    skillFlags.length > 0 || typeof parsed.values.skills === "string";

  const available = listAvailableSkills();

  if (listSkillsFlag) {
    const maxLen = Math.max(0, ...available.map((s) => s.name.length));
    const lines = [
      "Available skills:",
      ...available.map((s) => {
        const mark = s.installed ? "[x]" : "[ ]";
        return `  ${mark} ${s.name.padEnd(maxLen)}  ${s.summary}`;
      }),
    ];
    return cmdOk(lines.join("\n"), { skills: available });
  }

  // Reject conflicting selection modes
  const modeCount =
    (allFlag ? 1 : 0) + (noSkillsFlag ? 1 : 0) + (hasExplicitSkills ? 1 : 0);
  if (modeCount > 1) {
    throw new CliError(
      "Cannot combine --all, --no-skills, and --skill/--skills.",
      { usage: INSTALL_USAGE },
    );
  }

  if (hasExplicitSkills) {
    if (explicitSkills.length === 0) {
      throw new CliError("--skills requires at least one skill name (or use --no-skills).", {
        usage: INSTALL_USAGE,
      });
    }
    const validNames = new Set(available.map((s) => s.name));
    const unknown = explicitSkills.filter((s) => !validNames.has(s));
    if (unknown.length > 0) {
      throw new CliError(
        `Unknown skill(s): ${unknown.join(", ")}. Available: ${available.map((s) => s.name).join(", ")}.`,
        { usage: INSTALL_USAGE },
      );
    }
    return superDevInstall({ skills: explicitSkills, ...agentsMdOpts });
  }

  if (noSkillsFlag) {
    return superDevInstall({ skills: [], ...agentsMdOpts });
  }

  if (allFlag) {
    return superDevInstall({ skills: available.map((s) => s.name), ...agentsMdOpts });
  }

  // Standalone --agents-md / --no-agents-md / --agents-md-file bypasses the
  // interactive skill picker and preserves the user's current skill selection.
  if (hasAgentsMdFlag) {
    const preservedSkills = available
      .filter((s) => s.defaultSelected)
      .map((s) => s.name);
    return superDevInstall({ skills: preservedSkills, ...agentsMdOpts });
  }

  // Interactive TTY picker when attached to a terminal and not in --json mode
  if (!ctx.json && process.stdin.isTTY && process.stdout.isTTY && available.length > 0) {
    const chosen = await promptMultiSelect(
      "Select Super Dev skills to install:",
      available.map((s) => ({
        value: s.name,
        label: s.name,
        description: s.summary,
        selected: s.defaultSelected,
      })),
    );
    if (chosen === null) {
      process.stderr.write("Install cancelled.\n");
      return { ok: false, text: "", exitCode: 130 };
    }

    const savedConfig = loadSavedInstallConfig();
    const promptTargets =
      savedConfig?.agentsMdFiles !== undefined
        ? resolveAgentsMdTargets({ agentsMdFiles: savedConfig.agentsMdFiles })
        : resolveAgentsMdTargets();
    if (promptTargets.length > 0) {
      const defaultManage =
        savedConfig?.manageAgentsMd ?? chosen.includes("todo");
      process.stdout.write("\n");
      const confirmed = await promptConfirm(
        `Manage compact super-dev todo instructions in ${promptTargets.join(", ")}?`,
        defaultManage,
      );
      if (confirmed === null) {
        process.stderr.write("Install cancelled.\n");
        return { ok: false, text: "", exitCode: 130 };
      }
      agentsMdOpts.manageAgentsMd = confirmed;
      if (confirmed && savedConfig?.agentsMdFiles !== undefined) {
        agentsMdOpts.agentsMdFiles = savedConfig.agentsMdFiles;
      }
    }

    process.stdout.write("\n");
    return superDevInstall({ skills: chosen, ...agentsMdOpts });
  }

  // Non-interactive fallback: saved selection if present, otherwise all skills
  return superDevInstall();
}

export async function runUninstall(
  argv: string[],
  _ctx: CliContext,
  help: boolean,
): Promise<CommandResult | null> {
  if (help) {
    process.stdout.write(UNINSTALL_HELP);
    return null;
  }

  const parsed = parseSubcommandArgs(argv, {}, UNINSTALL_USAGE);
  rejectExtraPositionals(parsed.positionals, 0, UNINSTALL_USAGE);

  return superDevUninstall();
}
