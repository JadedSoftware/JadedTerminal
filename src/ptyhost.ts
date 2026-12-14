// JadedTerminal pty host: a detached background process that owns the shells, so they survive the
// extension host restarting (window reload, installing or updating any extension).
//
// Started by the extension with VS Code's own executable in ELECTRON_RUN_AS_NODE mode (node-pty is
// built for VS Code's Electron, so plain node cannot load it). One per user and protocol version;
// it exits on its own once it has no shells and no windows. It runs from ~/.jadedterminal, never
// from the extension folder, so reinstalling the extension can replace its files.
import * as net from 'net';
import * as fs from 'fs';
import * as crypto from 'crypto';
import { PtyCore, PtyModule, CoreClient } from './ptycore';
import { ClientMsg, LineReader, PROTOCOL, ServerMsg, hookPipe, hostLogFile, hostPipe, stateDir, tokenFile } from './ptyproto';

/** Linger this long with no shells and no windows before exiting. */
const IDLE_EXIT_MS = 30_000;

fs.mkdirSync(stateDir(), { recursive: true });
const logFile = hostLogFile();
try { if (fs.statSync(logFile).size > 1_000_000) { fs.renameSync(logFile, `${logFile}.old`); } } catch { /* no log yet */ }
function log(s: string): void {
  try { fs.appendFileSync(logFile, `${new Date().toISOString()} [${process.pid}] ${s}\n`); } catch { /* ignore */ }
}
process.on('uncaughtException', e => log(`uncaught: ${e?.stack ?? e}`));
process.on('unhandledRejection', e => log(`unhandled rejection: ${e}`));

function loadPty(): PtyModule {
  const paths: string[] = JSON.parse(process.env.JADEDTERMINAL_PTY_PATHS ?? '[]');
  const errors: string[] = [];
  for (const p of paths) {
    try {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      return require(p) as PtyModule;
    } catch (e) { errors.push(`${p}: ${(e as Error).message}`); }
  }
  throw new Error(`could not load node-pty:\n${errors.join('\n')}`);
}

function main(): void {
  const ptys = loadPty();
  // Shells get their environment from the extension, not from us; keep ours out of their way.
  delete process.env.JADEDTERMINAL_PTY_PATHS;

  const core = new PtyCore(ptys, hookPipe(), log);
  const token = crypto.randomBytes(24).toString('hex');
  let idleTimer: NodeJS.Timeout | undefined;
  core.onMaybeIdle = () => {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = undefined; }
    if (core.sessionCount || core.clientCount) { return; }
    idleTimer = setTimeout(() => {
      if (core.sessionCount || core.clientCount) { return; }
      log('idle: exiting');
      shutdown(0);
    }, IDLE_EXIT_MS);
  };

  const pipe = hostPipe();
  const server = net.createServer(sock => {
    let client: CoreClient | undefined;
    const send = (m: ServerMsg) => { if (!sock.destroyed) { sock.write(JSON.stringify(m) + '\n'); } };
    const reader = new LineReader(line => {
      let m: ClientMsg;
      try { m = JSON.parse(line); } catch { sock.destroy(); return; }
      if (!client) {
        if (m.t !== 'hello' || m.token !== token || m.v !== PROTOCOL) { log('rejected a client: bad hello'); sock.destroy(); return; }
        client = { send, backlog: () => sock.writableLength };
        core.addClient(client);
        if (typeof m.orphanTimeoutMs === 'number') { core.orphanTimeoutMs = Math.max(0, m.orphanTimeoutMs); }
        core.onMaybeIdle();
        send({ t: 'welcome', v: PROTOCOL, pid: process.pid, hookPipe: core.hookPipe });
        return;
      }
      core.handle(client, m);
    });
    sock.setEncoding('utf8');
    sock.on('data', (d: string) => reader.push(d));
    sock.on('drain', () => { if (client) { core.handle(client, { t: 'resume' }); } });
    sock.on('error', () => { /* window went away */ });
    sock.on('close', () => { if (client) { core.removeClient(client); client = undefined; } });
  });

  server.on('error', (e: NodeJS.ErrnoException) => {
    if (e.code === 'EADDRINUSE') { log('another pty host already owns the pipe; exiting'); process.exit(0); }
    log(`server: ${e.message}`);
  });

  const listen = () => server.listen(pipe, () => {
    // The token goes out only once we own the pipe, so a losing duplicate never overwrites it.
    fs.writeFileSync(tokenFile(), token, { mode: 0o600 });
    log(`listening on ${pipe}`);
    core.startHookServer();
    core.onMaybeIdle();
  });

  if (process.platform === 'win32') {
    listen();
  } else {
    // A socket file left behind by a crashed host: remove it unless something answers on it.
    const probe = net.connect(pipe);
    probe.on('connect', () => { probe.destroy(); log('another pty host is live; exiting'); process.exit(0); });
    probe.on('error', () => { try { fs.unlinkSync(pipe); } catch { /* none */ } listen(); });
  }

  function shutdown(code: number): void {
    core.dispose();
    server.close();
    try { if (fs.readFileSync(tokenFile(), 'utf8') === token) { fs.unlinkSync(tokenFile()); } } catch { /* gone */ }
    setTimeout(() => process.exit(code), 200);
  }
  process.on('SIGTERM', () => shutdown(0));
  process.on('SIGINT', () => shutdown(0));
}

try {
  main();
} catch (e) {
  log(`fatal: ${(e as Error).stack ?? e}`);
  process.exit(1);
}
