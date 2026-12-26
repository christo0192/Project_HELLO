# CSP Lifecycle — SEC-07

**Last updated:** 2026-12-27

## Architecture

The Content-Security-Policy is emitted as an HTTP header on HTML document
responses from the web frontend. It is NOT emitted on API JSON responses.

| Layer | Mechanism | Location |
|-------|-----------|----------|
| Development (`vite dev`) | Vite plugin `vite-csp-plugin.ts` | `app/web/vite-csp-plugin.ts` |
| Preview (`vite preview`) | Same Vite plugin | `app/web/vite-csp-plugin.ts` |
| Production | Vercel headers, **report-only** (see "Production" below) | `app/web/vercel.json` |
| Reporting endpoint | Bounded Express route | `app/api/src/routes/csp.ts` |

**Important:** Vite preview is a development convenience and is NOT a
production server. Production does not use this plugin or its variables: its
policy is written out in `app/web/vercel.json`.

## Production (`app/web/vercel.json`)

Two headers, on every page except the Meet bridge (`/candidate/r1/meet`), whose
framing the meeting bot decides:

| Header | Content | Effect |
|--------|---------|--------|
| `Content-Security-Policy` | `frame-ancestors 'none'` | Enforced: no other site may frame a page |
| `Content-Security-Policy-Report-Only` | the full policy | **Blocks nothing.** The browser reports to `/api/csp-report` what the policy would have stopped |

The report-only header is on pages only, not on `/api/` or `/assets/`. Where it
differs from the development policy:

| Directive | Production | Why |
|-----------|------------|-----|
| `script-src` | adds `'wasm-unsafe-eval'` | The Rive animations compile WebAssembly. It does not allow `eval` |
| `style-src` | adds `'unsafe-inline'` | Chart tooltips and the document preview (`srcdoc`) carry inline styles |
| `img-src` | adds `blob:`, Supabase, R2 | Pasted pictures (blob) and signed camera frames |
| `connect-src` | our API's own address, `*.supabase.co`, `*.livekit.cloud`, the Lexy media server | The page may be built to call the API directly or through `/api` |
| `media-src` | `*.supabase.co`, `*.r2.cloudflarestorage.com` | Signed recording links |
| `worker-src`, `frame-src` | `'self'` | No page starts a worker or shows another site |

`vercel.json` is a fixed file and cannot read the project's addresses at build
time, so Supabase, LiveKit Cloud and R2 are named by their domain (`*.`). **Before
the policy is enforced, replace the Supabase and R2 `*.` with the project's exact
hosts.** LiveKit Cloud sends the browser on to regional hosts, so its `*.` stays.
`app/web/src/__tests__/vercel-config.test.ts` lists what must stay allowed. A new
outside address in a page needs an entry there and in `vercel.json`.

### Reading the week of reports

In the API log, filter on `"event":"csp_violation"`:

- `violated_directive` / `effective_directive`: which rule. `other` is a word that is not a
  directive of CSP level 3. The policy uses no such word, so it is not a finding of ours.
- `blocked_origin`: the address that would have been stopped, as an origin only.
  The logger leaves out a host with a very long random name (an R2 account), as it
  does with anything that looks like a secret.
- `error_type`: `blocked_inline`, `blocked_eval`, `blocked_wasm-eval`,
  `blocked_data`, `blocked_blob` when it was not an address, or
  `blocked_websocket` for a `wss:` one (its host is then written with `https:`).
- `document_origin`: which site sent it. A preview deployment has its own.

A finding is written once a minute however often it happens, so the number of
lines is not the number of violations. The line `csp_reports_not_logged` with
`count_<n>` says how many more were left out since the last such line: repeats,
findings past the 30 of a minute, entries past the 20 of a request, and requests
past the 120 a minute of one address (those are not read, so each counts as one).
It is written with the next report that arrives. **Repeats are normal; a large
count next to 30 different findings, or next to few lines at all, means that
findings were lost, and such a day is not a clean one.** Browser extensions of
the visitors also cause reports: one that names nothing of ours is most likely
that. Anybody can send a report, so check a
finding against the code before adding an address to the policy.

## Configuration

The dev and preview policy is configured in `app/web/.env` (or environment variables):

```
# CSP mode: "report-only" (default) or "enforce"
VITE_CSP_MODE=report-only

# Endpoint that receives CSP violation reports
VITE_CSP_REPORT_ENDPOINT=http://localhost:8787/api/csp-report

# Sources (derived from existing vars):
# VITE_API_BASE          → connect-src (canonical)
# VITE_SUPABASE_URL      → connect-src (https + wss), media-src (signed recording URLs)
# VITE_LIVEKIT_URL       → connect-src (wss)

# OPTIONAL. Where R1 interview recordings are served from (the R2 S3 host that the
# presigned links point at; a comma list is allowed). media-src ONLY.
# Unset or empty = the header above, byte for byte.
VITE_R1_RECORDINGS_ORIGIN=https://<account>.r2.cloudflarestorage.com
```

### R1 interview recordings (`VITE_R1_RECORDINGS_ORIGIN`)

Staff play an R1 recording in a plain `<video src>` / `<audio src>` whose address is a
short-lived presigned link on the object store's S3 host. A media element is governed by
`media-src` alone: the player never `fetch`es the object and sets no `crossorigin`, so
neither `connect-src` nor CORS is involved, and the origin is added to `media-src` and
nothing else. The host depends on the bucket's jurisdiction (`<account>.r2…`,
`<account>.eu.r2…`, `<account>.fedramp.r2…`); the API's `R1_RECORDING_S3_ENDPOINT` and this
variable are set from the same decision. Presigned links use path-style addressing, so the
host is that single origin.

The value is validated like every other input: each entry must be an exact canonical
`https://host` origin (no path, query, credentials, wildcard or other scheme), and a bad
value stops the dev/preview server rather than changing the policy. This variable is for dev and
preview only. In production `media-src` of `vercel.json` names the object store; once that policy is
enforced, recordings stop playing if it no longer does.

## Generated Header (Example)

With default local development configuration, the generated header is:

```
Content-Security-Policy-Report-Only: default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self' http://localhost:8787 https://project.supabase.co wss://project.supabase.co wss://meet.example.com; media-src 'self' blob: https://project.supabase.co; frame-ancestors 'none'; form-action 'self'; base-uri 'self'; report-uri http://localhost:8787/api/csp-report
```

### Directive Rationale

| Directive | Value | Reason |
|-----------|-------|--------|
| `default-src` | `'self'` | Baseline — everything from same origin only |
| `script-src` | `'self'` | Bundled Vite scripts only; no inline |
| `style-src` | `'self'` | Bundled CSS; Tailwind is processed at build time |
| `img-src` | `'self' data:` | Self-hosted images + inline SVG favicon |
| `font-src` | `'self'` | Self-hosted fonts |
| `connect-src` | `'self'` + API + Supabase + LiveKit | API fetch, Supabase REST + Realtime, LiveKit WebSocket signalling |
| `media-src` | `'self' blob:` + Supabase (+ the R1 recordings origin, when `VITE_R1_RECORDINGS_ORIGIN` is set) | Recording playback via blob URLs + signed recording URLs from Supabase Storage + presigned R1 recording links from the R1 object store |
| `frame-ancestors` | `'none'` | Matches `X-Frame-Options: DENY` |
| `form-action` | `'self'` | Forms only submit to same origin |
| `base-uri` | `'self'` | No base tag hijacking |

## Lifecycle: Foundation → Report-Only → Clean → Enforce

```
┌──────────────────┐
│ Phase 1: Deploy  │  Code foundation deployed with exact CORS + CSP
│   Code + Tests   │  Automated tests pass (186 tests); report endpoint live
└────────┬─────────┘
         │
         ▼
┌──────────────────┐
│ Phase 2: Observe │  Production sends the report-only header (vercel.json)
│   Report-Only    │  Collect violations from real traffic  <- we are here
└────────┬─────────┘
         │
         ▼
┌──────────────────┐
│ Phase 3: Fix     │  Fix legitimate violations (approved third-party
│   & Triage       │  sources added; unexpected sources investigated)
└────────┬─────────┘
         │
         ▼
┌──────────────────┐
│ Phase 4: Clean   │  Owner-approved clean window with zero violations
│   Window         │  Duration confirmed by Security/Eng before proceeding
└────────┬─────────┘
         │
         ▼
┌──────────────────┐
│ Phase 5: Enforce │  vercel.json sends the full policy as the enforced header
│                  │  CSP violations block resources
└──────────────────┘
```

## Report Endpoint Security

The CSP report endpoint at `POST /api/csp-report` is:

- **Bounded:** 64 KiB maximum body size; oversized → exact 413 under stable error contract
- **Shape-validated:** Accepts legacy `csp-report` and Reporting API `reports` formats with meaningful field requirements
- **Safe:** Unknown shapes → 204, malformed JSON → 400, never crashes
- **Rate-limited:** 120 reports a minute per address, in an allowance of their own: reports never use up the requests of the people behind the same address. Over it the answer is still 204, the body is not read, and the request is counted in `csp_reports_not_logged`. The pages report through the website (`/api`), so the address is usually one of Vercel's and many visitors share these 120
- **Bounded log:** at most 20 entries of one request are read and at most 30 findings a minute are written per server, each once; the next report after that minute adds a line with the number left out (`csp_reports_not_logged`)
- **Sanitized:** Structured JSON log via `console.warn`; URL origins, directive names of CSP level 3 (anything else is `other`) and fixed words only (no paths/queries/fragments, so no candidate id and no link token); control characters stripped; no raw bodies ever logged
- **Content types:** `application/json`, `application/csp-report`, `application/reports+json`

This endpoint is NOT intended for multi-megabyte payloads or authenticated traffic.

## Adding New Sources

When a new service or origin is introduced:

1. Identify which directive(s) it affects (usually `connect-src` or `media-src`)
2. Add the canonical source to `app/web/src/csp.ts` `buildCspHeader()` (dev and preview) and to `app/web/vercel.json` with a line in `vercel-config.test.ts` (production)
3. Add any associated env vars to `app/web/.env.example` and `config/environment.schema.json`
4. Run API tests (`cd app/api && npm test`) to verify CSP construction
5. Deploy in report-only mode and monitor for violations
6. After owner-approved clean window, switch to enforce

## Rollback

If CSP enforcement breaks production:

In `app/web/vercel.json` rename the header of the full policy back to
`Content-Security-Policy-Report-Only`, keep `frame-ancestors 'none'` enforced,
and deploy the web app again.

Never disable CSP entirely — revert only to report-only mode. The rollback
path is approved per PLAN.md SEC-07: "Roll back only the offending CSP
directive to report-only under incident approval."

## Pending Verification (SEC-07 Not Complete)

The code foundation is implemented. These gates remain pending:

- [ ] Real deployed HTML response with the report-only header (check with `curl -I` after the deployment)
- [ ] Real-browser unapproved-origin CORS denial test
- [ ] Approved media/connect smoke test with CSP enforce mode
- [ ] Owner-approved clean CSP report window
- [ ] Enforce mode deployed in production
- [ ] Mozilla Observatory B+ score (coordinated with SEC-07 CSP + SEC-09 headers)

SEC-07 is **not complete** until the deployed HTML response, browser denial,
clean report window, and enforce deployment are evidenced.
