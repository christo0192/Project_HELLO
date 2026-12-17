/**
 * M052 fix round: the prompt changes that come with F1 and F14, pinned. wa-lexy-3 and wa-chat-5.
 * - F1: money only from an approved answer, never the job description (both bots).
 * - F14 book-12: invite not received -> the spam or junk fact, not the no-detail line.
 * - F14 book-17 / con-08: after send_link the link follows as a link: "the link below", never a button.
 * - F14 gen-02: a question about the job is answered, never taken as a yes.
 * Both system prompts stay within the runner's 4,000 characters, Christy's with the answers rule too.
 */
import { describe, expect, it } from 'vitest';
import { CHAT_PROMPT_VERSION, CHAT_SYSTEM_PROMPT, chatSystemPromptFor } from '../integrations/whatsapp/chat.js';
import { LEXY_PROMPT_VERSION, LEXY_SYSTEM_PROMPT } from '../integrations/whatsapp/lexy-chat.js';

describe('wa-lexy-3', () => {
  it('is the new version and stays under 4,000 characters', () => {
    expect(LEXY_PROMPT_VERSION).toBe('wa-lexy-7');
    expect(LEXY_SYSTEM_PROMPT.length).toBeLessThanOrEqual(4000);
  });
  it('money only from approved answers, never from the job', () => {
    expect(LEXY_SYSTEM_PROMPT).toMatch(/Money[^\n]*only as written in "approved_answers"[^\n]*never from "job"/);
  });
  it('an invite that did not arrive gets the spam or junk fact', () => {
    expect(LEXY_SYSTEM_PROMPT).toMatch(/did not arrive[^\n]*spam or junk/);
  });
  it('the link that follows send_link is called "the link below", never a button', () => {
    expect(LEXY_SYSTEM_PROMPT).toMatch(/"the link below", never a button/);
  });
});

describe('wa-chat-5', () => {
  it('is the new version and stays under 4,000 characters, with the answers rule too', () => {
    expect(CHAT_PROMPT_VERSION).toBe('wa-chat-7');
    expect(CHAT_SYSTEM_PROMPT.length).toBeLessThanOrEqual(4000);
    expect(chatSystemPromptFor(true).length).toBeLessThanOrEqual(4000);
  });
  it('a question about the job is answered, never taken as yes', () => {
    expect(CHAT_SYSTEM_PROMPT).toMatch(/question[^\n]*is not a yes/i);
  });
  it('money never comes from the job description', () => {
    expect(CHAT_SYSTEM_PROMPT).toMatch(/Never talk about salary, pay, CTC, money/);
  });
});
