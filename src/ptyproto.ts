// Wire protocol between the extension and the pty host: the background process that owns the
// shells so they outlive extension-host restarts (window reloads, extension installs/updates).
// Newline-delimited JSON over a named pipe (Windows) or a Unix socket.
import * as os from 'os';
import * as path from 'path';

/** Bump on any incompatible change: a new version gets its own pipe, so an old host keeps its shells. */
export const PROTOCOL = 1;

export type ClientMsg =
  | { t: 'hello'; token: string; v: number; orphanTimeoutMs: number }
  | { t: 'spawn'; id: string; file: string; args: string[]; cwd: string; env: Record<string, string>; cols: number; rows: number; maxReplay: number }
  /** Take over these sessions (those still alive); the reply lists them. */
  | { t: 'attach'; reqId: number; ids: string[] }
  /** Everything each of this client's sessions has printed so far (bounded by maxReplay). */
  | { t: 'replay'; reqId: number }
  | { t: 'input'; id: string; data: string }
  | { t: 'resize'; id: string; cols: number; rows: number }
  | { t: 'kill'; id: string }
  /** The client's socket drained: resume shells paused for flow control. */
  | { t: 'resume' }
  | { t: 'setOrphanTimeout'; ms: number };

export interface AttachedSession { id: string; pid: number; cols: number; rows: number }

export type ServerMsg =
  | { t: 'welcome'; v: number; pid: number; hookPipe: string }
  | { t: 'data'; id: string; data: string }
  | { t: 'exit'; id: string; code: number; error?: string }
  /** A Claude Code / Codex hook event for one of this client's terminals (see media/hook.js). */
  | { t: 'hook'; msg: Record<string, unknown> }
  | { t: 'attached'; reqId: number; sessions: AttachedSession[] }
  | { t: 'replay'; reqId: number; replay: Record<string, string> };

export function stateDir(): string {
  return path.join(os.homedir(), '.jadedterminal');
}

function userTag(): string {
  let u = 'user';
  try { u = os.userInfo().username; } catch { /* no passwd entry */ }
  return u.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 32) || 'user';
}

/** Pipe the extension talks to the pty host on. One host per user and protocol version. */
export function hostPipe(): string {
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\jadedterminal-ptyhost-${userTag()}-v${PROTOCOL}`
    : path.join(stateDir(), `ptyhost-v${PROTOCOL}.sock`);
}

/** Pipe the agent hook script reports to. Stable, so shells keep reporting after a reload. */
export function hookPipe(): string {
  return process.platform === 'win32'
    ? `\\\\.\\pipe\\jadedterminal-hook-${userTag()}-v${PROTOCOL}`
    : path.join(stateDir(), `hook-v${PROTOCOL}.sock`);
}

/** Random secret the host writes at start; a client must present it before it is served. */
export function tokenFile(): string {
  return path.join(stateDir(), `ptyhost-v${PROTOCOL}.token`);
}

export function hostScriptFile(): string {
  return path.join(stateDir(), `ptyhost-v${PROTOCOL}.js`);
}

export function hostLogFile(): string {
  return path.join(stateDir(), `ptyhost-v${PROTOCOL}.log`);
}

/** Splits a utf8 stream into lines. */
export class LineReader {
  private buf = '';
  constructor(private readonly onLine: (line: string) => void) { }
  push(chunk: string): void {
    this.buf += chunk;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i);
      this.buf = this.buf.slice(i + 1);
      if (line) { this.onLine(line); }
    }
  }
}
