import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run } from '../src/cli.js';

const HOOK = fileURLToPath(new URL('../bin/hook.mjs', import.meta.url));
const FIXTURE = fileURLToPath(new URL('../../core/test/fixtures/mini-app', import.meta.url));

// A monorepo: the mini-app fixture lives in projects/shop, next to another project.
let top: string;
let proj: string;
let session: string;
const dirs: string[] = [];
beforeEach(() => {
  top = realpathSync(mkdtempSync(join(tmpdir(), 'changeflow-mono-')));
  dirs.push(top);
  proj = join(top, 'projects', 'shop');
  cpSync(FIXTURE, proj, { recursive: true });
  mkdirSync(join(top, 'projects', 'other'), { recursive: true });
  writeFileSync(join(top, 'projects', 'other', 'x.py'), 'x = 1\n');
  execFileSync('git', ['init', '-q'], { cwd: top, stdio: 'ignore' });
  session = randomUUID();
});
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

const f = (v: string) => ({ value: v, setBy: 'ai' });
const box = (id: string, parent: string | null, kind: string, pats: string[]) => ({
  id, parent, kind, name: f(id), description: f(`the ${id}`), files: pats.map(p => ({ pattern: p, setBy: 'ai' })), inferredEdges: [],
});
async function mapShop(settings: Record<string, unknown> = {}): Promise<void> {
  expect((await run(['init', 'projects/shop'], top)).code).toBe(0);
  expect((await run(['export'], proj)).code).toBe(0);
  writeFileSync(join(proj, '.codemap', '.local', 'proposal.json'), JSON.stringify({ boxes: [
    box('app', null, 'app', []), box('frontend', 'app', 'area', ['frontend/**']), box('backend', 'app', 'area', ['backend/**']),
    box('api', 'backend', 'module', ['backend/routers/**']), box('data', 'backend', 'module', ['backend/services/**', 'backend/core/db.py']),
  ] }));
  const r = await run(['apply'], proj);
  expect(r.err).toBe('');
  writeFileSync(join(proj, '.codemap', 'settings.json'), JSON.stringify({ refreshDescriptionsAfterTurn: false, ...settings }));
}

const hook = (mode: string, input: Record<string, unknown>) =>
  spawnSync(process.execPath, [HOOK, mode], { input: JSON.stringify({ session_id: session, cwd: top, ...input }), encoding: 'utf8' });
const events = (root: string) => readFileSync(join(root, '.codemap', '.local', 'events.jsonl'), 'utf8')
  .split('\n').filter(Boolean).map(l => JSON.parse(l));

describe('init <folder>', () => {
  it('maps one project of a monorepo, with paths relative to it', async () => {
    await mapShop();
    expect(existsSync(join(proj, '.codemap', 'boxes', 'app.json'))).toBe(true);
    expect(existsSync(join(top, '.codemap'))).toBe(false);
    const status = await run(['status', '--json'], join(proj, 'backend'));
    const report = JSON.parse(status.out);
    // the other project's file is not part of this map
    expect(report.coverage.sourceFiles).toBe(12);
    expect(report.coverage.unsorted).toBe(0);
  });

  it('--local keeps the map out of git, for this clone only, once', async () => {
    const r = await run(['init', 'projects/shop', '--local'], top);
    expect(r.out).toContain('Kept out of git: /projects/shop/.codemap/ is listed in .git/info/exclude');
    await run(['init', '--local'], proj);
    const exclude = readFileSync(join(top, '.git', 'info', 'exclude'), 'utf8');
    expect(exclude.split('\n').filter(l => l === '/projects/shop/.codemap/')).toHaveLength(1);
    writeFileSync(join(proj, '.codemap', 'settings.json'), '{}');
    const status = execFileSync('git', ['status', '--porcelain', '--untracked-files=all'], { cwd: top, encoding: 'utf8' });
    expect(status).not.toContain('.codemap');
    expect(status).toContain('projects/shop/backend');
  });

  it('rejects a missing folder and a second folder', async () => {
    expect((await run(['init', 'nope'], top)).err).toContain('"nope" is not a folder');
    expect((await run(['init', 'a', 'b'], top)).err).toContain('at most one folder');
  });
});

describe('protected command', () => {
  it('prints the rule each path breaks, as text and JSON', async () => {
    await mapShop({ protected: ['frontend/lib/format.ts', { box: 'backend', reason: 'the API contract' }], onProtectedEdit: 'block' });
    const json = JSON.parse((await run(['protected', '--json', 'backend/routers/items.py', 'frontend/lib/format.ts', 'frontend/lib/api.ts'], proj)).out);
    expect(json).toEqual({
      mode: 'block',
      hits: { 'backend/routers/items.py': 'box backend (the API contract)', 'frontend/lib/format.ts': 'frontend/lib/format.ts' },
    });
    expect((await run(['protected', 'frontend/lib/api.ts'], proj)).out).toBe('No protected paths.\n');
  });
});

describe('hook in a monorepo', () => {
  it('records a turn in the subfolder map when the assistant runs from the repo top', async () => {
    await mapShop();
    hook('prompt', { prompt: 'fix items' });
    hook('tool', { tool_name: 'Edit', tool_input: { file_path: join(proj, 'backend', 'routers', 'items.py') } });
    hook('tool', { tool_name: 'Bash', tool_input: { command: 'pytest' } });
    hook('tool', { tool_name: 'Edit', tool_input: { file_path: join(top, 'projects', 'other', 'x.py') } });
    hook('stop', { last_assistant_message: 'done' });
    const ev = events(proj);
    expect(ev.map(e => e.type)).toEqual(['turn-start', 'edit', 'bash', 'turn-end']);
    expect(ev[0]).toMatchObject({ prompt: 'fix items', turn: 1 });
    expect(ev[1]).toMatchObject({ path: 'backend/routers/items.py', turn: 1 });
    expect(ev.every(e => e.turn === 1 && e.session === session)).toBe(true);
    expect(existsSync(join(top, '.codemap'))).toBe(false);
  });

  it('starts the turn in the subfolder map only once per prompt', async () => {
    await mapShop();
    hook('prompt', { prompt: 'one' });
    for (const p of ['items.py', 'users.py']) hook('tool', { tool_name: 'Edit', tool_input: { file_path: join(proj, 'backend', 'routers', p) } });
    hook('prompt', { prompt: 'two' });
    hook('tool', { tool_name: 'Write', tool_input: { file_path: join(proj, 'frontend', 'lib', 'api.ts') } });
    const ev = events(proj);
    expect(ev.map(e => `${e.type}:${e.turn}`)).toEqual(['turn-start:1', 'edit:1', 'edit:1', 'turn-start:2', 'edit:2']);
  });
});

describe('hook guards protected areas', () => {
  const edit = (file: string, tool = 'Edit') => hook('pretool', { tool_name: tool, tool_input: { file_path: join(proj, ...file.split('/')) } });

  it('asks before an edit to a protected file, with the reason', async () => {
    await mapShop({ protected: [{ path: 'backend/services/**', reason: 'scoring code' }] });
    const r = edit('backend/services/items.py');
    expect(r.status).toBe(0);
    expect(JSON.parse(r.stdout)).toEqual({ hookSpecificOutput: {
      hookEventName: 'PreToolUse', permissionDecision: 'ask',
      permissionDecisionReason: 'Changeflow: backend/services/items.py is in a protected area: backend/services/** (scoring code). Allow this edit?',
    } });
    expect(edit('backend/routers/items.py').stdout).toBe('');
  });

  it('refuses the edit in block mode and tells the AI why', async () => {
    await mapShop({ protected: [{ box: 'api' }], onProtectedEdit: 'block' });
    const out = JSON.parse(edit('backend/routers/users.py', 'Write').stdout).hookSpecificOutput;
    expect(out.permissionDecision).toBe('deny');
    expect(out.permissionDecisionReason).toContain('backend/routers/users.py is in a protected area (box api)');
  });

  it('lets the edit go ahead in warn mode, then warns after the turn', async () => {
    await mapShop({ protected: ['frontend/lib/**'], onProtectedEdit: 'warn' });
    hook('prompt', { prompt: 'tweak', cwd: proj });
    expect(hook('pretool', { cwd: proj, tool_name: 'Edit', tool_input: { file_path: join(proj, 'frontend', 'lib', 'api.ts') } }).stdout).toBe('');
    hook('tool', { cwd: proj, tool_name: 'Edit', tool_input: { file_path: join(proj, 'frontend', 'lib', 'api.ts') } });
    hook('tool', { cwd: proj, tool_name: 'Edit', tool_input: { file_path: join(proj, 'backend', 'main.py') } });
    const r = hook('stop', { cwd: proj, last_assistant_message: 'ok' });
    expect(JSON.parse(r.stdout)).toEqual({
      systemMessage: 'Changeflow: this turn changed protected files: frontend/lib/api.ts (frontend/lib/**). Review these changes before you keep them.',
    });
  });

  it('names the map folder in the warning when the turn ran from the repo top', async () => {
    await mapShop({ protected: ['backend/main.py'] });
    hook('prompt', { prompt: 'x' });
    hook('tool', { tool_name: 'Edit', tool_input: { file_path: join(proj, 'backend', 'main.py') } });
    expect(JSON.parse(hook('stop', { last_assistant_message: 'ok' }).stdout).systemMessage)
      .toContain('protected files: projects/shop: backend/main.py (backend/main.py)');
  });

  it('does nothing without protected areas, outside a map, or for other tools', async () => {
    await mapShop();
    expect(edit('backend/services/items.py').stdout).toBe('');
    expect(hook('pretool', { tool_name: 'Edit', tool_input: { file_path: join(top, 'projects', 'other', 'x.py') } }).stdout).toBe('');
    writeFileSync(join(proj, '.codemap', 'settings.json'), JSON.stringify({ protected: ['**'] }));
    expect(hook('pretool', { tool_name: 'Bash', tool_input: { command: 'rm -rf .' } }).stdout).toBe('');
    expect(hook('pretool', { tool_name: 'Edit', tool_input: { file_path: join(proj, '.codemap', 'boxes', 'app.json') } }).stdout).toBe('');
  });

  it('asks before the AI edits the settings that list protected areas, even in warn mode', async () => {
    await mapShop({ protected: ['backend/**'], onProtectedEdit: 'warn' });
    const r = hook('pretool', { tool_name: 'Edit', tool_input: { file_path: join(proj, '.codemap', 'settings.json') } });
    expect(JSON.parse(r.stdout).hookSpecificOutput).toMatchObject({ permissionDecision: 'ask' });
    writeFileSync(join(proj, '.codemap', 'settings.json'), JSON.stringify({}));
    expect(hook('pretool', { tool_name: 'Edit', tool_input: { file_path: join(proj, '.codemap', 'settings.json') } }).stdout).toBe('');
  });
});
