import { ancestorsOf, assignFiles, patternMatcher } from './map/assign.js';
import { detectLang, isTestFile, toPosix } from './scan.js';
import type { CodeMap, StructureIndex } from './types.js';

/**
 * Protected areas: paths or boxes the AI must not change quietly, such as evaluation metrics, test splits or
 * benchmark data. They are listed in `.codemap/settings.json`:
 *
 *   "protected": ["eval/**", { "box": "metrics", "reason": "how results are scored" }],
 *   "onProtectedEdit": "ask"
 *
 * A string is a path or glob. An object names a `path` or a `box` (the box and everything inside it),
 * with an optional `reason` shown when the area is touched.
 */
export interface ProtectRule { path?: string; box?: string; reason: string; }
/** ask: the assistant asks the person before an edit; block: the edit is refused; warn: the edit goes ahead, with a warning after the turn. */
export type ProtectMode = 'ask' | 'block' | 'warn';
export interface ProtectSettings { rules: ProtectRule[]; mode: ProtectMode; }
export interface ProtectHit { path: string; rule: ProtectRule; }

const MODES: ProtectMode[] = ['ask', 'block', 'warn'];
const MAX_REASON_CHARS = 160;

const text = (x: unknown): string | null => (typeof x === 'string' && x.trim() !== '' ? x.trim() : null);

/** Reads the protected rules from a parsed settings.json; anything malformed is skipped, never fatal. */
export function parseProtectSettings(settings: unknown): ProtectSettings {
  const s = settings && typeof settings === 'object' && !Array.isArray(settings) ? settings as Record<string, unknown> : {};
  const rules: ProtectRule[] = [];
  for (const raw of Array.isArray(s.protected) ? s.protected : []) {
    const str = text(raw);
    if (str !== null) { rules.push({ path: toPosix(str).replace(/^(\.\/)+/, ''), reason: '' }); continue; }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const o = raw as Record<string, unknown>;
    const reason = (text(o.reason) ?? '').slice(0, MAX_REASON_CHARS);
    const path = text(o.path);
    const box = text(o.box);
    if (path !== null) rules.push({ path: toPosix(path).replace(/^(\.\/)+/, ''), reason });
    else if (box !== null) rules.push({ box, reason });
  }
  const mode = MODES.includes(s.onProtectedEdit as ProtectMode) ? s.onProtectedEdit as ProtectMode : 'ask';
  return { rules, mode };
}

/** How a rule reads in messages: `eval/**` or `box metrics`, plus its reason. */
export function describeRule(rule: ProtectRule): string {
  const what = rule.path !== undefined ? rule.path : `box ${rule.box}`;
  return rule.reason ? `${what} (${rule.reason})` : what;
}

/** The box ids each path sits in (owner first, then ancestors), including files left unsorted in an area. */
export function boxChains(map: CodeMap, paths: string[], index?: StructureIndex): Record<string, string[]> {
  let idx = index;
  if (!idx) {
    const files: StructureIndex['files'] = {};
    for (const p of paths) {
      files[p] = {
        path: p, lang: detectLang(p) ?? 'ts', isTest: isTestFile(p), parseError: false,
        symbols: [], imports: [], routes: [], routers: [], includes: [], httpCalls: [], contentHash: '',
      };
    }
    idx = { root: '', files, edges: [] };
  }
  const a = assignFiles(map, idx);
  const out: Record<string, string[]> = {};
  for (const p of paths) {
    const owner = a.byFile[p];
    if (owner !== undefined) { out[p] = ancestorsOf(map, owner); continue; }
    const area = Object.keys(a.unsorted).find((k) => a.unsorted[k].includes(p));
    out[p] = area !== undefined ? ancestorsOf(map, area) : [];
  }
  return out;
}

/**
 * The first rule each path breaks, for the paths that break one. Paths are root-relative and posix.
 * Pass the full index when you have it, so box rules see files exactly as the map assigns them.
 */
export function protectedHits(map: CodeMap, rules: ProtectRule[], paths: string[], index?: StructureIndex): ProtectHit[] {
  if (rules.length === 0 || paths.length === 0) return [];
  const norm = [...new Set(paths.map((p) => toPosix(p).replace(/^(\.\/)+/, '')))];
  const pathRules = rules.filter((r) => r.path !== undefined).map((r) => {
    const pattern = r.path!.replace(/\/+$/, '');
    const glob = patternMatcher(pattern);
    // A bare folder ("eval" or "eval/") protects everything inside it.
    return { rule: r, test: (p: string) => p === pattern || p.startsWith(pattern + '/') || glob(p) };
  });
  const boxRules = rules.filter((r) => r.box !== undefined);
  const chains = boxRules.length > 0 ? boxChains(map, norm, index) : {};
  const hits: ProtectHit[] = [];
  for (const p of norm) {
    const byPath = pathRules.find((r) => r.test(p))?.rule;
    const byBox = byPath ?? boxRules.find((r) => (chains[p] ?? []).includes(r.box!));
    if (byBox) hits.push({ path: p, rule: byBox });
  }
  return hits.sort((x, y) => (x.path < y.path ? -1 : x.path > y.path ? 1 : 0));
}

/** Boxes a person sees as protected: each box a box rule names, and every box below it. */
export function protectedBoxes(map: CodeMap, rules: ProtectRule[]): Set<string> {
  const named = new Set(rules.filter((r) => r.box !== undefined).map((r) => r.box!));
  const out = new Set<string>();
  if (named.size === 0) return out;
  for (const id of Object.keys(map.boxes)) if (ancestorsOf(map, id).some((a) => named.has(a))) out.add(id);
  return out;
}
