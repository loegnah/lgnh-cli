import { StepError } from "./errors.ts";
import { runProcess } from "./process.ts";

const MAX_DIFF_CHARS = 40 * 1024;

function stripDiffMetadata(raw: string): string {
  return raw
    .split("\n")
    .filter(
      (line) =>
        !/^(?:index [0-9a-f]|(?:new|deleted|old) (?:file )?mode|similarity index)/.test(line),
    )
    .join("\n")
    .trim();
}

export type StagedDiffResult =
  | { status: "clean" }
  | { status: "no_staged" }
  | { status: "staged"; diff: string; stat: string; stagedAll: boolean };

export async function getStagedDiff(
  signal?: AbortSignal,
  confirmStageAll?: (unstagedCount: number) => Promise<boolean>,
  cwd?: string,
): Promise<StagedDiffResult> {
  const statusRes = await runProcess(["git", "status", "--porcelain"], { signal, cwd });
  if (statusRes.exitCode !== 0) {
    throw new StepError(statusRes.stderr.trim() || "git status failed");
  }
  const lines = statusRes.stdout.split(/\r?\n/).filter((line) => line.length >= 2);
  if (lines.length === 0) return { status: "clean" };

  const unstagedCount = lines.filter((line) => line[1] !== " ").length;
  const hasStaged = lines.some((line) => line[0] !== " " && line[0] !== "?");

  let stagedAll = false;
  if (unstagedCount > 0) {
    stagedAll = (await confirmStageAll?.(unstagedCount)) ?? false;
    if (stagedAll) {
      const addRes = await runProcess(["git", "add", "-A"], { signal, cwd });
      if (addRes.exitCode !== 0) {
        throw new StepError(addRes.stderr.trim() || "git add failed");
      }
    } else if (!hasStaged) {
      return { status: "no_staged" };
    }
  } else if (!hasStaged) {
    return { status: "clean" };
  }
  const res = await runProcess(
    [
      "git",
      "diff",
      "--cached",
      "-U1",
      "--ignore-all-space",
      "--ignore-blank-lines",
      "--",
      ".",
      ":(exclude)*lock*",
      ":(exclude)*.min.*",
      ":(exclude)*.map",
    ],
    { signal, cwd },
  );
  if (res.exitCode !== 0) {
    throw new StepError("Failed to get staged diff", res.stderr.trim() || undefined);
  }
  let diff = stripDiffMetadata(res.stdout);
  if (diff.length > MAX_DIFF_CHARS)
    diff = diff.slice(0, MAX_DIFF_CHARS) + "\n[diff truncated for length]";
  const stat = (await runProcess(["git", "diff", "--cached", "--stat"], { signal, cwd })).stdout;
  if (!stat.trim()) return { status: "no_staged" };
  return { status: "staged", diff, stat, stagedAll };
}

export async function executeCommit(
  message: string,
  edit?: boolean,
  signal?: AbortSignal,
): Promise<void> {
  const args = edit ? ["commit", "-e", "-m", message] : ["commit", "-m", message];
  if (edit) {
    const proc = await runProcess(["git", ...args], { inherit: true, signal });
    if (proc.exitCode !== 0) {
      throw new StepError(`Git commit failed (exit code ${proc.exitCode})`);
    }
    return;
  }

  const proc = await runProcess(["git", ...args], { signal });
  if (proc.exitCode !== 0) {
    const detail = (proc.stderr || proc.stdout).trim();
    throw new StepError("Git commit failed", detail);
  }
}

async function readGitOutput(args: string[], signal?: AbortSignal): Promise<string> {
  const proc = await runProcess(["git", ...args], { signal });
  return proc.exitCode === 0 ? proc.stdout.trim() : "";
}

async function resolvePushRemote(branch: string, signal?: AbortSignal): Promise<string> {
  const configured =
    (await readGitOutput(["config", "--get", `branch.${branch}.pushRemote`], signal)) ||
    (await readGitOutput(["config", "--get", "remote.pushDefault"], signal));
  if (configured) return configured;
  const remotes = (await readGitOutput(["remote"], signal)).split(/\r?\n/).filter(Boolean);
  if (remotes.length === 0) throw new StepError("Git push failed", "No git remote configured");
  return remotes.includes("origin") ? "origin" : remotes[0]!;
}

async function buildPushArgs(signal?: AbortSignal): Promise<string[]> {
  if (await readGitOutput(["rev-parse", "--abbrev-ref", "@{u}"], signal)) return ["push"];
  const branch = await readGitOutput(["symbolic-ref", "--short", "HEAD"], signal);
  if (!branch) throw new StepError("Git push failed", "Cannot push from a detached HEAD");
  const remote = await resolvePushRemote(branch, signal);
  return ["push", "--set-upstream", remote, branch];
}

export async function executePush(signal?: AbortSignal): Promise<string> {
  const proc = await runProcess(["git", ...(await buildPushArgs(signal))], { signal });
  if (proc.exitCode !== 0) {
    const detail = (proc.stderr || proc.stdout).trim();
    throw new StepError("Git push failed", detail);
  }
  const upstream = await readGitOutput(["rev-parse", "--abbrev-ref", "@{u}"], signal);
  if (upstream) return upstream;
  return readGitOutput(["rev-parse", "--abbrev-ref", "HEAD"], signal);
}
