import { describe, expect, it } from 'vitest';
import { CHAT_NAME_MAX, chatNameProblem } from '../chat-name';
import { HIKU_COPY } from '../copy';

describe('chatNameProblem', () => {
  it('accepts 1 to 80 characters after trimming, counting whole characters', () => {
    expect(chatNameProblem('Q1 plan')).toBeNull();
    expect(chatNameProblem('  ok  ')).toBeNull();
    expect(chatNameProblem('x'.repeat(CHAT_NAME_MAX))).toBeNull();
    expect(chatNameProblem('\u{1F600}'.repeat(CHAT_NAME_MAX))).toBeNull();
  });

  it('says why a name cannot be saved', () => {
    expect(chatNameProblem('')).toBe(HIKU_COPY.renameEmpty);
    expect(chatNameProblem(' \n\t ')).toBe(HIKU_COPY.renameEmpty);
    expect(chatNameProblem('x'.repeat(CHAT_NAME_MAX + 1))).toBe(HIKU_COPY.renameTooLong);
  });
});
