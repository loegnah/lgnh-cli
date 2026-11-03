import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { resolveDispatch, parseOutputMode, resolveOutputMode } from "./cli.ts";
import { commitCommand, promptStageAllPlain } from "./commands/commit.ts";
import { getStagedDiff } from "./git.ts";
import { formatCost, formatUsage } from "./omp.ts";
import { runProcess } from "./process.ts";
import { STAGE_PROMPT_TIMEOUT_MS } from "./workflows/commit.ts";
const repoRoot = join(import.meta.dir, "..");
const bin = join(repoRoot, "bin", "lgnh-cli.ts");

test("dispatch resolves the command once and preserves argument boundaries", async () => {
  // Command-like words after the command token are data, not a second command.
  const text = resolveDispatch(["tr", "commit", "push"], false);
  expect(text.kind).toBe("command");
  if (text.kind !== "command") return;
  expect(text.invocation.name).toBe("tr");
  expect(text.invocation.args).toEqual(["commit", "push"]);

  // The leading edit flag survives; the command token alone is removed.
  const flag = resolveDispatch(["-e", "model", "gpt-x"], false);
  expect(flag.kind).toBe("command");
  if (flag.kind !== "command") return;
  expect(flag.invocation.name).toBe("model");
  expect(flag.invocation.args).toEqual(["-e", "gpt-x"]);

  // No args opens the TUI only on a TTY; pipes and unknown commands fall back to help.
  expect(resolveDispatch([], true).kind).toBe("home");
  expect(resolveDispatch([], false).kind).toBe("help");
  expect(resolveDispatch(["does-not-exist"], true).kind).toBe("help");

  // End to end: the model target is not consumed by dispatch, and the flag-before-command form works.
  const dir = mkdtempSync(join(tmpdir(), "lgnh-dispatch-"));
  const configPath = join(dir, "config.json");
  try {
    const proc = Bun.spawn(["bun", bin, "-e", "model", "gpt-x"], {
      cwd: repoRoot,
      env: { ...process.env, LGNH_CONFIG_PATH: configPath },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const [, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    const exitCode = await proc.exited;
    expect(exitCode, stderr).toBe(0);
    expect(JSON.parse(readFileSync(configPath, "utf-8"))).toMatchObject({ model: "gpt-x" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("auto mode follows TTY state and output capture", () => {
  // Ordinary interactive terminal keeps the renderer.
  expect(resolveOutputMode("auto", true, { TERM: "xterm-256color" })).toBe("tui");
  // OMP runs `!<cmd>` in a PTY: both TTY checks pass, so its marker decides.
  expect(resolveOutputMode("auto", true, { OMPCODE: "1", TERM: "xterm-256color" })).toBe("plain");
  // A terminal without cursor addressing cannot host the renderer either.
  expect(resolveOutputMode("auto", true, { TERM: "dumb" })).toBe("plain");
  // Pipes are plain no matter what the environment claims.
  expect(resolveOutputMode("auto", false, { TERM: "xterm-256color" })).toBe("plain");
  expect(resolveOutputMode("tui", false, { TERM: "xterm-256color" })).toBe("plain");
  // Unrelated CI markers are not capture.
  expect(resolveOutputMode("auto", true, { AGENT: "1", CI: "true", OMPCODE: "" })).toBe("tui");
  // Explicit flags beat the environment in both directions.
  expect(resolveOutputMode("plain", true, { TERM: "xterm-256color" })).toBe("plain");
  expect(resolveOutputMode("tui", true, { OMPCODE: "1" })).toBe("tui");
});

test("leading mode flags are consumed and never leak into command arguments", () => {
  const plain = parseOutputMode(["--plain", "commit"]);
  expect(plain.request).toBe("plain");
  expect(plain.args).toEqual(["commit"]);
  expect(plain.error).toBeUndefined();

  // Edit flags keep their position and stay visible to the command.
  const mixed = parseOutputMode(["-e", "--plain", "model", "gpt-x"]);
  expect(mixed.request).toBe("plain");
  expect(mixed.args).toEqual(["-e", "model", "gpt-x"]);

  // Flags after the command token are payload: translation text must survive untouched.
  const payload = parseOutputMode(["tr", "--plain", "--tui"]);
  expect(payload.request).toBe("auto");
  expect(payload.args).toEqual(["tr", "--plain", "--tui"]);
  expect(resolveDispatch(payload.args, true).kind).toBe("command");

  // Contradictory flags are a usage error rather than a silent winner.
  expect(parseOutputMode(["--plain", "--tui", "commit"]).error).toBe(
    "--plain and --tui cannot be combined.",
  );
  expect(parseOutputMode(["--tui", "--tui", "commit"]).error).toBeUndefined();
  expect(parseOutputMode(["--plain"]).args).toEqual([]);
});

test("contradictory mode flags fail before any command runs", async () => {
  const proc = Bun.spawn(["bun", bin, "--plain", "--tui", "config"], {
    cwd: repoRoot,
    env: { ...process.env, OMPCODE: "1" },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  expect(await proc.exited, stderr).toBe(1);
  expect(stderr).toContain("--plain and --tui cannot be combined.");
  expect(stdout).not.toContain("Config:");
});

test("formatCost and formatUsage format token counts and variable-scale USD costs", () => {
  expect(formatCost(0)).toBe("$0");
  expect(formatCost(0.03100725)).toBe("$0.031");
  expect(formatCost(0.0012)).toBe("$0.0012");
  expect(formatCost(0.00018)).toBe("$0.00018");

  expect(formatUsage()).toBe("");
  expect(formatUsage({ input: 1200, output: 80, totalTokens: 1280, cost: 0.0012 })).toBe(
    "1,280 tokens (in 1,200 · out 80) · $0.0012",
  );
  expect(formatUsage({ input: 50, output: 10, totalTokens: 60 })).toBe(
    "60 tokens (in 50 · out 10)",
  );
});

test("usage exposes cached tokens that account for the difference from input and output", () => {
  expect(formatUsage({ input: 2386, output: 71, cacheRead: 5934, totalTokens: 8391 })).toBe(
    "8,391 tokens (in 2,386 · out 71 · cache read 5,934)",
  );
  expect(
    formatUsage({ input: 50, output: 10, cacheRead: 30, cacheWrite: 60, totalTokens: 150 }),
  ).toBe("150 tokens (in 50 · out 10 · cache read 30 · cache write 60)");
});

test("getStagedDiff commits staged changes by default and prompts only when unstaged changes exist", async () => {
  expect(STAGE_PROMPT_TIMEOUT_MS).toBe(10_000);

  const dir = mkdtempSync(join(tmpdir(), "lgnh-git-stage-"));
  try {
    await runProcess(["git", "init"], { cwd: dir });
    await runProcess(["git", "config", "user.email", "test@example.com"], { cwd: dir });
    await runProcess(["git", "config", "user.name", "Test"], { cwd: dir });

    // Clean repo -> status: clean, no prompt
    let prompted = 0;
    const cleanRes = await getStagedDiff(
      undefined,
      async () => {
        prompted++;
        return true;
      },
      dir,
    );
    expect(cleanRes).toEqual({ status: "clean" });
    expect(prompted).toBe(0);

    // Unstaged file only + decline (default) -> status: no_staged, file remains unstaged
    writeFileSync(join(dir, "unstaged.txt"), "hello\n");
    let observedUnstaged = 0;
    const noStagedRes = await getStagedDiff(
      undefined,
      async (count) => {
        observedUnstaged = count;
        return false;
      },
      dir,
    );
    expect(observedUnstaged).toBe(1);
    expect(noStagedRes).toEqual({ status: "no_staged" });

    // Stage one file, leave another unstaged -> decline keeps only staged file
    writeFileSync(join(dir, "staged.txt"), "staged content\n");
    await runProcess(["git", "add", "staged.txt"], { cwd: dir });
    const stagedOnlyRes = await getStagedDiff(
      undefined,
      async (count) => {
        observedUnstaged = count;
        return false;
      },
      dir,
    );
    expect(observedUnstaged).toBe(1);
    expect(stagedOnlyRes.status).toBe("staged");
    if (stagedOnlyRes.status === "staged") {
      expect(stagedOnlyRes.stagedAll).toBe(false);
      expect(stagedOnlyRes.diff).toContain("staged content");
      expect(stagedOnlyRes.diff).not.toContain("hello");
    }

    // When all changes are staged -> does not prompt
    rmSync(join(dir, "unstaged.txt"));
    prompted = 0;
    const allAlreadyStaged = await getStagedDiff(
      undefined,
      async () => {
        prompted++;
        return false;
      },
      dir,
    );
    expect(prompted).toBe(0);
    expect(allAlreadyStaged.status).toBe("staged");

    // Unstaged file + confirm (true) -> stages all via git add -A
    writeFileSync(join(dir, "extra.txt"), "extra content\n");
    const stageAllRes = await getStagedDiff(undefined, async () => true, dir);
    expect(stageAllRes.status).toBe("staged");
    if (stageAllRes.status === "staged") {
      expect(stageAllRes.stagedAll).toBe(true);
      expect(stageAllRes.diff).toContain("extra content");
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("promptStageAllPlain defaults to false (staged only) when timeout elapses without answer", async () => {
  const decision = await promptStageAllPlain(2, 30);
  expect(decision).toBe(false);
});

test("commitCommand forwards -a/--all and -e/--edit options while keeping default false", async () => {
  const captured: unknown[] = [];
  const env = {
    tuiEligible: true,
    async runTui(opts: unknown) {
      captured.push(opts);
    },
  };

  await commitCommand.run({ name: "commit", args: [] }, env);
  await commitCommand.run({ name: "commit", args: ["-a"] }, env);
  await commitCommand.run({ name: "commit-fast-push", args: ["--all", "-e"] }, env);

  expect(captured).toEqual([
    { screen: "commit", options: { verify: true, push: false, all: false, edit: false } },
    { screen: "commit", options: { verify: true, push: false, all: true, edit: false } },
    { screen: "commit", options: { verify: false, push: true, all: true, edit: true } },
  ]);

  const leadingAll = resolveDispatch(["-a", "commit"], false);
  expect(leadingAll.kind).toBe("command");
  if (leadingAll.kind === "command") {
    expect(leadingAll.invocation).toEqual({ name: "commit", args: ["-a"] });
  }
});
