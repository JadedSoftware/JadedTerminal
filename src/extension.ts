import * as vscode from 'vscode';
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { Backend, LocalBackend, RemoteBackend } from './backend';
import { addClaudeHooks, claudeHooksNeeded, claudeSettingsPath } from './agenthooks';
import { parseLink } from './links';
import { PtyModule } from './ptycore';
import { ServerMsg } from './ptyproto';
import { AgentResume, AgentState, Group, Layout, Root, Split, TermMeta, TermConfig, ToWebview, FromWebview, Preset, PresetGroup, PresetTerminal } from './protocol';

// ---------------------------------------------------------------------------
// node-pty: borrowed from VS Code's own install so we never have to rebuild a
// native module against VS Code's Electron version.
// ---------------------------------------------------------------------------
function ptyPaths(): string[] {
  return ['node_modules.asar/node-pty', 'node_modules/node-pty', 'node_modules.asar.unpacked/node-pty']
    .map(rel => path.join(vscode.env.appRoot, rel));
}

let ptyModule: PtyModule | undefined;
function loadPty(): PtyModule {
  if (ptyModule) { return ptyModule; }
  const errors: string[] = [];
  for (const p of ptyPaths()) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      ptyModule = require(p) as PtyModule;
      return ptyModule;
    } catch (e) {
      errors.push(`${p}: ${(e as Error).message}`);
    }
  }
  throw new Error(`JadedTerminal could not load VS Code's node-pty.\n${errors.join('\n')}`);
}

function orphanTimeoutMs(): number {
  const min = vscode.workspace.getConfiguration('jadedterminal').get<number>('orphanTimeoutMinutes') ?? 10;
  return Math.max(0, min) * 60_000;
}

/** The command that reopens an agent conversation, or undefined for agents we cannot resume. */
function resumeCommand(r: AgentResume): string | undefined {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(r.session)) { return undefined; }
  if (r.agent === 'claude') { return `claude --resume ${r.session}`; }
  if (r.agent === 'codex') { return `codex resume ${r.session}`; }
  if (r.agent === 'agy') { return `agy --conversation ${r.session}`; }
  return undefined;
}

// ---------------------------------------------------------------------------
// Shell profiles (mirrors terminal.integrated.profiles.* / defaultProfile.*)
// ---------------------------------------------------------------------------
/** Context the webview attaches to a right-clicked link. */
interface LinkArg { linkTermId: string; linkUrl: string; linkLabel?: string }
interface ResolvedProfile { name: string; path: string; args: string[]; icon?: string; color?: string; env?: Record<string, string | null> }

function platformKey(): 'windows' | 'osx' | 'linux' {
  return process.platform === 'win32' ? 'windows' : process.platform === 'darwin' ? 'osx' : 'linux';
}

function onPath(exe: string): string | undefined {
  const dirs = (process.env.PATH ?? '').split(path.delimiter);
  for (const d of dirs) {
    if (!d) { continue; }
    const p = path.join(d, exe);
    if (isExecutable(p)) { return p; }
  }
  return undefined;
}

/** True for a file, or for a Windows app execution alias (e.g. the Store's pwsh.exe in
 *  %LOCALAPPDATA%\Microsoft\WindowsApps), which stat() refuses with EACCES but CreateProcess runs. */
function isExecutable(p: string): boolean {
  try { return fs.statSync(p).isFile(); } catch { /* maybe an alias */ }
  try { return process.platform === 'win32' && fs.lstatSync(p).isSymbolicLink(); } catch { return false; }
}

/** The newest PowerShell 7+ (pwsh.exe): Program Files installs (highest version, previews last),
 *  then PATH, which also finds the Microsoft Store install through its app execution alias. */
function findPwsh(): string | undefined {
  const installs: { v: number[]; preview: boolean; p: string }[] = [];
  for (const root of [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.ProgramW6432]) {
    if (!root) { continue; }
    const dir = path.join(root, 'PowerShell');
    let names: string[] = [];
    try { names = fs.readdirSync(dir); } catch { continue; }
    for (const n of names) {
      const m = /^(\d+(?:\.\d+)*)(-preview)?$/i.exec(n);
      const p = path.join(dir, n, 'pwsh.exe');
      if (m && isExecutable(p)) { installs.push({ v: m[1].split('.').map(Number), preview: !!m[2], p }); }
    }
  }
  installs.sort((a, b) => {
    if (a.preview !== b.preview) { return a.preview ? 1 : -1; }
    for (let i = 0; i < Math.max(a.v.length, b.v.length); i++) {
      const d = (b.v[i] ?? 0) - (a.v[i] ?? 0);
      if (d) { return d; }
    }
    return 0;
  });
  const local = process.env.LOCALAPPDATA;
  return installs[0]?.p
    ?? onPath('pwsh.exe')
    ?? (local ? firstExisting([path.join(local, 'Microsoft', 'WindowsApps', 'pwsh.exe')]) : undefined);
}

function firstExisting(paths: (string | undefined)[]): string | undefined {
  for (const p of paths) {
    if (!p) { continue; }
    if (path.isAbsolute(p)) { if (isExecutable(p)) { return p; } }
    else { const found = onPath(p); if (found) { return found; } }
  }
  return undefined;
}

function builtinProfiles(): Record<string, ResolvedProfile> {
  const out: Record<string, ResolvedProfile> = {};
  if (process.platform === 'win32') {
    const sys = process.env.SystemRoot ?? 'C:\\WINDOWS';
    const pwsh = findPwsh();
    const winps = `${sys}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
    out['PowerShell'] = { name: 'PowerShell', path: pwsh ?? winps, args: [], icon: 'terminal-powershell' };
    if (pwsh) { out['Windows PowerShell'] = { name: 'Windows PowerShell', path: winps, args: [], icon: 'terminal-powershell' }; }
    out['Command Prompt'] = { name: 'Command Prompt', path: `${sys}\\System32\\cmd.exe`, args: [], icon: 'terminal-cmd' };
    const bash = firstExisting(['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files (x86)\\Git\\bin\\bash.exe']);
    if (bash) { out['Git Bash'] = { name: 'Git Bash', path: bash, args: ['--login', '-i'], icon: 'terminal-git-bash' }; }
  } else {
    const sh = process.env.SHELL ?? (process.platform === 'darwin' ? '/bin/zsh' : '/bin/bash');
    out[path.basename(sh)] = { name: path.basename(sh), path: sh, args: [], icon: 'terminal' };
    for (const s of ['bash', 'zsh', 'fish', 'pwsh']) {
      const p = onPath(s);
      if (p && !out[s]) { out[s] = { name: s, path: p, args: [], icon: 'terminal' }; }
    }
  }
  return out;
}

function getProfiles(): Record<string, ResolvedProfile> {
  const cfg = vscode.workspace.getConfiguration('terminal.integrated');
  const user = cfg.get<Record<string, any>>(`profiles.${platformKey()}`) ?? {};
  const result = builtinProfiles();
  for (const [name, p] of Object.entries(user)) {
    if (p === null) { delete result[name]; continue; }
    if (!p || typeof p !== 'object') { continue; }
    const paths: string[] = Array.isArray(p.path) ? p.path : p.path ? [p.path] : [];
    const base = result[name];
    const resolved = paths.length ? firstExisting(paths.map(expandVars)) : base?.path;
    if (!resolved) { continue; } // source-only / unavailable profile
    const icon = typeof p.icon === 'string' ? p.icon : (p.icon?.id ?? base?.icon);
    result[name] = {
      name,
      path: resolved,
      args: Array.isArray(p.args) ? p.args : typeof p.args === 'string' ? [p.args] : (base?.args ?? []),
      icon,
      color: p.color,
      env: p.env,
    };
  }
  return result;
}

function defaultProfile(): ResolvedProfile {
  const profiles = getProfiles();
  const name = vscode.workspace.getConfiguration('terminal.integrated').get<string>(`defaultProfile.${platformKey()}`);
  return (name && profiles[name]) || Object.values(profiles)[0];
}

function expandVars(s: string): string {
  return s
    .replace(/\$\{env:([^}]+)\}/g, (_, v) => process.env[v] ?? '')
    .replace(/\$\{userHome\}/g, os.homedir())
    .replace(/\$\{workspaceFolder\}/g, vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? '')
    .replace(/%([^%]+)%/g, (m, v) => process.env[v] ?? m);
}

function defaultCwd(): string {
  const configured = vscode.workspace.getConfiguration('terminal.integrated').get<string>('cwd');
  if (configured) {
    const c = expandVars(configured);
    if (fs.existsSync(c)) { return c; }
  }
  return vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? os.homedir();
}

function buildEnv(profile: ResolvedProfile): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) { continue; }
    // Strip extension-host internals so child processes (e.g. `code`) behave like a normal terminal.
    if (k === 'ELECTRON_RUN_AS_NODE' || k === 'ELECTRON_NO_ATTACH_CONSOLE') { continue; }
    if (k.startsWith('VSCODE_') && k !== 'VSCODE_IPC_HOOK_CLI' && !k.startsWith('VSCODE_GIT_')) { continue; }
    env[k] = v;
  }
  env.TERM_PROGRAM = 'vscode';
  env.TERM_PROGRAM_VERSION = vscode.version;
  env.COLORTERM = 'truecolor';
  if (process.platform !== 'win32') { env.TERM = 'xterm-256color'; }
  const apply = (extra?: Record<string, string | null>) => {
    for (const [k, v] of Object.entries(extra ?? {})) {
      if (v === null) { delete env[k]; } else { env[k] = expandVars(String(v)); }
    }
  };
  apply(vscode.workspace.getConfiguration('terminal.integrated').get<Record<string, string | null>>(`env.${platformKey()}`));
  apply(profile.env);
  return env;
}

function termConfig(): TermConfig {
  const t = vscode.workspace.getConfiguration('terminal.integrated');
  const ed = vscode.workspace.getConfiguration('editor');
  const g = vscode.workspace.getConfiguration('jadedterminal');
  const cursor = t.get<string>('cursorStyle') ?? 'block';
  const release = os.release().split('.');
  return {
    fontFamily: t.get<string>('fontFamily') || ed.get<string>('fontFamily') || 'Consolas, "Courier New", monospace',
    fontSize: t.get<number>('fontSize') || ed.get<number>('fontSize') || 14,
    lineHeight: t.get<number>('lineHeight') || 1,
    letterSpacing: t.get<number>('letterSpacing') || 0,
    fontWeight: String(t.get('fontWeight') ?? 'normal'),
    fontWeightBold: String(t.get('fontWeightBold') ?? 'bold'),
    cursorStyle: cursor === 'line' ? 'bar' : cursor === 'underline' ? 'underline' : 'block',
    cursorBlink: t.get<boolean>('cursorBlinking') ?? false,
    scrollback: t.get<number>('scrollback') ?? 1000,
    minimumContrastRatio: t.get<number>('minimumContrastRatio') ?? 4.5,
    drawBoldTextInBrightColors: t.get<boolean>('drawBoldTextInBrightColors') ?? true,
    rightClickBehavior: t.get<string>('rightClickBehavior') ?? (process.platform === 'win32' ? 'copyPaste' : 'selectWord'),
    windowsBuild: process.platform === 'win32' ? Number(release[2] ?? 0) : undefined,
    borderWidth: g.get<number>('borderWidth') ?? 2,
    shiftEnterSequence: g.get<string>('shiftEnterSequence') ?? '',
  };
}

// ---------------------------------------------------------------------------
// Sessions and layout
// ---------------------------------------------------------------------------
/** A shell as the extension sees it; the pty itself lives in the backend (normally the pty host). */
class Session {
  cols = 80;
  rows = 24;
  /** When we started it; 0 for a shell we reattached to. Drives the "exited at once" warning. */
  started = Date.now();
  /** Typed into the shell once it prints its prompt. */
  command: string | undefined;
  constructor(readonly id: string, readonly file: string) { }
}

const LAYOUT_KEY = 'jadedterminal.layout';
const CLOSED_KEY = 'jadedterminal.recentlyClosed';
const MAX_CLOSED = 15;

/** A closed terminal, kept so "Restore Recently Closed Terminal" can reopen it where it was. */
interface ClosedTerm {
  meta: TermMeta;
  groupId?: string;
  /** The terminal that followed it in its group, to put it back before. */
  beforeId?: string;
  /** A member of its split still open, to rejoin. */
  splitWith?: string;
  closedAt: number;
}
const COLORS: { label: string; id?: string }[] = [
  { label: 'Default (no colour)' },
  { label: 'Red', id: 'terminal.ansiRed' },
  { label: 'Green', id: 'terminal.ansiGreen' },
  { label: 'Yellow', id: 'terminal.ansiYellow' },
  { label: 'Blue', id: 'terminal.ansiBlue' },
  { label: 'Magenta', id: 'terminal.ansiMagenta' },
  { label: 'Cyan', id: 'terminal.ansiCyan' },
  { label: 'White', id: 'terminal.ansiWhite' },
  { label: 'Black', id: 'terminal.ansiBlack' },
];

/**
 * Colour an agent asked for: a name from COLORS ("red"), a theme id ("terminal.ansiRed") or hex.
 * "" means none (clear it); undefined means not understood (ignore).
 */
function agentColor(raw: string): string | undefined {
  const v = raw.trim();
  if (/^(none|default|clear)$/i.test(v)) { return ''; }
  if (/^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v)) { return v; }
  const byName = COLORS.find(c => c.id && (c.label.toLowerCase() === v.toLowerCase() || c.id.toLowerCase() === v.toLowerCase()));
  return byName?.id;
}

function uid(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`;
}

interface Host {
  kind: 'view' | 'editor';
  view?: vscode.WebviewView;
  panel?: vscode.WebviewPanel;
  webview: vscode.Webview;
  ready: boolean;
  /** Each host shows its own terminal; the list and groups are shared. */
  activeId?: string;
  dispose?: () => void;
}

class Manager implements vscode.WebviewViewProvider, vscode.Disposable {
  private layout: Layout;
  private sessions = new Map<string, Session>();
  /** Every open JadedTerminal UI: the bottom-panel view and any editor tabs. They share terminals and groups. */
  private hosts = new Set<Host>();
  /** The host the user interacted with last; new terminals and reveals go there. */
  private lastHost: Host | undefined;
  private saveTimer: NodeJS.Timeout | undefined;
  private codicons: string[] | undefined;
  private disposables: vscode.Disposable[] = [];
  /** Where the shells live: the pty host process, or the extension host as a fallback. */
  private backend: Backend | undefined;
  /** Settles once the backend is connected and the saved terminals are reattached or restarted. */
  private started: Promise<void> = Promise.resolve();
  private disposed = false;
  /** Recently closed terminals, newest first. */
  private closed: ClosedTerm[];

  constructor(private readonly ctx: vscode.ExtensionContext) {
    const savedClosed = ctx.workspaceState.get<ClosedTerm[]>(CLOSED_KEY);
    this.closed = Array.isArray(savedClosed) ? savedClosed.filter(c => c?.meta?.id) : [];
    const saved = ctx.workspaceState.get<Layout>(LAYOUT_KEY);
    this.layout = saved && Array.isArray(saved.groups)
      ? saved
      : { roots: [], groups: [], splits: {}, terms: {}, listWidth: 220 };
    this.normalize();
    this.disposables.push(vscode.workspace.onDidChangeConfiguration(e => {
      if (e.affectsConfiguration('terminal.integrated') || e.affectsConfiguration('editor.fontFamily') || e.affectsConfiguration('editor.fontSize') || e.affectsConfiguration('jadedterminal')) {
        this.post({ type: 'config', config: termConfig() });
      }
      if (e.affectsConfiguration('jadedterminal.orphanTimeoutMinutes')) {
        this.backend?.send({ t: 'setOrphanTimeout', ms: orphanTimeoutMs() });
      }
    }));
  }

  /** Connect to the shells' backend, then reattach or restart the terminals of the saved layout. */
  start(): Promise<void> {
    this.started = this.importLegacyLayout()
      .then(() => this.connect())
      .then(() => this.restore(Object.keys(this.layout.terms)));
    return this.started;
  }

  /**
   * First run in a workspace after the rename: take over the layout of the old GroupTerm extension
   * (its workspaceState is keyed by its own id, so we cannot read it directly). Its terminals come
   * back with fresh shells.
   */
  private async importLegacyLayout(): Promise<void> {
    if (this.ctx.workspaceState.get(LAYOUT_KEY) !== undefined) { return; }
    const old = vscode.extensions.getExtension<{ debugInfo?: () => { layout?: Layout } }>('jadedsoftware.groupterm');
    if (!old) { return; }
    try {
      const api = old.isActive ? old.exports : await old.activate();
      const l = api?.debugInfo?.().layout;
      if (!l || !Array.isArray(l.groups) || !l.groups.some(g => g.termIds.length)) { return; }
      this.layout = JSON.parse(JSON.stringify(l)) as Layout;
      for (const t of Object.values(this.layout.terms)) { delete t.agent; }
      this.normalize();
      this.save();
    } catch (e) {
      console.error('JadedTerminal: could not import the GroupTerm layout', e);
    }
  }

  private async connect(): Promise<void> {
    const persistent = vscode.workspace.getConfiguration('jadedterminal').get<boolean>('persistentSessions') ?? true;
    let backend: Backend | undefined;
    if (persistent) {
      try {
        backend = await RemoteBackend.connect(path.join(this.ctx.extensionPath, 'dist', 'ptyhost.js'), ptyPaths(), orphanTimeoutMs());
      } catch (e) {
        void vscode.window.showWarningMessage(`JadedTerminal: could not start the background terminal host (${(e as Error).message}). Terminals will close when the window reloads.`);
      }
    }
    backend ??= new LocalBackend(loadPty());
    backend.onMessage = m => this.onBackend(m);
    backend.onLost = () => this.onBackendLost();
    this.backend = backend;
  }

  /** The pty host went away (crashed or was killed): start a new one and bring the terminals back. */
  private onBackendLost(): void {
    if (this.disposed) { return; }
    this.backend = undefined;
    const ids = Object.keys(this.layout.terms);
    this.started = (async () => {
      await new Promise(r => setTimeout(r, 500));
      await this.connect();
      await this.restore(ids);
    })();
  }

  private send(m: Parameters<Backend['send']>[0]): void {
    if (this.backend) { this.backend.send(m); return; }
    void this.started.then(() => this.backend?.send(m));
  }

  /**
   * Bring back the terminals in `ids`: reattach to those whose shell is still running in the pty
   * host, and start a fresh shell for the rest, reopening the Claude Code / Codex conversation that
   * was running in it (jadedterminal.resumeAgents).
   */
  private async restore(ids: string[]): Promise<void> {
    const backend = this.backend;
    if (!backend) { return; }
    const alive = new Map((await backend.attach(ids)).map(a => [a.id, a]));
    const cfg = vscode.workspace.getConfiguration('jadedterminal');
    const restoreLayout = cfg.get<boolean>('restoreLayout') ?? true;
    const resumeAgents = cfg.get<boolean>('resumeAgents') ?? true;
    const profiles = getProfiles();
    for (const id of ids) {
      const meta = this.layout.terms[id];
      if (!meta) { continue; }
      const a = alive.get(id);
      if (a) {
        const s = new Session(id, '');
        s.cols = a.cols; s.rows = a.rows; s.started = 0;
        this.sessions.set(id, s);
        continue;
      }
      this.sessions.delete(id);
      if (!restoreLayout) { this.removeTerm(id, false); continue; }
      delete meta.agent;
      const r = resumeAgents && meta.resume ? meta.resume : undefined;
      const command = r ? resumeCommand(r) : undefined;
      const want = command && r?.cwd ? r.cwd : meta.cwd;
      const cwd = fs.existsSync(want) ? want : fs.existsSync(meta.cwd) ? meta.cwd : defaultCwd();
      const profile = (meta.profile && profiles[meta.profile]) || defaultProfile();
      this.spawn(id, profile, cwd, command);
      // Replace what the old shell left on screen in any open view.
      this.post({ type: 'clear', id });
    }
    this.pushState();
  }

  private onBackend(m: ServerMsg): void {
    switch (m.t) {
      case 'data': {
        const s = this.sessions.get(m.id);
        if (!s) { return; }
        if (s.command) {
          // The shell's first output is its prompt: now type the startup command.
          const command = s.command;
          s.command = undefined;
          setTimeout(() => { if (this.sessions.get(m.id) === s) { this.send({ t: 'input', id: m.id, data: `${command}\r` }); } }, 400);
        }
        this.post({ type: 'data', id: m.id, data: m.data });
        break;
      }
      case 'exit': {
        const s = this.sessions.get(m.id);
        if (!s) { return; }
        this.sessions.delete(m.id);
        const name = this.layout.terms[m.id]?.name ?? s.file;
        if (m.error) {
          void vscode.window.showErrorMessage(`JadedTerminal: failed to start ${s.file}: ${m.error}`);
        } else if (m.code !== 0 && s.started && Date.now() - s.started < 2000) {
          void vscode.window.showWarningMessage(`JadedTerminal: "${name}" exited with code ${m.code}.`);
        }
        this.removeTerm(m.id);
        break;
      }
      case 'hook': this.onAgentEvent(m.msg as Parameters<Manager['onAgentEvent']>[0]); break;
    }
  }

  // ---- webview ---------------------------------------------------------------
  resolveWebviewView(view: vscode.WebviewView): void {
    const host = this.attach(view.webview, { kind: 'view', view });
    view.onDidDispose(() => this.detach(host));
    view.onDidChangeVisibility(() => { if (view.visible) { this.hostFocused(host); } });
  }

  /** Open JadedTerminal as an editor tab (or adopt one VS Code restored after a reload). */
  openEditor(existing?: vscode.WebviewPanel): vscode.WebviewPanel {
    const already = !existing && this.editorHosts()[0]?.panel;
    if (already) {
      already.reveal(undefined, false);
      return already;
    }
    const panel = existing ?? vscode.window.createWebviewPanel('jadedterminal.editor', 'JadedTerminal',
      { viewColumn: vscode.ViewColumn.Active, preserveFocus: false },
      { enableScripts: true, retainContextWhenHidden: true });
    panel.iconPath = vscode.Uri.joinPath(this.ctx.extensionUri, 'media', 'icon.svg');
    const host = this.attach(panel.webview, { kind: 'editor', panel });
    this.lastHost = host;
    panel.onDidDispose(() => this.detach(host));
    panel.onDidChangeViewState(e => { if (e.webviewPanel.active) { this.hostFocused(host); } });
    this.updateParked();
    return panel;
  }

  /** Close the editor tab(s) and bring JadedTerminal back to its panel/sidebar view. */
  private async moveToPanel(): Promise<void> {
    for (const h of this.editorHosts()) { h.panel?.dispose(); }
    await vscode.commands.executeCommand('jadedterminal.view.focus');
  }

  private attach(webview: vscode.Webview, h: Pick<Host, 'kind' | 'view' | 'panel'>): Host {
    const host: Host = { ...h, webview, ready: false, activeId: this.layout.activeId };
    this.hosts.add(host);
    const dist = vscode.Uri.joinPath(this.ctx.extensionUri, 'dist');
    webview.options = { enableScripts: true, localResourceRoots: [dist] };
    webview.html = this.html(webview, dist);
    const sub = webview.onDidReceiveMessage((m: FromWebview) => this.onMessage(host, m));
    host.dispose = () => sub.dispose();
    return host;
  }

  private detach(host: Host): void {
    host.dispose?.();
    this.hosts.delete(host);
    if (this.lastHost === host) { this.lastHost = this.editorHosts()[0] ?? [...this.hosts].pop(); }
    this.updateParked();
  }

  private editorHosts(): Host[] {
    return [...this.hosts].filter(h => h.kind === 'editor');
  }

  /** While JadedTerminal lives in an editor tab, the panel/sidebar view only shows a pointer to it. */
  private isParked(h: Host): boolean {
    return h.kind === 'view' && this.editorHosts().length > 0;
  }

  private updateParked(): void {
    for (const h of this.hosts) { this.post({ type: 'parked', parked: this.isParked(h) }, h); }
    if (this.lastHost && this.isParked(this.lastHost)) { this.lastHost = this.editorHosts()[0]; }
  }

  private hostFocused(host: Host): void {
    if (this.isParked(host)) { return; }
    this.lastHost = host;
    if (host.activeId && this.layout.terms[host.activeId]) { this.layout.activeId = host.activeId; }
  }

  private html(webview: vscode.Webview, dist: vscode.Uri): string {
    const nonce = uid('n');
    const u = (f: string) => webview.asWebviewUri(vscode.Uri.joinPath(dist, f)).toString();
    const csp = [
      `default-src 'none'`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `font-src ${webview.cspSource}`,
      `img-src ${webview.cspSource} data:`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');
    return `<!DOCTYPE html>
<html lang="en"><head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<link rel="stylesheet" href="${u('codicon.css')}" id="vscode-codicon-stylesheet">
<link rel="stylesheet" href="${u('xterm.css')}">
<link rel="stylesheet" href="${u('webview.css')}">
</head><body>
<div id="root">
  <div id="main">
    <div id="frame">
      <div id="terms"></div>
      <div id="empty" class="hidden">
        <p>No terminals.</p>
        <button data-action="newTerminal">New Terminal</button>
      </div>
    </div>
  </div>
  <div id="splitter"></div>
  <div id="side">
    <div id="toolbar"></div>
    <div id="list" data-vscode-context='{"webviewSection":"list","preventDefaultContextMenuItems":true}'></div>
  </div>
</div>
<div id="parked" class="hidden">
  <p>JadedTerminal is open in an editor tab.</p>
  <div>
    <button data-action="showEditor">Show It</button>
    <button data-action="moveToPanel" class="secondary">Move Back Here</button>
  </div>
</div>
<script nonce="${nonce}" src="${u('webview.js')}"></script>
</body></html>`;
  }

  /** Send to one host, or broadcast to every ready host. */
  private post(msg: ToWebview, host?: Host): void {
    for (const h of host ? [host] : this.hosts) {
      if (h.ready) { void h.webview.postMessage(msg); }
    }
  }

  /**
   * Keep splits valid after any change: members live in one group, sit next to each other,
   * and a split with fewer than two terminals turns back into a plain terminal.
   */
  private tidySplits(): void {
    const { groups, terms, splits } = this.layout;
    const home = new Map<string, string>();
    const members = new Map<string, string[]>();
    for (const g of groups) {
      for (const id of g.termIds) {
        const t = terms[id];
        const sid = t?.splitId;
        if (!t || !sid) { continue; }
        if (!splits[sid]) { delete t.splitId; continue; }
        if (!home.has(sid)) { home.set(sid, g.id); }
        if (home.get(sid) !== g.id) { delete t.splitId; continue; }
        members.set(sid, [...(members.get(sid) ?? []), id]);
      }
    }
    for (const sid of Object.keys(splits)) {
      const m = members.get(sid) ?? [];
      if (m.length < 2) {
        for (const id of m) { delete terms[id].splitId; }
        delete splits[sid];
      }
    }
    for (const g of groups) {
      const out: string[] = [];
      const done = new Set<string>();
      for (const id of g.termIds) {
        const sid = terms[id]?.splitId;
        if (!sid) { out.push(id); continue; }
        if (done.has(sid)) { continue; }
        done.add(sid);
        out.push(...g.termIds.filter(x => terms[x]?.splitId === sid));
      }
      g.termIds = out;
    }
  }

  private pushState(): void {
    this.tidySplits();
    for (const h of this.hosts) {
      if (h.activeId && !this.layout.terms[h.activeId]) { h.activeId = undefined; }
      h.activeId ??= this.layout.activeId;
      this.post({ type: 'state', layout: { ...this.layout, activeId: h.activeId } }, h);
      if (h.panel) {
        const name = h.activeId ? this.layout.terms[h.activeId]?.name : undefined;
        h.panel.title = name ? `${name} — JadedTerminal` : 'JadedTerminal';
      }
    }
    this.save();
  }

  /**
   * A webview (re)loaded: give it everything the shells have printed, then live output. Output that
   * arrives before the replay is already part of it, so the host only turns ready once it has it.
   */
  private async hostReady(host: Host): Promise<void> {
    host.ready = false;
    await this.started;
    // The reply callback runs synchronously as the reply is read, so output that follows it in the
    // same chunk from the pty host already finds this host ready.
    if (this.backend) { this.backend.replay(replay => this.hostInit(host, replay)); } else { this.hostInit(host, {}); }
  }

  private hostInit(host: Host, replay: Record<string, string>): void {
    if (!this.hosts.has(host)) { return; }
    host.ready = true;
    if (host.activeId && !this.layout.terms[host.activeId]) { host.activeId = undefined; }
    host.activeId ??= this.layout.activeId;
    this.post({ type: 'init', layout: { ...this.layout, activeId: host.activeId }, config: termConfig(), replay, hostKind: host.kind, parked: this.isParked(host) }, host);
    if (!this.isParked(host)) { this.lastHost ??= host; }
    if (this.layout.groups.every(g => g.termIds.length === 0)) { this.newTerminal(); } else { this.pushState(); }
  }

  private save(): void {
    if (this.saveTimer) { clearTimeout(this.saveTimer); }
    this.saveTimer = setTimeout(() => { void this.ctx.workspaceState.update(LAYOUT_KEY, this.layout); }, 250);
  }

  private onMessage(host: Host, m: FromWebview): void {
    switch (m.type) {
      case 'ready': void this.hostReady(host); break;
      case 'hostFocus': this.hostFocused(host); break;
      case 'input': {
        if (this.sessions.has(m.id)) { this.send({ t: 'input', id: m.id, data: m.data }); }
        // Typing into a waiting/finished agent means it has been answered or seen.
        const a = this.layout.terms[m.id]?.agent;
        if (a && (a.waiting || a.state === 'done') && !/^\x1b\[(?:[IO]|<[\d;]+[mM])$/.test(m.data)) {
          if (a.waiting) { delete a.waiting; } else { a.state = 'idle'; }
          this.pushState();
        } else if (a?.state === 'busy' && (m.data === '\x1b' || m.data === '\x03')) {
          // Esc / Ctrl+C interrupts the turn, and no Stop hook fires for that.
          a.state = 'idle';
          delete a.waiting;
          this.pushState();
        }
        break;
      }
      case 'resize': {
        const s = this.sessions.get(m.id);
        if (s && m.cols > 0 && m.rows > 0 && (s.cols !== m.cols || s.rows !== m.rows)) {
          s.cols = m.cols; s.rows = m.rows;
          this.send({ t: 'resize', id: m.id, cols: m.cols, rows: m.rows });
        }
        break;
      }
      case 'select': this.select(host, m.id); break;
      case 'command': void vscode.commands.executeCommand(`jadedterminal.${m.command}`, m.arg); break;
      case 'move': this.move(m.id, m.groupId, m.beforeId, m.joinId); break;
      case 'moveSplit': this.moveSplit(m.splitId, m.groupId, m.beforeId); break;
      case 'toggleSplit': {
        const sp = this.layout.splits[m.splitId];
        if (sp) { sp.collapsed = !sp.collapsed; this.pushState(); }
        break;
      }
      case 'moveGroup': this.moveGroup(m.groupId, m.rootId, m.beforeGroupId); break;
      case 'moveRoot': this.moveRoot(m.rootId, m.beforeRootId); break;
      case 'toggleRoot': {
        const r = this.root(m.rootId);
        if (r) { r.collapsed = !r.collapsed; this.pushState(); }
        break;
      }
      case 'toggleGroup': {
        const g = this.group(m.groupId);
        if (g) { g.collapsed = !g.collapsed; this.pushState(); }
        break;
      }
      case 'listWidth': this.layout.listWidth = m.width; this.save(); break;
      case 'copy': void vscode.env.clipboard.writeText(m.text); break;
      case 'paste': void vscode.env.clipboard.readText().then(text => this.post({ type: 'paste', id: m.id, text }, host)); break;
      case 'openLink': void this.openLink(m.id, m.url, m.label); break;
      case 'checkPaths': this.post({ type: 'pathsResult', reqId: m.reqId, resolved: m.paths.map(p => this.resolvePath(m.id, p) ?? this.folderPath(p) ?? null) }, host); break;
      case 'openFile': void this.openFile(m.path, m.line, m.col); break;
    }
  }

  // ---- paths / links -----------------------------------------------------------
  private resolvePath(termId: string, p: string): string | undefined {
    const tryStat = (f: string) => { try { return fs.statSync(f).isFile() ? f : undefined; } catch { return undefined; } };
    if (/^~[\\/]/.test(p)) { return tryStat(path.join(os.homedir(), p.slice(2))); }
    if (path.isAbsolute(p)) { return tryStat(p); }
    const bases = [this.layout.terms[termId]?.cwd, ...(vscode.workspace.workspaceFolders ?? []).map(f => f.uri.fsPath)];
    for (const b of bases) {
      if (!b) { continue; }
      const r = tryStat(path.resolve(b, p));
      if (r) { return r; }
    }
    return undefined;
  }

  /** An existing folder given in full (absolute or from ~). Relative words would match folders by accident. */
  private folderPath(p: string): string | undefined {
    const full = /^~[\\/]/.test(p) ? path.join(os.homedir(), p.slice(2)) : p;
    if (!path.isAbsolute(full)) { return undefined; }
    try { return fs.statSync(full).isDirectory() ? full : undefined; } catch { return undefined; }
  }

  private async openFolder(folder: string): Promise<void> {
    const dir = vscode.Uri.file(folder);
    await vscode.commands.executeCommand(vscode.workspace.getWorkspaceFolder(dir) ? 'revealInExplorer' : 'revealFileInOS', dir);
  }

  private async openFile(file: string, line?: number, col?: number): Promise<void> {
    if (this.folderPath(file)) { await this.openFolder(file); return; }
    const pos = new vscode.Position(Math.max(0, (line ?? 1) - 1), Math.max(0, (col ?? 1) - 1));
    // vscode.open picks the right editor, so images and other non-text files work too.
    await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(file),
      { selection: line ? new vscode.Range(pos, pos) : undefined, preview: false } satisfies vscode.TextDocumentShowOptions);
  }

  private async openLink(termId: string, uri: string, label?: string, how: 'default' | 'browser' | 'external' = 'default'): Promise<void> {
    const link = parseLink(uri, label, os.hostname());
    if (!link) { void vscode.window.showWarningMessage(`JadedTerminal: this kind of link is not supported: ${uri}`); return; }
    if (link.kind === 'file') {
      const file = this.resolvePath(termId, link.path);
      if (file) {
        if (how === 'browser') { await this.openInBrowser(vscode.Uri.file(file)); }
        else if (how === 'external') { await vscode.env.openExternal(vscode.Uri.file(file)); }
        else { await this.openFile(file, link.line, link.col); }
        return;
      }
      if (path.isAbsolute(link.path) && fs.existsSync(link.path)) {
        await this.openFolder(link.path);
        return;
      }
      void vscode.window.showWarningMessage(`JadedTerminal: file not found: ${link.path}`);
      return;
    }
    const inEditor = how === 'browser'
      || (how === 'default' && vscode.workspace.getConfiguration('jadedterminal').get<string>('openWebLinksIn') !== 'external');
    if (link.kind === 'web' && inEditor) {
      // VS Code's integrated browser. Older versions lack it, and desktop-only: fall back to the system browser.
      try { await vscode.commands.executeCommand('workbench.action.browser.open', link.url); return; } catch { /* not available */ }
    }
    await vscode.env.openExternal(vscode.Uri.parse(link.url));
  }

  /** Show a local page in VS Code's integrated browser, or the system's default app where there is none. */
  private async openInBrowser(file: vscode.Uri): Promise<void> {
    try { await vscode.commands.executeCommand('workbench.action.browser.openFile', file); }
    catch { await vscode.env.openExternal(file); }
  }

  /** The file or folder a link points at, or undefined (with a message) when it is gone. */
  private linkPath(arg: LinkArg): string | undefined {
    const link = parseLink(arg.linkUrl, arg.linkLabel, os.hostname());
    if (link?.kind !== 'file') { return undefined; }
    const file = this.resolvePath(arg.linkTermId, link.path) ?? (path.isAbsolute(link.path) && fs.existsSync(link.path) ? link.path : undefined);
    if (!file) { void vscode.window.showWarningMessage(`JadedTerminal: file not found: ${link.path}`); }
    return file;
  }

  // ---- terminals ---------------------------------------------------------------
  /** Start a shell for terminal `id`. Failures arrive later as an 'exit' carrying an error. */
  private spawn(id: string, profile: ResolvedProfile, cwd: string, command?: string): boolean {
    const s = new Session(id, profile.path);
    s.command = command;
    this.sessions.set(id, s);
    const maxReplay = vscode.workspace.getConfiguration('jadedterminal').get<number>('scrollbackReplayChars') ?? 2_000_000;
    // The pipe the hook reports to is only known once connected, so build the env at send time.
    const go = () => {
      if (this.sessions.get(id) !== s || !this.backend) { return; }
      this.backend.send({
        t: 'spawn', id, file: profile.path, args: profile.args, cwd, cols: s.cols, rows: s.rows, maxReplay,
        env: { ...buildEnv(profile), JADEDTERMINAL_TERM_ID: id, JADEDTERMINAL_PIPE: this.backend.hookPipe },
      });
    };
    if (this.backend) { go(); } else { void this.started.then(go); }
    return true;
  }

  newTerminal(opts: {
    groupId?: string; profile?: ResolvedProfile; cwd?: string; name?: string; exactName?: boolean;
    icon?: string; color?: string; command?: string; reveal?: boolean; splitId?: string;
    userIcon?: boolean; userColor?: boolean;
  } = {}): string | undefined {
    const profile = opts.profile ?? defaultProfile();
    if (!profile) { void vscode.window.showErrorMessage('JadedTerminal: no shell profile found.'); return undefined; }
    let group = opts.groupId ? this.group(opts.groupId) : undefined;
    if (!group && this.layout.activeId) { group = this.groupOf(this.layout.activeId); }
    if (!group) { group = this.layout.groups[0] ?? this.addGroup('Terminals'); }
    const root = this.rootOfGroup(group);
    if (root) { root.collapsed = false; }
    const id = uid('t');
    const cwd = opts.cwd && fs.existsSync(opts.cwd) ? opts.cwd : defaultCwd();
    const used = new Set(Object.values(this.layout.terms).map(t => t.name));
    const base = opts.name ?? (path.basename(cwd) || profile.name);
    let name = base;
    if (!opts.exactName) { for (let i = 2; used.has(name); i++) { name = `${base} ${i}`; } }
    const meta: TermMeta = {
      id, name, icon: opts.icon ?? profile.icon ?? 'terminal', color: opts.color ?? profile.color, cwd, profile: profile.name,
      command: opts.command,
      splitId: opts.splitId,
    };
    // Always explicit, so normalize() can tell these apart from terminals saved before the flags existed.
    meta.userIcon = !!opts.userIcon;
    meta.userColor = !!opts.userColor;
    if (!this.spawn(id, profile, cwd, opts.command)) { return undefined; }
    this.layout.terms[id] = meta;
    group.termIds.push(id);
    group.collapsed = false;
    this.layout.activeId = id;
    if (this.lastHost) { this.lastHost.activeId = id; }
    this.pushState();
    if (opts.reveal !== false) { void this.reveal(); }
    return id;
  }

  /** Split a terminal: the terminal's row becomes a split node holding it and a new terminal beside it. */
  private splitTerminal(termId: string): void {
    const t = this.layout.terms[termId];
    const g = this.groupOf(termId);
    if (!t || !g) { return; }
    let sid = t.splitId;
    if (!sid || !this.layout.splits[sid]) {
      sid = uid('s');
      this.layout.splits[sid] = { id: sid, name: t.name, collapsed: false };
      t.splitId = sid;
    }
    this.layout.splits[sid].collapsed = false;
    const profile = (t.profile && getProfiles()[t.profile]) || defaultProfile();
    this.newTerminal({ groupId: g.id, profile, cwd: t.cwd, color: t.color, userColor: t.userColor, splitId: sid });
  }

  private splitArg(arg: unknown): Split | undefined {
    const sid = (arg as { splitId?: string } | undefined)?.splitId
      ?? (this.layout.activeId ? this.layout.terms[this.layout.activeId]?.splitId : undefined);
    return sid ? this.layout.splits[sid] : undefined;
  }

  private splitMembers(sid: string): string[] {
    return this.layout.groups.flatMap(g => g.termIds).filter(id => this.layout.terms[id]?.splitId === sid);
  }

  // ---- presets -------------------------------------------------------------------
  private presets(): Preset[] {
    const raw = vscode.workspace.getConfiguration('jadedterminal').get<Preset[]>('presets') ?? [];
    return Array.isArray(raw) ? raw.filter(p => p && typeof p.name === 'string' && Array.isArray(p.groups)) : [];
  }

  private async writePresets(list: Preset[]): Promise<void> {
    await vscode.workspace.getConfiguration('jadedterminal').update('presets', list, vscode.ConfigurationTarget.Global);
  }

  snapshotGroup(g: Group): PresetGroup {
    return {
      name: g.name,
      terminals: g.termIds.map(id => this.layout.terms[id]).filter(Boolean).map(t => {
        const pt: PresetTerminal = { name: t.name, cwd: t.cwd, icon: t.icon };
        if (t.color) { pt.color = t.color; }
        if (t.profile) { pt.profile = t.profile; }
        if (t.command) { pt.command = t.command; }
        if (t.userIcon) { pt.userIcon = true; }
        if (t.userColor) { pt.userColor = true; }
        if (t.splitId && this.layout.splits[t.splitId]) { pt.split = t.splitId; pt.splitName = this.layout.splits[t.splitId].name; }
        return pt;
      }),
    };
  }

  private async savePreset(root: Root): Promise<void> {
    const groups = this.groupsOf(root).filter(g => g.termIds.length);
    if (!groups.length) {
      void vscode.window.showWarningMessage(`JadedTerminal: nothing to save, "${root.name}" has no terminals.`);
      return;
    }
    const name = await vscode.window.showInputBox({ prompt: 'Preset name (saves every group in this layout)', value: root.preset ?? root.name });
    if (!name) { return; }
    const list = this.presets();
    const existing = list.findIndex(p => p.name === name);
    if (existing >= 0) {
      const ok = await vscode.window.showWarningMessage(`Preset "${name}" already exists. Replace it?`, { modal: true }, 'Replace');
      if (!ok) { return; }
    }
    const preset: Preset = { name, groups: groups.map(g => this.snapshotGroup(g)) };
    if (existing >= 0) { list[existing] = preset; } else { list.push(preset); }
    await this.writePresets(list);
    root.preset = name;
    root.name = name;
    this.pushState();
    const count = preset.groups.reduce((n, g) => n + g.terminals.length, 0);
    void vscode.window.showInformationMessage(
      `JadedTerminal: saved preset "${name}" (${preset.groups.length} group${preset.groups.length === 1 ? '' : 's'}, ${count} terminal${count === 1 ? '' : 's'}).`);
  }

  loadPreset(preset: Preset): void {
    const profiles = getProfiles();
    let firstId: string | undefined;
    const root = this.addRoot(preset.name);
    root.preset = preset.name;
    for (const pg of preset.groups) {
      const g = this.addGroup(pg.name || preset.name, root.id);
      const splitIds = new Map<string, string>();
      for (const t of pg.terminals) {
        let splitId: string | undefined;
        if (t.split) {
          splitId = splitIds.get(t.split);
          if (!splitId) {
            splitId = uid('s');
            splitIds.set(t.split, splitId);
            this.layout.splits[splitId] = { id: splitId, name: t.splitName ?? t.name, collapsed: false };
          }
        }
        const profile = (t.profile && profiles[t.profile]) || defaultProfile();
        if (t.cwd && !fs.existsSync(t.cwd)) {
          void vscode.window.showWarningMessage(`JadedTerminal: "${t.name}" path no longer exists (${t.cwd}); opened in the default folder.`);
        }
        this.newTerminal({
          groupId: g.id, profile, cwd: t.cwd, name: t.name, exactName: true,
          icon: t.icon, color: t.color, command: t.command, reveal: false, splitId,
          // Presets saved before these flags existed: a colour, or an icon other than the profile's, was picked by hand.
          userIcon: t.userIcon ?? (!!t.icon && t.icon !== profile.icon),
          userColor: t.userColor ?? !!t.color,
        });
        firstId ??= this.layout.activeId;
      }
    }
    if (firstId) {
      this.layout.activeId = firstId;
      if (this.lastHost) { this.lastHost.activeId = firstId; }
    }
    this.pushState();
    void this.reveal();
  }

  private async pickPreset(): Promise<void> {
    type Item = vscode.QuickPickItem & { preset?: Preset; action?: 'save' | 'edit' };
    const del: vscode.QuickInputButton = { iconPath: new vscode.ThemeIcon('trash'), tooltip: 'Delete preset' };
    const qp = vscode.window.createQuickPick<Item>();
    const build = () => {
      const items: Item[] = this.presets().map(p => {
        const terms = p.groups.flatMap(g => g.terminals);
        return {
          label: `$(layers) ${p.name}`,
          description: `${terms.length} terminal${terms.length === 1 ? '' : 's'}${p.groups.length > 1 ? ` in ${p.groups.length} groups` : ''}`,
          detail: terms.map(t => t.name).join(' · '),
          preset: p,
          buttons: [del],
        };
      });
      items.push(
        { label: '', kind: vscode.QuickPickItemKind.Separator },
        { label: '$(save) Save current layout as preset...', action: 'save' },
        { label: '$(json) Edit presets in settings.json', action: 'edit' },
      );
      qp.items = items;
    };
    qp.placeholder = 'Open a saved layout';
    qp.matchOnDetail = true;
    build();
    qp.onDidTriggerItemButton(async e => {
      const p = e.item.preset;
      if (!p) { return; }
      await this.writePresets(this.presets().filter(x => x.name !== p.name));
      build();
    });
    qp.onDidAccept(() => {
      const item = qp.selectedItems[0];
      qp.hide();
      if (!item) { return; }
      if (item.preset) { this.loadPreset(item.preset); }
      else if (item.action === 'save') { void vscode.commands.executeCommand('jadedterminal.saveLayoutPreset'); }
      else if (item.action === 'edit') { void vscode.commands.executeCommand('workbench.action.openSettingsJson', { revealSetting: { key: 'jadedterminal.presets' } }); }
    });
    qp.onDidHide(() => qp.dispose());
    qp.show();
  }

  private async reveal(): Promise<void> {
    const host = this.lastHost && !this.isParked(this.lastHost) ? this.lastHost : this.editorHosts()[0];
    if (!host) { await vscode.commands.executeCommand('jadedterminal.view.focus'); return; }
    if (host.panel) { host.panel.reveal(undefined, false); }
    else if (host.view) { host.view.show(true); }
    this.post({ type: 'focus', id: host.activeId }, host);
  }

  /** Make sure every group belongs to an existing root (also migrates layouts saved before roots existed). */
  private normalize(): void {
    const l = this.layout;
    if (!Array.isArray(l.roots)) { l.roots = []; }
    if (!l.splits || typeof l.splits !== 'object') { l.splits = {}; }
    const ids = new Set(l.roots.map(r => r.id));
    for (const g of l.groups) {
      if (!g.rootId || !ids.has(g.rootId)) {
        const root = l.roots[0] ?? this.addRoot(vscode.workspace.name ?? 'Terminals');
        ids.add(root.id);
        g.rootId = root.id;
      }
    }
    // Terminals saved before userIcon/userColor existed: only the user could set a colour or a non-profile icon then.
    let profiles: Record<string, ResolvedProfile> | undefined;
    for (const t of Object.values(l.terms ?? {})) {
      if (t.userColor === undefined) { t.userColor = !!t.color; }
      if (t.userIcon === undefined) {
        profiles ??= getProfiles();
        t.userIcon = !!t.icon && t.icon !== ((t.profile && profiles[t.profile]?.icon) ?? 'terminal');
      }
    }
  }

  private addRoot(name: string): Root {
    const r: Root = { id: uid('r'), name, collapsed: false };
    this.layout.roots.push(r);
    return r;
  }

  private root(id: string | undefined): Root | undefined {
    return this.layout.roots.find(r => r.id === id);
  }

  private rootOfGroup(g: Group): Root | undefined {
    return this.root(g.rootId);
  }

  private groupsOf(root: Root): Group[] {
    return this.layout.groups.filter(g => g.rootId === root.id);
  }

  private addGroup(name: string, rootId?: string): Group {
    let root = this.root(rootId);
    if (!root && this.layout.activeId) { const ag = this.groupOf(this.layout.activeId); root = ag && this.rootOfGroup(ag); }
    root ??= this.layout.roots[0] ?? this.addRoot(vscode.workspace.name ?? 'Terminals');
    const g: Group = { id: uid('g'), name, collapsed: false, termIds: [], rootId: root.id };
    // Insert after the root's last group so the flat array stays ordered by root.
    const siblings = this.groupsOf(root);
    const last = siblings[siblings.length - 1];
    const at = last ? this.layout.groups.indexOf(last) + 1 : this.layout.groups.length;
    this.layout.groups.splice(at, 0, g);
    root.collapsed = false;
    return g;
  }

  private group(id: string | undefined): Group | undefined {
    return this.layout.groups.find(g => g.id === id);
  }

  private groupOf(termId: string): Group | undefined {
    return this.layout.groups.find(g => g.termIds.includes(termId));
  }

  private select(host: Host, id: string): void {
    if (!this.layout.terms[id]) { return; }
    host.activeId = id;
    this.layout.activeId = id;
    this.lastHost = host;
    const a = this.layout.terms[id].agent;
    if (a?.state === 'done') { a.state = 'idle'; }
    this.pushState();
  }

  // ---- agent hooks (Claude Code / Codex) ---------------------------------------
  /** Is this terminal on screen in some JadedTerminal view right now? */
  private isShown(id: string): boolean {
    return [...this.hosts].some(h => h.activeId === id && (h.view?.visible || h.panel?.visible) && !this.isParked(h));
  }

  private onAgentEvent(m: { termId?: string; agent?: string; event?: string; kind?: string; name?: string; session?: string; cwd?: string; icon?: unknown; color?: unknown; background?: unknown }): void {
    const t = m.termId ? this.layout.terms[m.termId] : undefined;
    if (!t) { return; }
    // Remember the conversation so a restarted shell can reopen it; forget it once it ends.
    if (m.event === 'SessionEnd') {
      if (t.resume) { delete t.resume; this.save(); }
    } else if (m.event && m.event !== 'rename' && m.event !== 'style' && typeof m.session === 'string' && m.session && m.agent) {
      // Resuming is per directory, so keep the directory the session was first seen in; a later
      // event may report wherever the agent has cd'd to since.
      const same = t.resume?.session === m.session && t.resume.agent === m.agent;
      const cwd = same && t.resume?.cwd ? t.resume.cwd : (typeof m.cwd === 'string' && m.cwd ? m.cwd : undefined);
      if (!same || t.resume?.cwd !== cwd) {
        t.resume = { agent: m.agent, session: m.session, cwd };
        this.save();
      }
    }
    if (m.event === 'rename') {
      const name = String(m.name ?? '').trim().slice(0, 60);
      if (!name || t.userNamed || t.name === name) { return; }
      t.name = name;
      this.pushState();
      return;
    }
    if (m.event === 'style') {
      // Agents may fill in an icon / colour the user left blank, never one the user picked.
      let changed = false;
      const icon = typeof m.icon === 'string' ? m.icon.trim().replace(/^\$\(|\)$/g, '') : '';
      if (icon && !t.userIcon && t.icon !== icon && this.codiconList().includes(icon)) { t.icon = icon; changed = true; }
      const color = typeof m.color === 'string' ? agentColor(m.color) : undefined;
      if (color !== undefined && !t.userColor && t.color !== (color || undefined)) {
        if (color) { t.color = color; } else { delete t.color; }
        changed = true;
      }
      if (changed) { this.pushState(); }
      return;
    }
    // Activity (state) and "asked for the user" (waiting) are separate: an agent can be mid-turn, or
    // have background work running, and still be waiting on a permission prompt.
    const cur = t.agent?.state === 'waiting' ? 'busy' : t.agent?.state;
    let state: AgentState | undefined | null;
    let waiting = !!t.agent?.waiting || t.agent?.state === 'waiting';
    switch (m.event) {
      case 'SessionStart': state = cur ?? 'idle'; break;
      case 'UserPromptSubmit': state = 'busy'; waiting = false; break;
      case 'PermissionRequest': state = cur === 'background' ? cur : 'busy'; waiting = true; break;
      case 'Notification':
        if (m.kind === 'permission_prompt' || m.kind === 'elicitation_dialog') { state = cur === 'background' ? cur : 'busy'; waiting = true; }
        break;
      case 'Stop':
        state = typeof m.background === 'number' && m.background > 0 ? 'background' : this.isShown(t.id) ? 'idle' : 'done';
        waiting = false;
        break;
      case 'Interrupt': state = 'idle'; waiting = false; break;
      case 'SessionEnd': state = null; break;
    }
    if (state === undefined) { return; }
    if (state === null) {
      if (!t.agent) { return; }
      delete t.agent;
    } else {
      if (t.agent?.state === state && !!t.agent.waiting === waiting) { return; }
      t.agent = { name: m.agent ?? t.agent?.name ?? 'agent', state, ...(waiting ? { waiting } : {}) };
    }
    this.pushState();
  }

  private removeTerm(id: string, remember = true): void {
    const g = this.groupOf(id);
    let next: string | undefined;
    if (g) {
      const idx = g.termIds.indexOf(id);
      g.termIds.splice(idx, 1);
      const meta = this.layout.terms[id];
      if (remember && meta) {
        const sid = meta.splitId;
        this.rememberClosed({
          meta, groupId: g.id, beforeId: g.termIds[idx],
          splitWith: sid ? g.termIds.find(x => this.layout.terms[x]?.splitId === sid) : undefined,
          closedAt: Date.now(),
        });
      }
      // A split's members are contiguous: stay inside the closed terminal's split while it has
      // members left (the one after it, else the one before), so closing its last pane doesn't
      // jump to whatever follows the split. Otherwise the next terminal in the group, else the previous.
      const sid = this.layout.terms[id]?.splitId;
      const inSplit = (x: string | undefined) => !!x && !!sid && this.layout.terms[x]?.splitId === sid;
      next = inSplit(g.termIds[idx]) ? g.termIds[idx]
        : inSplit(g.termIds[idx - 1]) ? g.termIds[idx - 1]
        : g.termIds[Math.min(idx, g.termIds.length - 1)];
    }
    delete this.layout.terms[id];
    // Stay in the same group; only if it is now empty, go to the nearest group in the same layout, then anywhere.
    let fallback = next;
    if (!fallback && g) {
      const gs = this.layout.groups;
      const at = gs.indexOf(g);
      const near = [...gs.slice(at + 1), ...gs.slice(0, at).reverse()];
      fallback = near.find(x => x.rootId === g.rootId && x.termIds.length)?.termIds[0];
    }
    fallback ??= this.layout.groups.flatMap(x => x.termIds)[0];
    if (this.layout.activeId === id) { this.layout.activeId = fallback; }
    for (const h of this.hosts) { if (h.activeId === id) { h.activeId = fallback; } }
    this.pushState();
  }

  private rememberClosed(c: ClosedTerm): void {
    const { agent: _agent, ...meta } = c.meta;
    this.closed = [{ ...c, meta }, ...this.closed.filter(x => x.meta.id !== meta.id)].slice(0, MAX_CLOSED);
    void this.ctx.workspaceState.update(CLOSED_KEY, this.closed);
  }

  /** Reopen a closed terminal with its name, icon, colour and folder, in its old place, resuming its agent conversation. */
  private reopenClosed(c: ClosedTerm): void {
    this.closed = this.closed.filter(x => x !== c);
    void this.ctx.workspaceState.update(CLOSED_KEY, this.closed);
    const t = c.meta;
    const resumeAgents = vscode.workspace.getConfiguration('jadedterminal').get<boolean>('resumeAgents') ?? true;
    const r = resumeAgents && t.resume ? t.resume : undefined;
    const command = (r ? resumeCommand(r) : undefined) ?? t.command;
    const cwd = command && r?.cwd && fs.existsSync(r.cwd) ? r.cwd : t.cwd;
    const profile = (t.profile && getProfiles()[t.profile]) || defaultProfile();
    const id = this.newTerminal({
      groupId: this.group(c.groupId) ? c.groupId : undefined, profile, cwd, name: t.name, exactName: true,
      icon: t.icon, color: t.color, userIcon: t.userIcon, userColor: t.userColor, command,
    });
    if (!id) { return; }
    const meta = this.layout.terms[id];
    meta.userNamed = t.userNamed;
    if (t.resume) { meta.resume = t.resume; }
    if (t.command) { meta.command = t.command; }
    const g = this.groupOf(id);
    if (!g) { return; }
    if (c.splitWith && this.groupOf(c.splitWith) && this.layout.terms[c.splitWith]?.splitId) {
      this.move(id, this.groupOf(c.splitWith)!.id, undefined, c.splitWith);
    } else if (c.beforeId && this.groupOf(c.beforeId) === g) {
      this.move(id, g.id, c.beforeId);
    }
    this.save();
  }

  private async pickClosed(): Promise<void> {
    if (!this.closed.length) { void vscode.window.showInformationMessage('JadedTerminal: no recently closed terminals.'); return; }
    const ago = (ms: number) => {
      const m = Math.round((Date.now() - ms) / 60_000);
      return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 1440 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`;
    };
    const items = this.closed.map(c => ({
      label: `$(${c.meta.icon || 'terminal'}) ${c.meta.name}`,
      description: [c.meta.resume ? `resumes ${c.meta.resume.agent}` : '', ago(c.closedAt)].filter(Boolean).join(' · '),
      detail: c.meta.cwd,
      c,
    }));
    const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Restore a recently closed terminal', matchOnDetail: true });
    if (pick) { this.reopenClosed(pick.c); }
  }

  /**
   * Move a terminal. With joinId it splits with that terminal (or joins its split);
   * otherwise it is placed before beforeId and belongs to a split only if dropped between two of its panes.
   */
  private move(id: string, groupId: string, beforeId?: string, joinId?: string): void {
    const { terms, splits } = this.layout;
    const to = this.group(groupId);
    const from = this.groupOf(id);
    const t = terms[id];
    if (!to || !from || !t || id === beforeId || id === joinId) { return; }
    from.termIds.splice(from.termIds.indexOf(id), 1);
    const target = joinId ? terms[joinId] : undefined;
    const targetGroup = joinId ? this.groupOf(joinId) : undefined;
    if (target && targetGroup) {
      if (!target.splitId || !splits[target.splitId]) {
        const sid = uid('s');
        splits[sid] = { id: sid, name: target.name, collapsed: false };
        target.splitId = sid;
      }
      t.splitId = target.splitId;
      targetGroup.termIds.splice(targetGroup.termIds.indexOf(joinId!) + 1, 0, id);
    } else {
      const at = beforeId ? to.termIds.indexOf(beforeId) : -1;
      const idx = at >= 0 ? at : to.termIds.length;
      const prev = terms[to.termIds[idx - 1]];
      const next = at >= 0 ? terms[beforeId!] : undefined;
      t.splitId = prev?.splitId && prev.splitId === next?.splitId ? prev.splitId : undefined;
      to.termIds.splice(idx, 0, id);
    }
    this.pushState();
  }

  /** Move a whole split (all its panes) before beforeId, or to the end of the group. */
  private moveSplit(sid: string, groupId: string, beforeId?: string): void {
    const to = this.group(groupId);
    if (!to || !this.layout.splits[sid]) { return; }
    const ids = this.splitMembers(sid);
    if (beforeId && ids.includes(beforeId)) { return; }
    for (const g of this.layout.groups) { g.termIds = g.termIds.filter(x => !ids.includes(x)); }
    let idx = beforeId ? to.termIds.indexOf(beforeId) : -1;
    if (idx < 0) { idx = to.termIds.length; }
    // Never land inside another split: back up to the start of that split.
    const other = this.layout.terms[to.termIds[idx]]?.splitId;
    if (other) { while (idx > 0 && this.layout.terms[to.termIds[idx - 1]]?.splitId === other) { idx--; } }
    to.termIds.splice(idx, 0, ...ids);
    this.pushState();
  }

  private moveGroup(groupId: string, rootId: string, beforeGroupId?: string): void {
    const gs = this.layout.groups;
    const i = gs.findIndex(g => g.id === groupId);
    const root = this.root(rootId);
    if (i < 0 || !root || groupId === beforeGroupId) { return; }
    const [g] = gs.splice(i, 1);
    g.rootId = root.id;
    let at = beforeGroupId ? gs.findIndex(x => x.id === beforeGroupId) : -1;
    if (at < 0) {
      const siblings = gs.filter(x => x.rootId === root.id);
      at = siblings.length ? gs.indexOf(siblings[siblings.length - 1]) + 1 : gs.length;
    }
    gs.splice(at, 0, g);
    root.collapsed = false;
    this.pushState();
  }

  private moveRoot(rootId: string, beforeRootId?: string): void {
    const rs = this.layout.roots;
    const i = rs.findIndex(r => r.id === rootId);
    if (i < 0 || rootId === beforeRootId) { return; }
    const [r] = rs.splice(i, 1);
    const at = beforeRootId ? rs.findIndex(x => x.id === beforeRootId) : -1;
    if (at >= 0) { rs.splice(at, 0, r); } else { rs.push(r); }
    this.pushState();
  }

  // ---- commands ------------------------------------------------------------------
  /** Commands may be called from the palette (no arg), the webview context menu ({termId}) or our own buttons. */
  private termArg(arg: unknown): string | undefined {
    const id = (arg as { termId?: string } | undefined)?.termId ?? this.layout.activeId;
    return id && this.layout.terms[id] ? id : undefined;
  }

  /** Every terminal a command targets: a multi-selection ({termIds}), then a single {termId}, then the active one. */
  private termsArg(arg: unknown): string[] {
    const ids = (arg as { termIds?: unknown } | undefined)?.termIds;
    if (Array.isArray(ids)) {
      const live = ids.filter((x): x is string => typeof x === 'string' && !!this.layout.terms[x]);
      if (live.length) { return live; }
    }
    const one = this.termArg(arg);
    return one ? [one] : [];
  }

  /** Codicon names for the icon picker and for checking icons agents ask for. */
  private codiconList(): string[] {
    if (!this.codicons) {
      try {
        this.codicons = JSON.parse(fs.readFileSync(path.join(this.ctx.extensionPath, 'dist', 'codicons.json'), 'utf8')) as string[];
      } catch { this.codicons = []; }
    }
    return this.codicons;
  }

  /** Colour picker shared by single, multi-select and whole-group changes. undefined = cancelled; null = reset to blank. */
  private async pickColor(current: string | undefined, placeHolder: string): Promise<{ color?: string; manual: boolean } | undefined> {
    const items = [
      ...COLORS.map(c => ({ label: c.label, id: c.id, reset: false })),
      { label: 'Custom hex colour...', id: '#', reset: false },
      { label: 'Reset (no colour, let Claude/Codex pick)', id: undefined, reset: true },
    ];
    const pick = await vscode.window.showQuickPick(items, { placeHolder });
    if (!pick) { return undefined; }
    if (pick.reset) { return { color: undefined, manual: false }; }
    let color = pick.id;
    if (color === '#') {
      color = await vscode.window.showInputBox({
        prompt: 'Hex colour, e.g. #ff8800',
        value: current?.startsWith('#') ? current : '#',
        validateInput: v => /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(v) ? undefined : 'Use #rgb or #rrggbb',
      });
      if (!color) { return undefined; }
    }
    return { color, manual: true };
  }

  /** Icon picker shared by single, multi-select and whole-group changes. */
  private async pickIcon(current: string | undefined, placeHolder: string): Promise<{ icon?: string; manual: boolean } | undefined> {
    const reset = { label: '$(discard) Reset (profile icon, let Claude/Codex pick)', icon: undefined as string | undefined, reset: true };
    const items = [reset, ...this.codiconList().map(n => ({ label: `$(${n}) ${n}`, icon: n as string | undefined, reset: false, picked: n === current }))];
    const pick = await vscode.window.showQuickPick(items, { placeHolder });
    if (!pick) { return undefined; }
    return pick.reset ? { manual: false } : { icon: pick.icon, manual: true };
  }

  private applyColor(ids: string[], r: { color?: string; manual: boolean }): void {
    for (const id of ids) {
      const t = this.layout.terms[id]; if (!t) { continue; }
      if (r.color) { t.color = r.color; } else { delete t.color; }
      t.userColor = r.manual;
    }
    this.pushState();
  }

  private applyIcon(ids: string[], r: { icon?: string; manual: boolean }): void {
    const profiles = r.icon ? {} : getProfiles();
    for (const id of ids) {
      const t = this.layout.terms[id]; if (!t) { continue; }
      t.icon = r.icon ?? (t.profile && profiles[t.profile]?.icon) ?? 'terminal';
      t.userIcon = r.manual;
    }
    this.pushState();
  }

  private rootArg(arg: unknown): Root | undefined {
    const rid = (arg as { rootId?: string } | undefined)?.rootId;
    const fromActive = this.layout.activeId ? this.groupOf(this.layout.activeId) : undefined;
    return this.root(rid) ?? (fromActive && this.rootOfGroup(fromActive)) ?? this.layout.roots[0];
  }

  private groupArg(arg: unknown): Group | undefined {
    const gid = (arg as { groupId?: string } | undefined)?.groupId;
    return this.group(gid) ?? (this.layout.activeId ? this.groupOf(this.layout.activeId) : undefined);
  }

  registerCommands(): void {
    const reg = (name: string, fn: (arg?: unknown) => unknown) =>
      this.disposables.push(vscode.commands.registerCommand(`jadedterminal.${name}`, fn));

    reg('newTerminal', () => this.newTerminal());
    reg('openInEditor', () => { this.openEditor(); });
    reg('openInNewWindow', async () => {
      const panel = this.openEditor();
      panel.reveal(undefined, false);
      // Let the tab become the active editor, then pop it out into its own floating window.
      await new Promise(r => setTimeout(r, 150));
      await vscode.commands.executeCommand('workbench.action.moveEditorToNewWindow');
    });
    reg('moveToPanel', () => this.moveToPanel());
    reg('openBrowser', async () => {
      // Without a URL this opens an empty browser tab. Older versions lack it: Simple Browser asks for a URL instead.
      try { await vscode.commands.executeCommand('workbench.action.browser.open'); }
      catch { await vscode.commands.executeCommand('simpleBrowser.show'); }
    });
    reg('split', arg => {
      const id = this.termArg(arg);
      if (id) { this.splitTerminal(id); } else { this.newTerminal(); }
    });
    reg('unsplit', arg => {
      const sp = this.splitArg(arg); if (!sp) { return; }
      for (const id of this.splitMembers(sp.id)) { delete this.layout.terms[id].splitId; }
      delete this.layout.splits[sp.id];
      this.pushState();
    });
    reg('renameSplit', async arg => {
      const sp = this.splitArg(arg); if (!sp) { return; }
      const name = await vscode.window.showInputBox({ prompt: 'Split name', value: sp.name });
      if (name && this.layout.splits[sp.id]) { sp.name = name; this.pushState(); }
    });
    reg('killSplit', async arg => {
      const sp = this.splitArg(arg); if (!sp) { return; }
      for (const id of this.splitMembers(sp.id)) { await vscode.commands.executeCommand('jadedterminal.kill', { termId: id }); }
    });
    reg('showEditor', () => { this.editorHosts()[0]?.panel?.reveal(undefined, false); });
    reg('openPreset', () => this.pickPreset());
    reg('saveLayoutPreset', arg => {
      const r = this.rootArg(arg);
      if (!r) { void vscode.window.showWarningMessage('JadedTerminal: no layout to save.'); return; }
      return this.savePreset(r);
    });
    reg('newLayout', async () => {
      const name = await vscode.window.showInputBox({ prompt: 'Layout name', value: `Layout ${this.layout.roots.length + 1}` });
      if (!name) { return; }
      const r = this.addRoot(name);
      this.addGroup('Terminals', r.id);
      this.pushState();
    });
    reg('renameLayout', async arg => {
      const r = this.rootArg(arg); if (!r) { return; }
      const name = await vscode.window.showInputBox({ prompt: 'Layout name', value: r.name });
      if (name) { r.name = name; this.pushState(); }
    });
    reg('closeLayout', async arg => {
      const r = this.rootArg(arg); if (!r) { return; }
      const groups = this.groupsOf(r);
      const ids = groups.flatMap(g => g.termIds);
      if (ids.length) {
        const ok = await vscode.window.showWarningMessage(
          `Close layout "${r.name}"? Its ${ids.length} terminal(s) will be killed.`,
          { modal: true, detail: r.preset ? `The saved preset "${r.preset}" is kept.` : 'This layout has not been saved as a preset.' },
          'Close Layout');
        if (!ok) { return; }
      }
      for (const id of ids) { await vscode.commands.executeCommand('jadedterminal.kill', { termId: id }); }
      this.layout.groups = this.layout.groups.filter(g => g.rootId !== r.id);
      this.layout.roots = this.layout.roots.filter(x => x !== r);
      this.pushState();
    });
    reg('openInJadedTerminal', async (arg?: unknown) => {
      // Explorer passes the clicked Uri; from the palette fall back to the active editor's file.
      const uri = arg instanceof vscode.Uri ? arg : vscode.window.activeTextEditor?.document.uri;
      if (!uri || uri.scheme !== 'file') { void vscode.window.showWarningMessage('JadedTerminal: select a file or folder on disk.'); return; }
      let dir = uri.fsPath;
      try {
        const stat = await vscode.workspace.fs.stat(uri);
        if (!(stat.type & vscode.FileType.Directory)) { dir = path.dirname(dir); }
      } catch { dir = path.dirname(dir); }
      this.newTerminal({ cwd: dir, name: path.basename(dir) || dir });
    });
    reg('newTerminalInGroup', arg => this.newTerminal({ groupId: this.groupArg(arg)?.id }));
    reg('newTerminalWithProfile', async () => {
      const profiles = getProfiles();
      const pick = await vscode.window.showQuickPick(
        Object.values(profiles).map(p => ({ label: `$(${p.icon ?? 'terminal'}) ${p.name}`, description: p.path, profile: p })),
        { placeHolder: 'Select a terminal profile' });
      if (pick) { this.newTerminal({ profile: pick.profile }); }
    });
    reg('newGroup', async arg => {
      const root = this.rootArg(arg);
      const name = await vscode.window.showInputBox({ prompt: root ? `New group in "${root.name}"` : 'Group name', value: `Group ${this.layout.groups.length + 1}` });
      if (!name) { return; }
      const g = this.addGroup(name, root?.id);
      this.pushState();
      const create = await vscode.window.showInformationMessage(`Group "${name}" created.`, 'Add Terminal');
      if (create) { this.newTerminal({ groupId: g.id }); }
    });
    reg('rename', async arg => {
      const id = this.termArg(arg); if (!id) { return; }
      const t = this.layout.terms[id];
      const name = await vscode.window.showInputBox({
        prompt: 'Terminal name (leave empty to go back to the folder name and let Claude/Codex name it)', value: t.name,
      });
      if (name === undefined || !this.layout.terms[id]) { return; }
      if (name.trim()) { t.name = name.trim(); t.userNamed = true; }
      else { t.name = path.basename(t.cwd) || t.profile || t.name; t.userNamed = false; }
      this.pushState();
    });
    const plural = (ids: string[]) => ids.length === 1 ? 'Terminal' : `${ids.length} terminals`;
    reg('changeColor', async arg => {
      const ids = this.termsArg(arg); if (!ids.length) { return; }
      const r = await this.pickColor(this.layout.terms[ids[0]]?.color, `${plural(ids)} colour (used for the border)`);
      if (r) { this.applyColor(ids, r); }
    });
    reg('changeIcon', async arg => {
      const ids = this.termsArg(arg); if (!ids.length) { return; }
      const r = await this.pickIcon(this.layout.terms[ids[0]]?.icon, `${plural(ids)} icon`);
      if (r) { this.applyIcon(ids, r); }
    });
    reg('changeGroupColor', async arg => {
      const g = this.groupArg(arg); if (!g?.termIds.length) { return; }
      const r = await this.pickColor(undefined, `Colour for all ${g.termIds.length} terminal(s) in "${g.name}"`);
      if (r) { this.applyColor([...g.termIds], r); }
    });
    reg('changeGroupIcon', async arg => {
      const g = this.groupArg(arg); if (!g?.termIds.length) { return; }
      const r = await this.pickIcon(undefined, `Icon for all ${g.termIds.length} terminal(s) in "${g.name}"`);
      if (r) { this.applyIcon([...g.termIds], r); }
    });
    reg('moveToGroup', async arg => {
      const ids = this.termsArg(arg); if (!ids.length) { return; }
      const id = ids[0];
      const current = this.groupOf(id);
      const items: (vscode.QuickPickItem & { gid?: string })[] = [
        ...this.layout.groups.filter(g => g !== current).map(g => ({ label: `$(folder) ${g.name}`, description: this.rootOfGroup(g)?.name, gid: g.id })),
        { label: '$(new-folder) New group...' },
      ];
      const pick = await vscode.window.showQuickPick(items, { placeHolder: 'Move terminal to group' });
      if (!pick) { return; }
      let gid = pick.gid;
      if (!gid) {
        const name = await vscode.window.showInputBox({ prompt: 'Group name', value: `Group ${this.layout.groups.length + 1}` });
        if (!name) { return; }
        gid = this.addGroup(name, current?.rootId).id;
      }
      for (const x of ids) { this.move(x, gid); }
    });
    reg('kill', arg => {
      for (const id of this.termsArg(arg)) {
        if (this.sessions.delete(id)) { this.send({ t: 'kill', id }); }
        this.removeTerm(id);
      }
    });
    const link = (name: string, fn: (a: LinkArg) => unknown) => reg(name, (arg?: unknown) => {
      const a = arg as LinkArg | undefined;
      if (typeof a?.linkUrl === 'string') { return fn(a); }
    });
    link('linkOpen', a => this.openLink(a.linkTermId, a.linkUrl, a.linkLabel));
    link('linkOpenBrowser', a => this.openLink(a.linkTermId, a.linkUrl, a.linkLabel, 'browser'));
    link('linkOpenExternal', a => this.openLink(a.linkTermId, a.linkUrl, a.linkLabel, 'external'));
    // One command per platform, only so the menu can use each one's own wording.
    for (const os of ['Windows', 'Mac', 'Linux']) link(`linkReveal${os}`, a => {
      const p = this.linkPath(a);
      if (p) { return vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(p)); }
    });
    link('linkCopyPath', a => { const p = this.linkPath(a); if (p) { return vscode.env.clipboard.writeText(p); } });
    link('linkCopy', a => vscode.env.clipboard.writeText(a.linkUrl));
    reg('restoreClosed', () => this.pickClosed());
    reg('reopenLastClosed', () => {
      if (this.closed[0]) { this.reopenClosed(this.closed[0]); }
      else { void vscode.window.showInformationMessage('JadedTerminal: no recently closed terminals.'); }
    });
    reg('clear', arg => {
      const id = this.termArg(arg);
      if (id) { this.post({ type: 'clear', id }); }
    });
    reg('renameGroup', async arg => {
      const g = this.groupArg(arg); if (!g) { return; }
      const name = await vscode.window.showInputBox({ prompt: 'Group name', value: g.name });
      if (name) { g.name = name; this.pushState(); }
    });
    reg('deleteGroup', async arg => {
      const g = this.groupArg(arg); if (!g) { return; }
      if (g.termIds.length) {
        const others = this.layout.groups.filter(x => x !== g)
          .sort((a, b) => Number(b.rootId === g.rootId) - Number(a.rootId === g.rootId));
        const choices = others.length ? [`Move Terminals to "${others[0].name}"`, 'Kill Terminals'] : ['Kill Terminals'];
        const answer = await vscode.window.showWarningMessage(
          `Group "${g.name}" has ${g.termIds.length} terminal(s).`, { modal: true }, ...choices);
        if (!answer) { return; }
        if (answer === 'Kill Terminals') {
          for (const id of [...g.termIds]) { await vscode.commands.executeCommand('jadedterminal.kill', { termId: id }); }
        } else {
          others[0].termIds.push(...g.termIds);
          g.termIds = [];
        }
      }
      this.layout.groups = this.layout.groups.filter(x => x !== g);
      this.pushState();
    });
    reg('killAll', async () => {
      const ok = await vscode.window.showWarningMessage('Kill all JadedTerminal terminals?', { modal: true }, 'Kill All');
      if (!ok) { return; }
      for (const id of Object.keys(this.layout.terms)) { await vscode.commands.executeCommand('jadedterminal.kill', { termId: id }); }
    });
  }

  /** Snapshot for smoke tests. */
  debugInfo() {
    return {
      hosts: [...this.hosts].map(h => ({ kind: h.kind, ready: h.ready, activeId: h.activeId })),
      layout: this.layout,
      backend: this.backend ? { persistent: this.backend.persistent, hookPipe: this.backend.hookPipe, hostPid: (this.backend as RemoteBackend).hostPid } : undefined,
      sessions: [...this.sessions.values()].map(s => ({ id: s.id, cols: s.cols, rows: s.rows, reattached: s.started === 0 })),
    };
  }

  dispose(): void {
    // With the pty host, this only closes our connection: the shells keep running for the next
    // extension host to reattach. With the in-process fallback it kills them.
    this.disposed = true;
    this.backend?.dispose();
    this.sessions.clear();
    if (this.saveTimer) { clearTimeout(this.saveTimer); }
    void this.ctx.workspaceState.update(LAYOUT_KEY, this.layout);
    for (const d of this.disposables) { d.dispose(); }
  }
}

export function activate(ctx: vscode.ExtensionContext) {
  const mgr = new Manager(ctx);
  ctx.subscriptions.push(mgr);
  mgr.registerCommands();
  ctx.subscriptions.push(vscode.window.registerWebviewViewProvider('jadedterminal.view', mgr, {
    webviewOptions: { retainContextWhenHidden: true },
  }));
  ctx.subscriptions.push(vscode.window.registerWebviewPanelSerializer('jadedterminal.editor', {
    deserializeWebviewPanel: async (panel: vscode.WebviewPanel) => { mgr.openEditor(panel); },
  }));
  installHookScript(ctx);
  ctx.subscriptions.push(vscode.commands.registerCommand('jadedterminal.setupClaudeHooks', setupClaudeHooks));
  void offerClaudeHooks(ctx);
  void migrateLegacySettings();
  mgr.start().catch(e => void vscode.window.showErrorMessage(`JadedTerminal: ${(e as Error).message}`));
  return { manager: mgr, debugInfo: () => mgr.debugInfo(), loadPreset: (p: Preset) => mgr.loadPreset(p), snapshotGroup: (g: Group) => mgr.snapshotGroup(g) };
}

/** One-time carry-over of settings written while the extension was called GroupTerm (groupterm.*). */
async function migrateLegacySettings(): Promise<void> {
  const oldCfg = vscode.workspace.getConfiguration('groupterm');
  const newCfg = vscode.workspace.getConfiguration('jadedterminal');
  const targets: [string, vscode.ConfigurationTarget][] = [
    ['globalValue', vscode.ConfigurationTarget.Global],
    ['workspaceValue', vscode.ConfigurationTarget.Workspace],
  ];
  for (const key of ['restoreLayout', 'borderWidth', 'shiftEnterSequence', 'scrollbackReplayChars', 'presets']) {
    const o = oldCfg.inspect(key);
    const n = newCfg.inspect(key);
    for (const [field, target] of targets) {
      const ov = (o as Record<string, unknown> | undefined)?.[field];
      const nv = (n as Record<string, unknown> | undefined)?.[field];
      if (ov !== undefined && nv === undefined) {
        try { await newCfg.update(key, ov, target); } catch { /* no workspace open, etc. */ }
      }
    }
  }
}

/** Keep ~/.jadedterminal/hook.js (referenced by the Claude Code / Codex hook config) in step with this build. */
function installHookScript(ctx: vscode.ExtensionContext): void {
  try {
    const src = path.join(ctx.extensionPath, 'dist', 'hook.js');
    const dir = path.join(os.homedir(), '.jadedterminal');
    const dst = path.join(dir, 'hook.js');
    const body = fs.readFileSync(src);
    if (fs.existsSync(dst) && fs.readFileSync(dst).equals(body)) { return; }
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(dst, body);
  } catch (e) {
    console.error('JadedTerminal: could not install hook script', e);
  }
}

const HOOKS_DECLINED_KEY = 'jadedterminal.claudeHooksDeclined';

/** Claude Code's settings belong to the user, so ask before adding our hooks to them. */
async function offerClaudeHooks(ctx: vscode.ExtensionContext): Promise<void> {
  try {
    if (ctx.globalState.get<boolean>(HOOKS_DECLINED_KEY) || !claudeHooksNeeded()) { return; }
  } catch (e) {
    // Unreadable settings: nothing to offer. The command reports the reason if the user runs it.
    console.error('JadedTerminal: could not check the Claude Code hooks', e);
    return;
  }
  const pick = await vscode.window.showInformationMessage(
    `JadedTerminal needs hooks in ${claudeSettingsPath()} to show Claude Code's status, name its tabs and resume its sessions. Add them?`,
    'Add Hooks', 'Not Now', "Don't Ask Again");
  if (pick === 'Add Hooks') { setupClaudeHooks(); }
  if (pick === "Don't Ask Again") { await ctx.globalState.update(HOOKS_DECLINED_KEY, true); }
}

function setupClaudeHooks(): void {
  const file = claudeSettingsPath();
  try {
    void vscode.window.showInformationMessage(addClaudeHooks(file).length
      ? `JadedTerminal: added the Claude Code hooks to ${file}. If a running Claude session does not pick them up, restart it.`
      : `JadedTerminal: the Claude Code hooks are already set up in ${file}.`);
  } catch (e) {
    void vscode.window.showErrorMessage(`JadedTerminal could not add the Claude Code hooks to ${file}: ${(e as Error).message}`);
  }
}

export function deactivate(): void { /* Manager is disposed through ctx.subscriptions */ }
