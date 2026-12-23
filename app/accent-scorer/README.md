# Accent scorer (`project-hello-accent-scorer`)

A small private service for the Priority assistant's accent lens (M060). For one TA-pending
candidate the API sends signed read links to that candidate's phone-call recordings; the service
downloads them, runs the frozen voice model `xlsr16-s2-p5-v1` and answers one raw score (higher =
the voice sounds more like candidates the TAs moved forward). It holds no database credential and
keeps no audio: the files live in a private temp folder for the length of one job.

It never decides, moves, rejects or tags anyone, and it never returns, logs or stores a pitch value.

## HTTP contract (private, Flycast only: `http://project-hello-accent-scorer.flycast`)

| Route | Answer |
|---|---|
| `GET /healthz` | `503 {"ok":false,...}` until the model is loaded, then `200 {"ok":true,"model_version":"xlsr16-s2-p5-v1","build":"<12 hex of the commit>"}`. No token. The API worker never calls it (it would wake the machine); Fly's check and the deploy workflow do. |
| `POST /v1/score` | Header `Authorization: Bearer <ACCENT_SCORER_TOKEN>` (constant-time compare). Body `{"key":"<opaque>","urls":["https://<ALLOWED_AUDIO_HOST>/storage/v1/object/sign/recordings_v2/..."]}`: exactly those two fields, 1 to 6 urls, oldest call first, key 1 to 200 printable characters, body at most 64 KiB. |

Answers to `POST /v1/score`:

- `401 {"error":"unauthorized"}`: no, malformed or unencodable `Authorization: Bearer` header
  (checked first, so a caller with no token learns nothing about the configuration), or a wrong token.
- `503 {"error":"not_configured"}`: `ACCENT_SCORER_TOKEN` unset or shorter than 32 characters, or
  `ALLOWED_AUDIO_HOST` unset or not a bare host name. No job starts.
- `400 {"error":"bad_body"}`.
- `429 {"error":"busy"}` with `Retry-After: 30`: one job at a time per machine.
- `200 application/x-ndjson`: a `{"type":"hb"}` line at once and then every 5 s (the contract
  promises at least every 10 s), also while the model is still loading, then exactly one last line
  `{"type":"result","key","model_version","status","score","speech_seconds","calls","code"}`.
  Every response carries an `X-Request-Id` the service made (the same id is in its log line).

`status` and `code`:

| status | code | meaning | retried by the API |
|---|---|---|---|
| `ok` | null | `score` is the raw score; `speech_seconds` the candidate speech used (at most 360) | no |
| `too_short` | null | under 20 s of the candidate's own speech | no (final) |
| `unusable` | `mono_or_empty` | no stereo recording left (mono files are skipped: the candidate channel cannot be separated) | no (final) |
| `unusable` | `decode_failed` | every file failed to decode, or is not an MP3 container (a playlist, a concat list, a WAV...) | no (final) |
| `unusable` | `too_long` | a file decodes to more than 30 min, or all of them to more than 40 min (the memory bound) | no (final) |
| `failed` | `not_allowed_url` | a url is off the allow-list (nothing is downloaded) | may be |
| `failed` | `download_failed` | non-200, redirect, network error, empty file | may be |
| `failed` | `too_large` | a file over 26214400 bytes (declared or while streaming) | may be |
| `failed` | `timeout` | the 4-minute wall limit from acceptance was reached | may be |
| `failed` | `internal` | anything else (model load failure, an exception, also after the 200 headers went out); never free text | may be |

`score` is a number only for `ok`; `speech_seconds` is a number for `ok` and `too_short`; `calls`
counts the recordings that decoded as stereo (null when the job never reached the scorer).

### Download allow-list (server-side request forgery)

Only `https://<ALLOWED_AUDIO_HOST>/storage/v1/object/sign/recordings_v2/<object>` is fetched: the
host written exactly (no port, no userinfo), no fragment, no dot segment, no encoded slash, dot or
backslash, no whitespace. Redirects are never followed (a 3xx is `download_failed`), no proxy from
the environment is used, TLS is verified. The request asks for `Accept-Encoding: identity` and a
`Content-Encoding` reply is written as sent, never decompressed, so the byte cap (enforced while the
bytes stream in) counts what is on the wire. The decoder then reads only the local file
(`protocol_whitelist` "file", so no playlist can fetch a segment) and accepts only an MP3 container.

### Stop rules

The job stops when the client goes away (checked between downloads, between files, before the
VAD, between 10 s encoder windows and before F0) or at the wall limit. A job whose encoder thread
misses the wall limit is answered `failed`/`timeout` at once and keeps the slot until the thread
reaches its next check. If the thread is still running 60 s after the deadline (a native call that
never returns), a watchdog logs `watchdog_exit` and ends the process so Fly restarts it; job folders
left under the temp root are removed at every start.

### Logs

One JSON line per job: request id, `key_hash` (first 12 hex characters of HMAC-SHA256 of the key,
keyed with the service token, so a log line cannot be matched against a list of ids),
status, code, seconds of speech, calls, number of urls, bytes, wait / download / score / total
seconds, `speech_capped`, `client_gone` (a job whose client left is logged `cancelled`). Refusals
log a fixed reason (`not_configured`, `unauthorized`, `bad_body`, `busy`). Never a url, the token,
the key in clear, a pitch value or an exception message. aiohttp's own loggers are silenced for the
same reason (an exception text can quote a url).

## The scorer core

`accent_scorer/scorer.py` and `accent_scorer/accent_model_v1.npz` are the validated scorer core
(research pass 5; held-out AUC 0.74 on 30 TA-rated clips). The numeric chain (decode resampling,
channels, loudness frames, VAD, leak rule, windows, normalisation, encoder, pooling, F0, pitch
removal, ridge) is unchanged byte for byte. The service copy adds only: fixed `code`s next to the
free-text reasons, `unusable` for "no stereo recording left", decoded-duration caps, stop checks
between files and windows, the local-file / MP3-only check when a file is opened (the same demuxer
and decoder read an accepted file, so its samples are unchanged; a test compares them with the
research decode), and `local_files_only` loading when `HF_HUB_OFFLINE=1` (the module docstring
lists them). `tests/test_numeric_pin.py` hashes the source of every numeric function against the
research core: changing one invalidates the held-out result and needs a new model version. The service drops `f0_median` the moment the core returns.

The service calls the core with `max_speech_s=360`: only the first 6 minutes of the candidate's kept
speech are used. **The cap is not part of the validated model.** On the 30 rated clips it changed one
score (the only candidate with more than 6 minutes of speech) by 0.0085 (0.14 SD); AUC went from
0.7416 to 0.7368.

`reference_scores.json` holds the 193 raw reference scores (numbers and a group label, no ids) for
the API's thirds. The production parity file (it carries candidate and attempt ids) is never
committed (`.gitignore`).

## Image

`Dockerfile`: Python 3.12 slim (pinned by digest; the core was verified on 3.12 and numpy 2.5.5 needs
it), PyTorch 2.16.0 CPU from the PyTorch CPU index only, every other dependency hash-pinned
(`requirements.txt`, compiled from `requirements.in`; `tools/compile_requirements.sh`). The XLS-R
weights (`facebook/wav2vec2-xls-r-300m` at revision `13c621bf60edceade45b15915ef17bfbe73e4979`, the
Hub's safetensors conversion; `main` has only `pytorch_model.bin`) are fetched at build time by
`tools/fetch_encoder.py`, which fails the build unless `config.json` and `model.safetensors` match
the pinned sha256 and size. The Silero VAD model ships inside the faster-whisper wheel. At run time
`HF_HUB_OFFLINE=1`; the last build step runs `python -m accent_scorer.selfcheck` as the non-root
runtime user (decode, VAD, F0 and the encoder load and run on synthetic signals, offline).

The image is built only by the deploy workflow (`flyctl deploy --remote-only`, with the commit's
first 12 SHA characters as the `ACCENT_SCORER_BUILD` build argument, reported by `/healthz` and
checked by the workflow): Quality does not build it (1.2 GB of weights per PR), so the first build
of a change is the deploy, and the build-time self-check is its gate.

Size: `performance-2x`, 8192 MB. The core's measured peak is 2.38 GB max RSS (encoder loaded,
longest candidate 9 min of speech), but memory grows with the decoded audio, not the 6-minute
speech cap: the frozen loudness step costs about 48 bytes per 16 kHz sample (about 0.77 GB per
1,000 s), so at the 2,400 s total cap it needs about 1.84 GB, plus about 0.46 GB of decoded arrays
and about 1.5 GB for the encoder and the process: about 3.8 GB, well inside 8 GB.
`accent_scorer/config.py` has the sum and `tests/test_memory_budget.py` pins it to the caps and to
`fly.toml`. Speed about 8.7 s per minute of speech on 4 shared threads, so a 6-minute cap is
roughly 1 to 2 minutes on two dedicated CPUs, inside the 4-minute wall limit. Model load takes about
8 s on a warm disk.

Threads: the research run used 4 torch threads; the service uses 2 (the machine's CPUs). A
different thread count can change a score in its last float bits (a different summation order),
which the post-deploy parity check tolerates (0.00063, the parity tolerance).

## Settings

| Variable | Kind | Meaning |
|---|---|---|
| `ACCENT_SCORER_TOKEN` | Fly secret | Bearer token, at least 32 characters; the same value as the API's `ACCENT_SCORER_TOKEN`. |
| `ALLOWED_AUDIO_HOST` | Fly secret (or `[env]`) | The Supabase storage host of the signed links, e.g. `<project-ref>.supabase.co` (bare host, lowercase). |
| `ACCENT_SCORER_PORT` | `[env]` | 8080. |
| `ACCENT_SCORER_THREADS` | `[env]` | torch threads, 2 (the machine's CPUs). |
| `ACCENT_SCORER_BUILD` | image (build argument) | the build id `/healthz` reports; set by the deploy workflow, `dev` otherwise. |

## One-time setup (by a person, before the first deploy)

```sh
fly apps create project-hello-accent-scorer --org <org>
fly ips allocate-v6 --private -a project-hello-accent-scorer
fly secrets set --stage -a project-hello-accent-scorer ACCENT_SCORER_TOKEN=<32+ random chars> ALLOWED_AUDIO_HOST=<project-ref>.supabase.co
fly tokens create deploy -a project-hello-accent-scorer   # store as repository secret FLY_API_TOKEN_ACCENT_SCORER
```

Then run the **Deploy accent scorer (Fly)** workflow on `main` (Actions, Run workflow, type
`project-hello-accent-scorer`). It refuses unless the commit's Quality check is green and the app has
a private address and no public one, deploys with `--no-public-ips --ha=false`, checks again, and
reads `/healthz` on the machine. Never run `fly deploy` by hand for this app.

## Off switches

- `fly scale count 0 -a project-hello-accent-scorer`: no machine, every call fails fast on the API side.
- On the API: `ACCENT_AUDIO_ENABLED=off` (no listening) and `TA_PENDING_AGENT_ACCENT_LENS=off`.
- `fly secrets unset ACCENT_SCORER_TOKEN -a project-hello-accent-scorer`: every request answers 503.

## Tests

`ruff check .` and `python -m pytest` from this folder. The tests use a fake encoder and fake
downloads (no weights, no network); the engine tests (`tests/test_engines_heavy.py`) run the real
PyAV, Silero VAD and Praat on synthetic audio and skip when those are not installed, except in CI
(`ACCENT_SCORER_REQUIRE_HEAVY=1`, the `quality-accent-scorer` job), where a skip fails the job.

## Honest limits

This is a first sort, not a verdict. The model was trained on 139 candidates of one job (US Program
Advisor, 44 cleared), with "cleared" meaning moved forward after TA Screen for any reason, not for
accent. On 30 clips a TA rated it agreed about 3 times in 4 (AUC 0.74, 95% interval 0.55 to 0.90),
just under our own 0.75 bar; it is untested on other jobs, roles and regions, and it is used on all
jobs. Pitch is regressed out, but a probe still predicts voice pitch from the features at 0.69, so a
link to voice type (and possibly sex) remains and a sex-proxy audit is owed on the live scores. It
needs at least 20 s of the candidate's own speech. The 6-minute speech cap is not part of the
validated model.
