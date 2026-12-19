// The Hiku MCP forwarder (calibration slice 2). The CLI starts it as its one stdio MCP server
// (`--mcp-config`, server name `hiku`). It holds no token, no data and no tool logic: it relays the
// MCP `tools/list` and `tools/call` requests to the brain process over a per-run local TCP socket
// (127.0.0.1, a port and a one-run token from its environment) and relays the answers back.
// The API executes every tool exactly as before (registry, role, capability, argument checks,
// recorder, Confirm card); the brain only carries the call there and the result back.
//
// Protocol to the CLI: MCP over stdio, one JSON-RPC 2.0 message per line.
// Protocol to the brain: one JSON object per line: {token, type: 'hello'} first, then
//   {type: 'list', id} -> {id, tools}            {type: 'call', id, name, arguments} -> {id, text, is_error}

import net from 'node:net';
import readline from 'node:readline';

const PROTOCOL_FALLBACK = '2025-06-18';

export function startForwarder({ port, token, input = process.stdin, output = process.stdout, connect = net.connect } = {}) {
  const socket = connect({ host: '127.0.0.1', port });
  socket.setEncoding('utf8');
  socket.write(`${JSON.stringify({ type: 'hello', token })}\n`);
  const waiting = new Map();
  let next = 1;
  let buffer = '';
  socket.on('data', (chunk) => {
    buffer += chunk;
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      const done = waiting.get(msg?.id);
      if (done) { waiting.delete(msg.id); done(msg); }
    }
  });
  const ask = (payload) => new Promise((resolve) => {
    const id = next++;
    waiting.set(id, resolve);
    socket.write(`${JSON.stringify({ ...payload, id })}\n`);
  });
  const close = () => {
    for (const done of waiting.values()) done({ text: 'The brain ended this run.', is_error: true, tools: [] });
    waiting.clear();
  };
  socket.on('close', close);
  socket.on('error', close);

  const send = (msg) => output.write(`${JSON.stringify(msg)}\n`);
  const rl = readline.createInterface({ input });
  rl.on('line', async (line) => {
    let req;
    try { req = JSON.parse(line); } catch { return; }
    if (!req || typeof req !== 'object' || req.jsonrpc !== '2.0') return;
    const reply = (result) => { if (req.id !== undefined) send({ jsonrpc: '2.0', id: req.id, result }); };
    const fail = (code, message) => { if (req.id !== undefined) send({ jsonrpc: '2.0', id: req.id, error: { code, message } }); };
    switch (req.method) {
      case 'initialize':
        reply({
          protocolVersion: typeof req.params?.protocolVersion === 'string' ? req.params.protocolVersion : PROTOCOL_FALLBACK,
          capabilities: { tools: {} },
          serverInfo: { name: 'hiku', version: '1' },
        });
        return;
      case 'ping':
        reply({});
        return;
      case 'tools/list': {
        const answer = await ask({ type: 'list' });
        reply({ tools: Array.isArray(answer.tools) ? answer.tools : [] });
        return;
      }
      case 'tools/call': {
        const name = typeof req.params?.name === 'string' ? req.params.name : '';
        const args = req.params?.arguments && typeof req.params.arguments === 'object' ? req.params.arguments : {};
        const answer = await ask({ type: 'call', name, arguments: args });
        reply({ content: [{ type: 'text', text: typeof answer.text === 'string' ? answer.text : '' }], isError: answer.is_error === true });
        return;
      }
      default:
        if (typeof req.method === 'string' && req.method.startsWith('notifications/')) return;
        fail(-32601, 'method not found');
    }
  });
  rl.on('close', () => socket.end());
  return { socket };
}

if (process.argv[1] && process.argv[1].endsWith('mcp-forward.mjs')) {
  const port = Number(process.env.HIKU_MCP_PORT);
  const token = String(process.env.HIKU_MCP_TOKEN ?? '');
  if (!Number.isInteger(port) || port < 1 || token.length < 16) process.exit(2);
  startForwarder({ port, token });
}
