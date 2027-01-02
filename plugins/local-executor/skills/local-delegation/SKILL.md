---
name: local-delegation
description: Delegate mechanical, well-specified coding work (bulk renames, boilerplate, test scaffolds, doc generation, format/language conversion, large file transforms) to a local model via the local-executor tools (OpenCode, LM Studio, Apple MLX) instead of doing it in Claude's own context. Use when a task is repetitive and fully specifiable, when a large file needs transforming, or when the user says "use the local model", "offload this", "delegate", or "save tokens".
---

# Local delegation policy

Claude is the orchestrator: it decides, specifies, and verifies. The local model is the executor: it does bounded, mechanical work from a tight spec. The local model does **not** infer intent — anything ambiguous stays with Claude.

## 1. Should this be delegated?

Delegate when **all** of these hold:
- The task can be written as a spec with explicit acceptance criteria.
- It is mechanical or repetitive (renames, boilerplate, scaffolds, extraction, conversion, docs, test data).
- A wrong answer is cheap to detect (diff, compile, tests).

Keep it yourself when:
- Architecture, API design, or trade-off decisions are involved.
- The refactor needs cross-file reasoning about *why* code is shaped the way it is.
- The user's request is still ambiguous — resolve that first, then delegate.

If unsure what's running, call `local_status` first — it also shows whether delegation is switched **on or off for this session**. If it says OFF (the user ran `/local-executor:off`), do the work yourself and don't call `delegate_to_*` tools; a PreToolUse hook will refuse them anyway.

## 2. Pick the backend

| Need | Tool | Notes |
|---|---|---|
| Files must be **edited** in place, commands run | `delegate_to_opencode` | The only agentic path. Runs `opencode run` in `directory`. Use `continue_session: true` for follow-up fixes. |
| Pure **text in → text out** (generate a file from a spec, convert, summarize, document) | `delegate_to_lmstudio` or `delegate_to_mlx` | Same contract. Inline sources with `files`; write big results with `output_file`. |
| MLX model not loaded yet | `mlx_server` (`action: "start"`) | Loads weights once; then `delegate_to_mlx` in server mode is fast. `mode: "cli"` reloads every call — one-offs only. |

Prefer whichever OpenAI-compatible backend is already up (`local_status` tells you). Don't start a second large model if one is loaded — unified memory is shared.

**Windows:** MLX (mlx-lm) is Apple Silicon only — `delegate_to_mlx`, `mlx_models`, and `mlx_server start` report that and point you at LM Studio / OpenCode. Use `delegate_to_lmstudio` for text work and `delegate_to_opencode` for file edits; don't try to work around the MLX guard.

## 3. Write the spec (this is where delegation succeeds or fails)

Template for `task`:

```
GOAL: <one sentence>
FILES: <exact paths to touch; say "create" or "modify">
BEHAVIOR: <exact input → output, naming, signatures, error handling>
CONSTRAINTS: <what NOT to change; style rules; no new dependencies unless listed>
ACCEPTANCE: <how to know it's done — compiles, tests pass, N functions exist, etc.>
OUTPUT FORMAT: <for text tools: "only the file contents, no prose, no fences">
```

Rules:
- One task per call. Split big jobs into independent specs.
- Give the executor the same context you'd give a junior engineer with no memory of this project — it has none.
- State output format explicitly for text tools, or you will get prose wrapped around code.
- Set `timeout_sec` generously for large models (default 600s text / 900s OpenCode).

## 4. Verify — never skip this

After `delegate_to_opencode`, a hook injects `git status` + `git diff --stat`. Then:
1. Read the actual diff (`git -C <dir> diff`) and any untracked (`??`) files it created.
2. Check every acceptance criterion from the spec.
3. Compile / run tests if the project has them.
4. If it missed something, send a follow-up with `continue_session: true` and a spec that names the specific gap. Two failed rounds → do it yourself.

After `delegate_to_lmstudio` / `delegate_to_mlx` with `output_file`, read the file before using it.

## 5. Token accounting

Every delegation result ends with a running session line (`📊 Session: N delegations · ~X tokens handled locally · ~Y returned to Claude · net ≈ Z …`). LM Studio / MLX figures are exact from the backend's usage; OpenCode's are estimated. Mention the net saving to the user when a delegation finishes — one line, no ceremony. `local_stats` (or `/local-executor:stats`) gives the per-tool breakdown and all-time totals.

## 6. Keep the main context clean

For a large or multi-step delegation, hand the whole loop (spec → delegate → verify → summarize) to the `local-executor` subagent so the executor's output never lands in your context. You get back a short report and a diff summary.
