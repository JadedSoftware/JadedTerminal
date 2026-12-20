import { port, readTokens } from './config.js';
import { connect } from './client.js';

const [action, value, ...words] = process.argv.slice(2);
const request = {
  read: { name: 'read_inbox', arguments: {} },
  send: { name: 'send_message', arguments: { key: value, text: words.join(' ') } },
  ack: { name: 'ack_message', arguments: { id: Number(value) } }
};
if (!Object.hasOwn(request, action)) {
  console.error('Usage: node cli.js read | send KEY TEXT | ack ID');
  process.exit(1);
}
const client = await connect('http://127.0.0.1:' + port + '/mcp', readTokens().local);
try {
  const response = await client.callTool(request[action]);
  console.log(response.content[0].text);
  if (response.isError) process.exitCode = 1;
} finally {
  await client.close();
}
