import { describe, expect, it } from 'vitest';
import { deliveryLabel, laneLabel, parseWhatsappThreads, stateLabel } from './whatsapp';

const AT = '2026-12-16T10:00:00.000Z';

describe('parseWhatsappThreads (W15 body, parsed closed)', () => {
  it('keeps a well-formed thread and orders messages oldest first', () => {
    const out = parseWhatsappThreads({
      threads: [{
        id: 't', job_title: '  Made Up Role ', lane: 'cold', state: 'yes', needs_team: true,
        messages: [
          { id: 'b', at: '2026-12-16T10:05:00.000Z', from: 'candidate', kind: 'text', text: 'later', status: null },
          { id: 'a', at: AT, from: 'christy', kind: 'template', text: 'first', status: 'read' },
        ],
      }],
    });
    expect(out).toEqual([{
      id: 't', job_title: 'Made Up Role', lane: 'cold', state: 'yes', needs_team: true,
      messages: [
        { id: 'a', at: AT, from: 'christy', kind: 'template', text: 'first', status: 'read' },
        { id: 'b', at: '2026-12-16T10:05:00.000Z', from: 'candidate', kind: 'text', text: 'later', status: null },
      ],
    }]);
  });

  it('anything that does not fit is dropped or made safe, never shown raw', () => {
    const out = parseWhatsappThreads({
      threads: [
        null,
        { id: 'x', lane: 'hot', messages: [] },
        { id: '', lane: 'warm', messages: [] },
        {
          id: 'ok', lane: 'warm', state: 'DROP TABLE', needs_team: 'yes', job_title: 42,
          messages: [
            { id: 'm1', at: 'not a date', from: 'christy', text: 'x' },
            { id: 'm2', at: AT, from: 'someone', text: 'x' },
            { id: 'm3', at: AT, from: 'candidate', kind: 'sticker', text: 7, status: '<b>' },
          ],
        },
      ],
    });
    expect(out).toEqual([{
      id: 'ok', job_title: '', lane: 'warm', state: 'unknown', needs_team: false,
      messages: [{ id: 'm3', at: AT, from: 'candidate', kind: 'text', text: '', status: null }],
    }]);
  });

  it('a body without threads is an empty list', () => {
    for (const body of [null, undefined, 'x', 1, {}, { threads: 'x' }, []]) expect(parseWhatsappThreads(body)).toEqual([]);
  });

  it('cuts very long text to 4,096 characters', () => {
    const out = parseWhatsappThreads({ threads: [{ id: 't', lane: 'cold', messages: [{ id: 'm', at: AT, from: 'candidate', text: 'y'.repeat(9000) }] }] });
    expect(out[0].messages[0].text).toHaveLength(4096);
  });
});

describe('labels', () => {
  it('lanes use the pipeline names', () => {
    expect(laneLabel('warm')).toBe('Hello Christy');
    expect(laneLabel('cold')).toBe('New Lead');
  });

  it('every state code of design section 6 plus not_asked has a label; unknown codes are not printed', () => {
    for (const code of ['notice_sent', 'notice_failed', 'deferred', 'opted_out', 'asked', 'yes', 'no', 'no_reply', 'undeliverable', 'late_yes', 'not_asked']) {
      expect(stateLabel(code).label).not.toBe('Status not known');
    }
    expect(stateLabel('made_up_code').label).toBe('Status not known');
  });

  it('no label uses a long dash or the banned word', () => {
    const banned = new RegExp(`${String.fromCharCode(0x2013)}|${String.fromCharCode(0x2014)}|${['role', 'play'].join('-?')}`, 'i');
    const codes = ['notice_sent', 'notice_failed', 'deferred', 'opted_out', 'asked', 'yes', 'no', 'no_reply', 'undeliverable', 'late_yes', 'not_asked', 'x'];
    for (const c of codes) expect(stateLabel(c).label).not.toMatch(banned);
  });

  it('delivery', () => {
    expect(deliveryLabel('read')).toBe('Read');
    expect(deliveryLabel('failed')).toBe('Not delivered');
    expect(deliveryLabel(null)).toBeNull();
    expect(deliveryLabel('unknown')).toBeNull();
  });
});
