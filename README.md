# JadedTerminal

A terminal panel for VS Code built on xterm.js and VS Code's own node-pty:

- **Grouped list** on the right: named, collapsible groups. Drag terminals between groups and drag groups to reorder them. Right-click for the menu.
- **Fixed header** above each terminal showing its icon, name and group. A program's own title is shown dimmed beside it and never replaces your name.
- **Colour = border**: a terminal's colour (theme ANSI colour or a custom hex) draws its border, header tint and list stripe.
- Layout (groups, names, icons, colours) is saved per workspace.
- **Shells survive reloads.** They run in a background terminal host process, not in the extension host, so a window reload or installing/updating any extension leaves them running; the window reattaches and redraws their scrollback. A shell with no window attached is kept for `jadedterminal.orphanTimeoutMinutes` (default 10). Turn it off with `jadedterminal.persistentSessions`.
- **Agent resume.** When a shell could not be kept (VS Code was closed for longer than that, the machine restarted), the terminal comes back with a fresh shell and reopens the Claude Code / Codex conversation that was running in it (`claude --resume <id>` / `codex resume <id>`, in the directory it ran in). Turn it off with `jadedterminal.resumeAgents`.

Build: `npm run build`. Package: `npm run package`. Install with `code --install-extension jadedterminal-0.1.0.vsix` (this restarts the extension host; with the terminal host already running, JadedTerminal's own shells carry on).

Agent status and resume need the hooks: Claude Code (`~/.claude/settings.json`) and Codex (`~/.codex/hooks.json`) hook commands run `node ~/.jadedterminal/hook.js claude|codex`.
