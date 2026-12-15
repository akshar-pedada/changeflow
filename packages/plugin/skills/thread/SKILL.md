---
name: thread
description: Use when the user asks where they left off, what they have been working on or have tried, which runs did best, or to note something about their work (an idea, a dead end, a finding). Also use to record, label or correct an experiment run's results, and before proposing the next experiment, to avoid repeating one.
argument-hint: "[<question> | note <text>]"
---

# Changeflow thread

The thread is the user's own record of their work, across sessions: each AI turn (what they asked, what changed), each experiment run (the command, a git copy of the code it ran, what changed since the previous run, its results), and notes. It stays on their machine and is never committed. Run every command as `node "${CLAUDE_PLUGIN_ROOT}/bin/changeflow.mjs" <cmd>` from the folder of the map (the folder holding `.codemap/`).

## Where was I / what have I tried

1. Run `node "${CLAUDE_PLUGIN_ROOT}/bin/changeflow.mjs" thread` (add `--limit 80` to look further back). It attaches results that have landed, then lists turns, runs and notes, newest first, grouped by session.
2. For run details (files changed, where results came from, the git ref of its code), run `node "${CLAUDE_PLUGIN_ROOT}/bin/changeflow.mjs" runs`.
3. Answer from the thread: what the user was working toward, what was tried, what results showed, and what is still waiting for results. Name runs by id and by their change, such as "run 20261215-102203-ab12 (lower lr in Training)".
4. Before proposing a new experiment, check whether a run already tried it, and say what that run showed.

## Notes

When the user asks to note something, or states a finding or a dead end worth keeping ("augmentation hurts", "next: try warmup"), run `node "${CLAUDE_PLUGIN_ROOT}/bin/changeflow.mjs" note <text>` with one plain sentence. Ask before noting something the user did not say.

## Run results

`<run-id>` is a run's id, a unique start of it, or `last` for the newest run.

- Results file: `node "${CLAUDE_PLUGIN_ROOT}/bin/changeflow.mjs" run-result <run-id> --file <path>`. The file is a JSON object of numbers, or JSON lines (the last line counts).
- Numbers the user gives: `node "${CLAUDE_PLUGIN_ROOT}/bin/changeflow.mjs" run-result <run-id> --set acc=0.82 --set loss=0.41`.
- A note on one run: `node "${CLAUDE_PLUGIN_ROOT}/bin/changeflow.mjs" run-result <run-id> --note "<one sentence>"`.
- A run that crashed or was stopped: `node "${CLAUDE_PLUGIN_ROOT}/bin/changeflow.mjs" run-result <run-id> --failed`.

## Settings

Runs are caught by command; results are picked up from `metrics.json`, `results.json`, `eval_results.json` or `metrics.jsonl` anywhere in the map's folder. If the user's runs or results look different, set them in `.codemap/settings.json`, keeping every other setting:

```json
{ "experiments": { "commands": ["python main.py*", "bash scripts/launch_*.sh"], "results": ["outputs/**/scores.json"] } }
```

`commands` are globs over the whole command (`*` matches anything). `"enabled": false` turns run cards off.

## A run's code

A run's `code:` line (from `runs`) is a git ref. `git diff <ref>` compares it with the working tree; `git worktree add ../run-<id> <ref>` checks it out next to the repo without touching the current branch. Suggest these; do not run them unless the user asks.

## Never

- Never invent or round results. Record only numbers from a results file or from the user.
- Never edit files in `.codemap/.local/journal/` directly. Use `note` and `run-result`.
