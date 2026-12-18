/**
 * Operator CLI for WhatsApp: Christy's message before her calls (M050, migration 0216) and Lexy's
 * interview invites (M052, migration 0222). An operator with the service-role environment runs this;
 * the HIKU WhatsApp page (/whatsapp) offers the same switches to admins.
 *
 *   npx tsx scripts/whatsapp-admin.ts status
 *       The switches, the pause, whether the sender is running, whether the cold rule is in force
 *       (cold_rule_in_force), today's message counts by kind and status, today's first messages not
 *       sent by code (skipped_today), and how many threads wait for the team. Codes and counts only.
 *   npx tsx scripts/whatsapp-admin.ts switch --switch warm|cold|tests|pause --on yes|no --actor <uuid>
 *       warm   the Hello Christy notice before the call
 *       cold   the New Lead question; Christy then calls only candidates who said yes
 *       tests  the cold question only for applications with an active 0208 cold test pass
 *       pause  stops first messages only; STOP, replies and the webhook keep working
 *       cold and tests are refused unless the sender has beaten in the last 5 minutes (set
 *       WHATSAPP_ENABLED, the token and the number id, and PHONE_DUE_READ_MODE=dialable first).
 *   npx tsx scripts/whatsapp-admin.ts switch --switch cold_rule --on no --actor <uuid>
 *       Ends the cold rule (the New Lead promise "Christy calls only if you tap Yes") for every New
 *       Lead application with no WhatsApp thread, so they are called as before WhatsApp. Applications
 *       that were asked keep their answers. Allowed only while cold and tests are off; `--on yes` is
 *       refused (switching cold or tests on starts the rule again).
 *       Every change is recorded in whatsapp_control_events with the actor.
 *   npx tsx scripts/whatsapp-admin.ts switch --switch lexy_manual|lexy_auto --on yes|no --actor <uuid>
 *       lexy_manual  staff may invite a candidate to Lexy's interview from HIKU (candidate page,
 *                    WhatsApp page)
 *       lexy_auto    an application that ENTERS an R1 stage after this moment gets Lexy's invite by
 *                    itself; people already in R1 are never invited by it. Turning it on again resumes
 *                    after a burst hold and moves that baseline to now.
 *       Both are off at release. Invites still need WHATSAPP_ENABLED, the token and the number id, and
 *       the public booking page (/book) on.
 *   `status` also prints Lexy's switches and today's counts (whatsapp_overview_v2) once 0222 is applied.
 *
 * Nothing here sends a message or prints a number, a name or a message.
 */
import { pathToFileURL } from 'node:url';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { WhatsappStaffStore, WhatsappStore } from '../src/integrations/whatsapp/store.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SWITCHES = ['warm', 'cold', 'tests', 'pause', 'cold_rule', 'lexy_manual', 'lexy_auto'] as const;
const LEXY_SWITCHES: readonly string[] = ['lexy_manual', 'lexy_auto'];
const USAGE = 'usage: switch --switch warm|cold|tests|pause|lexy_manual|lexy_auto --on yes|no --actor <uuid> | switch --switch cold_rule --on no --actor <uuid>';

function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(`--${name}`);
  return i >= 0 ? args[i + 1] : undefined;
}

export async function runWhatsappAdmin(
  args: string[],
  deps: {
    store: WhatsappStore;
    /** M052: Lexy's switches and the both-bots overview. Absent: Christy's commands only. */
    staff?: WhatsappStaffStore;
    out: (line: string) => void;
    err: (line: string) => void;
    clock?: () => Date;
  },
): Promise<number> {
  const clock = deps.clock ?? (() => new Date());
  const [command, ...rest] = args;
  if (command === 'status') {
    const o = await deps.store.overview(clock().toISOString());
    if (o.status !== 'ok') {
      deps.err(`status failed: ${String(o.status)}`);
      return 1;
    }
    deps.out(JSON.stringify(o, null, 2));
    if (deps.staff) {
      const v2 = await deps.staff.overview(clock().toISOString());
      // Before 0222 is applied this read does not exist yet: say so as a code.
      deps.out(v2.status === 'ok' ? JSON.stringify(v2, null, 2) : `lexy status: ${String(v2.status)}`);
    }
    return 0;
  }
  if (command === 'switch') {
    const sw = flag(rest, 'switch');
    const on = flag(rest, 'on');
    const actor = flag(rest, 'actor');
    if (!SWITCHES.includes(sw as (typeof SWITCHES)[number]) || (on !== 'yes' && on !== 'no') || !actor || !UUID.test(actor)) {
      deps.err(USAGE);
      return 2;
    }
    if (sw === 'cold_rule' && on !== 'no') {
      deps.err('cold_rule can only be ended (--on no); switch cold or tests on to start the rule again');
      return 2;
    }
    const o = await deps.store.overview(clock().toISOString());
    if (o.status !== 'ok' || typeof o.version !== 'number') {
      deps.err(`switch failed: ${String(o.status)}`);
      return 1;
    }
    const lexy = LEXY_SWITCHES.includes(sw!);
    if (lexy && !deps.staff) {
      deps.err('lexy switches need the staff store');
      return 1;
    }
    // Both switch families compare-and-set on the same whatsapp_control.version.
    const r = lexy
      ? await deps.staff!.setLexySwitch(sw!, on === 'yes', o.version, actor.toLowerCase(), clock().toISOString())
      : await deps.store.setSwitch(sw!, on === 'yes', o.version, actor.toLowerCase(), clock().toISOString());
    if (r.status !== 'ok') {
      deps.err(`switch refused: ${String(r.status)}`);
      return 1;
    }
    deps.out(
      sw === 'cold_rule'
        ? `cold rule ended for applications with no thread (version ${String(r.version)})`
        : `${sw} ${on === 'yes' ? 'on' : 'off'} (version ${String(r.version)})`,
    );
    return 0;
  }
  deps.err(`commands: status | ${USAGE.replace('usage: ', '')}`);
  return 2;
}

async function main(): Promise<void> {
  const { supabase } = await import('../src/lib/supabase.js');
  const { createSupabaseWhatsappStaffStore, createSupabaseWhatsappStore } = await import('../src/integrations/whatsapp/store.js');
  const code = await runWhatsappAdmin(process.argv.slice(2), {
    store: createSupabaseWhatsappStore(supabase as unknown as SupabaseClient),
    staff: createSupabaseWhatsappStaffStore(supabase as unknown as SupabaseClient),
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
  });
  process.exit(code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
