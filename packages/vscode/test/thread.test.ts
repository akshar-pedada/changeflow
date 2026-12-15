import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { addNote, appendThread, saveRun } from '@changeflow/core';
import type { RunCard } from '@changeflow/core';
import { Controller } from '../src/controller.js';
import type { Host } from '../src/controller.js';
import type { PanelState, RunSummary, ThreadItemView } from '../src/protocol.js';
import { Thread } from '../webview/Sidebar.js';
import { cleanDirs, makeMiniApp } from './helpers.js';

const host: Host = {
  post: (_s: PanelState) => undefined, openFile: async () => undefined, showChanges: async () => undefined,
  copyAndFocusAi: async () => undefined, pickFile: async () => undefined, confirm: async () => true, showError: () => undefined,
};
const card = (id: string, at: string, over: Partial<RunCard> = {}): RunCard => ({
  v: 1, id, at, session: 's1', turn: 1, prompt: 'lower the lr', command: 'python train.py', cwd: '', snapshot: `refs/changeflow/runs/${id}`,
  commit: null, base: null, changed: ['backend/routers/items.py'], boxes: ['api'], note: '', result: { status: 'pending' }, ...over,
});
const turn = (session: string, n: number, at: string, files: string[]) => appendThread(dir, {
  v: 1, type: 'turn', session, turn: n, at, endedAt: at, prompt: `prompt ${n}`, message: 'done', files, ranShell: false,
});

const dirs: string[] = [];
let dir: string;
beforeEach(async () => { dir = await makeMiniApp('changeflow-thread-', dirs); });
afterEach(() => cleanDirs(dirs));

describe('the thread in the panel', () => {
  it('joins turns, runs and notes, newest first, and links a run to its turn', async () => {
    turn('s1', 1, '2026-12-15T10:00:00.000Z', ['backend/routers/items.py', 'backend/services/items.py']);
    saveRun(dir, card('20261215-100500-aaaa', '2026-12-15T10:05:00.000Z', {
      result: { status: 'done', at: 'x', source: 'out/metrics.json', sourceMtime: 1, metrics: { acc: 0.8 } } }));
    addNote(dir, 'dead end: augmentation hurts', '', new Date('2026-12-15T12:00:00.000Z'));
    const c = new Controller(dir, host);
    await c.start();
    const t = c.state.thread!;
    expect(t.map((x) => x.kind)).toEqual(['note', 'run', 'turn']);
    const turnItem = t[2] as Extract<ThreadItemView, { kind: 'turn' }>;
    expect(turnItem).toMatchObject({ turn: 1, prompt: 'prompt 1', files: 2, runs: ['20261215-100500-aaaa'] });
    expect(turnItem.boxes.map((b) => b.id)).toEqual(['api', 'data']);
    const runItem = t[1] as Extract<ThreadItemView, { kind: 'run' }>;
    expect(runItem.run).toMatchObject({ status: 'done', metrics: [{ name: 'acc', value: 0.8, delta: null }] });
  });

  it('keeps the thread when the turn highlights are kept', async () => {
    turn('s1', 1, '2026-12-15T10:00:00.000Z', ['backend/routers/items.py']);
    const c = new Controller(dir, host);
    await c.start();
    await c.handle({ type: 'keep' });
    expect(c.state.thread).toHaveLength(1);
  });

  it('picks up new pieces and renamed boxes', async () => {
    const c = new Controller(dir, host);
    await c.start();
    expect(c.state.thread).toEqual([]);
    turn('s2', 3, '2026-12-15T10:00:00.000Z', ['backend/routers/items.py']);
    await c.onThreadChanged();
    expect(c.state.thread).toHaveLength(1);
    await c.handle({ type: 'rename', id: 'api', name: 'Item API' });
    const item = c.state.thread![0] as Extract<ThreadItemView, { kind: 'turn' }>;
    expect(item.boxes).toEqual([{ id: 'api', label: 'Item API' }]);
  });

  it('attaches a results file when it is written, and knows which paths are results', async () => {
    saveRun(dir, card('20261215-100000-aaaa', new Date(Date.now() - 60_000).toISOString()));
    const c = new Controller(dir, host);
    await c.start();
    expect(c.isResultPath('outputs/run1/metrics.json')).toBe(true);
    expect(c.isResultPath('backend/main.py')).toBe(false);
    expect(c.isResultPath('.codemap/.local/journal/metrics.json')).toBe(false);
    mkdirSync(join(dir, 'outputs'), { recursive: true });
    writeFileSync(join(dir, 'outputs', 'metrics.json'), JSON.stringify({ acc: 0.9 }));
    await c.onResults();
    const run = (c.state.thread![0] as Extract<ThreadItemView, { kind: 'run' }>).run;
    expect(run).toMatchObject({ status: 'done', source: 'outputs/metrics.json', metrics: [{ name: 'acc', value: 0.9, delta: null }] });
  });

  it('follows configured result paths', async () => {
    writeFileSync(join(dir, '.codemap', 'settings.json'), JSON.stringify({ experiments: { results: ['runs/*/scores.json'] } }));
    const c = new Controller(dir, host);
    await c.start();
    expect(c.isResultPath('runs/a/scores.json')).toBe(true);
    expect(c.isResultPath('outputs/metrics.json')).toBe(false);
  });
});

describe('Thread tab', () => {
  const run = (over: Partial<RunSummary> = {}): RunSummary => ({
    id: 'r1', at: '2026-12-15T10:05:00.000Z', command: 'python train.py --lr 3e-4', prompt: 'try a lower lr', note: 'baseline', turn: 2,
    base: 'r0', changedFiles: 2, boxes: [{ id: 'training', label: 'Training' }], status: 'done', source: 'out/metrics.json',
    metrics: [{ name: 'acc', value: 0.83, delta: 0.03 }, { name: 'loss', value: 0.5, delta: -0.1 }], ref: 'refs/changeflow/runs/r1', ...over,
  });
  const items: ThreadItemView[] = [
    { kind: 'note', key: 'n', at: '2026-12-15T11:00:00.000Z', session: 's2', text: 'next: try warmup' },
    { kind: 'run', key: 'r', at: '2026-12-15T10:05:00.000Z', session: 's1', run: run() },
    { kind: 'turn', key: 't', at: '2026-12-15T10:00:00.000Z', session: 's1', turn: 2, prompt: 'try a lower lr', message: 'Lowered lr to 3e-4.',
      files: 1, boxes: [{ id: 'training', label: 'Training' }], ranShell: true, runs: ['r1'] },
  ];
  const render = (list: ThreadItemView[]) => renderToStaticMarkup(createElement(Thread, { items: list, post: () => undefined }));

  it('shows each piece, grouped by session', () => {
    const html = render(items);
    expect(html.match(/class="thread-session"/g)).toHaveLength(2);
    for (const text of ['Session s2', 'Session s1', 'next: try warmup', 'Turn 2', 'try a lower lr', 'Lowered lr to 3e-4.', 'launched a run',
      'python train.py --lr 3e-4', 'acc <b>0.83</b>', ' +0.03', ' -0.1', '2 files changed since the previous run', 'refs/changeflow/runs/r1'])
      expect(html).toContain(text);
  });

  it('shows waiting and failed runs, turns without changes, and an empty thread', () => {
    expect(render([{ ...items[1], run: run({ status: 'pending', metrics: [], changedFiles: 0, base: null }) } as ThreadItemView]))
      .toContain('No code changes since the last commit');
    expect(render([{ ...items[1], run: run({ status: 'failed', metrics: [] }) } as ThreadItemView])).toContain('>failed<');
    expect(render([{ ...items[2], boxes: [], files: 0, ranShell: false, runs: [] } as ThreadItemView])).toContain('No code changes');
    expect(render([])).toContain('Your thread is empty');
  });
});
