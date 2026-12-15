import { appendFileSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { JOURNAL_DIR, ensureLocalIgnored, loadRuns, runMetrics } from './experiments.js';
import type { MetricView, RunCard } from './experiments.js';
import { boxChains } from './protect.js';
import type { CodeMap } from './types.js';

/**
 * The thread: one person's lasting record of their work, across sessions. It joins three kinds of pieces in time order:
 *  - turns: what they asked the AI, what it said, and which files it edited (written by the hook when a turn ends);
 *  - runs: experiment cards (see experiments.ts), with their results;
 *  - notes: a line the person or the AI adds, such as "dead end: augmentation hurts".
 * Turns and notes are lines in `.codemap/.local/journal/thread.jsonl`; runs are their own card files. All of it sits
 * under .local/, so it is never committed and each person in a shared repo keeps their own. Unlike the panel's turn
 * highlights, nothing here is cleared by Keep.
 */

export const THREAD_FILE = `${JOURNAL_DIR}/thread.jsonl`;
export const MAX_THREAD_MESSAGE_CHARS = 600;
export const MAX_THREAD_NOTE_CHARS = 500;

export type ThreadEntry =
  | { v: 1; type: 'turn'; session: string; turn: number; at: string; endedAt: string; prompt: string; message: string; files: string[]; ranShell: boolean }
  | { v: 1; type: 'note'; at: string; session: string; text: string };

/** One piece of the thread, ready to show: turns carry the boxes they touched and the runs they launched. */
export type ThreadItem =
  | { kind: 'turn'; key: string; at: string; session: string; turn: number; prompt: string; message: string;
      files: string[]; boxes: string[]; ranShell: boolean; runs: string[] }
  | { kind: 'run'; key: string; at: string; session: string; card: RunCard; metrics: MetricView[] }
  | { kind: 'note'; key: string; at: string; session: string; text: string };

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

function parseEntry(raw: unknown): ThreadEntry | null {
  if (!isObj(raw) || raw.v !== 1 || typeof raw.at !== 'string') return null;
  if (raw.type === 'turn' && typeof raw.turn === 'number' && typeof raw.session === 'string') {
    return {
      v: 1, type: 'turn', session: raw.session, turn: raw.turn, at: raw.at, endedAt: str(raw.endedAt) || raw.at,
      prompt: str(raw.prompt), message: str(raw.message),
      files: Array.isArray(raw.files) ? raw.files.filter((x): x is string => typeof x === 'string') : [],
      ranShell: raw.ranShell === true,
    };
  }
  if (raw.type === 'note' && typeof raw.text === 'string' && raw.text.trim() !== '') {
    return { v: 1, type: 'note', at: raw.at, session: str(raw.session), text: raw.text };
  }
  return null;
}

/** Every readable thread line. A turn recorded twice (a follow-up stop) keeps its last line, with the files of both. */
export function loadThread(root: string): ThreadEntry[] {
  let text = '';
  try { text = readFileSync(join(root, ...THREAD_FILE.split('/')), 'utf8'); } catch { return []; }
  const out: ThreadEntry[] = [];
  const turns = new Map<string, number>();
  for (const line of text.split(/\r?\n/)) {
    if (line.trim() === '') continue;
    let e: ThreadEntry | null = null;
    try { e = parseEntry(JSON.parse(line)); } catch { e = null; }
    if (!e) continue;
    if (e.type === 'turn') {
      const k = `${e.session}\0${e.turn}`;
      const i = turns.get(k);
      if (i !== undefined) {
        const prev = out[i] as Extract<ThreadEntry, { type: 'turn' }>;
        out[i] = { ...e, at: prev.at, prompt: e.prompt || prev.prompt, files: [...new Set([...prev.files, ...e.files])].sort(),
          ranShell: prev.ranShell || e.ranShell };
        continue;
      }
      turns.set(k, out.length);
    }
    out.push(e);
  }
  return out;
}

export function appendThread(root: string, entry: ThreadEntry): void {
  ensureLocalIgnored(root);
  mkdirSync(join(root, ...JOURNAL_DIR.split('/')), { recursive: true });
  appendFileSync(join(root, ...THREAD_FILE.split('/')), JSON.stringify(entry) + '\n', 'utf8');
}

/** How recent the last turn must be for a note without a session to join that turn's session. */
const NOTE_JOINS_SESSION_MS = 12 * 60 * 60 * 1000;

/**
 * Adds a note. Without a session (a note from the command line), it joins the latest turn's session when that turn
 * ended in the last 12 hours, so a note made while working sits with the work it is about.
 */
export function addNote(root: string, text: string, session = '', now = new Date()): ThreadEntry {
  const t = text.trim().replace(/\s+/g, ' ').slice(0, MAX_THREAD_NOTE_CHARS);
  if (t === '') throw new Error('A note needs some text');
  let s = session;
  if (s === '') {
    const last = loadThread(root).filter((e): e is Extract<ThreadEntry, { type: 'turn' }> => e.type === 'turn')
      .sort((a, b) => (a.endedAt < b.endedAt ? -1 : 1)).pop();
    const age = last ? now.getTime() - Date.parse(last.endedAt) : Infinity;
    if (last && age >= 0 && age <= NOTE_JOINS_SESSION_MS) s = last.session;
  }
  const entry: ThreadEntry = { v: 1, type: 'note', at: now.toISOString(), session: s, text: t };
  appendThread(root, entry);
  return entry;
}

const byTime = <T extends { at: string; key: string }>(a: T, b: T): number =>
  (a.at < b.at ? -1 : a.at > b.at ? 1 : a.key < b.key ? -1 : a.key > b.key ? 1 : 0);

/**
 * The whole thread, oldest first. Boxes are worked out from the current map, so renames and regrouping show up
 * in old pieces too. A run is linked to the turn that launched it (same session and turn number).
 */
export function buildThread(root: string, map: CodeMap): ThreadItem[] {
  const entries = loadThread(root);
  const cards = loadRuns(root);
  const files = [...new Set(entries.flatMap((e) => (e.type === 'turn' ? e.files : [])))];
  const chains = boxChains(map, files);
  const items: ThreadItem[] = [];
  for (const e of entries) {
    if (e.type === 'note') { items.push({ kind: 'note', key: `note:${e.at}:${items.length}`, at: e.at, session: e.session, text: e.text }); continue; }
    const boxes = [...new Set(e.files.map((p) => chains[p]?.[0]).filter((x): x is string => x !== undefined))].sort();
    const runs = cards.filter((c) => c.session !== '' && c.session === e.session && c.turn === e.turn).map((c) => c.id);
    items.push({
      kind: 'turn', key: `turn:${e.session}:${e.turn}`, at: e.at, session: e.session, turn: e.turn,
      prompt: e.prompt, message: e.message, files: e.files, boxes, ranShell: e.ranShell, runs,
    });
  }
  for (const c of cards) items.push({ kind: 'run', key: `run:${c.id}`, at: c.at, session: c.session, card: c, metrics: runMetrics(cards, c.id) });
  return items.sort(byTime);
}
