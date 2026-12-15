import { readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** After a git operation, file changes are ignored for `ms` milliseconds (they come from git, not the AI). */
export class QuietWindow {
  private last: number | null = null;

  constructor(private readonly ms = 2000) {}

  mark(now: number): void {
    this.last = now;
  }

  isQuiet(now: number): boolean {
    return this.last !== null && now - this.last < this.ms;
  }
}

/**
 * Finds the git directory for a map root: the root's own `.git`, or the nearest one above it
 * (a map of one project inside a monorepo). Null when there is none.
 */
export function resolveGitDir(root: string): string | null {
  for (let dir = resolve(root); ; dir = dirname(dir)) {
    const found = gitDirAt(dir);
    if (found !== null) return found;
    if (dirname(dir) === dir) return null;
  }
}

/**
 * The git directory of one folder.
 * A `.git` directory is returned as is. A `.git` file with `gitdir: <path>` (worktrees, submodules)
 * resolves that path against the folder. Anything else gives null.
 */
function gitDirAt(root: string): string | null {
  const dotGit = join(root, '.git');
  let isDir: boolean;
  try {
    isDir = statSync(dotGit).isDirectory();
  } catch {
    return null;
  }
  if (isDir) return dotGit;
  let text: string;
  try {
    text = readFileSync(dotGit, 'utf8');
  } catch {
    return null;
  }
  const match = /^gitdir:\s*(.+?)\s*$/m.exec(text);
  return match ? resolve(root, match[1]!) : null;
}
