import { describe, expect, it } from 'vitest';
import { describeRule, parseProtectSettings, protectedBoxes, protectedHits } from '../src/protect.js';
import type { Box, CodeMap } from '../src/types.js';

const f = (v: string) => ({ value: v, setBy: 'ai' as const });
const box = (id: string, parent: string | null, kind: Box['kind'], pats: string[]): Box => ({
  id, parent, kind, name: f(id), description: f(id), files: pats.map(p => ({ pattern: p, setBy: 'ai' as const })), inferredEdges: [],
});
const map: CodeMap = { boxes: Object.fromEntries([
  box('app', null, 'app', []),
  box('research', 'app', 'area', ['src/**']),
  box('eval', 'research', 'module', ['src/eval/**']),
  box('metrics', 'eval', 'module', ['src/eval/metrics/**']),
  box('train', 'research', 'module', ['src/train/**']),
].map(b => [b.id, b])) };

describe('parseProtectSettings', () => {
  it('reads strings, path and box objects, and the mode', () => {
    const s = parseProtectSettings({
      protected: ['./data/splits/', { path: 'eval/**', reason: '  scoring ' }, { box: 'metrics' }, 3, {}, '', null],
      onProtectedEdit: 'block',
    });
    expect(s.mode).toBe('block');
    expect(s.rules).toEqual([
      { path: 'data/splits/', reason: '' },
      { path: 'eval/**', reason: 'scoring' },
      { box: 'metrics', reason: '' },
    ]);
  });

  it('defaults to ask with no rules, and ignores an unknown mode', () => {
    expect(parseProtectSettings(null)).toEqual({ rules: [], mode: 'ask' });
    expect(parseProtectSettings({ protected: 'eval', onProtectedEdit: 'nope' })).toEqual({ rules: [], mode: 'ask' });
  });
});

describe('protectedHits', () => {
  it('matches globs, exact files and bare folders', () => {
    const rules = parseProtectSettings({ protected: ['configs/*.yaml', 'data/test.csv', 'data/splits'] }).rules;
    const hits = protectedHits(map, rules, ['configs/a.yaml', 'configs/sub/b.yaml', 'data/test.csv', 'data/splits/x/y.txt', 'data/splitsX/z', './data/test.csv']);
    expect(hits.map(h => h.path)).toEqual(['configs/a.yaml', 'data/splits/x/y.txt', 'data/test.csv']);
  });

  it('a box rule covers the box and every box inside it', () => {
    const rules = parseProtectSettings({ protected: [{ box: 'eval', reason: 'scoring' }] }).rules;
    const hits = protectedHits(map, rules, ['src/eval/run.py', 'src/eval/metrics/f1.py', 'src/train/loop.py']);
    expect(hits).toEqual([
      { path: 'src/eval/metrics/f1.py', rule: { box: 'eval', reason: 'scoring' } },
      { path: 'src/eval/run.py', rule: { box: 'eval', reason: 'scoring' } },
    ]);
  });

  it('a file left unsorted in an area counts as inside that area', () => {
    const rules = parseProtectSettings({ protected: [{ box: 'research' }] }).rules;
    expect(protectedHits(map, rules, ['src/loose.py']).map(h => h.path)).toEqual(['src/loose.py']);
  });

  it('no rules or no paths gives no hits', () => {
    expect(protectedHits(map, [], ['src/eval/run.py'])).toEqual([]);
    expect(protectedHits(map, [{ path: 'src/**', reason: '' }], [])).toEqual([]);
  });
});

describe('protectedBoxes and describeRule', () => {
  it('lists a named box and its descendants', () => {
    expect([...protectedBoxes(map, [{ box: 'eval', reason: '' }, { path: 'src/**', reason: '' }])].sort()).toEqual(['eval', 'metrics']);
  });
  it('describes rules for messages', () => {
    expect(describeRule({ path: 'eval/**', reason: 'scoring' })).toBe('eval/** (scoring)');
    expect(describeRule({ box: 'metrics', reason: '' })).toBe('box metrics');
  });
});
