# Changeflow

**See what your AI coding agent changed, on a live map of your codebase.**

![Changeflow demo: after an AI turn, badges light up every part of the map it changed](docs/media/demo.gif)

AI agents now write code faster than anyone can read it. Writing code is no longer the hard part. Understanding the code, and staying in control of it, is what matters now.

Without that, AI coding creates a kind of blindness. One turn can touch a dozen files, and a diff tells you which lines changed, not which parts of your app moved. Turn by turn, you lose sight of your own codebase: you approve changes you never really understood, and you no longer steer where the code is going.

The age of reading code file by file and line by line is ending. When an AI writes the lines, what you need to see is the shape: the parts of your app, how they connect, and what just moved. You work from a graph of your code, and you steer from it.

Changeflow gives you that graph. It keeps a layered map of your code: the app, its areas, the modules inside them, their files and functions. After every AI turn it marks what changed:

- **Badges** (`+` added, `~` changed, `-` removed) with the turn number, on every box up the tree, so you can spot a change from the top and follow it down.
- **A short note** on each changed box, such as "added `refund()`, new import from Billing".
- **Ghosts** for removed files and boxes, and green or red arrows for links the turn added or cut.
- **A quiet dot** for edits you made yourself, so they never get mixed up with the AI's.
- **Show diff** for any box, against the copy saved before the turn.
- **Keep** when you've reviewed it, and the highlights clear.

You steer from the map, too. `Ask AI` on any box hands your assistant a prompt about that part of the code. The AI writes the box names and descriptions; you can rename, move or merge anything in plain words, and your changes are never overwritten. The map lives in plain files in `.codemap/`, so a team can commit and share it.

## Quick start

1. **Install the plugin** in your AI coding assistant (see [Install](#install)).
2. **Build the map:** open your project and run `/changeflow:map`.
3. **Install the VS Code panel** from the [Marketplace](https://marketplace.visualstudio.com/items?itemName=AksharPedada.changeflow) and run `Changeflow: Open Map`.

Then ask the AI for a change and watch the map light up.

## VS Code panel

Install [Changeflow from the VS Code Marketplace](https://marketplace.visualstudio.com/items?itemName=AksharPedada.changeflow), or from the terminal:

```
code --install-extension AksharPedada.changeflow
```

Cursor, Windsurf and VSCodium use Open VSX, where Changeflow is not listed yet: build the `.vsix` as below and install it with **Extensions: Install from VSIX…**.

To build it from source instead, run `npm run package -w packages/vscode` from the repo root, then `code --install-extension packages/vscode/changeflow.vsix`.

Open it with the command `Changeflow: Open Map`. In the panel:

- Badges (`+`, `~`, `-`) mark boxes that were added, changed or removed by the selected AI turn.
- A dot marks a box with changes made outside the AI (hover it for `Edited outside AI`).
- `Keep` accepts the current changes and clears the highlights.
- The turn list shows each AI turn; pick one to see only what it changed.
- `Ask AI` copies a prompt about the selected box to your clipboard, ready to paste into the AI chat.

The extension never calls the AI, and it writes only inside `.codemap/`.

To make `Ask AI` also focus the AI's chat input, open Keyboard Shortcuts, find the AI extension's "Focus Input" command, right-click it, choose `Copy Command ID`, and paste that into the `changeflow.assistantFocusCommand` setting.

## Requirements

- Node 20 or newer.
- An AI coding assistant that supports plugins, hooks and skills.

## Install

Changeflow has two parts: a **plugin** for your AI coding assistant, which records what each turn changes and builds the map, and the **VS Code panel**, which shows it.

### The plugin, in VS Code

1. In the assistant's chat panel, type `/plugins` and press Enter. (`/plugin`, without the s, works only in the terminal.)
2. Open the **Marketplaces** tab.
3. Paste only the repository name, nothing else:

   ```
   akshar-pedada/changeflow
   ```

4. Add it, then install **changeflow** from the list.
5. Start a new chat.

### The plugin, in the terminal

Run these one at a time, inside the assistant:

```
/plugin marketplace add akshar-pedada/changeflow
```

```
/plugin install changeflow@changeflow
```

Then start a new chat.

The terminal and VS Code read the same settings, so a plugin installed in one also works in the other. The skills show up as `/changeflow:map`, `/changeflow:regroup`, `/changeflow:protect` and `/changeflow:thread`.

## First use

Open your project and run `/changeflow:map`. The assistant reads the code structure, proposes the grouping, and saves the map in `.codemap/`. Run `/changeflow:map refresh` later to update descriptions and place new files.

## One project in a monorepo

In a monorepo you usually care about one project, not the whole repo. Map just that folder:

```
/changeflow:map projects/my-model
```

The map is saved in `projects/my-model/.codemap/`, and only files in that folder are on it. Each project can have its own map. The assistant can keep running from the repo's top folder: every edit is recorded in the map of the folder that holds the edited file.

The VS Code panel finds a map in a subfolder by itself, preferring the one that holds the file you have open. To pick one, set `changeflow.mapFolder` (for example `projects/my-model`).

## Protected areas

Some code must not change quietly: evaluation metrics, test splits, benchmark data, the loss function. Mark it protected in `.codemap/settings.json`, or ask in plain words, such as "protect the eval code and the test splits", which runs `/changeflow:protect`.

```json
{
  "protected": [
    "data/splits/**",
    { "path": "eval/metrics.py", "reason": "how results are scored" },
    { "box": "evaluation", "reason": "the benchmark harness" }
  ],
  "onProtectedEdit": "ask"
}
```

An entry is a path or glob, a folder (everything inside it), or a map box (the box and every box inside it). `onProtectedEdit` sets what happens when the AI edits a protected file:

- `"ask"` (default): the assistant asks you before each edit, and says which rule it breaks.
- `"block"`: the edit is refused, and the AI is told to explain what it wanted to change instead.
- `"warn"`: the edit goes ahead.

In every mode, a turn that changed protected files ends with a warning naming them. The panel marks protected boxes, and flags in the warning colour the boxes and turns that changed protected files. That includes changes made by scripts the AI ran, which the assistant cannot check before they happen. While any area is protected, the assistant also asks you before the AI edits `.codemap/settings.json` itself.

## Your thread of work

Research is a loop: change the code, run it, wait, read the results, decide what to try next. Across days and sessions it is easy to lose the thread. Changeflow keeps it for you: one timeline of your work, grouped by session, in the panel's **Thread** tab.

- **Turns:** what you asked the AI, what it said, and which boxes it changed. Unlike the highlights in the Turns tab, these stay after you press Keep.
- **Runs:** an experiment card for each training or evaluation run the AI launches, linked to the turn that launched it (see below).
- **Notes:** a line you want to keep, such as "dead end: augmentation hurts" or "next: try warmup". Ask the assistant to note it, or run `changeflow note <text>`. A note joins the session you are working in.

The thread is yours alone. It is saved in `.codemap/.local/journal/`, which git ignores, so it never leaves your machine, and everyone in a shared repo keeps their own. Ask the assistant "where was I?" or "what have I tried?" (this runs `/changeflow:thread`) to review it.

### Experiment cards

Each run's card keeps:

- **Why:** the prompt that led to the run.
- **What changed:** the boxes and files changed since the previous run (or since the last commit, for the first one).
- **The command** it ran.
- **The code:** a git copy of the exact code the run used, kept under `refs/changeflow/runs/<id>`. Your branch, index and stash are never touched. `git diff <ref>` compares a run with your working tree, and `git worktree add ../old-run <ref>` checks it out next to the repo.
- **Results**, once they land, with the change from the previous run for each metric.

Runs are caught by their command, just before they start: a script started through `python`, `torchrun`, `accelerate launch`, `sbatch`, `bash` and similar launchers, whose command names training, evaluation, fine-tuning, a sweep, a benchmark or an experiment. Test runs never count. Results are picked up when a run writes `metrics.json`, `results.json`, `eval_results.json` or `metrics.jsonl` (the last line counts) anywhere in the map's folder. When several runs are waiting, a results file goes to the run whose command names its folder (for example `--out outputs/run7`). Ask the assistant to log numbers ("log acc 0.82 for the last run"), add a note to a run, or mark it failed.

To match your own setup, set the commands and result files in `.codemap/settings.json`:

```json
{ "experiments": { "commands": ["python main.py*", "bash scripts/launch_*.sh"], "results": ["outputs/**/scores.json"] } }
```

`"enabled": false` turns run cards off.

## Regrouping in chat

Ask in plain words, for example "rename Billing to Payments" or "move the auth helpers into the Accounts area". The assistant makes exactly that change through `/changeflow:regroup`. Anything you change is marked as yours and is never overwritten by later refreshes.

## Settings

`.codemap/settings.json` holds team settings. `protected` and `onProtectedEdit` are described in [Protected areas](#protected-areas). `refreshDescriptionsAfterTurn` (default `false`): when `true`, the assistant is asked, when a turn finishes, to refresh the descriptions of the boxes whose files it edited, plus any box that became outdated during a turn that ran shell commands (each such box is named once until it is refreshed).

## What to commit

You choose, when you build the map:

- **Share it with the team:** commit `.codemap/`, so everyone sees the same map. `.codemap/.local/` (recorded turns, your thread, proposals) stays ignored either way; `init` creates that rule for you.
- **Keep it on your machine:** build it with `/changeflow:map local` (or `/changeflow:map <folder> local`), or press **Build map, keep it out of git** in the panel. The map folder is then listed in `.git/info/exclude`, which git never commits, so nothing changes for anyone else in a shared repo.
