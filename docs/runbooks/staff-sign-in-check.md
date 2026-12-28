# Staff sign-in check (M045 S7): switches, turn-on, revocation

The API checks a staff member's sign-in on every request. Since M045 S7 it can do that locally
(verify the access token with the project's published key, then one read-only database check)
instead of calling Supabase Auth and the locking allowlist function every time. Everything ships
OFF: with the defaults the request path is exactly the one before S7.

Code: `app/api/src/lib/auth.ts`, `lib/jwt-verify.ts`, `lib/auth-cache.ts`, `lib/server-timing.ts`.
Database: migration `0182_staff_access_check.sql`. CI proof: `scripts/test-staff-access-check.sh`.

## The switches (API machines; a restart applies them)

| Switch | Default | Values | Way back |
|---|---|---|---|
| `SERVER_TIMING` | off | `on` = signed-in staff answers carry `Server-Timing` (auth, db, app in ms) and `X-Hello-Region`; never on public, webhook or worker routes, a sign-in refusal or a shared viewer | unset it |
| `AUTH_VERIFY_MODE` | `remote` | `local` = verify the token locally, then `staff_access_check`; anything unusual runs the remote path | `remote` (or unset) |
| `AUTH_CACHE_TTL_MS` | `0` (off) | `1..60000`: remember a successful staff check that long; used only with `local`; anything invalid = off | `0` (or unset) |
| `DB_SLOW_CALL_LOG_MS` | `1000` | a database call slower than this writes one line `db_call_slow` (read, write or function; table or function name; time; status) | `0` |
| `SLOW_REQUEST_LOG_MS` | `1000` | a request slower than this writes one line `request_slow` (route pattern; method; status; total, database and sign-in time) | `0` |

The two `SLOW` settings only log (`lib/slow-log.ts`). At most 30 lines a minute and per machine for each of
the two, 5 for one name; the rest is counted in one `..._held_back` line. The health check (`/api/health`) and the
chat's held-open poll are left out. `status` 0 = no answer came. A read that lost its connection or was answered
with 503 or 520 is tried again after 1, 2 and 4 seconds; those waits are in the total of `request_slow` and not in
its database time.

`AUTH_VERIFY_MODE=local` falls back to the remote path (Supabase Auth `getUser`, then
`resolve_allowlist_access`) whenever it cannot decide: the key set is down or slow, the token's
`kid` is unknown, a correctly signed token carries another issuer, audience, role or session
shape, the read-only check answers `slow`, fails, or takes longer than 1,500 ms. A forged or
expired token is refused (401) without a network call.

Logs to know (fixed words and numbers only):
- `[auth] sign-in check: local verification on, cache <ms> ms`: printed at start-up when `local` is on.
- `[auth] sign-in check fell back to the remote path: reason=<word> count=<n> window_s=300`: at
  most one line per reason per 5 minutes. `check_slow` is normal (first logins, shared viewers,
  signed-out sessions). A steady `issuer`, `audience`, `key_set` or `unknown_kid` means the local
  check never succeeds: investigate before leaving `local` on.
- `[auth] staff_access_check is missing (migration 0182 not applied): ...`: once per process;
  every request is on the remote path until 0182 is applied.

## Turn-on order, with a read-only check after each step

1. **Deploy with defaults.** Nothing changes. The production function-drift check
   (`scripts/verify-prod-function-drift.sh`, run by the deploy workflow after migrations) now also
   requires `staff_access_check` to exist, so migration 0182 must be applied before the API deploy;
   the workflow applies migrations first.
2. **Confirm 0182 and its owner's rights** (SQL editor, read-only):
   ```sql
   select pg_get_userbyid(p.proowner) as owner,
          has_table_privilege(p.proowner, 'auth.users', 'select') as reads_users,
          has_table_privilege(p.proowner, 'auth.sessions', 'select') as reads_sessions,
          has_function_privilege('anon', p.oid, 'execute') as anon_can_execute,
          has_function_privilege('authenticated', p.oid, 'execute') as authenticated_can_execute
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'screening_v2' and p.proname = 'staff_access_check';
   ```
   Expect `reads_users` and `reads_sessions` true, both `can_execute` false.
3. **`SERVER_TIMING=on`** (optional, for measuring). Check: a dashboard request's response
   carries `Server-Timing`; `/api/health` and the public booking pages carry none. Note the
   `auth;dur` median as "before".
4. **Before `AUTH_VERIFY_MODE=local`: decode one real access token** (a signed-in staff browser:
   the `Authorization` header of any `/api/...` request; decode the first two parts, base64url,
   locally; never paste a token into an online decoder). Confirm:
   - header `alg` is `ES256` and its `kid` is listed at `<SUPABASE_URL>/auth/v1/.well-known/jwks.json`;
   - `iss` is exactly `<SUPABASE_URL>/auth/v1` (the `SUPABASE_URL` the API runs with, no trailing slash);
   - `aud` is `authenticated`, `role` is `authenticated`, and `session_id` is present.

   If `iss` differs, `local` would only ever fall back (`reason=issuer`): fix that first.
5. **`AUTH_VERIFY_MODE=local`, `AUTH_CACHE_TTL_MS` still 0.** Check: the start-up line; staff
   sign-in works for admin, interviewer and viewer; `auth;dur` drops; fallback lines show
   `check_slow` only at low counts; Supabase Auth `/auth/v1/user` calls fall to near zero.
6. **`AUTH_CACHE_TTL_MS=60000`.** Check: the start-up line says `cache 60000 ms`;
   `staff_access_check` calls fall to about one per person per minute; sign out in one browser and
   confirm the API refuses that token within a minute.

## How long a revocation takes, by mode

| Event | `remote` (default) | `local`, cache off | `local`, cache 60 s |
|---|---|---|---|
| Token expires | at once | at once (5 s clock tolerance) | at once (5 s clock tolerance) |
| Sign-out (session deleted) | at once | at once | up to 60 s |
| Allowlist entry removed, disabled or demoted; membership changed | at once | at once | at once on the machine that served the edit; up to 60 s on others |
| User banned or deleted in Supabase | as Supabase Auth decides | at once to the remote path, which decides as today | up to 60 s, then as today |
| Shared-viewer switch (`shared_view_settings.enabled`) | at once | at once (never cached) | at once (never cached) |
| Signing key revoked in Supabase | at once | up to 10 min (key-set cache) | up to 10 min (key-set cache) |

## After revoking a signing key

Local verification keeps trusting a key it has already fetched for up to 10 minutes (plus any edge
cache in front of the key endpoint). **After revoking a signing key in Supabase, set
`AUTH_VERIFY_MODE=remote` or restart every API machine** (a restart empties the key set and the
cache). Turn `local` back on once the key endpoint no longer lists the revoked key.
