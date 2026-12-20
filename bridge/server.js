import { mkdirSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { createBridge } from './app.js';
import { credentials, directory, port, readTokens } from './config.js';

process.umask(0o077);
mkdirSync(directory, { recursive: true, mode: 0o700 });
const secret = () => randomBytes(32).toString('base64url');
try {
  writeFileSync(credentials, JSON.stringify({ local: secret(), web: secret() }), { flag: 'wx', mode: 0o600 });
} catch (err) {
  if (err.code !== 'EEXIST') throw err;
}
const bridge = createBridge(join(directory, 'messages.sqlite'), readTokens());
const listener = bridge.app.listen(port, '127.0.0.1', err => {
  if (err) throw err;
  console.log('Bridge listening on http://127.0.0.1:' + port + '/mcp');
});
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => listener.close(bridge.close));
}
