import { describe, expect, it } from 'vitest';
import { ENVELOPE_MAX_CHARS, parseEnvelope } from '../envelope.js';

const F = '```';
const block = (json: string, fence = F) => `${fence}hiku-actions\n${json}\n${fence}`;
const ok = (say: string, json: string) => `${say}\n\n${block(json)}\n`;

describe('parseEnvelope: well-formed replies (R22)', () => {
  it('prose then one block', () => {
    const r = parseEnvelope(ok("Here's the draft.", '{"ask":["Cold call?"],"tool_calls":[{"tool":"agents.get","args":{"id":"x"}}],"end_turn":false}'));
    expect(r).toEqual({
      ok: true,
      say: "Here's the draft.",
      actions: { ask: ['Cold call?'], tool_calls: [{ tool: 'agents.get', args: { id: 'x' } }], choices: null, end_turn: false },
    });
  });

  it('tolerates CRLF, spaces around the fence, a longer or tilde fence, trailing blank lines', () => {
    const crlf = `Hi.\r\n\r\n  ${F}hiku-actions  \r\n{"end_turn":true}\r\n${F}  \r\n\r\n`;
    expect(parseEnvelope(crlf)).toMatchObject({ ok: true, say: 'Hi.' });
    expect(parseEnvelope(`Hi.\n${block('{"end_turn":true}', '````')}`)).toMatchObject({ ok: true });
    expect(parseEnvelope(`Hi.\n${block('{"end_turn":true}', '~~~')}`)).toMatchObject({ ok: true });
    expect(parseEnvelope(`Hi.\n${F}HIKU-ACTIONS\n{"end_turn":true}\n${F}`)).toMatchObject({ ok: true });
  });

  it('missing ask / tool_calls default to empty; empty prose is allowed by the parser', () => {
    expect(parseEnvelope(block('{"end_turn":true}'))).toEqual({ ok: true, say: '', actions: { ask: [], tool_calls: [], choices: null, end_turn: true } });
  });

  it('blank asks are dropped', () => {
    const r = parseEnvelope(ok('x', '{"ask":["  ","Which team?"],"end_turn":true}'));
    expect(r.ok && r.actions.ask).toEqual(['Which team?']);
  });
});

describe('parseEnvelope: hostile and malformed replies', () => {
  const cases: Array<[string, string, string]> = [
    ['empty', '   ', 'empty'],
    ['no block', 'Just prose, no actions.', 'no_block'],
    ['two blocks', `${ok('a', '{"end_turn":false}')}\n${block('{"end_turn":true}')}`, 'multiple_blocks'],
    ['a block in the middle', `Intro\n${block('{"end_turn":true}')}\nMore prose after the block.`, 'text_after_block'],
    ['the word elsewhere in prose', `I will write a hiku-actions block now.\n${block('{"end_turn":true}')}`, 'multiple_blocks'],
    ['inline mention only', 'Use ```hiku-actions {"end_turn":true}``` please', 'no_block'],
    ['unclosed block', `Hi\n${F}hiku-actions\n{"end_turn":true}\n`, 'unclosed_block'],
    ['nested fence inside the block', `Hi\n${F}hiku-actions\n${F}json\n{"end_turn":true}\n${F}\n${F}`, 'text_after_block'],
    ['invalid JSON', ok('x', '{"end_turn": true,}'), 'invalid_json'],
    ['JSON array', ok('x', '[1,2]'), 'schema'],
    ['unknown top-level key', ok('x', '{"end_turn":true,"run_as":"admin"}'), 'schema'],
    ['unknown key in a call', ok('x', '{"tool_calls":[{"tool":"a.b","args":{},"confirm":true}],"end_turn":false}'), 'schema'],
    ['args not an object (array)', ok('x', '{"tool_calls":[{"tool":"a.b","args":[1]}],"end_turn":false}'), 'schema'],
    ['args not an object (string)', ok('x', '{"tool_calls":[{"tool":"a.b","args":"rm -rf"}],"end_turn":false}'), 'schema'],
    ['args null', ok('x', '{"tool_calls":[{"tool":"a.b","args":null}],"end_turn":false}'), 'schema'],
    ['missing end_turn', ok('x', '{"ask":[]}'), 'schema'],
    ['end_turn not boolean', ok('x', '{"end_turn":"yes"}'), 'schema'],
    ['three asks', ok('x', '{"ask":["a","b","c"],"end_turn":true}'), 'schema'],
    ['four tool calls', ok('x', `{"tool_calls":[${Array(4).fill('{"tool":"a.b","args":{}}').join(',')}],"end_turn":false}`), 'schema'],
    ['ask not a string', ok('x', '{"ask":[{"q":1}],"end_turn":true}'), 'schema'],
    ['prose over 4000 characters', ok('y'.repeat(4_001), '{"end_turn":true}'), 'say_too_long'],
    ['args far too long', ok('x', `{"tool_calls":[{"tool":"a.b","args":{"t":"${'z'.repeat(40_000)}"}}],"end_turn":false}`), 'args_too_long'],
  ];
  it.each(cases)('%s', (_name, input, reason) => {
    expect(parseEnvelope(input)).toEqual({ ok: false, reason });
  });

  it('1 MB of text is refused before any parsing, quickly', () => {
    const huge = `${'a'.repeat(1_000_000)}\n${block('{"end_turn":true}')}`;
    const started = Date.now();
    expect(parseEnvelope(huge)).toEqual({ ok: false, reason: 'too_long' });
    expect(Date.now() - started).toBeLessThan(200);
  });

  it('a reply just under the cap with many fence-like lines stays linear', () => {
    const lines = Array.from({ length: 20_000 }, () => '``').join('\n');
    const input = `${lines.slice(0, ENVELOPE_MAX_CHARS - 100)}\n${block('{"end_turn":true}')}`;
    const started = Date.now();
    parseEnvelope(input);
    expect(Date.now() - started).toBeLessThan(500);
  });

  it('a __proto__ key in args stays plain data', () => {
    const r = parseEnvelope(ok('x', '{"tool_calls":[{"tool":"a.b","args":{"__proto__":{"admin":true}}}],"end_turn":false}'));
    expect(r.ok).toBe(true);
    expect(({} as Record<string, unknown>).admin).toBeUndefined();
  });

  it('nothing in the envelope relies on the at sign (R23): a fullwidth sign in prose is plain text', () => {
    const r = parseEnvelope(ok('Mail me at a＠b.test', '{"end_turn":true}'));
    expect(r.ok && r.say).toBe('Mail me at a＠b.test');
  });
});
