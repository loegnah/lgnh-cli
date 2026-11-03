import { formatError } from "../errors.ts";
import { formatUsage } from "../omp.ts";
import {
  runCommitWorkflow,
  STAGE_PROMPT_TIMEOUT_MS,
  type CommitOptions,
  type WorkflowEvent,
} from "../workflows/commit.ts";
import type { Command } from "./types.ts";

function formatElapsed(ms: number): string {
  const sec = Math.floor(ms / 1000);
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  return m > 0 ? `[${m}m ${s}s]` : `[${s}s]`;
}

function printWorkflowEvent(event: WorkflowEvent): void {
  switch (event.type) {
    case "step": {
      if (event.status === "running") {
        if (event.message) console.log(event.message);
        return;
      }
      if (event.status === "failed") {
        console.log("Failed");
        return;
      }
      const elapsed = event.elapsedMs === undefined ? "" : ` ${formatElapsed(event.elapsedMs)}`;
      console.log(`${event.message ?? event.step}${elapsed}`);
      return;
    }
    case "context": {
      const { diff, stat, prompt, total } = event.metrics;
      console.log(
        [
          "Context tokens:",
          `  ├─ diff:   ${Math.round(diff.tokens).toLocaleString()} tokens (${Math.round(diff.chars).toLocaleString()} chars)`,
          `  ├─ stat:   ${Math.round(stat.tokens).toLocaleString()} tokens (${Math.round(stat.chars).toLocaleString()} chars)`,
          `  ├─ prompt: ${Math.round(prompt.tokens).toLocaleString()} tokens (${Math.round(prompt.chars).toLocaleString()} chars)`,
          `  └─ total:  ${Math.round(total.tokens).toLocaleString()} tokens`,
        ].join("\n"),
      );
      return;
    }
    case "fallback":
      console.log(`${event.fromModel} unavailable → using ${event.toModel}`);
      console.log(`Generating message... (${event.toModel})`);
      return;
    case "message":
      console.log(`\nCommit message:\n${event.message}\n`);
      return;
  }
}

export function promptStageAllPlain(
  unstagedCount: number,
  timeoutMs = STAGE_PROMPT_TIMEOUT_MS,
  signal?: AbortSignal,
): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  const stdin = process.stdin;
  const isTTY = Boolean(stdin.isTTY && typeof stdin.setRawMode === "function");
  const wasRaw = isTTY ? Boolean(stdin.isRaw) : false;
  let settled = false;

  process.stdout.write(
    `Unstaged changes found (${unstagedCount} file(s)). Stage all (git add -A)? [y/N] (${Math.ceil(timeoutMs / 1000)}s): `,
  );

  const finish = (stageAll: boolean, echo: string) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    stdin.off("data", onData);
    signal?.removeEventListener("abort", onAbort);
    if (isTTY) {
      stdin.setRawMode(wasRaw);
    }
    stdin.pause();
    process.stdout.write(`${echo}\n`);
    resolve(stageAll);
  };

  const onAbort = () => finish(false, "n");

  const onData = (chunk: Buffer | string) => {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (text.includes("\x03")) {
      finish(false, "");
      process.kill(process.pid, "SIGINT");
      return;
    }
    const key = text.trim().toLowerCase();
    if (key === "y" || key === "yes" || key === "ㅛ") {
      finish(true, isTTY ? "y" : "");
    } else if (
      key === "n" ||
      key === "no" ||
      key === "ㅜ" ||
      key === "" ||
      text === "\x1b" ||
      text.includes("\r") ||
      text.includes("\n")
    ) {
      finish(false, isTTY ? "n" : "");
    }
  };

  const timer = setTimeout(() => {
    finish(false, "n (timeout — staged only)");
  }, timeoutMs);

  if (signal?.aborted) {
    finish(false, "n");
    return promise;
  }
  signal?.addEventListener("abort", onAbort, { once: true });

  if (isTTY) {
    stdin.setRawMode(true);
  }
  stdin.resume();
  stdin.on("data", onData);
  return promise;
}

async function runCommitPlain(name: string, options: CommitOptions): Promise<void> {
  console.log(`lgnh ${name}`);
  try {
    const result = await runCommitWorkflow(options, {
      onEvent: printWorkflowEvent,
      confirmStageAll: promptStageAllPlain,
    });
    if (!result.changed) {
      console.log(
        result.reason === "no_staged" ? "No staged changes to commit." : "Working tree clean.",
      );
      return;
    }
    const summary = result.pushTarget
      ? `Committed & pushed to ${result.pushTarget}`
      : "Committed successfully.";
    const usageText = formatUsage(result.usage);
    console.log(usageText ? `${summary}\n  📊 ${usageText}` : summary);
  } catch (err) {
    console.error(formatError(err));
    process.exitCode = 1;
  }
}

// Each alias maps to its exact workflow options — the dispatcher guarantees `name` is one of the keys.
const COMMIT_MODES: Record<string, Pick<CommitOptions, "verify" | "push">> = {
  commit: { verify: true, push: false },
  "commit-fast": { verify: false, push: false },
  "commit-push": { verify: true, push: true },
  "commit-fast-push": { verify: false, push: true },
};

export const commitCommand: Command = {
  names: Object.keys(COMMIT_MODES),
  help: [
    "  lgnh commit [-a|--all] [-e|--edit]             verify, generate message, commit",
    "  lgnh commit-fast [-a|--all] [-e|--edit]        skip verification, commit",
    "  lgnh commit-push [-a|--all] [-e|--edit]        verify, commit, and push",
    "  lgnh commit-fast-push [-a|--all] [-e|--edit]   skip verification, commit, and push",
  ].join("\n"),
  async run({ name, args }, env): Promise<void> {
    const mode = COMMIT_MODES[name]!;
    const options: CommitOptions = {
      ...mode,
      all: args.includes("-a") || args.includes("--all"),
      edit: args.includes("-e") || args.includes("--edit"),
    };
    if (env.tuiEligible) {
      await env.runTui({ screen: "commit", options });
    } else {
      await runCommitPlain(name, options);
    }
  },
};
