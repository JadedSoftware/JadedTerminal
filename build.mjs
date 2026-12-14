import * as esbuild from 'esbuild';
import fs from 'fs';
import path from 'path';

const watch = process.argv.includes('--watch');
const out = 'dist';
fs.mkdirSync(out, { recursive: true });

// Static webview assets: xterm css, codicon font + css, codicon name list for the icon picker.
const copy = [
  ['node_modules/@xterm/xterm/css/xterm.css', `${out}/xterm.css`],
  ['node_modules/@vscode/codicons/dist/codicon.css', `${out}/codicon.css`],
  ['node_modules/@vscode/codicons/dist/codicon.ttf', `${out}/codicon.ttf`],
  ['media/webview.css', `${out}/webview.css`],
  ['media/hook.js', `${out}/hook.js`],
];
for (const [from, to] of copy) fs.copyFileSync(from, to);
const names = fs.readFileSync('node_modules/@vscode/codicons/dist/codicon.csv', 'utf8')
  .split(/\r?\n/).slice(1).map(l => l.split(',')[0]).filter(Boolean);
fs.writeFileSync(`${out}/codicons.json`, JSON.stringify([...new Set(names)].sort()));

const common = { bundle: true, sourcemap: watch, minify: !watch, logLevel: 'info' };
const ctxs = await Promise.all([
  esbuild.context({ ...common, entryPoints: ['src/extension.ts'], outfile: `${out}/extension.js`, platform: 'node', format: 'cjs', target: 'node20', external: ['vscode'] }),
  esbuild.context({ ...common, entryPoints: ['src/ptyhost.ts'], outfile: `${out}/ptyhost.js`, platform: 'node', format: 'cjs', target: 'node20' }),
  esbuild.context({ ...common, entryPoints: ['src/webview/main.ts'], outfile: `${out}/webview.js`, platform: 'browser', format: 'iife', target: 'es2022' }),
]);
if (watch) {
  await Promise.all(ctxs.map(c => c.watch()));
} else {
  await Promise.all(ctxs.map(c => c.rebuild()));
  await Promise.all(ctxs.map(c => c.dispose()));
}
