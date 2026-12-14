// The shells themselves. Runs inside the pty host process (src/ptyhost.ts) and, as a fallback when
// the host cannot be started, inside the extension host. Knows nothing about VS Code.
import * as net from 'net';
import * as fs from 'fs';
import { ClientMsg, LineReader, ServerMsg } from './ptyproto';

interface IDisposable { dispose(): void }
export interface IPty {
  readonly pid: number;
  onData(cb: (d: string) => void): IDisposable;
  onExit(cb: (e: { exitCode: number; signal?: number }) => void): IDisposable;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(signal?: string): void;
  pause?(): void;
  resume?(): void;
}
export interface PtyModule {
  spawn(file: string, args: string[] | string, opts: Record<string, unknown>): IPty;
}

export interface CoreClient {
  send(m: ServerMsg): void;
  /** Bytes queued for this client and not yet written; drives flow control. */
  backlog(): number;
}

/** Output is batched this long before it is sent, so a burst becomes a few messages, not thousands. */
const BATCH_MS = 4;
/** Above this much unsent output for a client, its shells are paused until it catches up. */
const HIGH_WATER = 4 * 1024 * 1024;
const MAX_QUEUED_HOOKS = 50;

class CoreSession {
  owner: CoreClient | undefined;
  replay: string[] = [];
  replayLen = 0;
  pending = '';
  timer: NodeJS.Timeout | undefined;
  orphanTimer: NodeJS.Timeout | undefined;
  hookQueue: Record<string, unknown>[] = [];
  paused = false;
  constructor(readonly id: string, readonly pty: IPty, public cols: number, public rows: number, readonly maxReplay: number) { }
}

export class PtyCore {
  private readonly sessions = new Map<string, CoreSession>();
  private readonly clients = new Set<CoreClient>();
  private hookServer: net.Server | undefined;
  /** How long a shell with no window attached is kept alive. 0 = forever. */
  orphanTimeoutMs = 10 * 60_000;
  /** Called whenever the last session or client may have gone away. */
  onMaybeIdle: () => void = () => { };

  constructor(private readonly ptys: PtyModule, readonly hookPipe: string, private readonly log: (s: string) => void) { }

  get sessionCount(): number { return this.sessions.size; }
  get clientCount(): number { return this.clients.size; }

  // ---- clients ---------------------------------------------------------------
  addClient(c: CoreClient): void { this.clients.add(c); }

  removeClient(c: CoreClient): void {
    this.clients.delete(c);
    for (const s of this.sessions.values()) {
      if (s.owner !== c) { continue; }
      s.owner = undefined;
      this.flush(s);
      this.startOrphanTimer(s);
    }
    this.onMaybeIdle();
  }

  handle(c: CoreClient, m: ClientMsg): void {
    switch (m.t) {
      case 'spawn': this.spawn(c, m); break;
      case 'attach': {
        const sessions = [];
        for (const id of m.ids) {
          const s = this.sessions.get(id);
          if (!s) { continue; }
          if (s.owner && s.owner !== c) { this.flush(s); }
          s.owner = c;
          if (s.orphanTimer) { clearTimeout(s.orphanTimer); s.orphanTimer = undefined; }
          sessions.push({ id, pid: s.pty.pid, cols: s.cols, rows: s.rows });
          this.log(`attached session ${id} (pid ${s.pty.pid})`);
        }
        c.send({ t: 'attached', reqId: m.reqId, sessions });
        // Hook events that arrived while no window was attached, after the client knows the sessions.
        for (const id of m.ids) {
          const s = this.sessions.get(id);
          if (!s || s.owner !== c) { continue; }
          for (const msg of s.hookQueue.splice(0)) { c.send({ t: 'hook', msg }); }
          this.resumeIfDrained(s);
        }
        break;
      }
      case 'replay': {
        // Send what is pending first: the replay already contains it, and the client relies on
        // every 'data' before the reply being covered by it.
        const replay: Record<string, string> = {};
        for (const s of this.sessions.values()) {
          if (s.owner !== c) { continue; }
          this.flush(s);
          replay[s.id] = s.replay.join('');
        }
        c.send({ t: 'replay', reqId: m.reqId, replay });
        break;
      }
      case 'input': this.sessions.get(m.id)?.pty.write(m.data); break;
      case 'resize': {
        const s = this.sessions.get(m.id);
        if (s && m.cols > 0 && m.rows > 0 && (s.cols !== m.cols || s.rows !== m.rows)) {
          s.cols = m.cols; s.rows = m.rows;
          try { s.pty.resize(m.cols, m.rows); } catch { /* exited */ }
        }
        break;
      }
      case 'kill': this.kill(m.id); break;
      case 'resume': for (const s of this.sessions.values()) { if (s.owner === c) { this.resumeIfDrained(s); } } break;
      case 'setOrphanTimeout': this.orphanTimeoutMs = Math.max(0, m.ms); break;
      case 'hello': break;
    }
  }

  // ---- sessions --------------------------------------------------------------
  private spawn(c: CoreClient, m: Extract<ClientMsg, { t: 'spawn' }>): void {
    if (this.sessions.has(m.id)) { this.kill(m.id); }
    let p: IPty;
    try {
      p = this.ptys.spawn(m.file, m.args, { name: 'xterm-256color', cols: m.cols, rows: m.rows, cwd: m.cwd, useConpty: true, env: m.env });
    } catch (e) {
      c.send({ t: 'exit', id: m.id, code: -1, error: (e as Error).message });
      return;
    }
    const s = new CoreSession(m.id, p, m.cols, m.rows, Math.max(0, m.maxReplay));
    s.owner = c;
    this.sessions.set(m.id, s);
    p.onData(d => {
      if (this.sessions.get(s.id) !== s) { return; }
      s.replay.push(d);
      s.replayLen += d.length;
      while (s.replayLen > s.maxReplay && s.replay.length > 1) { s.replayLen -= s.replay.shift()!.length; }
      if (!s.owner) { return; }
      s.pending += d;
      s.timer ??= setTimeout(() => this.flush(s), BATCH_MS);
    });
    p.onExit(e => {
      if (this.sessions.get(s.id) !== s) { return; }
      this.flush(s);
      this.drop(s);
      s.owner?.send({ t: 'exit', id: s.id, code: e.exitCode });
      this.onMaybeIdle();
    });
  }

  private flush(s: CoreSession): void {
    if (s.timer) { clearTimeout(s.timer); s.timer = undefined; }
    if (!s.pending) { return; }
    const data = s.pending;
    s.pending = '';
    if (!s.owner) { return; }
    s.owner.send({ t: 'data', id: s.id, data });
    if (!s.paused && s.owner.backlog() > HIGH_WATER && s.pty.pause) {
      s.paused = true;
      try { s.pty.pause(); } catch { /* exited */ }
    }
  }

  private resumeIfDrained(s: CoreSession): void {
    if (!s.paused || (s.owner && s.owner.backlog() > HIGH_WATER)) { return; }
    s.paused = false;
    try { s.pty.resume?.(); } catch { /* exited */ }
  }

  private startOrphanTimer(s: CoreSession): void {
    if (s.orphanTimer) { clearTimeout(s.orphanTimer); }
    s.orphanTimer = undefined;
    // An orphan's output only goes to its replay buffer, so never leave it paused.
    this.resumeIfDrained(s);
    if (this.orphanTimeoutMs <= 0) { return; }
    s.orphanTimer = setTimeout(() => {
      if (s.owner) { return; }
      this.log(`killing orphaned session ${s.id} (pid ${s.pty.pid})`);
      this.kill(s.id);
    }, this.orphanTimeoutMs);
  }

  /** Forget a session; later hook events and exit for it are ignored. */
  private drop(s: CoreSession): void {
    if (this.sessions.get(s.id) === s) { this.sessions.delete(s.id); }
    if (s.timer) { clearTimeout(s.timer); s.timer = undefined; }
    if (s.orphanTimer) { clearTimeout(s.orphanTimer); s.orphanTimer = undefined; }
    s.hookQueue = [];
  }

  kill(id: string): void {
    const s = this.sessions.get(id);
    if (!s) { return; }
    this.drop(s);
    try { s.pty.kill(); } catch { /* already gone */ }
    this.onMaybeIdle();
  }

  killAll(): void {
    for (const id of [...this.sessions.keys()]) { this.kill(id); }
  }

  // ---- agent hooks -------------------------------------------------------------
  /** Listen for media/hook.js reports and route each to the window that owns its terminal. */
  startHookServer(): void {
    if (process.platform !== 'win32') { try { fs.unlinkSync(this.hookPipe); } catch { /* none */ } }
    const server = net.createServer(sock => {
      let size = 0;
      const reader = new LineReader(line => {
        try { this.onHook(JSON.parse(line)); } catch { /* malformed */ }
      });
      sock.setEncoding('utf8');
      sock.on('data', (d: string) => {
        size += d.length;
        if (size > 65536) { sock.destroy(); return; }
        reader.push(d);
      });
      sock.on('end', () => reader.push('\n'));
      sock.on('error', () => { /* client went away */ });
    });
    server.on('error', e => this.log(`hook pipe: ${(e as Error).message}`));
    server.listen(this.hookPipe);
    this.hookServer = server;
  }

  private onHook(msg: Record<string, unknown>): void {
    const s = typeof msg.termId === 'string' ? this.sessions.get(msg.termId) : undefined;
    if (!s) { return; }
    if (s.owner) { s.owner.send({ t: 'hook', msg }); return; }
    s.hookQueue.push(msg);
    if (s.hookQueue.length > MAX_QUEUED_HOOKS) { s.hookQueue.shift(); }
  }

  dispose(): void {
    this.killAll();
    this.hookServer?.close();
  }
}
