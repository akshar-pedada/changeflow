import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  MAX_NOTE_CHARS, addNote, assignFiles, buildThread, boxFingerprints, buildIndex, buildView, deleteBox, describeRule, detectLang, findRun,
  guardUserFields, isTestFile, loadMap, loadRuns, mergeFingerprints, outdatedBoxes, parseExperimentSettings, parseProposal,
  parseProtectSettings, patternMatcher, protectedHits, readMetrics, recordRun, runMetrics, saveBox, saveRun, summarize,
  syncRunResults, toPosix, validateProposal,
} from '@changeflow/core';
import type { Box, CodeMap, Fingerprints, ProposalIssue, RunCard, StructureIndex } from '@changeflow/core';
import { findRoot, gitTopLevel } from './root.js';

export interface CliResult { code: number; out: string; err: string; }

const USAGE = [
  'usage: changeflow <command> [args]',
  '  init [<folder>] [--local] create the .codemap layout (in <folder> to map one project of a monorepo;',
  '                            --local keeps the map out of git through .git/info/exclude)',
  '  summary                   print the code structure and the current map',
  '  export                    write .codemap/.local/proposal.json from the current map',
  '  apply [--by-user]         validate and save .codemap/.local/proposal.json',
  '        [--remove <id>|<from>:<to>[,...]]  with --by-user: let a box or edge the person removed stay removed',
  '  status [--json]           map problems, regrouping needs, unsorted files, outdated boxes',
  '  owners [--json] <path>... print the box that owns each path',
  '  protected [--json] <path>...  print the protected rule each path breaks, if any',
  '  record-run --command=<cmd> [--prompt=<p>] [--session=<s>] [--turn=<n>] [--cwd=<dir>] [--note=<text>] [--json]',
  '                            save an experiment card for a run starting now',
  '  runs [--json] [--limit <n>]  list experiment cards, newest first, after attaching results that landed',
  '  run-result <id|last> [--file <path>] [--set <name>=<value>]... [--note <text>] [--failed]',
  '                            attach results or a note to a run, or mark it failed',
  '  sync-runs                 attach results that landed to waiting runs',
  '  thread [--json] [--limit <n>]  your thread of work: turns, runs and notes, newest first, by session',
  '  note <text>...            add a note to your thread',
].join('\n');

class Fail extends Error {}

/** Boxes and edges the person asked to remove (apply --by-user --remove). */
interface Removals { boxes: string[]; edges: Array<[string, string]>; }
/** The flags each command accepts; any other flag is a usage error. */
const FLAGS: Record<string, string[]> = {
  init: ['--local'], summary: [], export: [], apply: ['--by-user', '--remove'], status: ['--json'], owners: ['--json'],
  protected: ['--json'],
  'record-run': ['--command', '--prompt', '--session', '--turn', '--cwd', '--note', '--json'],
  runs: ['--json', '--limit'],
  'run-result': ['--file', '--set', '--note', '--failed'],
  'sync-runs': [],
  thread: ['--json', '--limit'],
  note: [],
};
/** Commands that take plain arguments: init at most one folder, the others any number of paths. */
const TAKES_ARGS = new Set(['init', 'owners', 'protected', 'run-result', 'note']);
const VALUE_FLAGS = new Set(['--remove', '--command', '--prompt', '--session', '--turn', '--cwd', '--note', '--limit', '--file', '--set']);
const usage = (message: string): Fail => new Fail(`error: ${message}\n${USAGE}`);

/** Strict argument parsing: an unknown flag, a missing flag value or a stray argument fails before anything runs. */
function parseArgs(cmd: string, rest: string[]): { flags: Set<string>; values: Record<string, string[]>; args: string[] } {
  const flags = new Set<string>();
  const values: Record<string, string[]> = {};
  const args: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (!a.startsWith('--')) {
      if (!TAKES_ARGS.has(cmd)) throw usage(`"${cmd}" takes no argument "${a}"`);
      if (cmd === 'init' && args.length > 0) throw usage('"init" takes at most one folder');
      if (cmd === 'run-result' && args.length > 0) throw usage('"run-result" takes one run id');
      args.push(a);
      continue;
    }
    const eq = a.indexOf('=');
    const name = eq < 0 ? a : a.slice(0, eq);
    if (!FLAGS[cmd].includes(name)) throw usage(`unknown flag "${a}" for "${cmd}"`);
    if (VALUE_FLAGS.has(name)) {
      const v = eq < 0 ? rest[++i] : a.slice(eq + 1);
      if (v === undefined || (eq < 0 && v.startsWith('--'))) throw usage(`${name} needs a value`);
      (values[name] ??= []).push(v);
    } else {
      if (eq >= 0) throw usage(`${name} takes no value`);
      flags.add(name);
    }
  }
  return { flags, values, args };
}

/**
 * `--remove` values: repeatable, comma lists allowed. `<from>:<to>` names an edge (`<from>-><to>` is still
 * accepted, but `>` is a shell redirect unless quoted); anything else is a box id.
 */
function parseRemovals(raw: string[]): Removals {
  const out: Removals = { boxes: [], edges: [] };
  for (const item of raw.flatMap(v => v.split(',')).map(v => v.trim())) {
    if (item === '') throw usage('--remove needs a box id or an edge <from>:<to>');
    const sep = item.includes('->') ? '->' : item.includes(':') ? ':' : null;
    if (sep === null) { if (!out.boxes.includes(item)) out.boxes.push(item); continue; }
    const at = item.indexOf(sep);
    const from = item.slice(0, at).trim();
    const to = item.slice(at + sep.length).trim();
    if (!from || !to || to.includes('->') || to.includes(':')) throw usage(`--remove "${item}" is not an edge of the form <from>:<to>`);
    if (!out.edges.some(([f, t]) => f === from && t === to)) out.edges.push([from, to]);
  }
  return out;
}
const hasEdge = (map: CodeMap, from: string, to: string): boolean =>
  (map.boxes[from]?.inferredEdges ?? []).some(e => e.to === to);

const cmp = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const json = (v: unknown): string => JSON.stringify(v, null, 2) + '\n';
const PROPOSAL_REL = '.codemap/.local/proposal.json';
const local = (root: string, name: string): string => join(root, '.codemap', '.local', name);
/** Every command that writes under .codemap/ calls this first, so .local/ is never committed. */
function ensureGitignore(root: string): void {
  const dir = join(root, '.codemap');
  mkdirSync(dir, { recursive: true });
  if (!existsSync(join(dir, '.gitignore'))) writeFileSync(join(dir, '.gitignore'), '.local/\n', 'utf8');
}
const writeLocal = (root: string, name: string, text: string): void => {
  ensureGitignore(root);
  mkdirSync(join(root, '.codemap', '.local'), { recursive: true });
  writeFileSync(local(root, name), text, 'utf8');
};
const readJsonFile = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
const sortedBoxes = (map: CodeMap): Box[] => Object.values(map.boxes).sort((a, b) => cmp(a.id, b.id));

function init(root: string, local: boolean): string {
  const dir = join(root, '.codemap');
  ensureGitignore(root);
  mkdirSync(join(dir, 'boxes'), { recursive: true });
  if (!existsSync(join(dir, 'settings.json'))) writeFileSync(join(dir, 'settings.json'), json({ refreshDescriptionsAfterTurn: false }), 'utf8');
  return `${root}\n${local ? excludeFromGit(root) : ''}`;
}

/**
 * Keeps the map out of git for this clone only: lists the map folder in `.git/info/exclude`, which is never
 * committed, so nothing changes for anyone else in a shared repo.
 */
function excludeFromGit(root: string): string {
  const gitOut = (args: string[]): string | null => {
    try { return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { return null; }
  };
  const exclude = gitOut(['rev-parse', '--git-path', 'info/exclude']);
  const prefix = gitOut(['rev-parse', '--show-prefix']);
  if (exclude === null || prefix === null) return 'Not a git repository: nothing to keep out of git.\n';
  const file = resolve(root, exclude);
  const line = `/${toPosix(prefix)}.codemap/`;
  let text = '';
  try { text = readFileSync(file, 'utf8'); } catch { /* no exclude file yet */ }
  if (!text.split(/\r?\n/).some((l) => l.trim() === line)) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${text}${text === '' || text.endsWith('\n') ? '' : '\n'}${line}\n`, 'utf8');
  }
  return `Kept out of git: ${line} is listed in .git/info/exclude (this clone only).\n`;
}

async function summary(root: string): Promise<string> {
  const index = await buildIndex(root);
  let out = summarize(index).replace(/\n+$/, '') + '\n';
  const { map } = await loadMap(root);
  const boxes = sortedBoxes(map);
  if (boxes.length > 0) {
    const assignment = assignFiles(map, index);
    const counts = boxFingerprints(map, index, assignment);
    out += '\n## Current map\n';
    for (const b of boxes) {
      const n = Object.keys(counts[b.id] ?? {}).length;
      out += `${b.id} (${b.kind}, parent ${b.parent ?? 'none'}) "${b.name.value}" [name:${b.name.setBy}] — ${n} files\n`;
    }
  }
  return out;
}

async function exportMap(root: string): Promise<string> {
  const { map } = await loadMap(root);
  const boxes = sortedBoxes(map);
  writeLocal(root, 'proposal.json', json({ boxes }));
  return `${PROPOSAL_REL}\n`;
}

const fmtIssue = (i: ProposalIssue): string => `${i.level}${i.boxId ? ` [${i.boxId}]` : ''}: ${i.message}`;

async function apply(root: string, byUser: boolean, remove: Removals): Promise<string> {
  const proposalPath = local(root, 'proposal.json');
  if (!existsSync(proposalPath)) throw new Fail(`error: no proposal at ${PROPOSAL_REL}; run "changeflow export" first`);
  ensureGitignore(root);
  const boxesDir = join(root, '.codemap', 'boxes');
  const hasBoxFiles = existsSync(boxesDir) && readdirSync(boxesDir).some(n => n.endsWith('.json'));
  const current = await loadMap(root);
  if (hasBoxFiles && current.problems.length > 0) {
    throw new Fail(`error: the current map has problems, nothing was saved\n${current.problems.map(p => `  ${p.file}: ${p.message}`).join('\n')}\nFix or delete the affected box file(s) in .codemap/boxes/, then run apply again.`);
  }
  for (const id of remove.boxes) {
    if (!current.map.boxes[id]) throw new Fail(`error: --remove ${id}: there is no box "${id}" in the current map, nothing was saved`);
  }
  for (const [from, to] of remove.edges) {
    if (!hasEdge(current.map, from, to)) throw new Fail(`error: --remove ${from}:${to}: there is no edge ${from} -> ${to} in the current map, nothing was saved`);
  }
  let raw: unknown;
  try { raw = readJsonFile(proposalPath); } catch (e) {
    throw new Fail(`error: proposal.json is not valid JSON: ${(e as Error).message}`);
  }
  const index = await buildIndex(root);
  const parsed = parseProposal(raw);
  const first = validateProposal(parsed.map, index);
  const errors = [...parsed.issues, ...first.issues].filter(i => i.level === 'error');
  if (errors.length > 0) {
    throw new Fail(`error: proposal rejected, nothing was saved\n${[...parsed.issues, ...first.issues].map(fmtIssue).join('\n')}`);
  }
  // --remove only lets a removal stand; the removal itself is made in the proposal.
  for (const id of remove.boxes) {
    if (parsed.map.boxes[id]) throw new Fail(`error: --remove ${id}: the proposal still has box "${id}"; delete it from ${PROPOSAL_REL} too, nothing was saved`);
  }
  for (const [from, to] of remove.edges) {
    if (hasEdge(parsed.map, from, to)) throw new Fail(`error: --remove ${from}:${to}: the proposal still has that edge; delete it from ${PROPOSAL_REL} too, nothing was saved`);
  }

  // --by-user still runs the guard: a user-set value may only change to another user-set value,
  // and a dropped box holding user-set values comes back unless --remove names it.
  const guarded = guardUserFields(current.map, parsed.map, { allowUserChanges: byUser, remove });
  const result = guarded.map;
  const restored = guarded.restored;
  const final = validateProposal(result, index);
  const warnings: string[] = [];
  for (const i of final.issues) if (i.level === 'error') warnings.push(`warning${i.boxId ? ` [${i.boxId}]` : ''}: ${i.message}`);
  for (const i of final.issues) if (i.level === 'warning') warnings.push(fmtIssue(i));

  const boxes = sortedBoxes(result);
  const keep = new Set(boxes.map(b => b.id));
  for (const b of boxes) await saveBox(root, b);
  const dir = join(root, '.codemap', 'boxes');
  const removed: string[] = [];
  for (const name of existsSync(dir) ? readdirSync(dir).sort() : []) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -'.json'.length);
    if (keep.has(id)) continue;
    try { await deleteBox(root, id); removed.push(id); } catch { /* not a box file name */ }
  }
  // Keep each box's earlier fingerprints so outdated markers survive, unless the box is new or its description was rewritten.
  let previous: Fingerprints = {};
  try {
    const raw = readJsonFile(local(root, 'fingerprints.json'));
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) previous = raw as Fingerprints;
  } catch { /* none yet, or unreadable: recompute every box */ }
  const assignment = assignFiles(result, index);
  const fresh = boxFingerprints(result, index, assignment);
  writeLocal(root, 'fingerprints.json', json(mergeFingerprints(previous, fresh, current.map, result)));
  rmSync(proposalPath, { force: true });
  rmSync(local(root, 'snapshot.json'), { force: true });

  const areas = boxes.filter(b => b.kind === 'area').length;
  const modules = boxes.filter(b => b.kind === 'module').length;
  const c = final.coverage;
  let out = `Saved ${boxes.length} boxes (${areas} areas, ${modules} modules). Coverage: ${c.assigned} of ${c.sourceFiles} source files (${c.unsorted} unsorted).\n`;
  for (const r of restored) out += `restored: ${r}\n`;
  const sourcePaths = Object.keys(index.files).filter(p => !index.files[p].isTest).sort();
  for (const id of removed) {
    const userFiles = remove.boxes.includes(id) ? (current.map.boxes[id]?.files ?? []).filter(x => x.setBy === 'user') : [];
    if (userFiles.length === 0) { out += `removed: ${id}\n`; continue; }
    // Where the removed box's user-set files land in the saved map.
    const dest = new Map<string, string>();
    for (const x of userFiles) {
      const m = patternMatcher(x.pattern);
      const hits = sourcePaths.filter(p => p === x.pattern || m(p));
      if (hits.length === 0) dest.set(x.pattern, 'no matching files');
      for (const p of hits) dest.set(p, assignment.byFile[p] ?? 'unsorted');
    }
    out += `removed: ${id} (its user-set files now go to: ${[...dest].map(([p, to]) => `${p} -> ${to}`).join(', ')})\n`;
  }
  for (const [from, to] of remove.edges) out += `removed: edge ${from} -> ${to}\n`;
  for (const w of warnings) out += `${w}\n`;
  return out;
}

async function status(root: string, asJson: boolean): Promise<string> {
  const index = await buildIndex(root);
  const { map, problems } = await loadMap(root);
  const assignment = assignFiles(map, index);

  const needsRegrouping: string[] = [];
  for (const id of Object.keys(map.boxes).sort()) {
    for (const n of buildView(map, index, assignment, id).nodes) {
      if (n.kind === 'box' && n.flags.includes('needs-regrouping') && !needsRegrouping.includes(n.id)) needsRegrouping.push(n.id);
    }
  }
  needsRegrouping.sort();

  const unsorted: Record<string, { count: number; first: string[] }> = {};
  for (const area of Object.keys(assignment.unsorted).sort()) {
    const files = assignment.unsorted[area];
    if (files.length > 0) unsorted[area] = { count: files.length, first: [...files].sort().slice(0, 5) };
  }

  let outdated: string[] = [];
  const fpPath = local(root, 'fingerprints.json');
  if (existsSync(fpPath)) {
    try { outdated = outdatedBoxes(readJsonFile(fpPath) as Fingerprints, boxFingerprints(map, index, assignment)); } catch { outdated = []; }
  }
  const coverage = validateProposal(map, index).coverage;
  const report = { problems, needsRegrouping, unsorted, outdated, coverage };
  if (asJson) return json(report);

  let out = '';
  out += problems.length ? `Map problems:\n${problems.map(p => `  ${p.file}: ${p.message}`).join('\n')}\n` : 'Map problems: none\n';
  out += needsRegrouping.length ? `Needs regrouping: ${needsRegrouping.join(', ')}\n` : 'Needs regrouping: none\n';
  const areas = Object.keys(unsorted);
  if (areas.length) {
    out += 'Unsorted files:\n';
    for (const a of areas) out += `  ${a}: ${unsorted[a].count} (${unsorted[a].first.join(', ')}${unsorted[a].count > 5 ? ', ...' : ''})\n`;
  } else out += 'Unsorted files: none\n';
  out += outdated.length ? `Outdated boxes: ${outdated.join(', ')}\n` : 'Outdated boxes: none\n';
  out += `Coverage: ${coverage.assigned} of ${coverage.sourceFiles} source files (${coverage.unsorted} unsorted).\n`;
  return out;
}

const normPaths = (root: string, paths: string[]): string[] => paths.map((p) => {
  const rel = isAbsolute(p) ? relative(root, p) : p;
  return toPosix(rel).replace(/^(\.\/)+/, '');
});

async function owners(root: string, paths: string[], asJson: boolean): Promise<string> {
  const norm = normPaths(root, paths);
  const files: StructureIndex['files'] = {};
  for (const p of norm) {
    files[p] = {
      path: p, lang: detectLang(p) ?? 'ts', isTest: isTestFile(p), parseError: false,
      symbols: [], imports: [], routes: [], routers: [], includes: [], httpCalls: [], contentHash: '',
    };
  }
  const { map } = await loadMap(root);
  const byFile = assignFiles(map, { root, files, edges: [] }).byFile;
  const result: Record<string, string | null> = {};
  for (const p of norm) result[p] = byFile[p] ?? null;
  if (asJson) return json(result);
  return Object.entries(result).map(([p, id]) => `${p}\t${id ?? '-'}`).join('\n') + '\n';
}

function readSettings(root: string): unknown {
  try { return readJsonFile(join(root, '.codemap', 'settings.json')); } catch { return {}; }
}

/** The protected rule each path breaks. JSON: { mode, hits: { path: description } } for the hook. */
async function protectedCmd(root: string, paths: string[], asJson: boolean): Promise<string> {
  const settings = parseProtectSettings(readSettings(root));
  const { map } = await loadMap(root);
  const hits = protectedHits(map, settings.rules, normPaths(root, paths));
  if (asJson) {
    const out: Record<string, string> = {};
    for (const h of hits) out[h.path] = describeRule(h.rule);
    return json({ mode: settings.mode, hits: out });
  }
  if (hits.length === 0) return 'No protected paths.\n';
  return hits.map((h) => `${h.path}\t${describeRule(h.rule)}`).join('\n') + '\n';
}

// ---- experiment cards ----

const one = (values: Record<string, string[]>, flag: string): string | undefined => values[flag]?.[values[flag].length - 1];
const fmtNum = (n: number): string => (Math.abs(n) >= 1000 || n === Math.trunc(n) ? String(n) : n.toPrecision(4).replace(/\.?0+$/, ''));
const fmtDelta = (d: number | null): string => (d === null || d === 0 ? '' : ` (${d > 0 ? '+' : ''}${fmtNum(d)})`);

function recordRunCmd(root: string, values: Record<string, string[]>, asJson: boolean): Promise<string> {
  const command = one(values, '--command');
  if (!command || command.trim() === '') throw usage('record-run needs --command');
  const turn = Number(one(values, '--turn') ?? 0);
  return loadMap(root).then(({ map }) => {
    const card = recordRun(root, map, {
      command, prompt: one(values, '--prompt'), session: one(values, '--session'),
      turn: Number.isInteger(turn) && turn >= 0 ? turn : 0, cwd: one(values, '--cwd'), note: one(values, '--note'),
    });
    return asJson ? json(card) : `Recorded run ${card.id} (${card.changed.length} files changed since ${card.base ? `run ${card.base}` : 'the last commit'}).\n`;
  });
}

function runLines(map: CodeMap, cards: RunCard[], c: RunCard): string {
  const label = (id: string): string => map.boxes[id]?.name.value ?? id;
  const lines = [`${c.id}  ${c.at.slice(0, 16).replace('T', ' ')}  ${c.command}`];
  if (c.prompt) lines.push(`  why: ${c.prompt.split('\n')[0].slice(0, 200)}`);
  if (c.note) lines.push(`  note: ${c.note}`);
  const since = c.base ? `since run ${c.base}` : 'since the last commit';
  lines.push(c.changed.length === 0 ? `  changed: nothing ${since}`
    : `  changed ${since}: ${c.boxes.length ? c.boxes.map(label).join(', ') : 'unsorted files'} (${c.changed.length} files: ${c.changed.slice(0, 6).join(', ')}${c.changed.length > 6 ? ', ...' : ''})`);
  if (c.result.status === 'pending') lines.push('  result: waiting');
  else if (c.result.status === 'failed') lines.push('  result: failed');
  else lines.push(`  result (${c.result.source}): ${runMetrics(cards, c.id).map((m) => `${m.name} ${fmtNum(m.value)}${fmtDelta(m.delta)}`).join(', ')}`);
  if (c.snapshot) lines.push(`  code: ${c.snapshot}`);
  return lines.join('\n');
}

async function runsCmd(root: string, values: Record<string, string[]>, asJson: boolean): Promise<string> {
  syncRunResults(root, parseExperimentSettings(readSettings(root)));
  const cards = loadRuns(root);
  const raw = one(values, '--limit');
  const limit = raw === undefined ? 10 : Number(raw);
  if (!Number.isInteger(limit) || limit < 1) throw usage('--limit needs a whole number of at least 1');
  const shown = cards.slice(-limit).reverse();
  if (asJson) return json(shown.map((c) => ({ ...c, metrics: runMetrics(cards, c.id) })));
  if (shown.length === 0) return 'No runs recorded yet.\n';
  const { map } = await loadMap(root);
  return shown.map((c) => runLines(map, cards, c)).join('\n\n') + '\n';
}

function runResultCmd(root: string, ref: string | undefined, values: Record<string, string[]>, flags: Set<string>): string {
  if (!ref) throw usage('run-result needs a run id or "last"');
  const cards = loadRuns(root);
  const card = findRun(cards, ref);
  if (!card) throw new Fail(`error: run-result: no run "${ref}"; see "changeflow runs"`);
  const file = one(values, '--file');
  const sets = values['--set'] ?? [];
  const note = one(values, '--note');
  if (!file && sets.length === 0 && note === undefined && !flags.has('--failed')) throw usage('run-result needs --file, --set, --note or --failed');
  if (flags.has('--failed') && (file || sets.length > 0)) throw usage('--failed cannot be combined with --file or --set');
  const now = new Date().toISOString();
  if (file || sets.length > 0) {
    const metrics: Record<string, number> = {};
    let source = 'set by hand';
    let sourceMtime = 0;
    if (file) {
      const rel = toPosix(isAbsolute(file) ? relative(root, file) : file);
      let text: string;
      try { text = readFileSync(join(root, rel), 'utf8'); sourceMtime = statSync(join(root, rel)).mtimeMs; } catch {
        throw new Fail(`error: run-result: cannot read "${file}"`);
      }
      const read = readMetrics(text, rel);
      if (!read) throw new Fail(`error: run-result: "${file}" has no numeric metrics (a JSON object, or JSON lines)`);
      Object.assign(metrics, read);
      source = rel;
    }
    for (const kv of sets) {
      const at = kv.indexOf('=');
      const name = at > 0 ? kv.slice(0, at).trim() : '';
      const value = Number(kv.slice(at + 1));
      if (!name || at < 0 || kv.slice(at + 1).trim() === '' || !Number.isFinite(value)) throw usage(`--set "${kv}" is not <name>=<number>`);
      metrics[name] = value;
    }
    card.result = { status: 'done', at: now, source, sourceMtime, metrics };
  }
  if (flags.has('--failed')) card.result = { status: 'failed', at: now };
  if (note !== undefined) card.note = note.slice(0, MAX_NOTE_CHARS);
  saveRun(root, card);
  return `Updated run ${card.id}.\n`;
}

// ---- the thread ----

const stamp = (iso: string): string => iso.slice(0, 16).replace('T', ' ');
const firstLine = (t: string, n: number): string => {
  const l = t.split('\n').map((x) => x.trim()).find((x) => x !== '') ?? '';
  return l.length > n ? `${l.slice(0, n - 1)}…` : l;
};

async function threadCmd(root: string, values: Record<string, string[]>, asJson: boolean): Promise<string> {
  syncRunResults(root, parseExperimentSettings(readSettings(root)));
  const raw = one(values, '--limit');
  const limit = raw === undefined ? 30 : Number(raw);
  if (!Number.isInteger(limit) || limit < 1) throw usage('--limit needs a whole number of at least 1');
  const { map } = await loadMap(root);
  const items = buildThread(root, map).slice(-limit).reverse();
  if (asJson) return json(items);
  if (items.length === 0) return 'Your thread is empty. Turns, runs and notes are added as you work.\n';
  const label = (id: string): string => map.boxes[id]?.name.value ?? id;
  const out: string[] = [];
  let session: string | null = null;
  for (const it of items) {
    if (it.session !== session) {
      session = it.session;
      out.push(`${out.length ? '\n' : ''}Session ${session ? session.slice(0, 8) : '(outside a session)'}`);
    }
    if (it.kind === 'note') { out.push(`  ${stamp(it.at)}  note: ${it.text}`); continue; }
    if (it.kind === 'run') {
      const c = it.card;
      const result = c.result.status === 'pending' ? 'waiting for results' : c.result.status === 'failed' ? 'failed'
        : it.metrics.map((m) => `${m.name} ${fmtNum(m.value)}${fmtDelta(m.delta)}`).join(', ');
      out.push(`  ${stamp(c.at)}  run ${c.id}: ${firstLine(c.command, 100)} -> ${result}${c.note ? ` (note: ${c.note})` : ''}`);
      continue;
    }
    const did = it.boxes.length ? `changed ${it.boxes.map(label).join(', ')} (${it.files.length} files)`
      : it.files.length ? `changed ${it.files.length} unsorted files` : it.ranShell ? 'ran commands' : 'no code changes';
    out.push(`  ${stamp(it.at)}  turn ${it.turn}: "${firstLine(it.prompt, 120)}" -> ${did}${it.runs.length ? `; launched run ${it.runs.join(', ')}` : ''}`);
    if (it.message) out.push(`      AI: ${firstLine(it.message, 160)}`);
  }
  return out.join('\n') + '\n';
}

/** The folder `init` maps: the git top level, or the folder given (relative to where the command runs). */
function initRoot(cwd: string, folder: string | undefined): string {
  if (folder === undefined) return gitTopLevel(cwd);
  const dir = resolve(cwd, folder);
  let isDir = false;
  try { isDir = statSync(dir).isDirectory(); } catch { /* missing */ }
  if (!isDir) throw new Fail(`error: init: "${folder}" is not a folder`);
  return dir;
}

export async function run(argv: string[], cwd: string): Promise<CliResult> {
  const [cmd, ...rest] = argv;
  try {
    if (!cmd || !Object.hasOwn(FLAGS, cmd)) return { code: 1, out: '', err: USAGE + '\n' };
    const { flags, values, args } = parseArgs(cmd, rest);
    const byUser = flags.has('--by-user');
    const remove = parseRemovals(values['--remove'] ?? []);
    if (!byUser && (remove.boxes.length > 0 || remove.edges.length > 0)) throw usage('--remove needs --by-user');
    const root = cmd === 'init' ? initRoot(resolve(cwd), args[0]) : findRoot(resolve(cwd));
    const asJson = flags.has('--json');
    let out: string;
    switch (cmd) {
      case 'init': out = init(root, flags.has('--local')); break;
      case 'summary': out = await summary(root); break;
      case 'export': out = await exportMap(root); break;
      case 'apply': out = await apply(root, byUser, remove); break;
      case 'status': out = await status(root, asJson); break;
      case 'protected': out = await protectedCmd(root, args, asJson); break;
      case 'record-run': out = await recordRunCmd(root, values, asJson); break;
      case 'runs': out = await runsCmd(root, values, asJson); break;
      case 'run-result': out = runResultCmd(root, args[0], values, flags); break;
      case 'thread': out = await threadCmd(root, values, asJson); break;
      case 'note': {
        const text = args.join(' ').trim();
        if (text === '') throw usage('note needs some text');
        addNote(root, text);
        out = 'Noted.\n';
        break;
      }
      case 'sync-runs': {
        const ids = syncRunResults(root, parseExperimentSettings(readSettings(root)));
        out = ids.length ? `Results attached to: ${ids.join(', ')}\n` : 'No new results.\n';
        break;
      }
      default: out = await owners(root, args, asJson);
    }
    return { code: 0, out, err: '' };
  } catch (e) {
    const msg = e instanceof Fail ? e.message : `error: ${e instanceof Error ? e.message : String(e)}`;
    return { code: 1, out: '', err: msg + '\n' };
  }
}
