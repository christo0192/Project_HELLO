import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { DragEvent, MouseEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { api, ApiError } from "../api";
import {
  BOT_TYPES,
  SCREENING_CATEGORY_LABELS,
  UNCATEGORISED_SECTION_LABEL,
  botTypeLabel,
  isPersonalisedCategory,
  questionTag,
  sectionHeading,
} from "../types";
import type { BotType, Role, RoleInput, RoleQuestionPartsEntry, ScreeningCategory, ScreeningQuestion } from "../types";
import {
  UNKNOWN_SECTION_LABEL,
  bucketLabel,
  insertAfter,
  moveQuestionTo,
  nextQuestionId,
  normaliseQuestionIds,
  stepQuestion,
  withCategory,
} from "../lib/question-order";
import {
  Button,
  EmptyPanel,
  ErrorPanel,
  Field,
  GlassPanel,
  InlineNotice,
  LoadingPanel,
  PAGE_SIZES,
  PageHeader,
  Pagination,
  SectionHeader,
  Combobox,
  SegmentedControl,
  SlideOver,
  TextArea,
  TextField,
  cx,
  usePagination,
} from "../components/design";
import { buttonClass } from "../components/design";
import { RoleScorecardEditor } from "../components/roles/RoleScorecardEditor";
// The Christy / Lexy control (structured Lexy bots): renders nothing unless GET /api/me says lexy_bots.
import { AgentsLaneSwitch } from "../components/agents/AgentsLaneSwitch";
import { AskHikuButton } from "../components/roles/AskHikuButton";
// The metric library lives in `mission-control/` and STAYS there. It depends on
// `ConfirmButton` and `statusMeta` from that folder, so relocating it to
// `roles/` would drag two more components across for a cosmetic win. Mission
// Control no longer renders it; this page does.
// Imported from the FILE, not the `mission-control` barrel: the barrel also
// re-exports AccessSection and friends, and pulling it in would drag the whole
// Mission Control graph into the Roles chunk for one panel.
import { ScorebarSection } from "../components/mission-control/ScorebarSection";
import { plainErrorText } from "../lib/api-error-copy";
import { useAuth } from "../lib/auth";
import { agentLabel, agentWithRoleLabel, roleAgentName } from "../lib/role-label";
import { useRoleQuestionParts, useRolesCacheWrites, useRolesList } from "../lib/query/roles";
import { PHONE_JD_MAX_CHARS, formatChars, jdCharCount } from "../lib/phone-jd";

interface QuestionRow {
  id: string;
  question: string;
  weight: number;
  /**
   * Rendered as `[MUST ASK] ` in the phone worker's prompt and prioritised
   * when the call runs long.
   *
   * CARRIED, NOT STRIPPED. The form used to drop this on the way to Save, so
   * the arc's "always ask CTC and notice" was true of the draft and false of
   * the call — the worker saw four ordinary bank entries inside a prompt that
   * says to cover the bank "where relevant".
   */
  mandatory?: boolean;
  /** Which compartment this question belongs to; absent on older roles. */
  category?: ScreeningCategory;
  /**
   * CLIENT-ONLY identity of the row, never sent to the API.
   *
   * Rows move, are inserted in the middle and are removed, so neither the
   * index nor the question `id` can be the row's identity: the index changes
   * on every move, and an older role can hold a blank or duplicate `id`. The
   * React key, the input's DOM id, focus after a move and an in-flight
   * Rephrase all follow this instead, so they stay with the question they
   * belong to wherever it goes.
   */
  rowKey: string;
}

let rowKeySeq = 0;
function newRowKey(): string {
  rowKeySeq += 1;
  return `qrow-${rowKeySeq}`;
}

function emptyQuestion(id: string): QuestionRow {
  return { id, question: "", weight: 1, rowKey: newRowKey() };
}

/** A stored or drafted question, as a row of this form. */
function toQuestionRow(q: ScreeningQuestion): QuestionRow {
  return {
    // NOT `q.id || q${index + 1}`: that invents an id another row may
    // already hold (a blank id on row 2 beside a real `q2`). A blank stays
    // blank here; the save gives it the lowest free `qN` and leaves every
    // valid, unique id exactly as it was.
    id: typeof q.id === "string" ? q.id : "",
    question: q.question,
    weight: q.weight ?? 1,
    category: q.category,
    // CARRIED THROUGH THE EDIT ROUND TRIP. `PUT /api/roles/:id` replaces
    // `screening_template` wholesale, and this map is what it is rebuilt
    // from — so dropping the flag here meant opening a role to fix a typo
    // in the JD and silently removing every `[MUST ASK]` from it on Save.
    // The flag appears nowhere in the UI, so it was invisible and
    // unrecoverable short of re-running a ten-minute draft.
    mandatory: q.mandatory,
    rowKey: newRowKey(),
  };
}

/**
 * What the phone bot listens for in an answer to this question (auto question
 * parts, worked out in the background when the question is saved). Read-only,
 * plain text (never colour alone). Nothing for a one-part question, and
 * nothing at all when the parts could not be read.
 */
function QuestionPartsLine({ entry, edited }: { entry: RoleQuestionPartsEntry | undefined; edited: boolean }) {
  if (!entry || entry.status === "single") return null;
  let text: string;
  if (edited) text = "The bot works out this question's parts again after you save.";
  else if (entry.status === "ready" && entry.parts?.length) {
    text = `The bot listens for: ${entry.parts.map((p) => p.label).join(" · ")}`;
  } else if (entry.status === "none") text = "Parts not worked out yet. This usually takes about a minute after saving.";
  else text = "The bot treats this as one question.";
  return (
    <p className="text-meta text-ink-tertiary" data-question-parts={edited ? "edited" : entry.status}>
      {text}
    </p>
  );
}

/**
 * The plain line shown under a compartment whose questions are rewritten for
 * each candidate (`VARIABLE_CATEGORIES` in the API's generator).
 */
const PERSONALISED_HINT =
  "Questions in this section may be reworded for each candidate from their résumé.";

/**
 * The drag payload's type. PRIVATE on purpose: never `text/plain` or
 * `text/uri-list`, which every text field on the page would accept as a drop.
 */
const QUESTION_ROW_DRAG_TYPE = "application/x-hello-question-row";

/** The section picker's value for "no compartment". */
const NO_SECTION = "";

/**
 * The section picker's options: every compartment, then "no compartment", and
 * — only for a row that already carries one — a compartment this build does
 * not know, so the picker can show it as chosen without inventing a name.
 */
function sectionOptions(current: ScreeningCategory | undefined, known: boolean) {
  const options = (Object.keys(SCREENING_CATEGORY_LABELS) as ScreeningCategory[]).map((category) => ({
    value: category as string,
    label: SCREENING_CATEGORY_LABELS[category],
  }));
  options.push({ value: NO_SECTION, label: UNCATEGORISED_SECTION_LABEL });
  if (!known && current != null) options.push({ value: current, label: UNKNOWN_SECTION_LABEL });
  return options;
}

/** Where a dragged question would land: a gap in the list, and a bucket. */
interface DropTarget {
  gap: number;
  category: ScreeningCategory | undefined;
}

/** The control focused after a move or an insert, by row. */
type RowControl = "up" | "down" | "input";

function rowControlId(rowKey: string, control: RowControl): string {
  return control === "input" ? `role-question-${rowKey}` : `${rowKey}-${control}`;
}

/** True when the pointer is in the upper half of the element it is over. */
function inUpperHalf(e: DragEvent<HTMLElement>): boolean {
  const rect = e.currentTarget.getBoundingClientRect();
  return e.clientY < rect.top + rect.height / 2;
}

/**
 * The insertion line shown while a question is dragged. Absolutely placed in
 * the gap, so drawing it never shifts the rows under the pointer (a line that
 * pushed content down would flip which half the pointer is over and flicker).
 * Decorative: the move is announced in words when it lands.
 */
function DropLine({ text, edge }: { text: string; edge: "top" | "bottom" }) {
  return (
    <div
      aria-hidden="true"
      data-drop-indicator={text}
      className={cx(
        "pointer-events-none absolute inset-x-0 z-10 flex items-center gap-2",
        edge === "top" ? "-top-[9px]" : "-bottom-[9px]",
      )}
    >
      <span className="h-0.5 flex-1 rounded-full bg-info" />
      <span className="rounded-control bg-info px-1.5 text-meta font-medium text-surface">{text}</span>
      <span className="h-0.5 flex-1 rounded-full bg-info" />
    </div>
  );
}

function spokenQuestionIssue(question: string, allQuestions: QuestionRow[], index: number): string | null {
  const text = question.trim();
  if (!text) return null;
  if (text.length > 2000) return "Question is too long.";
  if (/\b(system|developer|assistant|model|prompt|instruction|interviewer|recruiter)\b|\b(must|should|do not|don't)\s+(ask|say|tell|mention|reveal|ignore)\b|[\[\]{}<>]/i.test(text)) {
    return "Use candidate-facing spoken language, not instructions or markup.";
  }
  if (!/[?]|\b(tell|describe|walk|explain|what|how|why|when|where|which|could|can|have|did|would|are|do|is)\b/i.test(text)) {
    return "Write a speakable candidate-facing question.";
  }
  const normalized = text.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
  if (normalized && allQuestions.some((other, otherIndex) => otherIndex !== index && spokenQuestionIssueKey(other.question) === normalized)) {
    return "This question duplicates another question.";
  }
  return null;
}

function spokenQuestionIssueKey(value: string): string {
  return value.toLocaleLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim().replace(/\s+/g, " ");
}

/** The list's heading; the `<ul>` is named by it. One list per page. */
const ROLES_LIST_HEADING = "roles-list-heading";

/**
 * How many skills a row names before the rest fold into "+N". Three fit the
 * facts column on one or two lines; the full list is one hover away and is
 * read out in full to a screen reader.
 */
const SKILLS_SHOWN = 3;

/**
 * Row controls: 36px at a desk (design rule 5), a 44px target under a finger
 * or at phone width. Both, because a narrow desktop window has a mouse and a
 * tablet in landscape does not.
 */
const ROW_CONTROL = "max-sm:h-11 [@media(pointer:coarse)]:h-11";

/**
 * Move up / Move down at the end of the list: inert to the eye as well as to
 * the handler, without the `disabled` attribute (see the buttons).
 */
const MOVE_INERT =
  "aria-disabled:cursor-not-allowed aria-disabled:text-ink-tertiary aria-disabled:hover:bg-transparent";

/**
 * The list's one-line summary: "6 roles, 5 active". Counts EVERY role, not
 * the visible page. An archived role stays listed as Inactive (see
 * `removeRole`), so the two numbers are what an operator needs to trust that
 * a removal landed the way the note says.
 */
function rolesSummary(roles: Role[]): string {
  const active = roles.filter((role) => role.is_active).length;
  return `${roles.length} ${roles.length === 1 ? "agent" : "agents"}, ${active === 0 ? "none" : active} active`;
}

/**
 * NOT "could not". `routes/roles.ts` answers 500 when only the audit record
 * failed, after the write committed and without undoing it, and the client cannot
 * tell that 500 from one where nothing happened. Saying it failed would send the
 * operator to do it again, as `phone_audit_write_failed` in phoneErrors.ts explains.
 */
const WRITE_OUTCOME_UNKNOWN =
  "The server reported an error, but the change may have been applied. Check the list to see whether it took effect before trying again.";

/**
 * What a failed write says: what did not happen, then why. A 409 is the server's
 * own sentence, which already names what to do about it.
 */
function writeFailure(lead: string, e: unknown): string {
  if (!(e instanceof ApiError)) return lead;
  if (e.status >= 500) return WRITE_OUTCOME_UNKNOWN;
  const reason = plainErrorText(e.message);
  return e.status === 409 ? reason : `${lead} ${reason}`;
}

/**
 * Whether a failed write leaves the cards behind what is true: a 5xx may have
 * committed, and a 404 means the agent is already gone. Anything else was refused
 * and changed nothing.
 */
function listMayBeStale(e: unknown): boolean {
  return e instanceof ApiError && (e.status === 404 || e.status >= 500);
}

type StatusFilter = "all" | "active" | "inactive";

function parseStatusFilter(raw: string | null): StatusFilter {
  return raw === "active" || raw === "inactive" ? raw : "all";
}

export function RolesPage() {
  /**
   * M045 S14: the list comes through the data cache (lib/query/roles.ts), under the key the Dashboard and
   * Candidates pages share. A revisit shows the held list at once and reads it again behind it (every
   * visit: the edit form is seeded from the row's agent, so a row's Edit pressed once that read has landed
   * opens this visit's answer; one pressed while it is still on its way opens the held agent on screen, and
   * the answer that lands then updates the rows, never the open form).
   * `load` and `readRoles` keep their meaning: `load` forgets the list (Loading shows) and reads it
   * again, `readRoles` reads it again and leaves what is on screen until the answer lands. A read's
   * failure is not shown while the next read of it is running, as `readRoles` cleared it before.
   */
  const { query: rolesQuery, reload: load, reread: readRoles } = useRolesList();
  const roles = rolesQuery.data ?? null;
  const error =
    rolesQuery.error && !rolesQuery.isFetching
      ? `Agents couldn't load. ${plainErrorText(rolesQuery.error.message)}`
      : null;
  /**
   * A failed delete or reactivate, kept apart from a failed read, and no read
   * clears it: the operator checks this message against the list a read brings
   * back. The next write replaces it, and the row's own button is how a write is
   * tried again.
   */
  const [writeError, setWriteError] = useState<string | null>(null);
  const [editing, setEditing] = useState<Role | "new" | null>(null);
  /**
   * The open form's scorecard has edits that are not saved. Opening another agent
   * remounts the form, so a row's Edit has to ask first, and the question is held
   * here because the rows sit outside the form.
   */
  const [scorecardDirty, setScorecardDirty] = useState(false);
  /** The agent whose Edit is waiting on that question. */
  const [nextEdit, setNextEdit] = useState<Role | null>(null);
  /** The Edit that was pressed, for focus: the question's own buttons go when it is answered. */
  const nextEditTrigger = useRef<HTMLElement | null>(null);
  const [scorebarOpen, setScorebarOpen] = useState(false);
  // Focus returns HERE on close, and the caller owns it — `SlideOver` explains
  // why `document.activeElement` is not good enough.
  const scorebarTrigger = useRef<HTMLButtonElement | null>(null);
  // ADMIN ONLY, and this is a real gate rather than decoration: every
  // `/api/scorecards/metrics` write is `requireRole('admin')` server-side (an
  // interviewer may only read the list, for an agent's own scorecard), so
  // for anyone else the drawer would open onto a 403 and a save that cannot
  // land. Hiding the trigger is the honest version of that fact, not a
  // permission check we are inventing on the client.
  const { role: viewerRole } = useAuth();
  const canEditMetrics = viewerRole === "admin";

  // `readRoles` reads the list and leaves what is on screen until the answer
  // lands, so after a failed write the operator keeps their place, their page
  // and their focus. The first read is the cache's (on mount, unless a fresh
  // answer is held).

  const scorecardChanged = useCallback((dirty: boolean) => {
    setScorecardDirty(dirty);
    // Saved, or discarded: there is nothing left to ask about.
    if (!dirty) setNextEdit(null);
  }, []);

  /** Open an agent from its row, unless that would drop unsaved scorecard edits. */
  const editRole = (role: Role, trigger: HTMLElement) => {
    if (!scorecardDirty) {
      setEditing(role);
    } else if (editing === "new" || editing?.id !== role.id) {
      nextEditTrigger.current = trigger;
      setNextEdit(role);
    }
  };

  const closeForm = () => {
    setEditing(null);
    scorecardChanged(false);
  };

  /** The role currently being removed, so only its button says so. */
  const [deletingId, setDeletingId] = useState<string | null>(null);
  /** The role currently being reactivated, so only its button says so. */
  const [reactivatingId, setReactivatingId] = useState<string | null>(null);
  /** 0169: the agent being copied / archived, so only its button says so. */
  const [duplicatingId, setDuplicatingId] = useState<string | null>(null);
  const [archivingId, setArchivingId] = useState<string | null>(null);
  /** Any row write in flight: every row action refuses meanwhile. */
  const rowBusy = deletingId !== null || reactivatingId !== null || duplicatingId !== null || archivingId !== null;
  /** What the last removal did, in words. Cleared on the next one. */
  const [removalNote, setRemovalNote] = useState<string | null>(null);

  /**
   * Remove a role, and tell the operator WHICH of the three things happened.
   *
   * The server deletes only a role nothing references; one with candidates or
   * call sessions is ARCHIVED instead, so every historical record still says
   * which job it belonged to, and one mapped to an Ashby job is refused.
   *
   * AN ARCHIVED CARD STAYS ON THIS PAGE, flipped to "Inactive" — `GET
   * /api/roles` has no `is_active` filter. That is defensible, but it is not
   * what a button labelled Delete leads anyone to expect, so the note says
   * which of the three happened. An earlier version of this comment claimed
   * the card goes away in every case; it does not, and a maintainer would
   * have trusted it.
   */
  const removeRole = useCallback(
    async (role: Role) => {
      if (rowBusy) return;
      // CONFIRMED, because this is destructive and one click from a list.
      // The wording promises only what the server will actually do.
      // Named as the card is — agent first, job in brackets — so the dialog
      // and the note both point at the card the operator just pressed.
      const name = agentWithRoleLabel(role);
      if (
        typeof window !== "undefined" &&
        !window.confirm(
          `Remove "${name}"? This deletes an agent that has never been used. If candidates have already been screened for it, it is archived rather than deleted so their records keep the job they applied for.`,
        )
      ) {
        return;
      }
      setRemovalNote(null);
      setWriteError(null);
      setDeletingId(role.id);
      try {
        const result = await api.deleteRole(role.id);
        setRemovalNote(
          result.outcome === "archived"
            ? `"${name}" was archived rather than deleted — ${result.candidates ?? 0} candidate${result.candidates === 1 ? "" : "s"} and ${result.sessions ?? 0} session${result.sessions === 1 ? "" : "s"} still reference it.`
            : `"${name}" was deleted.`,
        );
        void load();
      } catch (e) {
        // A 409 (mapped to an Ashby job) arrives here with the server's own
        // sentence, which names what to do about it.
        setWriteError(writeFailure("Could not remove the agent.", e));
        // Awaited, so the row stays busy until the list is true: pressing a
        // card that is already gone would only earn a 404.
        if (listMayBeStale(e)) await readRoles();
      } finally {
        setDeletingId(null);
      }
    },
    [rowBusy, load, readRoles],
  );

  /**
   * Put an archived agent back into service (Un-archive). Delete archives an
   * agent that candidates or sessions still reference rather than removing it,
   * and nothing else on the page could undo that. The server already accepts
   * `is_active` on `PUT /api/roles/:id` (an admin or an interviewer, on any
   * agent, as for Edit), and a body of just that flag changes nothing else.
   * Not confirmed: it is not destructive, and Delete archives it again.
   */
  const reactivateRole = useCallback(
    async (role: Role) => {
      if (rowBusy) return;
      const name = agentWithRoleLabel(role);
      setRemovalNote(null);
      setWriteError(null);
      setReactivatingId(role.id);
      try {
        await api.updateRole(role.id, { is_active: true });
        setRemovalNote(`"${name}" is active again.`);
        void load();
      } catch (e) {
        setWriteError(writeFailure("Could not un-archive the agent.", e));
        if (listMayBeStale(e)) await readRoles();
      } finally {
        setReactivatingId(null);
      }
    },
    [rowBusy, load, readRoles],
  );

  /**
   * 0169: copy an agent and open the copy in the editor at once (the owner:
   * "duplicate the agent and modify it"). The server copies the questions, the
   * job description, the skills, the bot type and the scorecard; never the
   * Ashby job links. Not confirmed: nothing is lost.
   */
  const duplicateRole = useCallback(
    async (role: Role) => {
      if (rowBusy || scorecardDirty) return;
      const name = agentWithRoleLabel(role);
      setRemovalNote(null);
      setWriteError(null);
      setDuplicatingId(role.id);
      try {
        const copy = await api.duplicateRole(role.id);
        setRemovalNote(`Copied from "${name}". Ashby job links are not copied.`);
        await readRoles();
        setEditing(copy);
      } catch (e) {
        setWriteError(writeFailure("Could not duplicate the agent.", e));
        if (listMayBeStale(e)) await readRoles();
      } finally {
        setDuplicatingId(null);
      }
    },
    [rowBusy, scorecardDirty, readRoles],
  );

  /**
   * 0169: archive an agent. It stays on the list as Archived with all its
   * candidates and calls, and is no longer offered for new Ashby jobs. The
   * server refuses while a live Ashby job uses it, with its own sentence.
   */
  const archiveRole = useCallback(
    async (role: Role) => {
      if (rowBusy) return;
      const name = agentWithRoleLabel(role);
      if (
        typeof window !== "undefined" &&
        !window.confirm(
          `Archive "${name}"? It stays in the list as Archived, keeps all its candidates and calls, and is no longer offered for new Ashby jobs. You can un-archive it any time.`,
        )
      ) {
        return;
      }
      setRemovalNote(null);
      setWriteError(null);
      setArchivingId(role.id);
      try {
        await api.archiveRole(role.id);
        setRemovalNote(`"${name}" was archived.`);
        void load();
      } catch (e) {
        setWriteError(writeFailure("Could not archive the agent.", e));
        if (listMayBeStale(e)) await readRoles();
      } finally {
        setArchivingId(null);
      }
    },
    [rowBusy, load, readRoles],
  );

  // The status filter lives in the URL (?status=active|inactive) so it survives
  // a reload and Back. Absent or unknown means "all". It is NOT cleared by
  // `load()`: a removal reloads the list and the operator stays on the filter
  // they were using.
  const [searchParams, setSearchParams] = useSearchParams();
  const statusFilter = parseStatusFilter(searchParams.get("status"));
  const setStatusFilter = useCallback(
    (next: StatusFilter) => {
      setSearchParams(
        (prev) => {
          const params = new URLSearchParams(prev);
          if (next === "all") params.delete("status");
          else params.set("status", next);
          return params;
        },
        { replace: true },
      );
    },
    [setSearchParams],
  );

  const statusCounts = useMemo(() => {
    const all = roles ?? [];
    const active = all.filter((role) => Boolean(role.is_active)).length;
    return { all: all.length, active, inactive: all.length - active };
  }, [roles]);
  const visibleRoles = useMemo(() => {
    const all = roles ?? [];
    if (statusFilter === "all") return all;
    // Same coercion as the counts and the row badge: anything not truthy is inactive.
    return all.filter((role) => Boolean(role.is_active) === (statusFilter === "active"));
  }, [roles, statusFilter]);

  // Changing the filter returns to page 1.
  const pager = usePagination(visibleRoles, 10, statusFilter);

  return (
    <div className="space-y-6">
      <AgentsLaneSwitch current="christy" />
      <PageHeader
        title="Agents"
        // NOT "the questions Gopu will ask". Each role now names its own
        // agent, and one hard-coded name in the page header contradicts every
        // role that chose a different one.
        description="Each agent screens candidates for one job, using the questions it asks."
        actions={
          canEditMetrics || editing === null ? (
            <>
              {canEditMetrics && (
                // A plain button wearing `buttonClass`. (`<Button>` takes a
                // `ref` too now; this one predates that and is equivalent.)
                <button
                  ref={scorebarTrigger}
                  type="button"
                  className={buttonClass("secondary", "md")}
                  onClick={() => setScorebarOpen(true)}
                  aria-haspopup="dialog"
                  aria-expanded={scorebarOpen}
                >
                  Scorebar
                </button>
              )}
              {editing === null && (
                <Button variant="primary" onClick={() => setEditing("new")}>
                  New agent
                </Button>
              )}
            </>
          ) : undefined
        }
      />

      <SlideOver
        open={scorebarOpen}
        onClose={() => setScorebarOpen(false)}
        idPrefix="scorebar"
        title="Scorebar"
        description="Reusable scoring metrics, shared by every agent. Editing one publishes a new version; agents already using it keep the copy they saved."
        returnFocusRef={scorebarTrigger}
      >
        <ScorebarSection />
      </SlideOver>

      {editing !== null && (
        <RoleForm
          key={editing === "new" ? "new" : editing.id}
          role={editing === "new" ? null : editing}
          onCancel={closeForm}
          onSaved={() => {
            closeForm();
            setWriteError(null);
            void load();
          }}
          onScorecardDirtyChange={scorecardChanged}
          scorecardDirty={scorecardDirty}
          nextEdit={nextEdit}
          onKeepThisEdit={() => {
            setNextEdit(null);
            nextEditTrigger.current?.focus();
          }}
          onOpenNextEdit={(next) => {
            setEditing(next);
            nextEditTrigger.current?.focus();
          }}
        />
      )}

      {error && <ErrorPanel message={error} onRetry={() => void load()} />}

      {writeError && (
        <InlineNotice tone="danger" role="alert" className="mt-1">
          {writeError}
        </InlineNotice>
      )}

      {removalNote && (
        // `role="status"`, so the outcome is ANNOUNCED. Deleted and archived
        // are told apart only by this sentence — the archived card stays on
        // the page as "Inactive" and the deleted one goes — so someone who
        // cannot see the grid has nothing else to go on.
        <InlineNotice tone="info" role="status" className="mt-1">
          {removalNote}
        </InlineNotice>
      )}
      {!error && roles === null && <LoadingPanel label="Loading agents…" />}
      {!error && roles !== null && roles.length === 0 && editing === null && (
        <EmptyPanel
          title="No agents yet"
          hint="Create your first agent to start screening candidates."
          action={
            <Button variant="primary" onClick={() => setEditing("new")}>
              New agent
            </Button>
          }
        />
      )}

      {roles && roles.length > 0 && (
        // ONE SURFACE, ROWS SPLIT BY HAIRLINES (design rule 9). This was a
        // 3×2 wall of identical cards, each repeating the same pill,
        // chips and button pair, with the description cut mid-sentence. A
        // role is scanned, compared and acted on, which is a list's job.
            <GlassPanel level="ruled">
              <SectionHeader
                id={ROLES_LIST_HEADING}
                title="All agents"
                // Said once here, so nobody counts the rows to learn it.
                description={rolesSummary(roles)}
                // Right-aligned beside the title; SectionHeader wraps it
                // under the title on a phone.
                actions={
                  <SegmentedControl
                    ariaLabel="Filter agents by status"
                    size="sm"
                    value={statusFilter}
                    onChange={setStatusFilter}
                    options={[
                      { value: "all", label: "All", count: statusCounts.all },
                      { value: "active", label: "Active", count: statusCounts.active },
                      { value: "inactive", label: "Archived", count: statusCounts.inactive },
                    ]}
                  />
                }
              />
              {/* Announces what a filter did; silent while unfiltered. */}
              <p role="status" className="sr-only">
                {statusFilter === "all"
                  ? ""
                  : `Showing ${visibleRoles.length} of ${roles.length} ${roles.length === 1 ? "agent" : "agents"}`}
              </p>
              {visibleRoles.length === 0 ? (
                <div className="mt-4 flex flex-col items-start gap-3 border-t border-glass-ring pt-5 sm:flex-row sm:items-center sm:justify-between">
                  <p className="text-label text-ink-secondary">
                    {statusFilter === "active"
                      ? "No active agents right now."
                      : "No archived agents. Every agent is active."}
                  </p>
                  <Button variant="secondary" onClick={() => setStatusFilter("all")}>
                    Show all agents
                  </Button>
                </div>
              ) : (
              <ul
                // `role="list"`: Safari drops list semantics from a list
                // styled without markers, and "list, 6 items" is how a screen
                // reader user learns the size of what follows.
                role="list"
                aria-labelledby={ROLES_LIST_HEADING}
                className="mt-2 divide-y divide-glass-ring"
              >
                {pager.items.map((role) => (
                  <RoleRow
                    key={role.id}
                    role={role}
                    deleting={deletingId === role.id}
                    anyDeleting={deletingId !== null}
                    reactivating={reactivatingId === role.id}
                    anyReactivating={reactivatingId !== null}
                    duplicating={duplicatingId === role.id}
                    archiving={archivingId === role.id}
                    anyRowBusy={rowBusy}
                    onEdit={(event) => editRole(role, event.currentTarget)}
                    onDelete={() => void removeRole(role)}
                    onReactivate={() => void reactivateRole(role)}
                    onDuplicate={() => void duplicateRole(role)}
                    onArchive={() => void archiveRole(role)}
                  />
                ))}
              </ul>
              )}
              {/* Paging controls only when there is more than one page's
                  worth at the smallest size. "Showing 1–6 of 6 agents" with
                  disabled arrows was a second way of saying the summary. */}
              {pager.total > PAGE_SIZES[0] && (
                <Pagination
                  state={pager}
                  noun="agents"
                  className="mt-4 border-t border-glass-ring"
                />
              )}
            </GlassPanel>
      )}
    </div>
  );
}

/**
 * One role on the list: who it is, what it asks, whether it is live, and the
 * two things an operator can do to it.
 *
 * FOUR COLUMNS AT A DESK, so the facts, the states and the buttons line up
 * down the list and can be scanned. Every row is its own grid, which is why
 * the status column is a fixed width rather than `auto`: an "Inactive" row
 * would otherwise sit out of line with its "Active" neighbours. Below `xl`
 * the facts drop under the description; on a phone the buttons take a line of
 * their own.
 *
 * DOM ORDER IS READING ORDER: name, job, description, state, facts, then Edit
 * and Delete. Only placement classes move things on screen, and nothing
 * focusable moves, so Tab still reaches Edit then Delete, row by row, as it
 * did on the cards.
 */
function RoleRow({
  role,
  deleting,
  anyDeleting,
  reactivating = false,
  anyReactivating = false,
  duplicating = false,
  archiving = false,
  anyRowBusy = false,
  onEdit,
  onDelete,
  onReactivate,
  onDuplicate,
  onArchive,
}: {
  role: Role;
  /** This row's removal is in flight. */
  deleting: boolean;
  /** Some row's removal is in flight; every Delete refuses meanwhile. */
  anyDeleting: boolean;
  /** This row's reactivation is in flight. */
  reactivating?: boolean;
  /** Some row's reactivation is in flight; every Reactivate refuses meanwhile. */
  anyReactivating?: boolean;
  onEdit: (event: MouseEvent<HTMLElement>) => void;
  onDelete: () => void;
  /** Archived rows only: put the agent back into service (Un-archive). */
  onReactivate?: () => void;
  /** 0169: this row's copy / archive is in flight. */
  duplicating?: boolean;
  archiving?: boolean;
  /** 0169: some row's write is in flight; every row action refuses meanwhile. */
  anyRowBusy?: boolean;
  /** 0169: phone agents only (never an R1 role-play agent). */
  onDuplicate?: () => void;
  /** 0169: active phone agents only. */
  onArchive?: () => void;
}) {
  const headingId = useId();
  // 0169: R1 role-play agents have no bot type and no Duplicate / Archive.
  const phoneAgent = role.interview_kind == null;
  const label = agentLabel(role);
  const jd = role.jd.trim();
  const questions = role.screening_template.length;
  const skills = role.required_skills;
  const shownSkills = skills.slice(0, SKILLS_SHOWN);
  const foldedSkills = skills.slice(SKILLS_SHOWN);

  return (
    <li
      data-role-row={role.id}
      className="grid grid-cols-[minmax(0,1fr)_auto] items-start gap-x-6 gap-y-3 py-4 last:pb-0 md:grid-cols-[minmax(0,1fr)_5.5rem_auto] xl:grid-cols-[minmax(0,1fr)_14rem_5.5rem_auto]"
    >
      <div className="col-start-1 row-start-1 min-w-0">
        {/* AGENT FIRST, job second (owner request). The agent name is how an
            operator tells two roles apart day to day, so it is the heading; a
            role without one falls back to its title, so the heading is never
            blank. The agent name is never spoken to a candidate: `title`
            stays the only name the phone worker says.

            `title` carries the FULL text: `truncate` cuts an 80-character
            agent name to an ellipsis, and without it a sighted operator had
            no way to read the rest. The heading's accessible name is still
            its content, which was never truncated. An h3: the list's own
            heading ("All agents") is the h2 above it. */}
        <h3 id={headingId} title={label} className="truncate text-section text-ink">
          {label}
        </h3>
        {/* The job, underneath, only when the heading is NOT already the job.
            Repeating the title under itself would be noise, not information.
            Truncated too, so it carries its full text the same way. */}
        {roleAgentName(role) && (
          <p
            data-role-title-secondary=""
            title={`Role: ${role.title}`}
            className="truncate text-label font-medium text-ink-secondary"
          >
            Role: {role.title}
          </p>
        )}
        {phoneAgent && (
          // 0169: the bot type in words (text, not colour only).
          <p
            data-role-bot-type={role.bot_type ?? "none"}
            className={cx("text-meta font-medium", role.bot_type ? "text-ink-secondary" : "text-ink-tertiary")}
          >
            {botTypeLabel(role.bot_type)}
          </p>
        )}
        {jd && (
          // Two lines, then an ellipsis, with the whole text one hover away.
          // The clamp is visual only: a screen reader reads all of it. Capped
          // at a reading measure so a wide screen does not stretch it into
          // one 150-character line.
          <p title={jd} className="mt-1 line-clamp-2 max-w-[72ch] text-label text-ink-tertiary">
            {jd}
          </p>
        )}
      </div>

      {/* The state in words, in the state's colour. A dot and a word rather
          than a pill: on a list the column already says "this is the status",
          and six tinted pills were half of what made the cards read as a
          template. */}
      <p
        className={cx(
          "col-start-2 row-start-1 flex items-center gap-1.5 justify-self-end whitespace-nowrap text-label font-medium md:justify-self-start xl:col-start-3",
          role.is_active ? "text-success-text" : "text-ink-tertiary",
        )}
      >
        <span
          aria-hidden="true"
          className={cx("h-1.5 w-1.5 shrink-0 rounded-full", role.is_active ? "bg-success" : "bg-ink-muted")}
        />
        {role.is_active ? "Active" : "Archived"}
      </p>

      <div className="col-span-2 row-start-2 flex min-w-0 flex-col text-label md:col-span-1 md:col-start-1 xl:col-start-2 xl:row-start-1">
        <p className="tabular-nums text-ink-secondary">
          {questions} screening question{questions === 1 ? "" : "s"}
        </p>
        {skills.length > 0 && (
          // The first few skills, then "+N". The folded ones are in the `+N`
          // tooltip for a mouse and spoken in full to a screen reader; the
          // tooltip itself is hidden from assistive tech so the list is not
          // read twice.
          <p className="text-ink-tertiary">
            <span className="sr-only">Skills: </span>
            {shownSkills.join(", ")}
            {foldedSkills.length > 0 && (
              <>
                {/* A no-break space: "+1" never wraps onto a line alone. */}
                {" "}
                <span
                  aria-hidden="true"
                  title={foldedSkills.join(", ")}
                  data-role-skills-more=""
                  className="cursor-help font-medium tabular-nums text-ink-secondary"
                >
                  +{foldedSkills.length}
                </span>
                <span className="sr-only">, {foldedSkills.join(", ")}</span>
              </>
            )}
          </p>
        )}
      </div>

      {/* `min-w-0`, NOT `shrink-0`, and `flex-wrap`: on a phone this line is
          the row's full width and must never be wider than the screen. At a
          desk the buttons are nudged up so their centre sits on the heading's
          line rather than below it. */}
      <div className="col-span-2 row-start-3 flex min-w-0 flex-wrap items-center gap-2 md:col-span-1 md:col-start-3 md:row-start-1 md:-mt-2 md:justify-end xl:col-start-4">
        {!role.is_active && onReactivate && (
          // Only on an Inactive row, first, because it is that row's main
          // action. Named for the role and following the state, as Delete is.
          <Button
            variant="primary"
            className={ROW_CONTROL}
            onClick={onReactivate}
            aria-label={
              reactivating
                ? `Un-archiving agent ${agentWithRoleLabel(role)}…`
                : `Un-archive agent ${agentWithRoleLabel(role)}`
            }
            aria-busy={reactivating}
            aria-disabled={anyReactivating || anyDeleting || anyRowBusy}
          >
            {reactivating ? "Un-archiving…" : "Un-archive"}
          </Button>
        )}
        <Button
          variant="secondary"
          className={ROW_CONTROL}
          onClick={onEdit}
          // The NAME stays "Edit", matching what is on screen; the row's
          // heading is the description, so navigating by control still says
          // which role six identical Edit buttons belong to.
          aria-describedby={headingId}
        >
          Edit
        </Button>
        {phoneAgent && onDuplicate && (
          // 0169: copy the agent and open the copy. Named for the row, and the
          // name follows the state, as Delete is.
          <Button
            variant="secondary"
            className={ROW_CONTROL}
            onClick={onDuplicate}
            aria-label={
              duplicating
                ? `Duplicating agent ${agentWithRoleLabel(role)}…`
                : `Duplicate agent ${agentWithRoleLabel(role)}`
            }
            aria-busy={duplicating}
            aria-disabled={anyRowBusy}
          >
            {duplicating ? "Duplicating…" : "Duplicate"}
          </Button>
        )}
        {phoneAgent && role.is_active && onArchive && (
          <Button
            variant="secondary"
            className={ROW_CONTROL}
            onClick={onArchive}
            aria-label={
              archiving ? `Archiving agent ${agentWithRoleLabel(role)}…` : `Archive agent ${agentWithRoleLabel(role)}`
            }
            aria-busy={archiving}
            aria-disabled={anyRowBusy}
          >
            {archiving ? "Archiving…" : "Archive"}
          </Button>
        )}
        <Button
          // Quiet until the confirmation (design rule 10): red ink and a red
          // outline on the row, never a filled red button on every one.
          variant="danger-quiet"
          className={ROW_CONTROL}
          onClick={onDelete}
          // NAMED FOR THE ROLE, and the name FOLLOWS THE STATE. A page of six
          // rows means six identical "Delete" controls to anyone navigating
          // by control; the name tells them apart and is the last thing they
          // hear before a destructive action. A static label while the
          // visible text becomes "Deleting…" is the SC 2.5.3 mismatch the
          // Rephrase button was fixed for.
          //
          // The name LEADS WITH WHAT THE ROW'S HEADING SAYS (the agent), then
          // the job in brackets, so a screen reader hears the same name a
          // sighted operator sees.
          aria-label={
            deleting ? `Deleting agent ${agentWithRoleLabel(role)}…` : `Delete agent ${agentWithRoleLabel(role)}`
          }
          aria-busy={deleting}
          aria-disabled={anyDeleting || anyReactivating || anyRowBusy}
        >
          {deleting ? "Deleting…" : "Delete"}
        </Button>
      </div>
    </li>
  );
}

function RoleForm({
  role,
  onCancel,
  onSaved,
  scorecardDirty,
  onScorecardDirtyChange,
  nextEdit,
  onKeepThisEdit,
  onOpenNextEdit,
}: {
  role: Role | null;
  onCancel: () => void;
  onSaved: () => void;
  scorecardDirty: boolean;
  onScorecardDirtyChange: (dirty: boolean) => void;
  /** Another agent's Edit, waiting on the question below. */
  nextEdit: Role | null;
  onKeepThisEdit: () => void;
  onOpenNextEdit: (next: Role) => void;
}) {
  const [title, setTitle] = useState(role?.title ?? "");
  const [agentName, setAgentName] = useState(role?.agent_name ?? "");
  // 0169: the bot type, chosen FIRST (owner: "first they have to select whether
  // the bot is cold calling bot or warm calling bot or reactivation bot, and then
  // it will open up"). A new agent shows only this choice until one is picked;
  // a saved agent shows it first with the rest of the form. R1 role-play agents
  // have none. It replaces the 0168 checkbox (the server keeps interest_check
  // in step).
  const phoneAgent = role?.interview_kind == null;
  const [botType, setBotType] = useState<BotType | null>(role?.bot_type ?? null);
  const showRest = role !== null || botType !== null;
  const chooseBotType = (next: BotType | "") => {
    if (next === "" || next === botType) return;
    if (
      role?.has_ashby_mapping &&
      next !== (role.bot_type ?? null) &&
      typeof window !== "undefined" &&
      !window.confirm(
        `Change this agent to ${botTypeLabel(next)}? Calls already queued for its Ashby job will open as ${botTypeLabel(next)} from the next call.`,
      )
    ) {
      return;
    }
    setBotType(next);
  };
  const [jd, setJd] = useState(role?.jd ?? "");
  /**
   * "Shorten with Ask Hiku". `jdBefore` is the person's OWN text from before the first
   * rewrite (a second press keeps the first one's), so Undo always brings their words back.
   */
  const jdRef = useRef(jd);
  jdRef.current = jd;
  const [jdBefore, setJdBefore] = useState<string | null>(null);
  const [shortening, setShortening] = useState(false);
  const [shortenError, setShortenError] = useState<string | null>(null);
  const [jdStatus, setJdStatus] = useState("");
  /** Numbers of the person's text the last rewrite left out, as they wrote them. */
  const [jdDropped, setJdDropped] = useState<string[]>([]);
  /** What Save sends (trimmed), counted the way the database and Christy count it. */
  const jdChars = jdCharCount(jd.trim());
  const jdOver = phoneAgent && jdChars > PHONE_JD_MAX_CHARS;
  /** Changed in THIS edit. An untouched long JD on an older agent never blocks other edits. */
  const jdChanged = jd.trim() !== (role?.jd ?? "").trim();
  const jdBlocksSave = jdOver && jdChanged;
  const shortenInert = shortening || !jd.trim();

  async function shortenJd() {
    const text = jdRef.current.trim();
    if (!text || shortening) return;
    setShortenError(null);
    setShortening(true);
    setJdStatus("Ask Hiku is rewriting the job description…");
    try {
      const { jd: next, dropped_numbers: dropped } = await api.shortenJobDescription(text, title);
      // The person's words win: if they typed while Hiku was rewriting, the rewrite is dropped.
      if (jdRef.current.trim() !== text) {
        setJdStatus("The job description changed while Ask Hiku was rewriting it, so the rewrite was not used.");
        return;
      }
      const own = jdRef.current;
      setJdBefore((prev) => prev ?? own);
      setJd(next);
      setJdDropped(dropped ?? []);
      // Show the rewrite from its start, not from wherever the old text was scrolled to.
      const box = document.getElementById("role-jd");
      if (box) box.scrollTop = 0;
      setJdStatus(
        `Ask Hiku rewrote the job description: ${formatChars(jdCharCount(next))} of ${formatChars(PHONE_JD_MAX_CHARS)} characters. Check it before you save. Undo brings your text back.${dropped?.length ? ` Numbers left out: ${dropped.join(", ")}.` : ""}`,
      );
    } catch (err) {
      const message =
        err instanceof ApiError
          ? err.message
          : "Ask Hiku could not rewrite this right now. Your text is unchanged. Try again.";
      setShortenError(message);
      setJdStatus(message);
    } finally {
      setShortening(false);
    }
  }

  function undoShorten() {
    if (jdBefore === null) return;
    setJd(jdBefore);
    setJdBefore(null);
    setJdDropped([]);
    setShortenError(null);
    setJdStatus("Your own job description is back.");
    document.getElementById("role-jd")?.focus();
  }
  // Read-only on this form since the textarea was removed: the value is
  // still submitted, so an existing role keeps what it was saved with.
  const [interviewerInstructions] = useState(role?.interviewer_instructions ?? "");
  const [skillsText, setSkillsText] = useState(
    role?.required_skills.join(", ") ?? "",
  );
  const [questions, setQuestions] = useState<QuestionRow[]>(
    () => role?.screening_template.map(toQuestionRow) ?? [emptyQuestion("q1")],
  );
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  /**
   * The parts the phone bot listens for under each saved question (auto
   * question parts), read-only. Null until read; a failed read shows nothing.
   *
   * M045 S14: read through the data cache, again on every opening of the form
   * (the parts are worked out in the background after a save); a held answer
   * only paints while that read runs, and a save forgets it. Display only: no
   * answer here ever touches what the operator has typed.
   */
  const questionPartsQuery = useRoleQuestionParts(role?.id ?? null);
  const questionPartsAnswer = questionPartsQuery.status === "success" ? questionPartsQuery.data : undefined;
  const questionParts = useMemo<Map<string, RoleQuestionPartsEntry> | null>(
    () => (questionPartsAnswer ? new Map(questionPartsAnswer.questions.map((entry) => [entry.id, entry])) : null),
    [questionPartsAnswer],
  );
  const cacheWrites = useRolesCacheWrites();
  /** The saved text of each question: parts describe THAT text, not an edit. */
  const savedText = useMemo(
    () => new Map((role?.screening_template ?? []).map((q) => [q.id, q.question.trim()])),
    [role],
  );
  /**
   * The scorecard panel below the form saves on its own, and Save changes, Cancel
   * and another agent's Edit all close it. Edits there are held back behind a
   * question, because this form used to drop them without a word.
   */
  const [leaving, setLeaving] = useState<null | "save" | "cancel">(null);
  const asking = leaving !== null || nextEdit !== null;
  const scorecardChanged = useCallback(
    (dirty: boolean) => {
      onScorecardDirtyChange(dirty);
      // Save scorecard answers the question, so the question goes with it.
      if (!dirty) setLeaving(null);
    },
    [onScorecardDirtyChange],
  );
  /**
   * The question is beside Save, and a row's Edit is far down the page under the
   * scorecard, so it takes focus there or it would be asked off screen.
   */
  const keepEditingRef = useRef<HTMLButtonElement | null>(null);
  const saveRef = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (nextEdit) keepEditingRef.current?.focus();
  }, [nextEdit]);
  /** Set after Ask Hiku fills the form; cleared once the role is saved. */
  const [draftNote, setDraftNote] = useState<string | null>(null);
  /**
   * Ask Hiku's own failures, kept SEPARATE from `formError`.
   * `formError` renders beside the Save button, below the question list and
   * the prompt preview — roughly 1200px down. After a ten-minute wait, that is
   * off screen at exactly the moment an explanation is needed, and moving it
   * up would put save errors far from Save. Two slots, each next to its own
   * button.
   */
  const [draftError, setDraftError] = useState<string | null>(null);

  /**
   * The question currently being rewritten, and what went wrong last time.
   *
   * The ROW, not a boolean, because the UI has to say WHICH row is busy — one
   * shared flag would spin all eight buttons. It is not a concurrency
   * mechanism: `rephrase()` returns early while another is in flight and
   * every button is `aria-disabled` meanwhile, so exactly one request is ever
   * out. (An earlier version of this comment claimed the opposite, and a
   * maintainer reading it would go looking for a per-row queue that does not
   * exist.)
   *
   * KEYED ON THE ROW'S `rowKey`, NOT ITS INDEX. Rows move, are inserted above
   * and removed while a rewrite is out; the index would then address whatever
   * question now sits there.
   */
  const [rephrasingKey, setRephrasingKey] = useState<string | null>(null);
  const [rephraseError, setRephraseError] = useState<{ rowKey: string; message: string } | null>(
    null,
  );
  /**
   * What the list's live region says: a rephrase's outcome, or where a moved
   * or inserted question now sits. One sentence per action.
   */
  const [listStatus, setListStatus] = useState("");
  /**
   * The live question list, readable synchronously.
   *
   * `setQuestions(prev => …)` does NOT run its updater when it is called —
   * React schedules it — so deciding inside the updater whether the rewrite
   * landed, and then reading that decision on the next line, reads a value
   * that has not been computed yet. It was always `false`, so the success
   * announcement never fired. The guard needs a synchronous read of the
   * current list, which is what this is.
   */
  const questionsRef = useRef<QuestionRow[]>(questions);
  questionsRef.current = questions;

  /**
   * The control to focus once the list has re-rendered after a move or an
   * insert. Read and cleared after every commit, so it fires once.
   */
  const pendingFocus = useRef<string | null>(null);
  useLayoutEffect(() => {
    const id = pendingFocus.current;
    if (id === null) return;
    pendingFocus.current = null;
    document.getElementById(id)?.focus();
  });

  /** The row being dragged (a ref, because dragover fires before a re-render). */
  const dragKey = useRef<string | null>(null);
  /** The same row, as state, so it can be drawn as lifted. */
  const [draggingKey, setDraggingKey] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<DropTarget | null>(null);
  const dropTargetRef = useRef<DropTarget | null>(null);

  function rowIndex(rowKey: string): number {
    return questionsRef.current.findIndex((q) => q.rowKey === rowKey);
  }

  async function rephrase(rowKey: string) {
    // THE GUARD IS THE DISABLE. With `aria-disabled` the element stays
    // focusable and clickable, so this is what actually stops a second press
    // and an empty question — not decoration on top of a `disabled` attribute.
    const idx = rowIndex(rowKey);
    const text = questionsRef.current[idx]?.question.trim();
    if (!text || rephrasingKey !== null) return;
    setRephraseError(null);
    setListStatus(`Rephrasing question ${idx + 1}…`);
    setRephrasingKey(rowKey);
    try {
      const { question } = await api.rephraseQuestion(text);
      // THE ROW IS FOUND AGAIN BY ITS KEY, never by the index it had when the
      // request went out. Remove row 1 while row 4's rephrase is out and index
      // 4 addresses what used to be row 5; move row 4 into another compartment
      // and it is somewhere else entirely. A reviewer once proved the index
      // version overwrote a different question with no error shown.
      //
      // AND ITS TEXT MUST STILL BE WHAT WAS SENT. Neither moving, inserting nor
      // removing is blocked during a rephrase, and nor is typing: if the
      // operator rewrote the question by hand meanwhile, their words win and
      // the rewrite is discarded.
      const now = rowIndex(rowKey);
      const applied = now !== -1 && questionsRef.current[now].question.trim() === text;
      if (applied) {
        setQuestions((prev) =>
          prev.map((q) =>
            q.rowKey === rowKey && q.question.trim() === text ? { ...q, question } : q,
          ),
        );
      }
      setListStatus(
        applied
          ? `Question ${now + 1} rephrased.`
          : now === -1
            ? "The question Hiku was rewriting was removed, so the rewrite was discarded."
            : `Question ${now + 1} changed while Hiku was rewriting it, so the rewrite was discarded.`,
      );
    } catch (err) {
      // 422 is the model failing to phrase it, not an outage. Either way the
      // operator's own text is left exactly as they typed it.
      const message = err instanceof ApiError ? err.message : "Rephrase failed. Try again.";
      const now = rowIndex(rowKey);
      if (now !== -1) setRephraseError({ rowKey, message });
      setListStatus(now === -1 ? message : `Question ${now + 1}: ${message}`);
    } finally {
      setRephrasingKey(null);
    }
  }

  function updateQuestion(rowKey: string, patch: Partial<QuestionRow>) {
    // A rephrase failure is about the text as it WAS. Editing the row answers
    // it, and leaving the message up (it deliberately outranks the live gate
    // message) hid whether the hand-written fix actually passed — the
    // operator found out at Save, a long scroll away.
    setRephraseError((prev) => (prev?.rowKey === rowKey ? null : prev));
    setQuestions((prev) => prev.map((q) => (q.rowKey === rowKey ? { ...q, ...patch } : q)));
  }

  /**
   * The section's own "Add question": a new, uncategorised row at the END,
   * exactly as it always was. Its id is the lowest unused `qN`, not
   * `q${length + 1}`, which collided after a removal.
   */
  function addQuestion() {
    setQuestions((prev) => [...prev, emptyQuestion(nextQuestionId(prev.map((q) => q.id)))]);
  }

  /** A new row directly after this one, in this one's compartment, focused. */
  function insertQuestionAfter(rowKey: string) {
    const rows = questionsRef.current;
    const idx = rowIndex(rowKey);
    if (idx === -1) return;
    const row = emptyQuestion(nextQuestionId(rows.map((q) => q.id)));
    setQuestions(insertAfter(rows, idx, row));
    pendingFocus.current = rowControlId(row.rowKey, "input");
    setListStatus(
      `New question ${idx + 2} added after question ${idx + 1}, in ${bucketLabel(rows[idx].category)}.`,
    );
  }

  function removeQuestion(rowKey: string) {
    // The row's own rephrase failure goes with it.
    setRephraseError((prev) => (prev?.rowKey === rowKey ? null : prev));
    setQuestions((prev) => prev.filter((q) => q.rowKey !== rowKey));
  }

  /**
   * Move up / Move down. At the ends the button is `aria-disabled` and this
   * returns without a change, which is the guard the attribute relies on.
   * Focus stays on the pressed button of the moved row, wherever it lands.
   */
  function stepRow(rowKey: string, direction: "up" | "down") {
    const rows = questionsRef.current;
    const idx = rowIndex(rowKey);
    const result = stepQuestion(rows, idx, direction);
    if (!result) return;
    setQuestions(result.rows);
    pendingFocus.current = rowControlId(rowKey, direction);
    const label = bucketLabel(result.rows[result.index].category);
    setListStatus(
      result.joined
        ? `Question ${idx + 1} moved into ${label}, as its ${direction === "up" ? "last" : "first"} question.`
        : `Question ${idx + 1} moved ${direction}. It is now question ${result.index + 1} of ${rows.length}, in ${label}.`,
    );
  }

  /** The row's bucket, changed where it stands. The row does not move. */
  function setRowBucket(rowKey: string, value: string) {
    const idx = rowIndex(rowKey);
    if (idx === -1) return;
    const category = value === NO_SECTION ? undefined : (value as ScreeningCategory);
    if (questionsRef.current[idx].category === category) return;
    setQuestions((prev) => prev.map((q) => (q.rowKey === rowKey ? withCategory(q, category) : q)));
    setListStatus(`Question ${idx + 1} is now in ${bucketLabel(category)}.`);
  }

  // ── Drag and drop (mouse). Move up / Move down are the keyboard path. ──

  function beginDrag(e: DragEvent<HTMLElement>, rowKey: string) {
    dragKey.current = rowKey;
    setDraggingKey(rowKey);
    if (e.dataTransfer) {
      e.dataTransfer.effectAllowed = "move";
      // Firefox will not start a drag with no data on it — but the data is
      // under a PRIVATE type only. A `text/plain` (or `text/uri-list`) payload
      // is accepted by every input and textarea on the page, so releasing the
      // grip over Job role or a scorecard field would type the row key into
      // it and the recruiter could save that.
      e.dataTransfer.setData(QUESTION_ROW_DRAG_TYPE, rowKey);
      // Drag the whole card, not just the grip.
      const card = e.currentTarget.closest("[data-question-card]");
      if (card instanceof HTMLElement && typeof e.dataTransfer.setDragImage === "function") {
        e.dataTransfer.setDragImage(card, 16, 16);
      }
    }
  }

  function endDrag() {
    dragKey.current = null;
    dropTargetRef.current = null;
    setDraggingKey(null);
    setDropTarget(null);
  }

  /** The shown target, as state (to draw it) and as a ref (to drop on it). */
  function showTarget(next: DropTarget | null) {
    dropTargetRef.current = next;
    setDropTarget((prev) =>
      prev?.gap === next?.gap && prev?.category === next?.category ? prev : next,
    );
  }

  /** Apply a drop on `target` (or do nothing, and say nothing, for none). */
  function applyDrop(target: DropTarget | null) {
    const rows = questionsRef.current;
    const from = dragKey.current === null ? -1 : rowIndex(dragKey.current);
    endDrag();
    if (!target || from === -1) return;
    const result = moveQuestionTo(rows, from, target.gap, target.category);
    if (!result) return;
    setQuestions(result.rows);
    setListStatus(
      `Question ${from + 1} moved. It is now question ${result.index + 1} of ${rows.length}, in ${bucketLabel(target.category)}.`,
    );
  }

  /**
   * Where a drop over this element would land, or null for "back where it
   * was". A card's upper half is the gap above it and its lower half the gap
   * below it, both in the card's own compartment. A heading's upper half is
   * the END of the compartment above it, and its lower half the START of its
   * own, which is what makes the two distinguishable.
   */
  function targetFor(e: DragEvent<HTMLElement>, idx: number, over: "card" | "heading"): DropTarget | null {
    const rows = questionsRef.current;
    const row = rows[idx];
    if (!row) return null;
    let target: DropTarget;
    if (over === "heading") {
      target =
        idx > 0 && inUpperHalf(e)
          ? { gap: idx, category: rows[idx - 1].category }
          : { gap: idx, category: row.category };
    } else {
      target = { gap: inUpperHalf(e) ? idx : idx + 1, category: row.category };
    }
    const from = dragKey.current === null ? -1 : rowIndex(dragKey.current);
    return moveQuestionTo(rows, from, target.gap, target.category) ? target : null;
  }

  function dragOver(e: DragEvent<HTMLElement>, idx: number, over: "card" | "heading") {
    if (dragKey.current === null) return;
    // Without this the browser refuses the drop. Handled HERE, so the list
    // container (which bubbles last) does not also handle it.
    e.preventDefault();
    e.stopPropagation();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
    showTarget(targetFor(e, idx, over));
  }

  function drop(e: DragEvent<HTMLElement>, idx: number, over: "card" | "heading") {
    if (dragKey.current === null) return;
    e.preventDefault();
    // Applied once: the container must not see this drop as well.
    e.stopPropagation();
    applyDrop(targetFor(e, idx, over));
  }

  /**
   * THE GAPS BETWEEN CARDS ARE DROP ZONES TOO. The insertion line is drawn in
   * the gap, which belongs to the list rather than to any card, so this is
   * where a person releases. Over a gap the target already shown is kept (and
   * the drop allowed); a drop there lands on that shown target.
   */
  function listDragOver(e: DragEvent<HTMLElement>) {
    if (dragKey.current === null) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = dropTargetRef.current ? "move" : "none";
  }

  function listDrop(e: DragEvent<HTMLElement>) {
    if (dragKey.current === null) return;
    e.preventDefault();
    applyDrop(dropTargetRef.current);
  }

  /**
   * Leaving the list clears the line, so it never claims a landing place
   * where a release does nothing. `dragleave` also fires on every crossing
   * between the list's own children, so only a move to somewhere OUTSIDE the
   * list counts.
   */
  function listDragLeave(e: DragEvent<HTMLElement>) {
    if (dragKey.current === null) return;
    const to = e.relatedTarget;
    if (to instanceof Node && e.currentTarget.contains(to)) return;
    showTarget(null);
  }

  /** What the insertion line says for a target, in the recruiter's words. */
  function dropText(target: DropTarget): string {
    const rows = questionsRef.current;
    const label = bucketLabel(target.category);
    const before = rows[target.gap - 1];
    const after = rows[target.gap];
    if (!after || after.category !== target.category) return `End of ${label}`;
    if (!before || before.category !== target.category) return `Start of ${label}`;
    return `Move here, in ${label}`;
  }

  function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (scorecardDirty) setLeaving("save");
    else void submit();
  }

  async function submit() {
    setFormError(null);

    if (!title.trim()) {
      setFormError("Job role is required.");
      return;
    }
    const questionIssue = questions
      .map((q, index) => spokenQuestionIssue(q.question, questions, index))
      .find(Boolean);
    if (questionIssue) {
      setFormError(questionIssue);
      return;
    }
    // A phone agent's job description changed in this edit and now runs past what Christy
    // reads: held here, beside Save, with the way out named. An untouched long one passes.
    if (jdBlocksSave) {
      setFormError(
        `The job description is ${formatChars(jdChars)} characters. Christy reads only the first ${formatChars(PHONE_JD_MAX_CHARS)}, so shorten it before saving (Ask Hiku can do it).`,
      );
      document.getElementById("role-jd")?.focus();
      return;
    }

    const required_skills = skillsText
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    // THE ARRAY ORDER IS THE CALL ORDER, so the rows go out exactly as they
    // stand. Only `rowKey` stays behind: it is this form's, not the API's.
    const kept = questions.filter((q) => q.question.trim());
    // UNIQUE, PLAN-SAFE IDS. `id || q${i + 1}` could itself collide (a blank
    // id on row 3 next to a real `q3`), and an id outside the plan key
    // pattern saves fine and then refuses every call. Valid, unique ids are
    // kept exactly; only the broken ones get the lowest free `qN`.
    const ids = normaliseQuestionIds(kept.map((q) => q.id));
    const screening_template: ScreeningQuestion[] = kept
      .map((q, i) => ({
        id: ids[i],
        question: q.question.trim(),
        weight: Number(q.weight) || 1,
        // Only when set: `screeningQuestionSchema` has it optional, and
        // sending `mandatory: false` on every hand-written question would
        // write a claim the operator never made.
        ...(q.mandatory ? { mandatory: true } : {}),
        ...(q.category ? { category: q.category } : {}),
      }));

    const body: RoleInput = {
      title: title.trim(),
      // Blank means unset, which the API stores as NULL — one representation,
      // matching the column's check constraint.
      // SENT ONLY WHEN IT MEANS SOMETHING, and that is a deploy-ordering
      // guard rather than tidiness. `roles.agent_name` arrives in 0100, and
      // the web app ships independently of `supabase db push` — until the
      // migration lands, PostgREST rejects the unknown column (PGRST204) and
      // the route 500s. Sending it unconditionally would therefore break ALL
      // role creation and editing, including for the roles that never wanted
      // an agent name, which is every existing one.
      //
      // Omitted when the box is blank and the role never had a value: the
      // overwhelming majority of saves carry no key at all and keep working.
      // A blank box on a role that HAS one is a real edit — "clear it" — so
      // that still sends an explicit null and still needs the migration.
      ...(agentName.trim() || role?.agent_name
        ? { agent_name: agentName.trim() ? agentName.trim() : null }
        : {}),
      // 0169: same deploy-order guard as agent_name: sent only when it differs
      // from what the agent was saved with. interest_check is no longer sent
      // (the server derives it from the type).
      ...(phoneAgent && botType !== null && botType !== (role?.bot_type ?? null) ? { bot_type: botType } : {}),
      jd: jd.trim(),
      required_skills,
      screening_template,
      interviewer_instructions: interviewerInstructions.trim(),
    };

    setSaving(true);
    try {
      if (role) {
        try {
          await api.updateRole(role.id, body);
        } catch (err) {
          // 0208: this agent is a job's cold or warm bot. The API says what stops if its type
          // changes; save again only once the operator has read that and agreed.
          if (!(err instanceof ApiError) || err.code !== "agent_attached_to_lane") throw err;
          const question = err.message.replace(/ Save again to confirm\.$/, " Save the change anyway?");
          if (typeof window === "undefined" || !window.confirm(question)) {
            setFormError(err.message);
            return;
          }
          await api.updateRole(role.id, { ...body, confirm_lane_change: true } as typeof body);
        }
      } else await api.createRole(body);
      cacheWrites.afterRoleSaved(role ? role.id : null);
      onSaved();
    } catch (err) {
      // A 5xx may have committed, and a 404 means the agent is gone: the held
      // list is marked stale (no request now) so the next visit reads it.
      if (listMayBeStale(err)) cacheWrites.rolesMayHaveChanged();
      setFormError(err instanceof ApiError ? err.message : "Failed to save.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-6">
    <GlassPanel level="ruled">
      <SectionHeader
        title={role ? "Edit agent" : "New agent"}
        description="The job role, focus and questions below drive the screening conversation."
      />
      <form onSubmit={handleSubmit} className="mt-5 space-y-5">
        {phoneAgent && (
          <div>
            <p id="role-bot-type-label" className="text-label font-medium text-ink">
              Bot type
            </p>
            <div className="mt-1.5">
              <SegmentedControl<BotType | "">
                ariaLabel="Bot type"
                value={botType ?? ""}
                onChange={chooseBotType}
                options={BOT_TYPES.map((t) => ({ value: t.value, label: t.label }))}
              />
            </div>
            {/* Who each type is for, one line each, always visible. */}
            <ul data-role-bot-type-help="" className="mt-2 space-y-1 text-label text-ink-tertiary">
              {BOT_TYPES.map((t) => (
                <li key={t.value}>
                  <span className="font-medium text-ink-secondary">{t.label}:</span> {t.forWhom}
                </li>
              ))}
            </ul>
            {role === null && botType === null && (
              <p className="mt-2 text-label text-ink-secondary">Choose the bot type to start.</p>
            )}
            {role !== null && botType === null && (
              <InlineNotice tone="info" className="mt-2">
                Bot type not chosen: calls use the standard opening (no interest question).
              </InlineNotice>
            )}
          </div>
        )}
        {showRest && (<>
        {/* ABOVE the job role, because it is what the operator calls this
            screener day to day. It is NEVER spoken: `title` is the job the
            candidate applied for and remains the only name the phone worker
            reads aloud. */}
        <Field label="Agent" id="role-agent-name" hint="Your internal name for this screener. Never spoken to candidates.">
          {({ id, describedBy }) => (
            <TextField
              id={id}
              aria-describedby={describedBy}
              value={agentName}
              maxLength={80}
              placeholder="e.g. Gopu"
              onChange={(e) => setAgentName(e.target.value)}
            />
          )}
        </Field>

        <Field label="Job role" id="role-title">
          {({ id }) => (
            <TextField
              id={id}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              placeholder="e.g. Senior Frontend Engineer"
            />
          )}
        </Field>

        {/* Drafts the three fields below from the job role above. Placed
            here, between the input it reads and the fields it writes, so the
            direction is obvious. */}
        <AskHikuButton
          className="mt-1"
          jobRole={title}
          // A FUNCTION, read when the draft LANDS, not when it starts. The
          // confirm at t=0 cannot know what was typed during the eight minutes
          // that followed, and a draft replacing hand-written questions is
          // data loss.
          wouldOverwrite={() =>
            Boolean(jd.trim() || skillsText.trim() || questions.some((q) => q.question.trim()))
          }
          onError={(message) => {
            setDraftError(message);
            setDraftNote(null);
          }}
          // A reload leaves this field blank while a draft is still running.
          // Filling it from the adopted job makes the screen true: the button
          // says "Drafting…" and the field says what Hiku is drafting.
          // Information, not an error: nothing the operator did was wrong.
          onBusy={(message) => {
            setDraftNote(message);
            setDraftError(null);
          }}
          onResumed={(resumedRole) => {
            setTitle((current) => (current.trim() ? current : resumedRole));
            setDraftNote(`Picked up the draft already running for "${resumedRole}".`);
          }}
          onDrafted={(draft, repaired, draftedFor) => {
            // The job's OWN job role, not the field's current value: the field
            // stays editable while a draft runs, so a draft written for
            // "Sales Advisr" can land under a heading that now reads something
            // else. Say which one it was rather than pretending.
            const staleTitle = draftedFor.trim() !== title.trim();
            const hasWork = Boolean(
              jd.trim() || skillsText.trim() || questions.some((q) => q.question.trim()),
            );
            // ASK ON A MISMATCH TOO, not only when there is work to lose. A
            // fresh form has nothing to overwrite, so `hasWork` is false —
            // and that is exactly the case where a draft for another role
            // used to fill the form silently, with only an info notice after
            // the fact.
            if (
              (hasWork || staleTitle) &&
              typeof window !== "undefined" &&
              !window.confirm(
                `Hiku finished drafting "${draftedFor}". Replace the job description, skills and questions now in this form?`,
              )
            ) {
              setDraftNote(null);
              return;
            }

            setDraftError(null);
            setJd(draft.jd);
            // A new draft replaces the box: an older Undo would bring back text from before it.
            setJdBefore(null);
            setSkillsText(draft.required_skills.join(", "));
            setQuestions(
              draft.screening_template.map((q) => ({
                ...toQuestionRow(q),
                mandatory: q.mandatory === true,
              })),
            );
            const rephrased =
              repaired.length > 0
                ? ` Hiku rephrased ${repaired.length} question${
                    repaired.length === 1 ? "" : "s"
                  } the screener would not read aloud.`
                : "";
            setDraftNote(
              staleTitle
                ? `Drafted for "${draftedFor}", which is not what the job role says now — check it before saving.${rephrased}`
                : `Hiku drafted this agent. Review it before saving.${rephrased}`,
            );
          }}
        />

        {/* Both notices sit HERE, beside the button that produced them. */}
        {draftError && (
          <InlineNotice tone="danger" role="alert" className="mt-1">
            {draftError}
          </InlineNotice>
        )}
        {/* Said plainly, because a drafted role is NOT a saved role and the
            form gives no other signal that a model wrote what is on screen.

            A PERMANENT region, not one mounted with its content: a live region
            created at the same moment it gains text is not reliably announced,
            and this is the sentence the operator waited ten minutes for. The
            button's own status region is built the same way for the same
            reason. */}
        <div role="status" aria-live="polite" data-role-draft-note="">
          {draftNote && (
            // A <div>, not a <p>: InlineNotice renders a div, React refuses
            // div-inside-p with a console.error, and this project's test
            // harness FAILS the suite on an unexpected console.error. It
            // stayed green only because no test exercised the draft-note path.
            //
            // `role="none"` because the wrapper above is the live region.
            // InlineNotice defaults to `status`, and nesting one region inside
            // another invites the same sentence being announced twice.
            <InlineNotice tone="info" role="none" className="mt-1">
              {draftNote}
            </InlineNotice>
          )}
        </div>

        <Field label="Job description" id="role-jd">
          {({ id }) => (
            <TextArea
              id={id}
              value={jd}
              onChange={(e) => setJd(e.target.value)}
              rows={phoneAgent ? 8 : 4}
              placeholder="Paste the JD or a short summary…"
              aria-describedby={phoneAgent ? "role-jd-count" : undefined}
              aria-invalid={jdBlocksSave || undefined}
            />
          )}
        </Field>
        {/* PHONE agents only: Christy reads up to PHONE_JD_MAX_CHARS of this text and answers
            candidates' side questions from it. An R1 (Lexy) agent's job description is not read
            by the mock call at all, so it gets no limit and no counter that would suggest one. */}
        {phoneAgent && (
          <div className="-mt-3 space-y-2" data-role-jd-tools="">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
              <p
                id="role-jd-count"
                data-role-jd-count=""
                className={`text-xs leading-5 tabular-nums ${jdOver ? "font-semibold text-error-text" : "text-ink-secondary"}`}
              >
                {formatChars(jdChars)} of {formatChars(PHONE_JD_MAX_CHARS)} characters
                {jdOver ? ". Christy reads only the first 1,500." : ""}
              </p>
              <button
                type="button"
                onClick={() => void shortenJd()}
                // `aria-disabled` and a guard in the handler, never `disabled`: the idiom
                // `AskHikuButton` and Rephrase use, so a keyboard press keeps focus here.
                aria-disabled={shortenInert}
                aria-busy={shortening}
                data-role-jd-shorten=""
                // Rephrase's quiet Ask Hiku look (Save stays the one filled action on this form),
                // with Hiku's mark. No `opacity-*`: the busy label is the state a reader waits on.
                className={`inline-flex min-h-9 items-center gap-2 rounded-control border px-3 text-label font-medium transition-colors duration-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-ink ${
                  shortenInert
                    ? "cursor-not-allowed border-line-strong bg-surface-secondary text-ink-tertiary"
                    : "border-[var(--control)] bg-surface text-ink hover:bg-surface-secondary"
                }${shortening ? " cursor-progress" : ""}`}
              >
                <span aria-hidden="true">{shortening ? "◐" : "✦"}</span>
                <span>
                  {shortening
                    ? "Rewriting…"
                    : jdOver
                      ? "Shorten with Ask Hiku"
                      : "Rewrite with Ask Hiku"}
                </span>
              </button>
              {jdBefore !== null && !shortening && (
                <button
                  type="button"
                  onClick={undoShorten}
                  data-role-jd-undo=""
                  className="inline-flex min-h-9 items-center rounded-control border border-[var(--control)] bg-surface px-3 text-label font-medium text-ink transition-colors duration-hover hover:bg-surface-secondary focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-ink"
                >
                  Undo
                </button>
              )}
            </div>
            {jdOver && (
              <InlineNotice tone="warning" role="none" className="text-label">
                Over the limit. Christy reads only the first 1,500 characters, so anything after that is
                never used. {jdChanged ? "Shorten it to save." : "Shorten it when you can."}
              </InlineNotice>
            )}
            {jdBefore !== null && !shortening && (
              <p data-role-jd-check="" className="text-xs leading-5 text-ink-secondary">
                Check it before you save. Christy answers candidates from this text. She does not quote pay or
                joining dates, even if they are here.
              </p>
            )}
            {jdBefore !== null && !shortening && jdDropped.length > 0 && (
              <p data-role-jd-dropped="" className="text-xs leading-5 text-ink">
                Numbers from your text that were left out: {jdDropped.join(", ")}. Add back any that candidates
                may ask about.
              </p>
            )}
            {shortenError && (
              <p role="alert" data-role-jd-error="" className="text-xs leading-5 text-error-text">
                {shortenError}
              </p>
            )}
            {/* PERMANENT, so the outcome of a press is announced (a region mounted with its
                content is not reliably read). */}
            <p role="status" aria-live="polite" className="sr-only" data-role-jd-status="">
              {jdStatus}
            </p>
          </div>
        )}

        <Field
          label="Required skills"
          id="role-skills"
          hint="Separate skills with commas."
        >
          {({ id, describedBy }) => (
            <TextField
              id={id}
              aria-describedby={describedBy}
              value={skillsText}
              onChange={(e) => setSkillsText(e.target.value)}
              placeholder="React, TypeScript, CSS (comma-separated)"
            />
          )}
        </Field>

        <div>
          <SectionHeader
            level={3}
            title="Screening questions"
            // The one thing a recruiter must know about this list: its order
            // is the call's order, on the next call, with nothing to deploy.
            description="Asked in this order on every call. Drag a question by its grip, or use its arrows, to move it."
            actions={
              <Button type="button" variant="ghost" size="sm" onClick={addQuestion}>
                Add question
              </Button>
            }
          />
          {/*
            * PERMANENT, and outside the loop. Success silently rewrites an
            * input's value — a screen reader says nothing at all about it,
            * and the operator who pressed the button is the one person who
            * needs to know it landed. A region mounted WITH its content is
            * not reliably announced, which is why this is always present and
            * only its text changes (the same conclusion `AskHikuButton`
            * reached and documents). Moves and inserts say where the question
            * went through the same region, one sentence per action.
            */}
          <p role="status" aria-live="polite" className="sr-only">
            {listStatus}
          </p>
          <div
            className="mt-3 space-y-3"
            data-question-list=""
            onDragOver={listDragOver}
            onDrop={listDrop}
            onDragLeave={listDragLeave}
          >
            {questions.map((q, idx) => {
              const issue = spokenQuestionIssue(q.question, questions, idx);
              // A HEADING WHEN THE COMPARTMENT CHANGES, not a nested list.
              // The order of this array IS the order of the call — the plan
              // builder copies it verbatim — so grouping by re-ordering the
              // rows would silently re-order the conversation. The rows stay
              // exactly as they will be asked; the heading just says where one
              // compartment ends and the next begins.
              //
              // THE LABEL IS LOOKED UP BEFORE THE HEADING IS DECIDED, because
              // the category arrives off the wire and the lookup is typed as
              // total but is not. A compartment this build does not know would
              // otherwise render an EMPTY `<h4>` — invisible on screen, an
              // `empty-heading` violation to a screen reader, and a lie about
              // where the compartment boundary is. Unknown means unlabelled
              // means no heading.
              //
              // The uncategorised TAIL gets its own break rather than falling
              // under the previous heading. Pressing "Add question" on a
              // compartmented role appends a row with no category, and sitting
              // it silently under "Compensation and notice" would tell the
              // recruiter their new question belongs to a compartment it has
              // nothing to do with.
              const label = sectionHeading(q.category, questions[idx - 1]?.category);
              const n = idx + 1;
              const atTop = idx === 0;
              const atBottom = idx === questions.length - 1;
              const known = q.category == null || q.category in SCREENING_CATEGORY_LABELS;
              // The insertion line, drawn in exactly one place per target:
              // above this row's heading for "end of the compartment above",
              // above this row's card for "here, in this row's compartment",
              // and under the last card for the end of the list.
              const target = dropTarget;
              const endOfAbove =
                target !== null &&
                target.gap === idx &&
                idx > 0 &&
                target.category === questions[idx - 1].category &&
                target.category !== q.category;
              const here = target !== null && target.gap === idx && target.category === q.category;
              const afterLast = atBottom && target !== null && target.gap === questions.length;
              const busy = rephrasingKey === q.rowKey;
              const rephraseInert = rephrasingKey !== null || !q.question.trim();
              return (
                <div key={q.rowKey} className="space-y-3">
                  {label && (
                    <div
                      className="relative pt-1"
                      data-question-heading=""
                      onDragOver={(e) => dragOver(e, idx, "heading")}
                      onDrop={(e) => drop(e, idx, "heading")}
                    >
                      {endOfAbove && target && <DropLine edge="top" text={dropText(target)} />}
                      <h4 className="text-label font-semibold leading-5 text-ink-secondary">
                        {label}
                      </h4>
                      {/* WHY A BUCKET IS NOT ONLY A LABEL. Questions in the
                          per-candidate compartments are rewritten from each
                          candidate's résumé before the call, so moving one in
                          or out changes what that candidate hears. */}
                      {isPersonalisedCategory(q.category) && (
                        <p className="text-meta text-ink-tertiary">{PERSONALISED_HINT}</p>
                      )}
                    </div>
                  )}
                <div
                  data-question-card=""
                  className={cx(
                    "glass-sunken relative space-y-3 p-3",
                    draggingKey === q.rowKey && "opacity-60",
                  )}
                  onDragOver={(e) => dragOver(e, idx, "card")}
                  onDrop={(e) => drop(e, idx, "card")}
                >
                  {target && (here || (endOfAbove && !label)) && (
                    <DropLine edge="top" text={dropText(target)} />
                  )}
                  {target && afterLast && <DropLine edge="bottom" text={dropText(target)} />}
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      {/* THE MOUSE'S WAY TO MOVE A QUESTION. Hidden from
                          assistive tech and not a tab stop on purpose: a
                          focusable grip that does nothing from the keyboard
                          is a trap. Move up / Move down are the keyboard and
                          screen-reader path to every position this reaches. */}
                      <span
                        aria-hidden="true"
                        draggable
                        data-drag-handle=""
                        title="Drag to move this question"
                        onDragStart={(e) => beginDrag(e, q.rowKey)}
                        onDragEnd={endDrag}
                        className="cursor-grab select-none rounded px-1 leading-none text-ink-tertiary hover:text-ink active:cursor-grabbing"
                      >
                        ⠿
                      </span>
                      <span
                        className="text-meta text-ink-tertiary"
                        // The id is still worth having when there is no topic —
                        // it is what an older role has — but it is a poor tag
                        // for a human, so the topic wins when one exists.
                        title={q.id || `q${idx + 1}`}
                      >
                        {questionTag(q.category, q.id, idx)}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-1">
                      {/* THE ROW'S COMPARTMENT, changed where it stands. The
                          only way into a compartment that has no questions
                          yet, and the way out of every one. */}
                      {/* The design system's picker, never a native select
                          (owner rule: no operating-system grey list on a
                          recruiter screen). Six fixed names, so no search box;
                          in flow, not floating, because the row is inside a
                          scrolling form. Its trigger is named "Section for
                          question N" plus the current section. */}
                      <div className="w-48" data-question-section={q.category ?? NO_SECTION}>
                        <Combobox
                          id={`${q.rowKey}-section`}
                          aria-label={`Section for question ${n}`}
                          size="sm"
                          searchable={false}
                          value={q.category ?? NO_SECTION}
                          onChange={(value) => setRowBucket(q.rowKey, value)}
                          options={sectionOptions(q.category, known)}
                          placeholder="Section"
                          searchLabel={`Section for question ${n}`}
                          listLabel="Sections"
                        />
                      </div>
                      {/* `aria-disabled` at the ends, NOT `disabled`, for the
                          reason the Rephrase button gives below: a real
                          `disabled` blurs the button the moment a keyboard
                          press moves its row to the end, and focus falls to
                          <body>. The handler returns without a change. */}
                      <Button
                        id={rowControlId(q.rowKey, "up")}
                        type="button"
                        variant="ghost"
                        size="sm"
                        className={cx(ROW_CONTROL, MOVE_INERT)}
                        aria-label={`Move question ${n} up`}
                        aria-disabled={atTop}
                        onClick={() => stepRow(q.rowKey, "up")}
                      >
                        <span aria-hidden="true">↑</span>
                      </Button>
                      <Button
                        id={rowControlId(q.rowKey, "down")}
                        type="button"
                        variant="ghost"
                        size="sm"
                        className={cx(ROW_CONTROL, MOVE_INERT)}
                        aria-label={`Move question ${n} down`}
                        aria-disabled={atBottom}
                        onClick={() => stepRow(q.rowKey, "down")}
                      >
                        <span aria-hidden="true">↓</span>
                      </Button>
                      <button
                        type="button"
                        onClick={() => void rephrase(q.rowKey)}
                        // `aria-disabled`, NOT `disabled`, and the handler
                        // guards — the idiom `AskHikuButton` already uses
                        // twice in this codebase, for the reason stated
                        // there: a real `disabled` blurs the element the
                        // instant it is pressed by keyboard, dropping the
                        // user to <body> so the next Tab restarts from the
                        // top of the page. jsdom does not reproduce that
                        // blur, which is exactly why a test suite cannot be
                        // the thing that catches it.
                        //
                        // Nothing is faded either. `disabled:opacity-50` put
                        // the whole eight-button column at 2.56:1 the moment
                        // one request went out, which reads as "the form
                        // broke" rather than "one request is out" — and it
                        // landed hardest on the one row whose label is the
                        // only progress this feature shows.
                        aria-disabled={rephraseInert}
                        aria-busy={busy}
                        // THE STATE IS IN THE ACCESSIBLE NAME. A static
                        // `aria-label` OVERRIDES the visible text, so
                        // "Rephrasing…" was rendered on screen and invisible
                        // to a screen reader — and the visible label was no
                        // longer contained in the accessible name, which is
                        // SC 2.5.3 (Label in Name) verbatim.
                        aria-label={busy ? `Rephrasing question ${n}…` : `Rephrase question ${n}`}
                        // Quiet, one per question: seven filled pills outweighed
                        // Save, which is the one filled action on this form. NO
                        // `opacity-*`: the state a reader waits on is the one a
                        // fade would make hardest to read.
                        className={`inline-flex min-h-9 items-center rounded-control border px-3 text-label font-medium transition-colors duration-hover focus:outline-none focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-ink ${
                          rephraseInert
                            ? 'cursor-not-allowed border-line-strong bg-surface-secondary text-ink-tertiary'
                            : 'border-[var(--control)] bg-surface text-ink hover:bg-surface-secondary'
                        }${busy ? ' cursor-progress' : ''}`}
                      >
                        {busy ? "Rephrasing…" : "Rephrase"}
                      </button>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={() => removeQuestion(q.rowKey)}
                        aria-label={`Remove question ${n}`}
                        disabled={questions.length === 1}
                      >
                        Remove
                      </Button>
                    </div>
                  </div>
                  <div className="flex flex-col gap-3">
                    <Field
                      className="min-w-0 flex-1"
                      label={`Question ${n}`}
                      // By the row's own key, so the label, the error and
                      // focus after an insert all follow the question.
                      id={rowControlId(q.rowKey, "input")}
                      // The row's OWN failure wins over the static validation
                      // message: "Hiku could not rephrase that" is news, and
                      // the gate complaint underneath it is what the operator
                      // already knew.
                      error={
                        (rephraseError?.rowKey === q.rowKey ? rephraseError.message : null) ??
                        issue ??
                        undefined
                      }
                    >
                      {({ id, describedBy, invalid }) => (
                        <TextField
                          id={id}
                          aria-describedby={describedBy}
                          value={q.question}
                          onChange={(e) =>
                            updateQuestion(q.rowKey, { question: e.target.value })
                          }
                          placeholder="Question text…"
                          aria-invalid={invalid}
                        />
                      )}
                    </Field>
                    <QuestionPartsLine
                      entry={questionParts?.get(q.id)}
                      edited={savedText.get(q.id) !== q.question.trim()}
                    />
                  </div>
                  <div>
                    {/* A NEW QUESTION IN THE MIDDLE, in this row's
                        compartment. Named apart from the section's own "Add
                        question", which still appends at the end; the visible
                        words lead the accessible name (SC 2.5.3). */}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className={ROW_CONTROL}
                      aria-label={`Insert below question ${n}`}
                      onClick={() => insertQuestionAfter(q.rowKey)}
                    >
                      Insert below
                    </Button>
                  </div>
                </div>
                </div>
              );
            })}
          </div>
        </div>

        {formError && (
          <InlineNotice tone="danger" role="alert">
            {formError}
          </InlineNotice>
        )}

        {asking && (
          <InlineNotice
            tone="warning"
            role="alert"
            action={
              <span className="flex flex-wrap gap-2">
                <Button
                  ref={keepEditingRef}
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    setLeaving(null);
                    if (nextEdit) onKeepThisEdit();
                    else saveRef.current?.focus();
                  }}
                >
                  Keep editing
                </Button>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  onClick={() => {
                    const going = leaving;
                    const next = nextEdit;
                    if (going === "save") {
                      // Only the question goes. This form closes when the save
                      // lands, and that clears the flag; a save that fails or is
                      // refused leaves the edits on screen, still unsaved, so
                      // the next way out has to ask again.
                      setLeaving(null);
                      if (next) onKeepThisEdit();
                      void submit();
                      return;
                    }
                    scorecardChanged(false);
                    if (going === "cancel") onCancel();
                    else if (next) onOpenNextEdit(next);
                  }}
                >
                  Discard scorecard changes
                </Button>
              </span>
            }
          >
            The scorecard below has changes that are not saved. Save scorecard keeps them.
          </InlineNotice>
        )}

        </>)}

        <div className="flex flex-wrap gap-2 pt-1">
          {showRest && (
            <Button ref={saveRef} type="submit" variant="primary" loading={saving}>
              {role ? "Save changes" : "Create agent"}
            </Button>
          )}
          <Button
            type="button"
            variant="secondary"
            onClick={() => {
              if (scorecardDirty) setLeaving("cancel");
              else onCancel();
            }}
          >
            Cancel
          </Button>
        </div>
      </form>
    </GlassPanel>

      {/*
        Per-role scorecard configuration. Only for an EXISTING role — a new,
        unsaved role has no id to attach a scorecard version to. Save the role
        first, reopen it, then configure the scorecard here.
      */}
      {role && <RoleScorecardEditor roleId={role.id} onDirtyChange={scorecardChanged} />}
    </div>
  );
}
