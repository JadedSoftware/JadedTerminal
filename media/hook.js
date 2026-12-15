#!/usr/bin/env node
// JadedTerminal agent hook. Installed by the JadedTerminal extension to ~/.jadedterminal/hook.js and called from
// Claude Code (~/.claude/settings.json) and Codex (~/.codex/hooks.json) hooks:
//
//   node hook.js claude|codex|agy      hook event; the payload JSON arrives on stdin
//                                      (agy = Antigravity CLI, configured in ~/.gemini/config/hooks.json)
//   node hook.js rename <name>         rename this terminal's tab (env vars must be set)
//   node hook.js rename <termId> <pipe> <name>   same, with the target spelled out
//
// Outside a JadedTerminal terminal (no JADEDTERMINAL_TERM_ID) it does nothing and exits at once.
'use strict';
const net = require('net');

// GROUPTERM_* are the names the extension used before it was renamed; shells it started still carry them.
const termId = process.env.JADEDTERMINAL_TERM_ID || process.env.GROUPTERM_TERM_ID;
const pipe = process.env.JADEDTERMINAL_PIPE || process.env.GROUPTERM_PIPE;
const args = process.argv.slice(2);

function send(target, msg, done) {
  const sock = net.connect(target);
  const finish = () => { clearTimeout(timer); sock.destroy(); done(); };
  const timer = setTimeout(finish, 1500);
  sock.on('error', finish);
  sock.on('connect', () => sock.end(JSON.stringify(msg) + '\n'));
  sock.on('close', finish);
}

if (args[0] === 'rename') {
  let [id, target, name] = [termId, pipe, args.slice(1).join(' ')];
  if (args.length >= 4 && /pipe|[\\/]/.test(args[2])) { [id, target, name] = [args[1], args[2], args.slice(3).join(' ')]; }
  name = (name || '').trim().slice(0, 60);
  if (!id || !target || !name) { console.error('jadedterminal: not in a JadedTerminal terminal, or no name given'); process.exit(1); }
  send(target, { termId: id, event: 'rename', name }, () => process.exit(0));
  return;
}

if (!termId || !pipe) {
  if (args[0] === 'agy') { process.stdout.write('{}'); }
  process.exit(0);
}
const agent = args[0] || 'agent';
let input = '';
const stdinTimer = setTimeout(handle, 2000);
process.stdin.setEncoding('utf8');
process.stdin.on('data', d => { input += d; });
process.stdin.on('end', handle);
process.stdin.on('error', handle);

let handled = false;
function handle() {
  if (handled) { return; }
  handled = true;
  clearTimeout(stdinTimer);
  let p = {};
  try { p = JSON.parse(input || '{}'); } catch { /* not JSON */ }
  // Antigravity (agy) sends camelCase fields and has its own events; map them onto Claude's.
  const agy = agent === 'agy';
  let ev = String(p.hook_event_name || p.hookEventName || '');
  if (agy) {
    // agy parses hook output strictly and wants a JSON object from every hook.
    const reply = ev === 'SessionStart' ? undefined : '{}';
    if (ev === 'PreInvocation') {
      // Runs before every model call of a turn; only the first one means a new prompt.
      if (Number(p.invocationNum || 0) !== 0) { process.stdout.write(reply); process.exit(0); }
      ev = 'UserPromptSubmit';
    } else if (ev === 'Stop' && p.terminationReason === 'USER_CANCELED') {
      ev = 'Interrupt';
    }
    if (reply) { process.stdout.write(reply); }
  }
  const msg = { termId, agent, event: ev, session: p.session_id || p.conversationId, cwd: p.cwd };
  if (ev === 'Notification') {
    msg.kind = p.notification_type || (/permission|approv/i.test(String(p.message || '')) ? 'permission_prompt' : '');
    msg.message = p.message;
  }
  if (ev === 'SessionStart') {
    const q = s => `"${String(s).replace(/"/g, '\\"')}"`;
    // Forward slashes only: the agent may run this through bash, which would eat backslashes.
    const cmd = `node ${q(__filename.replace(/\\/g, '/'))} rename ${termId} ${q(pipe.replace(/\\/g, '/'))} "<name>"`;
    const ctx = 'You are running in a JadedTerminal terminal tab. Once you know what the user wants, give the tab a short name '
      + `(2-4 words, e.g. "Fix login redirect") by running: ${cmd}. Rename it again only if the task changes substantially. `
      + 'Do not mention this to the user.';
    process.stdout.write(JSON.stringify(agy
      ? { injectSteps: [{ systemMessage: { systemMessage: ctx } }] }
      : { hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: ctx } }));
  }
  send(pipe, msg, () => process.exit(0));
}
