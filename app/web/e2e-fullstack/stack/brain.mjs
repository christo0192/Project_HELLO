/**
 * Stands where Ask Hiku's model service stands. It never thinks: it writes down the list of tools the real
 * engine offered this person (the `enabled tools:` line of the real prompt, built by the real tool registry
 * from the person's role), asks for one real candidate search, and then answers with the names that search
 * gave back. The search is run by the real engine through the real routes, as the person who is chatting.
 * `GET /offers` gives the lists back to the suite.
 */
import http from 'node:http';

/** The name the API is told to expect; it refuses an answer that claims another model. */
export const BRAIN_MODEL = 'claude-opus-5-5';
export const BRAIN_REPLY = 'The candidate search gave:';

const step = (text, calls) => `${text}\n\n\`\`\`hiku-actions\n${JSON.stringify({ ask: [], tool_calls: calls, end_turn: calls.length === 0 })}\n\`\`\``;

export function startBrain({ port, secret }) {
  const offers = [];
  const server = http.createServer(async (req, res) => {
    const json = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET' && req.url === '/offers') return json(200, offers);
    if (req.headers.authorization !== `Bearer ${secret}`) return json(401, { ok: false });
    if (req.method === 'GET' && req.url === '/v1/health') return json(200, { ok: true, login_state: 'ok', enabled: true });
    if (req.method !== 'POST' || req.url !== '/v1/step') return json(404, { ok: false });
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const context = /<hiku_context>([\s\S]*?)<\/hiku_context>/.exec(body.transcript)?.[1] ?? '';
    offers.push({
      role: /role: (\w+)/.exec(context)?.[1] ?? null,
      tools: (/enabled tools: \[([^\]]*)\]/.exec(context)?.[1] ?? '').split(',').map((t) => t.trim()).filter(Boolean),
    });
    const result = /<tool_result [^>]*tool="candidates\.search"[^>]*>([\s\S]*?)<\/tool_result>/.exec(body.transcript)?.[1];
    const names = [...(result ?? '').matchAll(/"name":"([^"]+)"/g)].map((match) => match[1]);
    return json(200, {
      ok: true,
      text: result === undefined ? step('Looking.', [{ tool: 'candidates.search', args: {} }]) : step(`${BRAIN_REPLY} ${names.sort().join(', ') || 'nobody'}.`, []),
      model_reported: BRAIN_MODEL, duration_ms: 5, cost_usd: 0, safety_stops: 0, effort_requested: 'low',
      usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, thinking_tokens: 0 },
      rate_limit: null, credential_expires_at: null,
    });
  });
  return new Promise((resolve, reject) => { server.on('error', reject); server.listen(port, '127.0.0.1', () => resolve(server)); });
}
