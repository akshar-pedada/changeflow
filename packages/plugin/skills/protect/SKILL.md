---
name: protect
description: Use when the user asks to protect, lock or guard part of the code (such as evaluation metrics, test splits or benchmark data) so the AI cannot change it quietly, or to unprotect it or change how protection works.
argument-hint: "[<path or area> | list]"
---

# Changeflow protect

Protected areas are listed in `.codemap/settings.json`, in the folder of the map (the nearest folder above the code that holds `.codemap/`). Before an AI edit to a protected file, the assistant asks the user to allow it, or refuses it; after a turn that changed protected files, the user gets a warning, and the Changeflow panel marks them.

## Add or remove a protected area

1. Read `.codemap/settings.json`. Keep every other setting exactly as it is.
2. Edit the `protected` list. Each entry is either:
   - a path or glob relative to the map's folder, such as `"eval/**"`, `"eval/metrics.py"` or `"data/splits"` (a folder protects everything inside it), or
   - an object `{ "path": "eval/**", "reason": "how results are scored" }`, or `{ "box": "<box-id>", "reason": "..." }` to protect a map box and every box inside it. Find box ids with `node "${CLAUDE_PLUGIN_ROOT}/bin/changeflow.mjs" summary`.
   Add a short `reason` when the user gave one; it is shown whenever the area is touched.
3. To change what happens on an edit, set `"onProtectedEdit"`: `"ask"` (default: the user approves each edit), `"block"` (edits are refused), or `"warn"` (edits go ahead, with a warning after the turn). Change it only when the user asks.
4. Check the rules with `node "${CLAUDE_PLUGIN_ROOT}/bin/changeflow.mjs" protected <path>`, using one or two real files the user meant to protect. It prints the rule each protected path matches.
5. Tell the user what is protected now and what happens when the AI tries to edit it.

## List (argument `list`)

Read `.codemap/settings.json` and list the `protected` entries with their reasons, and the `onProtectedEdit` mode.

## Never

- Never remove or loosen a protected area, or set `onProtectedEdit` to `"warn"`, unless the user asked for exactly that in this conversation. Editing `settings.json` asks the user first while any area is protected; that is expected.
- Never edit a protected file to get around a refused edit. Tell the user what you wanted to change and why.
