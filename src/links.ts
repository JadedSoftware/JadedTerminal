import { fileURLToPath } from 'url';

/** What a clicked terminal link points at. Kept free of `vscode` so it can be run under plain node. */
export type LinkTarget =
  | { kind: 'web'; url: string }
  | { kind: 'external'; url: string }
  | { kind: 'file'; path: string; line?: number; col?: number };

const POSITION = /(?::(\d+)(?::(\d+))?|\((\d+)(?:,\s*(\d+))?\))$/;

function position(text: string): { line?: number; col?: number; rest: string } {
  const m = POSITION.exec(text);
  if (!m) { return { rest: text }; }
  const line = m[1] ?? m[3], col = m[2] ?? m[4];
  return { line: +line, col: col ? +col : undefined, rest: text.slice(0, m.index) };
}

/**
 * Sort a link by scheme. `label` is the visible text: programs often link `file:///a/b.ts` under the
 * text `b.ts:12`, so it supplies the line when the URI has none. Schemes we don't know return undefined,
 * since any program can print any URI.
 */
export function parseLink(uri: string, label = '', hostname = '', windows = process.platform === 'win32'): LinkTarget | undefined {
  // A single letter is a Windows drive, not a scheme.
  const scheme = /^([a-z][a-z0-9+.-]+):/i.exec(uri)?.[1].toLowerCase();
  if (scheme === 'http' || scheme === 'https') { return { kind: 'web', url: uri }; }
  if (scheme === 'mailto') { return { kind: 'external', url: uri }; }
  let file: string;
  let at: { line?: number; col?: number } = {};
  if (scheme === 'file') {
    try {
      const u = new URL(uri);
      const frag = /^#L?(\d+)(?:(?:C|[:,])(\d+))?/i.exec(u.hash);
      if (frag) { at = { line: +frag[1], col: frag[2] ? +frag[2] : undefined }; }
      u.hash = '';
      u.search = '';
      // file://<this machine>/path is the usual form for terminal hyperlinks; elsewhere a host means a UNC share.
      if (!windows || u.hostname.toLowerCase() === hostname.toLowerCase()) { u.hostname = ''; }
      file = fileURLToPath(u, { windows });
    } catch { return undefined; }
  } else if (scheme && !/^[^:]+:\d+(?::\d+)?$/.test(uri)) { // `a.ts:12` is a file, not a scheme
    return undefined;
  } else {
    file = uri;
  }
  const inPath = position(file);
  if (inPath.line !== undefined) { file = inPath.rest; }
  if (!at.line) { at = inPath.line !== undefined ? inPath : position(label.trim()); }
  return { kind: 'file', path: file, line: at.line, col: at.col };
}
