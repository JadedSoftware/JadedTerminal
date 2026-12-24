/** Finds file and folder paths in a line of terminal text. No DOM or `vscode`, so it runs under plain node. */
export interface PathCandidate { start: number; len: number; path: string; line?: number; col?: number }

const FILE_RE = /(?:[A-Za-z]:[\\/]|~[\\/]|\.{1,2}[\\/]|[\\/])?(?:[\w.@+-]+[\\/])*[\w@+-][\w.@+-]*\.[A-Za-z][\w]{0,11}(?:(?::|\()(\d+)(?:[:,](\d+))?\)?)?/g;
// A drive, ~/ or / that starts a word. Never `//` or `\\`: probing a printed network path would contact that server.
const ROOT_RE = /(?<![\w\\/:.~])(?:[A-Za-z]:[\\/]|~[\\/]|\/)(?![\\/\s])/g;
const POSITION = /(?::(\d+)(?::(\d+))?|\((\d+)(?:,\s*(\d+))?\))$/;
/** Longest run of space-separated words tried as one path. */
const MAX_WORDS = 24;

/**
 * Candidates in the order they should win: a path that starts at a root may contain spaces, so every
 * word boundary after it is offered, longest first; then the space-free matches. The caller checks which exist.
 */
export function findPaths(text: string): PathCandidate[] {
  const out: PathCandidate[] = [];
  const inUrl = (at: number) => /[a-z]{2,}:\/\S*$/i.test(text.slice(0, at));
  const add = (start: number, raw: string) => {
    const m = POSITION.exec(raw);
    const path = m ? raw.slice(0, m.index) : raw;
    const line = m?.[1] ?? m?.[3], col = m?.[2] ?? m?.[4];
    out.push({ start, len: raw.length, path, line: line ? +line : undefined, col: col ? +col : undefined });
  };

  for (const m of text.matchAll(ROOT_RE)) {
    const start = m.index;
    if (inUrl(start)) { continue; }
    const from = start + m[0].length;
    const body = /^[^<>:"|?*\t]*(?::\d+(?::\d+)?)?/.exec(text.slice(from))![0];
    const ends: number[] = [];
    for (const w of body.matchAll(/\S+/g)) {
      if (ends.length === MAX_WORDS) { break; }
      ends.push(w.index + w[0].length);
    }
    for (const end of ends.reverse()) {
      const raw = text.slice(start, from + end);
      add(start, raw);
      // The path may be followed by punctuation: "see C:\My Files\a.txt." or "(C:\My Files)".
      const trimmed = raw.replace(/[.,;!'`\])}]+$/, '');
      if (trimmed !== raw && trimmed.length > m[0].length) { add(start, trimmed); }
    }
  }

  for (const m of text.matchAll(FILE_RE)) {
    // Skip things that are clearly part of a URL; the web-links addon handles those.
    if (inUrl(m.index)) { continue; }
    out.push({
      start: m.index, len: m[0].length, path: m[0].replace(/(?::|\()\d+(?:[:,]\d+)?\)?$/, ''),
      line: m[1] ? +m[1] : undefined, col: m[2] ? +m[2] : undefined,
    });
  }
  return out;
}

/** Keep the candidates that exist, dropping any that overlap an earlier one. */
export function pickPaths(found: PathCandidate[], resolved: (string | null)[]): (PathCandidate & { file: string })[] {
  const kept: (PathCandidate & { file: string })[] = [];
  found.forEach((f, i) => {
    const file = resolved[i];
    if (file && !kept.some(k => f.start < k.start + k.len && k.start < f.start + f.len)) { kept.push({ ...f, file }); }
  });
  return kept;
}
