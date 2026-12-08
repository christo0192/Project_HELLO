/**
 * ashby-partner/store.ts — the database port of the partner API, and its Supabase adapter.
 *
 * TENANT SCOPING. Every read or write of a partner table takes the connection id
 * the authenticated key resolved to and filters by it; there is no method that
 * reaches a partner row by id alone. The only unscoped reads are the key lookup
 * (by its public key id, which is how the connection is found) and the R1 round
 * read/transition, whose round id comes from a partner_assessments row that was
 * itself read scoped to the connection.
 *
 * Errors are re-thrown as one fixed message per method: no PostgREST text, value
 * or id ever leaves this file.
 */

import type { SupabaseClient } from '@supabase/supabase-js';
import type { PartnerEndpoint } from './errors.js';

export type PartnerConnectionStatus = 'sandbox' | 'active' | 'suspended' | 'revoked';

export interface PartnerAuthRecord {
  keyRowId: string;
  keyId: string;
  secretSha256: string;
  keyStatus: string;
  connection: {
    id: string;
    status: string;
    products: readonly string[];
  };
}

export interface PartnerTypeRow {
  id: string;
  name: string;
  description: string | null;
  product: string;
  active: boolean;
}

export interface PartnerAssessmentRow {
  id: string;
  state: string;
  product: string;
  interviewRoundId: string | null;
}

export interface PartnerRoundRow {
  id: string;
  status: string;
  version: number;
}

export interface StartR1Args {
  connectionId: string;
  assessmentTypeId: string;
  applicationId: string;
  candidateExternalId: string;
  jobId: string;
  jobName: string;
  requestDigest: string;
  candidateName: string;
  candidateEmail: string;
  linkTokenDigest: string;
  expiresAt: string;
  r1Enabled: boolean;
  now: string;
}

export interface PartnerRequestLogEntry {
  connectionId: string | null;
  endpoint: PartnerEndpoint;
  outcome: string;
  httpStatus: number;
  ipHash: string | null;
  at: string;
}

export interface PartnerStore {
  /** The key and its connection, by the PUBLIC key id. Null when unknown. */
  findKey(keyId: string): Promise<PartnerAuthRecord | null>;
  /** last_used_at = now unless it is already newer than `staleBefore`. */
  touchKey(keyRowId: string, now: string, staleBefore: string): Promise<void>;
  listActiveTypes(connectionId: string): Promise<PartnerTypeRow[]>;
  findType(connectionId: string, typeId: string): Promise<PartnerTypeRow | null>;
  /** `partner_start_r1_assessment` (0165); its jsonb answer. */
  startR1(args: StartR1Args): Promise<Record<string, unknown>>;
  findAssessment(connectionId: string, assessmentId: string): Promise<PartnerAssessmentRow | null>;
  readRound(roundId: string): Promise<PartnerRoundRow | null>;
  /** `r1_transition_round(round, 'cancel', version, null, null)`, as routes/r1.ts calls it; its status. */
  cancelRound(roundId: string, expectedVersion: number): Promise<string>;
  /** Moves a starting/active assessment to a final state. False when it was not live. */
  settleAssessment(
    connectionId: string,
    assessmentId: string,
    state: 'completed' | 'cancelled' | 'failed',
    cancelCode: string | null,
    now: string,
  ): Promise<boolean>;
  logRequest(entry: PartnerRequestLogEntry): Promise<void>;
}

type Row = Record<string, unknown>;

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

export function createSupabasePartnerStore(client: SupabaseClient): PartnerStore {
  return {
    async findKey(keyId) {
      const { data, error } = await client
        .from('partner_api_keys')
        .select('id,key_id,secret_sha256,status,connection:partner_connections(id,status,products)')
        .eq('key_id', keyId)
        .maybeSingle();
      if (error) throw new Error('ashby_partner_key_read_error');
      if (!data) return null;
      const row = data as Row;
      const conn = (Array.isArray(row.connection) ? row.connection[0] : row.connection) as Row | null | undefined;
      if (!conn) return null;
      return {
        keyRowId: String(row.id),
        keyId: String(row.key_id),
        secretSha256: String(row.secret_sha256),
        keyStatus: String(row.status),
        connection: {
          id: String(conn.id),
          status: String(conn.status),
          products: Array.isArray(conn.products) ? conn.products.map(String) : [],
        },
      };
    },

    async touchKey(keyRowId, now, staleBefore) {
      const { error } = await client
        .from('partner_api_keys')
        .update({ last_used_at: now })
        .eq('id', keyRowId)
        .or(`last_used_at.is.null,last_used_at.lt."${staleBefore}"`);
      if (error) throw new Error('ashby_partner_key_touch_error');
    },

    async listActiveTypes(connectionId) {
      const { data, error } = await client
        .from('partner_assessment_types')
        .select('id,name,description,product,active')
        .eq('connection_id', connectionId)
        .eq('active', true)
        .order('created_at', { ascending: true })
        .limit(100);
      if (error) throw new Error('ashby_partner_types_read_error');
      return (Array.isArray(data) ? (data as Row[]) : []).map(mapType);
    },

    async findType(connectionId, typeId) {
      const { data, error } = await client
        .from('partner_assessment_types')
        .select('id,name,description,product,active')
        .eq('connection_id', connectionId)
        .eq('id', typeId)
        .maybeSingle();
      if (error) throw new Error('ashby_partner_type_read_error');
      return data ? mapType(data as Row) : null;
    },

    async startR1(a) {
      const { data, error } = await client.rpc('partner_start_r1_assessment', {
        p_connection_id: a.connectionId,
        p_assessment_type_id: a.assessmentTypeId,
        p_external_application_id: a.applicationId,
        p_external_candidate_id: a.candidateExternalId,
        p_external_job_id: a.jobId,
        p_job_name: a.jobName,
        p_request_digest: a.requestDigest,
        p_candidate_name: a.candidateName,
        p_candidate_email: a.candidateEmail,
        p_link_token_digest: a.linkTokenDigest,
        p_expires_at: a.expiresAt,
        p_r1_enabled: a.r1Enabled,
        p_now: a.now,
      });
      if (error) throw new Error('ashby_partner_start_rpc_error');
      return data && typeof data === 'object' ? (data as Record<string, unknown>) : {};
    },

    async findAssessment(connectionId, assessmentId) {
      const { data, error } = await client
        .from('partner_assessments')
        .select('id,state,product,interview_round_id')
        .eq('connection_id', connectionId)
        .eq('id', assessmentId)
        .maybeSingle();
      if (error) throw new Error('ashby_partner_assessment_read_error');
      if (!data) return null;
      const row = data as Row;
      return {
        id: String(row.id),
        state: String(row.state),
        product: String(row.product),
        interviewRoundId: str(row.interview_round_id),
      };
    },

    async readRound(roundId) {
      const { data, error } = await client
        .from('interview_rounds')
        .select('id,status,version')
        .eq('id', roundId)
        .maybeSingle();
      if (error) throw new Error('ashby_partner_round_read_error');
      if (!data) return null;
      const row = data as Row;
      return { id: String(row.id), status: String(row.status), version: Number(row.version) };
    },

    async cancelRound(roundId, expectedVersion) {
      const { data, error } = await client.rpc('r1_transition_round', {
        p_round_id: roundId,
        p_action: 'cancel',
        p_expected_version: expectedVersion,
        p_link_token_digest: null,
        p_expires_at: null,
      });
      if (error) throw new Error('ashby_partner_round_cancel_error');
      const status = (data as Row | null)?.status;
      return typeof status === 'string' ? status : 'unknown';
    },

    async settleAssessment(connectionId, assessmentId, state, cancelCode, now) {
      const { data, error } = await client
        .from('partner_assessments')
        .update({ state, cancel_code: cancelCode, updated_at: now })
        .eq('connection_id', connectionId)
        .eq('id', assessmentId)
        .in('state', ['starting', 'active'])
        .select('id');
      if (error) throw new Error('ashby_partner_assessment_write_error');
      return Array.isArray(data) && data.length === 1;
    },

    async logRequest(e) {
      const { error } = await client.from('partner_request_log').insert({
        connection_id: e.connectionId,
        endpoint: e.endpoint,
        outcome: e.outcome,
        http_status: e.httpStatus,
        ip_hash: e.ipHash,
        at: e.at,
      });
      if (error) throw new Error('ashby_partner_request_log_error');
    },
  };
}

function mapType(row: Row): PartnerTypeRow {
  return {
    id: String(row.id),
    name: String(row.name),
    description: str(row.description),
    product: String(row.product),
    active: row.active === true,
  };
}
