import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_RUN_RE, loadRuns } from '@changeflow/core';
import { run } from '../src/cli.js';

const HOOK = fileURLToPath(new URL('../bin/hook.mjs', import.meta.url));

// A monorepo with a mapped research project in research/model.
let top: string;
let proj: string;
let session: string;
const dirs: string[] = [];
const git = (...args: string[]) => execFileSync('git', args, { cwd: top, encoding: 'utf8' });
const f = (v: string) => ({ value: v, setBy: 'ai' });
const box = (id: string, parent: string | null, kind: string, pats: string[]) => ({
  id, parent, kind, name: f(id === 'training' ? 'Training' : id), description: f(id), files: pats.map(p => ({ pattern: p, setBy: 'ai' })), inferredEdges: [],
});

beforeEach(async () => {
  top = realpathSync(mkdtempSync(join(tmpdir(), 'changeflow-runs-')));
  dirs.push(top);
  proj = join(top, 'research', 'model');
  mkdirSync(join(proj, 'train'), { recursive: true });
  writeFileSync(join(proj, 'train', 'loop.py'), 'lr = 1e-3\n');
  writeFileSync(join(proj, 'train', 'run_train.py'), 'import loop\n');
  writeFileSync(join(proj, '.gitignore'), 'outputs/\n');
  git('init', '-q');
  git('add', '-A');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'init');
  expect((await run(['init', 'research/model'], top)).code).toBe(0);
  await run(['export'], proj);
  writeFileSync(join(proj, '.codemap', '.local', 'proposal.json'), JSON.stringify({ boxes: [
    box('app', null, 'app', []), box('training', 'app', 'area', ['train/**']),
  ] }));
  expect((await run(['apply'], proj)).err).toBe('');
  session = randomUUID();
});
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const writeMetrics = (rel: string, data: unknown) => {
  const p = join(proj, ...rel.split('/'));
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, JSON.stringify(data));
};
const hook = (mode: string, input: Record<string, unknown>) =>
  spawnSync(process.execPath, [HOOK, mode], { input: JSON.stringify({ session_id: session, cwd: top, ...input }), encoding: 'utf8' });

describe('run commands', () => {
  it('records runs, lists them with what changed and the change in each metric', async () => {
    writeFileSync(join(proj, 'train', 'loop.py'), 'lr = 3e-4\n');
    const r1 = await run(['record-run', '--command=python train/run_train.py --out outputs/a', '--prompt=try a lower lr', '--turn=3'], proj);
    expect(r1.err).toBe('');
    expect(r1.out).toMatch(/^Recorded run \d{8}-\d{6}-[0-9a-f]{4} \(1 files changed since the last commit\)\.\n$/);
    writeMetrics('outputs/a/metrics.json', { acc: 0.8, loss: 0.5 });
    expect((await run(['sync-runs'], proj)).out).toMatch(/^Results attached to: /);

    await new Promise(r => setTimeout(r, 1100));   // a later start time than the first run's results
    await run(['record-run', '--command=python train/run_train.py --out outputs/b'], proj);
    writeMetrics('outputs/b/metrics.json', { acc: 0.83, loss: 0.5 });
    const list = (await run(['runs'], proj)).out;
    const [newest, oldest] = list.trim().split('\n\n');
    expect(newest).toContain('changed: nothing since run');
    expect(newest).toContain('result (outputs/b/metrics.json): acc 0.83 (+0.03), loss 0.5');
    expect(oldest).toContain('why: try a lower lr');
    expect(oldest).toContain('changed since the last commit: Training (1 files: train/loop.py)');
    expect(oldest).toMatch(/code: refs\/changeflow\/runs\//);
    const asJson = JSON.parse((await run(['runs', '--json', '--limit', '1'], proj)).out);
    expect(asJson).toHaveLength(1);
    expect(asJson[0].metrics).toEqual([{ name: 'acc', value: 0.83, delta: expect.closeTo(0.03, 10) }, { name: 'loss', value: 0.5, delta: 0 }]);
  });

  it('run-result sets numbers, reads a file, adds a note, or marks the run failed', async () => {
    await run(['record-run', '--command=python train.py'], proj);
    expect((await run(['run-result', 'last', '--set', 'acc=0.9', '--note', 'baseline'], proj)).err).toBe('');
    expect(loadRuns(proj)[0]).toMatchObject({ note: 'baseline', result: { status: 'done', source: 'set by hand', metrics: { acc: 0.9 } } });
    writeMetrics('scores.json', { f1: 0.7 });
    await run(['run-result', loadRuns(proj)[0].id.slice(0, 15), '--file', 'scores.json'], proj);
    expect(loadRuns(proj)[0].result).toMatchObject({ source: 'scores.json', metrics: { f1: 0.7 } });
    await run(['run-result', 'last', '--failed'], proj);
    expect(loadRuns(proj)[0].result.status).toBe('failed');
  });

  it('rejects bad input without changing anything', async () => {
    expect((await run(['run-result', 'last', '--set', 'acc=1'], proj)).err).toContain('no run "last"');
    await run(['record-run', '--command=python train.py'], proj);
    for (const args of [['run-result', 'last'], ['run-result', 'last', '--set', 'acc'], ['run-result', 'last', '--set', 'acc=x'],
      ['run-result', 'last', '--failed', '--set', 'a=1'], ['record-run'], ['runs', '--limit', '0']]) {
      expect((await run(args, proj)).code, args.join(' ')).toBe(1);
    }
    expect((await run(['run-result', 'last', '--file', 'missing.json'], proj)).err).toContain('cannot read');
    expect(loadRuns(proj)[0].result.status).toBe('pending');
  });

  it('says so when there are no runs', async () => {
    expect((await run(['runs'], proj)).out).toBe('No runs recorded yet.\n');
  });
});

describe('hook records runs', () => {
  it('uses the same run pattern as core', () => {
    expect(readFileSync(HOOK, 'utf8')).toContain(`const DEFAULT_RUN_RE = ${DEFAULT_RUN_RE.toString()};`);
  });

  it('records a card when the AI launches a training script from the repo top', () => {
    hook('prompt', { prompt: 'see if a lower lr helps' });
    hook('tool', { tool_name: 'Edit', tool_input: { file_path: join(proj, 'train', 'loop.py') } });
    writeFileSync(join(proj, 'train', 'loop.py'), 'lr = 3e-4\n');
    hook('pretool', { tool_name: 'Bash', tool_input: { command: 'python research/model/train/run_train.py --epochs 3' } });
    hook('tool', { tool_name: 'Bash', tool_input: { command: 'python research/model/train/run_train.py --epochs 3' } });
    const [card] = loadRuns(proj);
    expect(card).toMatchObject({
      command: 'python research/model/train/run_train.py --epochs 3', prompt: 'see if a lower lr helps', session, turn: 1,
      changed: ['train/loop.py'], boxes: ['training'], cwd: '',
    });
    // the turn's events still record the shell command
    const events = readFileSync(join(proj, '.codemap', '.local', 'events.jsonl'), 'utf8');
    expect(events).toContain('"type":"bash"');
  });

  it('records the run before it starts, not after the command returns', () => {
    hook('prompt', { prompt: 'x', cwd: proj });
    hook('tool', { cwd: proj, tool_name: 'Bash', tool_input: { command: 'python train/run_train.py' } });
    expect(loadRuns(proj)).toEqual([]);
  });

  it('records nothing for tests and other commands, or when turned off', () => {
    hook('prompt', { prompt: 'x', cwd: proj });
    for (const command of ['pytest train', 'ls -la', 'git status']) hook('pretool', { cwd: proj, tool_name: 'Bash', tool_input: { command } });
    expect(loadRuns(proj)).toEqual([]);
    writeFileSync(join(proj, '.codemap', 'settings.json'), JSON.stringify({ experiments: { enabled: false } }));
    hook('pretool', { cwd: proj, tool_name: 'Bash', tool_input: { command: 'python train/run_train.py' } });
    expect(loadRuns(proj)).toEqual([]);
  });

  it('follows configured run commands', () => {
    writeFileSync(join(proj, '.codemap', 'settings.json'), JSON.stringify({ experiments: { commands: ['make go*'] } }));
    hook('prompt', { prompt: 'x', cwd: proj });
    hook('pretool', { cwd: proj, tool_name: 'PowerShell', tool_input: { command: 'python train/run_train.py' } });
    hook('pretool', { cwd: proj, tool_name: 'Bash', tool_input: { command: 'make go SEED=1' } });
    expect(loadRuns(proj).map(c => c.command)).toEqual(['make go SEED=1']);
  });

  it('attaches the results of a foreground run, written before the command returned, when the turn ends', () => {
    hook('prompt', { prompt: 'x', cwd: proj });
    hook('pretool', { cwd: proj, tool_name: 'Bash', tool_input: { command: 'python train/run_train.py' } });
    writeMetrics('outputs/metrics.json', { acc: 0.5 });   // the run writes its results while the command runs
    hook('tool', { cwd: proj, tool_name: 'Bash', tool_input: { command: 'python train/run_train.py' } });
    hook('stop', { cwd: proj, last_assistant_message: 'started' });
    expect(loadRuns(proj)[0].result).toMatchObject({ status: 'done', metrics: { acc: 0.5 } });
    expect(readdirSync(join(proj, '.codemap', '.local', 'journal', 'runs'))).toHaveLength(1);
  });
});

describe('the thread', () => {
  it('a finished turn joins the thread, with the run it launched', async () => {
    hook('prompt', { prompt: 'see if a lower lr helps', cwd: proj });
    hook('tool', { cwd: proj, tool_name: 'Edit', tool_input: { file_path: join(proj, 'train', 'loop.py') } });
    hook('pretool', { cwd: proj, tool_name: 'Bash', tool_input: { command: 'python train/run_train.py' } });
    hook('tool', { cwd: proj, tool_name: 'Bash', tool_input: { command: 'python train/run_train.py' } });
    hook('stop', { cwd: proj, last_assistant_message: 'Lowered the lr and started a run.\nMore detail.' });
    await run(['note', 'next:', 'try', 'warmup'], proj);
    const text = (await run(['thread'], proj)).out;
    expect(text).toMatch(/^Session [0-9a-f-]{8}\n/);
    expect(text).toContain('note: next: try warmup');
    expect(text).toMatch(/run \d{8}-\d{6}-[0-9a-f]{4}: python train\/run_train\.py -> waiting for results/);
    expect(text).toMatch(/turn 1: "see if a lower lr helps" -> changed Training \(1 files\); launched run \d{8}/);
    expect(text).toContain('AI: Lowered the lr and started a run.');
    const items = JSON.parse((await run(['thread', '--json', '--limit', '2'], proj)).out);
    expect(items.map((i: { kind: string }) => i.kind)).toEqual(['note', 'run']);   // a turn is dated by its start, before the run it launched
  });

  it('stays out of git', async () => {
    hook('prompt', { prompt: 'x', cwd: proj });
    hook('pretool', { cwd: proj, tool_name: 'Bash', tool_input: { command: 'python train/run_train.py' } });
    hook('stop', { cwd: proj, last_assistant_message: 'ok' });
    await run(['note', 'hello'], proj);
    expect(git('status', '--porcelain', '--untracked-files=all')).not.toContain('.local');
  });

  it('rejects an empty note, and says when the thread is empty', async () => {
    expect((await run(['note'], proj)).code).toBe(1);
    expect((await run(['thread'], proj)).out).toContain('Your thread is empty');
  });

  it('hook and core agree on the thread message size', async () => {
    const { MAX_THREAD_MESSAGE_CHARS } = await import('@changeflow/core');
    expect(readFileSync(HOOK, 'utf8')).toContain(`MAX_THREAD_MESSAGE_CHARS = ${MAX_THREAD_MESSAGE_CHARS}`);
  });
});
