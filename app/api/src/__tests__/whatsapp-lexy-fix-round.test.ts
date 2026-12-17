/**
 * M052 fix round, Lexy's words and code side of review minors 3 and 4 (rulings F7, F8):
 * - F7: after the interview Lexy never says "already booked" or how to cancel; the chat answers, and
 *   when it cannot, the owner's approved no-detail line goes (unknown).
 * - F8: a typed whole-message yes that asks for a CALL ("call me", "call karo", "कॉल करो") is marked
 *   `call_ask` on the inbound item, so on a Lexy thread the database sends it to the chat instead of
 *   re-sending the link (Christy's yes is unchanged: the class stays `yes`).
 * Every person and message is invented.
 */
import { describe, expect, it } from 'vitest';
import { asksForCall, classifyInbound } from '../integrations/whatsapp/classify.js';
import { parseWebhook } from '../integrations/whatsapp/inbound.js';
import { proposeLexyReply, type LexyChatInput } from '../integrations/whatsapp/lexy-chat.js';
import { LEXY_REPLY_BOOKED_INFO, LEXY_REPLY_CANCEL_HOW, templateBodyForModelFor } from '../integrations/whatsapp/texts.js';
import { decidedByCode } from '../../scripts/whatsapp-lexy-chat-eval-fixture.js';

function input(say: string, over: Partial<LexyChatInput> = {}): LexyChatInput {
  return {
    job: { title: 'Inside Sales Associate', description: 'Inside Sales Associate in our Pune office.' },
    inviteStatus: 'not_booked',
    approvedAnswers: [],
    chat: [{ from: 'lexy', text: templateBodyForModelFor('lexy_invite', 'Inside Sales Associate') }, { from: 'candidate', text: say }],
    ...over,
  };
}
const stub = (answer: unknown) => ({ runDeepseek: async () => JSON.stringify(answer) });

describe('F7: interviewed is never "already booked" and never "how to cancel"', () => {
  it('a model "no" after the interview: its own checked words, else the no-detail line', async () => {
    const words = await proposeLexyReply(input('not interested anymore', { inviteStatus: 'interviewed' }), {
      runner: stub({ action: 'no', reply: 'Thanks for letting me know.' }),
    });
    expect(words).toEqual({ kind: 'reply', text: 'Thanks for letting me know.' });
    const none = await proposeLexyReply(input('not interested anymore', { inviteStatus: 'interviewed' }), { runner: stub({ action: 'no', reply: '' }) });
    expect(none).toEqual({ kind: 'unknown', topic: 'process' });
    for (const r of [words, none]) {
      expect(JSON.stringify(r)).not.toContain(LEXY_REPLY_CANCEL_HOW);
      expect(JSON.stringify(r)).not.toContain(LEXY_REPLY_BOOKED_INFO);
    }
  });

  it('booked + "no" keeps the cancel-how words; interviewed + link keeps the no-detail line', async () => {
    expect(await proposeLexyReply(input("I don't want it", { inviteStatus: 'booked' }), { runner: stub({ action: 'no' }) }))
      .toEqual({ kind: 'reply', text: LEXY_REPLY_CANCEL_HOW });
    expect(await proposeLexyReply(input('send link', { inviteStatus: 'interviewed' }), { runner: stub({ action: 'send_link', reply: '' }) }))
      .toEqual({ kind: 'unknown', topic: 'booking' });
  });

  it('the evaluation decides as the database now does: a typed yes after the interview goes to the chat', () => {
    expect(decidedByCode(input('ok', { inviteStatus: 'interviewed' }))).toBeNull();
    expect(decidedByCode(input('ok', { inviteStatus: 'booked' }))).toEqual({ kind: 'reply', text: LEXY_REPLY_BOOKED_INFO });
  });
});

describe('F8: a typed yes re-sends the link only when none went out lately; "call me" goes to the chat', () => {
  it.each(['call me', 'yes call me', 'ok call karo', 'haan call karo', 'कॉल करो', 'call me now'])('"%s" asks for a call', (text) => {
    expect(classifyInbound(text)).toBe('yes');
    expect(asksForCall(text)).toBe(true);
  });
  it.each(['yes', 'ok', 'theek hai', 'haan ji', 'interested', 'sure', 'call me tomorrow', 'what is the call about?'])('"%s" is not a call ask', (text) => {
    expect(asksForCall(text)).toBe(false);
  });

  it('the inbound item carries call_ask only for a call-asking yes; the class stays yes for Christy', () => {
    const body = (text: string) => ({
      object: 'whatsapp_business_account',
      entry: [{ changes: [{ field: 'messages', value: {
        metadata: { phone_number_id: 'own-1' },
        messages: [{ id: 'wamid.x1', from: '919800000001', timestamp: '1793600000', type: 'text', text: { body: text } }],
      } }] }],
    });
    const call = parseWebhook(body('call me'), 'own-1').messages[0];
    expect(call).toMatchObject({ kind: 'text', class: 'yes', call_ask: true });
    const plain = parseWebhook(body('yes'), 'own-1').messages[0];
    expect(plain).toMatchObject({ kind: 'text', class: 'yes' });
    expect(plain).not.toHaveProperty('call_ask');
  });

  it('the evaluation decides as the database now does', () => {
    // A plain typed yes with no link in the chat yet: the link.
    expect(decidedByCode(input('yes'))).toEqual({ kind: 'send_link', text: null });
    // "call me" on a Lexy thread: the chat answers.
    expect(decidedByCode(input('call me'))).toBeNull();
    // A typed yes after the link already went out: the chat answers, the link is not sent again.
    const after = input('ok');
    after.chat = [after.chat[0], { from: 'candidate', text: 'link?' }, { from: 'lexy', text: '(sent the booking page link)' }, { from: 'candidate', text: 'ok' }];
    expect(decidedByCode(after)).toBeNull();
  });
});
