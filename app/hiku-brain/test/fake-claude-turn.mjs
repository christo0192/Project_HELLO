// A fake `claude` for the continuous run (calibration slice 2): it reads its argv like the real CLI, starts
// the one MCP server from --mcp-config as a stdio child, lists its tools, plays a scenario, writes the session
// file where the CLI keeps it, and prints stream-json. Scenarios (argv[2]):
//   answer        text, one tool call (the first tool), then a final text
//   stall-once    the first run prints nothing (killed by the stall rule); a marker file makes the retry answer
//   breach        the init event lists a Bash tool too
//   other-tool    a tool_use of a tool that is not Hiku's
//   slow-answer   after the tool call, partial-message events every second for 7 s, then the answer
//   stall-after-tool  the first run calls the tool then goes silent; the retry (a resume) answers
// Every run's stdin is appended to argv[3] + '.stdin' (one JSON string per line).
// argv[3] is a scratch file this fake appends its argv to (one JSON line per run).
import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const [scenario, record, ...argv] = process.argv.slice(2);
appendFileSync(record, `${JSON.stringify(argv)}\n`);
const arg = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : null; };
const out = (e) => process.stdout.write(`${JSON.stringify(e)}\n`);
const sessionId = arg('--resume') ?? arg('--session-id');
const model = arg('--model');

let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (c) => { stdin += c; });
await new Promise((r) => process.stdin.on('end', r));
appendFileSync(`${record}.stdin`, `${JSON.stringify(stdin)}\n`);

if (scenario === 'stall-once' && !existsSync(`${record}.stalled`)) {
  writeFileSync(`${record}.stalled`, 'x');
  await new Promise((r) => setTimeout(r, 60_000));
  process.exit(0);
}

const config = JSON.parse(readFileSync(arg('--mcp-config'), 'utf8')).mcpServers.hiku;
const child = spawn(config.command, config.args, { env: { ...process.env, ...config.env }, stdio: ['pipe', 'pipe', 'inherit'] });
const rl = readline.createInterface({ input: child.stdout });
const waiting = new Map();
rl.on('line', (line) => { const m = JSON.parse(line); waiting.get(m.id)?.(m); });
let id = 0;
const rpc = (method, params) => new Promise((resolve) => { id += 1; waiting.set(id, resolve); child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });

await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'fake', version: '0' } });
child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
const listed = (await rpc('tools/list', {})).result.tools;
const tools = listed.map((t) => `mcp__hiku__${t.name}`);
if (scenario === 'breach') tools.push('Bash');
out({ type: 'system', subtype: 'init', model, tools, mcp_servers: [{ name: 'hiku', status: 'connected' }], plugins: [] });
out({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', unifiedWindows: { seven_day: { utilization: 0.37, resetsAt: 1900000000 } } } });
out({ type: 'assistant', message: { content: [{ type: 'text', text: `Looking (prompt ${stdin.length} chars).` }] } });
if (scenario === 'other-tool') out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: {} }] } });
out({ type: 'assistant', message: { content: [{ type: 'tool_use', name: tools[0], input: { a: 1 } }] } });
const res = await rpc('tools/call', { name: listed[0].name, arguments: { a: 1 } });
const toolText = res.result.content[0].text;
if (scenario === 'stall-after-tool' && !existsSync(`${record}.stalled`)) {
  writeFileSync(`${record}.stalled`, 'x');
  await new Promise((r) => setTimeout(r, 60_000));
  process.exit(0);
}
if (scenario === 'slow-answer') {
  for (let i = 0; i < 7; i += 1) {
    await new Promise((r) => setTimeout(r, 1000));
    out({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'word ' } } });
  }
}
// The brain sets CLAUDE_CONFIG_DIR; the local evaluation driver does not (the CLI then uses the profile's .claude).
const configDir = process.env.CLAUDE_CONFIG_DIR ?? path.join(process.env.USERPROFILE ?? process.env.HOME, '.claude');
const dir = path.join(configDir, 'projects', process.cwd().replace(/[^A-Za-z0-9]/g, '-'));
mkdirSync(dir, { recursive: true });
appendFileSync(path.join(dir, `${sessionId}.jsonl`), `${JSON.stringify({ type: 'user', text: stdin })}\n${JSON.stringify({ type: 'tool', text: toolText })}\n`);
out({ type: 'assistant', message: { content: [{ type: 'text', text: `Answer after ${toolText}.` }] } });
out({ type: 'result', subtype: 'success', is_error: false, result: `Answer after ${toolText}.`, total_cost_usd: 0.25, usage: { input_tokens: 10, output_tokens: 20 }, modelUsage: { [model]: {} } });
child.stdin.end();
child.kill();
process.exit(0);
