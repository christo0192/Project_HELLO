/**
 * What stands at SUPABASE_URL: one local origin that answers the four parts of Supabase the app uses.
 *
 *   /rest/v1/*     real: handed to the real PostgREST, which runs it on the real database as the token's role.
 *   /auth/v1/user  stand-in for GoTrue: checks the token's signature and expiry, then reads the login and its
 *                  live session from auth.users / auth.sessions. A login that was deleted or signed out is refused.
 *   /storage/v1/*  stand-in: signed links and downloads of the few made-up files the seed names.
 *   anything else  404 (Realtime is answered in the browser, see ../fixtures.ts).
 */
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { verifyJwt } from './jwt.mjs';

const CORS = {
  'access-control-allow-origin': '*', 'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS,HEAD',
  'access-control-expose-headers': 'content-range,content-location,content-length',
};

export function startGateway({ port, postgrestPort, secret, serviceKey, files }) {
  const links = new Map();
  const json = (res, status, body) => {
    res.writeHead(status, { ...CORS, 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };

  const forward = (req, res, path) => {
    const wanted = `${req.headers['accept-profile'] ?? ''},${req.headers['content-profile'] ?? ''}`;
    if (wanted.includes('e2e_gateway')) return json(res, 406, { message: 'schema not exposed' });
    const headers = { ...req.headers, host: `127.0.0.1:${postgrestPort}` };
    if (!headers.authorization && headers.apikey) headers.authorization = `Bearer ${headers.apikey}`;
    const upstream = http.request({ host: '127.0.0.1', port: postgrestPort, method: req.method, path, headers }, (answer) => {
      const kept = Object.fromEntries(Object.entries(answer.headers).filter(([name]) => !name.startsWith('access-control-')));
      res.writeHead(answer.statusCode ?? 502, { ...kept, ...CORS });
      answer.pipe(res);
    });
    upstream.on('error', () => { if (!res.headersSent) json(res, 502, { message: 'database gateway unavailable' }); else res.destroy(); });
    req.pipe(upstream);
  };

  const loginOf = async (claims) => {
    const answer = await fetch(`http://127.0.0.1:${postgrestPort}/rpc/login_of`, {
      method: 'POST',
      headers: { authorization: `Bearer ${serviceKey}`, 'content-type': 'application/json', 'content-profile': 'e2e_gateway' },
      body: JSON.stringify({ p_user: claims.sub, p_session: claims.session_id }),
    });
    return answer.ok ? answer.json() : null;
  };

  const readBody = async (req) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    return Buffer.concat(chunks);
  };

  const sendFile = (req, res, file) => {
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? '');
    const base = { ...CORS, 'content-type': file.type, 'accept-ranges': 'bytes' };
    if (!range) {
      res.writeHead(200, { ...base, 'content-length': file.bytes.length });
      return res.end(req.method === 'HEAD' ? undefined : file.bytes);
    }
    const from = Number(range[1]);
    const to = range[2] ? Math.min(Number(range[2]), file.bytes.length - 1) : file.bytes.length - 1;
    res.writeHead(206, { ...base, 'content-range': `bytes ${from}-${to}/${file.bytes.length}`, 'content-length': to - from + 1 });
    return res.end(file.bytes.subarray(from, to + 1));
  };

  const storage = async (req, res, path) => {
    const signed = /^\/object\/sign\/([^/]+)\/(.+)$/.exec(path);
    if (signed && req.method === 'GET') {
      const file = links.get(new URL(req.url, 'http://gateway').searchParams.get('token'));
      return file ? sendFile(req, res, file) : json(res, 400, { statusCode: '400', error: 'InvalidJWT', message: 'jwt expired' });
    }
    // Everything else is the API's own key, as the private buckets require.
    if (verifyJwt(secret, req.headers.authorization?.replace(/^Bearer /, ''))?.role !== 'service_role') {
      return json(res, 403, { statusCode: '403', error: 'Unauthorized', message: 'new row violates row-level security policy' });
    }
    if (signed && req.method === 'POST') {
      const file = files.get(decodeURIComponent(signed[2]));
      await readBody(req);
      if (!file) return json(res, 404, { statusCode: '404', error: 'not_found', message: 'Object not found' });
      const token = randomUUID();
      links.set(token, file);
      return json(res, 200, { signedURL: `/object/sign/${signed[1]}/${signed[2]}?token=${token}` });
    }
    const object = /^\/object\/(?:authenticated\/|public\/)?([^/]+)\/(.+)$/.exec(path);
    if (object && (req.method === 'GET' || req.method === 'HEAD')) {
      const file = files.get(decodeURIComponent(object[2]));
      return file ? sendFile(req, res, file) : json(res, 404, { statusCode: '404', error: 'not_found', message: 'Object not found' });
    }
    return json(res, 404, { statusCode: '404', error: 'not_found', message: 'not part of the local stack' });
  };

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method === 'OPTIONS') {
        res.writeHead(204, { ...CORS, 'access-control-allow-headers': req.headers['access-control-request-headers'] ?? '*' });
        return res.end();
      }
      const url = new URL(req.url, 'http://gateway');
      if (url.pathname.startsWith('/rest/v1/')) return forward(req, res, `${url.pathname.slice('/rest/v1'.length)}${url.search}`);
      if (url.pathname.startsWith('/storage/v1/')) return await storage(req, res, url.pathname.slice('/storage/v1'.length));
      if (url.pathname === '/auth/v1/user' && req.method === 'GET') {
        const claims = verifyJwt(secret, req.headers.authorization?.replace(/^Bearer /, ''));
        if (!claims?.sub || !claims.session_id) return json(res, 403, { code: 403, error_code: 'bad_jwt', msg: 'invalid JWT' });
        const login = await loginOf(claims);
        return login ? json(res, 200, login) : json(res, 403, { code: 403, error_code: 'session_not_found', msg: 'Session from session_id claim in JWT does not exist' });
      }
      if (url.pathname === '/auth/v1/logout') { res.writeHead(204, CORS); return res.end(); }
      return json(res, 404, { message: 'not part of the local stack' });
    } catch {
      if (!res.headersSent) json(res, 500, { message: 'gateway error' });
      return undefined;
    }
  });
  return new Promise((resolve, reject) => { server.on('error', reject); server.listen(port, '127.0.0.1', () => resolve(server)); });
}
