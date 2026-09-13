#!/usr/bin/env node
/**
 * PostToolUse hook for delegate_to_opencode.
 *
 * Reads the hook payload from stdin, and if the tool was the OpenCode delegate,
 * runs `git status --short` + `git diff --stat` in the directory it operated on
 * and hands the result back to Claude as additionalContext — so the orchestrator
 * always sees what the local model changed before it decides to accept it.
 *
 * Exits 0 always; never blocks. Silent for any other tool.
 */
import { execFileSync } from "node:child_process";

let raw = "";
for await (const chunk of process.stdin) raw += chunk;

let input;
try { input = JSON.parse(raw); } catch { process.exit(0); }

const toolName = String(input?.tool_name ?? "");
if (!/delegate_to_opencode$/.test(toolName)) process.exit(0);

const dir = input?.tool_input?.directory;
if (!dir) process.exit(0);

const git = (args, max = 20_000) => {
  try {
    const out = execFileSync("git", ["-C", dir, ...args], { stdio: ["ignore", "pipe", "ignore"], timeout: 15_000 }).toString().trim();
    return out.length > max ? out.slice(0, max) + "\n[... truncated ...]" : out;
  } catch {
    return null;
  }
};

if (git(["rev-parse", "--is-inside-work-tree"]) !== "true") {
  emit(`Post-delegation check: ${dir} is not a git repository — inspect changed files manually before accepting.`);
}

const status = git(["status", "--short"]) ?? "(git status failed)";
const diffstat = git(["diff", "--stat"]) ?? "(git diff failed)";

emit(
  `Post-delegation check for ${dir} (from local-executor plugin hook):\n` +
    `\n--- git status --short ---\n${status || "(clean — the executor changed nothing tracked)"}` +
    `\n\n--- git diff --stat ---\n${diffstat || "(no unstaged changes to tracked files)"}` +
    `\n\nReview the actual diff (git -C "${dir}" diff) against the acceptance criteria you gave the executor before accepting. ` +
    `Untracked files (??) were created by the executor — read them.`
);

function emit(additionalContext) {
  process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext } }));
  process.exit(0);
}
