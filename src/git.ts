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

export async function executePush(signal?: AbortSignal): Promise<string> {
  const proc = await runProcess(["git", "push"], { signal });
  if (proc.exitCode !== 0) {
    const detail = (proc.stderr || proc.stdout).trim();
    throw new StepError("Git push failed", detail);
  }
  const upstream = (
    await runProcess(["git", "rev-parse", "--abbrev-ref", "@{u}"], { signal })
  ).stdout.trim();
  if (upstream) return upstream;
  return (await runProcess(["git", "rev-parse", "--abbrev-ref", "HEAD"], { signal })).stdout.trim();
}
