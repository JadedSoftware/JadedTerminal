import test from 'node:test';
import assert from 'node:assert/strict';
import { findPaths, pickPaths } from '../src/pathlinks.ts';

const DIR = 'H:\\SkidderProjects\\Blender Donut\\Movies\\DonutTutorial';
const MP4 = `${DIR}\\donut_pilot.mp4`;
function links(text: string, exist: string[]) {
  const found = findPaths(text);
  return pickPaths(found, found.map(f => exist.includes(f.path) ? f.path : null))
    .map(l => [text.substr(l.start, l.len), l.file, l.line, l.col]);
}
const one = (text: string, shown: string, file = shown, line?: number, col?: number) =>
  assert.deepEqual(links(text, [file]), [[shown, file, line, col]]);

test('file with a space in a folder name', () => one(`  ${MP4} -> file_uuid: 6d8a`, MP4));
test('folder with a space, followed by a colon', () => one(`Files are in ${DIR}:`, DIR));
test('text after the path is not part of it', () => one(`I saved ${MP4} for you to watch.`, MP4));
test('trailing punctuation and quotes', () => {
  one(`See ${MP4}.`, MP4);
  one(`(${DIR})`, DIR);
  one(`"${MP4}"`, MP4);
  one(`\`${MP4}\``, MP4);
});
test('brackets inside a name are kept', () => one('C:\\Program Files (x86)\\Steam\\steam.exe', 'C:\\Program Files (x86)\\Steam\\steam.exe'));
test('line and column', () => {
  one('C:\\My Code\\a.ts:12:3 error', 'C:\\My Code\\a.ts:12:3', 'C:\\My Code\\a.ts', 12, 3);
  one('C:\\My Code\\a.ts(12,3): error', 'C:\\My Code\\a.ts(12,3)', 'C:\\My Code\\a.ts', 12, 3);
});
test('two paths on one line', () => assert.equal(links(`C:\\My A\\a.txt C:\\My B\\b.txt`, ['C:\\My A\\a.txt', 'C:\\My B\\b.txt']).length, 2));
test('mac and home paths', () => {
  one('open /Users/me/My Files/a.txt now', '/Users/me/My Files/a.txt');
  one('open ~/My Files/a.txt now', '~/My Files/a.txt');
});
test('space-free and relative paths still work', () => {
  one('src/webview/main.ts:42 changed', 'src/webview/main.ts:42', 'src/webview/main.ts', 42);
  one('H:\\Repo\\x\\a.ts:7', 'H:\\Repo\\x\\a.ts:7', 'H:\\Repo\\x\\a.ts', 7);
});
test('urls and network paths are never probed', () => {
  assert.deepEqual(findPaths('https://example.com/My Files/a.txt').filter(f => /example/.test(f.path)), []);
  for (const t of ['\\\\server\\share\\My Files\\a.txt', '//server/share/a b.txt', 'file:////server/share/a.txt']) {
    assert.deepEqual(findPaths(t).filter(f => /^[\\/]{2}/.test(f.path)), []);
  }
});
