/**
 * Operator CLI for the Ashby partner (marketplace Assessments) API, M042 part A.
 * There is no admin UI yet; an operator with the service-role environment runs this.
 *
 *   npx tsx scripts/ashby-partner-admin.ts <command> [options]
 *
 *   create-connection     --label <text> --service-user <uuid> --actor <uuid> [--daily-cap <1-500>] [--home]
 *   set-products          --connection <uuid> --products <r1|none> --actor <uuid>
 *   create-key            --connection <uuid> --actor <uuid> [--label <text>]
 *   rotate-key            --connection <uuid> --actor <uuid> [--label <text>]
 *   revoke-key            --key-id <id> --actor <uuid>
 *   add-type              --connection <uuid> --name <text> [--description <text>] --actor <uuid>
 *   set-india-attestation --connection <uuid> --attested yes|no --actor <uuid>
 *                         [--confirm-candidates-are-in-india]   (required to set yes)
 *   set-status            --connection <uuid> --status sandbox|active|suspended|revoked --actor <uuid>
 *   set-live-cap          --connection <uuid> --max-live <1-200> --actor <uuid>
 *   list                  [--connection <uuid>]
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
 */

import { pathToFileURL } from 'node:url';
import type { Request } from 'express';
import type { SupabaseClient } from '@supabase/supabase-js';
import { mintPartnerApiKey, type MintedPartnerKey } from '../src/integrations/ashby-partner/keys.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const KEY_ID_RE = /^[a-z2-7]{12}$/;
const STATUSES = ['sandbox', 'active', 'suspended', 'revoked'] as const;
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
}

class UsageError extends Error {}

function parseArgs(argv: string[]): { command: string; opts: Map<string, string | true> } {
  const [command = '', ...rest] = argv;
  const opts = new Map<string, string | true>();
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (!arg.startsWith('--')) throw new UsageError(`unexpected argument: ${arg}`);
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
  '  set-products --connection <uuid> --products <r1|none> --actor <uuid>',
  '  create-key | rotate-key --connection <uuid> --actor <uuid> [--label <text>]',
  '  revoke-key --key-id <id> --actor <uuid>',
  '  add-type --connection <uuid> --name <text> [--description <text>] --actor <uuid>',
  '  set-india-attestation --connection <uuid> --attested yes|no --actor <uuid> [--confirm-candidates-are-in-india]',
  '  set-status --connection <uuid> --status sandbox|active|suspended|revoked --actor <uuid>',
  '  set-live-cap --connection <uuid> --max-live <1-200> --actor <uuid>',
  '  list [--connection <uuid>]',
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
        if (typeof raw !== 'string') throw new UsageError('--products must be r1 or none');
        const products = raw === 'none' ? [] : raw.split(',').map((p) => p.trim()).filter(Boolean);
        if (products.some((p) => p !== 'r1')) throw new UsageError('--products: only r1 exists in this build (or none)');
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
      default:
        throw new UsageError(command ? `unknown command: ${command}` : 'no command');
    }
  } catch (error) {
    if (error instanceof UsageError) {
      deps.err(error.message);
      deps.err(USAGE);
      return 2;
    }
    // Never print a database message: it could echo values.
    deps.err('the command failed (database or audit error); nothing secret was printed');
    return 1;
  }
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
        .select('id,label,status,is_home,products,daily_start_cap,max_live_assessments,india_location_attested,india_location_attested_at,created_at');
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
  });
  process.exit(code);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  void main();
}
