import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { saveRun } from '../src/experiments.js';
import { THREAD_FILE, addNote, appendThread, buildThread, loadThread } from '../src/thread.js';
import type { Box, CodeMap } from '../src/types.js';

const f = (v: string) => ({ value: v, setBy: 'ai' as const });
const box = (id: string, parent: string | null, kind: Box['kind'], pats: string[]): Box => ({
  id, parent, kind, name: f(id), description: f(id), files: pats.map(p => ({ pattern: p, setBy: 'ai' as const })), inferredEdges: [],
});
const map: CodeMap = { boxes: Object.fromEntries([
  box('app', null, 'app', []), box('training', 'app', 'area', ['train/**']), box('data', 'app', 'area', ['data/**']),
].map(b => [b.id, b])) };

let root: string;
beforeEach(() => { root = realpathSync(mkdtempSync(join(tmpdir(), 'changeflow-thr-'))); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

const turn = (session: string, n: number, at: string, files: string[], extra: Record<string, unknown> = {}) =>
  appendThread(root, { v: 1, type: 'turn', session, turn: n, at, endedAt: at, prompt: `p${n}`, message: 'm', files, ranShell: false, ...extra } as never);

describe('thread', () => {
  it('lives under .codemap/.local, which git is told to ignore', () => {
    addNote(root, 'hello');
    expect(existsSync(join(root, ...THREAD_FILE.split('/')))).toBe(true);
    expect(THREAD_FILE.startsWith('.codemap/.local/')).toBe(true);
    expect(readFileSync(join(root, '.codemap', '.gitignore'), 'utf8')).toBe('.local/\n');
  });

  it('merges a turn recorded twice, keeping its start and the files of both', () => {
    turn('s', 1, '2026-12-15T10:00:00.000Z', ['train/a.py']);
    turn('s', 1, '2026-12-15T10:09:00.000Z', ['data/b.py'], { message: 'refreshed', prompt: '' });
    const all = loadThread(root);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ at: '2026-12-15T10:00:00.000Z', prompt: 'p1', message: 'refreshed', files: ['data/b.py', 'train/a.py'] });
  });

  it('a note without a session joins the latest session if it was active in the last 12 hours', () => {
    turn('s9', 4, '2026-12-15T10:00:00.000Z', []);
    expect(addNote(root, 'soon', '', new Date('2026-12-15T15:00:00.000Z'))).toMatchObject({ session: 's9' });
    expect(addNote(root, 'next day', '', new Date('2026-12-16T15:00:00.000Z'))).toMatchObject({ session: '' });
    expect(addNote(root, 'given', 'mine', new Date('2026-12-15T15:00:00.000Z'))).toMatchObject({ session: 'mine' });
  });

  it('skips broken lines and empty notes', () => {
    turn('s', 1, '2026-12-15T10:00:00.000Z', []);
    appendFileSync(join(root, ...THREAD_FILE.split('/')), 'not json\n{"v":1,"type":"note","at":"x","text":"  "}\n{"v":2}\n');
    expect(loadThread(root)).toHaveLength(1);
    expect(() => addNote(root, '   ')).toThrow();
  });

  it('builds one timeline: boxes for turns, runs linked to their turn, notes', () => {
    turn('s', 1, '2026-12-15T10:00:00.000Z', ['train/a.py', 'data/b.py', 'loose.py']);
    turn('s', 2, '2026-12-15T11:00:00.000Z', []);
    saveRun(root, {
      v: 1, id: '20261215-100500-aaaa', at: '2026-12-15T10:05:00.000Z', session: 's', turn: 1, prompt: 'p1', command: 'python train.py',
      cwd: '', snapshot: null, commit: null, base: null, changed: [], boxes: [], note: '', result: { status: 'pending' },
    });
    addNote(root, 'next: warmup', 's', new Date('2026-12-15T11:30:00.000Z'));
    const items = buildThread(root, map);
    expect(items.map(i => i.kind)).toEqual(['turn', 'run', 'turn', 'note']);
    // a stray file at the top sits in the app box's unsorted files
    expect(items[0]).toMatchObject({ boxes: ['app', 'data', 'training'], runs: ['20261215-100500-aaaa'] });
    expect(items[2]).toMatchObject({ boxes: [], runs: [] });
  });
});
