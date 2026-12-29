#!/usr/bin/env node

/**
 * migrate-rollback.test.mjs — TST-15 migration rollback / compatibility gate
 *
 * Phase 6 lane L4. Deterministic, offline, zero-dependency verifier that is
 * the static half of the TST-15 gate. It does NOT invent reverse-SQL
 * down-migration files: the repository strategy is FORWARD-ONLY (see
 * docs/runbooks/supabase-migration-strategy.md and mig-rollback-window.md),
 * so no per-migration down files exist for 0001–0013 and none are fabricated.
 *
 * What this verifier proves (and how it relates to "rollback"):
 *  1. CONTRACT CONTINUITY — every migration only touches entities that exist
 *     in the accumulated schema contract (tables, columns, constraints,
 *     indexes, triggers, policies, enums, functions). A migration that
 *     references an unknown entity is a broken roll-forward and would make
 *     the whole migration chain unreplayable from clean state.
 *  2. DESTRUCTIVE-CHANGE DETECTION — DDL that destroys data or permanently
 *     narrows the schema (DROP TABLE / DROP COLUMN / ALTER COLUMN TYPE /
 *     DROP CONSTRAINT / DROP INDEX / ALTER TYPE ... DROP VALUE / TRUNCATE /
 *     DROP SCHEMA / DROP NOT NULL) is flagged because the forward-only
 *     repository has no reverse SQL to undo it. Sanctioned, replaceable,
 *     guarded drops (DROP POLICY IF EXISTS / DROP TRIGGER IF EXISTS /
 *     DROP FUNCTION IF EXISTS — the documented hardening pattern in 0004,
 *     0005, 0006, 0007, 0011, 0012) are allowed and tracked.
 *  3. IDEMPOTENT RE-APPLY — guarded creation (IF NOT EXISTS / ON CONFLICT)
 *     and additive-only DDL keep the migration set deterministically
 *     re-applicable. The DYNAMIC half of the gate (clean reset, roll-forward,
 *     restore rehearsal, drift-free re-apply) runs in
 *     scripts/supabase-test.sh against the ephemeral local Supabase stack.
 *
 * Rollback verification is therefore explicitly DISTINCT from unsupported
 * reverse SQL: the only sanctioned recovery paths are (a) fail-closed
 * detection BEFORE a destructive migration is accepted, (b) clean reset /
 * roll-forward from committed migrations, and (c) approved backup/restore.
 *
 * Usage:
 *   node scripts/migrate-rollback.test.mjs            # scan migrations + self-tests
 *   node scripts/migrate-rollback.test.mjs --scan-only
 *   node scripts/migrate-rollback.test.mjs --list-fixtures
 *
 * Exit 0 = all migrations pass + all self-tests pass. Exit 1 = any RED
 * finding or test failure (fail-closed).
 *
 * Zero network, synthetic fixtures only, no secrets, no real data.
 */

import assert from "node:assert/strict";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const MIGRATION_DIR = path.join(ROOT, "app", "supabase", "migrations");
const FIXTURE_DIR = path.join(__dirname, "__fixtures__", "migrate-rollback");
const args = new Set(process.argv.slice(2));

// ===================================================================
// Conservative SQL statement splitter
// ===================================================================

/**
 * Split a migration file into top-level statements. Handles:
 *  - single-quoted strings ('...' with '' escaping)
 *  - double-quoted identifiers ("...")
 *  - dollar-quoted bodies ($$...$$ and $tag$...$tag$)
 *  - line comments (--) and block comments (/* ... *​/)
 *  - DO $$ ... $$ blocks are returned whole (opaque)
 * Returns an array of non-empty trimmed statement strings.
 */
function splitStatements(sql) {
  const statements = [];
  let current = "";
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (ch === "-" && next === "-") {
      while (i < n && sql[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < n && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    if (ch === "'") {
      current += ch;
      i += 1;
      while (i < n) {
        if (sql[i] === "'" && sql[i + 1] === "'") {
          current += "''";
          i += 2;
        } else if (sql[i] === "'") {
          current += "'";
          i += 1;
          break;
        } else {
          current += sql[i];
          i += 1;
        }
      }
      continue;
    }
    if (ch === '"') {
      current += ch;
      i += 1;
      while (i < n) {
        if (sql[i] === '"' && sql[i + 1] === '"') {
          current += '""';
          i += 2;
        } else if (sql[i] === '"') {
          current += '"';
          i += 1;
          break;
        } else {
          current += sql[i];
          i += 1;
        }
      }
      continue;
    }
    if (ch === "$") {
      // Possible dollar-quote: $tag$ or $$
      const m = /^\$[A-Za-z_][A-Za-z0-9_]*\$|\$\$/.exec(sql.slice(i));
      if (m) {
        const tag = m[0];
        current += tag;
        i += tag.length;
        const end = sql.indexOf(tag, i);
        if (end === -1) {
          current += sql.slice(i);
          i = n;
        } else {
          current += sql.slice(i, end + tag.length);
          i = end + tag.length;
        }
        continue;
      }
    }
    if (ch === ";") {
      const trimmed = current.trim();
      if (trimmed) statements.push(trimmed);
      current = "";
      i += 1;
      continue;
    }
    current += ch;
    i += 1;
  }
  const tail = current.trim();
  if (tail) statements.push(tail);
  return statements;
}

// ===================================================================
// Normalization helpers
// ===================================================================

const KW_RE = /\b[a-z_][a-z0-9_]*\b/g;

/** Lowercase the statement but preserve quoted identifiers as placeholders. */
function lowerTokens(sql) {
  // Quoted identifiers are lowercased in place — the quoting already
  // prevents keyword confusion, so preserving the literal is safe.
  return sql.toLowerCase();
}

function firstKw(sql) {
  // Local (non-global) regex: a module-level /g regex keeps lastIndex across
  // calls and would skip the first keyword on subsequent invocations.
  const m = /\b[a-z_][a-z0-9_]*\b/.exec(lowerTokens(sql).trim());
  return m ? m[0] : "";
}

/** Parse a possibly-schema-qualified name: schema.table, table, "Schema"."Table". */
function parseQualified(raw) {
  const parts = raw
    .trim()
    .replace(/^"([^"]+)"/, "$1")
    .split(".")
    .map((p) => p.trim().replace(/^"(.*)"$/, "$1").replace(/^"(.*)"$/, "$1"));
  const unquoted = parts.map((p) => (p.startsWith('"') && p.endsWith('"') ? p.slice(1, -1) : p));
  const name = unquoted[unquoted.length - 1] ?? "";
  const schema = unquoted.length > 1 ? unquoted[unquoted.length - 2] : "";
  return { schema, name };
}

/** Extract the first table name from "ALTER TABLE <name> ..." / "CREATE INDEX ... ON <name>". */
function tableFromAlter(stmt) {
  const m = /^alter\s+table\s+("?[A-Za-z0-9_.-]+"?)/i.exec(stmt);
  return m ? parseQualified(m[1]) : null;
}

/** The policy name of a CREATE / ALTER / DROP POLICY statement; a quoted name may hold spaces. */
function policyNameOf(stmt) {
  const m = /^\s*(?:create|alter|drop)\s+policy\s+(?:if\s+exists\s+)?(?:"([^"]+)"|([a-z0-9_]+))/i.exec(stmt);
  return m ? (m[1] ?? m[2].toLowerCase()) : null;
}

function tableFromOn(stmt) {
  const m = /\bon\s+("?[A-Za-z0-9_.-]+"?)\b/i.exec(stmt);
  return m ? parseQualified(m[1]) : null;
}

function tableFromCreate(stmt) {
  const m = /^create\s+(?:unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?("?[A-Za-z0-9_.-]+"?)/i.exec(stmt);
  return m ? parseQualified(m[1]) : null;
}

// 0213 (M042 Christy in Ashby): the two columns a phone row may leave empty, each behind its own CHECK
// that keeps every other row as strict as the NOT NULL did. Matched on COMMENT-STRIPPED statements, the
// whole CHECK and nothing else, so an extra `or ...` cannot widen it and a comment cannot fake it.
const PARTNER_PHONE_NULLS = new Map([
  ['partner_assessments', { column: 'candidate_id', check: 'chk_partner_assessments_candidate_or_phone' }],
  ['partner_assessment_types', { column: 'role_id', check: 'chk_partner_assessment_types_role' }],
]);
function partnerPhoneNullSanctioned(statements, stmtIndex, tblName) {
  const rule = PARTNER_PHONE_NULLS.get(tblName);
  if (!rule) return false;
  const { column, check } = rule;
  const on = `^alter\\s+table\\s+screening_v2\\.${tblName}\\s+`;
  const at = (re, from = 0) => statements.findIndex((s, i) => i >= from && re.test(s));
  if (!new RegExp(`${on}alter\\s+column\\s+${column}\\s+drop\\s+not\\s+null\\s*$`, 'i').test(statements[stmtIndex])) return false;
  const add = at(new RegExp(`${on}add\\s+constraint\\s+${check}\\s+check\\s*\\(\\s*${column}\\s+is\\s+not\\s+null\\s+or\\s+product\\s*=\\s*'phone'\\s*\\)\\s*(?:not\\s+valid\\s*)?$`, 'i'));
  if (add < 0) return false;
  const validate = at(new RegExp(`${on}validate\\s+constraint\\s+${check}\\s*$`, 'i'), add + 1);
  // Added, then validated, then the drop; and nothing drops or renames the CHECK after it was added.
  return validate > add && validate < stmtIndex &&
    at(new RegExp(`\\b(?:drop|rename)\\s+constraint\\s+(?:if\\s+exists\\s+)?${check}\\b`, 'i'), add + 1) < 0;
}

// 0143 (M035 S01): chk_r1_meet_bookings_source_ids, the CHECK behind the three sanctioned DROP NOT
// NULLs of r1_meet_bookings (every Ashby row keeps its three Ashby ids, a public row has none).
// Matched per COMMENT-STRIPPED statement (`splitStatements`): the whole CHECK statement, both
// branches, all three columns and nothing else (the 0095/0112 idea), so an extra `or ...` cannot
// widen it and a comment cannot fake it.
const R1_MEET_SOURCE_IDS_CHECK_RE = new RegExp(
  '^alter\\s+table\\s+screening_v2\\.r1_meet_bookings\\s+add\\s+constraint\\s+' +
  'chk_r1_meet_bookings_source_ids\\s+check\\s*\\(\\s*' +
  "\\(\\s*source\\s*=\\s*'ashby'" +
  '\\s+and\\s+ashby_interview_event_id\\s+is\\s+not\\s+null' +
  '\\s+and\\s+ashby_schedule_id\\s+is\\s+not\\s+null' +
  '\\s+and\\s+ashby_scheduled_by_user_id\\s+is\\s+not\\s+null\\s*\\)' +
  "\\s*or\\s*\\(\\s*source\\s*=\\s*'public_page'" +
  '\\s+and\\s+ashby_interview_event_id\\s+is\\s+null' +
  '\\s+and\\s+ashby_schedule_id\\s+is\\s+null' +
  '\\s+and\\s+ashby_scheduled_by_user_id\\s+is\\s+null\\s*\\)' +
  '\\s*\\)\\s*(?:not\\s+valid\\s*)?$',
  'i',
);
const R1_MEET_SOURCE_IDS_VALIDATE_RE =
  /^alter\s+table\s+screening_v2\.r1_meet_bookings\s+validate\s+constraint\s+chk_r1_meet_bookings_source_ids\s*$/i;
/** A statement that drops or renames the CHECK (also as one subcommand among several). */
const R1_MEET_SOURCE_IDS_REMOVE_RE =
  /\b(?:drop|rename)\s+constraint\s+(?:if\s+exists\s+)?"?chk_r1_meet_bookings_source_ids"?(?![a-z0-9_])/i;

/**
 * Where chk_r1_meet_bookings_source_ids stands in one file's statements: the index of its LAST
 * exact add, its LAST validation and the LAST statement that drops or renames it (-1 for none).
 * `standsAtEnd`: added, validated after that, and never dropped or renamed after that add, so the
 * file leaves the CHECK in force (S01-R5).
 */
function r1MeetSourceIdsGuard(statements) {
  let check = -1;
  let validate = -1;
  let removed = -1;
  statements.forEach((s, i) => {
    if (R1_MEET_SOURCE_IDS_CHECK_RE.test(s)) check = i;
    if (R1_MEET_SOURCE_IDS_VALIDATE_RE.test(s)) validate = i;
    if (R1_MEET_SOURCE_IDS_REMOVE_RE.test(s)) removed = i;
  });
  return { check, validate, removed, standsAtEnd: check >= 0 && validate > check && removed < check };
}

// ===================================================================
// Schema contract model + analyzer
// ===================================================================

/**
 * Scan an ordered list of migration files and produce findings.
 * model = {
 *   tables: Map<name, Set<columnName>>,
 *   constraints: Set<name>,
 *   indexes: Set<name>,
 *   plainIndexShape: Map<index, 'table(columns)'>,   plain indexes on columns only
 *   uniqueShape: Map<constraint, 'table(columns)'>,  named UNIQUE constraints
 *   triggers: Set<name>,
 *   policies: Set<`${table}:${name}`>,
 *   enums: Set<name>,
 *   functions: Set<name>,
 * }
 * findings = [{ level: 'RED'|'OK', migration, stmt, rule, message }]
 */
function analyzeMigrations(files) {
  const model = {
    tables: new Map(),
    constraints: new Set(),
    constraintTypes: new Map(),
    indexes: new Set(),
    plainIndexShape: new Map(),
    uniqueShape: new Map(),
    triggers: new Set(),
    policies: new Set(),
    enums: new Set(),
    functions: new Set(),
  };
  const findings = [];
  /** 'table(a,b)' for a list of bare column names, else null: an expression, a direction or an operator class differs. */
  const shapeOf = (table, list) => {
    const columns = list.split(",").map((c) => c.trim().toLowerCase());
    return table && columns.every((c) => /^[a-z_][a-z0-9_]*$/.test(c)) ? `${table}(${columns.join(",")})` : null;
  };

  const red = (migration, stmt, rule, message) =>
    findings.push({ level: "RED", migration, stmt: stmt.slice(0, 160), rule, message });
  const ok = (migration, stmt, rule, message) =>
    findings.push({ level: "OK", migration, stmt: stmt.slice(0, 160), rule, message });

  for (const file of files) {
    const migration = path.basename(String(file.name));
    const sql = String(file.sql ?? "");
    const statements = splitStatements(sql);
    // Roles this migration creates (inside its DO blocks) and functions it creates: the only targets of the
    // narrow ownership rule below (0201: a function handed to the NOLOGIN role created next to it).
    const rolesCreatedHere = new Set([...sql.matchAll(/\bcreate\s+role\s+([a-z_][a-z0-9_]*)\b/gi)].map((m) => m[1].toLowerCase()));
    const functionsCreatedHere = new Set();

    for (const [stmtIndex, stmt] of statements.entries()) {
      const low = lowerTokens(stmt);
      const first = firstKw(stmt);

      // ── DML / utility: not schema contract — ignore ─────────────
      if (/^(insert|update|delete|select|comment|grant|revoke|notify|vacuum|analyze|set)\b/.test(first)) {
        ok(migration, stmt, "IGNORED_DML_UTILITY", "data or session utility statement; not part of the schema contract");
        continue;
      }
      // opaque DO blocks
      if (/^do\b/.test(first)) {
        ok(migration, stmt, "OPAQUE_DO_BLOCK", "opaque DO $$ block; body not statically analyzed (reviewed by owner)");
        continue;
      }
      // CREATE SCHEMA — additive schema-level container (not data-bearing)
      if (/^create\s+(?:or\s+replace\s+)?schema\b/.test(low)) {
        ok(migration, stmt, "CREATE_SCHEMA", "additive schema creation");
        continue;
      }
      // ALTER DEFAULT PRIVILEGES — privilege management; RLS/browser-role
      // posture is enforced separately by supabase-ci static checks
      if (/^alter\s+default\s+privileges\b/.test(low)) {
        ok(migration, stmt, "ALTER_DEFAULT_PRIVILEGES", "privilege management; RLS/browser-role posture enforced separately");
        continue;
      }

      // ── DESTRUCTIVE / unreversible (no reverse SQL in a forward-only repo) ──
      if (/^drop\s+table\b/.test(low)) {
        red(migration, stmt, "DESTRUCTIVE_DROP_TABLE", "DROP TABLE is unrecoverable without reverse SQL; forward-only strategy forbids it");
        continue;
      }
      if (/^drop\s+schema\b/.test(low)) {
        red(migration, stmt, "DESTRUCTIVE_DROP_SCHEMA", "DROP SCHEMA is unrecoverable; forward-only strategy forbids it");
        continue;
      }
      if (/^truncate\b/.test(low)) {
        red(migration, stmt, "DESTRUCTIVE_TRUNCATE", "TRUNCATE destroys rows irreversibly; forbidden in forward-only migrations");
        continue;
      }
      if (/^alter\s+type\b/.test(low) && /drop\s+value\b/.test(low)) {
        red(migration, stmt, "DESTRUCTIVE_ENUM_DROP_VALUE", "ALTER TYPE ... DROP VALUE removes an enum label that existing rows may depend on; no reverse SQL");
        continue;
      }
      if (/^alter\s+table\b/.test(low)) {
        const table = tableFromAlter(stmt);
        if (!table) {
          red(migration, stmt, "UNPARSEABLE_ALTER_TABLE", "ALTER TABLE could not be parsed for table name");
          continue;
        }
        const tblName = table.name;
        if (!model.tables.has(tblName)) {
          red(migration, stmt, "CONTRACT_UNKNOWN_TABLE", `ALTER TABLE references '${tblName}' which does not exist in the accumulated contract`);
          continue;
        }
        const tableColumns = model.tables.get(tblName);
        // 0143 (M035 S01) chk_r1_meet_bookings_source_ids carries the three sanctioned DROP NOT
        // NULLs below, so it must survive them: a statement that drops or renames it (one
        // subcommand among several included) is RED unless the SAME file afterwards re-adds it
        // exactly and validates it, with nothing removing it again (r1MeetSourceIdsGuard). That
        // holds in 0143 itself (its guarded swap: drop if exists, add, validate) and in every later
        // migration. A DROP CONSTRAINT IF EXISTS of a CHECK is otherwise REPLACEABLE, not RED.
        if (R1_MEET_SOURCE_IDS_REMOVE_RE.test(stmt)) {
          const guard = r1MeetSourceIdsGuard(statements);
          if (!(guard.standsAtEnd && guard.check > stmtIndex)) {
            red(migration, stmt, "DESTRUCTIVE_DROP_CONSTRAINT", "chk_r1_meet_bookings_source_ids keeps every Ashby booking's three Ashby ids (0143's nullable columns): it may be dropped or renamed only when the same file re-adds it exactly and validates it afterwards");
            continue;
          }
        }
        // ALTER COLUMN ... TYPE → destructive (type change is not reversible)
        if (/alter\s+column\s+"?[a-z0-9_.-]+"?\s+type\b/.test(low)) {
          red(migration, stmt, "DESTRUCTIVE_ALTER_COLUMN_TYPE", "ALTER COLUMN TYPE changes existing column semantics; no reverse SQL");
          continue;
        }
        // ALTER COLUMN ... DROP NOT NULL → contract narrowing
        if (/alter\s+column\s+"?[a-z0-9_.-]+"?\s+drop\s+not\s+null\b/.test(low)) {
          // 0143 (M035 S01) lets a PUBLIC booking (the candidate booked on our page, not HR in
          // Ashby) have no Ashby interview event, schedule or scheduler id. It drops the NOT NULL
          // of exactly those three r1_meet_bookings columns, and only after it has added
          // chk_r1_meet_bookings_source_ids, which keeps every `source = 'ashby'` row exactly as
          // strict as the NOT NULLs did (all three ids set) and requires all three NULL on a
          // `source = 'public_page'` row; ashby_application_id stays NOT NULL. So no row the old
          // chain accepted is lost and no Ashby row can ever lack an id.
          //
          // Exact and migration-local, like 0057/0109/0112. Every conjunct is evaluated on
          // COMMENT-STRIPPED SQL (`splitStatements` drops `--` and `/* */`), so a CHECK quoted in a
          // comment proves nothing; the marker alone is read from the raw text, because it IS a
          // comment. Refused (stays RED): no marker, another migration, another table or column
          // (ashby_application_id included), two subcommands in one statement, a CHECK that comes
          // after the drop or lacks either branch, a CHECK never validated, a CHECK dropped or
          // renamed again after it was added (review S01-R5: the guard must SURVIVE the drops). The
          // self-tests below build each of those mutants.
          const sanctionedPublicIds =
            migration.startsWith('0143_r1_meet_public_bookings') &&
            tblName === 'r1_meet_bookings' &&
            /R1-MEET-PUBLIC-IDS SANCTION/.test(sql) &&
            // Exactly ONE subcommand on one of the three columns: the statement is nothing else.
            /^alter\s+table\s+(?:screening_v2\.)?r1_meet_bookings\s+alter\s+column\s+(?:ashby_interview_event_id|ashby_schedule_id|ashby_scheduled_by_user_id)\s+drop\s+not\s+null\s*$/i.test(stmt) &&
            (() => {
              // Order, by statement index: the exact CHECK and its validation both come BEFORE this
              // drop, and nothing drops or renames the CHECK after its (last) add, to the file end.
              const guard = r1MeetSourceIdsGuard(statements);
              return guard.standsAtEnd && guard.check < stmtIndex && guard.validate < stmtIndex;
            })();
          if (sanctionedPublicIds) {
            ok(migration, stmt, "SANCTIONED_DROP_NOT_NULL", "0143 public-booking Ashby ids: nullable only behind chk_r1_meet_bookings_source_ids, added and validated first (every Ashby row stays as strict)");
            continue;
          }
          // 0152 (AI Interview job mappings) lets an r1_interview mapping have no role. It drops
          // the NOT NULL of exactly ashby_job_mappings.role_id, and only after it has added AND
          // validated chk_ashby_job_mappings_kind_shape, whose screening branch keeps every
          // screening row exactly as strict (role_id is not null). Exact and migration-local, like
          // 0143: the marker, this one statement, and the CHECK (with the screening branch) added
          // and validated BEFORE the drop, on comment-stripped statements.
          const sanctionedInterviewRole =
            migration.startsWith('0152_ashby_ai_interview_mappings') &&
            tblName === 'ashby_job_mappings' &&
            /AI-INTERVIEW-ROLE SANCTION/.test(sql) &&
            /^alter\s+table\s+(?:screening_v2\.)?ashby_job_mappings\s+alter\s+column\s+role_id\s+drop\s+not\s+null\s*$/i.test(stmt) &&
            (() => {
              const add = statements.findIndex((s) => /add\s+constraint\s+chk_ashby_job_mappings_kind_shape\s+check\s*\(\s*\(\s*mapping_kind\s*=\s*'screening'\s+and\s+role_id\s+is\s+not\s+null\s*\)/i.test(s));
              const validate = statements.findIndex((s) => /validate\s+constraint\s+chk_ashby_job_mappings_kind_shape\b/i.test(s));
              return add >= 0 && validate > add && validate < stmtIndex;
            })();
          if (sanctionedInterviewRole) {
            ok(migration, stmt, "SANCTIONED_DROP_NOT_NULL", "0152 AI interview mappings: role_id nullable only behind chk_ashby_job_mappings_kind_shape, added and validated first (every screening row keeps its role)");
            continue;
          }
          // 0213 (Christy in Ashby) lets a PHONE assessment wait for its candidate (Ashby's import can
          // come after the start) and a phone type have no role. Exact and migration-local, like 0143 and
          // 0152: the marker, this one statement, and the column's own CHECK added and validated first.
          if (
            migration.startsWith('0213_hiku_ashby_christy') &&
            /PARTNER-PHONE-NULLS SANCTION/.test(sql) &&
            partnerPhoneNullSanctioned(statements, stmtIndex, tblName)
          ) {
            ok(migration, stmt, "SANCTIONED_DROP_NOT_NULL", "0213 phone rows: nullable only behind the column's CHECK, added and validated first (every other row stays as strict)");
            continue;
          }
          red(migration, stmt, "DESTRUCTIVE_DROP_NOT_NULL", "Dropping a NOT NULL constraint is a contract change without reverse SQL");
          continue;
        }
        // ALTER TABLE ... DROP COLUMN → destructive
        if (/^alter\s+table\b[\s\S]*\bdrop\s+column\b/.test(low)) {
          red(migration, stmt, "DESTRUCTIVE_DROP_COLUMN", "DROP COLUMN is unrecoverable; no reverse SQL");
          continue;
        }
        // ALTER TABLE ... DROP CONSTRAINT → destructive if it exists in contract
        const dropConstraint = /^alter\s+table\b[\s\S]*\bdrop\s+constraint\s+(if\s+exists\s+)?("?[a-z0-9_.-]+"?)/i.exec(stmt);
        if (dropConstraint) {
          const cname = dropConstraint[2].replace(/^"|"$/g, "");
          model.uniqueShape.delete(cname);
          const guarded = !!dropConstraint[1];
          const ctype = model.constraintTypes.get(cname);
          // 0057 intentionally replaces the historical one-engagement-per-
          // application UNIQUE with cycle-scoped + one-active-cycle indexes.
          // It is the one sanctioned integrity-preserving uniqueness evolution
          // in this chain: the migration backfills every row first, installs
          // the replacement constraints, and its SQL tests prove terminal
          // history is retained. Keep the exception exact and migration-local;
          // other unique/PK/FK drops remain RED.
          const sanctionedCycleEvolution =
            migration.startsWith('0057_phone_rescreen_cycles') &&
            cname === 'uq_phone_engagements_application' &&
            /TST-15 SANCTION/.test(sql);
          // 0109 narrows the table-wide one-mapping-per-job UNIQUE to a partial
          // unique index over LIVE (non-archived) rows, created in the same
          // migration BEFORE this drop, so a deleted job can be re-added as a
          // new row without reviving and re-pointing its history. Exact and
          // migration-local, like 0057.
          const sanctionedLiveJobUniqueness =
            migration.startsWith('0109_ashby_mapping_archive') &&
            cname === 'uq_ashby_job_mappings_provider_job' &&
            /TST-15 SANCTION/.test(sql) &&
            /create\s+unique\s+index\s+if\s+not\s+exists\s+uq_ashby_job_mappings_live_job[\s\S]*?where\s+archived_at\s+is\s+null/i.test(sql);
          if (sanctionedCycleEvolution) {
            ok(migration, stmt, "REPLACEABLE_DROP_CONSTRAINT", "0057 cycle evolution replaces the legacy application-wide UNIQUE after backfill");
          } else if (sanctionedLiveJobUniqueness) {
            ok(migration, stmt, "REPLACEABLE_DROP_CONSTRAINT", "0109 narrows one-mapping-per-job to LIVE rows via a partial unique index created first");
          } else if (!guarded) {
            red(migration, stmt, "DESTRUCTIVE_DROP_CONSTRAINT_UNGUARDED", `DROP CONSTRAINT '${cname}' without IF EXISTS; no reverse SQL`);
          } else if (ctype === "unique" || ctype === "primary_key" || ctype === "foreign_key" || ctype === "exclude") {
            red(migration, stmt, "DESTRUCTIVE_DROP_CONSTRAINT", `DROP CONSTRAINT IF EXISTS '${cname}' removes a data-integrity guarantee (${ctype}); no reverse SQL`);
          } else {
            // CHECK constraints (and unknown/legacy names) are replaceable
            // data-guarding logic — the documented evolution pattern (0004→0006).
            ok(migration, stmt, "REPLACEABLE_DROP_CONSTRAINT", `DROP CONSTRAINT IF EXISTS '${cname}' (CHECK/legacy — replaceable data-guard, re-created in same chain)`);
          }
          continue;
        }
        // ADD COLUMN
        const addColumn = /^alter\s+table\b[\s\S]*\badd\s+column\s+(if\s+not\s+exists\s+)?("?[a-z0-9_.-]+"?)/i.exec(stmt);
        if (addColumn) {
          const colName = addColumn[2].replace(/^"|"$/g, "");
          const guarded = !!addColumn[1];
          if (tableColumns.has(colName)) {
            red(migration, stmt, "DUPLICATE_ADD_COLUMN", `ADD COLUMN '${colName}' on '${tblName}' duplicates an existing column without a guard`);
          } else {
            if (!guarded) ok(migration, stmt, "ADD_COLUMN", `ADD COLUMN '${colName}' on '${tblName}' (additive; recommend IF NOT EXISTS for idempotent re-apply)`);
            else ok(migration, stmt, "ADD_COLUMN_GUARDED", `ADD COLUMN IF NOT EXISTS '${colName}' on '${tblName}' (additive + guarded)`);
            tableColumns.add(colName);
          }
          continue;
        }
        // ADD CONSTRAINT
        if (/^alter\s+table\b[\s\S]*\badd\s+constraint\b/.test(low)) {
          const m = /add\s+constraint\s+("?[a-z0-9_.-]+"?)\s+(check|unique|primary\s+key|foreign\s+key|exclude)\b/i.exec(stmt);
          const nameMatch = /add\s+constraint\s+("?[a-z0-9_.-]+"?)/i.exec(stmt);
          if (nameMatch) {
            const cname = nameMatch[1].replace(/^"|"$/g, "");
            model.constraints.add(cname);
            if (m) model.constraintTypes.set(cname, m[2].replace(/\s+/g, "_"));
            const unique = /add\s+constraint\s+"?[a-z0-9_.-]+"?\s+unique\s*\(([^()]*)\)\s*;?\s*$/i.exec(stmt);
            if (unique) model.uniqueShape.set(cname, shapeOf(tblName, unique[1]));
          }
          ok(migration, stmt, "ADD_CONSTRAINT", "additive constraint addition");
          continue;
        }
        // SET/DROP DEFAULT — data-independent, sanctioned
        if (/alter\s+column\b[\s\S]*(set|drop)\s+default\b/.test(low)) {
          ok(migration, stmt, "COLUMN_DEFAULT_CHANGE", "column default change is data-independent and re-applicable");
          continue;
        }
        ok(migration, stmt, "ALTER_TABLE_OK", "non-destructive ALTER TABLE");
        continue;
      }

      // ── CREATE TABLE ─────────────────────────────────────────────
      if (/^create\s+(?:unlogged\s+)?table\b/.test(low)) {
        const table = tableFromCreate(stmt);
        if (!table) {
          red(migration, stmt, "UNPARSEABLE_CREATE_TABLE", "CREATE TABLE could not be parsed");
          continue;
        }
        const guarded = /\bif\s+not\s+exists\b/.test(low);
        if (model.tables.has(table.name) && !guarded) {
          red(migration, stmt, "DUPLICATE_CREATE_TABLE", `CREATE TABLE '${table.name}' duplicates an existing table without IF NOT EXISTS`);
          continue;
        }
        if (!model.tables.has(table.name)) {
          model.tables.set(table.name, new Set());
          const columns = [...stmt.matchAll(/\b([a-z_][a-z0-9_]*)\s+(uuid|jsonb?|text|varchar(?:\([0-9]+\))?|numeric(?:\([0-9]+(?:,[0-9]+)?\))?|integer|bigint|smallint|boolean|timestamp(?:tz)?|date|time(?:tz)?|real|double\s+precision|bytea|serial|bigserial)\b/gi)];
          for (const c of columns) model.tables.get(table.name).add(c[1]);
        }
        // Inline NAMED constraints inside CREATE TABLE (constraint <name> <type>)
        const inlineConstraints = [...stmt.matchAll(/\bconstraint\s+([a-z0-9_.]+)\s+(check|unique|primary\s+key|foreign\s+key|exclude)\b/gi)];
        for (const c of inlineConstraints) {
          model.constraints.add(c[1]);
          model.constraintTypes.set(c[1], c[2].replace(/\s+/g, "_"));
        }
        for (const c of stmt.matchAll(/\bconstraint\s+([a-z0-9_.]+)\s+unique\s*\(([^()]*)\)\s*(?=[,)])/gi)) {
          model.uniqueShape.set(c[1], shapeOf(table.name, c[2]));
        }
        ok(migration, stmt, "CREATE_TABLE", `CREATE TABLE '${table.name}' (additive)`);
        continue;
      }

      // ── CREATE INDEX / DROP INDEX ────────────────────────────────
      if (/^create\s+(?:unique\s+)?index\b/.test(low)) {
        const guarded = /\bif\s+not\s+exists\b/.test(low);
        const on = tableFromOn(stmt);
        const m = /create\s+(?:unique\s+)?index\s+(?:if\s+not\s+exists\s+)?("?[a-z0-9_.-]+"?)/i.exec(stmt);
        const idxName = m ? m[1].replace(/^"|"$/g, "") : null;
        if (on && !model.tables.has(on.name)) {
          red(migration, stmt, "CONTRACT_UNKNOWN_TABLE", `CREATE INDEX targets '${on.name}' which is not in the contract`);
          continue;
        }
        if (idxName) {
          if (model.indexes.has(idxName) && !guarded) {
            red(migration, stmt, "DUPLICATE_CREATE_INDEX", `CREATE INDEX '${idxName}' duplicates an existing index without IF NOT EXISTS`);
            continue;
          }
          // IF NOT EXISTS keeps the first definition of a name.
          if (!model.indexes.has(idxName)) {
            const plain = /^create\s+index\s+(?:if\s+not\s+exists\s+)?"?[a-z0-9_.-]+"?\s+on\s+"?[a-z0-9_.]+"?\s*\(([^()]*)\)\s*;?\s*$/i.exec(stmt.trim());
            model.plainIndexShape.set(idxName, plain && on ? shapeOf(on.name, plain[1]) : null);
          }
          model.indexes.add(idxName);
        }
        ok(migration, stmt, "CREATE_INDEX", "additive index creation");
        continue;
      }
      if (/^drop\s+index\b/.test(low)) {
        const guarded = /\bif\s+exists\b/.test(low);
        const m = /drop\s+index\s+(?:if\s+exists\s+)?("?[a-z0-9_.-]+"?)/i.exec(stmt);
        const idxName = m ? m[1].replace(/^"|"$/g, "") : null;
        const idxUnqualified = idxName ? idxName.split(".").pop() : null;
        // 0083 narrows the per-IST-day partial UNIQUE by dropping and RE-CREATING
        // it under the SAME name in the SAME migration (a partial-unique index
        // cannot be narrowed in place). The narrowing only REMOVES rows from the
        // index's coverage (infra-deferred abandonments), so it can never newly
        // reject an admission the old index allowed, and the chain's final state
        // still carries the index. This is the one sanctioned index-narrowing —
        // migration-local, name-scoped, and requiring an inline sanction marker,
        // a re-create of the same index in the same file, that the re-create
        // FOLLOWS this DROP (order matters: a CREATE-then-DROP would leave the
        // chain with NO index), AND that the re-create carries the EXPECTED
        // narrowed predicate (`abandon_reason = 'infra_deferred'`). Reviewer
        // minor: without the order + predicate assertions the same-name-recreate
        // check would pass a broken swap. Every other DROP INDEX stays RED.
        const dropIdxPos = sql.indexOf(stmt);
        const createIdxRe = new RegExp(
          `create\\s+unique\\s+index\\s+if\\s+not\\s+exists\\s+${idxUnqualified ?? ''}\\b[\\s\\S]*?abandon_reason\\s*=\\s*'infra_deferred'`,
          'i',
        );
        const createIdxMatch = idxUnqualified ? createIdxRe.exec(sql) : null;
        const createFollowsDrop =
          createIdxMatch !== null && dropIdxPos >= 0 && createIdxMatch.index > dropIdxPos;
        const sanctionedIndexNarrow =
          (migration.startsWith('0083_voice_worker_terminal_release') &&
            idxUnqualified === 'uq_phone_attempts_one_per_ist_day' &&
            /INDEX-NARROW SANCTION/.test(sql) &&
            createFollowsDrop)
          // 0088 evolves the initial phone assessment unique index in place.
          // It retains the same name and narrows coverage only to revision 1,
          // preserving exactly-once initial phone scoring while allowing an
          // explicit later assessment revision. Keep this exception exact.
          || (migration.startsWith('0088_role_scorecards') &&
            idxUnqualified === 'uq_assessments_phone_session' &&
            /SCORECARD-INDEX-NARROW SANCTION/.test(sql) &&
            /create\s+unique\s+index\s+if\s+not\s+exists\s+uq_assessments_phone_session[\s\S]*?source\s*=\s*'phone'\s+and\s+revision\s*=\s*1/i.test(sql))
          // 0095 replaces the one-dial-per-IST-day index with a per-day
          // SEQUENCE, so a no-answer can be retried once more the same day
          // (issue #286 / owner request 2026-09-13). The daily cap is not
          // removed: it moves from 1 to 2 and is still enforced by a unique
          // index, with `chk_phone_attempts_ist_day_seq` making a third
          // physically impossible. The replacement must carry the same partial
          // predicate — including 0094's `infra_deferred` exemption — or an
          // abandoned attempt would start consuming the candidate's day.
          // Keep this exception exact.
          || (migration.startsWith('0095_phone_call_outcome_hygiene') &&
            idxUnqualified === 'uq_phone_attempts_one_per_ist_day' &&
            /DAILY-DIAL-CAP SANCTION/.test(sql) &&
            // ONE regex, bounded by `[^;]` so every conjunct must hold INSIDE
            // the replacement index's own CREATE statement.
            //
            // The first draft of this sanction spelled the exemption as a
            // separate file-wide `/infra_deferred/.test(sql)`. That conjunct
            // COULD NOT FAIL: `infra_deferred` appears nine times elsewhere in
            // 0095 (in the lifted function bodies), so a replacement index that
            // dropped the exemption — and therefore let an infra-deferred
            // abandonment consume the candidate's daily dial slot — was
            // sanctioned. An adversarial review built that exact mutant and
            // confirmed the guard passed it.
            //
            // `[^;]*?` cannot cross a statement boundary, so the columns AND
            // the exemption must both belong to this CREATE.
            new RegExp(
              'create\\s+unique\\s+index\\s+if\\s+not\\s+exists\\s+' +
              'uq_phone_attempts_per_ist_day_seq' +
              '[^;]*?\\(\\s*engagement_id\\s*,\\s*ist_date\\s*,\\s*ist_day_seq\\s*\\)' +
              '[^;]*?infra_deferred[^;]*?;',
              'i',
            ).test(sql) &&
            // Same ordering assertion the 0083 branch carries: a
            // CREATE-then-DROP would leave the chain with NO index at all.
            (() => {
              const m = new RegExp(
                'create\\s+unique\\s+index\\s+if\\s+not\\s+exists\\s+' +
                'uq_phone_attempts_per_ist_day_seq[^;]*?infra_deferred',
                'i',
              ).exec(sql);
              return m !== null && dropIdxPos >= 0 && m.index > dropIdxPos;
            })())
          // 0112 (E1) narrows 0107's one-session-per-engagement UNIQUE to LIVE
          // sessions (created/waiting/in_progress), re-created under the SAME
          // name. Coverage only shrinks (terminal sessions leave the index), so
          // it can never newly reject an insert the old index allowed; without
          // it an orphan-swept session held its engagement's slot forever.
          //
          // Unlike the 0083/0088 branches, the predicate and the ordering are
          // evaluated on COMMENT-STRIPPED SQL (`splitStatements` drops `--` and
          // `/* */`). A sanction read off the raw text can be satisfied by a
          // comment that quotes the intended CREATE while the real CREATE omits
          // the status conjunct — the exact mutant the self-tests below build.
          // The marker alone is read from the raw text, because it IS a
          // comment. One `[^;]`-bounded regex, as in 0095, so every conjunct
          // must hold inside the replacement index's own CREATE statement.
          || (migration.startsWith('0112_') &&
            idxUnqualified === 'uq_call_sessions_phone_engagement' &&
            /INDEX-NARROW SANCTION \(E1\)/.test(sql) &&
            (() => {
              const code = splitStatements(sql).join(';\n');
              const dropPos = code.indexOf(stmt);
              const m = new RegExp(
                'create\\s+unique\\s+index\\s+if\\s+not\\s+exists\\s+' +
                // `\b`: a re-create under a LONGER name (`..._live`) is a
                // different index, and the dropped one would be gone for good.
                'uq_call_sessions_phone_engagement\\b' +
                '[^;]*?on\\s+screening_v2\\.call_sessions\\s*\\(\\s*phone_engagement_id\\s*\\)' +
                '[^;]*?phone_engagement_id\\s+is\\s+not\\s+null' +
                "[^;]*?status\\s+in\\s*\\(\\s*'created'\\s*,\\s*'waiting'\\s*,\\s*'in_progress'\\s*\\)" +
                // The live list must END the predicate: `... or status =
                // 'completed'` after it would re-widen coverage to a terminal
                // status and still satisfy everything above.
                '\\s*(?:;|$)',
                'i',
              ).exec(code);
              // Same ordering assertion as 0083/0095: a CREATE-then-DROP would
              // leave the chain with NO index at all.
              return m !== null && dropPos >= 0 && m.index > dropPos;
            })());
        // 0263 drops five plain indexes that repeat the index of a UNIQUE constraint. The constraint is the
        // proof and it must be in the chain: same table, same columns in the same order, and not dropped
        // since. Nothing is lost then, neither a guarantee nor a way to look a row up. Exact and
        // migration-local, like the others.
        const shape = model.plainIndexShape.get(idxUnqualified) ?? null;
        const sanctionedDoubleIndex =
          migration.startsWith("0263_") && guarded &&
          ["idx_v2_turns_session", "idx_v2_grants_digest", "idx_v2_invites_digest", "idx_v2_appeal_grants_digest", "idx_v2_retention_category"].includes(idxUnqualified) &&
          /DOUBLE-INDEX SANCTION/.test(sql) &&
          shape !== null && [...model.uniqueShape.values()].includes(shape);
        if (sanctionedDoubleIndex) {
          ok(migration, stmt, "REDUNDANT_DROP_INDEX", `0263 drops '${idxUnqualified}', a repeat of the index of a UNIQUE constraint on ${shape}`);
        } else if (sanctionedIndexNarrow) {
          ok(migration, stmt, "REPLACEABLE_DROP_INDEX", "0083 sanctioned index-narrow: drop + re-create same name (CREATE follows DROP, carries narrowed predicate; coverage only shrinks)");
        } else if (idxUnqualified && model.indexes.has(idxUnqualified)) {
          red(migration, stmt, "DESTRUCTIVE_DROP_INDEX", `DROP INDEX '${idxName}' removes an index created by an earlier migration; no reverse SQL`);
        } else if (!guarded) {
          red(migration, stmt, "DESTRUCTIVE_DROP_INDEX_UNGUARDED", "DROP INDEX without IF EXISTS on a forward-only chain");
        } else {
          ok(migration, stmt, "REPLACEABLE_DROP_INDEX", "DROP INDEX IF EXISTS (not previously created in contract)");
        }
        continue;
      }

      // ── CREATE POLICY / DROP POLICY ──────────────────────────────
      if (/^create\s+policy\b/.test(low)) {
        const on = tableFromOn(stmt);
        const pname = policyNameOf(stmt);
        if (on && !model.tables.has(on.name)) {
          red(migration, stmt, "CONTRACT_UNKNOWN_TABLE", `CREATE POLICY targets '${on.name}' which is not in the contract`);
          continue;
        }
        if (pname && on) model.policies.add(`${on.name}:${pname}`);
        ok(migration, stmt, "CREATE_POLICY", "RLS policy creation (RLS posture enforced separately by supabase-ci static checks)");
        continue;
      }
      if (/^drop\s+policy\b/.test(low)) {
        // Sanctioned replaceable hardening pattern (0002/0004): guarded policy
        // drops that accompany tighter re-creation are allowed. Policy posture
        // is re-asserted by supabase-ci.yml static checks, so a policy drop is
        // NOT treated as a destructive change.
        if (!/\bif\s+exists\b/.test(low)) {
          red(migration, stmt, "DESTRUCTIVE_DROP_POLICY_UNGUARDED", "DROP POLICY without IF EXISTS; guard required in a forward-only chain");
        } else {
          const pname = policyNameOf(stmt);
          const on = tableFromOn(stmt);
          if (pname && on) model.policies.delete(`${on.name}:${pname}`);
          ok(migration, stmt, "REPLACEABLE_DROP_POLICY", "DROP POLICY IF EXISTS — sanctioned replaceable hardening (posture re-asserted by RLS static checks)");
        }
        continue;
      }

      // ── ALTER POLICY ─────────────────────────────────────────────
      // Only the row test of a policy an earlier migration created: `on <table> using (...)` and / or `with check
      // (...)`. RENAME would break the drops and assertions that name the policy, and TO could hand it to anon or
      // PUBLIC, which supabase-ci.yml's static check reads in CREATE POLICY only: both stay RED.
      if (/^alter\s+policy\b/.test(low)) {
        const pname = policyNameOf(stmt);
        const on = tableFromOn(stmt);
        if (!on || !model.tables.has(on.name)) {
          red(migration, stmt, "CONTRACT_UNKNOWN_TABLE", `ALTER POLICY targets '${on?.name}' which is not in the contract`);
        } else if (!pname || !model.policies.has(`${on.name}:${pname}`)) {
          red(migration, stmt, "CONTRACT_UNKNOWN_POLICY", `ALTER POLICY changes '${pname}' on '${on.name}', which no earlier migration created`);
        } else if (!/^\s*alter\s+policy\s+(?:"[^"]+"|[a-z0-9_]+)\s+on\s+[a-z0-9_."]+\s+(?:using|with\s+check)\s*\(/i.test(stmt)) {
          red(migration, stmt, "ALTER_POLICY_NOT_ROW_TEST", "ALTER POLICY may change only USING / WITH CHECK, never the name or the roles");
        } else {
          ok(migration, stmt, "ALTER_POLICY", "row test of an existing policy replaced in place (posture asserted by the SQL policy tests)");
        }
        continue;
      }

      // ── CREATE / DROP TRIGGER ────────────────────────────────────
      // CREATE OR REPLACE TRIGGER (PostgreSQL 14+) is the same additive statement: it replaces the
      // definition in place under SHARE ROW EXCLUSIVE, with no drop (so no ACCESS EXCLUSIVE lock).
      if (/^create\s+(?:or\s+replace\s+)?(?:constraint\s+)?trigger\b/.test(low)) {
        const m = /create\s+(?:or\s+replace\s+)?(?:constraint\s+)?trigger\s+("?[a-z0-9_.-]+"?)/i.exec(stmt);
        const on = tableFromOn(stmt);
        if (on && !model.tables.has(on.name)) {
          red(migration, stmt, "CONTRACT_UNKNOWN_TABLE", `CREATE TRIGGER targets '${on.name}' which is not in the contract`);
          continue;
        }
        if (m) model.triggers.add(m[1].replace(/^"|"$/g, ""));
        ok(migration, stmt, "CREATE_TRIGGER", "trigger creation");
        continue;
      }
      if (/^drop\s+trigger\b/.test(low)) {
        if (!/\bif\s+exists\b/.test(low)) {
          red(migration, stmt, "DESTRUCTIVE_DROP_TRIGGER_UNGUARDED", "DROP TRIGGER without IF EXISTS; guard required in a forward-only chain");
        } else {
          const m = /drop\s+trigger\s+if\s+exists\s+("?[a-z0-9_.-]+"?)/i.exec(stmt);
          if (m) model.triggers.delete(m[1].replace(/^"|"$/g, ""));
          ok(migration, stmt, "REPLACEABLE_DROP_TRIGGER", "DROP TRIGGER IF EXISTS — sanctioned replaceable hardening");
        }
        continue;
      }

      // ── CREATE / DROP FUNCTION ───────────────────────────────────
      if (/^create\s+(?:or\s+replace\s+)?function\b/.test(low)) {
        const m = /create\s+(?:or\s+replace\s+)?function\s+("?[a-z0-9_.-]+"?)/i.exec(stmt);
        if (m) model.functions.add(m[1].replace(/^"|"$/g, ""));
        if (m) functionsCreatedHere.add(m[1].replace(/^"|"$/g, "").toLowerCase());
        ok(migration, stmt, "CREATE_FUNCTION", "function creation / replacement (replacement is sanctioned)");
        continue;
      }
      if (/^drop\s+function\b/.test(low)) {
        if (!/\bif\s+exists\b/.test(low)) {
          red(migration, stmt, "DESTRUCTIVE_DROP_FUNCTION_UNGUARDED", "DROP FUNCTION without IF EXISTS; guard required in a forward-only chain");
        } else {
          const m = /drop\s+function\s+if\s+exists\s+("?[a-z0-9_.-]+"?)/i.exec(stmt);
          if (m) model.functions.delete(m[1].replace(/^"|"$/g, ""));
          ok(migration, stmt, "REPLACEABLE_DROP_FUNCTION", "DROP FUNCTION IF EXISTS — sanctioned replaceable");
        }
        continue;
      }

      // ── ALTER FUNCTION ... OWNER TO / ALTER ROLE (0201) ──────────────
      // Narrow on purpose: a function this SAME migration created may be handed to a role this SAME
      // migration created (both checked by name), and such a role's attributes may be (re)asserted.
      // Any other ownership change or role change stays unclassified (RED).
      {
        const own = /^alter\s+function\s+([a-z0-9_.]+)\s*\([^)]*\)\s+owner\s+to\s+([a-z_][a-z0-9_]*)\s*;?\s*$/i.exec(stmt.trim());
        if (own) {
          if (functionsCreatedHere.has(own[1].toLowerCase()) && rolesCreatedHere.has(own[2].toLowerCase())) {
            ok(migration, stmt, "ALTER_FUNCTION_OWNER_OWN_ROLE", "a function created here handed to a role created here");
          } else {
            red(migration, stmt, "ALTER_FUNCTION_OWNER_UNSANCTIONED", "OWNER TO is allowed only for a function and a role created in the same migration");
          }
          continue;
        }
        const role = /^alter\s+role\s+([a-z_][a-z0-9_]*)\b/i.exec(stmt.trim());
        if (role) {
          // Exactly `alter role <own role> nologin noinherit` (in any order, either one): nothing else.
          if (rolesCreatedHere.has(role[1].toLowerCase()) && /^alter\s+role\s+[a-z_][a-z0-9_]*(\s+(nologin|noinherit))+\s*;?\s*$/i.test(stmt.trim())) {
            ok(migration, stmt, "ALTER_ROLE_OWN_ROLE", "attributes of a role created here, only ever narrowing");
          } else {
            red(migration, stmt, "ALTER_ROLE_UNSANCTIONED", "ALTER ROLE is allowed only to narrow a role created in the same migration");
          }
          continue;
        }
      }

      // ── CREATE / DROP / ALTER VIEW ───────────────────────────────
      // A view carries NO data and is re-created wholesale on each apply, so a
      // CREATE OR REPLACE VIEW (including a WITH (security_invoker = ...) clause)
      // is additive/replaceable like a function, a guarded DROP VIEW loses
      // nothing, and ALTER VIEW SET options is data-independent. This is the
      // first migration in the chain to define views (0090 funnel observability).
      if (/^create\s+(?:or\s+replace\s+)?(?:temp(?:orary)?\s+)?(?:recursive\s+)?view\b/.test(low)) {
        ok(migration, stmt, "CREATE_VIEW", "view creation / replacement (no data; replacement is sanctioned)");
        continue;
      }
      if (/^drop\s+view\b/.test(low)) {
        if (!/\bif\s+exists\b/.test(low)) {
          red(migration, stmt, "DESTRUCTIVE_DROP_VIEW_UNGUARDED", "DROP VIEW without IF EXISTS; guard required in a forward-only chain");
        } else {
          ok(migration, stmt, "REPLACEABLE_DROP_VIEW", "DROP VIEW IF EXISTS — no data; replaceable");
        }
        continue;
      }
      if (/^alter\s+view\b/.test(low)) {
        ok(migration, stmt, "ALTER_VIEW_OK", "ALTER VIEW (e.g. SET options); no data change");
        continue;
      }

      // ── CREATE TYPE / ALTER TYPE (non-drop) ─────────────────────
      if (/^create\s+type\b/.test(low)) {
        const m = /create\s+type\s+("?[a-z0-9_.-]+"?)/i.exec(stmt);
        if (m) model.enums.add(m[1].replace(/^"|"$/g, ""));
        ok(migration, stmt, "CREATE_TYPE", "type/enum creation");
        continue;
      }
      if (/^alter\s+type\b/.test(low)) {
        if (/add\s+value\b/.test(low)) {
          ok(migration, stmt, "ALTER_TYPE_ADD_VALUE", "ALTER TYPE ADD VALUE is additive");
        } else {
          ok(migration, stmt, "ALTER_TYPE_OK", "non-destructive ALTER TYPE");
        }
        continue;
      }

      // ── CREATE SEQUENCE: only the plain additive, re-runnable form; any other sequence statement stays RED ──
      if (/^create\s+sequence\s+if\s+not\s+exists\s+screening_v2\.[a-z0-9_]+(?:\s+as\s+(?:smallint|integer|bigint))?\s*;?\s*$/.test(low)) {
        ok(migration, stmt, "CREATE_SEQUENCE", "additive sequence creation");
        continue;
      }

      // ── CREATE EXTENSION / SECURITY LABEL / misc ────────────────
      if (/^create\s+extension\b/.test(low)) {
        ok(migration, stmt, "CREATE_EXTENSION", "extension creation");
        continue;
      }

      // ── Unknown / unclassified DDL: fail-closed with an explicit note ──
      red(migration, stmt, "UNCLASSIFIED_DDL", "statement could not be classified by the contract analyzer; add an explicit rule or guard");
    }
  }

  return { model, findings };
}

// ===================================================================
// Real-migration scan (0001–0013)
// ===================================================================

async function loadRealMigrations() {
  const entries = await readdir(MIGRATION_DIR);
  const files = entries
    .filter((f) => /^\d{4}_[a-z0-9_]+\.sql$/.test(f))
    .sort();
  const loaded = [];
  for (const f of files) {
    loaded.push({ name: f, sql: await readFile(path.join(MIGRATION_DIR, f), "utf8") });
  }
  return loaded;
}

function scanMigrations(migrations) {
  const { findings } = analyzeMigrations(migrations);
  const reds = findings.filter((f) => f.level === "RED");
  return { findings, reds };
}

// ===================================================================
// In-memory negative/positive fixture self-tests
// ===================================================================

function runScannerOn(files) {
  // files: [{name, sql}]
  return scanMigrations(files);
}

function runSelfTests() {
  const results = [];
  const check = (label, cond, detail) => {
    assert.ok(cond, `${label}: ${detail}`);
    results.push(`PASS: ${label}`);
  };

  // ── 0260: CREATE SEQUENCE IF NOT EXISTS is additive; nothing else about a sequence is allowed by that rule ──
  {
    const { findings, reds } = runScannerOn([
      { name: "9160_positive_sequence.sql", sql: "create sequence if not exists screening_v2.s_new as bigint;" },
    ]);
    check("P-0260 additive sequence → OK", reds.length === 0 && findings.some((f) => f.rule === "CREATE_SEQUENCE"), "expected CREATE_SEQUENCE");
    for (const [label, sql] of [
      ["without IF NOT EXISTS", "create sequence screening_v2.s_new;"],
      ["owned by a column", "create sequence if not exists screening_v2.s_new owned by screening_v2.candidates.id;"],
      ["dropped", "drop sequence screening_v2.s_new;"],
      ["restarted", "alter sequence screening_v2.s_new restart with 1;"],
    ]) {
      const { reds: bad } = runScannerOn([{ name: "9161_negative_sequence.sql", sql }]);
      check(`N-0260 a sequence ${label} → RED`, bad.length > 0, "expected RED");
    }
  }
  // ── 0201: ALTER FUNCTION ... OWNER TO and ALTER ROLE, only for what the same migration created ──
  {
    const own = "do $$ begin if not exists (select 1 from pg_roles where rolname = 'r_reader') then create role r_reader nologin; end if; end $$;\n"
      + "create or replace function screening_v2.f_read(p text) returns json language sql stable as $f$ select '{}'::json $f$;\n";
    const { findings, reds } = runScannerOn([
      { name: "9101_positive_owner.sql", sql: own + "alter function screening_v2.f_read(text) owner to r_reader;\nalter role r_reader nologin noinherit;" },
    ]);
    check("P-0201 own function to own role → OK", reds.length === 0 && findings.some((f) => f.rule === "ALTER_FUNCTION_OWNER_OWN_ROLE") && findings.some((f) => f.rule === "ALTER_ROLE_OWN_ROLE"), "expected the narrow rules to pass");
  }
  {
    const { reds } = runScannerOn([
      { name: "9102_negative_owner_other_function.sql", sql: "do $$ begin create role r_reader nologin; end $$;\nalter function screening_v2.someone_elses(uuid) owner to r_reader;" },
    ]);
    check("N-0201a OWNER TO for a function not created here → RED", reds.some((r) => r.rule === "ALTER_FUNCTION_OWNER_UNSANCTIONED"), "expected ALTER_FUNCTION_OWNER_UNSANCTIONED");
  }
  {
    const { reds } = runScannerOn([
      { name: "9103_negative_owner_other_role.sql", sql: "create or replace function screening_v2.f_read(p text) returns json language sql stable as $f$ select '{}'::json $f$;\nalter function screening_v2.f_read(text) owner to postgres;\nalter role authenticator superuser;\ndo $$ begin create role r_other nologin; end $$;\nalter role r_other nologin bypassrls;" },
    ]);
    check("N-0201b OWNER TO a role not created here, and ALTER ROLE of another role → RED",
      reds.some((r) => r.rule === "ALTER_FUNCTION_OWNER_UNSANCTIONED") && reds.some((r) => r.rule === "ALTER_ROLE_UNSANCTIONED"), "expected both unsanctioned rules");
  }

  // ── Negative fixtures: must be RED (prove the gate is not vacuous) ──
  {
    const { reds } = runScannerOn([
      { name: "9001_negative_drop_table.sql", sql: "drop table screening_v2.candidates;" },
    ]);
    check("N1 DROP TABLE → RED", reds.some((r) => r.rule === "DESTRUCTIVE_DROP_TABLE"), "expected DESTRUCTIVE_DROP_TABLE");
  }
  {
    const { reds } = runScannerOn([
      { name: "0001_base.sql", sql: "create table screening_v2.candidates (id uuid primary key, email text not null);" },
      { name: "9002_negative_drop_column.sql", sql: "alter table screening_v2.candidates drop column email;" },
    ]);
    check("N2 DROP COLUMN → RED", reds.some((r) => r.rule === "DESTRUCTIVE_DROP_COLUMN"), "expected DESTRUCTIVE_DROP_COLUMN");
  }
  {
    const { reds } = runScannerOn([
      { name: "9003_negative_unknown_table.sql", sql: "alter table screening_v2.no_such_table add column x integer;" },
    ]);
    check("N3 unknown table → RED", reds.some((r) => r.rule === "CONTRACT_UNKNOWN_TABLE"), "expected CONTRACT_UNKNOWN_TABLE");
  }
  {
    const { reds } = runScannerOn([
      { name: "0001_base.sql", sql: "create table screening_v2.candidates (id uuid primary key);" },
      { name: "9004_negative_duplicate_create.sql", sql: "create table screening_v2.candidates (id uuid primary key);" },
    ]);
    check("N4 duplicate CREATE TABLE → RED", reds.some((r) => r.rule === "DUPLICATE_CREATE_TABLE"), "expected DUPLICATE_CREATE_TABLE");
  }
  {
    const { reds } = runScannerOn([
      { name: "0001_base.sql", sql: "create table screening_v2.roles (id uuid primary key, name text not null);" },
      { name: "9005_negative_alter_type.sql", sql: "alter table screening_v2.roles alter column name type varchar(5000);" },
    ]);
    check("N5 ALTER COLUMN TYPE → RED", reds.some((r) => r.rule === "DESTRUCTIVE_ALTER_COLUMN_TYPE"), "expected DESTRUCTIVE_ALTER_COLUMN_TYPE");
  }
  {
    const { reds } = runScannerOn([
      { name: "0001_base.sql", sql: "create table screening_v2.roles (id uuid primary key, name text not null);" },
      { name: "9006_negative_drop_constraint.sql", sql: "alter table screening_v2.roles drop constraint chk_roles_something;" },
    ]);
    check("N6 unguarded DROP CONSTRAINT → RED", reds.some((r) => r.rule === "DESTRUCTIVE_DROP_CONSTRAINT_UNGUARDED"), "expected DESTRUCTIVE_DROP_CONSTRAINT_UNGUARDED");
  }
  {
    const { reds } = runScannerOn([
      { name: "9007_negative_truncate.sql", sql: "truncate screening_v2.transcript_events;" },
    ]);
    check("N7 TRUNCATE → RED", reds.some((r) => r.rule === "DESTRUCTIVE_TRUNCATE"), "expected DESTRUCTIVE_TRUNCATE");
  }
  {
    const { reds } = runScannerOn([
      { name: "0001_base.sql", sql: "create table screening_v2.transcript_events (id uuid primary key, session_id uuid); create index idx_transcript_events_seq on screening_v2.transcript_events (session_id);" },
      { name: "9008_negative_drop_index.sql", sql: "drop index screening_v2.idx_transcript_events_seq;" },
    ]);
    check("N8 DROP INDEX → RED", reds.some((r) => r.rule === "DESTRUCTIVE_DROP_INDEX"), "expected DESTRUCTIVE_DROP_INDEX");
  }

  // ── Positive (sanctioned) fixtures: must be OK / not RED ──
  {
    const { reds, findings } = runScannerOn([
      { name: "0001_base.sql", sql: "create table screening_v2.roles (id uuid primary key, name text not null);" },
      { name: "0002_policy_hardening.sql", sql: "drop policy if exists \"anon read roles\" on screening_v2.roles;" },
    ]);
    check("P1 guarded policy drop → not RED", reds.length === 0, `unexpected reds: ${JSON.stringify(reds.map((r) => r.rule))}`);
    check("P1 sanctioned drop tracked as OK", findings.some((f) => f.rule === "REPLACEABLE_DROP_POLICY"), "expected REPLACEABLE_DROP_POLICY");
  }
  // ALTER POLICY (0240): the row test of a known policy only.
  {
    const base = {
      name: "0001_base.sql",
      sql: "create table screening_v2.roles (id uuid primary key); create policy \"scoped read roles\" on screening_v2.roles for select to authenticated using (false);",
    };
    const scan = (sql) => runScannerOn([base, { name: "0002_alter_policy.sql", sql }]);
    const good = scan("alter policy \"scoped read roles\" on screening_v2.roles using ((select screening_v2.f()));");
    check("P12 ALTER POLICY row test of a known policy → not RED", good.reds.length === 0, JSON.stringify(good.reds.map((r) => r.rule)));
    check("P12 ALTER POLICY tracked as OK", good.findings.some((f) => f.rule === "ALTER_POLICY"), "expected ALTER_POLICY");
    for (const [label, sql, rule] of [
      ["N14a a policy nobody created", "alter policy \"scoped read jobs\" on screening_v2.roles using (true);", "CONTRACT_UNKNOWN_POLICY"],
      ["N14b an unknown table", "alter policy \"scoped read roles\" on screening_v2.jobs using (true);", "CONTRACT_UNKNOWN_TABLE"],
      ["N14c a policy dropped before", "drop policy if exists \"scoped read roles\" on screening_v2.roles; alter policy \"scoped read roles\" on screening_v2.roles using (true);", "CONTRACT_UNKNOWN_POLICY"],
      ["N14d the roles", "alter policy \"scoped read roles\" on screening_v2.roles to public using (true);", "ALTER_POLICY_NOT_ROW_TEST"],
      ["N14e a rename", "alter policy \"scoped read roles\" on screening_v2.roles rename to \"x\";", "ALTER_POLICY_NOT_ROW_TEST"],
    ]) check(`${label} → RED`, scan(sql).reds.some((r) => r.rule === rule), `expected ${rule}`);
  }
  {
    const { reds } = runScannerOn([
      { name: "0001_base.sql", sql: "create table if not exists screening_v2.roles (id uuid primary key);" },
      { name: "0002_guarded_recreate.sql", sql: "create table if not exists screening_v2.roles (id uuid primary key);" },
    ]);
    check("P2 guarded duplicate CREATE → not RED", reds.length === 0, `unexpected reds: ${JSON.stringify(reds.map((r) => r.rule))}`);
  }
  {
    const { reds } = runScannerOn([
      { name: "0001_base.sql", sql: "create table screening_v2.roles (id uuid primary key);" },
      { name: "0002_add_column_guarded.sql", sql: "alter table screening_v2.roles add column if not exists description text;" },
    ]);
    check("P3 guarded ADD COLUMN → not RED", reds.length === 0, `unexpected reds: ${JSON.stringify(reds.map((r) => r.rule))}`);
  }
  {
    const { reds } = runScannerOn([
      { name: "0001_base.sql", sql: "create table screening_v2.roles (id uuid primary key, status text);" },
      { name: "0002_default_change.sql", sql: "alter table screening_v2.roles alter column status set default 'created';" },
    ]);
    check("P4 SET DEFAULT → not RED", reds.length === 0, `unexpected reds: ${JSON.stringify(reds.map((r) => r.rule))}`);
  }
  {
    const { reds } = runScannerOn([
      { name: "0001_base.sql", sql: "create table screening_v2.roles (id uuid primary key);" },
      { name: "0002_drop_trigger_guarded.sql", sql: "drop trigger if exists trg_roles_updated on screening_v2.roles; create trigger trg_roles_updated before update on screening_v2.roles for each row execute function screening_v2.set_updated();" },
    ]);
    check("P5 guarded trigger drop+recreate → not RED", reds.length === 0, `unexpected reds: ${JSON.stringify(reds.map((r) => r.rule))}`);
  }
  {
    const { reds, findings } = runScannerOn([
      { name: "0001_base.sql", sql: "create table screening_v2.roles (id uuid primary key);" },
      { name: "0002_trigger.sql", sql: "create trigger trg_roles_updated before update on screening_v2.roles for each row execute function screening_v2.touch();" },
      { name: "0003_trigger_replaced.sql", sql: "create or replace trigger trg_roles_updated before update on screening_v2.roles for each row when (old.id is distinct from new.id) execute function screening_v2.touch();" },
    ]);
    check("P5b CREATE OR REPLACE TRIGGER on a known table → not RED", reds.length === 0, `unexpected reds: ${JSON.stringify(reds.map((r) => r.rule))}`);
    check("P5b the replace form is tracked as trigger creation", findings.filter((f) => f.rule === "CREATE_TRIGGER").length === 2, "expected two CREATE_TRIGGER findings");
  }
  {
    const { reds } = runScannerOn([
      { name: "0001_base.sql", sql: "create table screening_v2.roles (id uuid primary key);" },
      { name: "0002_trigger_unknown.sql", sql: "create or replace trigger trg_x before update on screening_v2.nowhere for each row execute function screening_v2.touch();" },
    ]);
    check("N-trigger CREATE OR REPLACE TRIGGER on an unknown table → RED", reds.some((r) => r.rule === "CONTRACT_UNKNOWN_TABLE"), `reds: ${JSON.stringify(reds.map((r) => r.rule))}`);
  }
  {
    // 0026 pattern: additive nullable column, guarded CHECK drop+recreate,
    // guarded DROP FUNCTION of an old overload, CREATE OR REPLACE with a
    // new DEFAULT final argument, then grants. All must stay non-RED.
    const { reds, findings } = runScannerOn([
      { name: "0001_base.sql", sql: "create table screening_v2.call_sessions (id uuid primary key); create table screening_v2.transcript_turns (id uuid primary key);" },
      { name: "0025_finalizer.sql", sql: "create or replace function screening_v2.finalize_authoritative_recording(uuid,text,text,bigint,text,text) returns jsonb language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$ begin return jsonb_build_object('status','ok'); end; $$; grant execute on function screening_v2.finalize_authoritative_recording(uuid,text,text,bigint,text,text) to service_role;" },
      { name: "0026_timing.sql", sql: "alter table screening_v2.call_sessions add column if not exists recording_egress_started_at_ms bigint; alter table screening_v2.call_sessions drop constraint if exists chk_call_sessions_recording_egress_started_at_ms; alter table screening_v2.call_sessions add constraint chk_call_sessions_recording_egress_started_at_ms check (recording_egress_started_at_ms is null or (recording_egress_started_at_ms > 0 and recording_egress_started_at_ms < 4102444800000)) not valid; alter table screening_v2.call_sessions validate constraint chk_call_sessions_recording_egress_started_at_ms; alter table screening_v2.transcript_turns add column if not exists turn_started_at_ms bigint; drop function if exists screening_v2.finalize_authoritative_recording(uuid,text,text,bigint,text,text); create or replace function screening_v2.finalize_authoritative_recording(uuid,text,text,bigint,text,text,bigint default null) returns jsonb language plpgsql security definer set search_path = pg_catalog, screening_v2 as $$ begin return jsonb_build_object('status','ok'); end; $$; revoke all on function screening_v2.finalize_authoritative_recording(uuid,text,text,bigint,text,text,bigint) from public, anon, authenticated; grant execute on function screening_v2.finalize_authoritative_recording(uuid,text,text,bigint,text,text,bigint) to service_role;" },
    ]);
    check("P6 0026 pattern (timing columns + guarded overload replacement) → not RED", reds.length === 0, `unexpected reds: ${JSON.stringify(reds.map((r) => r.rule))}`);
    check("P6 function replacement tracked as sanctioned", findings.some((f) => f.rule === "REPLACEABLE_DROP_FUNCTION") && findings.some((f) => f.rule === "CREATE_FUNCTION"), "expected REPLACEABLE_DROP_FUNCTION + CREATE_FUNCTION");
  }
  {
    // 0090 pattern: the first VIEWS in the chain. CREATE OR REPLACE VIEW with a
    // WITH (security_invoker = ...) clause, a guarded DROP VIEW, and ALTER VIEW
    // SET must all be non-RED (a view carries no data, re-created wholesale).
    const { reds, findings } = runScannerOn([
      { name: "0090_views.sql", sql: "create or replace view screening_v2.v_funnel_intake\n  with (security_invoker = true) as\n  select c.id::text as entity_id from screening_v2.candidates c; drop view if exists screening_v2.v_old_funnel; alter view screening_v2.v_funnel_intake set (security_invoker = true);" },
    ]);
    check("P7 CREATE OR REPLACE VIEW (security_invoker) + guarded drop + alter → not RED", reds.length === 0, `unexpected reds: ${JSON.stringify(reds.map((r) => r.rule))}`);
    check("P7 view creation tracked as sanctioned", findings.some((f) => f.rule === "CREATE_VIEW"), "expected CREATE_VIEW");
  }
  {
    const { reds } = runScannerOn([
      { name: "9009_negative_drop_view.sql", sql: "drop view screening_v2.v_funnel_intake;" },
    ]);
    check("N9 unguarded DROP VIEW → RED", reds.some((r) => r.rule === "DESTRUCTIVE_DROP_VIEW_UNGUARDED"), "expected DESTRUCTIVE_DROP_VIEW_UNGUARDED");
  }

  // ── 0112 (E1) index-narrow sanction: exact, comment-proof, ordered ──
  // A base chain that creates the table-wide index the way 0107 did, so a
  // DROP of it is DESTRUCTIVE_DROP_INDEX unless the 0112 branch sanctions it.
  {
    const base = [
      { name: "0001_base.sql", sql: "create table screening_v2.call_sessions (id uuid primary key, status text not null, phone_engagement_id uuid);" },
      { name: "0107_phone_attempt_evidence.sql", sql: "create unique index if not exists uq_call_sessions_phone_engagement\n  on screening_v2.call_sessions (phone_engagement_id)\n  where phone_engagement_id is not null; create unique index if not exists uq_call_sessions_other_claim\n  on screening_v2.call_sessions (phone_engagement_id)\n  where phone_engagement_id is not null;" },
    ];
    const MARKER = "-- INDEX-NARROW SANCTION (E1)\n-- prose only: the engagement claim index is narrowed to live sessions.\n";
    const DROP = "drop index if exists screening_v2.uq_call_sessions_phone_engagement;\n";
    const createWith = (predicate, name = "uq_call_sessions_phone_engagement") =>
      `create unique index if not exists ${name}\n  on screening_v2.call_sessions (phone_engagement_id)\n  where ${predicate};\n`;
    const LIVE = "phone_engagement_id is not null and status in ('created', 'waiting', 'in_progress')";
    const PLAIN = "create index if not exists idx_call_sessions_phone_engagement\n  on screening_v2.call_sessions (phone_engagement_id)\n  where phone_engagement_id is not null;\n";
    const scan = (name, sql) => runScannerOn([...base, { name, sql }]);
    const dropIsRed = ({ reds }) => reds.some((r) => r.rule === "DESTRUCTIVE_DROP_INDEX");

    {
      const res = scan("0112_phone_dial_orchestration_hardening.sql", "set local lock_timeout = '10s';\n" + MARKER + DROP + createWith(LIVE) + PLAIN);
      check("P8 0112 live-only re-create (marker + DROP then exact CREATE) → not RED", res.reds.length === 0, `unexpected reds: ${JSON.stringify(res.reds.map((r) => r.rule))}`);
      check("P8 0112 drop tracked as sanctioned REPLACEABLE_DROP_INDEX", res.findings.some((f) => f.migration.startsWith("0112_") && f.rule === "REPLACEABLE_DROP_INDEX"), "expected REPLACEABLE_DROP_INDEX");
      check("P8 0112 additive non-unique index classifies CREATE_INDEX", res.findings.some((f) => f.migration.startsWith("0112_") && f.rule === "CREATE_INDEX" && /idx_call_sessions_phone_engagement/.test(f.stmt)), "expected CREATE_INDEX for idx_call_sessions_phone_engagement");
    }
    const mutants = [
      ["M1 no status conjunct", "0112_x.sql", MARKER + DROP + createWith("phone_engagement_id is not null")],
      ["M2 live predicate only in a -- comment",
        "0112_x.sql",
        // AFTER the DROP, so only comment-stripping (not the ordering check)
        // can reject it.
        MARKER + DROP + "-- " + createWith(LIVE).replace(/\n/g, " ") + "\n" + createWith("phone_engagement_id is not null")],
      ["M3 CREATE before DROP", "0112_x.sql", MARKER + createWith(LIVE) + DROP],
      ["M4 predicate in a different statement",
        "0112_x.sql",
        MARKER + DROP + createWith("phone_engagement_id is not null") + "comment on index screening_v2.uq_call_sessions_phone_engagement is 'status in (''created'', ''waiting'', ''in_progress'')';\n"],
      ["M5 status list widened to include 'completed'", "0112_x.sql", MARKER + DROP + createWith("phone_engagement_id is not null and status in ('created', 'waiting', 'in_progress', 'completed')")],
      ["M6 different migration number (0113_)", "0113_x.sql", MARKER + DROP + createWith(LIVE)],
      ["M7a different index name re-created", "0112_x.sql", MARKER + DROP + createWith(LIVE, "uq_call_sessions_phone_engagement_live")],
      ["M7b a different (known) index dropped",
        "0112_x.sql",
        MARKER + "drop index if exists screening_v2.uq_call_sessions_other_claim;\n" + createWith(LIVE, "uq_call_sessions_other_claim")],
      ["M8 no sanction marker", "0112_x.sql", DROP + createWith(LIVE)],
      ["M9 live list re-widened by a trailing OR", "0112_x.sql", MARKER + DROP + createWith(LIVE + " or status = 'completed'")],
    ];
    for (const [label, name, sql] of mutants) {
      check(`${label} → RED`, dropIsRed(scan(name, sql)), "expected DESTRUCTIVE_DROP_INDEX");
    }
  }

  // ── 0263 double indexes: only with the UNIQUE constraint on the same columns in the chain ──
  {
    const T = "create table screening_v2.transcript_turns (id uuid primary key, session_id uuid not null, turn_index integer not null, spoken_at timestamptz";
    const base = ({ index = "create index if not exists idx_v2_turns_session on screening_v2.transcript_turns(session_id, turn_index);", unique = "session_id, turn_index", inline = false, more = "" } = {}) => [
      { name: "0001_base.sql", sql: `${T}${inline ? `, constraint uq_turns unique (${unique})` : ""});\n${index}\ncreate index if not exists idx_v2_other on screening_v2.transcript_turns(session_id, turn_index);` },
      { name: "0004_base.sql", sql: `${inline || !unique ? "" : `alter table screening_v2.transcript_turns\n  add constraint uq_turns unique (${unique});`}\n${more}` },
    ];
    const MARKER = "-- DOUBLE-INDEX SANCTION: prose only.\n";
    const DROP = "drop index if exists screening_v2.idx_v2_turns_session;\n";
    const scan = (chain, name = "0263_x.sql", sql = MARKER + DROP) => runScannerOn([...chain, { name, sql }]);
    for (const [label, chain] of [["added by ALTER TABLE", base()], ["inside CREATE TABLE", base({ inline: true })]]) {
      const res = scan(chain);
      check(`P-0263 double index, constraint ${label} → OK`, res.reds.length === 0 && res.findings.some((f) => f.rule === "REDUNDANT_DROP_INDEX"), JSON.stringify(res.reds.map((r) => r.rule)));
    }
    const wrong = [
      ["no UNIQUE constraint", base({ unique: "" })],
      ["constraint on fewer columns", base({ unique: "session_id" })],
      ["constraint on the columns in another order", base({ unique: "turn_index, session_id" })],
      ["constraint on other columns inside CREATE TABLE", base({ inline: true, unique: "session_id, spoken_at" })],
      ["the index has a WHERE", base({ index: "create index if not exists idx_v2_turns_session on screening_v2.transcript_turns(session_id, turn_index) where spoken_at is not null;" })],
      ["the index has a direction", base({ index: "create index if not exists idx_v2_turns_session on screening_v2.transcript_turns(session_id, turn_index desc);" })],
      ["the index includes a column", base({ index: "create index if not exists idx_v2_turns_session on screening_v2.transcript_turns(session_id, turn_index) include (spoken_at);" })],
      ["the index is another kind", base({ index: "create index if not exists idx_v2_turns_session on screening_v2.transcript_turns using hash (session_id);", unique: "session_id" })],
      ["the index is itself unique", base({ index: "create unique index if not exists idx_v2_turns_session on screening_v2.transcript_turns(session_id, turn_index);" })],
      ["another migration number", base(), "0264_x.sql"],
      ["another index", base(), "0263_x.sql", MARKER + "drop index if exists screening_v2.idx_v2_other;\n"],
      ["no marker", base(), "0263_x.sql", DROP],
      ["no IF EXISTS", base(), "0263_x.sql", MARKER + "drop index screening_v2.idx_v2_turns_session;\n"],
    ];
    for (const [label, ...args] of wrong) {
      check(`N-0263 ${label} → RED`, scan(...args).reds.some((r) => r.rule === "DESTRUCTIVE_DROP_INDEX"), "expected DESTRUCTIVE_DROP_INDEX");
    }
    const dropped = scan(base({ more: "alter table screening_v2.transcript_turns drop constraint if exists uq_turns;" }));
    check("N-0263 the constraint was dropped in between → RED", dropped.reds.some((r) => r.migration.startsWith("0263_") && r.rule === "DESTRUCTIVE_DROP_INDEX"), "expected DESTRUCTIVE_DROP_INDEX");
  }

  // ── 0143 (M035 S01) public-booking Ashby ids: exact, comment-proof, ordered ──
  // A base chain with the three NOT NULL Ashby id columns the way 0142 created them, so a DROP NOT
  // NULL of any of them is DESTRUCTIVE_DROP_NOT_NULL unless the 0143 branch sanctions it.
  {
    const base = [
      { name: "0001_base.sql", sql: "create table screening_v2.candidates (id uuid primary key, email text not null);" },
      { name: "0142_r1_meet_bookings.sql", sql: "create table if not exists screening_v2.r1_meet_bookings (ashby_interview_event_id uuid not null, ashby_schedule_id text not null, ashby_application_id text not null, ashby_scheduled_by_user_id text not null, id uuid primary key);" },
    ];
    const T = "alter table screening_v2.r1_meet_bookings\n  ";
    const HEAD = "set local lock_timeout = '10s';\n" +
      T + "add column if not exists source text not null default 'ashby'\n  constraint chk_r1_meet_bookings_source\n  check (source in ('ashby', 'public_page'));\n" +
      T + "drop constraint if exists chk_r1_meet_bookings_source_ids;\n";
    const ASHBY = "(source = 'ashby'\n      and ashby_interview_event_id is not null\n      and ashby_schedule_id is not null\n      and ashby_scheduled_by_user_id is not null)";
    const PUBLIC = "(source = 'public_page'\n      and ashby_interview_event_id is null\n      and ashby_schedule_id is null\n      and ashby_scheduled_by_user_id is null)";
    const checkOf = (body) => T + `add constraint chk_r1_meet_bookings_source_ids check (\n    ${body}\n  ) not valid;\n`;
    const CHECK = checkOf(`${ASHBY}\n    or ${PUBLIC}`);
    const VALIDATE = T + "validate constraint chk_r1_meet_bookings_source_ids;\n";
    const MARKER = "-- R1-MEET-PUBLIC-IDS SANCTION: prose only; public rows have no Ashby event, schedule or scheduler.\n";
    const dropOf = (col) => T + `alter column ${col} drop not null;\n`;
    const DROPS = dropOf("ashby_interview_event_id") + dropOf("ashby_schedule_id") + dropOf("ashby_scheduled_by_user_id");
    const FILE = "0143_r1_meet_public_bookings.sql";
    const scan = (name, sql) => runScannerOn([...base, { name, sql }]);
    const dropIsRed = ({ reds }) => reds.some((r) => r.rule === "DESTRUCTIVE_DROP_NOT_NULL");

    {
      const res = scan(FILE, HEAD + CHECK + VALIDATE + MARKER + DROPS);
      check("P9 0143 three Ashby id drops behind the validated source_ids CHECK → not RED", res.reds.length === 0, `unexpected reds: ${JSON.stringify(res.reds.map((r) => r.rule))}`);
      const sanctioned = res.findings.filter((f) => f.migration === FILE && f.rule === "SANCTIONED_DROP_NOT_NULL");
      check("P9 0143 exactly three drops tracked as SANCTIONED_DROP_NOT_NULL", sanctioned.length === 3, `got ${sanctioned.length}`);
    }
    const mutants = [
      ["N10a no sanction marker", FILE, HEAD + CHECK + VALIDATE + DROPS],
      ["N10b different migration (0144_x.sql)", "0144_x.sql", HEAD + CHECK + VALIDATE + MARKER + DROPS],
      ["N10c ashby_application_id dropped too", FILE, HEAD + CHECK + VALIDATE + MARKER + DROPS + dropOf("ashby_application_id")],
      ["N10d the CHECK placed after the drops", FILE, HEAD + MARKER + DROPS + CHECK + VALIDATE],
      ["N10e the CHECK only inside a -- comment",
        FILE,
        HEAD + "-- " + CHECK.replace(/\n/g, " ") + "\n" + VALIDATE + MARKER + DROPS],
      ["N10f another table's NOT NULL dropped in the 0143 file",
        FILE,
        HEAD + CHECK + VALIDATE + MARKER + DROPS + "alter table screening_v2.candidates alter column email drop not null;\n"],
      ["N10g the CHECK lacks the public_page branch", FILE, HEAD + checkOf(ASHBY) + VALIDATE + MARKER + DROPS],
      ["N10h two columns in one statement",
        FILE,
        HEAD + CHECK + VALIDATE + MARKER + T + "alter column ashby_interview_event_id drop not null,\n  alter column ashby_schedule_id drop not null;\n"],
      ["N10i the CHECK is never validated", FILE, HEAD + CHECK + MARKER + DROPS],
      ["N10j the CHECK widened by a trailing OR", FILE, HEAD + checkOf(`${ASHBY}\n    or ${PUBLIC}\n    or source = 'other'`) + VALIDATE + MARKER + DROPS],
      // S01-R5: the CHECK must SURVIVE the drops, to the end of the file.
      ["N10k the CHECK dropped again after the drops", FILE,
        HEAD + CHECK + VALIDATE + MARKER + DROPS + T + "drop constraint if exists chk_r1_meet_bookings_source_ids;\n"],
      ["N10l the CHECK renamed after the drops", FILE,
        HEAD + CHECK + VALIDATE + MARKER + DROPS + T + "rename constraint chk_r1_meet_bookings_source_ids to chk_x_old;\n"],
      ["N10m the CHECK dropped as the second subcommand of a statement", FILE,
        HEAD + CHECK + VALIDATE + MARKER + DROPS + T + "drop constraint if exists chk_x_other,\n  drop constraint if exists chk_r1_meet_bookings_source_ids;\n"],
    ];
    for (const [label, name, sql] of mutants) {
      check(`${label} → RED`, dropIsRed(scan(name, sql)), "expected DESTRUCTIVE_DROP_NOT_NULL");
    }
    const guardIsRed = ({ reds }) => reds.some((r) => r.rule === "DESTRUCTIVE_DROP_CONSTRAINT" && /chk_r1_meet_bookings_source_ids/.test(r.stmt));
    for (const [label, name, sql] of mutants.filter(([label]) => /^N10[klm] /.test(label))) {
      check(`${label} → the guard removal itself is RED`, guardIsRed(scan(name, sql)), "expected DESTRUCTIVE_DROP_CONSTRAINT on the guard");
    }
    {
      const res = scan(FILE, HEAD + CHECK + VALIDATE + MARKER + DROPS);
      check("P9 0143 the guarded swap's drop if exists (before the add) is not RED",
        !guardIsRed(res), `unexpected reds: ${JSON.stringify(res.reds.map((r) => r.rule))}`);
    }
    // A LATER migration (after the sanctioned 0143) may drop the guard only to re-add it exactly.
    const chain0143 = [...base, { name: FILE, sql: HEAD + CHECK + VALIDATE + MARKER + DROPS }];
    {
      const res = runScannerOn([...chain0143, { name: "0144_x.sql", sql: T + "drop constraint if exists chk_r1_meet_bookings_source_ids;\n" }]);
      check("N11 a later migration drops chk_r1_meet_bookings_source_ids → RED",
        res.reds.some((r) => r.migration === "0144_x.sql" && r.rule === "DESTRUCTIVE_DROP_CONSTRAINT"),
        `got ${JSON.stringify(res.reds.map((r) => `${r.migration}:${r.rule}`))}`);
    }
    {
      const res = runScannerOn([...chain0143, { name: "0144_x.sql", sql: T + "drop constraint if exists chk_r1_meet_bookings_source_ids;\n" + checkOf(`${ASHBY}\n    or ${PUBLIC}\n    or source = 'other'`) + VALIDATE }]);
      check("N12 a later migration re-adds the guard widened → RED",
        res.reds.some((r) => r.migration === "0144_x.sql" && r.rule === "DESTRUCTIVE_DROP_CONSTRAINT"),
        `got ${JSON.stringify(res.reds.map((r) => `${r.migration}:${r.rule}`))}`);
    }
    {
      const res = runScannerOn([...chain0143, { name: "0144_x.sql", sql: T + "drop constraint if exists chk_r1_meet_bookings_source_ids;\n" + CHECK + VALIDATE }]);
      check("P10 a later migration that drops the guard and re-adds it exactly, validated → not RED",
        res.reds.length === 0, `unexpected reds: ${JSON.stringify(res.reds.map((r) => `${r.migration}:${r.rule}`))}`);
    }
  }

  // ── 0213 (M042 Christy) partner phone rows: exact, comment-proof, ordered ──
  {
    const FILE = "0213_hiku_ashby_christy.sql";
    const base = [{ name: "0165_partner.sql", sql:
      "create table screening_v2.partner_assessments (id uuid primary key, product text not null, candidate_id uuid not null, connection_id uuid not null);\n" +
      "create table screening_v2.partner_assessment_types (id uuid primary key, product text not null, role_id uuid not null);\n" }];
    const MARK = "-- PARTNER-PHONE-NULLS SANCTION\n";
    const part = (table, column, check) => {
      const T = `alter table screening_v2.${table} `;
      return {
        add: `${T}add constraint ${check} check (${column} is not null or product = 'phone') not valid;\n`,
        validate: `${T}validate constraint ${check};\n`,
        drop: `${T}alter column ${column} drop not null;\n`,
        remove: `${T}drop constraint if exists ${check};\n`,
      };
    };
    const A = part("partner_assessments", "candidate_id", "chk_partner_assessments_candidate_or_phone");
    const B = part("partner_assessment_types", "role_id", "chk_partner_assessment_types_role");
    const scan = (name, sql) => scanMigrations([...base, { name, sql }]);
    const isRed = ({ reds }) => reds.some((r) => r.rule === "DESTRUCTIVE_DROP_NOT_NULL");
    const good = scan(FILE, MARK + A.add + A.validate + A.drop + B.add + B.validate + B.drop);
    check("P11 0213 two phone-row nulls behind their validated CHECKs → not RED", good.reds.length === 0, JSON.stringify(good.reds.map((r) => r.rule)));
    check("P11 0213 exactly two drops tracked as SANCTIONED_DROP_NOT_NULL",
      good.findings.filter((f) => f.migration === FILE && f.rule === "SANCTIONED_DROP_NOT_NULL").length === 2, "expected 2");
    const mutants = [
      ["N13a no sanction marker", FILE, A.add + A.validate + A.drop],
      ["N13b different migration (0214_x.sql)", "0214_x.sql", MARK + A.add + A.validate + A.drop],
      ["N13c another column of the table", FILE, MARK + A.add + A.validate + A.drop.replace("candidate_id", "connection_id")],
      ["N13d the CHECK placed after the drop", FILE, MARK + A.drop + A.add + A.validate],
      ["N13e the CHECK only inside a comment", FILE, MARK + "-- " + A.add + "-- " + A.validate + A.drop],
      ["N13f the CHECK never validated", FILE, MARK + A.add + A.drop],
      ["N13g the CHECK widened by a trailing OR", FILE, MARK + A.add.replace("'phone')", "'phone' or product = 'r1')") + A.validate + A.drop],
      ["N13h the CHECK dropped again after the drop", FILE, MARK + A.add + A.validate + A.drop + A.remove],
      ["N13i two columns in one statement", FILE, MARK + A.add + A.validate + A.drop.replace(";", ", alter column connection_id drop not null;")],
      ["N13j the other table's CHECK only", FILE, MARK + B.add + B.validate + A.drop],
    ];
    for (const [label, name, sql] of mutants) check(`${label} → RED`, isRed(scan(name, sql)), "expected DESTRUCTIVE_DROP_NOT_NULL");
  }

  return results;
}

// ===================================================================
// On-disk seeded negative fixture (prove red against a real file)
// ===================================================================

async function runOnDiskNegativeFixtures() {
  // A directory with an intentionally-incompatible migration. The analyzer
  // must flag it RED. This is the "seed negative incompatible migration"
  // negative control: a reviewer can re-run the analyzer over the fixture
  // directory and watch it fail closed.
  const entries = await readdir(FIXTURE_DIR);
  const files = entries
    .filter((f) => f.endsWith(".sql"))
    .sort()
    .map((f) => ({ name: f, sql: null }));
  const loaded = [];
  for (const f of files) {
    loaded.push({ name: f.name, sql: await readFile(path.join(FIXTURE_DIR, f.name), "utf8") });
  }
  const { reds } = scanMigrations(loaded);
  const expected = new Set(["DESTRUCTIVE_DROP_TABLE", "DESTRUCTIVE_DROP_COLUMN", "CONTRACT_UNKNOWN_TABLE", "DESTRUCTIVE_ALTER_COLUMN_TYPE"]);
  const found = new Set(reds.map((r) => r.rule));
  for (const rule of expected) {
    assert.ok(found.has(rule), `on-disk negative fixture did not trigger ${rule}; reds: ${JSON.stringify(reds.map((r) => r.rule))}`);
  }
  console.log(`PASS: on-disk negative fixtures flagged ${reds.length} RED finding(s): ${[...new Set(reds.map((r) => r.rule))].join(", ")}`);
  return reds.length > 0;
}

// ===================================================================
// Main
// ===================================================================

async function main() {
  let failures = 0;
  const pass = (msg) => console.log(`PASS: ${msg}`);
  const fail = (msg) => {
    failures += 1;
    console.error(`FAIL: ${msg}`);
  };

  // 1. Real migrations scan (0001–0013)
  const migrations = await loadRealMigrations();
  if (migrations.length === 0) {
    fail("no migrations found under app/supabase/migrations");
    process.exit(1);
  }
  const { findings, reds } = scanMigrations(migrations);
  console.log(`\n=== TST-15 migration contract scan: ${migrations.length} migrations, ${findings.length} statements classified ===`);
  const byMigration = new Map();
  for (const f of findings) {
    if (!byMigration.has(f.migration)) byMigration.set(f.migration, []);
    byMigration.get(f.migration).push(f);
  }
  for (const [mig, fs] of byMigration) {
    const r = fs.filter((f) => f.level === "RED").length;
    console.log(`  ${mig}: ${fs.length} statements, ${r} RED`);
    if (r > 0) {
      for (const f of fs.filter((x) => x.level === "RED")) {
        console.error(`    RED [${f.rule}] ${f.message}\n         SQL: ${f.stmt}`);
      }
    }
  }
  if (reds.length > 0) {
    fail(`${reds.length} RED destructive/compatibility finding(s) in committed migrations`);
  } else {
    pass(`all ${migrations.length} committed migrations pass the destructive-change + contract-continuity gate`);
  }

  // 2. In-memory self-tests (negative + positive)
  console.log("\n=== TST-15 self-tests (in-memory fixtures) ===");
  const selfTestResults = runSelfTests();
  for (const r of selfTestResults) console.log(`  ${r}`);

  // 3. On-disk seeded negative fixture (prove red against a real file)
  if (!args.has("--scan-only")) {
    console.log("\n=== TST-15 on-disk seeded negative fixture ===");
    try {
      const redCount = await runOnDiskNegativeFixtures();
      if (redCount > 0) pass("seeded negative incompatible migration was flagged RED as designed");
      else fail("seeded negative incompatible migration was NOT flagged (gate is vacuous)");
    } catch (err) {
      fail(`on-disk negative fixture failed: ${err.message}`);
    }
  }

  // 4. Summary
  if (args.has("--list-fixtures")) {
    console.log("\nOn-disk negative fixture directory: scripts/__fixtures__/migrate-rollback/");
    console.log("Re-run: node scripts/migrate-rollback.test.mjs --scan-only <fixture-dir>");
  }

  if (failures > 0) {
    console.error(`\nmigrate-rollback verifier FAILED (${failures} failure(s)). Gate is RED — fail-closed.`);
    process.exit(1);
  }
  console.log("\nmigrate-rollback verifier PASSED: committed migrations are contract-continuous and free of destructive/unreversible DDL; seeded negative fixtures fail as designed.");
  process.exit(0);
}

main().catch((err) => {
  console.error("migrate-rollback verifier crashed:", err);
  process.exit(2);
});
