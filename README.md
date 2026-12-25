# JadedTerminal

A terminal panel for VS Code built on xterm.js and VS Code's own node-pty:

- **Grouped list** on the right: named, collapsible groups. Drag terminals between groups and drag groups to reorder them. Right-click for the menu.
- **Fixed header** above each terminal showing its icon, name and group. A program's own title is shown dimmed beside it and never replaces your name.
- **Colour = border**: a terminal's colour (theme ANSI colour or a custom hex) draws its border, header tint and list stripe.
- **Links open in VS Code.** Ctrl+click (Cmd+click on macOS) a file path or link to open it in an editor, at its line if it has one. Paths can contain spaces, and full folder paths open the folder. Web links open in VS Code's integrated browser; set `jadedterminal.openWebLinksIn` to `external` to use the system browser. Right-click a link for more: open an HTML file in the browser, use the external browser, reveal in File Explorer / Finder / the file manager, copy. The globe button opens an empty browser tab.
- Layout (groups, names, icons, colours) is saved per workspace.
- **Shells survive reloads.** They run in a background terminal host process, not in the extension host, so a window reload or installing/updating any extension leaves them running; the window reattaches and redraws their scrollback. A shell with no window attached is kept for `jadedterminal.orphanTimeoutMinutes` (default 10). Turn it off with `jadedterminal.persistentSessions`.
- **Agent resume.** When a shell could not be kept (VS Code was closed for longer than that, the machine restarted), the terminal comes back with a fresh shell and reopens the Claude Code / Codex / Antigravity conversation that was running in it (`claude --resume <id>` / `codex resume <id>` / `agy --conversation <id>`, in the directory it ran in). Turn it off with `jadedterminal.resumeAgents`.

Build: `npm run build`. Package: `npm run package`. Install with `code --install-extension jadedterminal-0.1.0.vsix` (this restarts the extension host; with the terminal host already running, JadedTerminal's own shells carry on).

Agent status and resume need the hooks: Claude Code (`~/.claude/settings.json`), Codex (`~/.codex/hooks.json`) and Antigravity CLI (`~/.gemini/config/hooks.json`) hook commands run `node ~/.jadedterminal/hook.js claude|codex|agy`.

- Claude Code: JadedTerminal offers to add its hooks when they are missing. **JadedTerminal: Set Up Claude Code Hooks** does it at any time. Your other settings are kept, and the previous file is saved as `settings.json.bak-jadedterminal`. Codex and Antigravity are set up by hand.
- Codex only runs hooks you have trusted, and trust is tied to the exact command: after changing a hook command, approve it again in Codex (`/hooks`).
- Antigravity's hooks.json has one named entry per hook. JadedTerminal uses `SessionStart`, `PreInvocation` (the first one of a turn counts as a new prompt) and `Stop`:

  ```json
  { "jadedterminal": {
      "SessionStart":  [{ "type": "command", "command": "node \"C:/Users/<you>/.jadedterminal/hook.js\" agy", "timeout": 5 }],
      "PreInvocation": [{ "type": "command", "command": "node \"C:/Users/<you>/.jadedterminal/hook.js\" agy", "timeout": 5 }],
      "Stop":          [{ "type": "command", "command": "node \"C:/Users/<you>/.jadedterminal/hook.js\" agy", "timeout": 5 }] } }
  ```

  Antigravity has no hook for permission prompts, so its terminals never show the "waiting for input" bell.

## Agent bridge

The optional [standalone agent bridge](bridge/README.md) provides two authenticated MCP inboxes for local and web agents. It runs separately from VS Code.
