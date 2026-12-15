import { useState } from 'react';
import type { ViewNode } from '@changeflow/core';
import type { NodeDeco, RunSummary, ThreadItemView, TurnSummary } from '../src/protocol.js';
import type { Post } from './App.js';

interface Props {
  node: ViewNode | null; deco: NodeDeco | null;
  /** The node is a removed file: it can show its diff but cannot be opened. */
  ghost?: boolean;
  turns: TurnSummary[]; selectedTurn: number | null; post: Post;
  thread?: ThreadItemView[];
}

export function Sidebar({ node, deco, ghost = false, turns, selectedTurn, post, thread = [] }: Props) {
  const [tab, setTab] = useState<'details' | 'turns' | 'thread'>('details');
  return (
    <aside className="sidebar">
      <div className="tabs">
        <button className={tab === 'details' ? 'on' : ''} onClick={() => setTab('details')}>Details</button>
        <button className={tab === 'turns' ? 'on' : ''} onClick={() => setTab('turns')}>Turns</button>
        <button className={tab === 'thread' ? 'on' : ''} onClick={() => setTab('thread')}>Thread</button>
      </div>
      {tab === 'thread' ? <Thread items={thread} post={post} /> : tab === 'details' ? <Details node={node} deco={deco} ghost={ghost} post={post} /> : (
        <ul className="turn-list">
          {turns.map((t) => (
            <li key={t.turn}>
              <button className={t.turn === selectedTurn ? 'turn-row on' : 'turn-row'}
                onClick={() => post({ type: 'selectTurn', turn: t.turn })}>
                Turn {t.turn} · {t.prompt.slice(0, 80)} · {t.boxesChanged} boxes changed
                {t.protectedFiles && <span className="chip warn"> changed {t.protectedFiles.length} protected</span>}
              </button>
              {t.turn === selectedTurn && t.protectedFiles && (
                <div className="turn-protected">Changed protected files: {t.protectedFiles.join(', ')}</div>
              )}
              {t.turn === selectedTurn && t.message !== '' && <div className="turn-message">{t.message}</div>}
            </li>
          ))}
        </ul>
      )}
    </aside>
  );
}

const fmt = (n: number): string => (Number.isInteger(n) || Math.abs(n) >= 1000 ? String(n) : n.toPrecision(4).replace(/\.?0+$/, ''));
const when = (iso: string): string => {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
};

const BoxChips = ({ boxes, post }: { boxes: Array<{ id: string; label: string }>; post: Post }) => (
  <>{boxes.map((b) => <button key={b.id} className="chip" onClick={() => post({ type: 'open', id: b.id })}>{b.label}</button>)}</>
);

/** One experiment run: what it ran, what changed since the run before, and how results moved. */
export function RunCardView({ r, post }: { r: RunSummary; post: Post }) {
  return (
    <div className="run">
      <div className="run-head">
        <span className="thread-kind">Run</span>
        <span className={`chip run-${r.status}`}>{r.status === 'pending' ? 'waiting' : r.status === 'failed' ? 'failed' : 'done'}</span>
      </div>
      <code className="run-cmd" title={r.command}>{r.command}</code>
      {r.note !== '' && <div className="run-note">{r.note}</div>}
      <div className="run-changed">
        {r.changedFiles === 0 ? `No code changes since ${r.base ? 'the previous run' : 'the last commit'}` : (
          <>{r.changedFiles} files changed since {r.base ? 'the previous run' : 'the last commit'}: <BoxChips boxes={r.boxes} post={post} /></>
        )}
      </div>
      {r.metrics.length > 0 && (
        <div className="run-metrics" title={r.source ?? ''}>
          {r.metrics.map((m) => (
            <span key={m.name} className="metric">
              {m.name} <b>{fmt(m.value)}</b>
              {m.delta !== null && m.delta !== 0 && <span className="delta">{m.delta > 0 ? ' +' : ' '}{fmt(m.delta)}</span>}
            </span>
          ))}
        </div>
      )}
      {r.ref && <div className="run-ref" title="git ref holding the code this run used">{r.ref}</div>}
    </div>
  );
}

/** Items in a row that share a session, so the thread reads as one stretch of work per session. */
function bySession(items: ThreadItemView[]): ThreadItemView[][] {
  const groups: ThreadItemView[][] = [];
  for (const it of items) {
    const last = groups[groups.length - 1];
    if (last && last[0].session === it.session) last.push(it); else groups.push([it]);
  }
  return groups;
}

/** The person's thread of work, newest first: turns, runs and notes, grouped by session. */
export function Thread({ items, post }: { items: ThreadItemView[]; post: Post }) {
  if (items.length === 0) {
    return <div className="hint">Your thread is empty. Each AI turn, experiment run and note is added here as you work, and stays across sessions.</div>;
  }
  return (
    <div className="thread">
      {bySession(items).map((group) => (
        <section key={group[0].key} className="thread-session">
          <h4 className="thread-session-head">
            {group[0].session ? `Session ${group[0].session.slice(0, 8)}` : 'Outside a session'} · {when(group[group.length - 1].at)}
          </h4>
          <ul className="thread-list">
            {group.map((it) => (
              <li key={it.key} className={`thread-item thread-${it.kind}`}>
                <span className="thread-when">{when(it.at)}</span>
                {it.kind === 'run' && <RunCardView r={it.run} post={post} />}
                {it.kind === 'note' && <div className="thread-note"><span className="thread-kind">Note</span> {it.text}</div>}
                {it.kind === 'turn' && (
                  <div className="thread-turn">
                    <div><span className="thread-kind">Turn {it.turn}</span> <span className="thread-prompt" title={it.prompt}>{it.prompt || '(no prompt text)'}</span></div>
                    <div className="thread-did">
                      {it.boxes.length > 0 ? <>Changed <BoxChips boxes={it.boxes} post={post} /> ({it.files} files)</>
                        : it.files > 0 ? `Changed ${it.files} unsorted files` : it.ranShell ? 'Ran commands' : 'No code changes'}
                      {it.runs.length > 0 && ` · launched ${it.runs.length === 1 ? 'a run' : `${it.runs.length} runs`}`}
                    </div>
                    {it.message !== '' && <div className="thread-message" title={it.message}>{it.message}</div>}
                  </div>
                )}
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function Details({ node, deco, ghost, post }: { node: ViewNode | null; deco: NodeDeco | null; ghost: boolean; post: Post }) {
  if (!node) return <div className="hint">Select a box to see its details.</div>;
  return (
    <div className="details">
      <h3>{node.label}{ghost ? ' (removed)' : ''}</h3>
      <p>{node.description}</p>
      {deco?.note && <p className="note">{deco.note}</p>}
      <div className="buttons">
        {!ghost && <button onClick={() => post({ type: 'open', id: node.id })}>Open</button>}
        {!ghost && <button onClick={() => post({ type: 'askAi', id: node.id })}>Ask AI</button>}
        {deco?.badge && <button onClick={() => post({ type: 'diff', id: node.id })}>Show diff</button>}
        {!ghost && <button onClick={() => post({ type: 'tests', id: node.id })}>Show tests</button>}
      </div>
    </div>
  );
}
