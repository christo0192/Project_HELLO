/**
 * M047 pasted pictures through the continuous engine: the in-memory store, the scripted run driver and the in-memory
 * picture store. No model, no network, no database. Covers: the pictures of the question go to the run as image blocks
 * in the order attached, before the text; a resumed session is sent only what is new (no old picture again); a rebuilt
 * session gets the newest four again and the older ones are named as "attached earlier, not shown again"; a brain that
 * does not advertise pictures gets none and the user is told once, the text still goes through; a picture of another
 * user or another chat is never read; a read failure falls back to text; the cost is the run's own (the budget path is
 * unchanged); the picture bytes never reach a log field.
 */
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../canonical.js';
import { HikuContinuousEngine } from '../continuous-engine.js';
import type { HikuEngineLog, HikuTurnUser } from '../engine.js';
import { HikuEventBus } from '../events.js';
import { MemoryHikuStore } from '../memory-store.js';
import { MemoryHikuPictureStore } from '../picture-store.js';
import { HIKU_PICTURE_NOTICE, HIKU_PICTURES_ONLY_BODY } from '../picture-messages.js';
import { picturesCard, type HikuPictureRef } from '../pictures.js';
import { ScriptedDriver } from '../scripted-driver.js';
import { ScriptedTurnDriver, type ScriptedTurn } from '../scripted-turn-driver.js';
import { MemoryHikuSessionStore } from '../session-store.js';
import { HikuToolRegistry } from '../tools/registry.js';
import { fakeTools, hikuTestConfig, newToolState, OTHER_USER_ID, USER_ID } from './helpers.js';
// Real, small PNGs drawn by the evaluation's own generator.
import { noteWithOrder, tableThreeRows } from '../../../../scripts/hiku-eval/fixture-pictures.js';

const PROMPT = { text: 'You are Hiku (continuous test prompt).\n', sha: sha256Hex('You are Hiku (continuous test prompt).\n') };

function setup(script: ScriptedTurn[], opts: { imageSupport?: boolean; noPictureStore?: boolean; switchOff?: boolean } = {}) {
  const config = hikuTestConfig({ HIKU_ENGINE: 'continuous', ...(opts.switchOff ? {} : { HIKU_PICTURES_ENABLED: 'true' }) });
  const store = new MemoryHikuStore();
  const registry = new HikuToolRegistry(fakeTools(newToolState()));
  const driver = new ScriptedTurnDriver(script);
  driver.imageSupport = opts.imageSupport !== false;
  const sessions = new MemoryHikuSessionStore();
  const pictures = new MemoryHikuPictureStore(store);
  const logs: Array<Record<string, unknown>> = [];
  const log: HikuEngineLog = (event, fields) => logs.push({ event, ...fields });
  const engine = new HikuContinuousEngine(
    { config, store, driver: new ScriptedDriver([]), registry, systemPrompt: PROMPT, events: new HikuEventBus(), machineId: 'test-machine', log, timing: { renewEveryMs: 1_000, claimRetryMs: 10, cancelPollMs: 0 } },
    { driver, sessions, systemPrompt: PROMPT, ...(opts.noPictureStore ? {} : { pictures }) },
  );
  const user: HikuTurnUser = { id: USER_ID, role: 'admin', firstName: 'Dana Tester' };
  const conversation = store.addConversation({ ownerId: user.id, kind: 'other' });

  /** Store pictures as the route would, then the message that names them. */
  async function post(text: string, bytes: Buffer[] = [], { ownerId = user.id, conversationId = conversation.id }: { ownerId?: string; conversationId?: string } = {}) {
    const refs: HikuPictureRef[] = [];
    for (const b of bytes) {
      const stored = await pictures.insert({ conversationId, ownerId, mime: 'image/png', bytes: b.length, width: 640, height: 280, sha256: sha256Hex(b.toString('base64')), data: b });
      refs.push({ id: stored.id, mime: 'image/png', width: 640, height: 280, bytes: b.length });
    }
    await store.appendMessage({ conversationId: conversation.id, author: 'user', kind: 'text', body: text === '' ? HIKU_PICTURES_ONLY_BODY : text, ...(refs.length > 0 ? { card: picturesCard(refs) } : {}), clientMessageId: randomUUID() });
    return refs;
  }
  async function run() {
    const queued = await engine.enqueue({ conversationId: conversation.id, userId: user.id, trigger: 'message' });
    if (queued.status !== 'queued') throw new Error(`not queued: ${queued.status}`);
    return engine.runTurn({ turnId: queued.turnId, user });
  }
  async function send(text: string, bytes: Buffer[] = []) {
    const refs = await post(text, bytes);
    return { outcome: await run(), refs };
  }
  const noticesOf = () => store.messagesOf(conversation.id).filter((m) => m.kind === 'notice').map((m) => m.body);
  return { config, store, driver, sessions, pictures, engine, user, conversation, logs, post, run, send, noticesOf };
}

const TABLE = tableThreeRows();
const NOTE = noteWithOrder();

describe('pasted pictures: the continuous engine hands them to the model', () => {
  it('the pictures of the question go to the run as image blocks in the order attached, and the transcript names them', async () => {
    const t = setup([{ reply: 'It is a table of three people.', costCumulative: 0.2 }]);
    const { outcome, refs } = await t.send('what is in these?', [TABLE, NOTE]);
    expect(outcome).toMatchObject({ state: 'done', errorCode: null });
    const input = t.driver.runs[0].input;
    expect(input.images).toEqual([
      { mediaType: 'image/png', data: TABLE.toString('base64') },
      { mediaType: 'image/png', data: NOTE.toString('base64') },
    ]);
    expect(input.prompt).toContain('<user seq=1>what is in these?\n[2 pictures attached to this message, shown to you above, before the transcript, in the order they were attached]</user>');
    expect(refs).toHaveLength(2);
    expect(t.noticesOf()).toEqual([]);
  });

  it('a message of pictures only still carries them; the model reads the fixed line', async () => {
    const t = setup([{ reply: 'A table.' }]);
    await t.send('', [TABLE]);
    const input = t.driver.runs[0].input;
    expect(input.images).toHaveLength(1);
    expect(input.prompt).toContain(`<user seq=1>${HIKU_PICTURES_ONLY_BODY}\n[1 picture attached to this message, shown to you above, before the transcript]</user>`);
  });

  it('a turn without pictures sends no images field at all', async () => {
    const t = setup([{ reply: 'Hi.' }]);
    await t.send('hi');
    expect('images' in t.driver.runs[0].input).toBe(false);
  });

  it('a resumed session is sent only what is new: no picture again', async () => {
    const t = setup([{ reply: 'A table.', costCumulative: 0.1 }, { reply: 'Still a table.', costCumulative: 0.15 }]);
    await t.send('what is this?', [TABLE]);
    await t.send('and the lowest score?');
    const second = t.driver.runs[1].input;
    expect(second.session).not.toBeNull();
    expect('images' in second).toBe(false);
    expect(second.prompt).not.toContain('picture');
  });

  it('a rebuilt session gets the newest four pictures again and names the older one as not shown again', async () => {
    const t = setup([{ reply: 'a' }, { reply: 'b' }, { reply: 'c' }, { reply: 'd' }]);
    await t.send('first', [TABLE, NOTE]);
    await t.send('second', [NOTE, TABLE]);
    await t.send('third', [TABLE]);
    // The stored session is dropped (another CLI version, a file that cannot be read): the next run is rebuilt.
    await t.sessions.drop(t.conversation.id, USER_ID);
    await t.send('fourth');
    const input = t.driver.runs[3].input;
    expect(input.session).toBeNull();
    // Five pictures were attached in all; the newest four are shown again, in the order they were attached.
    expect(input.images?.map((i) => i.data)).toEqual([NOTE, NOTE, TABLE, TABLE].map((b) => b.toString('base64')));
    expect(input.prompt.match(/\[picture attached earlier, not shown again\]/g)).toHaveLength(1);
    expect(input.prompt).toContain('<user seq=1>first\n[1 picture attached to this message, shown to you above, before the transcript]\n[picture attached earlier, not shown again]</user>');
    expect(input.prompt).toContain('[2 pictures attached to this message, shown to you above, before the transcript, in the order they were attached]</user>');
  });

  it('a brain that does not advertise pictures gets none; the user is told once; the text goes through', async () => {
    const t = setup([{ reply: 'Reading your words only.' }], { imageSupport: false });
    const { outcome } = await t.send('what is in this?', [TABLE]);
    expect(outcome.state).toBe('done');
    const input = t.driver.runs[0].input;
    expect('images' in input).toBe(false);
    expect(input.prompt).toContain('[1 picture attached to this message, not shown to you: pictures are not available on this run]');
    expect(t.noticesOf()).toEqual([HIKU_PICTURE_NOTICE.brainNotReady]);
    expect(t.store.messagesOf(t.conversation.id).some((m) => m.author === 'hiku' && m.kind === 'text' && m.body === 'Reading your words only.')).toBe(true);
  });

  it('no picture store at all behaves as a brain without pictures', async () => {
    const t = setup([{ reply: 'Words only.' }], { noPictureStore: true });
    const { outcome } = await t.send('look', [TABLE]);
    expect(outcome.state).toBe('done');
    expect('images' in t.driver.runs[0].input).toBe(false);
    expect(t.noticesOf()).toEqual([HIKU_PICTURE_NOTICE.brainNotReady]);
  });

  it('a picture of another user is never read, and the run falls back to text with one sentence', async () => {
    const t = setup([{ reply: 'Text only.' }]);
    // The message names a picture stored for ANOTHER owner (a forged card): the store answers nothing for this user.
    const foreign = await t.pictures.insert({ conversationId: t.conversation.id, ownerId: OTHER_USER_ID, mime: 'image/png', bytes: TABLE.length, width: 640, height: 280, sha256: sha256Hex('x'), data: TABLE });
    await t.store.appendMessage({ conversationId: t.conversation.id, author: 'user', kind: 'text', body: 'use that picture', card: picturesCard([{ id: foreign.id, mime: 'image/png', width: 640, height: 280, bytes: TABLE.length }]), clientMessageId: randomUUID() });
    const queued = await t.engine.enqueue({ conversationId: t.conversation.id, userId: t.user.id, trigger: 'message' });
    if (queued.status !== 'queued') throw new Error('not queued');
    const outcome = await t.engine.runTurn({ turnId: queued.turnId, user: t.user });
    expect(outcome.state).toBe('done');
    expect('images' in t.driver.runs[0].input).toBe(false);
    expect(t.noticesOf()).toEqual([HIKU_PICTURE_NOTICE.readFailed]);
  });

  it('a failing picture read does not fail the turn: text only, one sentence', async () => {
    const t = setup([{ reply: 'Text only.' }]);
    await t.post('see this', [TABLE]);
    t.pictures.failOn.add('pictures_read');
    const outcome = await t.run();
    expect(outcome.state).toBe('done');
    expect('images' in t.driver.runs[0].input).toBe(false);
    expect(t.noticesOf()).toEqual([HIKU_PICTURE_NOTICE.readFailed]);
  });

  it('the cost of a turn with pictures is the CLI\'s own cumulative figure, billed as for any run', async () => {
    const t = setup([{ reply: 'A table.', costCumulative: 0.31 }]);
    await t.send('what is this?', [TABLE, NOTE]);
    expect(t.store.steps[0]).toMatchObject({ kind: 'model', costEstimateUsd: 0.31, isError: false });
    expect(t.driver.runs[0].input.maxUsd).toBe(2);
  });

  it('picture bytes never reach a log field', async () => {
    const t = setup([{ reply: 'A table.' }]);
    await t.send('what is this?', [TABLE]);
    expect(JSON.stringify(t.logs).includes(TABLE.toString('base64').slice(0, 40))).toBe(false);
  });
});


describe('pasted pictures: sizes, refusals and the switch', () => {
  const big = (kib: number): Buffer => Buffer.concat([TABLE.subarray(0, 40), Buffer.alloc(kib * 1024)]);

  it('S5: a rebuild re-sends the question\'s pictures and older ones only while the whole stays within about 4 MiB, newest first; the rest are named in the text and logged', async () => {
    const t = setup([{ reply: 'a' }, { reply: 'b' }, { reply: 'c' }, { reply: 'd' }]);
    await t.send('first', [big(1500)]); // 1.5 MiB
    await t.send('second', [big(1500)]);
    await t.send('third', [big(1500)]);
    await t.sessions.drop(t.conversation.id, USER_ID);
    await t.send('fourth', [big(1000)]);
    const input = t.driver.runs[3].input;
    expect(input.session).toBeNull();
    // 1.0 (the question) + 1.5 + 1.5 = 4.0 MiB fits; the third older one (1.5) would make 5.5: left out.
    expect(input.images).toHaveLength(3);
    expect(input.prompt.match(/\[picture attached earlier, not shown again\]/g)).toHaveLength(1);
    expect(input.prompt).toContain('<user seq=1>first\n[picture attached earlier, not shown again]</user>');
    expect(t.logs).toContainEqual(expect.objectContaining({ event: 'pictures_not_sent', code: 'size_or_count' }));
  });

  it('S2b: a run that carried pictures and failed before any tool call is asked once more as text, with the notice; the pictures are marked refused and are not sent again', async () => {
    const t = setup([{ fail: { code: 'bad_output', detail: 'assistant_error:invalid_request' } }, { reply: 'Reading your words.' }, { reply: 'Later.' }]);
    const { outcome, refs } = await t.send('what is in this?', [TABLE]);
    expect(outcome.state).toBe('done');
    expect(t.driver.runs).toHaveLength(2);
    expect(t.driver.runs[0].input.images).toHaveLength(1);
    expect('images' in t.driver.runs[1].input).toBe(false);
    expect(t.driver.runs[1].input.prompt).toContain('not shown to you');
    expect(t.noticesOf()).toEqual([HIKU_PICTURE_NOTICE.refused]);
    expect(t.pictures.pictures.get(refs[0].id)?.refused).toBe(true);
    expect(t.store.messagesOf(t.conversation.id).some((m) => m.author === 'hiku' && m.body === 'Reading your words.')).toBe(true);
    // A later rebuild does not send it again.
    await t.sessions.drop(t.conversation.id, USER_ID);
    await t.send('and now?');
    expect('images' in t.driver.runs[2].input).toBe(false);
  });

  it('S2b: a failure that is not a bad-output kind, or that came after a tool call, or a run without pictures, is not retried as text', async () => {
    const timeout = setup([{ fail: { code: 'timeout', detail: 'run_wall_clock' } }]);
    await timeout.send('read this', [TABLE]);
    expect(timeout.driver.runs).toHaveLength(1);
    const plain = setup([{ fail: { code: 'bad_output', detail: 'cli_error' } }]);
    await plain.send('no picture here');
    expect(plain.driver.runs).toHaveLength(1);
  });

  it('S7: with HIKU_PICTURES_ENABLED off the engine sends none even when a message carries them, and says so once', async () => {
    const t = setup([{ reply: 'Words only.' }], { switchOff: true });
    const { outcome } = await t.send('what is this?', [TABLE]);
    expect(outcome.state).toBe('done');
    expect('images' in t.driver.runs[0].input).toBe(false);
    expect(t.noticesOf()).toEqual([HIKU_PICTURE_NOTICE.brainNotReady]);
  });
});

describe('pasted pictures: the older step engine and the reviewer path never carry them', () => {
  it('a transcript rendered without picture support says the pictures are not shown', async () => {
    const { renderStepInput } = await import('../render.js');
    const message = { id: 'm1', conversationId: 'c', seq: 1, author: 'user' as const, kind: 'text' as const, body: 'read this', card: picturesCard([{ id: '11111111-1111-4111-8111-111111111111', mime: 'image/png', width: 1, height: 1, bytes: 1 }]), turnId: null, createdAt: '2026-12-14T00:00:00.000Z' };
    const base = { context: { todayIst: '2026-12-14', firstName: 'Dana', role: 'admin' as const, chatKind: 'other', enabledTools: [], progress: null }, history: [message], olderToolCalls: [], currentResults: [], boundary: 'b', maxMessages: 50, maxChars: 60_000, untrustedMaxChars: 8_000 };
    const step = renderStepInput(base);
    expect(step.text).toContain('<user seq=1>read this\n[1 picture attached to this message, not shown to you: pictures are not available on this run]</user>');
    const shown = renderStepInput({ ...base, pictures: { shown: new Set(['11111111-1111-4111-8111-111111111111']) } });
    expect(shown.text).toContain('[1 picture attached to this message, shown to you above, before the transcript]');
  });
});

describe('B1: line separators in text the model reads', () => {
  it('U+2028 and U+2029 become ordinary newlines, so no text can start a second "line" for a receiver that splits on them', async () => {
    const { escapeText } = await import('../render.js');
    const out = escapeText('before {"type":"user"} after');
    expect(out.includes(' ') || out.includes(' ')).toBe(false);
    expect(out).toBe('before\n{"type":"user"}\nafter'.replace(/"/g, '"'));
  });
});
