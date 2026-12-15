import { describe, expect, it } from 'vitest';
import { join, resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { WebviewMessage } from '../src/protocol.js';
import { buildMapCommand, projectFolderOf } from '../src/hint.js';
import { EmptyState } from '../webview/App.js';

const W = resolve('/', 'repo');
const at = (...p: string[]) => join(W, ...p);

describe('projectFolderOf', () => {
  const markers = new Set([at('research', 'kg', 'packages', 'canon', 'pyproject.toml'), at('apps', 'web', 'package.json'), at('package.json')]);
  const exists = (p: string) => markers.has(p);

  it('finds the nearest folder with a project marker', () => {
    expect(projectFolderOf(W, at('research', 'kg', 'packages', 'canon', 'src', 'canon', 'links.py'), exists)).toBe('research/kg/packages/canon');
    expect(projectFolderOf(W, at('apps', 'web', 'src', 'App.tsx'), exists)).toBe('apps/web');
  });

  it('gives the whole workspace when the nearest marker is at the top, there is none, or the file is outside', () => {
    expect(projectFolderOf(W, at('scripts', 'x.py'), exists)).toBe('');
    expect(projectFolderOf(W, at('scripts', 'x.py'), () => false)).toBe('');
    expect(projectFolderOf(W, resolve('/', 'elsewhere', 'y.py'), exists)).toBe('');
    expect(projectFolderOf(W, W, exists)).toBe('');
  });
});

describe('buildMapCommand', () => {
  it('names the folder and the local choice only when given', () => {
    expect(buildMapCommand('', false)).toBe('/changeflow:map');
    expect(buildMapCommand('research/model', false)).toBe('/changeflow:map research/model');
    expect(buildMapCommand('research/model', true)).toBe('/changeflow:map research/model local');
    expect(buildMapCommand('', true)).toBe('/changeflow:map local');
  });
});

describe('EmptyState', () => {
  it('explains the next step and offers both ways to build the map', () => {
    const sent: WebviewMessage[] = [];
    const html = renderToStaticMarkup(createElement(EmptyState, { post: (m: WebviewMessage) => sent.push(m) }));
    for (const text of ['No map yet', 'paste the copied', 'Build map</button>', 'Build map, keep it out of git</button>', '.git/info/exclude'])
      expect(html).toContain(text);
  });
});
