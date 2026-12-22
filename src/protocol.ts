// Shared between the extension host and the webview.

export interface TermMeta {
  id: string;
  /** User-facing name. Never overwritten by the shell's title escape sequences. */
  name: string;
  /** Codicon id, e.g. "terminal-powershell". */
  icon: string;
  /** Theme colour id ("terminal.ansiRed") or hex ("#ff8800"). Drives the border. */
  color?: string;
  cwd: string;
  profile?: string;
  /** Startup command typed into the shell when opened from a preset. */
  command?: string;
  /** Set when this terminal is one pane of a split. */
  splitId?: string;
  /** The user named it by hand; agents (Claude Code, Codex) then leave the name alone. */
  userNamed?: boolean;
  /** The user picked the icon by hand; agents may only set it while this is unset. */
  userIcon?: boolean;
  /** The user picked the colour by hand (or "no colour" on purpose); agents may only set it while this is unset. */
  userColor?: boolean;
  /** Live state of a Claude Code / Codex session running in it, reported by their hooks. */
  agent?: AgentStatus;
  /** The last agent conversation started in it and not ended; reopened if the shell has to be restarted. */
  resume?: AgentResume;
}

export interface AgentResume {
  /** "claude", "codex" or "agy" (Antigravity CLI). */
  agent: string;
  session: string;
  /** Where the agent was running; resuming is per directory. */
  cwd?: string;
}

/**
 * What the agent is doing. background: the turn ended but background shells / subagents it started
 * are still running. ('waiting' is only found in layouts saved by older versions: read it as busy + waiting.)
 */
export type AgentState = 'idle' | 'busy' | 'background' | 'done' | 'waiting';

export interface AgentStatus {
  /** "claude", "codex", ... */
  name: string;
  state: AgentState;
  /** It asked for the user (a permission prompt or question), on top of whatever it is doing. */
  waiting?: boolean;
}

/** Terminals shown side by side. Members are contiguous in their group's termIds. */
export interface Split {
  id: string;
  name: string;
  collapsed: boolean;
}

export interface PresetTerminal {
  name: string;
  cwd: string;
  icon: string;
  color?: string;
  profile?: string;
  command?: string;
  /** Icon / colour were picked by hand, so agents leave them alone after the preset opens. */
  userIcon?: boolean;
  userColor?: boolean;
  /** Terminals sharing the same key form one split. */
  split?: string;
  splitName?: string;
}

export interface PresetGroup {
  name: string;
  terminals: PresetTerminal[];
}

export interface Preset {
  name: string;
  groups: PresetGroup[];
}

/** Top level of the list: a layout holding several groups. Saved and reopened as one preset. */
export interface Root {
  id: string;
  name: string;
  collapsed: boolean;
  /** Name of the preset this layout was opened from or last saved as. */
  preset?: string;
}

export interface Group {
  id: string;
  name: string;
  collapsed: boolean;
  termIds: string[];
  rootId: string;
}

export interface Layout {
  roots: Root[];
  /** Flat list; a group's root is group.rootId, and order within a root follows this array. */
  groups: Group[];
  splits: Record<string, Split>;
  terms: Record<string, TermMeta>;
  activeId?: string;
  listWidth: number;
}

export interface TermConfig {
  fontFamily: string;
  fontSize: number;
  lineHeight: number;
  letterSpacing: number;
  fontWeight: string;
  fontWeightBold: string;
  cursorStyle: 'block' | 'bar' | 'underline';
  cursorBlink: boolean;
  scrollback: number;
  minimumContrastRatio: number;
  drawBoldTextInBrightColors: boolean;
  rightClickBehavior: string;
  windowsBuild?: number;
  borderWidth: number;
  shiftEnterSequence: string;
}

export type ToWebview =
  | { type: 'init'; layout: Layout; config: TermConfig; replay: Record<string, string>; hostKind: 'view' | 'editor'; parked: boolean }
  | { type: 'parked'; parked: boolean }
  | { type: 'state'; layout: Layout }
  | { type: 'config'; config: TermConfig }
  | { type: 'data'; id: string; data: string }
  | { type: 'paste'; id: string; text: string }
  | { type: 'focus'; id?: string }
  | { type: 'clear'; id: string }
  | { type: 'pathsResult'; reqId: number; resolved: (string | null)[] };

export type FromWebview =
  | { type: 'ready' }
  | { type: 'hostFocus' }
  | { type: 'input'; id: string; data: string }
  | { type: 'resize'; id: string; cols: number; rows: number }
  | { type: 'select'; id: string }
  | { type: 'command'; command: string; arg?: { termId?: string; termIds?: string[]; groupId?: string; rootId?: string; splitId?: string } }
  | { type: 'move'; id: string; groupId: string; beforeId?: string; joinId?: string }
  | { type: 'moveSplit'; splitId: string; groupId: string; beforeId?: string }
  | { type: 'toggleSplit'; splitId: string }
  | { type: 'moveGroup'; groupId: string; rootId: string; beforeGroupId?: string }
  | { type: 'moveRoot'; rootId: string; beforeRootId?: string }
  | { type: 'toggleRoot'; rootId: string }
  | { type: 'toggleGroup'; groupId: string }
  | { type: 'listWidth'; width: number }
  | { type: 'copy'; text: string }
  | { type: 'paste'; id: string }
  | { type: 'openLink'; id: string; url: string; label?: string }
  | { type: 'checkPaths'; reqId: number; id: string; paths: string[] }
  | { type: 'openFile'; path: string; line?: number; col?: number };
