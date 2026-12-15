import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, resolve } from 'node:path';
import picomatch from 'picomatch';
import { MAX_FILE_BYTES } from './limits.js';
import { boxChains } from './protect.js';
import { toPosix } from './scan.js';
import type { CodeMap } from './types.js';

/**
 * Experiment cards: one card per run the AI launches (a training or evaluation command). A card keeps the command,
 * the prompt that led to it, a git snapshot of the code it ran, what changed since the previous run, and its
 * results once they land. Cards are personal: they live in `.codemap/.local/journal/runs/<id>.json`, which git
 * ignores, so in a shared repo each person keeps their own thread of work.
 *
 * Settings (`.codemap/settings.json`), all optional:
 *   "experiments": {
 *     "enabled": true,
 *     "commands": ["python train.py*", "bash scripts/run_*.sh"],   // globs over the whole command; default: see DEFAULT_RUN_RE
 *     "results": ["outputs/** /metrics.json"]                       // where runs write metrics; default: DEFAULT_RESULTS
 *   }
 */

/** Each person's own record of their work: experiment cards and the thread. Under .local/, so never committed. */
export const JOURNAL_DIR = '.codemap/.local/journal';
export const RUNS_DIR = `${JOURNAL_DIR}/runs`;
export const SNAPSHOT_REF_PREFIX = 'refs/changeflow/runs/';
export const MAX_METRICS = 40;
export const MAX_NOTE_CHARS = 500;
const MAX_COMMAND_CHARS = 2000;
const MAX_WALK_ENTRIES = 50_000;

/**
 * A run, unless configured otherwise: a script launched through an interpreter or job launcher whose command names
 * training, evaluation, fine-tuning, a sweep, a benchmark or an experiment. Test runners never count.
 */
export const DEFAULT_RUN_RE =
  /^\s*(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:nohup\s+)?(?:python3?|py|uv\s+run|poetry\s+run|pipenv\s+run|conda\s+run|torchrun|accelerate\s+launch|deepspeed|srun|sbatch|bash|sh|make|julia|Rscript)\b(?!.*\b(?:pytest|unittest|pip|tox|nox)\b).*(?:train|eval|finetune|fine_tune|sweep|bench|experiment)/i;
export const DEFAULT_RESULTS = ['**/metrics.json', '**/results.json', '**/eval_results.json', '**/metrics.jsonl'];

export interface ExperimentSettings { enabled: boolean; commands: string[] | null; results: string[]; }

export type RunResult =
  | { status: 'pending' }
  | { status: 'failed'; at: string }
  | { status: 'done'; at: string; source: string; sourceMtime: number; metrics: Record<string, number> };

export interface RunCard {
  v: 1; id: string; at: string;
  session: string; turn: number; prompt: string;
  command: string; cwd: string;                  // cwd relative to the map root ('' = the root)
  snapshot: string | null; commit: string | null; // git ref holding the code the run used, and its commit
  base: string | null;                           // the run this one is compared with; null = the last commit
  changed: string[]; boxes: string[];            // files changed since the base, and the boxes that own them
  note: string;
  result: RunResult;
}

export interface MetricView { name: string; value: number; delta: number | null; }

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()) : []);

export function parseExperimentSettings(settings: unknown): ExperimentSettings {
  const e = isObj(settings) && isObj(settings.experiments) ? settings.experiments : {};
  const commands = strings(e.commands);
  const results = strings(e.results).map((p) => toPosix(p).replace(/^(\.\/)+/, ''));
  return {
    enabled: e.enabled !== false,
    commands: Array.isArray(e.commands) ? commands : null,
    results: Array.isArray(e.results) ? results : DEFAULT_RESULTS,
  };
}

const globToRe = (glob: string): RegExp =>
  new RegExp(`^${glob.split('*').map((s) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 'i');

/** Whether a shell command launches a run worth a card. */
export function isRunCommand(command: string, s: ExperimentSettings): boolean {
  if (!s.enabled) return false;
  const cmd = command.trim();
  if (cmd === '') return false;
  if (s.commands === null) return DEFAULT_RUN_RE.test(cmd);
  return s.commands.some((g) => globToRe(g).test(cmd));
}

// ---- cards on disk ----

const runsDir = (root: string): string => join(root, ...RUNS_DIR.split('/'));
const ID_RE = /^\d{8}-\d{6}-[0-9a-f]{4}$/;

function newId(now: Date): string {
  const iso = now.toISOString(); // 2026-12-15T10:22:03.123Z
  return `${iso.slice(0, 10).replace(/-/g, '')}-${iso.slice(11, 19).replace(/:/g, '')}-${randomBytes(2).toString('hex')}`;
}

function parseCard(raw: unknown): RunCard | null {
  if (!isObj(raw) || raw.v !== 1 || typeof raw.id !== 'string' || !ID_RE.test(raw.id) || typeof raw.at !== 'string'
    || typeof raw.command !== 'string' || !isObj(raw.result)) return null;
  const r = raw.result;
  let result: RunResult;
  if (r.status === 'done' && isObj(r.metrics) && typeof r.at === 'string' && typeof r.source === 'string') {
    const metrics: Record<string, number> = {};
    for (const [k, v] of Object.entries(r.metrics)) if (typeof v === 'number' && Number.isFinite(v)) metrics[k] = v;
    result = { status: 'done', at: r.at, source: r.source, sourceMtime: typeof r.sourceMtime === 'number' ? r.sourceMtime : 0, metrics };
  } else if (r.status === 'failed' && typeof r.at === 'string') result = { status: 'failed', at: r.at };
  else result = { status: 'pending' };
  return {
    v: 1, id: raw.id, at: raw.at,
    session: typeof raw.session === 'string' ? raw.session : '',
    turn: typeof raw.turn === 'number' ? raw.turn : 0,
    prompt: typeof raw.prompt === 'string' ? raw.prompt : '',
    command: raw.command, cwd: typeof raw.cwd === 'string' ? raw.cwd : '',
    snapshot: typeof raw.snapshot === 'string' ? raw.snapshot : null,
    commit: typeof raw.commit === 'string' ? raw.commit : null,
    base: typeof raw.base === 'string' ? raw.base : null,
    changed: strings(raw.changed), boxes: strings(raw.boxes),
    note: typeof raw.note === 'string' ? raw.note : '',
    result,
  };
}

/** Every readable card, oldest first. Broken card files are skipped. */
export function loadRuns(root: string): RunCard[] {
  let names: string[] = [];
  try { names = readdirSync(runsDir(root)).filter((n) => n.endsWith('.json')); } catch { return []; }
  const out: RunCard[] = [];
  for (const n of names) {
    try {
      const c = parseCard(JSON.parse(readFileSync(join(runsDir(root), n), 'utf8')));
      if (c && `${c.id}.json` === n) out.push(c);
    } catch { /* skip */ }
  }
  return out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : 1));
}

/** The journal lives under .codemap/.local/; make sure git ignores it even when no command has set that up yet. */
export function ensureLocalIgnored(root: string): void {
  const file = join(root, '.codemap', '.gitignore');
  try { if (!existsSync(file)) { mkdirSync(join(root, '.codemap'), { recursive: true }); writeFileSync(file, '.local/\n', 'utf8'); } } catch { /* best effort */ }
}

export function saveRun(root: string, card: RunCard): void {
  if (!ID_RE.test(card.id)) throw new Error(`Invalid run id: ${JSON.stringify(card.id)}`);
  ensureLocalIgnored(root);
  mkdirSync(runsDir(root), { recursive: true });
  const file = join(runsDir(root), `${card.id}.json`);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(card, null, 2) + '\n', 'utf8');
  renameSync(tmp, file);
}

/** A run by id, by a unique id prefix, or `last` (the newest). */
export function findRun(cards: RunCard[], ref: string): RunCard | null {
  if (ref === 'last') return cards[cards.length - 1] ?? null;
  const exact = cards.find((c) => c.id === ref);
  if (exact) return exact;
  const pre = cards.filter((c) => c.id.startsWith(ref));
  return pre.length === 1 ? pre[0] : null;
}

// ---- git snapshot ----

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

function git(root: string, args: string[], opts: { env?: NodeJS.ProcessEnv; input?: string } = {}): string | null {
  const r = spawnSync('git', args, {
    cwd: root, encoding: 'utf8', input: opts.input, env: opts.env ?? process.env,
    maxBuffer: 256 * 1024 * 1024, timeout: 20_000, windowsHide: true,
  });
  return r.status === 0 ? r.stdout : null;
}

/**
 * Commits the map folder's working tree (tracked changes, plus untracked files git does not ignore and that are
 * at most MAX_FILE_BYTES) into a commit kept under `refs/changeflow/runs/<id>`. Uses a private index, so the
 * person's branch, index and stash are never touched. Null outside a git repository.
 */
export function snapshotCode(root: string, id: string): { ref: string; commit: string } | null {
  if (git(root, ['rev-parse', '--show-toplevel']) === null) return null;
  const head = git(root, ['rev-parse', '--verify', '-q', 'HEAD'])?.trim() || null;
  const index = join(tmpdir(), `changeflow-index-${process.pid}-${randomBytes(4).toString('hex')}`);
  const env = {
    ...process.env, GIT_INDEX_FILE: index,
    GIT_AUTHOR_NAME: 'Changeflow', GIT_AUTHOR_EMAIL: 'changeflow@localhost',
    GIT_COMMITTER_NAME: 'Changeflow', GIT_COMMITTER_EMAIL: 'changeflow@localhost',
  };
  try {
    if (git(root, head ? ['read-tree', head] : ['read-tree', '--empty'], { env }) === null) return null;
    if (git(root, ['add', '-u', '--', '.'], { env }) === null) return null;
    const others = (git(root, ['ls-files', '--others', '--exclude-standard', '-z', '--', '.']) ?? '').split('\0').filter(Boolean);
    const small = others.filter((p) => { try { return statSync(join(root, p)).size <= MAX_FILE_BYTES; } catch { return false; } });
    if (small.length > 0 && git(root, ['add', '--pathspec-from-file=-', '--pathspec-file-nul', '--'], { env, input: small.join('\0') }) === null) return null;
    const tree = git(root, ['write-tree'], { env })?.trim();
    if (!tree) return null;
    const commit = git(root, ['commit-tree', tree, ...(head ? ['-p', head] : []), '-m', `changeflow run ${id}`], { env })?.trim();
    if (!commit) return null;
    const ref = `${SNAPSHOT_REF_PREFIX}${id}`;
    if (git(root, ['update-ref', ref, commit]) === null) return null;
    return { ref, commit };
  } finally {
    rmSync(index, { force: true });
  }
}

/** Files under the map folder that differ between two commits, relative to the folder. */
function changedBetween(root: string, from: string, to: string): string[] | null {
  const out = git(root, ['diff', '--relative', '--name-only', '--no-renames', '-z', from, to]);
  return out === null ? null : out.split('\0').filter(Boolean).map(toPosix).sort();
}

// ---- recording ----

export interface RecordOptions {
  command: string; session?: string; turn?: number; prompt?: string; cwd?: string; note?: string; now?: Date;
}

/** Records a card for a run that is starting now, with its code snapshot and what changed since the last run. */
export function recordRun(root: string, map: CodeMap, o: RecordOptions): RunCard {
  const now = o.now ?? new Date();
  const id = newId(now);
  const snap = snapshotCode(root, id);
  const previous = [...loadRuns(root)].reverse().find((c) => c.commit !== null && git(root, ['cat-file', '-e', `${c.commit}^{commit}`]) !== null) ?? null;
  let changed: string[] = [];
  if (snap) {
    const head = git(root, ['rev-parse', '--verify', '-q', 'HEAD'])?.trim() || null;
    const from = previous?.commit ?? (head ? `${head}` : EMPTY_TREE);
    changed = (changedBetween(root, from, snap.commit) ?? []).filter((p) => !p.startsWith('.codemap/'));
  }
  const chains = boxChains(map, changed);
  const boxes = [...new Set(changed.map((p) => chains[p]?.[0]).filter((x): x is string => x !== undefined))].sort();
  const cwd = o.cwd ? toPosix(relative(root, resolve(root, o.cwd))) : '';
  const card: RunCard = {
    v: 1, id, at: now.toISOString(),
    session: o.session ?? '', turn: o.turn ?? 0, prompt: (o.prompt ?? '').slice(0, 2000),
    command: o.command.trim().slice(0, MAX_COMMAND_CHARS), cwd: cwd.startsWith('..') ? '' : cwd,
    snapshot: snap?.ref ?? null, commit: snap?.commit ?? null, base: snap ? previous?.id ?? null : null,
    changed, boxes, note: (o.note ?? '').slice(0, MAX_NOTE_CHARS), result: { status: 'pending' },
  };
  saveRun(root, card);
  return card;
}

// ---- results ----

/** Numeric values of a metrics file: a JSON object (nested keys joined with dots), or the last JSON line of a .jsonl file. */
export function readMetrics(text: string, path: string): Record<string, number> | null {
  let obj: unknown = null;
  if (path.toLowerCase().endsWith('.jsonl')) {
    const lines = text.split(/\r?\n/).filter((l) => l.trim() !== '');
    for (let i = lines.length - 1; i >= 0 && obj === null; i--) { try { obj = JSON.parse(lines[i]); } catch { /* earlier line */ } }
  } else {
    try { obj = JSON.parse(text); } catch { return null; }
  }
  if (!isObj(obj)) return null;
  const out: Record<string, number> = {};
  const walk = (o: Record<string, unknown>, prefix: string, depth: number): void => {
    for (const [k, v] of Object.entries(o)) {
      if (Object.keys(out).length >= MAX_METRICS) return;
      const key = prefix ? `${prefix}.${k}` : k;
      if (typeof v === 'number' && Number.isFinite(v)) out[key] = v;
      else if (isObj(v) && depth < 3) walk(v, key, depth + 1);
    }
  };
  walk(obj, '', 0);
  return Object.keys(out).length > 0 ? out : null;
}

/** Files under `root` matching the result globs, with their modification times. Skips .git, .codemap and node_modules. */
export function findResultFiles(root: string, globs: string[]): Array<{ path: string; mtime: number }> {
  const found = new Map<string, number>();
  let budget = MAX_WALK_ENTRIES;
  for (const glob of globs) {
    const match = picomatch(glob, { dot: true, posixSlashes: true });
    const base = toPosix(picomatch.scan(glob).base ?? '');
    const walk = (rel: string): void => {
      let entries;
      try { entries = readdirSync(join(root, rel), { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        if (--budget <= 0) return;
        if (e.name === '.git' || e.name === '.codemap' || e.name === 'node_modules') continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(r);
        else if (e.isFile() && match(r) && !found.has(r)) {
          try { found.set(r, statSync(join(root, r)).mtimeMs); } catch { /* gone */ }
        }
      }
    };
    walk(base);
  }
  return [...found].map(([path, mtime]) => ({ path, mtime })).sort((a, b) => a.mtime - b.mtime || (a.path < b.path ? -1 : 1));
}

/** The folder part of a path, for matching it against a run's command (`--out outputs/run7` writes outputs/run7/metrics.json). */
const folderOf = (p: string): string => p.slice(0, Math.max(0, p.lastIndexOf('/')));

/**
 * Attaches results that have landed to pending runs. A results file counts for a run when it was written after the
 * run started; when several runs are waiting, the one whose command names the file's folder wins, else the
 * earliest. A file already attached is attached again only after it is rewritten. Returns the updated cards' ids.
 */
export function syncRunResults(root: string, s: ExperimentSettings): string[] {
  const cards = loadRuns(root);
  const pending = cards.filter((c) => c.result.status === 'pending');
  if (pending.length === 0 || s.results.length === 0) return [];
  const claimed = new Set(cards.flatMap((c) => (c.result.status === 'done' ? [`${c.result.source}\0${c.result.sourceMtime}`] : [])));
  const updated: string[] = [];
  for (const f of findResultFiles(root, s.results)) {
    if (claimed.has(`${f.path}\0${f.mtime}`)) continue;
    const waiting = pending.filter((c) => c.result.status === 'pending' && Date.parse(c.at) <= f.mtime);
    if (waiting.length === 0) continue;
    const dir = folderOf(f.path);
    const named = dir ? waiting.filter((c) => c.command.includes(dir) || (c.cwd && c.command.includes(relative(c.cwd, dir).replace(/\\/g, '/')))) : [];
    const card = (named.length > 0 ? named : waiting)[0];
    let metrics: Record<string, number> | null = null;
    try { metrics = readMetrics(readFileSync(join(root, f.path), 'utf8'), f.path); } catch { metrics = null; }
    if (!metrics) continue;
    card.result = { status: 'done', at: new Date(f.mtime).toISOString(), source: f.path, sourceMtime: f.mtime, metrics };
    claimed.add(`${f.path}\0${f.mtime}`);
    saveRun(root, card);
    updated.push(card.id);
  }
  return updated;
}

/** Each metric of a run, with its change from the latest earlier finished run that has the same metric. */
export function runMetrics(cards: RunCard[], id: string): MetricView[] {
  const i = cards.findIndex((c) => c.id === id);
  const card = cards[i];
  if (!card || card.result.status !== 'done') return [];
  return Object.entries(card.result.metrics).map(([name, value]) => {
    for (let j = i - 1; j >= 0; j--) {
      const r = cards[j].result;
      if (r.status === 'done' && name in r.metrics) return { name, value, delta: value - r.metrics[name] };
    }
    return { name, value, delta: null };
  });
}
