# JadedTerminal

A terminal panel for VS Code built on xterm.js and VS Code's own node-pty:

- **Grouped list** on the right: named, collapsible groups. Drag terminals between groups and drag groups to reorder them. Right-click for the menu.
- **Fixed header** above each terminal showing its icon, name and group. A program's own title is shown dimmed beside it and never replaces your name.
- **Colour = border**: a terminal's colour (theme ANSI colour or a custom hex) draws its border, header tint and list stripe.
- Layout (groups, names, icons, colours) is saved per workspace. On reload, fresh shells are started in the same places.

Build: `npm run build`. Package: `npm run package`. Install with `code --install-extension jadedterminal-0.1.0.vsix`.
