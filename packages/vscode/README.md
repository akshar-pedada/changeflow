# Changeflow

**See what your AI coding agent changed, on a live map of your codebase.**

Changeflow shows your code as a layered map: the app, its areas, the modules inside them, their files and functions. Double-click a box to zoom in; use the crumbs at the top to go back up.

After every AI turn it marks what changed:

- **Badges** (`+` added, `~` changed, `-` removed) with the turn number, on every box up the tree.
- **A short note** on each changed box, such as "added `refund()`, new import from Billing".
- **Ghosts** for removed files and boxes, and green or red arrows for links the turn added or cut.
- **A quiet dot** for edits you made yourself.
- **Show diff** for any box, against the copy saved before the turn.
- **Turn list** with each prompt and the AI's closing message.
- **Keep** to accept the changes and clear the highlights.
- **Ask AI** copies a box's description and files to the clipboard, ready to paste into the AI chat.

## Getting started

Changeflow needs its plugin in your AI coding assistant: the plugin records what each AI turn changes and builds the map. This panel shows it.

**1. Install the plugin.** In the assistant's chat panel in VS Code:

1. Type `/plugins` and press Enter. (`/plugin`, without the s, works only in the terminal.)
2. Open the **Marketplaces** tab.
3. Paste only the repository name, nothing else:

   ```
   akshar-pedada/changeflow
   ```

4. Add it, then install **changeflow** from the list, and start a new chat.

In the terminal version of the assistant, run these one at a time instead:

```
/plugin marketplace add akshar-pedada/changeflow
```

```
/plugin install changeflow@changeflow
```

**2. Build the map.** Open **Changeflow: Open Map** (or click **Changeflow** in the status bar) and press **Build map**: it copies the command to paste into the AI chat. In a monorepo it maps just the project of the file you have open, such as `/changeflow:map research/model`. You can also keep the map out of git.

**3. Work as usual.** Ask the AI for a change and watch the map light up.

More: [project page](https://github.com/akshar-pedada/changeflow).

## Privacy

The extension never calls the AI and never uses the network. It writes only inside your project's `.codemap/` folder, and nothing at all in a folder without one.
