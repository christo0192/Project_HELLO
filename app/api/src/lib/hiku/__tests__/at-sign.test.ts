/**
 * R68 / R23, both directions of the at sign. The model only ever reads the fullwidth sign (the brain
 * neutralises every `@` it sends), so it writes e-mail addresses with U+FF20. What a person sees and the
 * chat stores gets the plain `@` back; when that stored reply is replayed in a later step's transcript,
 * the brain's own neutralisation turns it back into the fullwidth sign before the model reads it.
 */
import { describe, expect, it } from 'vitest';
import { normalizeModelText } from '../text.js';
import { loadBrainRunner } from '../local-cli-driver.js';
import { reply, setup } from './helpers.js';

const AT = String.fromCharCode(64);
const FULLWIDTH = String.fromCharCode(0xff20);
const SMALL = String.fromCharCode(0xfe6b);

describe('the at sign', () => {
  it('a reply with the fullwidth or small sign is shown and stored with the plain one', () => {
    expect(normalizeModelText(`Mail avery.example${FULLWIDTH}example.test or ops${SMALL}example.test.`)).toBe(`Mail avery.example${AT}example.test or ops${AT}example.test.`);
  });

  it('stored with the plain sign; replayed to the brain, nothing the model reads holds one', async () => {
    const t = setup({ outcomes: [reply(`Her address is avery.example${FULLWIDTH}example.test.`), reply('Noted.')] });
    await t.send('what is her email?');
    expect(t.hikuMessages()[0].body).toBe(`Her address is avery.example${AT}example.test.`);
    await t.send('thanks');
    // The API's transcript carries the stored reply as it is ...
    const transcript = t.driver.calls[1].transcript;
    expect(transcript).toContain(`avery.example${AT}example.test`);
    // ... and the brain's runner (the code that runs in production) neutralises it before the model reads it.
    const runner = await loadBrainRunner();
    const sent = runner.neutralizeAt(transcript);
    expect(sent.includes(AT)).toBe(false);
    expect(sent).toContain(`avery.example${FULLWIDTH}example.test`);
  });
});
