import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

// Claude Code only reports to JadedTerminal if its settings.json runs ~/.jadedterminal/hook.js.
// This file finds and adds those entries; asking the user first is up to the caller.

/** The Claude Code events media/hook.js and Manager.onAgentEvent make use of. */
const CLAUDE_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PermissionRequest', 'Notification', 'Stop', 'SessionEnd'];

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

export function claudeSettingsPath(): string {
  return path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'settings.json');
}

function hookCommand(): string {
  // Windows: a full path with forward slashes works whichever shell Claude Code runs hooks in.
  const home = process.platform === 'win32' ? os.homedir().replace(/\\/g, '/') : '$HOME';
  return `node "${home}/.jadedterminal/hook.js" claude`;
}

/** Throws if the file is there but is not a JSON object: it must then be left alone. */
function readSettings(file: string): { settings: Json; text?: string } {
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') { return { settings: {} }; }
    throw e;
  }
  const body = text.replace(/^\uFEFF/, '');
  const settings: unknown = body.trim() ? JSON.parse(body) : {};
  if (!isObject(settings)) { throw new Error('it is not a JSON object'); }
  return { settings, text };
}

function missingEvents(settings: Json): string[] {
  const hooks = settings.hooks ?? {};
  if (!isObject(hooks)) { throw new Error('"hooks" is not an object'); }
  return CLAUDE_EVENTS.filter(ev => {
    const entries = hooks[ev] ?? [];
    if (!Array.isArray(entries)) { throw new Error(`"hooks.${ev}" is not an array`); }
    return !entries.some(entry => isObject(entry) && Array.isArray(entry.hooks) && entry.hooks.some(h =>
      isObject(h) && typeof h.command === 'string' && /\.jadedterminal[\\/]+hook\.js/.test(h.command)));
  });
}

/** Is Claude Code in use here, with hooks allowed, but not (fully) reporting to JadedTerminal? */
export function claudeHooksNeeded(file = claudeSettingsPath()): boolean {
  if (!fs.existsSync(path.dirname(file))) { return false; }
  const { settings } = readSettings(file);
  return settings.disableAllHooks !== true && missingEvents(settings).length > 0;
}

/**
 * Add the missing hooks, keeping everything else in the file. The previous version is saved beside it.
 * Returns the events added (none if already set up).
 */
export function addClaudeHooks(file = claudeSettingsPath()): string[] {
  const { settings, text } = readSettings(file);
  const missing = missingEvents(settings);
  if (!missing.length) { return []; }
  const hooks = (settings.hooks ??= {}) as Record<string, unknown[]>;
  for (const ev of missing) {
    (hooks[ev] ??= []).push({ hooks: [{ type: 'command', command: hookCommand(), timeout: 5 }] });
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (text !== undefined) { fs.copyFileSync(file, `${file}.bak-jadedterminal`); }
  const indent = /^([ \t]+)"/m.exec(text ?? '')?.[1] ?? '  ';
  // Written in place, not renamed over: settings.json may be a symlink into a dotfiles folder.
  fs.writeFileSync(file, JSON.stringify(settings, null, indent) + '\n');
  return missing;
}
