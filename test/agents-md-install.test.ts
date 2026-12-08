import { describe, test } from "node:test";
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "fs";
import { tmpdir } from "os";
import { join } from "path";
import {
  AGENTS_MD_END_MARKER,
  AGENTS_MD_SNIPPET,
  AGENTS_MD_START_MARKER,
  listAvailableSkills,
  loadInstallConfig,
  removeAgentsMdSnippet,
  resolveAgentsMdTargets,
  superDevInstall,
  superDevUninstall,
  superDevUpdate,
  syncAgentsMdFile,
  type AgentsMdSyncResult,
} from "../src/lib/update-tools.js";
import { CliError } from "../src/cli/args.js";
import { runInstall } from "../src/cli/update.js";
import { promptConfirm } from "../src/cli/prompt.js";

function createTempDir(prefix: string): { root: string; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), prefix));
  return {
    root,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function setupInstallerFixture(root: string, skillNames: string[]) {
  const skillsSrcDir = join(root, "skills-src");
  const skillsDestDir = join(root, "skills-dest");
  const localBinDir = join(root, "local-bin");
  const cliShPath = join(root, "cli.sh");
  const cliJsPath = join(root, "dist", "cli.js");
  const installConfigPath = join(root, "install.json");

  for (const name of skillNames) {
    mkdirSync(join(skillsSrcDir, name), { recursive: true });
    writeFileSync(
      join(skillsSrcDir, name, "SKILL.md"),
      `---\nname: ${name}\ndescription: Skill ${name} summary.\n---\n# ${name}\n`,
    );
  }
  mkdirSync(join(root, "dist"), { recursive: true });
  writeFileSync(cliShPath, "#!/bin/sh\necho ok\n");
  chmodSync(cliShPath, 0o755);
  writeFileSync(cliJsPath, "console.log('ok');\n");

  return {
    skillsSrcDir,
    skillsDestDir,
    localBinDir,
    cliShPath,
    cliJsPath,
    installConfigPath,
    pathEnv: localBinDir,
  };
}

describe("OPT_IN_BY_DEFAULT skill selection", () => {
  test("todo is defaultSelected=true while upstream-merge/design-system/thread-history remain opt-in", () => {
    const { root, cleanup } = createTempDir("super-dev-opt-in-");
    try {
      const f = setupInstallerFixture(root, [
        "todo",
        "upstream-merge",
        "design-system",
        "thread-history",
        "spec-plan",
      ]);

      const skills = listAvailableSkills({
        skillsSrcDir: f.skillsSrcDir,
        skillsDestDir: f.skillsDestDir,
        installConfigPath: f.installConfigPath,
      });

      const byName = new Map(skills.map((s) => [s.name, s]));
      assert.equal(byName.get("todo")?.defaultSelected, true);
      assert.equal(byName.get("spec-plan")?.defaultSelected, true);
      assert.equal(byName.get("upstream-merge")?.defaultSelected, false);
      assert.equal(byName.get("design-system")?.defaultSelected, false);
      assert.equal(byName.get("thread-history")?.defaultSelected, false);
    } finally {
      cleanup();
    }
  });
});

describe("resolveAgentsMdTargets", () => {
  test("returns [] when skillsDestDir is overridden and agentsMdFiles is omitted (hermetic guard)", () => {
    const { root, cleanup } = createTempDir("super-dev-targets-guard-");
    try {
      const targets = resolveAgentsMdTargets({
        skillsDestDir: join(root, "skills-dest"),
      });
      assert.deepEqual(targets, []);
    } finally {
      cleanup();
    }
  });

  test("returns unique resolved paths when agentsMdFiles is explicitly provided", () => {
    const { root, cleanup } = createTempDir("super-dev-targets-explicit-");
    try {
      const fileA = join(root, "a", "AGENTS.md");
      const fileB = join(root, "b", "CLAUDE.md");
      const targets = resolveAgentsMdTargets({
        skillsDestDir: join(root, "skills-dest"),
        agentsMdFiles: [fileA, fileB, fileA],
      });
      assert.deepEqual(targets, [fileA, fileB]);
    } finally {
      cleanup();
    }
  });

  test("auto-detects only existing ~/.config/zed, ~/.claude, ~/.codex, and ~/.kiro directories without creating missing ones", () => {
    const { root, cleanup } = createTempDir("super-dev-targets-home-");
    const prevHome = process.env.HOME;
    try {
      process.env.HOME = root;
      assert.deepEqual(resolveAgentsMdTargets(), []);

      mkdirSync(join(root, ".config", "zed"), { recursive: true });
      mkdirSync(join(root, ".codex"), { recursive: true });

      const targets = resolveAgentsMdTargets();
      assert.deepEqual(targets, [
        join(root, ".config", "zed", "AGENTS.md"),
        join(root, ".codex", "AGENTS.md"),
      ]);
      assert.equal(existsSync(join(root, ".claude")), false);
      assert.equal(existsSync(join(root, ".kiro")), false);

      mkdirSync(join(root, ".claude"), { recursive: true });
      mkdirSync(join(root, ".kiro"), { recursive: true });
      const allFour = resolveAgentsMdTargets();
      assert.deepEqual(allFour, [
        join(root, ".config", "zed", "AGENTS.md"),
        join(root, ".claude", "CLAUDE.md"),
        join(root, ".codex", "AGENTS.md"),
        join(root, ".kiro", "steering", "super-dev.md"),
      ]);
      assert.equal(
        existsSync(join(root, ".kiro", "steering")),
        false,
        "resolveAgentsMdTargets must not create ~/.kiro/steering on disk",
      );
    } finally {
      if (prevHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = prevHome;
      }
      cleanup();
    }
  });
});

describe("superDevInstall managed AGENTS.md snippet", () => {
  test("creates missing file, appends cleanly, is idempotent, updates outdated block in-place, and refuses malformed markers", async () => {
    const { root, cleanup } = createTempDir("super-dev-agents-md-install-");
    try {
      const f = setupInstallerFixture(root, ["todo", "spec-plan"]);
      const missingFile = join(root, "zed", "AGENTS.md");
      const existingFile = join(root, "claude", "CLAUDE.md");
      const outdatedFile = join(root, "codex", "AGENTS.md");
      const malformedFile = join(root, "bad", "AGENTS.md");

      mkdirSync(join(root, "claude"), { recursive: true });
      const existingUserRules = "# Personal Claude Rules\n- Be concise.\n";
      writeFileSync(existingFile, existingUserRules);

      mkdirSync(join(root, "codex"), { recursive: true });
      const beforeBlock = "# Top Section\nKeep this top rule.\n\n";
      const afterBlock = "\n\n# Bottom Section\nKeep this bottom rule.\n";
      writeFileSync(
        outdatedFile,
        `${beforeBlock}${AGENTS_MD_START_MARKER}\nold outdated snippet line\n${AGENTS_MD_END_MARKER}${afterBlock}`,
      );

      mkdirSync(join(root, "bad"), { recursive: true });
      const malformedContent = `# Broken\n${AGENTS_MD_START_MARKER}\nno end marker here\n`;
      writeFileSync(malformedFile, malformedContent);

      // 1. First install with manageAgentsMd: true
      const first = await superDevInstall({
        ...f,
        skills: ["todo"],
        manageAgentsMd: true,
        agentsMdFiles: [missingFile, existingFile, outdatedFile, malformedFile],
      });
      assert.equal(first.ok, true);
      assert.ok(first.text.includes("## Global Instructions (AGENTS.md)"));
      const firstResults = first.data?.agentsMd as AgentsMdSyncResult[];
      assert.equal(firstResults.length, 4);
      assert.equal(firstResults[0].action, "created");
      assert.equal(firstResults[1].action, "added");
      assert.equal(firstResults[2].action, "updated");
      assert.equal(firstResults[3].action, "error");
      assert.match(firstResults[3].detail ?? "", /Malformed super-dev marker block/);

      // Missing file created with exact snippet + newline
      assert.equal(readFileSync(missingFile, "utf-8"), `${AGENTS_MD_SNIPPET}\n`);

      // Existing file preserved user rules + appended snippet
      assert.equal(
        readFileSync(existingFile, "utf-8"),
        `# Personal Claude Rules\n- Be concise.\n\n${AGENTS_MD_SNIPPET}\n`,
      );

      // Outdated file updated strictly between markers preserving surrounding content
      assert.equal(
        readFileSync(outdatedFile, "utf-8"),
        `${beforeBlock}${AGENTS_MD_SNIPPET}${afterBlock}`,
      );

      // Malformed file left completely untouched
      assert.equal(readFileSync(malformedFile, "utf-8"), malformedContent);

      // Saved install.json persisted manageAgentsMd + agentsMdFiles
      const saved = loadInstallConfig(f.installConfigPath);
      assert.deepEqual(saved, {
        skills: ["todo"],
        manageAgentsMd: true,
        agentsMdFiles: [missingFile, existingFile, outdatedFile, malformedFile],
      });

      // 2. Idempotent re-run reports "ok" and does not duplicate blocks
      const rerun = await superDevInstall({
        ...f,
        skills: ["todo"],
        manageAgentsMd: true,
        agentsMdFiles: [missingFile, existingFile, outdatedFile],
      });
      assert.equal(rerun.ok, true);
      const rerunResults = rerun.data?.agentsMd as AgentsMdSyncResult[];
      assert.deepEqual(
        rerunResults.map((r) => r.action),
        ["ok", "ok", "ok"],
      );
      assert.equal(
        readFileSync(existingFile, "utf-8").split(AGENTS_MD_START_MARKER).length - 1,
        1,
      );
    } finally {
      cleanup();
    }
  });

  test("refuses all malformed marker variants (end-only, reversed, duplicate pairs)", () => {
    const { root, cleanup } = createTempDir("super-dev-agents-md-malformed-");
    try {
      const endOnly = join(root, "end-only.md");
      const reversed = join(root, "reversed.md");
      const duplicated = join(root, "duplicated.md");

      const endOnlyText = `hello\n${AGENTS_MD_END_MARKER}\n`;
      const reversedText = `${AGENTS_MD_END_MARKER}\nstuff\n${AGENTS_MD_START_MARKER}\n`;
      const duplicatedText = `${AGENTS_MD_SNIPPET}\n\n${AGENTS_MD_SNIPPET}\n`;

      writeFileSync(endOnly, endOnlyText);
      writeFileSync(reversed, reversedText);
      writeFileSync(duplicated, duplicatedText);

      for (const [file, original] of [
        [endOnly, endOnlyText],
        [reversed, reversedText],
        [duplicated, duplicatedText],
      ] as const) {
        const syncRes = syncAgentsMdFile(file);
        assert.equal(syncRes.action, "error");
        assert.equal(readFileSync(file, "utf-8"), original);

        const rmRes = removeAgentsMdSnippet(file);
        assert.equal(rmRes.action, "error");
        assert.equal(readFileSync(file, "utf-8"), original);
      }
    } finally {
      cleanup();
    }
  });

  test("manageAgentsMd: false strips only the managed block and preserves user rules", async () => {
    const { root, cleanup } = createTempDir("super-dev-agents-md-disable-");
    try {
      const f = setupInstallerFixture(root, ["todo"]);
      const userFile = join(root, "AGENTS.md");
      const onlySnippetFile = join(root, "ONLY.md");
      const middleFile = join(root, "MID.md");

      writeFileSync(userFile, "# My Global Rules\n- Keep things simple.\n");
      writeFileSync(
        middleFile,
        `# Header\n\n${AGENTS_MD_SNIPPET}\n\n# Footer\n- Stay sharp.\n`,
      );

      // Enable first
      await superDevInstall({
        ...f,
        skills: ["todo"],
        manageAgentsMd: true,
        agentsMdFiles: [userFile, onlySnippetFile, middleFile],
      });
      assert.ok(readFileSync(userFile, "utf-8").includes(AGENTS_MD_START_MARKER));
      assert.equal(readFileSync(onlySnippetFile, "utf-8"), `${AGENTS_MD_SNIPPET}\n`);

      // Now explicitly disable
      const disabled = await superDevInstall({
        ...f,
        skills: ["todo"],
        manageAgentsMd: false,
      });
      assert.equal(disabled.ok, true);
      assert.ok(disabled.text.includes("## Global Instructions (AGENTS.md)"));
      const disabledResults = disabled.data?.agentsMd as AgentsMdSyncResult[];
      assert.deepEqual(
        disabledResults.map((r) => r.action),
        ["removed", "removed", "removed"],
      );

      assert.equal(
        readFileSync(userFile, "utf-8"),
        "# My Global Rules\n- Keep things simple.\n",
      );
      assert.equal(readFileSync(onlySnippetFile, "utf-8"), "");
      assert.equal(
        readFileSync(middleFile, "utf-8"),
        "# Header\n\n# Footer\n- Stay sharp.\n",
      );

      const saved = loadInstallConfig(f.installConfigPath);
      assert.equal(saved?.manageAgentsMd, false);
    } finally {
      cleanup();
    }
  });
});

describe("superDevUpdate and superDevUninstall with AGENTS.md", () => {
  test("superDevUpdate honors saved manageAgentsMd: true and updates outdated blocks, but skips when false/unset", async () => {
    const { root, cleanup } = createTempDir("super-dev-agents-md-update-");
    try {
      const f = setupInstallerFixture(root, ["todo"]);
      const managedFile = join(root, "AGENTS.md");
      writeFileSync(managedFile, "# Existing\n");

      // 1. Legacy/unset install.json (no manageAgentsMd) -> update does NOT touch file
      writeFileSync(
        f.installConfigPath,
        JSON.stringify({ skills: ["todo"], agentsMdFiles: [managedFile] }) + "\n",
      );
      const updUnset = await superDevUpdate({ ...f, skipPull: true });
      assert.equal(updUnset.ok, true);
      assert.equal(readFileSync(managedFile, "utf-8"), "# Existing\n");
      assert.deepEqual(updUnset.data?.agentsMd, []);

      // 2. Install with manageAgentsMd: true -> then simulate outdated block -> update refreshes it
      await superDevInstall({
        ...f,
        skills: ["todo"],
        manageAgentsMd: true,
        agentsMdFiles: [managedFile],
      });
      writeFileSync(
        managedFile,
        `# Existing\n\n${AGENTS_MD_START_MARKER}\noutdated content\n${AGENTS_MD_END_MARKER}\n`,
      );

      const updEnabled = await superDevUpdate({ ...f, skipPull: true });
      assert.equal(updEnabled.ok, true);
      assert.ok(updEnabled.text.includes("## Global Instructions (AGENTS.md)"));
      const updResults = updEnabled.data?.agentsMd as AgentsMdSyncResult[];
      assert.equal(updResults.length, 1);
      assert.equal(updResults[0].action, "updated");
      assert.equal(
        readFileSync(managedFile, "utf-8"),
        `# Existing\n\n${AGENTS_MD_SNIPPET}\n`,
      );

      // 3. When manageAgentsMd is false in install.json -> update does NOT touch file
      writeFileSync(
        f.installConfigPath,
        JSON.stringify({
          skills: ["todo"],
          manageAgentsMd: false,
          agentsMdFiles: [managedFile],
        }) + "\n",
      );
      writeFileSync(
        managedFile,
        `# Existing\n\n${AGENTS_MD_START_MARKER}\noutdated again\n${AGENTS_MD_END_MARKER}\n`,
      );
      const updDisabled = await superDevUpdate({ ...f, skipPull: true });
      assert.equal(updDisabled.ok, true);
      assert.deepEqual(updDisabled.data?.agentsMd, []);
      assert.ok(readFileSync(managedFile, "utf-8").includes("outdated again"));
    } finally {
      cleanup();
    }
  });

  test("superDevUninstall strips managed block cleanly using saved install.json before removing config", async () => {
    const { root, cleanup } = createTempDir("super-dev-agents-md-uninstall-");
    try {
      const f = setupInstallerFixture(root, ["todo"]);
      const managedFile = join(root, "AGENTS.md");
      writeFileSync(managedFile, "# User Rules\n- Keep forever.\n");

      await superDevInstall({
        ...f,
        skills: ["todo"],
        manageAgentsMd: true,
        agentsMdFiles: [managedFile],
      });
      assert.ok(readFileSync(managedFile, "utf-8").includes(AGENTS_MD_START_MARKER));
      assert.equal(existsSync(f.installConfigPath), true);

      const uninstalled = await superDevUninstall({
        skillsSrcDir: f.skillsSrcDir,
        skillsDestDir: f.skillsDestDir,
        installConfigPath: f.installConfigPath,
        localBinDir: f.localBinDir,
        cliShPath: f.cliShPath,
        cliJsPath: f.cliJsPath,
      });
      assert.equal(uninstalled.ok, true);
      const removed = uninstalled.data?.removedAgentsMd as AgentsMdSyncResult[];
      assert.equal(removed.length, 1);
      assert.equal(removed[0].action, "removed");
      assert.equal(removed[0].path, managedFile);
      assert.equal(
        readFileSync(managedFile, "utf-8"),
        "# User Rules\n- Keep forever.\n",
      );
      assert.equal(existsSync(f.installConfigPath), false);
    } finally {
      cleanup();
    }
  });
});

describe("CLI install flag validation and promptConfirm", () => {
  const ctx = { projectRoot: process.cwd(), json: false };

  test("rejects --agents-md combined with --no-agents-md (exit 2)", async () => {
    await assert.rejects(
      () => runInstall(["--agents-md", "--no-agents-md"], ctx, false),
      (err: unknown) => {
        assert.ok(err instanceof CliError);
        assert.equal(err.exitCode, 2);
        assert.match(err.message, /--agents-md.*--no-agents-md/);
        return true;
      },
    );
  });

  test("rejects --no-agents-md combined with --agents-md-file (exit 2)", async () => {
    await assert.rejects(
      () =>
        runInstall(
          ["--no-agents-md", "--agents-md-file", "/tmp/x"],
          ctx,
          false,
        ),
      (err: unknown) => {
        assert.ok(err instanceof CliError);
        assert.equal(err.exitCode, 2);
        assert.match(err.message, /--no-agents-md.*--agents-md-file/);
        return true;
      },
    );
  });

  test("rejects empty --agents-md-file value (exit 2)", async () => {
    await assert.rejects(
      () => runInstall(["--agents-md-file", "   "], ctx, false),
      (err: unknown) => {
        assert.ok(err instanceof CliError);
        assert.equal(err.exitCode, 2);
        return true;
      },
    );
  });

  test("promptConfirm returns defaultYes in non-TTY environment", async () => {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      assert.equal(await promptConfirm("Proceed?", true), true);
      assert.equal(await promptConfirm("Proceed?", false), false);
    }
  });
});

describe("AGENTS.md parser, EOL, splice, symlink, and state-transition regressions", () => {
  test("ignores markers inside fenced code blocks (backtick/tilde/nested) and inline prose during sync & removal", () => {
    const { root, cleanup } = createTempDir("super-dev-agents-md-fenced-");
    try {
      const file = join(root, "AGENTS.md");
      const userDoc = [
        "# Global Rules",
        "",
        `Inline mention of \`${AGENTS_MD_START_MARKER}\` and \`${AGENTS_MD_END_MARKER}\` must be ignored.`,
        "",
        "```markdown",
        AGENTS_MD_START_MARKER,
        "example inside backtick fence",
        AGENTS_MD_END_MARKER,
        "```",
        "",
        "````markdown",
        "```",
        AGENTS_MD_START_MARKER,
        "```",
        "````",
        "",
        "~~~html",
        AGENTS_MD_START_MARKER,
        "only start inside tilde fence",
        "~~~",
        "",
      ].join("\n");
      writeFileSync(file, userDoc);

      // Sync appends managed block cleanly without treating fenced/inline markers as existing or malformed
      const added = syncAgentsMdFile(file);
      assert.equal(added.action, "added");
      const afterAdd = readFileSync(file, "utf-8");
      assert.equal(afterAdd, `${userDoc}\n${AGENTS_MD_SNIPPET}\n`);

      // Idempotent re-run
      assert.equal(syncAgentsMdFile(file).action, "ok");

      // Removal strips only the real managed block and preserves fenced/inline markers byte-for-byte
      const removed = removeAgentsMdSnippet(file);
      assert.equal(removed.action, "removed");
      assert.equal(readFileSync(file, "utf-8"), userDoc);
    } finally {
      cleanup();
    }
  });

  test("preserves intentional multi-blank-line user content byte-for-byte on removal (splice-boundary-only cleanup)", () => {
    const { root, cleanup } = createTempDir("super-dev-agents-md-splice-");
    try {
      const file = join(root, "AGENTS.md");
      const beforeUser = [
        "# Section A",
        "",
        "",
        "# Section B",
        "```txt",
        "line 1",
        "",
        "",
        "line 2",
        "```",
        "",
      ].join("\n");
      const afterUser = [
        "# Section C",
        "",
        "",
        "",
        "# Section D",
        "",
      ].join("\n");

      writeFileSync(
        file,
        `${beforeUser}\n\n${AGENTS_MD_SNIPPET}\n\n\n${afterUser}`,
      );

      const res = removeAgentsMdSnippet(file);
      assert.equal(res.action, "removed");
      assert.equal(readFileSync(file, "utf-8"), `${beforeUser}\n${afterUser}`);
    } finally {
      cleanup();
    }
  });

  test("CRLF files preserve pure \\r\\n on append, update, idempotent re-run, and removal", () => {
    const { root, cleanup } = createTempDir("super-dev-agents-md-crlf-");
    try {
      const file = join(root, "AGENTS.md");
      const crlfUser = "# Windows Rules\r\n\r\n\r\n- Keep CRLF.\r\n";
      const crlfSnippet = AGENTS_MD_SNIPPET.replace(/\n/g, "\r\n");
      writeFileSync(file, crlfUser);

      // Append
      const added = syncAgentsMdFile(file);
      assert.equal(added.action, "added");
      const afterAdd = readFileSync(file, "utf-8");
      assert.equal(afterAdd, `${crlfUser}\r\n${crlfSnippet}\r\n`);
      // Verify zero lone LF characters
      assert.equal(afterAdd.replace(/\r\n/g, "").includes("\n"), false);

      // Idempotent re-run on CRLF returns "ok"
      assert.equal(syncAgentsMdFile(file).action, "ok");

      // Outdated CRLF block updates cleanly and stays pure CRLF
      writeFileSync(
        file,
        `${crlfUser}\r\n${AGENTS_MD_START_MARKER}\r\nold line\r\n${AGENTS_MD_END_MARKER}\r\n`,
      );
      const updated = syncAgentsMdFile(file);
      assert.equal(updated.action, "updated");
      const afterUpdate = readFileSync(file, "utf-8");
      assert.equal(afterUpdate, `${crlfUser}\r\n${crlfSnippet}\r\n`);
      assert.equal(afterUpdate.replace(/\r\n/g, "").includes("\n"), false);

      // Removal restores exact original CRLF content (including intentional \r\n\r\n\r\n)
      const removed = removeAgentsMdSnippet(file);
      assert.equal(removed.action, "removed");
      assert.equal(readFileSync(file, "utf-8"), crlfUser);
    } finally {
      cleanup();
    }
  });

  test("broken symlink returns action='error' without writing through to dangling target", () => {
    const { root, cleanup } = createTempDir("super-dev-agents-md-symlink-");
    try {
      const missingTarget = join(root, "does-not-exist", "TARGET.md");
      const brokenLink = join(root, "AGENTS.md");
      symlinkSync(missingTarget, brokenLink);

      const res = syncAgentsMdFile(brokenLink);
      assert.equal(res.action, "error");
      assert.match(res.detail ?? "", /Broken symlink/);
      assert.equal(existsSync(missingTarget), false);
    } finally {
      cleanup();
    }
  });

  test("superDevInstall({ manageAgentsMd: true }) clears stale custom agentsMdFiles and switches to auto-detected targets", async () => {
    const { root, cleanup } = createTempDir("super-dev-agents-md-reset-");
    const prevHome = process.env.HOME;
    try {
      const fakeHome = join(root, "home");
      mkdirSync(join(fakeHome, ".config", "zed"), { recursive: true });
      process.env.HOME = fakeHome;

      const f = setupInstallerFixture(root, ["todo"]);
      const customFile = join(root, "custom", "AGENTS.md");
      const autoZedFile = join(fakeHome, ".config", "zed", "AGENTS.md");

      // 1. Install with explicit custom agentsMdFiles
      const customInstall = await superDevInstall({
        skillsSrcDir: f.skillsSrcDir,
        skillsDestDir: f.skillsDestDir,
        localBinDir: f.localBinDir,
        cliShPath: f.cliShPath,
        cliJsPath: f.cliJsPath,
        pathEnv: f.pathEnv,
        installConfigPath: f.installConfigPath,
        skills: ["todo"],
        manageAgentsMd: true,
        agentsMdFiles: [customFile],
      });
      assert.equal(customInstall.ok, true);
      assert.deepEqual(loadInstallConfig(f.installConfigPath)?.agentsMdFiles, [
        customFile,
      ]);

      // 2. Re-install with explicit manageAgentsMd: true and NO agentsMdFiles -> clears stale custom path
      // (Don't pass skillsDestDir so auto-detection probes fakeHome instead of hermetic guard)
      const resetInstall = await superDevInstall({
        skillsSrcDir: f.skillsSrcDir,
        localBinDir: f.localBinDir,
        cliShPath: f.cliShPath,
        cliJsPath: f.cliJsPath,
        pathEnv: f.pathEnv,
        installConfigPath: f.installConfigPath,
        skills: ["todo"],
        manageAgentsMd: true,
      });
      assert.equal(resetInstall.ok, true);
      const savedAfterReset = loadInstallConfig(f.installConfigPath);
      assert.equal(savedAfterReset?.manageAgentsMd, true);
      assert.equal(savedAfterReset?.agentsMdFiles, undefined);
      assert.equal(existsSync(autoZedFile), true);
      assert.equal(readFileSync(autoZedFile, "utf-8"), `${AGENTS_MD_SNIPPET}\n`);

      // 3. Disable with manageAgentsMd: false removes auto-detected block and omits agentsMdFiles
      const disabled = await superDevInstall({
        skillsSrcDir: f.skillsSrcDir,
        localBinDir: f.localBinDir,
        cliShPath: f.cliShPath,
        cliJsPath: f.cliJsPath,
        pathEnv: f.pathEnv,
        installConfigPath: f.installConfigPath,
        skills: ["todo"],
        manageAgentsMd: false,
      });
      assert.equal(disabled.ok, true);
      assert.equal(readFileSync(autoZedFile, "utf-8"), "");
      const savedAfterDisable = loadInstallConfig(f.installConfigPath);
      assert.equal(savedAfterDisable?.manageAgentsMd, false);
      assert.equal(savedAfterDisable?.agentsMdFiles, undefined);
    } finally {
      if (prevHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = prevHome;
      }
      cleanup();
    }
  });

  test("superDevUninstall unions saved custom + auto-detected targets and preserves install.json on custom marker error", async () => {
    const { root, cleanup } = createTempDir("super-dev-agents-md-uninstall-union-");
    const prevHome = process.env.HOME;
    try {
      const fakeHome = join(root, "home");
      mkdirSync(join(fakeHome, ".config", "zed"), { recursive: true });
      process.env.HOME = fakeHome;

      const f = setupInstallerFixture(root, ["todo"]);
      const autoZedFile = join(fakeHome, ".config", "zed", "AGENTS.md");
      const customGoodFile = join(root, "custom-good.md");
      const customBadFile = join(root, "custom-bad.md");

      writeFileSync(autoZedFile, `# Zed Rules\n\n${AGENTS_MD_SNIPPET}\n`);
      writeFileSync(customGoodFile, `# Custom Rules\n\n${AGENTS_MD_SNIPPET}\n`);
      const malformedCustom = `# Broken\n${AGENTS_MD_START_MARKER}\nmissing end\n`;
      writeFileSync(customBadFile, malformedCustom);

      writeFileSync(
        f.installConfigPath,
        JSON.stringify({
          skills: ["todo"],
          manageAgentsMd: true,
          agentsMdFiles: [customGoodFile, customBadFile],
        }) + "\n",
      );

      // Uninstall without skillsDestDir override (using fakeHome) so union includes both saved custom & auto-detected zed file
      const res = await superDevUninstall({
        skillsSrcDir: f.skillsSrcDir,
        installConfigPath: f.installConfigPath,
        localBinDir: f.localBinDir,
        cliShPath: f.cliShPath,
        cliJsPath: f.cliJsPath,
      });
      assert.equal(res.ok, true);
      assert.ok(res.text.includes("⚠️ Uninstall complete with warnings above"));

      const allAgentsMd = res.data?.agentsMd as AgentsMdSyncResult[];
      const removedAgentsMd = res.data?.removedAgentsMd as AgentsMdSyncResult[];
      assert.equal(removedAgentsMd.length, 2);
      assert.deepEqual(
        removedAgentsMd.map((r) => r.path).sort(),
        [autoZedFile, customGoodFile].sort(),
      );
      assert.equal(
        allAgentsMd.find((r) => r.path === customBadFile)?.action,
        "error",
      );

      // Both valid targets cleaned cleanly, malformed target untouched
      assert.equal(readFileSync(autoZedFile, "utf-8"), "# Zed Rules\n");
      assert.equal(readFileSync(customGoodFile, "utf-8"), "# Custom Rules\n");
      assert.equal(readFileSync(customBadFile, "utf-8"), malformedCustom);

      // install.json was preserved because a custom agentsMdFiles entry failed cleanup
      assert.equal(existsSync(f.installConfigPath), true);
    } finally {
      if (prevHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = prevHome;
      }
      cleanup();
    }
  });
});
