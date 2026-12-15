import type { FileView, MapProblem, MetricView, View, ViewEdge, ViewNode } from '@changeflow/core';

export type Badge = '+' | '~' | '-';
export interface NodeDeco {
  badge: Badge | null; turns: number[]; note: string; changesInside: number; outside: boolean; outdated: boolean;
  /** Protected files inside the node (settings.json `protected`); set only when there are some. */
  protectedFiles?: number;
  /** The shown turns changed a protected file inside the node. */
  protectedChanged?: boolean;
}
export interface ViewDecorations { nodes: Record<string, NodeDeco>; ghosts: ViewNode[]; addedEdges: string[]; removedEdges: ViewEdge[]; } // addedEdges holds edgeKey(e)
export const edgeKey = (e: { from: string; to: string; kind: string }): string => `${e.from}|${e.to}|${e.kind}`;
export interface FileDeco { added: string[]; changed: string[]; removed: string[]; }   // symbol names
export interface TurnSummary { turn: number; prompt: string; message: string; boxesChanged: number; files: number; protectedFiles?: string[]; }
/** One experiment card, as the Experiments tab shows it. */
export interface RunSummary {
  id: string; at: string; command: string; prompt: string; note: string; turn: number;
  base: string | null; changedFiles: number; boxes: Array<{ id: string; label: string }>;
  status: 'pending' | 'failed' | 'done'; source: string | null; metrics: MetricView[]; ref: string | null;
}
/** One piece of the person's thread of work, as the Thread tab shows it. */
export type ThreadItemView =
  | { kind: 'turn'; key: string; at: string; session: string; turn: number; prompt: string; message: string;
      files: number; boxes: Array<{ id: string; label: string }>; ranShell: boolean; runs: string[] }
  | { kind: 'run'; key: string; at: string; session: string; run: RunSummary }
  | { kind: 'note'; key: string; at: string; session: string; text: string };
export interface PanelState {
  status: 'loading' | 'empty' | 'ready';
  problems: MapProblem[];
  crumbs: Array<{ id: string; label: string }>;      // root first; last = current
  view: View | null; deco: ViewDecorations | null;    // set when a box is open
  file: FileView | null; fileDeco: FileDeco | null;   // set when a file is open
  turns: TurnSummary[]; selectedTurn: number | null; outsideCount: number;
  /** The person's thread of work (turns, runs, notes), newest first. */
  thread?: ThreadItemView[];
}
export type WebviewMessage =
  | { type: 'ready' } | { type: 'open'; id: string } | { type: 'crumb'; id: string }
  | { type: 'rename'; id: string; name: string } | { type: 'remove'; id: string }
  | { type: 'keep' } | { type: 'selectTurn'; turn: number | null }
  | { type: 'openSymbol'; path: string; line: number } | { type: 'openFile'; path: string }
  | { type: 'diff'; id: string } | { type: 'askAi'; id: string } | { type: 'tests'; id: string }
  | { type: 'sidePanel'; open: boolean }    // handled by the extension, never by the Controller
  | { type: 'buildMap'; local: boolean };   // handled by the extension: copies the command that builds a map
export type HostMessage = { type: 'state'; state: PanelState };
