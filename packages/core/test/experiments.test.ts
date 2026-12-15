import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  findRun, isRunCommand, loadRuns, parseExperimentSettings, readMetrics, recordRun, runMetrics, saveRun, syncRunResults,
} from '../src/experiments.js';
import type { RunCard } from '../src/experiments.js';
import type { Box, CodeMap } from '../src/types.js';

const defaults = parseExperimentSettings({});

describe('isRunCommand', () => {
  it('by default, catches training and evaluation launches', () => {
    for (const c of [
      'python train.py --lr 3e-4', 'CUDA_VISIBLE_DEVICES=0 python3 scripts/eval_model.py', 'torchrun --nproc_per_node 8 train.py',
      'sbatch jobs/finetune.sh', 'uv run python -m model.train', 'accelerate launch sweep.py', 'nohup python run_experiment.py &',
      'bash scripts/run_benchmark.sh',
    ]) expect(isRunCommand(c, defaults), c).toBe(true);
  });

  it('by default, ignores tests, installs and everything else', () => {
    for (const c of ['pytest tests/test_train.py', 'python -m pytest -k eval', 'pip install trainer', 'python -m pip install evaluate',
      'ls', 'git commit -m "train"', 'python setup.py build', 'cat train.py', '']) expect(isRunCommand(c, defaults), c).toBe(false);
  });

  it('uses configured globs instead, and can be turned off', () => {
    const s = parseExperimentSettings({ experiments: { commands: ['python main.py*', 'make run'] } });
    expect(isRunCommand('python main.py --seed 1', s)).toBe(true);
    expect(isRunCommand('make run', s)).toBe(true);
    expect(isRunCommand('python train.py', s)).toBe(false);
    expect(isRunCommand('python train.py', parseExperimentSettings({ experiments: { enabled: false } }))).toBe(false);
  });
});

describe('readMetrics', () => {
  it('reads numbers from a JSON object, nested keys joined with dots', () => {
    expect(readMetrics(JSON.stringify({ acc: 0.8, loss: 1.2, name: 'x', eval: { f1: 0.7, per_class: { a: 1 } }, bad: NaN }), 'm.json'))
      .toEqual({ acc: 0.8, loss: 1.2, 'eval.f1': 0.7, 'eval.per_class.a': 1 });
  });
  it('reads the last JSON line of a .jsonl file', () => {
    expect(readMetrics('{"step":1,"loss":2}\n{"step":2,"loss":1.5}\nnot json\n', 'log/metrics.jsonl')).toEqual({ step: 2, loss: 1.5 });
  });
  it('gives null for no numbers or broken JSON', () => {
    expect(readMetrics('{"name":"x"}', 'm.json')).toBeNull();
    expect(readMetrics('{', 'm.json')).toBeNull();
    expect(readMetrics('[1,2]', 'm.json')).toBeNull();
  });
});

// A monorepo with the research project in research/model.
let top: string;
let proj: string;
const dirs: string[] = [];
const git = (...args: string[]) => execFileSync('git', args, { cwd: top, encoding: 'utf8' });
const f = (v: string) => ({ value: v, setBy: 'ai' as const });
const box = (id: string, parent: string | null, kind: Box['kind'], pats: string[]): Box => ({
  id, parent, kind, name: f(id), description: f(id), files: pats.map(p => ({ pattern: p, setBy: 'ai' as const })), inferredEdges: [],
});
const map: CodeMap = { boxes: Object.fromEntries([
  box('app', null, 'app', []), box('training', 'app', 'area', ['train/**']), box('data', 'app', 'area', ['data/**']),
].map(b => [b.id, b])) };

beforeEach(() => {
  top = realpathSync(mkdtempSync(join(tmpdir(), 'changeflow-exp-')));
  dirs.push(top);
  proj = join(top, 'research', 'model');
  for (const d of ['train', 'data']) mkdirSync(join(proj, d), { recursive: true });
  mkdirSync(join(top, 'apps', 'web'), { recursive: true });
  writeFileSync(join(proj, 'train', 'loop.py'), 'lr = 1e-3\n');
  writeFileSync(join(proj, 'data', 'load.py'), 'def load(): pass\n');
  writeFileSync(join(proj, '.gitignore'), 'outputs/\n');
  writeFileSync(join(top, 'apps', 'web', 'app.ts'), 'export {}\n');
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
});
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('recordRun', () => {
  it('snapshots the code without touching the index or branch, and lists what changed since the last commit', () => {
    writeFileSync(join(proj, 'train', 'loop.py'), 'lr = 3e-4\n');
    writeFileSync(join(proj, 'data', 'augment.py'), 'def flip(): pass\n');
    writeFileSync(join(top, 'apps', 'web', 'app.ts'), 'export const x = 1\n');
    const status = () => git('status', '--porcelain').split('\n').filter(l => !l.includes('.codemap/')).join('\n');
    const before = status();
    const head = git('rev-parse', 'HEAD');
    const card = recordRun(proj, map, { command: 'python train/loop.py --lr 3e-4', session: 's', turn: 2, prompt: 'lower the lr', cwd: proj });
    expect(status()).toBe(before);
    expect(git('rev-parse', 'HEAD')).toBe(head);
    expect(git('diff', '--cached', '--name-only')).toBe('');
    expect(card).toMatchObject({ turn: 2, prompt: 'lower the lr', cwd: '', base: null, result: { status: 'pending' } });
    expect(card.changed).toEqual(['data/augment.py', 'train/loop.py']);
    expect(card.boxes).toEqual(['data', 'training']);
    expect(git('show', `${card.snapshot}:research/model/train/loop.py`)).toBe('lr = 3e-4\n');
    expect(git('rev-parse', card.snapshot!).trim()).toBe(card.commit);
    expect(loadRuns(proj)).toEqual([card]);
  });

  it('compares a run with the previous run', () => {
    writeFileSync(join(proj, 'train', 'loop.py'), 'lr = 3e-4\n');
    const first = recordRun(proj, map, { command: 'python train.py', now: new Date('2026-12-15T10:00:00Z') });
    writeFileSync(join(proj, 'data', 'load.py'), 'def load(): return 1\n');
    const second = recordRun(proj, map, { command: 'python train.py', now: new Date('2026-12-15T11:00:00Z') });
    expect(second.base).toBe(first.id);
    expect(second.changed).toEqual(['data/load.py']);
    expect(second.boxes).toEqual(['data']);
    expect(findRun(loadRuns(proj), 'last')?.id).toBe(second.id);
  });

  it('still records a card outside git, without a snapshot', () => {
    const bare = realpathSync(mkdtempSync(join(tmpdir(), 'changeflow-nogit-')));
    dirs.push(bare);
    const card = recordRun(bare, map, { command: 'python train.py' });
    expect(card).toMatchObject({ snapshot: null, commit: null, changed: [], boxes: [] });
  });
});

describe('syncRunResults', () => {
  const card = (id: string, at: string, command: string): RunCard => ({
    v: 1, id, at, session: '', turn: 0, prompt: '', command, cwd: '', snapshot: null, commit: null, base: null,
    changed: [], boxes: [], note: '', result: { status: 'pending' },
  });
  const metrics = (rel: string, data: unknown, at: string) => {
    const p = join(proj, ...rel.split('/'));
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, JSON.stringify(data));
    const t = new Date(at);
    utimesSync(p, t, t);
  };

  it('attaches each results file to the run that wrote it', () => {
    saveRun(proj, card('20261215-100000-aaaa', '2026-12-15T10:00:00.000Z', 'python train.py'));
    saveRun(proj, card('20261215-110000-bbbb', '2026-12-15T11:00:00.000Z', 'python train.py --out outputs/b'));
    metrics('outputs/old/metrics.json', { acc: 0.1 }, '2026-12-15T09:00:00Z');     // before any run
    metrics('outputs/a/metrics.json', { acc: 0.80 }, '2026-12-15T10:30:00Z');
    metrics('outputs/b/metrics.json', { acc: 0.83 }, '2026-12-15T11:30:00Z');
    expect(syncRunResults(proj, defaults).sort()).toEqual(['20261215-100000-aaaa', '20261215-110000-bbbb']);
    const [a, b] = loadRuns(proj);
    expect(a.result).toMatchObject({ status: 'done', source: 'outputs/a/metrics.json', metrics: { acc: 0.8 } });
    expect(b.result).toMatchObject({ status: 'done', source: 'outputs/b/metrics.json', metrics: { acc: 0.83 } });
    expect(syncRunResults(proj, defaults)).toEqual([]);
  });

  it('prefers the run whose command names the results folder', () => {
    saveRun(proj, card('20261215-100000-aaaa', '2026-12-15T10:00:00.000Z', 'python train.py --out outputs/a'));
    saveRun(proj, card('20261215-100500-bbbb', '2026-12-15T10:05:00.000Z', 'python train.py --out outputs/b'));
    metrics('outputs/b/metrics.json', { acc: 0.9 }, '2026-12-15T10:20:00Z');
    syncRunResults(proj, defaults);
    const [a, b] = loadRuns(proj);
    expect(a.result.status).toBe('pending');
    expect(b.result.status).toBe('done');
  });

  it('reuses a results path a later run rewrites', () => {
    saveRun(proj, card('20261215-100000-aaaa', '2026-12-15T10:00:00.000Z', 'python train.py'));
    metrics('outputs/metrics.json', { acc: 0.7 }, '2026-12-15T10:10:00Z');
    syncRunResults(proj, defaults);
    saveRun(proj, card('20261215-110000-bbbb', '2026-12-15T11:00:00.000Z', 'python train.py'));
    expect(syncRunResults(proj, defaults)).toEqual([]);   // the same file, not rewritten yet
    metrics('outputs/metrics.json', { acc: 0.75 }, '2026-12-15T11:10:00Z');
    expect(syncRunResults(proj, defaults)).toEqual(['20261215-110000-bbbb']);
    const runs = loadRuns(proj);
    expect(runMetrics(runs, '20261215-110000-bbbb')).toEqual([{ name: 'acc', value: 0.75, delta: expect.closeTo(0.05, 10) }]);
    expect(runMetrics(runs, '20261215-100000-aaaa')).toEqual([{ name: 'acc', value: 0.7, delta: null }]);
  });

  it('skips broken card files and keeps the cards readable', () => {
    saveRun(proj, card('20261215-100000-aaaa', '2026-12-15T10:00:00.000Z', 'python train.py'));
    writeFileSync(join(proj, '.codemap', '.local', 'journal', 'runs', 'junk.json'), '{');
    expect(loadRuns(proj).map(c => c.id)).toEqual(['20261215-100000-aaaa']);
    expect(JSON.parse(readFileSync(join(proj, '.codemap', '.local', 'journal', 'runs', '20261215-100000-aaaa.json'), 'utf8')).v).toBe(1);
  });
});
