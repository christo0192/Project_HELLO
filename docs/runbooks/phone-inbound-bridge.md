# Runbook: calls to our line that are put through to the voice bot (M065)

**Off by default.** Without `PHONE_INBOUND_BOT_ENABLED=on` the call-back line answers exactly as before.
**Order: migration 0257 must be live before the switch is set to on.** It brings `phone_inbound_bot_lost`; without it
a caller whose bot was lost in the middle of a conversation hears only the closing line and cannot press 9.

## 1. The addresses in the Plivo application

Plivo reads how long it may wait from the part after `#`. That part is never sent to us.
Without it Plivo waits 40 seconds for a silent answer address, and the caller has hung up long before.

| Address | Ends with | Why |
|---|---|---|
| Answer | `#ct=2000&rt=8000&rc=0` | Our slowest answer takes 5.6 s, so 8 s never cuts one off. No second try: the fallback is better. |
| Hang-up | `#ct=2000&rt=5000&rc=1&rp=all` | Asked twice it does the same thing once. |
| After the ringing | `#ct=2000&rt=8000&rc=1&rp=all` | Written by our own XML, only while the early ringing is on. Asked twice it gives the same answer. |
| Dial action | `#ct=2000&rt=5000&rc=1&rp=all` | Written by our own XML. Asked twice it gives the same answer. |

- `rt` of the answer address must stay above our own deadline. The code refuses a deadline over `rt` minus one
  second. With 3000 a slow but good answer went to the fallback in a real call.
- The values are in `PLIVO_WAITS` (`app/api/src/integrations/plivo-callback/config.ts`). A test compares this table
  with them. `PLIVO_CALLBACK_BASE_URL` itself must stay without a `#`.
- **The fallback answer address must not be on the API**: it is asked when the API does not answer. Use
  `<web host>/phone-callback/fallback.xml` with method **GET** (a static file cannot take a POST). It lies beside
  the recorded clips, says the closing line and hangs up. It offers no key press: a key needs the API, and the
  address of the key press holds the secret key, which must never be in a public file.
- The key press address of today's greeting has no such part, so that the greeting stays byte for byte the same.

### Go-live steps for the live application

One change, at night, with no call on the line. Write down the four old values first; they are the way back.

1. Open `<web host>/phone-callback/fallback.xml` in a browser: one `Speak`, one `Hangup`.
2. Set `fallback_answer_url` to that address and `fallback_method` to `GET`.
3. **Only when the version with this runbook is live on the API** (steps 3 and 4). An older version accepts only
   signatures without the part after `#`; if Plivo signs it, every caller would hear nothing but the end of the call.
   Set `answer_url` to the same address as before plus `#ct=2000&rt=8000&rc=0`. Do step 2 first: without a
   fallback, `rc=0` only takes away the second try.
4. Set `hangup_url` to the same address as before plus `#ct=2000&rt=5000&rc=1&rp=all`.
5. Read the application back and compare all four values. Never print them: they hold the key.
6. Call the line: today's greeting, and no `plivo_callback_signature_rejected` in the log. This call also shows
   whether Plivo signs the part after `#`; both forms pass.
7. On a test application (never the live one) with an answer address that does not exist, and this fallback:
   the closing line must be heard about 8 seconds after dialling.

The dispatch rule for these calls has `hide_phone_number` on: then the caller's number is not in the participant's
name or identity.

## 2. The signature

`PLIVO_AUTH_TOKEN` must be set, or nobody is put through: the bridge XML holds the password of the SIP trunk.
Once it is set, every route of the call-back line refuses a request without a good signature, also with the switch off.
Plivo's documentation says the scheme, port and query are signed and does not mention the part after `#`. Both of its
libraries that we read (Node, Python) leave it out. We accept the address without it, or with exactly the part from
the table. Nothing else passes.

## 3. What the log says

All lines are fixed codes in `error_category`.

| Code | Meaning |
|---|---|
| `inbound_signature_missing`, `inbound_settings_bad`, `inbound_timing_bad` | At the start: a setting keeps the bridge off. |
| `phone_inbound_bridged` | A caller was sent to the bot. |
| `phone_inbound_unbridged_<reason>` | Not sent to the bot; the caller heard the recorded message. |
| `phone_inbound_unbridged_occupied` | Somebody was in the room already. The room was left alone. |
| `ring` (a step, with seconds) | The first reply was the ringing, this long after the call reached us. |
| `phone_inbound_ring_unknown` | After the ringing the call was not known here (the API was restarted in between, or another machine rang). The caller heard the recorded message and the attempt was ended. |
| `phone_inbound_too_many_here` | 20 calls were being answered already. |
| `phone_inbound_bot_lost` | The bot was gone after the hand-over; the caller got the recorded message. |
| `phone_inbound_keys_failed` | As above, but the database could not make keys 1 and 9 count again: the caller heard the closing line. |
| `phone_inbound_orphan_room_deleted` | The look every minute found a caller or our bot alone in the room of a call that was over, and closed it. |
| `phone_inbound_orphan_sip_leg` | A caller's leg in a room without a live call. Kept, look at it. |

Never write a participant's name, identity or attributes to a log: they can hold the caller's number.

With the switch on and another setting broken everything is as switched off: nobody is put through, no room is
looked at, and a hang-up ends nothing. Only the end of a bridge that was given out before still works.

Today's question for a caller who is not for the bot has no time limit of its own, as on today's line. With the
waits and the fallback address of section 1 set, Plivo goes to the closing line after 8 seconds.

## 4. Ringing at once (`PHONE_INBOUND_EARLY_RING`)

**Use `answered`, not `on`.** With `on` the ringing comes before the call is picked up (`<PreAnswer>`). On 28 December
2026 a real mobile heard nothing at all in such calls, also not after the pick-up, and its operator ended them with its
own message after 28 s; calls between our own lines had all been fine. With `answered` the call is picked up first and
the same clip is played inside, so it is billed from the first second (about 5 s more). The rest of this section
holds for both, except that with `answered` the call is never in the state "ringing".

Why: until our first XML the caller's network hears nothing from Plivo, and on some lines it gives the call up after
about five seconds (Plivo: never answered, ended by "Caller", state DELAYED NEGOTIATION). Measured on 27 December 2026:
a silent hold of 5.5 s lost the call, also without our API. With the setting on, a caller for the bot gets a ringing
tone about 0.3 s after the call reached us and Plivo then asks `/inbound-go`, which gives the bridge or the recorded
message. Everybody else gets the recorded message in the first reply, without ringing. The deadline is the same and
counts from the start.

Measured with ringing: the call is "ringing" at once, `/inbound-go` is asked 4.7 s after the first reply (the clip of 3 s
and about 1.7 s of Plivo's own), and the call is picked up, and billed, only from what comes then. The bot is usually
ready before that (3.5 to 3.6 s); if it is not, `/inbound-go` waits for it.

- **Is the clip live?** The API asks for it the same way as this command, within 2 seconds, at its start and then every
  4 minutes: `curl -sI -m 2 <web host>/phone-callback/cb-inbound-ring-v1.wav` must say `200` **and** a `content-type`
  that starts with `audio/`. `200` with `text/html` means that the file is not there yet.
- **On:** only when the clip is live (a clip that comes later is found within 4 minutes). Then set
  `PHONE_INBOUND_EARLY_RING=answered` (only `answered` and `on` count) and restart the API with no inbound call running. The health view
  shows `early_ring: true`. Call the line: `ring` is in the log, then `phone_inbound_bridged`.
- **Off:** unset it (or `off`) and restart the API with no inbound call running. A call that rings during the restart
  hears the recorded message.
- If the clip cannot be played, nobody hears ringing: the first reply is the bridge, as with the setting off.
- **Only with one API machine.** The answer that is being made is kept in the memory of the machine that rang, and
  `/inbound-go` must reach the same one. With a second machine a caller can hear the recorded message instead of the
  bot (`phone_inbound_ring_unknown`), never silence. Before the API gets a second machine: turn the setting off, or
  build a store that both share.

## 5. Switch it off

1. First and without a restart: set `inbound_bot_on` to false in the phone rules (`phone_dial_rules`). The next
   caller hears the recorded message. Calls that are in the bridge go on.
2. When no inbound call is running: unset `PHONE_INBOUND_BOT_ENABLED` and restart the API. The looks at the rooms
   stop with it, so a call that is still running would no longer be rescued if its bot is lost.

Before the API goes back to an older version: do step 1, and if the version does not know the part after `#` yet,
take it off the answer and the hang-up address in the Plivo application first.
