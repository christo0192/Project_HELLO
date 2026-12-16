/**
 * Operator CLI for the Ashby partner (marketplace Assessments) API, M042 part A.
 * There is no admin UI yet; an operator with the service-role environment runs this.
 *
 *   npx tsx scripts/ashby-partner-admin.ts <command> [options]
 *
 *   create-connection     --label <text> --service-user <uuid> --actor <uuid> [--daily-cap <1-500>] [--home]
 *   set-products          --connection <uuid> --products <r1|phone|r1,phone|none> --actor <uuid>
 *   create-key            --connection <uuid> --actor <uuid> [--label <text>]
 *   rotate-key            --connection <uuid> --actor <uuid> [--label <text>]
 *   revoke-key            --key-id <id> --actor <uuid>
 *   add-type              --connection <uuid> --name <text> [--description <text>] --actor <uuid>
 *   add-type              --connection <uuid> --product phone [--name <text>] [--description <text>] --actor <uuid>
 *                         (Christy's AI phone screening; the HOME connection only; no role: the agent
 *                         that calls comes from the job and the Ashby stage, never from the type)
 *   add-type              --connection <uuid> --product phone --call-now [--name <text>] [--description <text>] --actor <uuid>
 *                         ("Call now (Christy)", 0214: starting it moves the application's waiting call to
 *                         the front of the queue; listed only with ASHBY_PARTNER_CALL_NOW_ENABLED on)
 *   set-india-attestation --connection <uuid> --attested yes|no --actor <uuid>
 *                         [--confirm-candidates-are-in-india]   (required to set yes)
 *   set-status            --connection <uuid> --status sandbox|active|suspended|revoked --actor <uuid>
 *   set-live-cap          --connection <uuid> --max-live <1-200> --actor <uuid>
 *   list                  [--connection <uuid>]
 *
 * HIKU invitation mail (M042 part B, S2). Addresses are read from STDIN, never from argv (argv is
 * visible in the process list and shell history), and are never printed or audited; only an HMAC is
 * stored for a suppression:
 *   mail-test             --actor <uuid>                (one address on stdin; sends the fixed
 *                                                        template with invented sample values)
 *   resend-invite         --assessment <uuid> --actor <uuid> [--rotate]
 *   mail-status           --assessment <uuid>           (codes and times only)
 *   suppress-email        --actor <uuid>                (address on stdin; stores the HMAC)
 *   unsuppress-email      --actor <uuid>                (address on stdin; current and previous key)
 *   set-company-name      --connection <uuid> --name <text> --actor <uuid>
 *   set-invite-ttl        --connection <uuid> --hours <24-336> --actor <uuid>
 *
 * Who sends the invitation mail (M042 part B, S3b, migration 0211). `hiku` (every connection by
 * default): our sender mails the personal /book link. `ashby` (the HOME connection only): the recruiter
 * sends the plain /book link with Ashby's own email template, so a start needs no HIKU mail switch,
 * provider or HIKU_INVITE_KEY, and Ashby shows "Waiting for the candidate to book". Refused for any
 * other connection: a candidate of another company needs the personal link only our mail carries.
 * It affects LATER starts only; `resend-invite` refuses while either the assessment or its connection
 * is in `ashby` mode:
 *   set-invite-mail       --connection <uuid> --by hiku|ashby --actor <uuid>
 *
 * Status and results back to Ashby (M042 part B, S6). A customer's Ashby API key is read from STDIN,
 * never from argv, never echoed, printed or audited: only its fingerprint (first 8 hex of its sha256)
 * is shown and recorded. It is sealed (AES-256-GCM, ASHBY_PARTNER_SECRET_KEY) before it is stored:
 *   set-ashby-key         --connection <uuid> --actor <uuid>   (the key on stdin)
 *   use-home-ashby-key    --connection <uuid> --actor <uuid>   (home connection only: ASHBY_API_KEY)
 *   pause-updates         --connection <uuid> --actor <uuid>
 *   resume-updates        --connection <uuid> --actor <uuid>
 *   rekey-ashby-keys      --actor <uuid>                       (re-seal under the current sealing key)
 *   update-status         --assessment <uuid>                  (codes and times only)
 *
 * `--actor` is the staff user id the action is recorded under in audit_events
 * (resource_create / resource_update). Every change goes through the existing audit
 * helper (lib/audit.ts recordAudit), and a key is only printed once its audit row exists.
 *
 * A new key is printed ONCE, on stdout, and never again: only its public key id and
 * the SHA-256 of its secret are stored. `rotate-key` adds a second key (at most two
 * may be active); give it to the customer, then `revoke-key` the old one.
 *
 * A new connection starts in `sandbox`, with no products, a daily start cap of 20, at
 * most 5 interviews waiting or running at once (`set-live-cap`: each one holds R1
 * capacity from the one global monthly budget) and NO India attestation, so it can
 * start nothing until the operator says so.
 *
 * Example type name: "AI Sales Mock Call Interview (20 min)".
 *
 * Christy's phone screening (migration 0213): the product `phone` is listed and startable only on the
 * HOME connection with ASHBY_PARTNER_PRODUCTS naming `phone` and ASHBY_PARTNER_UPDATES_ENABLED on.
 * Starting it in Ashby only starts reporting: the Ashby stage move (Hello Christy, or New Lead with cold
 * calling on) is what makes Christy call. `update-status` shows the product, the channel and whether a
 * stop asked for by an Ashby cancel is still pending.
 */

import { pathToFileURL } from 'node:url';
import type { Request } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { randomBytes, randomUUID } from 'node:crypto';
import { mintPartnerApiKey, type MintedPartnerKey } from '../src/integrations/ashby-partner/keys.js';
import { hikuMailProviderReady, loadHikuMailConfig, type HikuMailConfig } from '../src/integrations/ashby-partner/config.js';
import {
  mintPartnerInviteToken,
  normalizeInviteEmail,
  partnerEmailHmac,
  partnerEmailHmacs,
  partnerInviteLink,
} from '../src/integrations/ashby-partner/invite-token.js';
import { HIKU_COMPANY_PATTERN, renderInviteMail } from '../src/integrations/ashby-partner/mail/render.js';
import type { HikuMailPort } from '../src/integrations/ashby-partner/mail/port.js';
import { createHikuMailPort } from '../src/integrations/ashby-partner/mail/worker.js';
import {
  createSupabasePartnerInvitationStore,
  inviteMailByOf,
  type InviteMailBy,
  type MailResendAnswer,
} from '../src/integrations/ashby-partner/store.js';
import { loadAshbyPartnerUpdatesConfig, type AshbyPartnerUpdatesConfig } from '../src/integrations/ashby-partner/config.js';
import { isUsableAshbyKey, resealAshbyKey, sealAshbyKey } from '../src/integrations/ashby-partner/secrets.js';
import { PHONE_VIEW_WORDS } from '../src/integrations/ashby-partner/view-phone.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_ID_RE = /^[a-z2-7]{12}$/;
const STATUSES = ['sandbox', 'active', 'suspended', 'revoked'] as const;
/** The products this build implements (config.ts IMPLEMENTED_PARTNER_PRODUCTS). */
const PRODUCTS = ['r1', 'phone'] as const;
/** The default description of Christy's phone type, as Ashby shows it in the interview plan. */
export const PHONE_TYPE_DESCRIPTION =
  "Reports Christy's AI phone screening for this application. Starting it does not place a call: "
  + 'Christy calls candidates in the Hello Christy stage, and in New Lead when cold calling is on.';
/** 0214: the Call now type's default name and description (N13). */
export const CALL_NOW_TYPE_NAME = 'Call now (Christy)';
export const CALL_NOW_TYPE_DESCRIPTION =
  "Asks Christy to call this candidate as soon as the calling rules allow. It never skips calling hours, "
  + 'consent, do-not-call or the call limits.';
/** One active Call now type per connection (0213's index on (connection_id, call_now)). */
export const CALL_NOW_TYPE_ALREADY_ACTIVE =
  'this connection already has an active Call now type; only one is allowed, so nothing was added';
type ConnectionStatus = (typeof STATUSES)[number];

export interface AdminStore {
  createConnection(input: { label: string; serviceUserId: string; dailyStartCap: number; isHome: boolean }): Promise<string>;
  connectionStatus(connectionId: string): Promise<ConnectionStatus | null>;
  setProducts(connectionId: string, products: string[]): Promise<boolean>;
  insertKey(connectionId: string, key: { keyId: string; secretSha256: string; label: string | null }): Promise<void>;
  revokeKey(keyId: string, now: string): Promise<string | null>;
  revokeAllKeys(connectionId: string, now: string): Promise<number>;
  salesR1RoleId(): Promise<string | null>;
  insertType(input: { connectionId: string; roleId: string; name: string; description: string | null }): Promise<string>;
  /**
   * Christy's phone type (0213): product `phone`, no role. `already_active` when the connection already
   * has an ACTIVE phone type (0213's partial unique index, ruling R-E: one per connection).
   */
  insertPhoneType(input: { connectionId: string; name: string; description: string; callNow?: boolean }):
    Promise<{ status: 'ok'; id: string } | { status: 'already_active' }>;
  /** `partner_connections.is_home`; null when there is no such connection. */
  connectionIsHome(connectionId: string): Promise<boolean | null>;
  setAttestation(connectionId: string, attested: boolean, actor: string, now: string): Promise<boolean>;
  setStatus(connectionId: string, status: ConnectionStatus, now: string): Promise<boolean>;
  setMaxLive(connectionId: string, maxLive: number, now: string): Promise<boolean>;
  list(connectionId: string | null): Promise<Record<string, unknown>>;
}

export type AdminAudit = (
  actor: string,
  command: string,
  event: 'resource.create' | 'resource.update',
  metadata: Record<string, unknown>,
) => Promise<void>;

export interface AdminDeps {
  store: AdminStore;
  audit: AdminAudit;
  out: (line: string) => void;
  err: (line: string) => void;
  now?: () => Date;
  mintKey?: () => MintedPartnerKey;
  /** The HIKU mail commands; absent, they answer "unavailable". */
  mail?: AdminMailDeps;
  /** The Ashby update commands (S6); absent, they answer "unavailable". */
  updates?: AdminUpdateDeps;
}

/** One outbox row as `mail-status` shows it: codes and times only. */
export interface MailStatusRow {
  seq: number;
  purpose: string;
  status: string;
  attempts: number;
  failure_code: string | null;
  delivery_event: string | null;
  provider: string | null;
  created_at: string;
  sent_at: string | null;
}

/** What `set-invite-mail` checks before it writes (0211). */
export interface AdminInviteMailFacts {
  isHome: boolean;
  inviteMailBy: InviteMailBy;
}

export interface AdminMailStore {
  resendInvite(assessmentId: string, actor: string, rotate: boolean, now: string): Promise<MailResendAnswer>;
  /** The connection's home flag and current mode; null when there is no such connection. */
  inviteMailFacts(connectionId: string): Promise<AdminInviteMailFacts | null>;
  /** Sets the mode; `ashby` only on the home connection (the row check refuses it elsewhere too). */
  setInviteMailBy(connectionId: string, by: InviteMailBy, now: string): Promise<boolean>;
  /** The mode an assessment was started in and its connection's current mode; null when unknown. */
  assessmentInviteMail(assessmentId: string): Promise<{ assessment: InviteMailBy; connection: InviteMailBy } | null>;
  mailStatus(assessmentId: string): Promise<{ found: boolean; rows: MailStatusRow[] }>;
  /** Inserts the HMAC (reason operator); false when it was already suppressed. */
  suppress(hmac: string): Promise<boolean>;
  /** Deletes these HMACs; answers how many rows went. */
  unsuppress(hmacs: string[]): Promise<number>;
  setCompanyName(connectionId: string, name: string, now: string): Promise<boolean>;
  setInviteTtl(connectionId: string, hours: number, now: string): Promise<boolean>;
}

export interface AdminMailDeps {
  store: AdminMailStore;
  /** The whole of stdin (one address). */
  readStdin: () => Promise<string>;
  config: () => HikuMailConfig;
  port: (config: HikuMailConfig) => HikuMailPort | null;
  webOrigin: () => string;
}

class UsageError extends Error {}
/** A plain operator message, printed without the usage text (exit 1). Never a database message. */
class OperatorError extends Error {}

/** R-E: the one phone type per connection is enforced by a unique index; its violation is 23505. */
export const PHONE_TYPE_ALREADY_ACTIVE =
  'this connection already has an active phone assessment type; only one is allowed, so nothing was added';

function parseArgs(argv: string[]): { command: string; opts: Map<string, string | true> } {
  const [command = '', ...rest] = argv;
  const opts = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    // Not echoed: a stray value could be an address typed where stdin was meant.
    if (!arg.startsWith('--')) throw new UsageError('unexpected argument (an address goes on stdin, never on the command line)');
    const name = arg.slice(2);
    const next = rest[i + 1];
    if (next === undefined || next.startsWith('--')) opts.set(name, true);
    else {
      opts.set(name, next);
      i += 1;
    }
  }
  return { command, opts };
}

function text(opts: Map<string, string | true>, name: string, max: number, required = true): string | null {
  const value = opts.get(name);
  if (value === undefined && !required) return null;
  if (typeof value !== 'string' || value.trim().length === 0 || value.trim().length > max) {
    throw new UsageError(`--${name} must be 1 to ${max} characters`);
  }
  return value.trim();
}

function uuid(opts: Map<string, string | true>, name: string): string {
  const value = opts.get(name);
  if (typeof value !== 'string' || !UUID_RE.test(value)) throw new UsageError(`--${name} must be a UUID`);
  return value.toLowerCase();
}

const USAGE = [
  'usage: ashby-partner-admin <command> [options]',
  '  create-connection --label <text> --service-user <uuid> --actor <uuid> [--daily-cap <1-500>] [--home]',
  '  set-products --connection <uuid> --products <r1|phone|r1,phone|none> --actor <uuid>',
  '  create-key | rotate-key --connection <uuid> --actor <uuid> [--label <text>]',
  '  revoke-key --key-id <id> --actor <uuid>',
  '  add-type --connection <uuid> --name <text> [--description <text>] --actor <uuid>',
  '  add-type --connection <uuid> --product phone [--name <text>] [--description <text>] --actor <uuid>   (home only)',
  '  add-type --connection <uuid> --product phone --call-now [--name <text>] [--description <text>] --actor <uuid>   (home only)',
  '  set-india-attestation --connection <uuid> --attested yes|no --actor <uuid> [--confirm-candidates-are-in-india]',
  '  set-status --connection <uuid> --status sandbox|active|suspended|revoked --actor <uuid>',
  '  set-live-cap --connection <uuid> --max-live <1-200> --actor <uuid>',
  '  list [--connection <uuid>]',
  '  mail-test --actor <uuid>                       (one address on stdin)',
  '  resend-invite --assessment <uuid> --actor <uuid> [--rotate]',
  '  mail-status --assessment <uuid>',
  '  suppress-email | unsuppress-email --actor <uuid> (one address on stdin)',
  '  set-company-name --connection <uuid> --name <text> --actor <uuid>',
  '  set-invite-ttl --connection <uuid> --hours <24-336> --actor <uuid>',
  '  set-invite-mail --connection <uuid> --by hiku|ashby --actor <uuid>   (ashby: the home connection only)',
  '  set-ashby-key --connection <uuid> --actor <uuid>     (the Ashby key on stdin)',
  '  use-home-ashby-key --connection <uuid> --actor <uuid>',
  '  pause-updates | resume-updates --connection <uuid> --actor <uuid>',
  '  rekey-ashby-keys --actor <uuid>',
  '  update-status --assessment <uuid>',
].join('\n');

/** Runs one command. Returns the process exit code. Never prints a secret except the new key, once. */
export async function runAshbyPartnerAdmin(argv: string[], deps: AdminDeps): Promise<number> {
  const now = deps.now ?? (() => new Date());
  const mint = deps.mintKey ?? (() => mintPartnerApiKey());
  try {
    const { command, opts } = parseArgs(argv);
    switch (command) {
      case 'create-connection': {
        const label = text(opts, 'label', 120)!;
        const serviceUserId = uuid(opts, 'service-user');
        const actor = uuid(opts, 'actor');
        const capRaw = opts.get('daily-cap');
        const dailyStartCap = capRaw === undefined ? 20 : Number(capRaw);
        if (!Number.isInteger(dailyStartCap) || dailyStartCap < 1 || dailyStartCap > 500) throw new UsageError('--daily-cap must be an integer from 1 to 500');
        const id = await deps.store.createConnection({ label, serviceUserId, dailyStartCap, isHome: opts.get('home') === true });
        await deps.audit(actor, command, 'resource.create', { resource: 'partner_connection', connection_id: id, status: 'sandbox', daily_start_cap: dailyStartCap });
        deps.out(`connection ${id} created (status sandbox, no products, India attestation off)`);
        return 0;
      }
      case 'set-products': {
        const connectionId = uuid(opts, 'connection');
        const actor = uuid(opts, 'actor');
        const raw = opts.get('products');
        if (typeof raw !== 'string') throw new UsageError('--products must be r1, phone, r1,phone or none');
        const products = raw === 'none' ? [] : [...new Set(raw.split(',').map((p) => p.trim()).filter(Boolean))];
        if (products.some((p) => !(PRODUCTS as readonly string[]).includes(p))) {
          throw new UsageError('--products: r1, phone, r1,phone or none');
        }
        if (!(await deps.store.setProducts(connectionId, [...new Set(products)]))) throw new UsageError('no such connection');
        await deps.audit(actor, command, 'resource.update', { resource: 'partner_connection', connection_id: connectionId, products: products.join(',') || 'none' });
        deps.out(`connection ${connectionId} products: ${products.join(',') || 'none'}`);
        return 0;
      }
      case 'create-key':
      case 'rotate-key': {
        const connectionId = uuid(opts, 'connection');
        const actor = uuid(opts, 'actor');
        const label = text(opts, 'label', 120, false);
        const status = await deps.store.connectionStatus(connectionId);
        if (!status) throw new UsageError('no such connection');
        if (status === 'revoked') throw new UsageError('the connection is revoked');
        const key = mint();
        await deps.store.insertKey(connectionId, { keyId: key.keyId, secretSha256: key.secretSha256, label });
        try {
          await deps.audit(actor, command, 'resource.create', { resource: 'partner_api_key', connection_id: connectionId, key_id: key.keyId });
        } catch {
          // No audit row, no key: take it back before anyone can see it.
          await deps.store.revokeKey(key.keyId, now().toISOString());
          deps.err('audit failed; the new key was revoked and is not shown');
          return 1;
        }
        deps.out(`key id ${key.keyId} created for connection ${connectionId}`);
        deps.out('API key (shown once, never again; give it to the customer for Ashby):');
        deps.out(key.plaintext);
        if (command === 'rotate-key') deps.out('when Ashby uses the new key, revoke the old one with revoke-key');
        return 0;
      }
      case 'revoke-key': {
        const keyId = opts.get('key-id');
        if (typeof keyId !== 'string' || !KEY_ID_RE.test(keyId)) throw new UsageError('--key-id must be the 12-character public key id');
        const actor = uuid(opts, 'actor');
        const connectionId = await deps.store.revokeKey(keyId, now().toISOString());
        if (!connectionId) throw new UsageError('no such active key');
        await deps.audit(actor, command, 'resource.update', { resource: 'partner_api_key', connection_id: connectionId, key_id: keyId, status: 'revoked' });
        deps.out(`key id ${keyId} revoked`);
        return 0;
      }
      case 'add-type': {
        const connectionId = uuid(opts, 'connection');
        const actor = uuid(opts, 'actor');
        const product = opts.get('product') ?? 'r1';
        if (product !== 'r1' && product !== 'phone') throw new UsageError('--product must be r1 or phone');
        const callNowOpt = opts.get('call-now');
        if (callNowOpt !== undefined && callNowOpt !== true) throw new UsageError('--call-now takes no value');
        const callNow = callNowOpt === true;
        if (callNow && product !== 'phone') throw new UsageError('--call-now needs --product phone');
        if (product === 'phone') {
          const name = text(opts, 'name', 80, false) ?? (callNow ? CALL_NOW_TYPE_NAME : PHONE_VIEW_WORDS.typeName);
          const description = text(opts, 'description', 500, false) ?? (callNow ? CALL_NOW_TYPE_DESCRIPTION : PHONE_TYPE_DESCRIPTION);
          const home = await deps.store.connectionIsHome(connectionId);
          if (home === null) throw new UsageError('no such connection');
          if (!home) throw new UsageError('the phone product is for the home connection only');
          const inserted = await deps.store.insertPhoneType(
            callNow ? { connectionId, name, description, callNow: true } : { connectionId, name, description },
          );
          if (inserted.status === 'already_active') {
            throw new OperatorError(callNow ? CALL_NOW_TYPE_ALREADY_ACTIVE : PHONE_TYPE_ALREADY_ACTIVE);
          }
          const id = inserted.id;
          await deps.audit(actor, command, 'resource.create', {
            resource: 'partner_assessment_type', connection_id: connectionId, type_id: id, product: 'phone',
            ...(callNow ? { call_now: true } : {}),
          });
          deps.out(`assessment type ${id} (${callNow ? 'phone, call now' : 'phone'}) added to connection ${connectionId}`);
          deps.out('Ashby lists it only with ASHBY_PARTNER_PRODUCTS naming phone, the connection products naming phone and ASHBY_PARTNER_UPDATES_ENABLED on');
          if (callNow) deps.out('and, for Call now, ASHBY_PARTNER_CALL_NOW_ENABLED on');
          return 0;
        }
        const name = text(opts, 'name', 80)!;
        const description = text(opts, 'description', 500, false);
        if (!(await deps.store.connectionStatus(connectionId))) throw new UsageError('no such connection');
        const roleId = await deps.store.salesR1RoleId();
        if (!roleId) throw new UsageError('the sales_r1 role is not configured');
        const id = await deps.store.insertType({ connectionId, roleId, name, description });
        await deps.audit(actor, command, 'resource.create', { resource: 'partner_assessment_type', connection_id: connectionId, type_id: id, product: 'r1' });
        deps.out(`assessment type ${id} (r1) added to connection ${connectionId}`);
        return 0;
      }
      case 'set-india-attestation': {
        const connectionId = uuid(opts, 'connection');
        const actor = uuid(opts, 'actor');
        const raw = opts.get('attested');
        if (raw !== 'yes' && raw !== 'no') throw new UsageError('--attested must be yes or no');
        const attested = raw === 'yes';
        if (attested && opts.get('confirm-candidates-are-in-india') !== true) {
          throw new UsageError('setting the India attestation needs the explicit flag --confirm-candidates-are-in-india');
        }
        if (!(await deps.store.setAttestation(connectionId, attested, actor, now().toISOString()))) throw new UsageError('no such connection');
        await deps.audit(actor, command, 'resource.update', {
          resource: 'partner_connection', connection_id: connectionId, india_location_attested: attested, attested_by: actor,
        });
        deps.out(`connection ${connectionId} India attestation: ${attested ? 'on' : 'off'} (recorded under ${actor})`);
        return 0;
      }
      case 'set-status': {
        const connectionId = uuid(opts, 'connection');
        const actor = uuid(opts, 'actor');
        const status = opts.get('status');
        if (typeof status !== 'string' || !(STATUSES as readonly string[]).includes(status)) throw new UsageError('--status must be sandbox, active, suspended or revoked');
        const current = await deps.store.connectionStatus(connectionId);
        if (!current) throw new UsageError('no such connection');
        if (current === 'revoked' && status !== 'revoked') throw new UsageError('a revoked connection stays revoked');
        if (!(await deps.store.setStatus(connectionId, status as ConnectionStatus, now().toISOString()))) throw new UsageError('no such connection');
        const revokedKeys = status === 'revoked' ? await deps.store.revokeAllKeys(connectionId, now().toISOString()) : 0;
        await deps.audit(actor, command, 'resource.update', { resource: 'partner_connection', connection_id: connectionId, status, previous_status: current, keys_revoked: revokedKeys });
        deps.out(`connection ${connectionId} status ${current} -> ${status}${revokedKeys ? ` (${revokedKeys} keys revoked)` : ''}`);
        return 0;
      }
      case 'set-live-cap': {
        const connectionId = uuid(opts, 'connection');
        const actor = uuid(opts, 'actor');
        const maxLive = Number(opts.get('max-live'));
        if (!Number.isInteger(maxLive) || maxLive < 1 || maxLive > 200) throw new UsageError('--max-live must be an integer from 1 to 200');
        if (!(await deps.store.setMaxLive(connectionId, maxLive, now().toISOString()))) throw new UsageError('no such connection');
        await deps.audit(actor, command, 'resource.update', { resource: 'partner_connection', connection_id: connectionId, max_live_assessments: maxLive });
        deps.out(`connection ${connectionId} max live interviews: ${maxLive}`);
        return 0;
      }
      case 'list': {
        const value = opts.get('connection');
        const connectionId = value === undefined ? null : uuid(opts, 'connection');
        deps.out(JSON.stringify(await deps.store.list(connectionId), null, 2));
        return 0;
      }
      case 'mail-test':
      case 'resend-invite':
      case 'mail-status':
      case 'suppress-email':
      case 'unsuppress-email':
      case 'set-company-name':
      case 'set-invite-ttl':
      case 'set-invite-mail':
        if (!deps.mail) throw new UsageError('the mail commands are not available in this run');
        return await runMailCommand(command, opts, deps, deps.mail, now);
      case 'set-ashby-key':
      case 'use-home-ashby-key':
      case 'pause-updates':
      case 'resume-updates':
      case 'rekey-ashby-keys':
      case 'update-status':
        if (!deps.updates) throw new UsageError('the Ashby update commands are not available in this run');
        return await runUpdateCommand(command, opts, deps, deps.updates, now);
      default:
        throw new UsageError(command ? `unknown command: ${command}` : 'no command');
    }
  } catch (error) {
    if (error instanceof UsageError) {
      deps.err(error.message);
      deps.err(USAGE);
      return 2;
    }
    if (error instanceof OperatorError) {
      deps.err(error.message);
      return 1;
    }
    // Never print a database message: it could echo values.
    deps.err('the command failed (database or audit error); nothing secret was printed');
    return 1;
  }
}

// ── HIKU mail commands (M042 part B, S2) ──────────────────────────────────────────

/** One address from stdin, normalised as /book does; never echoed (not even in an error). */
async function stdinAddress(mail: AdminMailDeps): Promise<string> {
  const raw = (await mail.readStdin()).trim();
  if (raw.includes('\n')) throw new UsageError('stdin must hold exactly one address');
  const email = normalizeInviteEmail(raw);
  if (email === null) throw new UsageError('stdin does not hold a usable address');
  return email;
}

/** The invented sample values of `mail-test`: nothing in the mail is real except the recipient. */
export const MAIL_TEST_SAMPLE = Object.freeze({
  company: 'Example Company',
  candidateName: 'Sample Candidate',
  jobName: 'Sample Sales Role',
  email: 'candidate@example.com',
});

async function runMailCommand(
  command: string,
  opts: Map<string, string | true>,
  deps: AdminDeps,
  mail: AdminMailDeps,
  now: () => Date,
): Promise<number> {
  switch (command) {
    case 'mail-test': {
      const actor = uuid(opts, 'actor');
      const config = mail.config();
      const port = hikuMailProviderReady(config) ? mail.port(config) : null;
      if (port === null) throw new UsageError('no mail provider is configured (HIKU_MAIL_PROVIDER, its key and HIKU_MAIL_FROM)');
      const to = await stdinAddress(mail);
      // A token under a throwaway key: the link has the real shape and opens nothing.
      const token = mintPartnerInviteToken(randomUUID(), 1, randomBytes(32));
      const rendered = renderInviteMail({
        ...MAIL_TEST_SAMPLE,
        link: partnerInviteLink(mail.webOrigin(), token),
        deadline: { kind: 'date', expiresAt: new Date(now().getTime() + 7 * 24 * 3600_000).toISOString() },
      });
      if (!rendered.ok) throw new UsageError(`the test mail cannot be rendered (${rendered.field}); check WEB_ORIGIN`);
      const testId = randomUUID();
      let result;
      try {
        result = await port.send({
          idempotencyKey: `hiku-test-${testId}`,
          to,
          subject: rendered.subject,
          html: rendered.html,
          text: rendered.text,
          tags: [{ name: 'purpose', value: 'mail_test' }],
        });
      } catch {
        result = { ok: false as const, code: 'provider_unavailable' as const, retryable: true };
      }
      await deps.audit(actor, command, 'resource.create', {
        resource: 'hiku_mail_test', provider: port.provider, outcome: result.ok ? 'accepted' : result.code,
      });
      if (!result.ok) {
        deps.err(`test mail not accepted: ${result.code}`);
        return 1;
      }
      deps.out(`test mail accepted by ${port.provider} (message id ${result.providerMessageId}); check the inbox`);
      return 0;
    }
    case 'resend-invite': {
      const assessmentId = uuid(opts, 'assessment');
      const actor = uuid(opts, 'actor');
      const rotate = opts.get('rotate') === true;
      // 0211: never queue a HIKU mail for an invitation Ashby's own email carries.
      const modes = await mail.store.assessmentInviteMail(assessmentId);
      if (modes?.assessment === 'ashby') {
        deps.err('resend refused: invite_mail_by_ashby (this invitation was started for Ashby\'s own email; send the /book link again from Ashby)');
        return 1;
      }
      if (modes?.connection === 'ashby') {
        deps.err('resend refused: invite_mail_by_ashby (the connection\'s invitations are sent by Ashby now; send the /book link from Ashby, or set-invite-mail --by hiku first)');
        return 1;
      }
      const answer = await mail.store.resendInvite(assessmentId, actor, rotate, now().toISOString());
      if (answer.status !== 'ok') {
        deps.err(`resend refused: ${answer.status}`);
        return 1;
      }
      await deps.audit(actor, command, 'resource.create', {
        resource: 'partner_mail_outbox', assessment_id: assessmentId, outbox_id: answer.outboxId,
        rotate, invite_generation: answer.inviteGeneration,
      });
      deps.out(`invitation mail queued (outbox ${answer.outboxId}, generation ${answer.inviteGeneration}${rotate ? ', earlier link revoked' : ''})`);
      return 0;
    }
    case 'mail-status': {
      const assessmentId = uuid(opts, 'assessment');
      const { found, rows } = await mail.store.mailStatus(assessmentId);
      if (!found) throw new UsageError('no such assessment');
      deps.out(JSON.stringify({ assessment_id: assessmentId, mails: rows }, null, 2));
      return 0;
    }
    case 'suppress-email': {
      const actor = uuid(opts, 'actor');
      const key = mail.config().inviteKey;
      if (key === null) throw new UsageError('HIKU_INVITE_KEY is not configured');
      const hmac = partnerEmailHmac(await stdinAddress(mail), key);
      if (hmac === null) throw new UsageError('stdin does not hold a usable address');
      const added = await mail.store.suppress(hmac);
      await deps.audit(actor, command, 'resource.create', { resource: 'partner_mail_suppression', hmac_prefix: hmac.slice(0, 8), added });
      deps.out(added ? `address suppressed (hmac ${hmac.slice(0, 8)})` : `address was already suppressed (hmac ${hmac.slice(0, 8)})`);
      return 0;
    }
    case 'unsuppress-email': {
      const actor = uuid(opts, 'actor');
      const config = mail.config();
      if (config.inviteKey === null) throw new UsageError('HIKU_INVITE_KEY is not configured');
      const hmacs = partnerEmailHmacs(await stdinAddress(mail), { current: config.inviteKey, previous: config.inviteKeyPrevious });
      const removed = await mail.store.unsuppress(hmacs);
      await deps.audit(actor, command, 'resource.update', { resource: 'partner_mail_suppression', removed });
      deps.out(`${removed} suppression row(s) removed`);
      return 0;
    }
    case 'set-company-name': {
      const connectionId = uuid(opts, 'connection');
      const actor = uuid(opts, 'actor');
      const name = text(opts, 'name', 80)!;
      if (!HIKU_COMPANY_PATTERN.test(name)) {
        throw new UsageError("--name: letters, digits, spaces and & . , ' ( ) - only, starting with a letter or digit, at most 80");
      }
      if (!(await mail.store.setCompanyName(connectionId, name, now().toISOString()))) throw new UsageError('no such connection');
      await deps.audit(actor, command, 'resource.update', { resource: 'partner_connection', connection_id: connectionId, company_display_name: name });
      deps.out(`connection ${connectionId} company name: ${name}`);
      return 0;
    }
    case 'set-invite-ttl': {
      const connectionId = uuid(opts, 'connection');
      const actor = uuid(opts, 'actor');
      const hours = Number(opts.get('hours'));
      if (!Number.isInteger(hours) || hours < 24 || hours > 336) throw new UsageError('--hours must be an integer from 24 to 336');
      if (!(await mail.store.setInviteTtl(connectionId, hours, now().toISOString()))) throw new UsageError('no such connection');
      await deps.audit(actor, command, 'resource.update', { resource: 'partner_connection', connection_id: connectionId, invite_ttl_hours: hours });
      deps.out(`connection ${connectionId} invitation lifetime: ${hours} hours`);
      return 0;
    }
    case 'set-invite-mail': {
      const connectionId = uuid(opts, 'connection');
      const actor = uuid(opts, 'actor');
      const by = opts.get('by');
      if (by !== 'hiku' && by !== 'ashby') throw new UsageError('--by must be hiku or ashby');
      const facts = await mail.store.inviteMailFacts(connectionId);
      if (!facts) throw new UsageError('no such connection');
      if (by === 'ashby' && !facts.isHome) {
        throw new UsageError(
          '--by ashby is for the home connection only: a candidate of another company needs the personal HIKU link, which only HIKU\'s own mail carries',
        );
      }
      if (!(await mail.store.setInviteMailBy(connectionId, by, now().toISOString()))) throw new UsageError('no such connection');
      await deps.audit(actor, command, 'resource.update', {
        resource: 'partner_connection', connection_id: connectionId, invite_mail_by: by, previous_invite_mail_by: facts.inviteMailBy,
      });
      deps.out(by === 'ashby'
        ? `connection ${connectionId} invitation mail: sent by Ashby (recruiters send the /book link from Ashby; HIKU sends none). Later starts only.`
        : `connection ${connectionId} invitation mail: sent by HIKU (needs ASHBY_PARTNER_MAIL_ENABLED, a provider and HIKU_INVITE_KEY). Later starts only.`);
      return 0;
    }
    default:
      throw new UsageError(`unknown command: ${command}`);
  }
}

// ── Ashby update commands (M042 part B, S6) ───────────────────────────────────────

/** `update-status`: codes and times only (never an address, a name, a key or a ciphertext). */
export interface UpdateStatusRow {
  assessment_id: string;
  state: string;
  cancel_code: string | null;
  ashby_view_code: string | null;
  ashby_sent_at: string | null;
  ashby_failed_at: string | null;
  /** 0213: r1 or phone, book / browser / phone. */
  product?: string;
  channel?: string;
  /** 0213, phone rows: an Ashby cancel's stop of Christy is not done yet (a call was in progress). */
  phone_stop_pending?: boolean;
  phone_stop_requested_at?: string | null;
  connection: { status: string; ashby_key_source: string; ashby_key_status: string; updates_paused: boolean };
}

export interface AdminConnectionKeyFacts {
  status: ConnectionStatus;
  isHome: boolean;
}

export interface AdminUpdateStore {
  connectionKeyFacts(connectionId: string): Promise<AdminConnectionKeyFacts | null>;
  /** Stores a sealed key: source `stored`, status `unset`. */
  storeSealedKey(connectionId: string, sealed: string, fingerprint: string, now: string): Promise<boolean>;
  /** Source `home_env`, no stored key, status `unset` (the home connection only). */
  useHomeKey(connectionId: string, now: string): Promise<boolean>;
  setUpdatesPaused(connectionId: string, paused: boolean, now: string): Promise<boolean>;
  /** Every stored sealed key (connection id and value), at most 1000. */
  listSealedKeys(): Promise<Array<{ connectionId: string; sealed: string }>>;
  /** Replaces a sealed key only while it is still `previous` (optimistic). */
  replaceSealedKey(connectionId: string, previous: string, next: string, now: string): Promise<boolean>;
  updateStatus(assessmentId: string): Promise<UpdateStatusRow | null>;
}

export interface AdminUpdateDeps {
  store: AdminUpdateStore;
  /** The whole of stdin (one Ashby key). */
  readStdin: () => Promise<string>;
  config: () => AshbyPartnerUpdatesConfig;
}

/** One Ashby key from stdin; never echoed (not even in an error). */
async function stdinAshbyKey(updates: AdminUpdateDeps): Promise<string> {
  const raw = (await updates.readStdin()).trim();
  if (raw.includes('\n') || raw.includes('\r')) throw new UsageError('stdin must hold exactly one Ashby key');
  if (!isUsableAshbyKey(raw)) throw new UsageError('stdin does not hold a usable Ashby key (16 to 512 visible characters, no colon)');
  return raw;
}

async function runUpdateCommand(
  command: string,
  opts: Map<string, string | true>,
  deps: AdminDeps,
  updates: AdminUpdateDeps,
  now: () => Date,
): Promise<number> {
  switch (command) {
    case 'set-ashby-key': {
      const connectionId = uuid(opts, 'connection');
      const actor = uuid(opts, 'actor');
      const config = updates.config();
      if (config.secretKey === null) throw new UsageError('ASHBY_PARTNER_SECRET_KEY is not configured (32 random bytes, base64)');
      const facts = await updates.store.connectionKeyFacts(connectionId);
      if (!facts) throw new UsageError('no such connection');
      if (facts.status === 'revoked') throw new UsageError('the connection is revoked');
      const sealed = sealAshbyKey(await stdinAshbyKey(updates), connectionId, config.secretKey);
      if (!sealed.ok) throw new UsageError(`the key cannot be sealed (${sealed.code})`);
      if (!(await updates.store.storeSealedKey(connectionId, sealed.sealed, sealed.fingerprint, now().toISOString()))) {
        throw new UsageError('no such connection');
      }
      await deps.audit(actor, command, 'resource.update', {
        resource: 'partner_connection', connection_id: connectionId, ashby_key_source: 'stored', ashby_key_fingerprint: sealed.fingerprint,
      });
      deps.out(`connection ${connectionId} Ashby key stored (fingerprint ${sealed.fingerprint}); status unset until the first successful update`);
      return 0;
    }
    case 'use-home-ashby-key': {
      const connectionId = uuid(opts, 'connection');
      const actor = uuid(opts, 'actor');
      const facts = await updates.store.connectionKeyFacts(connectionId);
      if (!facts) throw new UsageError('no such connection');
      if (!facts.isHome) throw new UsageError('only the home connection may use the home Ashby key');
      if (!(await updates.store.useHomeKey(connectionId, now().toISOString()))) throw new UsageError('no such home connection');
      await deps.audit(actor, command, 'resource.update', { resource: 'partner_connection', connection_id: connectionId, ashby_key_source: 'home_env' });
      deps.out(`connection ${connectionId} uses the home Ashby key (ASHBY_API_KEY); it follows the Ashby integration's write switches`);
      return 0;
    }
    case 'pause-updates':
    case 'resume-updates': {
      const connectionId = uuid(opts, 'connection');
      const actor = uuid(opts, 'actor');
      const paused = command === 'pause-updates';
      if (!(await updates.store.setUpdatesPaused(connectionId, paused, now().toISOString()))) throw new UsageError('no such connection');
      await deps.audit(actor, command, 'resource.update', { resource: 'partner_connection', connection_id: connectionId, updates_paused: paused });
      deps.out(`connection ${connectionId} updates to Ashby ${paused ? 'paused' : 'resumed'}`);
      return 0;
    }
    case 'rekey-ashby-keys': {
      const actor = uuid(opts, 'actor');
      const config = updates.config();
      if (config.secretKey === null) throw new UsageError('ASHBY_PARTNER_SECRET_KEY is not configured');
      const keys = { current: config.secretKey, previous: config.secretKeyPrevious };
      let resealed = 0;
      let unchanged = 0;
      let failed = 0;
      const nowIso = now().toISOString();
      for (const row of await updates.store.listSealedKeys()) {
        const result = resealAshbyKey(row.sealed, row.connectionId, keys);
        if (!result.ok) {
          failed += 1;
          deps.err(`connection ${row.connectionId}: not re-sealed (${result.code})`);
        } else if (!result.changed) {
          unchanged += 1;
        } else if (await updates.store.replaceSealedKey(row.connectionId, row.sealed, result.sealed, nowIso)) {
          resealed += 1;
        } else {
          failed += 1;
          deps.err(`connection ${row.connectionId}: changed meanwhile, run again`);
        }
      }
      await deps.audit(actor, command, 'resource.update', { resource: 'partner_connection', resealed, unchanged, failed });
      deps.out(`${resealed} re-sealed, ${unchanged} already current, ${failed} failed`);
      return failed > 0 ? 1 : 0;
    }
    case 'update-status': {
      const assessmentId = uuid(opts, 'assessment');
      const row = await updates.store.updateStatus(assessmentId);
      if (!row) throw new UsageError('no such assessment');
      deps.out(JSON.stringify(row, null, 2));
      return 0;
    }
    default:
      throw new UsageError(`unknown command: ${command}`);
  }
}

export function createSupabaseAdminUpdateStore(client: SupabaseClient): AdminUpdateStore {
  const fail = (code: string): never => {
    throw new Error(code);
  };
  const one = (data: unknown): boolean => Array.isArray(data) && data.length === 1;
  return {
    async connectionKeyFacts(connectionId) {
      const { data, error } = await client.from('partner_connections').select('status,is_home').eq('id', connectionId).maybeSingle();
      if (error) fail('read_connection_failed');
      if (!data) return null;
      const row = data as { status: ConnectionStatus; is_home: boolean };
      return { status: row.status, isHome: row.is_home === true };
    },
    async storeSealedKey(connectionId, sealed, fingerprint, now) {
      const { data, error } = await client.from('partner_connections').update({
        ashby_key_source: 'stored', ashby_key_ciphertext: sealed, ashby_key_fingerprint: fingerprint,
        ashby_key_status: 'unset', ashby_key_set_at: now, updated_at: now,
      }).eq('id', connectionId).select('id');
      if (error) fail('store_key_failed');
      return one(data);
    },
    async useHomeKey(connectionId, now) {
      const { data, error } = await client.from('partner_connections').update({
        ashby_key_source: 'home_env', ashby_key_ciphertext: null, ashby_key_fingerprint: null,
        ashby_key_status: 'unset', ashby_key_set_at: now, updated_at: now,
      }).eq('id', connectionId).eq('is_home', true).select('id');
      if (error) fail('use_home_key_failed');
      return one(data);
    },
    async setUpdatesPaused(connectionId, paused, now) {
      const { data, error } = await client.from('partner_connections')
        .update({ updates_paused: paused, updated_at: now }).eq('id', connectionId).select('id');
      if (error) fail('set_updates_paused_failed');
      return one(data);
    },
    async listSealedKeys() {
      const { data, error } = await client.from('partner_connections')
        .select('id,ashby_key_ciphertext').eq('ashby_key_source', 'stored').order('id').limit(1000);
      if (error) fail('list_keys_failed');
      return (Array.isArray(data) ? data as Array<{ id: string; ashby_key_ciphertext: string | null }> : [])
        .filter((r) => typeof r.ashby_key_ciphertext === 'string')
        .map((r) => ({ connectionId: r.id, sealed: r.ashby_key_ciphertext! }));
    },
    async replaceSealedKey(connectionId, previous, next, now) {
      const { data, error } = await client.from('partner_connections')
        .update({ ashby_key_ciphertext: next, updated_at: now })
        .eq('id', connectionId).eq('ashby_key_source', 'stored').eq('ashby_key_ciphertext', previous).select('id');
      if (error) fail('replace_key_failed');
      return one(data);
    },
    async updateStatus(assessmentId) {
      const a = await client.from('partner_assessments')
        .select('id,connection_id,state,cancel_code,ashby_view_code,ashby_sent_at,ashby_failed_at,product,channel,phone_stop_pending,phone_stop_requested_at')
        .eq('id', assessmentId).maybeSingle();
      if (a.error) fail('read_assessment_failed');
      if (!a.data) return null;
      const row = a.data as Record<string, unknown>;
      const c = await client.from('partner_connections')
        .select('status,ashby_key_source,ashby_key_status,updates_paused')
        .eq('id', String(row.connection_id)).maybeSingle();
      if (c.error || !c.data) fail('read_connection_failed');
      const conn = c.data as Record<string, unknown>;
      const s = (v: unknown): string | null => (typeof v === 'string' ? v : null);
      return {
        assessment_id: String(row.id),
        state: String(row.state),
        cancel_code: s(row.cancel_code),
        ashby_view_code: s(row.ashby_view_code),
        ashby_sent_at: s(row.ashby_sent_at),
        ashby_failed_at: s(row.ashby_failed_at),
        product: String(row.product),
        channel: String(row.channel),
        phone_stop_pending: row.phone_stop_pending === true,
        phone_stop_requested_at: s(row.phone_stop_requested_at),
        connection: {
          status: String(conn.status),
          ashby_key_source: String(conn.ashby_key_source),
          ashby_key_status: String(conn.ashby_key_status),
          updates_paused: conn.updates_paused === true,
        },
      };
    },
  };
}

export function createSupabaseAdminMailStore(client: SupabaseClient): AdminMailStore {
  const invitations = createSupabasePartnerInvitationStore(client);
  const fail = (code: string): never => {
    throw new Error(code);
  };
  return {
    resendInvite: (assessmentId, actor, rotate, now) => invitations.resendMail(assessmentId, actor, rotate, now),
    async inviteMailFacts(connectionId) {
      const { data, error } = await client.from('partner_connections').select('is_home,invite_mail_by').eq('id', connectionId).maybeSingle();
      if (error) fail('read_connection_failed');
      if (!data) return null;
      const row = data as { is_home: boolean; invite_mail_by: unknown };
      return { isHome: row.is_home === true, inviteMailBy: inviteMailByOf(row.invite_mail_by) };
    },
    async setInviteMailBy(connectionId, by, now) {
      let q = client.from('partner_connections').update({ invite_mail_by: by, updated_at: now }).eq('id', connectionId);
      if (by === 'ashby') q = q.eq('is_home', true);
      const { data, error } = await q.select('id');
      if (error) fail('set_invite_mail_failed');
      return Array.isArray(data) && data.length === 1;
    },
    async assessmentInviteMail(assessmentId) {
      const a = await client.from('partner_assessments').select('connection_id,invite_mail_by').eq('id', assessmentId).maybeSingle();
      if (a.error) fail('read_assessment_failed');
      if (!a.data) return null;
      const row = a.data as { connection_id: string; invite_mail_by: unknown };
      const c = await client.from('partner_connections').select('invite_mail_by').eq('id', row.connection_id).maybeSingle();
      if (c.error || !c.data) fail('read_connection_failed');
      return {
        assessment: inviteMailByOf(row.invite_mail_by),
        connection: inviteMailByOf((c.data as { invite_mail_by: unknown }).invite_mail_by),
      };
    },
    async mailStatus(assessmentId) {
      const a = await client.from('partner_assessments').select('id').eq('id', assessmentId).maybeSingle();
      if (a.error) fail('read_assessment_failed');
      if (!a.data) return { found: false, rows: [] };
      // Codes and times only: never the address, which lives on the assessment row.
      const { data, error } = await client.from('partner_mail_outbox')
        .select('seq,purpose,status,attempts,failure_code,delivery_event,provider,created_at,sent_at')
        .eq('assessment_id', assessmentId)
        .order('seq', { ascending: true });
      if (error) fail('read_outbox_failed');
      return { found: true, rows: (data ?? []) as MailStatusRow[] };
    },
    async suppress(hmac) {
      const { data, error } = await client.from('partner_mail_suppressions')
        .upsert({ email_hmac: hmac, reason: 'operator' }, { onConflict: 'email_hmac', ignoreDuplicates: true })
        .select('email_hmac');
      if (error) fail('suppress_failed');
      return Array.isArray(data) && data.length === 1;
    },
    async unsuppress(hmacs) {
      if (hmacs.length === 0) return 0;
      const { data, error } = await client.from('partner_mail_suppressions').delete().in('email_hmac', hmacs).select('email_hmac');
      if (error) fail('unsuppress_failed');
      return Array.isArray(data) ? data.length : 0;
    },
    async setCompanyName(connectionId, name, now) {
      const { data, error } = await client.from('partner_connections')
        .update({ company_display_name: name, updated_at: now }).eq('id', connectionId).select('id');
      if (error) fail('set_company_name_failed');
      return Array.isArray(data) && data.length === 1;
    },
    async setInviteTtl(connectionId, hours, now) {
      const { data, error } = await client.from('partner_connections')
        .update({ invite_ttl_hours: hours, updated_at: now }).eq('id', connectionId).select('id');
      if (error) fail('set_invite_ttl_failed');
      return Array.isArray(data) && data.length === 1;
    },
  };
}

async function readAllStdin(what = 'one address'): Promise<string> {
  if (process.stdin.isTTY) {
    // A terminal echoes what is typed: an Ashby key is better piped in.
    process.stderr.write(`type ${what}, then press Enter and Ctrl+D (Ctrl+Z on Windows):\n`);
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin) {
    const b = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
    total += b.length;
    if (total > 4096) throw new UsageError('stdin is too long');
    chunks.push(b);
  }
  return Buffer.concat(chunks).toString('utf8');
}

// ── Supabase adapter (service role) ────────────────────────────────────────────

export function createSupabaseAdminStore(client: SupabaseClient): AdminStore {
  const fail = (code: string): never => {
    throw new Error(code);
  };
  return {
    async createConnection(input) {
      const { data, error } = await client.from('partner_connections').insert({
        label: input.label, service_user_id: input.serviceUserId, daily_start_cap: input.dailyStartCap, is_home: input.isHome,
      }).select('id').single();
      if (error || !data) fail('create_connection_failed');
      return String((data as { id: string }).id);
    },
    async connectionStatus(connectionId) {
      const { data, error } = await client.from('partner_connections').select('status').eq('id', connectionId).maybeSingle();
      if (error) fail('read_connection_failed');
      return data ? ((data as { status: ConnectionStatus }).status) : null;
    },
    async setProducts(connectionId, products) {
      const { data, error } = await client.from('partner_connections')
        .update({ products, updated_at: new Date().toISOString() }).eq('id', connectionId).select('id');
      if (error) fail('set_products_failed');
      return Array.isArray(data) && data.length === 1;
    },
    async insertKey(connectionId, key) {
      const { error } = await client.from('partner_api_keys').insert({
        connection_id: connectionId, key_id: key.keyId, secret_sha256: key.secretSha256, label: key.label,
      });
      if (error) fail('insert_key_failed');
    },
    async revokeKey(keyId, now) {
      const { data, error } = await client.from('partner_api_keys')
        .update({ status: 'revoked', revoked_at: now }).eq('key_id', keyId).eq('status', 'active').select('connection_id');
      if (error) fail('revoke_key_failed');
      return Array.isArray(data) && data.length === 1 ? String((data[0] as { connection_id: string }).connection_id) : null;
    },
    async revokeAllKeys(connectionId, now) {
      const { data, error } = await client.from('partner_api_keys')
        .update({ status: 'revoked', revoked_at: now }).eq('connection_id', connectionId).eq('status', 'active').select('id');
      if (error) fail('revoke_keys_failed');
      return Array.isArray(data) ? data.length : 0;
    },
    async salesR1RoleId() {
      const { data, error } = await client.from('roles').select('id').eq('interview_kind', 'sales_r1').maybeSingle();
      if (error) fail('read_role_failed');
      return data ? String((data as { id: string }).id) : null;
    },
    async insertType(input) {
      const { data, error } = await client.from('partner_assessment_types').insert({
        connection_id: input.connectionId, product: 'r1', role_id: input.roleId, name: input.name, description: input.description,
      }).select('id').single();
      if (error || !data) fail('insert_type_failed');
      return String((data as { id: string }).id);
    },
    async insertPhoneType(input) {
      const { data, error } = await client.from('partner_assessment_types').insert({
        connection_id: input.connectionId, product: 'phone', role_id: null, name: input.name, description: input.description,
        ...(input.callNow === true ? { call_now: true } : {}),
      }).select('id').single();
      // 23505 unique_violation: 0213's one-active-phone-type-per-connection index (R-E), one per
      // (connection, call_now) since 0214.
      if (error && (error as { code?: unknown }).code === '23505') return { status: 'already_active' as const };
      if (error || !data) fail('insert_type_failed');
      return { status: 'ok' as const, id: String((data as { id: string }).id) };
    },
    async connectionIsHome(connectionId) {
      const { data, error } = await client.from('partner_connections').select('is_home').eq('id', connectionId).maybeSingle();
      if (error) fail('read_connection_failed');
      return data ? (data as { is_home: boolean }).is_home === true : null;
    },
    async setAttestation(connectionId, attested, actor, now) {
      const { data, error } = await client.from('partner_connections').update({
        india_location_attested: attested,
        india_location_attested_by: attested ? actor : null,
        india_location_attested_at: attested ? now : null,
        updated_at: now,
      }).eq('id', connectionId).select('id');
      if (error) fail('set_attestation_failed');
      return Array.isArray(data) && data.length === 1;
    },
    async setStatus(connectionId, status, now) {
      const { data, error } = await client.from('partner_connections')
        .update({ status, updated_at: now }).eq('id', connectionId).select('id');
      if (error) fail('set_status_failed');
      return Array.isArray(data) && data.length === 1;
    },
    async setMaxLive(connectionId, maxLive, now) {
      const { data, error } = await client.from('partner_connections')
        .update({ max_live_assessments: maxLive, updated_at: now }).eq('id', connectionId).select('id');
      if (error) fail('set_live_cap_failed');
      return Array.isArray(data) && data.length === 1;
    },
    async list(connectionId) {
      let connections = client.from('partner_connections')
        .select('id,label,status,is_home,products,invite_mail_by,daily_start_cap,max_live_assessments,india_location_attested,india_location_attested_at,created_at');
      // Never the secret digest.
      let keys = client.from('partner_api_keys').select('connection_id,key_id,status,label,created_at,last_used_at,revoked_at');
      let types = client.from('partner_assessment_types').select('connection_id,id,product,name,active,created_at');
      if (connectionId) {
        connections = connections.eq('id', connectionId);
        keys = keys.eq('connection_id', connectionId);
        types = types.eq('connection_id', connectionId);
      }
      const [c, k, t] = await Promise.all([connections, keys, types]);
      if (c.error || k.error || t.error) fail('list_failed');
      return { connections: c.data ?? [], keys: k.data ?? [], types: t.data ?? [] };
    },
  };
}

/** The existing audit helper, with the CLI standing in for a request. */
export async function createDbAdminAudit(client: SupabaseClient): Promise<AdminAudit> {
  const { createDbAuditSink, recordAudit, setAuditSink } = await import('../src/lib/audit.js');
  setAuditSink(createDbAuditSink(client));
  return async (actor, command, event, metadata) => {
    const req = {
      method: 'POST',
      baseUrl: '',
      path: `/api/integrations/ashby-partner/admin/${command}`,
      authUser: { id: actor, appRole: 'admin' },
      ip: undefined,
      socket: {},
    } as unknown as Request;
    await recordAudit(req, event, 200, { metadata, failClosed: true });
  };
}

async function main(): Promise<void> {
  const { supabase } = await import('../src/lib/supabase.js');
  const client = supabase as unknown as SupabaseClient;
  const code = await runAshbyPartnerAdmin(process.argv.slice(2), {
    store: createSupabaseAdminStore(client),
    audit: await createDbAdminAudit(client),
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    mail: {
      store: createSupabaseAdminMailStore(client),
      readStdin: readAllStdin,
      config: () => loadHikuMailConfig(process.env),
      port: createHikuMailPort,
      webOrigin: () => process.env.WEB_ORIGIN ?? 'http://localhost:5173',
    },
    updates: {
      store: createSupabaseAdminUpdateStore(client),
      readStdin: () => readAllStdin('the Ashby API key (better: pipe it in)'),
      config: () => loadAshbyPartnerUpdatesConfig(process.env),
    },
  });
  process.exit(code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
