// Records each assistant turn as JSON lines in .codemap/.local/events.jsonl.
// Plain ESM, Node built-ins only. Never throws, always exits 0, and prints
// nothing except the optional Stop block JSON.
import {
  appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

// Keep in sync with core's events.ts (a test asserts they match).
const MAX_PROMPT_CHARS = 2000;
const MAX_MESSAGE_CHARS = 4000;
const MAX_EVENTS_BYTES = 5_000_000;
// Keep in sync with core's thread.ts (a test asserts they match).
const MAX_THREAD_MESSAGE_CHARS = 600;
const WIN = process.platform === 'win32';
// Tools that run shell commands; each call is recorded as a 'bash' event.
const SHELL_TOOLS = new Set(['Bash', 'PowerShell']);
// Tools that edit one file, checked against protected areas before they run.
const FILE_TOOLS = new Set(['Write', 'Edit', 'MultiEdit', 'NotebookEdit']);
// How long a prompt stays current for maps the turn reaches later (a map in a monorepo subfolder).
const PROMPT_TTL_MS = 12 * 60 * 60 * 1000;
// Keep in sync with core's experiments.ts (a test asserts they match): which shell commands launch a run.
const DEFAULT_RUN_RE = /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:nohup\s+)?(?:python3?|py|uv\s+run|poetry\s+run|pipenv\s+run|conda\s+run|torchrun|accelerate\s+launch|deepspeed|srun|sbatch|bash|sh|make|julia|Rscript)\b(?!.*\b(?:pytest|unittest|pip|tox|nox)\b).*(?:train|eval|finetune|fine_tune|sweep|bench|experiment)/i;

function findRoot(start) {
  let dir = resolve(start);
  for (;;) {
    try { if (statSync(join(dir, '.codemap')).isDirectory()) return dir; } catch { /* keep walking */ }
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

function readJson(p) {
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
}

// The map holding an edited file: the nearest .codemap above it.
function rootForFile(abs) { return findRoot(dirname(abs)); }

// The session's current prompt, kept outside any map so a turn can start in maps it reaches later:
// with the map in a monorepo subfolder, the assistant usually runs from the repo's top, which has no map.
function promptFile(session) {
  return join(tmpdir(), 'changeflow-hook', `${createHash('sha1').update(session).digest('hex')}.json`);
}

function savePrompt(session, data) {
  try {
    const file = promptFile(session);
    mkdirSync(dirname(file), { recursive: true });
    writeState(file, data);
  } catch { /* the cwd map still records the turn */ }
}

// The stored prompt, if it belongs to this call's prompt: the same prompt_id when both have one,
// else the same working folder, and not stale.
function currentPrompt(session, input, cwd) {
  const p = readJson(promptFile(session));
  if (!p || typeof p !== 'object' || typeof p.prompt !== 'string' || !Array.isArray(p.roots)) return null;
  const id = typeof input.prompt_id === 'string' ? input.prompt_id : '';
  if (id && p.promptId) { if (id !== p.promptId) return null; }
  else if (p.cwd !== cwd) return null;
  if (!(Date.now() - Number(p.at) < PROMPT_TTL_MS)) return null;
  return p;
}

function localOf(root) {
  const localDir = join(root, '.codemap', '.local');
  mkdirSync(localDir, { recursive: true });
  return localDir;
}

// Starts a new turn for `session` in one map and records its prompt there.
function startTurn(root, session, prompt) {
  const localDir = localOf(root);
  let turn = 0;
  withState(localDir, state => {
    turn = state.turn + 1;
    state.sessions[session] = turn;
    const next = { turn, sessions: state.sessions };
    if (state.outdatedSeen.length > 0) next.outdatedSeen = state.outdatedSeen;
    return next;
  });
  append(localDir, { type: 'turn-start', session, turn, prompt });
}

const turnIn = (root, session) => readState(join(root, '.codemap', '.local', 'state.json')).sessions[session] ?? 0;

function runCli(root, args) {
  const cli = join(dirname(fileURLToPath(import.meta.url)), 'changeflow.mjs');
  return JSON.parse(execFileSync(process.execPath, [cli, ...args], {
    cwd: root, timeout: 12000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }));
}

// Protected areas are listed in settings.json; only ask the CLI (which knows the map's boxes) when there are some.
function protectSettings(root) {
  const s = readJson(join(root, '.codemap', 'settings.json'));
  const rules = s && Array.isArray(s.protected) ? s.protected : [];
  const mode = s && ['ask', 'block', 'warn'].includes(s.onProtectedEdit) ? s.onProtectedEdit : 'ask';
  return { any: rules.length > 0, mode };
}

// { path: rule description } for the paths that are protected; {} when none are or the check fails.
function protectedHits(root, paths) {
  if (paths.length === 0 || !protectSettings(root).any) return {};
  try {
    const r = runCli(root, ['protected', '--json', ...paths]);
    return r && typeof r.hits === 'object' && r.hits ? r.hits : {};
  } catch { return {}; }
}

// Whether a shell command launches an experiment run, by the map's settings (see core's isRunCommand).
function isRunCommand(root, command) {
  const s = readJson(join(root, '.codemap', 'settings.json'));
  const e = s && typeof s.experiments === 'object' && s.experiments && !Array.isArray(s.experiments) ? s.experiments : {};
  if (e.enabled === false) return false;
  const cmd = command.trim();
  if (!cmd) return false;
  if (!Array.isArray(e.commands)) return DEFAULT_RUN_RE.test(cmd);
  return e.commands.filter(g => typeof g === 'string' && g.trim()).some(g => new RegExp(
    `^${g.trim().split('*').map(x => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i').test(cmd));
}

// The map a run belongs to: the one holding a script or folder the command names, else the working folder's,
// else the only map this prompt has touched.
function rootForCommand(command, cwd, cwdRoot, touched) {
  for (const raw of command.split(/\s+/)) {
    const token = raw.replace(/^["']|["']$/g, '');
    if (!/[\\/]/.test(token) && !/\.(py|sh|jl|R|ipynb)$/i.test(token)) continue;
    if (token.startsWith('-')) continue;
    const root = findRoot(dirname(resolve(cwd, token)));
    if (root) return root;
  }
  if (cwdRoot) return cwdRoot;
  return touched.length === 1 ? touched[0] : null;
}

function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }

function readState(file) {
  const s = readJson(file);
  const sessions = s && typeof s.sessions === 'object' && s.sessions ? s.sessions : {};
  // Boxes the last shell-turn check found outdated, so a box that stays outdated is named only once.
  const outdatedSeen = s && Array.isArray(s.outdatedSeen) ? s.outdatedSeen.filter(x => typeof x === 'string') : [];
  return { turn: s && Number.isInteger(s.turn) ? s.turn : 0, sessions, outdatedSeen };
}

function writeState(file, state) {
  const tmp = `${file}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(state));
    renameSync(tmp, file);
  } catch {
    try { rmSync(tmp, { force: true }); } catch { /* ignore */ }
  }
}

function acquireLock(lock) {
  const deadline = Date.now() + 500;
  for (;;) {
    try { closeSync(openSync(lock, 'wx')); return true; } catch (e) {
      if (!e || e.code !== 'EEXIST') return false;
      try { if (Date.now() - statSync(lock).mtimeMs > 5000) { rmSync(lock, { force: true }); continue; } } catch { /* raced */ }
    }
    if (Date.now() >= deadline) return false;
    sleep(10);
  }
}

// Runs fn(state) under the state lock; fn returns the new state to persist (or null).
// If the lock cannot be taken, fn still runs on a best-effort read.
function withState(localDir, fn) {
  const file = join(localDir, 'state.json');
  const lock = join(localDir, 'state.lock');
  const locked = acquireLock(lock);
  try {
    const next = fn(readState(file));
    if (next) writeState(file, next);
  } finally {
    if (locked) try { rmSync(lock, { force: true }); } catch { /* ignore */ }
  }
}

function append(localDir, event) {
  const file = join(localDir, 'events.jsonl');
  try {
    if (statSync(file).size > MAX_EVENTS_BYTES) renameSync(file, join(localDir, 'events.1.jsonl'));
  } catch { /* no file yet */ }
  appendFileSync(file, JSON.stringify({ v: 1, ...event, at: new Date().toISOString() }) + '\n');
}

// Editors such as VS Code prepend notes like <ide_opened_file>...</ide_opened_file> to the prompt; keep only what the user typed.
function userPrompt(text) {
  return text.replace(/<(ide_[a-z_]+)>[\s\S]*?<\/\1>/g, '').trim();
}

function toRelative(root, p) {
  // On win32, relative() already compares case-insensitively and keeps the casing of the target path.
  const rel = relative(root, resolve(root, p));
  if (!rel || rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return null;
  const posix = rel.split(sep).join('/');
  const check = WIN ? posix.toLowerCase() : posix;
  if (check === '.codemap' || check.startsWith('.codemap/')) return null;
  return posix;
}

// Only boxes whose description the AI wrote may be refreshed; skip any box file that cannot be read.
function aiDescribed(root, id) {
  const box = readJson(join(root, '.codemap', 'boxes', `${id}.json`));
  return !!box && typeof box === 'object' && !!box.description && box.description.setBy === 'ai';
}

// The files this turn edited with file tools, and whether it ran shell commands (which may change files unseen).
function turnActivity(localDir, session, turn) {
  const paths = new Set();
  let ranShell = false;
  let started = null;
  let text = '';
  try { text = readFileSync(join(localDir, 'events.jsonl'), 'utf8'); } catch { return { paths: [], ranShell, started }; }
  for (const line of text.split('\n')) {
    if (!line) continue;
    try {
      const e = JSON.parse(line);
      if (e.session !== session || e.turn !== turn) continue;
      if (e.type === 'turn-start') started = { at: String(e.at), prompt: String(e.prompt ?? '') };
      if (e.type === 'edit' && typeof e.path === 'string') paths.add(e.path);
      if (e.type === 'bash') ranShell = true;
    } catch { /* skip */ }
  }
  return { paths: [...paths], ranShell, started };
}

// Adds the finished turn to the person's thread (core's thread.ts reads it), so it outlasts the panel's Keep.
function recordThreadTurn(root, session, turn, activity, message) {
  if (!activity.started || turn < 1) return;
  try {
    const dir = join(root, '.codemap', '.local', 'journal');
    mkdirSync(dir, { recursive: true });
    appendFileSync(join(dir, 'thread.jsonl'), JSON.stringify({
      v: 1, type: 'turn', session, turn, at: activity.started.at, endedAt: new Date().toISOString(),
      prompt: activity.started.prompt, message: message.slice(0, MAX_THREAD_MESSAGE_CHARS),
      files: [...activity.paths].sort(), ranShell: activity.ranShell,
    }) + '\n');
  } catch { /* the turn's events are still recorded */ }
}

function main() {
  const mode = process.argv[2];
  let input;
  try { input = JSON.parse(readFileSync(0, 'utf8')); } catch { return; }
  if (!input || typeof input !== 'object') return;
  const cwd = resolve(typeof input.cwd === 'string' && input.cwd ? input.cwd : process.cwd());
  const cwdRoot = findRoot(cwd);
  const session = String(input.session_id ?? '');

  if (mode === 'prompt') {
    const prompt = userPrompt(String(input.prompt ?? '')).slice(0, MAX_PROMPT_CHARS);
    savePrompt(session, {
      prompt, cwd, at: Date.now(), roots: cwdRoot ? [cwdRoot] : [],
      ...(typeof input.prompt_id === 'string' && input.prompt_id ? { promptId: input.prompt_id } : {}),
    });
    if (cwdRoot) startTurn(cwdRoot, session, prompt);
    return;
  }

  const name = String(input.tool_name ?? '');
  const ti = input.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const raw = ti.file_path ?? ti.notebook_path;
  const abs = typeof raw === 'string' && raw ? resolve(cwd, raw) : null;

  if (mode === 'pretool' && SHELL_TOOLS.has(name)) {
    // An experiment run gets its card before it starts: the card's code copy is what the run uses,
    // and results the run writes come after the card's start time.
    const command = typeof ti.command === 'string' ? ti.command : '';
    const current = currentPrompt(session, input, cwd);
    const runRoot = command ? rootForCommand(command, cwd, cwdRoot, current ? current.roots : []) : null;
    if (!runRoot || !isRunCommand(runRoot, command)) return;
    const cli = join(dirname(fileURLToPath(import.meta.url)), 'changeflow.mjs');
    execFileSync(process.execPath, [cli, 'record-run', `--command=${command}`, `--prompt=${current ? current.prompt : ''}`,
      `--session=${session}`, `--turn=${turnIn(runRoot, session)}`, `--cwd=${cwd}`], {
      cwd: runRoot, timeout: 12000, stdio: ['ignore', 'ignore', 'ignore'],
    });
    return;
  }

  if (mode === 'pretool') {
    if (!FILE_TOOLS.has(name) || !abs) return;
    const root = rootForFile(abs);
    if (!root) return;
    const ask = (reason) => process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'ask', permissionDecisionReason: reason },
    }));
    // The settings hold the protected list, so the AI never changes them without the person's say, in any mode.
    if (resolve(abs) === resolve(root, '.codemap', 'settings.json') || (WIN && abs.toLowerCase() === join(root, '.codemap', 'settings.json').toLowerCase())) {
      if (protectSettings(root).any) ask('Changeflow: this edits .codemap/settings.json, which lists the protected areas. Allow this edit?');
      return;
    }
    const path = toRelative(root, abs);
    if (!path) return;
    const { mode: onEdit } = protectSettings(root);
    if (onEdit === 'warn') return;
    const rule = protectedHits(root, [path])[path];
    if (!rule) return;
    const reason = onEdit === 'block'
      ? `Changeflow: ${path} is in a protected area (${rule}), listed in .codemap/settings.json. Do not change it. Tell the user what you wanted to change there and why, and let them make or allow the change.`
      : `Changeflow: ${path} is in a protected area: ${rule}. Allow this edit?`;
    process.stdout.write(JSON.stringify({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: onEdit === 'block' ? 'deny' : 'ask', permissionDecisionReason: reason },
    }));
    return;
  }

  const current = currentPrompt(session, input, cwd);
  const remember = (root) => {
    if (current && !current.roots.includes(root)) { current.roots.push(root); savePrompt(session, current); }
  };

  if (mode === 'tool') {
    if (SHELL_TOOLS.has(name)) {
      const ev = { type: 'bash', session };
      if (typeof input.duration_ms === 'number') ev.durationMs = input.duration_ms;
      const roots = new Set(current ? current.roots : []);
      if (cwdRoot) roots.add(cwdRoot);
      for (const root of roots) append(localOf(root), { ...ev, turn: turnIn(root, session) });
      return;
    }
    if (!abs) return;
    const root = rootForFile(abs);
    if (!root) return;
    const path = toRelative(root, abs);
    if (!path) return;
    // The first edit this prompt makes in a map other than the working folder's starts the turn there.
    if (current && !current.roots.includes(root)) { startTurn(root, session, current.prompt); remember(root); }
    append(localOf(root), { type: 'edit', session, turn: turnIn(root, session), tool: name, path });
    return;
  }

  if (mode === 'stop') {
    const roots = new Set(current ? current.roots : []);
    if (cwdRoot) roots.add(cwdRoot);
    const followUp = input.stop_hook_active === true;
    const message = String(input.last_assistant_message ?? '').slice(0, MAX_MESSAGE_CHARS);
    const refresh = [];
    const warnings = [];
    for (const root of [...roots].sort()) {
      const localDir = localOf(root);
      const turn = turnIn(root, session);
      append(localDir, { type: 'turn-end', session, turn, message });
      const activity = turnActivity(localDir, session, turn);
      const { paths, ranShell } = activity;
      recordThreadTurn(root, session, turn, activity, message);
      const label = roots.size > 1 || root !== cwdRoot ? `${toPosix(relative(cwd, root)) || '.'}: ` : '';
      if (!followUp) {
        const hits = protectedHits(root, paths);
        const touched = Object.keys(hits).sort();
        if (touched.length > 0) {
          warnings.push(`${label}${touched.map(p => `${p} (${hits[p]})`).join(', ')}`);
        }
      }
      const ids = refreshIds(root, localDir, paths, ranShell, followUp);
      if (ids.length > 0) refresh.push(label ? `${ids.join(', ')} in ${label.slice(0, -2)}` : ids.join(', '));
    }
    // Attach results that landed while the turn ran (or while the person waited).
    for (const root of roots) {
      if (!existsSync(join(root, '.codemap', '.local', 'journal', 'runs'))) continue;
      try {
        execFileSync(process.execPath, [join(dirname(fileURLToPath(import.meta.url)), 'changeflow.mjs'), 'sync-runs'], {
          cwd: root, timeout: 10000, stdio: ['ignore', 'ignore', 'ignore'],
        });
      } catch { /* results attach next time */ }
    }
    const out = {};
    if (warnings.length > 0) {
      out.systemMessage = `Changeflow: this turn changed protected files: ${warnings.join('; ')}. Review these changes before you keep them.`;
    }
    if (refresh.length > 0) {
      out.decision = 'block';
      out.reason = `Changeflow: update the one-line descriptions of these map boxes to match the code you just changed: ${refresh.join('; ')}. Use the changeflow map skill's refresh steps, change only AI-set descriptions, then stop.`;
    }
    if (Object.keys(out).length > 0) process.stdout.write(JSON.stringify(out));
  }
}

const toPosix = (p) => p.split(sep).join('/');

// The boxes whose AI-written descriptions this turn made stale, when the map asks for refreshes after a turn.
function refreshIds(root, localDir, paths, ranShell, followUp) {
  const settings = readJson(join(root, '.codemap', 'settings.json'));
  if (!settings || settings.refreshDescriptionsAfterTurn !== true) return [];
  // A follow-up turn started by an earlier block never blocks again; it only updates the outdated list below.
  if (paths.length === 0 && !ranShell) return [];
  const found = new Set();
  try {
    if (!followUp && paths.length > 0) {
      for (const v of Object.values(runCli(root, ['owners', '--json', ...paths]))) if (typeof v === 'string') found.add(v);
    }
  } catch { /* leave the edited side out */ }
  if (ranShell) {
    // Shell commands leave no per-file events, so compare file contents instead: name boxes newly outdated.
    let outdated = null;
    try {
      const report = runCli(root, ['status', '--json']);
      if (Array.isArray(report.outdated)) outdated = report.outdated.filter(x => typeof x === 'string');
    } catch { /* leave the shell side out */ }
    if (outdated) {
      withState(localDir, state => {
        const seen = new Set(state.outdatedSeen);
        if (!followUp) for (const id of outdated) if (!seen.has(id)) found.add(id);
        return { ...state, outdatedSeen: outdated };
      });
    }
  }
  if (followUp) return [];
  return [...found].sort().filter(id => aiDescribed(root, id));
}

try { main(); } catch { /* hooks never fail */ }
process.exitCode = 0;
