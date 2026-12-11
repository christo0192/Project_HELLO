import { createClient } from '@supabase/supabase-js';
import { env } from './env.js';
import { createTimedFetch, serverTimingEnabled } from './server-timing.js';

// Service-role client — bypasses RLS. SERVER ONLY.
// Bound to the v2 schema so every .from('table') targets screening_v2.
// M045 S7 (2A): while SERVER_TIMING is on (the default) the client is given a pass-through fetch that
// adds each PostgREST call's time to the current request's `db` timing (lib/server-timing.ts); with
// SERVER_TIMING=off it is created exactly as before.
export const supabase = createClient(env.supabaseUrl, env.supabaseServiceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false },
  db: { schema: env.supabaseSchema },
  ...(serverTimingEnabled() ? { global: { fetch: createTimedFetch() } } : {}),
});

export const RESUME_BUCKET = 'resumes_v2';
