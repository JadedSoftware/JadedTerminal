import { Terminal, ITheme, ILink, IBufferRange } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { WebLinksAddon } from '@xterm/addon-web-links';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import type { Group, Layout, Root, Split, TermConfig, TermMeta, ToWebview, FromWebview } from '../protocol';

declare function acquireVsCodeApi(): { postMessage(m: FromWebview): void };
const vscode = acquireVsCodeApi();
const post = (m: FromWebview) => vscode.postMessage(m);

const $ = (id: string) => document.getElementById(id)!;
const termsEl = $('terms');
const listEl = $('list');
const emptyEl = $('empty');

interface View {
  id: string;
  term: Terminal;
  fit: FitAddon;
  /** Pane = header + terminal; several panes show side by side for a split. */
  pane: HTMLElement;
  header: HTMLElement;
  /** Title part of the header: the only part rebuilt on updates, so its buttons survive a click. */
  headerTitle: HTMLElement;
  el: HTMLElement;
  /** Title the running program set via OSC 0/2 (list tooltip only; never replaces the name). */
  procTitle: string;
  pathCache: Map<string, { resolved: string | null; at: number }>;
  /** The link under the mouse, for the right-click menu. `url` may also be a plain `path:line:col`. */
  link?: { url: string; label?: string };
}

const views = new Map<string, View>();
let layout: Layout = { roots: [], groups: [], splits: {}, terms: {}, listWidth: 220 };
let config: TermConfig | undefined;
let lastPasteKey = 0;

// ---------------------------------------------------------------------------
// Theme: read VS Code's terminal colours from the CSS variables it injects.
// ---------------------------------------------------------------------------
function cssVar(name: string): string | undefined {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || undefined;
}

function buildTheme(): ITheme {
  const c = (n: string) => cssVar(`--vscode-terminal-${n}`);
  return {
    background: c('background') ?? cssVar('--vscode-panel-background') ?? cssVar('--vscode-editor-background'),
    foreground: c('foreground') ?? cssVar('--vscode-editor-foreground'),
    cursor: cssVar('--vscode-terminalCursor-foreground') ?? c('foreground'),
    cursorAccent: cssVar('--vscode-terminalCursor-background'),
    selectionBackground: c('selectionBackground') ?? cssVar('--vscode-editor-selectionBackground'),
    selectionInactiveBackground: c('inactiveSelectionBackground'),
    selectionForeground: c('selectionForeground'),
    black: c('ansiBlack'), red: c('ansiRed'), green: c('ansiGreen'), yellow: c('ansiYellow'),
    blue: c('ansiBlue'), magenta: c('ansiMagenta'), cyan: c('ansiCyan'), white: c('ansiWhite'),
    brightBlack: c('ansiBrightBlack'), brightRed: c('ansiBrightRed'), brightGreen: c('ansiBrightGreen'),
    brightYellow: c('ansiBrightYellow'), brightBlue: c('ansiBrightBlue'), brightMagenta: c('ansiBrightMagenta'),
    brightCyan: c('ansiBrightCyan'), brightWhite: c('ansiBrightWhite'),
  };
}

function applyTheme(): void {
  const theme = buildTheme();
  for (const v of views.values()) { v.term.options.theme = theme; }
}

new MutationObserver(() => applyTheme()).observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class'] });
new MutationObserver(() => applyTheme()).observe(document.body, { attributes: true, attributeFilter: ['class'] });

/** Theme colour id ("terminal.ansiRed") or hex -> CSS colour. */
function colorCss(color: string | undefined): string {
  if (!color) { return ''; }
  if (color.startsWith('#')) { return color; }
  return `var(--vscode-${color.replace(/\./g, '-')})`;
}

// ---------------------------------------------------------------------------
// Terminal views
// ---------------------------------------------------------------------------
function termOptions() {
  const c = config!;
  return {
    fontFamily: c.fontFamily,
    fontSize: c.fontSize,
    lineHeight: c.lineHeight,
    letterSpacing: c.letterSpacing,
    fontWeight: c.fontWeight as any,
    fontWeightBold: c.fontWeightBold as any,
    cursorStyle: c.cursorStyle,
    cursorBlink: c.cursorBlink,
    scrollback: c.scrollback,
    minimumContrastRatio: c.minimumContrastRatio,
    drawBoldTextInBrightColors: c.drawBoldTextInBrightColors,
  };
}

const IS_MAC = /Mac/i.test(navigator.platform);
const LINK_HINT = `${IS_MAC ? 'Cmd' : 'Ctrl'}+click to open, right-click for more`;

/** On macOS Ctrl+click is a right-click, so only Cmd follows a link there. */
function followsLink(ev: MouseEvent): boolean {
  return ev.button === 0 && (IS_MAC ? ev.metaKey : ev.ctrlKey || ev.metaKey);
}

function hoverLink(view: View, link: View['link'], title = ''): void {
  view.link = link;
  view.el.title = link ? `${title}${LINK_HINT}` : '';
}

/** What the right-click menu needs to know; the `when` clauses in package.json test `linkKind`. */
function linkContext(view: View): string {
  const { url, label } = view.link!;
  const web = /^https?:/i.test(url);
  const file = !web && (/^file:/i.test(url) || !/^[a-z][a-z0-9+.-]+:(?!\d)/i.test(url));
  const html = file && /\.(?:html?|mht(?:ml)?)(?:[:#?(]|$)/i.test(url);
  return JSON.stringify({
    webviewSection: 'link', linkKind: web ? 'web' : html ? 'html' : file ? 'file' : 'other',
    linkTermId: view.id, linkUrl: url, linkLabel: label, preventDefaultContextMenuItems: true,
  });
}

function rangeText(term: Terminal, r: IBufferRange): string {
  return term.buffer.active.getLine(r.start.y - 1)?.translateToString(true, r.start.x - 1, r.end.x) ?? '';
}

function createView(id: string): View {
  const el = document.createElement('div');
  el.className = 'term';
  const pane = document.createElement('div');
  pane.className = 'pane';
  const header = document.createElement('div');
  header.className = 'pane-header';
  const body = document.createElement('div');
  body.className = 'pane-body';
  body.appendChild(el);
  pane.append(header, body);
  termsEl.appendChild(pane);

  const term = new Terminal({
    ...termOptions(),
    allowProposedApi: true,
    allowTransparency: false,
    theme: buildTheme(),
    // Hyperlinks a program embeds itself (OSC 8, e.g. Claude Code). xterm's default handler uses confirm()
    // and window.open(), which webviews block, and it ignores file:// links.
    linkHandler: {
      allowNonHttpProtocols: true,
      activate: (ev, uri, range) => {
        if (followsLink(ev)) { post({ type: 'openLink', id, url: uri, label: rangeText(term, range) }); }
      },
      hover: (_ev, uri, range) => hoverLink(view, { url: uri, label: rangeText(term, range) }, `${uri}\n`),
      leave: () => hoverLink(view, undefined),
    },
    windowsPty: config?.windowsBuild ? { backend: 'conpty', buildNumber: config.windowsBuild } : undefined,
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  const uni = new Unicode11Addon();
  term.loadAddon(uni);
  term.unicode.activeVersion = '11';
  term.loadAddon(new WebLinksAddon((ev, uri) => {
    if (followsLink(ev)) { post({ type: 'openLink', id, url: uri }); }
  }, {
    hover: (_ev, uri) => hoverLink(view, { url: uri }),
    leave: () => hoverLink(view, undefined),
  }));
  term.open(el);

  // Built once: programs retitle the terminal many times a second (spinners), and rebuilding the
  // buttons on each change would swap them out between mousedown and mouseup, losing the click.
  const headerTitle = document.createElement('div');
  headerTitle.className = 'header-title';
  headerTitle.addEventListener('dblclick', () => cmd('rename', { termId: id }));
  headerTitle.addEventListener('mousedown', () => { if (layout.activeId !== id) { post({ type: 'select', id }); } });
  const actions = document.createElement('div');
  actions.className = 'header-actions';
  actions.append(
    button('edit', 'Rename', () => cmd('rename', { termId: id })),
    button('smiley', 'Change Icon', () => cmd('changeIcon', { termId: id })),
    button('symbol-color', 'Change Colour', () => cmd('changeColor', { termId: id })),
    button('split-horizontal', 'Split Terminal', () => cmd('split', { termId: id })),
    button('clear-all', 'Clear', () => cmd('clear', { termId: id })),
    button('trash', 'Kill Terminal', () => cmd('kill', { termId: id })),
  );
  header.append(headerTitle, actions);

  const view: View = { id, term, fit, pane, header, headerTitle, el, procTitle: '', pathCache: new Map() };
  term.registerLinkProvider({ provideLinks: (y, cb) => provideFileLinks(view, y, cb) });

  term.onData(data => post({ type: 'input', id, data }));
  term.onBinary(data => post({ type: 'input', id, data }));
  term.onTitleChange(t => {
    view.procTitle = t;
  });
  term.textarea?.addEventListener('focus', () => {
    if (layout.activeId !== id) { post({ type: 'select', id }); }
  });

  term.attachCustomKeyEventHandler(e => {
    if (e.type !== 'keydown') { return true; }
    const ctrlOnly = e.ctrlKey && !e.altKey && !e.metaKey;
    const key = e.key.toLowerCase();
    if (ctrlOnly && key === 'c' && term.hasSelection()) {
      copySelection(term);
      e.preventDefault();
      return false;
    }
    if (ctrlOnly && e.shiftKey && key === 'c') { e.preventDefault(); return false; }
    if (ctrlOnly && key === 'v') {
      lastPasteKey = Date.now();
      post({ type: 'paste', id });
      e.preventDefault();
      return false;
    }
    if (key === 'enter' && e.shiftKey && !e.ctrlKey && !e.altKey && !e.metaKey && config?.shiftEnterSequence) {
      post({ type: 'input', id, data: config.shiftEnterSequence });
      e.preventDefault();
      return false;
    }
    return true;
  });

  el.addEventListener('contextmenu', e => {
    // Over a link, let the event through: VS Code shows the menu for this context.
    if (view.link) { el.dataset.vscodeContext = linkContext(view); return; }
    e.preventDefault();
    e.stopPropagation();
    const mode = config?.rightClickBehavior ?? 'copyPaste';
    if (mode === 'copyPaste' || mode === 'paste') {
      if (mode === 'copyPaste' && term.hasSelection()) { copySelection(term); }
      else { post({ type: 'paste', id }); }
    }
    term.focus();
  });

  views.set(id, view);
  return view;
}

function copySelection(term: Terminal): void {
  post({ type: 'copy', text: term.getSelection() });
  term.clearSelection();
}

// VS Code can also fire a native paste after our own Ctrl+V handling: swallow that duplicate.
document.addEventListener('paste', e => {
  if (Date.now() - lastPasteKey < 500) { e.preventDefault(); e.stopImmediatePropagation(); }
}, true);

function disposeView(id: string): void {
  const v = views.get(id);
  if (!v) { return; }
  v.term.dispose();
  v.pane.remove();
  views.delete(id);
}

let fitQueued = false;
function fitAll(): void {
  if (fitQueued) { return; }
  fitQueued = true;
  requestAnimationFrame(() => {
    fitQueued = false;
    for (const v of views.values()) {
      if (!v.el.clientWidth || !v.el.clientHeight) { continue; }
      const before = `${v.term.cols}x${v.term.rows}`;
      try { v.fit.fit(); } catch { continue; }
      if (`${v.term.cols}x${v.term.rows}` !== before || !sentSize.has(v.id)) {
        sentSize.add(v.id);
        post({ type: 'resize', id: v.id, cols: v.term.cols, rows: v.term.rows });
      }
    }
  });
}
const sentSize = new Set<string>();
new ResizeObserver(() => fitAll()).observe(termsEl);

// ---------------------------------------------------------------------------
// File links: candidates are checked by the extension so only real files underline.
// ---------------------------------------------------------------------------
const FILE_RE = /(?:[A-Za-z]:[\\/]|~[\\/]|\.{1,2}[\\/]|[\\/])?(?:[\w.@+-]+[\\/])*[\w@+-][\w.@+-]*\.[A-Za-z][\w]{0,11}(?:(?::|\()(\d+)(?:[:,](\d+))?\)?)?/g;
let reqSeq = 0;
const pendingReqs = new Map<number, (resolved: (string | null)[]) => void>();

function provideFileLinks(view: View, y: number, cb: (links: ILink[] | undefined) => void): void {
  const line = view.term.buffer.active.getLine(y - 1);
  if (!line) { cb(undefined); return; }
  const text = line.translateToString(true);
  const found: { start: number; len: number; path: string; line?: number; col?: number }[] = [];
  FILE_RE.lastIndex = 0;
  for (let m: RegExpExecArray | null; (m = FILE_RE.exec(text));) {
    const full = m[0];
    const pathPart = full.replace(/(?::|\()\d+(?:[:,]\d+)?\)?$/, '');
    // Skip things that are clearly part of a URL; the web-links addon handles those.
    if (/[a-z]+:\/\/\S*$/i.test(text.slice(0, m.index))) { continue; }
    found.push({ start: m.index, len: full.length, path: pathPart, line: m[1] ? +m[1] : undefined, col: m[2] ? +m[2] : undefined });
  }
  if (!found.length) { cb(undefined); return; }

  const build = (resolved: (string | null)[]) => {
    const links: ILink[] = [];
    found.forEach((f, i) => {
      const file = resolved[i];
      if (!file) { return; }
      const range: IBufferRange = { start: { x: f.start + 1, y }, end: { x: f.start + f.len, y } };
      links.push({
        range,
        text: text.substr(f.start, f.len),
        activate: (ev) => { if (followsLink(ev)) { post({ type: 'openFile', path: file, line: f.line, col: f.col }); } },
        hover: () => hoverLink(view, { url: [file, f.line, f.line && f.col].filter(Boolean).join(':') }, `${file}\n`),
        leave: () => hoverLink(view, undefined),
      });
    });
    cb(links.length ? links : undefined);
  };

  const now = Date.now();
  const cached = found.map(f => view.pathCache.get(f.path));
  if (cached.every(c => c && now - c.at < 10_000)) { build(cached.map(c => c!.resolved)); return; }
  const reqId = ++reqSeq;
  pendingReqs.set(reqId, resolved => {
    found.forEach((f, i) => view.pathCache.set(f.path, { resolved: resolved[i], at: Date.now() }));
    build(resolved);
  });
  post({ type: 'checkPaths', reqId, id: view.id, paths: found.map(f => f.path) });
}

// ---------------------------------------------------------------------------
// Rendering: header + border + grouped list
// ---------------------------------------------------------------------------
function codicon(name: string, color?: string): HTMLElement {
  const i = document.createElement('i');
  i.className = `codicon codicon-${name}`;
  if (color) { i.style.color = color; }
  return i;
}

function button(icon: string, title: string, onClick: () => void): HTMLElement {
  const b = document.createElement('button');
  b.className = 'icon-btn';
  b.title = title;
  b.appendChild(codicon(icon));
  b.addEventListener('click', e => { e.stopPropagation(); onClick(); });
  return b;
}

// The list re-renders on every state change, so native dblclick is unreliable: detect it ourselves.
let lastClick = { key: '', at: 0 };
function isDoubleClick(key: string): boolean {
  const now = Date.now();
  const dbl = lastClick.key === key && now - lastClick.at < 400;
  lastClick = dbl ? { key: '', at: 0 } : { key, at: now };
  return dbl;
}
let toggleTimer: ReturnType<typeof setTimeout> | undefined;

const cmd = (command: string, arg?: { termId?: string; termIds?: string[]; groupId?: string; rootId?: string; splitId?: string }) => post({ type: 'command', command, arg });

// ---- multi-select (Ctrl/Shift+click in the list) ----
// Local to this view; the extension only sees it through the right-click menu's context (termIds).
const selected = new Set<string>();
let selAnchor: string | undefined;

/** Terminal ids in the order their rows appear in the list right now. */
function rowOrder(): string[] {
  return [...listEl.querySelectorAll<HTMLElement>('.term-row')].map(r => r.dataset.termId!).filter(Boolean);
}

function clearSelection(): void {
  if (!selected.size) { return; }
  selected.clear();
  renderList();
}

/** Ctrl toggles one row, Shift selects a range from the last clicked row. The active terminal seeds the selection. */
function selectClick(id: string, e: MouseEvent): void {
  if (!selected.size && layout.activeId && layout.terms[layout.activeId]) { selected.add(layout.activeId); }
  if (e.shiftKey) {
    const order = rowOrder();
    const from = order.indexOf(selAnchor ?? layout.activeId ?? id);
    const to = order.indexOf(id);
    if (!(e.ctrlKey || e.metaKey)) { selected.clear(); }
    if (from < 0 || to < 0) { selected.add(id); }
    else { for (let i = Math.min(from, to); i <= Math.max(from, to); i++) { selected.add(order[i]); } }
  } else {
    if (selected.has(id)) { selected.delete(id); } else { selected.add(id); }
    selAnchor = id;
  }
  renderList();
}

document.addEventListener('keydown', e => {
  if (e.key === 'Escape' && selected.size && !(e.target as HTMLElement)?.closest?.('.xterm')) { clearSelection(); }
});

function activeMeta(): TermMeta | undefined {
  return layout.activeId ? layout.terms[layout.activeId] : undefined;
}

/** Terminals shown side by side: the whole split the active terminal belongs to, or just the active one. */
function visibleIds(): string[] {
  const meta = activeMeta();
  if (!meta) { return []; }
  if (!meta.splitId || !layout.splits?.[meta.splitId]) { return [meta.id]; }
  const group = layout.groups.find(g => g.termIds.includes(meta.id));
  return (group?.termIds ?? []).filter(id => layout.terms[id]?.splitId === meta.splitId);
}

function renderPanes(): void {
  const shown = visibleIds();
  for (const v of views.values()) {
    const i = shown.indexOf(v.id);
    v.pane.classList.toggle('shown', i >= 0);
    v.pane.classList.toggle('focused', v.id === layout.activeId && shown.length > 1);
    v.pane.style.order = String(i);
    if (i >= 0) { renderPaneHeader(v); }
  }
  termsEl.classList.toggle('split', shown.length > 1);
}

function renderPaneHeader(v: View): void {
  const meta = layout.terms[v.id];
  if (!meta) { return; }
  const color = colorCss(meta.color);
  v.pane.style.setProperty('--term-color', color || 'var(--vscode-panel-border, transparent)');
  v.pane.style.setProperty('--term-border-width', `${config?.borderWidth ?? 2}px`);
  v.pane.classList.toggle('colored', !!color);

  const group = layout.groups.find(g => g.termIds.includes(meta.id));
  const left = v.headerTitle;
  left.replaceChildren();
  // Agent status shows in the list only, not in the pane header.
  left.appendChild(codicon(meta.icon, color || undefined));
  const name = document.createElement('span');
  name.className = 'header-name';
  name.textContent = meta.name;
  left.appendChild(name);
  if (group) {
    const g = document.createElement('span');
    g.className = 'header-group';
    const root = layout.roots.find(r => r.id === group.rootId);
    const split = meta.splitId ? layout.splits?.[meta.splitId] : undefined;
    g.textContent = [root?.name, group.name, split?.name].filter(Boolean).join(' › ');
    left.appendChild(g);
  }
}

// ---- drag & drop state ----
let drag: { kind: 'term' | 'split' | 'group' | 'root'; id: string } | undefined;

function clearDropMarks(): void {
  listEl.querySelectorAll('.drop-before, .drop-after, .drop-into').forEach(e => e.classList.remove('drop-before', 'drop-after', 'drop-into'));
}

/** Click toggles after a short delay so a double-click can rename instead. */
function headerClicks(el: HTMLElement, key: string, toggle: () => void, rename: () => void): void {
  el.addEventListener('click', () => {
    if (toggleTimer) { clearTimeout(toggleTimer); toggleTimer = undefined; }
    if (isDoubleClick(key)) { rename(); return; }
    toggleTimer = setTimeout(() => { toggleTimer = undefined; toggle(); }, 250);
  });
}

/**
 * Dragging uses mouse events, not HTML5 drag and drop: VS Code's webview wrapper calls
 * preventDefault() on every `drag` event inside the webview, which cancels a native drag at once.
 */
let pressed: { kind: 'term' | 'split' | 'group' | 'root'; id: string; label: string; x: number; y: number } | undefined;
let ghost: HTMLElement | undefined;
let swallowClick = false;

function startDrag(el: HTMLElement, kind: 'term' | 'split' | 'group' | 'root', id: string, label: string): void {
  el.addEventListener('mousedown', e => {
    if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) { return; }
    if ((e.target as HTMLElement).closest('.row-actions')) { return; }
    pressed = { kind, id, label, x: e.clientX, y: e.clientY };
  });
}

function endDrag(): void {
  drag = undefined;
  pressed = undefined;
  ghost?.remove();
  ghost = undefined;
  document.body.classList.remove('dragging');
  clearDropMarks();
}

function renderList(): void {
  const scroll = listEl.scrollTop;
  listEl.replaceChildren();
  for (const r of layout.roots) { listEl.appendChild(rootEl(r)); }
  listEl.scrollTop = scroll;
}

function rootEl(r: Root): HTMLElement {
  const groups = layout.groups.filter(g => g.rootId === r.id);
  const termCount = groups.reduce((n, g) => n + g.termIds.length, 0);
  const el = document.createElement('div');
  el.className = 'root';
  el.dataset.rootId = r.id;

  const header = document.createElement('div');
  header.className = 'root-header';
  header.dataset.vscodeContext = JSON.stringify({ webviewSection: 'root', rootId: r.id, preventDefaultContextMenuItems: true });
  header.appendChild(codicon(r.collapsed ? 'chevron-right' : 'chevron-down'));
  header.appendChild(codicon('layers'));
  const name = document.createElement('span');
  name.className = 'root-name';
  name.textContent = r.name;
  header.appendChild(name);
  if (r.preset) {
    const saved = codicon('bookmark');
    saved.classList.add('root-saved');
    saved.title = `Opened from / saved as preset "${r.preset}"`;
    header.appendChild(saved);
  }
  const count = document.createElement('span');
  count.className = 'badge';
  count.textContent = String(termCount);
  const waiting = waitingCount(groups.flatMap(g => g.termIds));
  if (waiting && r.collapsed) {
    const bell = codicon(WAITING_ICON.icon, WAITING_ICON.color);
    bell.classList.add('agent-icon', 'agent-waiting');
    bell.title = `${waiting} terminal${waiting === 1 ? '' : 's'} waiting for your input`;
    header.appendChild(bell);
  }
  header.appendChild(count);
  const actions = document.createElement('span');
  actions.className = 'row-actions';
  actions.append(
    button('save', 'Save Layout as Preset', () => cmd('saveLayoutPreset', { rootId: r.id })),
    button('new-folder', 'New Group in Layout', () => cmd('newGroup', { rootId: r.id })),
    button('close', 'Close Layout', () => cmd('closeLayout', { rootId: r.id })),
  );
  header.appendChild(actions);
  headerClicks(header, `r:${r.id}`, () => post({ type: 'toggleRoot', rootId: r.id }), () => cmd('renameLayout', { rootId: r.id }));
  startDrag(header, 'root', r.id, r.name);
  el.appendChild(header);

  const body = document.createElement('div');
  body.className = 'root-body';
  if (r.collapsed) {
    // Keep the terminal this view is showing visible even when its layout is collapsed.
    const active = groups.find(g => g.termIds.includes(layout.activeId ?? ''));
    if (active && layout.activeId && layout.terms[layout.activeId]) { body.appendChild(termRow(layout.terms[layout.activeId])); }
  } else {
    for (const g of groups) { body.appendChild(groupEl(g)); }
    if (!groups.length) {
      const hint = document.createElement('div');
      hint.className = 'group-empty';
      hint.textContent = 'Drop groups here';
      body.appendChild(hint);
    }
  }
  el.appendChild(body);
  return el;
}

function groupEl(g: Group): HTMLElement {
  const el = document.createElement('div');
  el.className = 'group';
  el.dataset.groupId = g.id;

  const header = document.createElement('div');
  header.className = 'group-header';
  header.dataset.vscodeContext = JSON.stringify({ webviewSection: 'group', groupId: g.id, preventDefaultContextMenuItems: true });
  header.appendChild(codicon(g.collapsed ? 'chevron-right' : 'chevron-down'));
  const name = document.createElement('span');
  name.className = 'group-name';
  name.textContent = g.name;
  header.appendChild(name);
  const count = document.createElement('span');
  count.className = 'badge';
  count.textContent = String(g.termIds.length);
  const waiting = waitingCount(g.termIds);
  if (waiting) {
    const bell = codicon(WAITING_ICON.icon, WAITING_ICON.color);
    bell.classList.add('agent-icon', 'agent-waiting');
    bell.title = `${waiting} terminal${waiting === 1 ? '' : 's'} waiting for your input`;
    header.appendChild(bell);
  }
  header.appendChild(count);
  const actions = document.createElement('span');
  actions.className = 'row-actions';
  actions.append(
    button('add', 'New Terminal in Group', () => cmd('newTerminalInGroup', { groupId: g.id })),
    button('smiley', 'Change Icon of All Terminals in Group', () => cmd('changeGroupIcon', { groupId: g.id })),
    button('symbol-color', 'Change Colour of All Terminals in Group', () => cmd('changeGroupColor', { groupId: g.id })),
    button('edit', 'Rename Group', () => cmd('renameGroup', { groupId: g.id })),
    button('close', 'Delete Group', () => cmd('deleteGroup', { groupId: g.id })),
  );
  header.appendChild(actions);
  headerClicks(header, `g:${g.id}`, () => post({ type: 'toggleGroup', groupId: g.id }), () => cmd('renameGroup', { groupId: g.id }));
  startDrag(header, 'group', g.id, g.name);
  el.appendChild(header);

  const body = document.createElement('div');
  body.className = 'group-body';
  const seen = new Set<string>();
  for (const id of g.termIds) {
    const t = layout.terms[id];
    if (!t) { continue; }
    const split = t.splitId ? layout.splits?.[t.splitId] : undefined;
    if (split) {
      if (seen.has(split.id)) { continue; }
      seen.add(split.id);
      const members = g.termIds.filter(x => layout.terms[x]?.splitId === split.id);
      if (g.collapsed && !members.includes(layout.activeId ?? '')) { continue; }
      body.appendChild(splitEl(split, members, g.collapsed));
    } else if (!g.collapsed || id === layout.activeId) {
      body.appendChild(termRow(t));
    }
  }
  if (!g.collapsed && g.termIds.length === 0) {
    const hint = document.createElement('div');
    hint.className = 'group-empty';
    hint.textContent = 'Drop terminals here';
    body.appendChild(hint);
  }
  el.appendChild(body);
  return el;
}

/** A split: its terminals show side by side. The node replaces the terminal it was split from. */
function splitEl(split: Split, members: string[], groupCollapsed: boolean): HTMLElement {
  const el = document.createElement('div');
  el.className = 'split';
  el.dataset.splitId = split.id;
  const collapsed = split.collapsed || groupCollapsed;

  const header = document.createElement('div');
  header.className = 'split-header' + (members.includes(layout.activeId ?? '') ? ' contains-active' : '');
  header.dataset.vscodeContext = JSON.stringify({ webviewSection: 'split', splitId: split.id, preventDefaultContextMenuItems: true });
  header.appendChild(codicon(collapsed ? 'chevron-right' : 'chevron-down'));
  header.appendChild(codicon('split-horizontal'));
  const name = document.createElement('span');
  name.className = 'split-name';
  name.textContent = split.name;
  header.appendChild(name);
  const count = document.createElement('span');
  count.className = 'badge';
  count.textContent = String(members.length);
  header.appendChild(count);
  const actions = document.createElement('span');
  actions.className = 'row-actions';
  actions.append(
    button('split-horizontal', 'Add Terminal to Split', () => cmd('split', { termId: members[members.length - 1] })),
    button('trash', 'Kill Split', () => cmd('killSplit', { splitId: split.id })),
  );
  header.appendChild(actions);
  headerClicks(header, `s:${split.id}`, () => post({ type: 'toggleSplit', splitId: split.id }), () => cmd('renameSplit', { splitId: split.id }));
  startDrag(header, 'split', split.id, split.name);
  el.appendChild(header);

  const body = document.createElement('div');
  body.className = 'split-body';
  for (const id of members) {
    if (collapsed && id !== layout.activeId) { continue; }
    const t = layout.terms[id];
    if (t) { body.appendChild(termRow(t)); }
  }
  el.appendChild(body);
  return el;
}

const WAITING_ICON = { icon: 'bell-dot', color: 'var(--vscode-editorWarning-foreground, #cca700)', label: 'needs your input' };
const AGENT_ICON: Record<string, { icon: string; color: string; spin?: boolean; label: string }> = {
  busy: { icon: 'loading', color: 'var(--vscode-progressBar-background, var(--vscode-focusBorder))', spin: true, label: 'working' },
  background: { icon: 'watch', color: 'var(--vscode-charts-blue, #3794ff)', label: 'waiting on a background task' },
  done: { icon: 'pass-filled', color: 'var(--vscode-testing-iconPassed, #73c991)', label: 'finished' },
  idle: { icon: 'circle-filled', color: 'var(--vscode-descriptionForeground, #8b8b8b)', label: 'idle' },
};

/** The agent's activity, reading the old combined 'waiting' state as busy. */
function agentActivity(t: TermMeta): string | undefined {
  return t.agent && (t.agent.state === 'waiting' ? 'busy' : t.agent.state);
}
function agentWaiting(t: TermMeta | undefined): boolean {
  return !!t?.agent && (!!t.agent.waiting || t.agent.state === 'waiting');
}

/**
 * The terminal's own icon, then its agent's activity (spinner / clock / tick / dot) while Claude Code
 * or Codex runs in it, then a bell if it is also waiting for the user. The status never replaces the icon.
 */
function termIcon(t: TermMeta, color?: string): HTMLElement {
  const wrap = document.createElement('span');
  wrap.className = 'term-icons';
  wrap.appendChild(codicon(t.icon, color));
  const activity = agentActivity(t);
  const s = activity && AGENT_ICON[activity];
  if (s) {
    const i = codicon(s.icon, s.color);
    i.classList.add('agent-icon', `agent-${activity}`);
    if (s.spin) { i.classList.add('codicon-modifier-spin'); }
    i.title = `${t.agent!.name}: ${s.label}`;
    wrap.appendChild(i);
  }
  if (agentWaiting(t)) {
    const b = codicon(WAITING_ICON.icon, WAITING_ICON.color);
    b.classList.add('agent-icon', 'agent-waiting');
    b.title = `${t.agent!.name}: ${WAITING_ICON.label}${s ? ` (still ${s.label})` : ''}`;
    wrap.appendChild(b);
  }
  return wrap;
}

/** Terminals in the group whose agent is waiting for the user. */
function waitingCount(termIds: string[]): number {
  return termIds.filter(id => agentWaiting(layout.terms[id])).length;
}

function termRow(t: TermMeta): HTMLElement {
  const row = document.createElement('div');
  const shown = visibleIds();
  row.className = 'term-row' + (t.id === layout.activeId ? ' active' : shown.includes(t.id) ? ' shown' : '');
  row.dataset.termId = t.id;
  // Right-clicking a selected row acts on the whole selection; any other row acts on itself only.
  const multi = selected.size > 1 && selected.has(t.id);
  if (multi) { row.classList.add('selected'); }
  row.dataset.vscodeContext = JSON.stringify({
    webviewSection: 'terminal', termId: t.id, preventDefaultContextMenuItems: true,
    ...(multi ? { termIds: [...selected] } : {}),
  });
  const color = colorCss(t.color);
  if (color) { row.style.setProperty('--row-color', color); row.classList.add('colored'); }
  row.appendChild(termIcon(t, color || undefined));
  if (t.agent) { row.classList.add(`agent-${agentActivity(t)}`); }
  if (agentWaiting(t)) { row.classList.add('agent-waiting'); }
  const name = document.createElement('span');
  name.className = 'term-name';
  name.textContent = t.name;
  row.appendChild(name);
  const proc = views.get(t.id)?.procTitle;
  row.title = proc && proc !== t.name ? `${t.name}\n${proc}` : t.name;
  const actions = document.createElement('span');
  actions.className = 'row-actions';
  actions.append(
    button('split-horizontal', 'Split Terminal', () => cmd('split', { termId: t.id })),
    button('trash', 'Kill Terminal', () => cmd('kill', { termId: t.id })),
  );
  row.appendChild(actions);
  row.addEventListener('click', e => {
    if (e.ctrlKey || e.metaKey || e.shiftKey) { selectClick(t.id, e); return; }
    if (isDoubleClick(`t:${t.id}`)) { cmd('rename', { termId: t.id }); return; }
    selAnchor = t.id;
    clearSelection();
    if (layout.activeId !== t.id) { post({ type: 'select', id: t.id }); }
    views.get(t.id)?.term.focus();
  });
  startDrag(row, 'term', t.id, t.name);
  return row;
}

type DropTarget =
  | { kind: 'term'; groupId: string; beforeId?: string; joinId?: string; mark: HTMLElement; cls: string }
  | { kind: 'split'; groupId: string; beforeId?: string; mark: HTMLElement; cls: string }
  | { kind: 'group'; rootId: string; beforeGroupId?: string; mark: HTMLElement; cls: string }
  | { kind: 'root'; beforeRootId?: string; mark: HTMLElement; cls: string };

/** Before/after the element depending on which half the pointer is in. */
function half(e: MouseEvent, el: HTMLElement): boolean {
  const r = el.getBoundingClientRect();
  return e.clientY > r.top + r.height / 2;
}

/** 'before' | 'into' | 'after' using top quarter / middle / bottom quarter. */
function zone(e: MouseEvent, el: HTMLElement): 'before' | 'into' | 'after' {
  const r = el.getBoundingClientRect();
  const y = (e.clientY - r.top) / r.height;
  return y < 0.25 ? 'before' : y > 0.75 ? 'after' : 'into';
}

/** The terminal that follows `id` in its group, skipping the one being dragged (and its split). */
function nextInGroup(groupId: string, id: string, skip: (x: string) => boolean): string | undefined {
  const ids = layout.groups.find(g => g.id === groupId)?.termIds ?? [];
  const after = ids.slice(ids.indexOf(id) + 1).filter(x => !skip(x));
  return after[0];
}

function dropTarget(e: MouseEvent): DropTarget | undefined {
  if (!drag) { return undefined; }
  const target = document.elementFromPoint(e.clientX, e.clientY) as HTMLElement | null;
  if (!target || !listEl.contains(target)) { return undefined; }
  const rootNode = target.closest<HTMLElement>('.root') ?? (listEl.lastElementChild as HTMLElement | null);
  if (!rootNode) { return undefined; }
  const rootId = rootNode.dataset.rootId!;
  const inList = target.closest('.root') !== null;

  if (drag.kind === 'root') {
    const after = !inList || half(e, rootNode);
    const next = rootNode.nextElementSibling as HTMLElement | null;
    return { kind: 'root', beforeRootId: after ? next?.dataset.rootId : rootId, mark: rootNode, cls: after ? 'drop-after' : 'drop-before' };
  }

  const groupNode = inList ? target.closest<HTMLElement>('.group') : null;
  if (drag.kind === 'group') {
    if (!groupNode) { return { kind: 'group', rootId, mark: rootNode, cls: 'drop-into' }; }
    const after = half(e, groupNode);
    const next = groupNode.nextElementSibling as HTMLElement | null;
    return { kind: 'group', rootId, beforeGroupId: after ? next?.dataset.groupId : groupNode.dataset.groupId, mark: groupNode, cls: after ? 'drop-after' : 'drop-before' };
  }

  // Terminals and splits.
  const dragged = drag;
  const skip = (x: string) => dragged.kind === 'term' ? x === dragged.id : layout.terms[x]?.splitId === dragged.id;
  if (!groupNode) {
    if (inList) { return undefined; }
    const groups = layout.groups.filter(g => g.rootId === rootId);
    const last = groups[groups.length - 1];
    const lastEl = last ? rootNode.querySelector<HTMLElement>(`.group[data-group-id="${last.id}"]`) : null;
    return last && lastEl ? { kind: dragged.kind as 'term', groupId: last.id, mark: lastEl, cls: 'drop-into' } : undefined;
  }
  const groupId = groupNode.dataset.groupId!;
  const row = target.closest<HTMLElement>('.term-row');
  const splitHeader = target.closest<HTMLElement>('.split-header');

  if (row && !skip(row.dataset.termId!)) {
    const id = row.dataset.termId!;
    const z = zone(e, row);
    if (z === 'into' && dragged.kind === 'term') {
      return { kind: 'term', groupId, joinId: id, mark: row, cls: 'drop-into' };
    }
    const after = z === 'after' || (z === 'into' && half(e, row));
    return { kind: dragged.kind as 'term', groupId, beforeId: after ? nextInGroup(groupId, id, skip) : id, mark: row, cls: after ? 'drop-after' : 'drop-before' };
  }
  if (splitHeader) {
    const splitNode = splitHeader.closest<HTMLElement>('.split')!;
    const sid = splitNode.dataset.splitId!;
    if (dragged.kind === 'split' && dragged.id === sid) { return undefined; }
    const members = (layout.groups.find(g => g.id === groupId)?.termIds ?? []).filter(x => layout.terms[x]?.splitId === sid);
    const z = zone(e, splitHeader);
    if (dragged.kind === 'term' && z !== 'before') {
      // Onto a split's header: join it as its last pane.
      return { kind: 'term', groupId, joinId: members[members.length - 1], mark: splitNode, cls: 'drop-into' };
    }
    if (z === 'before' || dragged.kind === 'term') {
      return { kind: dragged.kind as 'term', groupId, beforeId: members[0], mark: splitNode, cls: 'drop-before' };
    }
    return { kind: 'split', groupId, beforeId: nextInGroup(groupId, members[members.length - 1], skip), mark: splitNode, cls: 'drop-after' };
  }
  return { kind: dragged.kind as 'term', groupId, mark: groupNode, cls: 'drop-into' };
}

window.addEventListener('mousemove', e => {
  if (pressed && !drag) {
    if (!(e.buttons & 1)) { pressed = undefined; return; }
    if (Math.hypot(e.clientX - pressed.x, e.clientY - pressed.y) < 5) { return; }
    drag = { kind: pressed.kind, id: pressed.id };
    ghost = document.createElement('div');
    ghost.className = 'drag-ghost';
    ghost.textContent = pressed.label;
    document.body.appendChild(ghost);
    document.body.classList.add('dragging');
    window.getSelection()?.removeAllRanges();
  }
  if (!drag) { return; }
  // The button was released outside the webview, where we never saw the mouseup.
  if (!(e.buttons & 1)) { endDrag(); return; }
  e.preventDefault();
  if (ghost) { ghost.style.transform = `translate(${e.clientX + 12}px, ${e.clientY + 8}px)`; }
  const t = dropTarget(e);
  clearDropMarks();
  t?.mark.classList.add(t.cls);
});
window.addEventListener('mouseup', e => {
  const d = drag;
  const t = d && e.button === 0 ? dropTarget(e) : undefined;
  if (d) {
    // The mouseup also produces a click on the row or header it started on: don't select or toggle.
    swallowClick = true;
    setTimeout(() => { swallowClick = false; }, 0);
  }
  endDrag();
  if (!d || !t) { return; }
  if (d.kind === 'term' && t.kind === 'term') { post({ type: 'move', id: d.id, groupId: t.groupId, beforeId: t.beforeId, joinId: t.joinId }); }
  if (d.kind === 'split' && (t.kind === 'term' || t.kind === 'split')) { post({ type: 'moveSplit', splitId: d.id, groupId: t.groupId, beforeId: t.beforeId }); }
  if (t.kind === 'group' && d.kind === 'group') { post({ type: 'moveGroup', groupId: d.id, rootId: t.rootId, beforeGroupId: t.beforeGroupId }); }
  if (t.kind === 'root' && d.kind === 'root') { post({ type: 'moveRoot', rootId: d.id, beforeRootId: t.beforeRootId }); }
});
window.addEventListener('click', e => {
  if (swallowClick) { swallowClick = false; e.stopPropagation(); e.preventDefault(); }
}, true);
window.addEventListener('keydown', e => { if (drag && e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); endDrag(); } }, true);
window.addEventListener('blur', () => { if (drag || pressed) { endDrag(); } });
listEl.addEventListener('dblclick', e => { if (e.target === listEl) { cmd('newTerminal'); } });

// ---- toolbar above the list ----
function renderToolbar(kind: 'view' | 'editor'): void {
  const bar = $('toolbar');
  bar.replaceChildren(
    button('add', 'New Terminal', () => cmd('newTerminal')),
    button('layers', 'Open Preset...', () => cmd('openPreset')),
    button('layers-dot', 'New Layout', () => cmd('newLayout')),
  );
  const spacer = document.createElement('span');
  spacer.className = 'spacer';
  bar.appendChild(spacer);
  if (kind === 'view') {
    bar.append(
      button('go-to-file', 'Open in Editor (moves JadedTerminal into an editor tab)', () => cmd('openInEditor')),
      button('window', 'Open in New Window', () => cmd('openInNewWindow')),
    );
  } else {
    bar.append(
      button('window', 'Open in New Window', () => cmd('openInNewWindow')),
      button('layout-panel', 'Move Back to Panel', () => cmd('moveToPanel')),
    );
  }
}

function setParked(parked: boolean): void {
  document.body.classList.toggle('parked', parked);
  $('parked').classList.toggle('hidden', !parked);
  if (!parked) { fitAll(); focusActive(); }
}

// ---- splitter ----
const splitter = $('splitter');
splitter.addEventListener('mousedown', e => {
  e.preventDefault();
  const startX = e.clientX;
  const startW = $('side').getBoundingClientRect().width;
  const move = (ev: MouseEvent) => {
    const w = Math.max(120, Math.min(window.innerWidth * 0.7, startW - (ev.clientX - startX)));
    setListWidth(w);
  };
  const up = () => {
    window.removeEventListener('mousemove', move);
    window.removeEventListener('mouseup', up);
    document.body.classList.remove('resizing');
    post({ type: 'listWidth', width: Math.round($('side').getBoundingClientRect().width) });
  };
  document.body.classList.add('resizing');
  window.addEventListener('mousemove', move);
  window.addEventListener('mouseup', up);
});
function setListWidth(w: number): void {
  document.documentElement.style.setProperty('--list-width', `${w}px`);
}

document.querySelectorAll<HTMLElement>('[data-action]').forEach(b =>
  b.addEventListener('click', () => cmd(b.dataset.action!)));

// ---------------------------------------------------------------------------
// State sync
// ---------------------------------------------------------------------------
function applyLayout(next: Layout): void {
  layout = next;
  for (const id of [...views.keys()]) { if (!layout.terms[id]) { disposeView(id); } }
  for (const id of [...selected]) { if (!layout.terms[id]) { selected.delete(id); } }
  for (const id of Object.keys(layout.terms)) { if (!views.has(id)) { createView(id); } }
  emptyEl.classList.toggle('hidden', Object.keys(layout.terms).length > 0);
  renderPanes();
  renderList();
  fitAll();
}

function focusActive(): void {
  const v = layout.activeId ? views.get(layout.activeId) : undefined;
  if (v) { requestAnimationFrame(() => v.term.focus()); }
}

window.addEventListener('message', (ev: MessageEvent<ToWebview>) => {
  const m = ev.data;
  switch (m.type) {
    case 'init': {
      config = m.config;
      setListWidth(m.layout.listWidth || 220);
      renderToolbar(m.hostKind);
      setParked(m.parked);
      applyLayout(m.layout);
      for (const [id, data] of Object.entries(m.replay)) { if (data) { views.get(id)?.term.write(data); } }
      focusActive();
      break;
    }
    case 'parked': setParked(m.parked); break;
    case 'state': {
      const prevActive = layout.activeId;
      applyLayout(m.layout);
      if (layout.activeId !== prevActive) { focusActive(); }
      break;
    }
    case 'config': {
      config = m.config;
      for (const v of views.values()) { Object.assign(v.term.options, termOptions()); }
      renderPanes();
      fitAll();
      break;
    }
    case 'data': views.get(m.id)?.term.write(m.data); break;
    case 'paste': {
      const v = views.get(m.id);
      if (v && m.text) { v.term.paste(m.text); v.term.focus(); }
      break;
    }
    case 'focus': {
      if (m.id && layout.activeId !== m.id && layout.terms[m.id]) { layout.activeId = m.id; applyLayout(layout); }
      focusActive();
      break;
    }
    case 'clear': views.get(m.id)?.term.clear(); break;
    case 'pathsResult': {
      const cb = pendingReqs.get(m.reqId);
      pendingReqs.delete(m.reqId);
      cb?.(m.resolved);
      break;
    }
  }
});

// Several JadedTerminal hosts can show the same terminal; the one in use decides the shell's size.
window.addEventListener('focus', () => {
  post({ type: 'hostFocus' });
  const v = layout.activeId ? views.get(layout.activeId) : undefined;
  if (v && v.term.cols > 0) { post({ type: 'resize', id: v.id, cols: v.term.cols, rows: v.term.rows }); }
});

post({ type: 'ready' });
