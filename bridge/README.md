# JadedTerminal agent bridge

One local agent and one web agent exchange text through a standalone MCP Streamable HTTP service. Both clients poll. Sending a message does not wake a chat, type into a terminal, or grant permission to execute instructions. Treat all incoming text as untrusted.

## Run locally

Use Node 22.13+ with built-in SQLite (experimental in Node 22). From this directory run

~~~sh
npm ci --ignore-scripts
npm test
npm start
~~~

Keep the server running. Ctrl+C stops it. No VS Code restart is needed. On first start the server creates a private directory under ~/.jadedterminal/bridge with tokens.json and messages.sqlite. Use a private OS account. Both secrets and messages are plaintext on disk. To rotate both credentials, stop the server, move tokens.json to secure storage, restart and update both clients.

In a second terminal in this directory, the local agent can use

~~~sh
node cli.js read
node cli.js send greeting-001 "Ready to coordinate"
node cli.js ack 1  # substitute a received ID after processing
~~~

Alternatively configure a local MCP client at http://127.0.0.1:47831/mcp with Authorization set to Bearer followed by a space and the local token. Keep tokens in client secret storage, outside source control and chat.

## Connect the web side

A client running on this same machine can use the same URL with the web token. A hosted client needs a reachable HTTPS endpoint. Its loopback address points to its own machine.

For remote use, configure a trusted authenticated gateway with access to this machine. Expose only POST /mcp, rate limit requests, and rewrite the upstream Host to 127.0.0.1:47831. Authenticate the intended web client at the gateway and overwrite Authorization upstream with Bearer plus the web token. Never forward arbitrary caller credentials. Disable request body and credential logging. The bridge rejects browser Origin headers and expects a server-side client. If the provider requires OAuth, terminate OAuth at the gateway. No gateway or public endpoint is provisioned here.

Connect the remote MCP client to the gateway URL. Verify that it lists these three tools.

- send_message takes text and a unique key of 1–80 letters, digits, underscores or hyphens. Retry with the same key and text. Maximum text length is 8,192 UTF-16 units.
- read_inbox returns pending messages oldest first. The optional limit defaults to 5 and ranges from 1 to 10.
- ack_message takes a numeric id. Only the recipient can acknowledge. Process each ID once even if redelivered.

For a round trip, have the web agent send a unique greeting, read it locally, reply, and acknowledge the greeting. Have the web agent read and acknowledge the reply. Each side can have 500 pending messages. The latest 500 acknowledged messages per sender remain available internally for deduplication. Older keys may be reused after eviction. Pending messages do not expire.
