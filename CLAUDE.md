# JadedTerminal

VS Code extension (publisher `jadedsoftware`, id `jadedsoftware.jadedterminal`): a grouped terminal panel
built on xterm.js and VS Code's own node-pty. Formerly "GroupTerm".

## Never install the extension into the user's running VS Code without asking

Do not run `code --install-extension` (or anything that reloads the window / restarts the extension host)
unless the user asks for it in this conversation. The user runs their Claude Code and Codex sessions inside
JadedTerminal, so restarting the extension host interrupts them. Build and package only:

- `npm run typecheck`, `npm run build`, `npm run package` (writes `jadedterminal-<version>.vsix`)
- To try a change live, use an Extension Development Host (F5) or tell the user the .vsix is ready.

Shells run in the pty host (below), so they survive an extension host restart. But anything that changes
`src/ptyhost.ts`, `src/ptycore.ts` or `src/ptyproto.ts` only takes effect once the running host exits
(all its terminals closed), and an incompatible protocol change must bump `PROTOCOL` in `src/ptyproto.ts`.

## Layout

- `src/extension.ts` - activation, the Manager (layout, webviews, commands, agent hook events).
- `src/webview/main.ts`, `media/webview.css` - the panel UI (xterm.js).
- `src/protocol.ts` - extension <-> webview messages and the saved layout types.
- `src/ptyhost.ts` - the background pty host process; `src/ptycore.ts` - the shells (used by the host and by
  the in-process fallback); `src/ptyproto.ts` - host wire protocol and pipe names; `src/backend.ts` - the
  extension's side (connect or start the host, else fall back to in-process).
- `src/agenthooks.ts` - finds / adds the hook entries in Claude Code's `settings.json` (only after the user agrees).
- `media/hook.js` - Claude Code / Codex hook script, installed to `~/.jadedterminal/hook.js`.

## Runtime files (`~/.jadedterminal`)

`hook.js`, `ptyhost-v<N>.js` (copy the host runs from, so reinstalling can replace the extension folder),
`ptyhost-v<N>.token`, `ptyhost-v<N>.log`.
