import { existsSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { toPosix } from '@changeflow/core';

/** Files that mark the top of a project inside a monorepo. */
export const PROJECT_MARKERS = [
  'pyproject.toml', 'setup.py', 'setup.cfg', 'requirements.txt', 'environment.yml',
  'package.json', 'Cargo.toml', 'go.mod', 'pom.xml', 'build.gradle', 'Project.toml',
];

/**
 * The project folder holding `file`, relative to the workspace folder: the nearest folder above the file that has a
 * project marker. '' when that is the workspace folder itself, when no folder below it has a marker, or when the
 * file is outside it.
 */
export function projectFolderOf(workspace: string, file: string, exists: (p: string) => boolean = existsSync): string {
  const top = resolve(workspace);
  const rel = relative(top, resolve(file));
  if (rel === '' || rel.startsWith('..') || rel.startsWith(sep) || /^[A-Za-z]:/.test(rel)) return '';
  for (let dir = dirname(resolve(file)); dir !== top && dir.startsWith(top + sep); dir = dirname(dir)) {
    if (PROJECT_MARKERS.some((m) => exists(join(dir, m)))) return toPosix(relative(top, dir));
  }
  return '';
}

/** The command that builds a map: for one project when `folder` is set, kept out of git when `local`. */
export function buildMapCommand(folder: string, local: boolean): string {
  return `/changeflow:map${folder ? ` ${folder}` : ''}${local ? ' local' : ''}`;
}
