import { createClient } from '@supabase/supabase-js';
import { env } from './env.js';
import { createTimedFetch, serverTimingEnabled } from './server-timing.js';
import { readDbSlowCallLogMs, readSlowRequestLogMs } from './slow-log.js';

// Service-role client — bypasses RLS. SERVER ONLY.
// Bound to the v2 schema so every .from('table') targets screening_v2.
// The client is given a pass-through fetch that measures each PostgREST call: its time counts in the
// current request's `db` timing (lib/server-timing.ts) and a slow one is logged (lib/slow-log.ts).
// With SERVER_TIMING off and both slow limits 0 it is created without one.
const slowCallMs = readDbSlowCallLogMs();
const measured = serverTimingEnabled() || slowCallMs > 0 || readSlowRequestLogMs() > 0;
export const supabase = createClient(env.supabaseUrl, env.supabaseServiceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false },
  db: { schema: env.supabaseSchema },
  ...(measured ? { global: { fetch: createTimedFetch(undefined, slowCallMs) } } : {}),
});

export const RESUME_BUCKET = 'resumes_v2';
