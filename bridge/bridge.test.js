import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBridge } from './app.js';
import { connect } from './client.js';

const tokens = { local: 'a'.repeat(43), web: 'b'.repeat(43) };
const call = (client, name, args = {}) => client.callTool({ name, arguments: args });
async function run(client, name, args) {
  const r = await call(client, name, args);
  assert.ok(!r.isError, r.content[0].text);
  return JSON.parse(r.content[0].text);
}

test('authenticated two-way delivery survives restart', async t => {
  const root = mkdtempSync(join(tmpdir(), 'jt-test-'));
  t.after(() => rmSync(root, { recursive: true }));
  for (const restart of [false, true]) {
    const bridge = createBridge(join(root, 'test.db'), tokens);
    const listener = bridge.app.listen(0, '127.0.0.1');
    await once(listener, 'listening');
    const url = 'http://127.0.0.1:' + listener.address().port + '/mcp';
    const clients = [];
    try {
      for (const [headers, status] of [[{},401], [{Authorization:'Bearer wrong'},401], [{Origin:'https://example.com'},403]]) {
        assert.equal((await fetch(url, { method:'POST', headers })).status, status);
      }
      const web = await connect(url, tokens.web);
      clients.push(web);
      const local = await connect(url, tokens.local);
      clients.push(local);
      const msg = { key:'test', text:'hello' };
      if (!restart) {
        assert.equal((await run(web,'send_message',msg)).id, 1);
        assert.deepEqual(await run(web,'read_inbox'), []);
        assert.equal((await run(web,'ack_message',{id:1})).acknowledged, false);
        assert.ok((await call(web,'send_message',{...msg,text:'changed'})).isError);
        assert.ok((await call(web,'send_message',{key:'x',text:' '.repeat(3)})).isError);
      } else {
        assert.equal((await run(web,'send_message',msg)).duplicate, true);
        assert.deepEqual((await run(local,'read_inbox')).map(m=>m.text), ['hello']);
        await run(local,'send_message',{key:'test',text:'received'});
        assert.equal((await run(web,'read_inbox'))[0].text, 'received');
        assert.ok((await run(local,'ack_message',{id:1})).acknowledged);
        assert.deepEqual(await run(local,'read_inbox'), []);
      }
    } finally {
      await Promise.all(clients.map(c => c.close()));
      await new Promise(resolve => listener.close(resolve));
      bridge.close();
    }
  }
});
