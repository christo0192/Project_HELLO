/** HS256 tokens, as Supabase's auth server signs them. The secret is made up at the start of every run. */
import { createHmac, timingSafeEqual } from 'node:crypto';

const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
const mac = (secret, text) => createHmac('sha256', secret).update(text).digest();

export function signJwt(secret, claims) {
  const text = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode(claims)}`;
  return `${text}.${mac(secret, text).toString('base64url')}`;
}

/** The claims of a token with a good signature that has not expired, else null. */
export function verifyJwt(secret, token) {
  const [head, body, signature] = String(token ?? '').split('.');
  if (!head || !body || !signature) return null;
  const given = Buffer.from(signature, 'base64url');
  const wanted = mac(secret, `${head}.${body}`);
  if (given.length !== wanted.length || !timingSafeEqual(given, wanted)) return null;
  try {
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    return typeof claims.exp === 'number' && claims.exp * 1000 > Date.now() ? claims : null;
  } catch {
    return null;
  }
}

/** The access token Supabase would give this login after a Google sign-in. */
export function accessToken(secret, login, issuer, lifeSeconds = 6 * 3600) {
  const now = Math.floor(Date.now() / 1000);
  return signJwt(secret, {
    iss: `${issuer}/auth/v1`, sub: login.id, aud: 'authenticated', role: 'authenticated', email: login.email,
    session_id: login.sessionId, aal: 'aal1', amr: [{ method: 'oauth', timestamp: now }], is_anonymous: false,
    app_metadata: { provider: 'google', providers: ['google'] }, iat: now, exp: now + lifeSeconds,
  });
}
