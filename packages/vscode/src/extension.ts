import { randomBytes } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import * as vscode from 'vscode';
import { EVENTS_FILE, setWasmDir, toPosix } from '@changeflow/core';
import { shouldReindex } from './changes.js';
import { Controller } from './controller.js';
import { EventsReader } from './events.js';
import { QuietWindow, resolveGitDir } from './git.js';
import { buildMapCommand, projectFolderOf } from './hint.js';
import { DEBOUNCE_MS, Pump } from './pump.js';
import type { WebviewMessage } from './protocol.js';
import { BASELINE_SCHEME, BaselineProvider, VsCodeHost, readText } from './vscodeHost.js';

const hasMap = (dir: string): boolean => existsSync(join(dir, '.codemap'));

/**
 * The folder whose map the panel shows. In order: the `changeflow.mapFolder` setting; a workspace folder with a map;
 * a map in a subfolder (one project of a monorepo), preferring the one holding the active editor's file; else the
 * first workspace folder, where `/changeflow:map` would build one.
 */
async function pickRoot(activeFile: string | undefined): Promise<string | null> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  if (folders.length === 0) return null;
  const setting = vscode.workspace.getConfiguration('changeflow').get<string>('mapFolder', '').trim();
  if (setting !== '') {
    for (const f of folders) {
      const dir = resolve(f.uri.fsPath, setting);
      if (hasMap(dir)) return dir;
    }
  }
  const withMap = folders.find((f) => hasMap(f.uri.fsPath));
  if (withMap) return withMap.uri.fsPath;
  const found = await vscode.workspace.findFiles('**/.codemap/settings.json', '**/node_modules/**', 50);
  const roots = [...new Set(found.map((u) => dirname(dirname(u.fsPath))))].sort();
  if (roots.length > 0) {
    const active = activeFile;
    const holding = active ? roots.filter((r) => active.startsWith(r + sep)).sort((a, b) => b.length - a.length)[0] : undefined;
    return holding ?? roots[0];
  }
  return folders[0].uri.fsPath;
}

function debounce(fn: () => void): { run(): void; dispose(): void } {
  let timer: NodeJS.Timeout | undefined;
  return {
    run: () => { clearTimeout(timer); timer = setTimeout(fn, DEBOUNCE_MS); },
    dispose: () => clearTimeout(timer),
  };
}

/** globalState key: whether the panel's side panel (Details / Turns) is shown. A layout preference, so it is per user, not per project. */
const SIDE_PANEL_KEY = 'changeflow.sidePanelOpen';

function html(panel: vscode.WebviewPanel, dist: vscode.Uri, sidePanel: boolean): string {
  const nonce = randomBytes(16).toString('base64');
  const w = panel.webview;
  const csp = `default-src 'none'; style-src ${w.cspSource}; script-src 'nonce-${nonce}'; img-src ${w.cspSource} data:; font-src ${w.cspSource};`;
  const css = w.asWebviewUri(vscode.Uri.joinPath(dist, 'webview.css'));
  const js = w.asWebviewUri(vscode.Uri.joinPath(dist, 'webview.js'));
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>Changeflow</title>
</head>
<body data-side-panel="${sidePanel ? 'open' : 'closed'}">
<div id="root"></div>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
}

/** Everything tied to one map folder: its controller and its file watchers. Replaced when another map is picked. */
interface Session { root: string; controller: Controller; dispose(): void; }

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const dist = vscode.Uri.joinPath(context.extensionUri, 'dist');
  setWasmDir(join(dist.fsPath, 'wasm'));

  // The last file open in an editor: the panel has focus when its buttons are pressed, so remember it.
  let lastFile: string | undefined = vscode.window.activeTextEditor?.document.uri.fsPath;
  context.subscriptions.push(vscode.window.onDidChangeActiveTextEditor((e) => {
    if (e && e.document.uri.scheme === 'file') lastFile = e.document.uri.fsPath;
  }));

  const empty = vscode.Uri.from({ scheme: BASELINE_SCHEME, path: '/empty' });
  const host = new VsCodeHost('', empty);
  let session: Session | null = null;
  const fail = (e: unknown): void => host.showError(`Changeflow: ${e instanceof Error ? e.message : String(e)}`);

  // Baseline text for diffs; never create a store when there is no `.codemap/`.
  context.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(
    BASELINE_SCHEME, new BaselineProvider(() => session?.root ?? null)));

  const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 0);
  status.text = '$(map) Changeflow';
  status.tooltip = 'Changeflow: Open Map';
  status.command = 'changeflow.open';
  status.show();
  context.subscriptions.push(status);

  /** Copies the command that builds a map, for the project of the file last open, and says where to paste it. */
  const buildMap = async (local: boolean): Promise<void> => {
    const uri = lastFile ? vscode.Uri.file(lastFile) : undefined;
    const ws = (uri && vscode.workspace.getWorkspaceFolder(uri)) ?? vscode.workspace.workspaceFolders?.[0];
    const folder = ws && lastFile ? projectFolderOf(ws.uri.fsPath, lastFile) : '';
    const command = buildMapCommand(folder, local);
    await vscode.env.clipboard.writeText(command);
    const focus = vscode.workspace.getConfiguration('changeflow').get<string>('assistantFocusCommand', '').trim();
    if (focus !== '') { try { await vscode.commands.executeCommand(focus); } catch { /* the command may be missing */ } }
    void vscode.window.showInformationMessage(
      `Copied "${command}". Paste it into the AI chat and send it; the map appears here when it is built.`);
  };

  const open = (): void => {
    if (host.panel) { host.panel.reveal(vscode.ViewColumn.One); return; }
    const panel = vscode.window.createWebviewPanel('changeflow', 'Changeflow', vscode.ViewColumn.One, {
      enableScripts: true,
      localResourceRoots: [dist],
      retainContextWhenHidden: true,
    });
    host.panel = panel;
    panel.webview.html = html(panel, dist, context.globalState.get<boolean>(SIDE_PANEL_KEY, true));
    panel.webview.onDidReceiveMessage((msg: WebviewMessage) => {
      if (msg.type === 'sidePanel') void context.globalState.update(SIDE_PANEL_KEY, msg.open);
      else if (msg.type === 'buildMap') buildMap(msg.local).catch(fail);
      else if (msg.type === 'ready') void panel.webview.postMessage({ type: 'state', state: session?.controller.state ?? emptyState() });
      else session?.controller.handle(msg).catch(fail);
    });
    panel.onDidDispose(() => { host.panel = null; });
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('changeflow.open', open),
    vscode.commands.registerCommand('changeflow.rebuild', () => { session?.controller.rebuild().catch(fail); }),
    { dispose: () => session?.dispose() },
  );

  /** Picks the map folder again; when it changed, drops the old session and starts one for the new folder. */
  let picking: Promise<void> = Promise.resolve();
  const repick = (): Promise<void> => (picking = picking.then(async () => {
    const root = await pickRoot(lastFile);
    if (root === (session?.root ?? null)) return;
    session?.dispose();
    session = root === null ? null : startSession(root, host, fail);
    if (session === null) host.post(emptyState());
  }).catch(fail));

  // A map built after the window opened, in any folder (O-6): pick it up without a reload.
  const anyMap = vscode.workspace.createFileSystemWatcher('**/.codemap/boxes/*.json', false, true, true);
  const newMap = debounce(() => { void repick(); });
  context.subscriptions.push(anyMap, anyMap.onDidCreate(newMap.run), { dispose: () => newMap.dispose() },
    vscode.workspace.onDidChangeConfiguration((e) => { if (e.affectsConfiguration('changeflow.mapFolder')) void repick(); }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => { void repick(); }));

  await repick();
}

/** Starts the controller and the watchers for one map folder. */
function startSession(root: string, host: VsCodeHost, fail: (e: unknown) => void): Session {
  host.root = root;
  const controller = new Controller(root, host);
  const subs: vscode.Disposable[] = [];
  controller.start().catch(fail);

  const reader = new EventsReader(join(root, ...EVENTS_FILE.split('/')));
  const quiet = new QuietWindow(2000);
  // The pump orders hook events and debounced file batches on the controller's queue.
  const pump = new Pump({ target: controller, readEvents: () => reader.readNew(), isQuiet: (now) => quiet.isQuiet(now), onError: fail });
  const mapChanged = debounce(() => { controller.onMapChanged().catch(fail); });
  const resultsChanged = debounce(() => { controller.onResults().catch(fail); });
  const threadChanged = debounce(() => { controller.onThreadChanged().catch(fail); });
  subs.push({ dispose: () => { pump.dispose(); mapChanged.dispose(); resultsChanged.dispose(); threadChanged.dispose(); } });

  const rel = (uri: vscode.Uri): string => toPosix(relative(root, uri.fsPath));
  const onFile = (kind: 'create' | 'change' | 'delete') => (uri: vscode.Uri): void => {
    const path = rel(uri);
    if (kind !== 'delete' && controller.isResultPath(path)) resultsChanged.run();
    let isDir = false;
    if (kind === 'create') { try { isDir = statSync(uri.fsPath).isDirectory(); } catch { /* gone already */ } }
    if (!shouldReindex(path, kind, isDir)) return;
    pump.fileChanged(path);
  };
  const files = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, '**/*'));
  subs.push(files, files.onDidCreate(onFile('create')), files.onDidChange(onFile('change')), files.onDidDelete(onFile('delete')));

  const events = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(root, EVENTS_FILE));
  const readEvents = (): void => pump.eventsChanged();
  subs.push(events, events.onDidChange(readEvents), events.onDidCreate(readEvents));

  const mapFiles = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(root, '.codemap/{boxes/*.json,settings.json,.local/fingerprints.json}'));
  subs.push(mapFiles, mapFiles.onDidChange(mapChanged.run), mapFiles.onDidCreate(mapChanged.run), mapFiles.onDidDelete(mapChanged.run));

  const journal = vscode.workspace.createFileSystemWatcher(
    new vscode.RelativePattern(root, '.codemap/.local/journal/{thread.jsonl,runs/*.json}'));
  subs.push(journal, journal.onDidChange(threadChanged.run), journal.onDidCreate(threadChanged.run), journal.onDidDelete(threadChanged.run));

  const gitDir = resolveGitDir(root);
  if (gitDir !== null) {
    const headFile = join(gitDir, 'HEAD');
    let lastHead = readText(headFile);
    const onGit = (): void => {
      quiet.mark(Date.now());
      const head = readText(headFile);
      if (head !== lastHead) { lastHead = head; controller.onBranchSwitch().catch(fail); }
    };
    for (const glob of ['HEAD', 'refs/**']) {
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(gitDir), glob));
      subs.push(w, w.onDidChange(onGit), w.onDidCreate(onGit), w.onDidDelete(onGit));
    }
  }
  return { root, controller, dispose: () => { for (const d of subs.splice(0)) d.dispose(); } };
}

function emptyState(): import('./protocol.js').PanelState {
  return {
    status: 'empty', problems: [], crumbs: [], view: null, deco: null, file: null, fileDeco: null,
    turns: [], selectedTurn: null, outsideCount: 0,
  };
}

export function deactivate(): void {
  // Watchers, the status item, the pump and the debounce timer are all registered on context.subscriptions.
}
