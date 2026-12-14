// How the extension reaches the shells: through the pty host process (persistent, the default) or,
// if that cannot be started or is turned off, a PtyCore inside the extension host (shells die with it).
import * as net from 'net';
import * as fs from 'fs';
import * as cp from 'child_process';
import * as path from 'path';
import { PtyCore, PtyModule } from './ptycore';
import { AttachedSession, ClientMsg, LineReader, PROTOCOL, ServerMsg, hostPipe, hostScriptFile, stateDir, tokenFile } from './ptyproto';

type Req = Extract<ClientMsg, { reqId: number }>;
type Reply<R extends Req> = R extends { t: 'attach' } ? Extract<ServerMsg, { t: 'attached' }>
  : R extends { t: 'replay' } ? Extract<ServerMsg, { t: 'replay' }> : never;

export abstract class Backend {
  /** Pipe the agent hook script must report to; handed to every shell as JADEDTERMINAL_PIPE. */
  abstract readonly hookPipe: string;
  /** True when shells outlive this extension host. */
  abstract readonly persistent: boolean;
  /** Server messages other than request replies. */
  onMessage: (m: ServerMsg) => void = () => { };
  /** The connection to the pty host was lost without dispose() being called. */
  onLost: () => void = () => { };

  private nextReq = 1;
  private waiting = new Map<number, { t: Req['t']; done: (m: ServerMsg) => void }>();

  abstract send(m: ClientMsg): void;
  abstract dispose(): void;

  request<R extends Req>(m: Omit<R, 'reqId'>): Promise<Reply<R>> {
    const reqId = this.nextReq++;
    return new Promise(resolve => {
      this.waiting.set(reqId, { t: m.t, done: r => resolve(r as Reply<R>) });
      this.send({ ...m, reqId } as ClientMsg);
    });
  }

  attach(ids: string[]): Promise<AttachedSession[]> {
    return this.request<Extract<ClientMsg, { t: 'attach' }>>({ t: 'attach', ids }).then(r => r.sessions);
  }

  /** Calls back synchronously as the reply is read (not on a later microtask), so the caller can
   *  switch to live output before any 'data' that follows the reply is dispatched. */
  replay(onReply: (replay: Record<string, string>) => void): void {
    const reqId = this.nextReq++;
    this.waiting.set(reqId, { t: 'replay', done: m => onReply(m.t === 'replay' ? m.replay : {}) });
    this.send({ t: 'replay', reqId });
  }

  protected receive(m: ServerMsg): void {
    if ('reqId' in m) {
      const w = this.waiting.get(m.reqId);
      this.waiting.delete(m.reqId);
      w?.done(m);
      return;
    }
    this.onMessage(m);
  }

  /** Requests still outstanding when the connection drops get an empty answer. */
  protected failPending(): void {
    for (const [reqId, w] of this.waiting) {
      w.done(w.t === 'attach' ? { t: 'attached', reqId, sessions: [] } : { t: 'replay', reqId, replay: {} });
    }
    this.waiting.clear();
  }
}

/** Shells inside the extension host: the pre-pty-host behaviour, used as a fallback. */
export class LocalBackend extends Backend {
  readonly persistent = false;
  readonly hookPipe: string;
  private readonly core: PtyCore;
  private readonly client = { send: (m: ServerMsg) => this.receive(m), backlog: () => 0 };

  constructor(ptys: PtyModule) {
    super();
    this.hookPipe = process.platform === 'win32'
      ? `\\\\.\\pipe\\jadedterminal-hook-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
      : path.join(stateDir(), `hook-${process.pid}.sock`);
    fs.mkdirSync(stateDir(), { recursive: true });
    this.core = new PtyCore(ptys, this.hookPipe, s => console.error('JadedTerminal:', s));
    this.core.orphanTimeoutMs = 0;
    this.core.addClient(this.client);
    this.core.startHookServer();
  }

  // Async like the socket, so callers see the same ordering either way.
  send(m: ClientMsg): void { queueMicrotask(() => this.core.handle(this.client, m)); }

  dispose(): void { this.core.dispose(); }
}

/** Shells in the pty host process, reached over a named pipe / Unix socket. */
export class RemoteBackend extends Backend {
  readonly persistent = true;
  hookPipe = '';
  hostPid = 0;
  private disposed = false;

  private constructor(private readonly sock: net.Socket) {
    super();
  }

  /**
   * Connect to the running pty host, starting one first if there is none.
   * @param script the built dist/ptyhost.js shipped with the extension
   * @param ptyPaths where VS Code keeps node-pty, tried in order by the host
   */
  static async connect(script: string, ptyPaths: string[], orphanTimeoutMs: number): Promise<RemoteBackend> {
    installHostScript(script);
    let sock = await tryConnect(hostPipe());
    if (!sock) {
      startHost(ptyPaths);
      const deadline = Date.now() + 8000;
      while (!sock && Date.now() < deadline) {
        await delay(100);
        sock = await tryConnect(hostPipe());
      }
      if (!sock) { throw new Error('the pty host did not start (see ~/.jadedterminal/ptyhost-v1.log)'); }
    }
    // A host that has only just started may not have written its token yet: retry briefly.
    for (let attempt = 1; ; attempt++) {
      const b = new RemoteBackend(sock);
      try {
        await b.handshake(orphanTimeoutMs);
        return b;
      } catch (e) {
        if (attempt >= 5) { throw e; }
        await delay(200 * attempt);
        sock = await tryConnect(hostPipe());
        if (!sock) { throw e; }
      }
    }
  }

  private handshake(orphanTimeoutMs: number): Promise<void> {
    const sock = this.sock;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { sock.destroy(); reject(new Error('the pty host did not answer')); }, 5000);
      let welcomed = false;
      const reader = new LineReader(line => {
        let m: ServerMsg;
        try { m = JSON.parse(line); } catch { return; }
        if (!welcomed) {
          if (m.t !== 'welcome' || m.v !== PROTOCOL) { sock.destroy(); return; }
          welcomed = true;
          clearTimeout(timer);
          this.hookPipe = m.hookPipe;
          this.hostPid = m.pid;
          resolve();
          return;
        }
        this.receive(m);
      });
      sock.setEncoding('utf8');
      sock.on('data', (d: string) => reader.push(d));
      sock.on('error', () => { /* handled by close */ });
      sock.on('close', () => {
        clearTimeout(timer);
        this.failPending();
        if (!welcomed) { reject(new Error('the pty host refused the connection')); return; }
        if (!this.disposed) { this.onLost(); }
      });
      let token = '';
      try { token = fs.readFileSync(tokenFile(), 'utf8').trim(); } catch { /* host still writing it */ }
      this.write({ t: 'hello', token, v: PROTOCOL, orphanTimeoutMs });
    });
  }

  private write(m: ClientMsg): void {
    if (!this.sock.destroyed) { this.sock.write(JSON.stringify(m) + '\n'); }
  }

  send(m: ClientMsg): void { this.write(m); }

  /** Close our connection only: the host keeps the shells for the next extension host to attach. */
  dispose(): void {
    this.disposed = true;
    this.sock.end();
  }
}

function delay(ms: number): Promise<void> { return new Promise(r => setTimeout(r, ms)); }

function tryConnect(pipe: string): Promise<net.Socket | undefined> {
  return new Promise(resolve => {
    const s = net.connect(pipe);
    s.once('connect', () => { s.removeAllListeners('error'); resolve(s); });
    s.once('error', () => { s.destroy(); resolve(undefined); });
  });
}

/** Run the host from ~/.jadedterminal so reinstalling the extension can replace its folder. */
function installHostScript(src: string): void {
  const dst = hostScriptFile();
  const body = fs.readFileSync(src);
  fs.mkdirSync(path.dirname(dst), { recursive: true });
  if (fs.existsSync(dst) && fs.readFileSync(dst).equals(body)) { return; }
  // A running host already has its copy in memory; replacing the file only affects the next start.
  const tmp = `${dst}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, body);
  fs.renameSync(tmp, dst);
}

function startHost(ptyPaths: string[]): void {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) { if (v !== undefined) { env[k] = v; } }
  env.ELECTRON_RUN_AS_NODE = '1';
  env.JADEDTERMINAL_PTY_PATHS = JSON.stringify(ptyPaths);
  const child = cp.spawn(process.execPath, [hostScriptFile()], {
    cwd: stateDir(), env, detached: true, stdio: 'ignore', windowsHide: true,
  });
  child.on('error', () => { /* connect() reports the failure */ });
  child.unref();
}
