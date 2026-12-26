# Runbook: calls to our line that are put through to the voice bot (M065)

**Off by default.** Without `PHONE_INBOUND_BOT_ENABLED=on` the call-back line answers exactly as before.

## 1. The addresses in the Plivo application

Plivo reads how long it may wait from the part after `#`. That part is never sent to us.
Without it Plivo waits 40 seconds for a silent answer address, and the caller has hung up long before.

| Address | Ends with | Why |
|---|---|---|
| Answer | `#ct=2000&rt=8000&rc=0` | Our slowest answer takes 5.6 s, so 8 s never cuts one off. No second try: the fallback is better. |
| Hang-up | `#ct=2000&rt=5000&rc=1&rp=all` | Asked twice it does the same thing once. |
| Dial action | `#ct=2000&rt=5000&rc=1&rp=all` | Written by our own XML. Asked twice it gives the same answer. |

- `rt` of the answer address must stay above `PHONE_INBOUND_ANSWER_DEADLINE_MS`. With 3000 a slow but good
  answer went to the fallback in a real call.
- The values are in `PLIVO_WAITS` (`app/api/src/integrations/plivo-callback/config.ts`). A test compares this table
  with them. `PLIVO_CALLBACK_BASE_URL` itself must stay without a `#`.
- **Set a fallback answer address before you use `rc=0`.** It must not run on the API: it is asked when the
  API does not answer. Without one the caller hears nothing and the call ends.
- The key press address of today's greeting has no such part, so that the greeting stays byte for byte the same.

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
| `phone_inbound_too_many_here` | 20 calls were being answered already. |
| `phone_inbound_bot_lost` | The bot was gone after the hand-over; the caller got the recorded message. |
| `phone_inbound_orphan_sip_leg` | A caller's leg in a room without a live call. Kept, look at it. |

Never write a caller's number in a ticket or a log: LiveKit shows it in the participant's name and attributes.

## 4. Switch it off

Unset `PHONE_INBOUND_BOT_ENABLED` and restart the API. Calls that are in the bridge go on and end well.
