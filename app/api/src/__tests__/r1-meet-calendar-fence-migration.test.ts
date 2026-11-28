import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const sql = readFileSync(fileURLToPath(new URL('../../../supabase/migrations/0146_r1_meet_calendar_fencing.sql', import.meta.url)), 'utf8');
const code = sql.replace(/--[^\n]*/g, '').replace(/\s+/g, ' ').trim();

describe('0146 calendar fence migration', () => {
  it('is additive, service-role only and reloads the RPC schema', () => {
    expect(code).toContain('add column calendar_sync_owner uuid, add column calendar_sync_until timestamptz');
    expect(code).toContain('security definer set search_path = pg_catalog, screening_v2');
    expect(code).toContain('from public, anon, authenticated;');
    expect(code).toContain('to service_role;');
    expect(code).not.toMatch(/\b(drop|truncate|delete)\b/i);
    expect(code.endsWith("notify pgrst, 'reload schema';")).toBe(true);
  });

  it('locks before checking owner, lease expiry, slot, generation and state before any mutation', () => {
    const lock = code.indexOf('where id = p_booking_id for update;');
    const owner = code.indexOf('b.calendar_sync_owner is distinct from p_owner');
    const generation = code.indexOf('b.move_count is distinct from p_move_count');
    const digest = code.indexOf('set manage_token_digest = p_digest');
    const fail = code.indexOf("r1_meet_transition_booking(b.id, b.status, 'failed', 'invite_undeliverable', p_now)");
    expect(lock).toBeGreaterThan(0); expect(owner).toBeGreaterThan(lock);
    expect(generation).toBeGreaterThan(owner); expect(digest).toBeGreaterThan(generation); expect(fail).toBeGreaterThan(generation);
    expect(code).toContain('b.start_at is distinct from p_start_at');
    expect(code).toContain('b.status is distinct from p_status');
    expect(code).toContain('b.calendar_state is distinct from p_calendar_state');
    expect(code).toContain('b.calendar_sync_until <= p_now');
    expect(code).not.toContain('set updated_at');
  });
});
