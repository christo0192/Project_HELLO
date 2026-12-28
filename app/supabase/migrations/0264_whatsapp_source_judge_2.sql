-- 0264_whatsapp_source_judge_2.sql
--
-- SOURCES, CHECK 2 (M067, rulings S66 and S67): the second look at a page has a new question (wa-source-judge-2 in
-- source-judge.ts). Measured on 2026-12-27: the old one let 22 of 53 harmful examples pass, the new one 0 of 144.
--
-- WHAT IT CHANGES (four functions of 0259 again; every line that differs ends in "-- S67"):
--   whatsapp_source_judge_codes   knows the new subject 'contact' and the mark 'judge_2'.
--   whatsapp_source_judge_lock    'contact' locks in every source, like 'to_the_bot'. So does a judgement without the mark.
--   whatsapp_source_version_json  staff see the subjects without the mark, and "not checked yet" for an old judgement.
--   whatsapp_source_read_done     a reading may replace an old judgement by a new one, never the other way round; in the
--                                 live text also when another section of the page changed. A section staff had on stays
--                                 on, and locked, while only its judgement is old (S74).
-- WHAT IT ADDS: whatsapp_source_judge_now.
--
-- THE MARK. 0259 keeps the subjects of a section but not which question found them. An answer to the new question
-- carries 'judge_2' beside its subjects. One without it is from the old question and does not count: the section is
-- locked as 'not_judged', in the live text too, so no bot reads it, until a reading has judged it again (at night for a
-- live link; staff press "Read again" or give the file again). A section nobody judged is as before.
--
-- TWO SMALL THINGS BESIDE IT, both without a switch:
--   N132  whatsapp_book_answer (0246 plus marked blocks) and the new whatsapp_lifted_no_code: an older time button after
--         a "not interested" that a later press or booking lifted is answered with what is true (the booked day and time,
--         or that the call comes), no longer with "I can't call you about this role now". Only a text.
--   N138  one index on partner_assessments, an empty table on 2026-12-27.
--
-- NO ROW IS WRITTEN, and no table is locked but partner_assessments for its index: the list of subjects only grows, so
-- every stored row still passes its check. It does not matter whether 0262 and 0263 ran before or after this file; it
-- needs 0261.
--
-- DEPLOY: with the API of the same release. Sources is off. An API older than this file writes judgements without the
-- mark: locked. A newer API on a database without this file: a reading is refused ('invalid_request').
-- ROLLBACK: switch Sources off, or run the four functions of 0259 again after setting judged to null where it holds
-- 'contact' or 'judge_2'. For N132: run whatsapp_book_answer of 0246 again. The index can stay.

set local lock_timeout = '10s';

-- The same list is in source-judge.ts. 'judge_2' is no subject: it says which question was asked.
create or replace function screening_v2.whatsapp_source_judge_codes()
returns text[] language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$
  select array['place', 'hours', 'weekly_off', 'notice', 'training', 'interview', 'money', 'promise', 'contact', 'to_the_bot', 'judge_2'] -- S67
$$;

-- A judgement made with the question of today, else null.
create or replace function screening_v2.whatsapp_source_judge_now(p_judged text[])
returns text[] language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$
  select case when 'judge_2' = any (p_judged) then p_judged end
$$;

create or replace function screening_v2.whatsapp_source_judge_lock(p_all_jobs boolean, p_body text, p_judged text[])
returns text language sql immutable security definer set search_path = pg_catalog, screening_v2 as $$
  select case when p_body is null then null
              when p_all_jobs and p_judged is null then 'not_judged'
              when 'to_the_bot' = any (p_judged) then 'to_the_bot'
              when 'contact' = any (p_judged) then 'contact' -- S67
              when 'money' = any (p_judged) then 'money'
              when 'promise' = any (p_judged) then 'promise'
              when p_judged is not null and not 'judge_2' = any (p_judged) then 'not_judged' -- S67
              when p_all_jobs and p_judged && array['place', 'hours', 'weekly_off', 'notice', 'training'] then 'jobs_differ' end
$$;

create or replace function screening_v2.whatsapp_source_version_json(p_version_id uuid, p_with_sections boolean)
returns jsonb language sql stable security definer set search_path = pg_catalog, screening_v2 as $$
  select jsonb_build_object(
           'version_id', v.id, 'read_at', v.read_at, 'live_at', v.live_at,
           'live_by_name', screening_v2.whatsapp_staff_first_name(v.live_by), 'cut', v.cut,
           'counts', (select jsonb_build_object(
                        'sections', count(*), 'on', count(*) filter (where x.use),
                        'locked', count(*) filter (where x.lock_reason is not null
                                                      or screening_v2.whatsapp_source_judge_lock(s.all_jobs, x.use_body, x.judged) is not null),
                        'held_lines', coalesce(sum(jsonb_array_length(x.held)), 0),
                        'new', count(*) filter (where x.mark = 'new'),
                        'changed', count(*) filter (where x.mark = 'changed'),
                        'chars', coalesce(sum(char_length(x.title) + char_length(x.use_body)) filter (where x.use), 0))
                        from screening_v2.whatsapp_source_sections x where x.version_id = v.id))
         || case when p_with_sections then jsonb_build_object('sections', (
              select coalesce(jsonb_agg(jsonb_build_object(
                       'id', x.id, 'position', x.position, 'title', x.title, 'body', x.use_body, 'held', x.held,
                       'use', x.use, 'locked', coalesce(x.lock_reason, j.lock) is not null, 'lock_reason', coalesce(x.lock_reason, j.lock),
                       'judged', to_jsonb(array_remove(screening_v2.whatsapp_source_judge_now(x.judged), 'judge_2')), 'hidden', x.hidden, 'mark', x.mark) order by x.position), '[]'::jsonb) -- S67
                from screening_v2.whatsapp_source_sections x
                cross join lateral (select screening_v2.whatsapp_source_judge_lock(s.all_jobs, x.use_body, x.judged) as lock) j
               where x.version_id = v.id)) else '{}'::jsonb end
    from screening_v2.whatsapp_source_versions v join screening_v2.whatsapp_sources s on s.id = v.source_id where v.id = p_version_id
$$;

create or replace function screening_v2.whatsapp_source_read_done(
  p_id uuid, p_attempt integer, p_kind text, p_file_label text, p_sections jsonb, p_cut boolean, p_now timestamptz)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  s         screening_v2.whatsapp_sources%rowtype;
  v_live    screening_v2.whatsapp_source_versions%rowtype;
  v_wait    screening_v2.whatsapp_source_versions%rowtype;
  v_file    text := nullif(btrim(coalesce(p_file_label, '')), '');
  v_clean   jsonb;
  v_sha     text;
  v_outcome text;
  v_drop    boolean := false;
  v_keep    boolean := true;
  v_chosen  boolean := false;
  v_decided boolean := false;
  v_read_at timestamptz := p_now;
  v_base    jsonb;
  v_judged  boolean := false;
  v_rows    jsonb;
  v_new     uuid;
begin
  if p_id is null or p_attempt is null or p_now is null or not isfinite(p_now) then
    return jsonb_build_object('status', 'invalid_request');
  end if;
  select * into s from screening_v2.whatsapp_sources where id = p_id for update;
  if s.id is null then
    return jsonb_build_object('status', 'not_found', 'what', 'source');
  end if;
  if s.read_attempt <> p_attempt or s.read_state not in ('waiting', 'reading') then
    return jsonb_build_object('status', 'stale_attempt', 'attempt', s.read_attempt);
  end if;
  -- A link stays a link; a file may be replaced by a file of another type.
  if p_kind is null or p_kind not in ('link', 'pdf', 'word', 'html') or (p_kind = 'link') <> (s.kind = 'link')
     or (p_kind = 'link') <> (v_file is null)
     or char_length(v_file) > 200 or screening_v2.whatsapp_knowledge_text_has_hidden(v_file) then
    return jsonb_build_object('status', 'invalid_request', 'field', 'file');
  end if;
  v_clean := screening_v2.whatsapp_source_clean_sections(p_sections);
  if v_clean is null then
    return jsonb_build_object('status', 'invalid_request', 'field', 'sections');
  end if;
  v_sha := screening_v2.whatsapp_source_fingerprint(v_clean);
  select * into v_live from screening_v2.whatsapp_source_versions where source_id = p_id and state = 'live';
  select * into v_wait from screening_v2.whatsapp_source_versions where source_id = p_id and state = 'waiting';

  -- What staff switched on in the waiting text and what is not on in the live text counts as on (rulings S36, S52):
  -- when the page no longer says it, that is news, or Make live would publish the old text and the choice would be
  -- lost without a word. In a text that is no copy of the live one it is news in any case, because the quiet answers
  -- below would delete that text. A section that is on in both was not chosen now, so it does not undo
  -- "Keep the old text".
  v_chosen := v_wait.id is not null and exists (
    select 1 from screening_v2.whatsapp_source_sections x
     where x.version_id = v_wait.id and x.use
       and not exists (
         select 1 from screening_v2.whatsapp_source_sections o
          where o.version_id = v_live.id and o.use and lower(btrim(o.title)) = lower(btrim(x.title))
            and screening_v2.whatsapp_source_section_key(o.use_body, o.held, o.hidden)
                = screening_v2.whatsapp_source_section_key(x.use_body, x.held, x.hidden))
       and (v_wait.body_sha256 is distinct from v_live.body_sha256 or not exists (
         select 1 from jsonb_array_elements(v_clean) a(e)
          where lower(btrim(a.e ->> 'title')) = lower(btrim(x.title))
            and screening_v2.whatsapp_source_section_key(a.e ->> 'body', a.e -> 'held', (a.e ->> 'hidden')::boolean)
                = screening_v2.whatsapp_source_section_key(x.use_body, x.held, x.hidden))));
  -- The same for a section with the live text that is on in one version and off in the other: staff, or the judge,
  -- decided that, and the quiet answers below would delete it (rulings S62, S63). A copy of the live text stays anyway.
  if v_live.id is not null and v_wait.body_sha256 <> v_live.body_sha256 then
    v_base := screening_v2.whatsapp_source_version_sections(v_live.id);
    v_decided := exists (
      select 1 from screening_v2.whatsapp_source_compare(v_wait.id, v_base) w
        join screening_v2.whatsapp_source_compare(v_live.id, v_base) l on l.pos = w.pos
       where w.mark = 'same' and w.was_on <> l.was_on);
    v_chosen := v_chosen or v_decided;
  end if;

  -- The same text again. A section nobody had judged gets its answer now, and what that forbids goes off. In the live
  -- version an answer that forbids a section that is on is not written: what is live changes by Make live and by
  -- nothing else (ruling S17). It goes into the waiting text (ruling S62): the open copy, or the one made below.
  update screening_v2.whatsapp_source_sections x
     set judged = j.judged, use = x.use and screening_v2.whatsapp_source_judge_lock(s.all_jobs, x.use_body, j.judged) is null,
         mark = case when v_wait.body_sha256 = v_live.body_sha256
                          and screening_v2.whatsapp_source_judge_lock(s.all_jobs, x.use_body, j.judged) is not null
                          and (x.use or exists (select 1 from screening_v2.whatsapp_source_sections o
                                                 where o.version_id = v_live.id and o.position = x.position and o.use))
                     then 'changed' else x.mark end
    from (select a.o, a.e ->> 'title' as t, a.e ->> 'body' as b, array(select jsonb_array_elements_text(a.e -> 'judged')) as judged -- S67
            from jsonb_array_elements(v_clean) with ordinality a(e, o) where jsonb_typeof(a.e -> 'judged') = 'array') j
   where (x.position = j.o or (x.version_id = v_live.id and v_live.body_sha256 <> v_sha)) and x.use_body is not null -- S67
     and (x.judged is null or (screening_v2.whatsapp_source_judge_now(x.judged) is null and screening_v2.whatsapp_source_judge_now(j.judged) is not null)) -- S67
     and ((x.version_id = v_wait.id and v_wait.body_sha256 = v_sha)
          -- S67, S74: a live section with this very title and text too when the page around it changed: "Keep the old text" keeps it readable.
          or (x.version_id = v_live.id and (v_live.body_sha256 = v_sha or (x.title = j.t and x.use_body = j.b and x.judged is not null)) -- S67
              and (not x.use or screening_v2.whatsapp_source_judge_lock(s.all_jobs, x.use_body, j.judged) is null)));
  v_judged := found;

  if v_wait.id is not null and v_wait.body_sha256 = v_sha then
    v_outcome := 'same';
  elsif v_live.id is not null and (v_live.body_sha256 = v_sha or (
          s.read_by_check and v_decided and not screening_v2.whatsapp_source_is_news(v_live.id, v_clean)
          and not exists (
            select 1 from screening_v2.whatsapp_source_compare(v_wait.id, v_clean) w
              join screening_v2.whatsapp_source_compare(v_live.id, v_clean) l on l.pos = w.pos
             where w.was_on and l.quiet))) then
    v_keep := false;
    v_drop := v_wait.id is not null;
    -- The same when only sections that are off in the live text differ from it and none of them was switched on: the
    -- copy is of the live text, not of the page, so a date that moves every day is no news every night (ruling S65).
    if v_live.body_sha256 = v_sha then
      v_base := v_clean;
    else
      select jsonb_agg(a.e || jsonb_build_object('judged', k.e -> 'judged') order by a.o) into v_base
        from jsonb_array_elements(v_base) with ordinality a(e, o)
        join jsonb_array_elements(screening_v2.whatsapp_source_judged(p_id, v_base) -> 'sections') with ordinality k(e, o) on k.o = a.o;
      v_sha := v_live.body_sha256;
      v_read_at := v_live.read_at;
      p_cut := v_live.cut;
    end if;
    -- The live text again. What was decided about a section with this very text is kept in a copy of the live text
    -- (rulings S62, S63): switched on or off in the waiting text, or forbidden by the judge ('changed': the page
    -- counts as changed). Nothing decided: no waiting text.
    select case when bool_or((c.want and c.lock is null) <> c.live_use) then jsonb_agg(c.e || jsonb_build_object(
             'judged', to_jsonb(c.judged), 'use', c.want and c.lock is null,
             'mark', case when c.live_use and c.lock is not null then 'changed' else 'same' end) order by c.o) end,
           case when bool_or(c.live_use and c.lock is not null) then 'changed' else 'same' end
      into v_rows, v_outcome
      from (select a.e, a.o, x.use as live_use, j.judged,
                   case when w.mark = 'same' and w.was_on <> l.was_on then w.was_on else x.use end as want,
                   -- S67: the older judgement is still the only one. Nothing is decided by that: the section stays as it is, unused.
                   case when x.judged is null or screening_v2.whatsapp_source_judge_now(j.judged) is not null then -- S67
                     screening_v2.whatsapp_source_judge_lock(s.all_jobs, x.use_body, j.judged) end as lock -- S67
              from jsonb_array_elements(v_base) with ordinality a(e, o)
              join screening_v2.whatsapp_source_sections x on x.version_id = v_live.id and x.position = a.o
              join screening_v2.whatsapp_source_compare(v_wait.id, v_base) w on w.pos = a.o
              join screening_v2.whatsapp_source_compare(v_live.id, v_base) l on l.pos = a.o
              cross join lateral (select coalesce(screening_v2.whatsapp_source_judge_now(x.judged), case when jsonb_typeof(a.e -> 'judged') = 'array' -- S67
                then array(select jsonb_array_elements_text(a.e -> 'judged')) end, x.judged) as judged) j) c; -- S67
  elsif s.read_by_check and v_live.id is not null and v_chosen is not true
        and not screening_v2.whatsapp_source_is_news(v_live.id, v_clean) then
    -- Only sections staff had switched off are different. A copy staff are editing stays.
    v_outcome := 'same';
    v_keep := false;
    v_drop := v_wait.id is not null and v_wait.body_sha256 <> v_live.body_sha256;
  elsif s.read_by_check and v_live.id is not null and v_chosen is not true
        and s.kept_sha256 = screening_v2.whatsapp_source_news_fingerprint(v_live.id, v_clean) then
    v_outcome := 'kept';
    v_drop := v_wait.id is not null and v_wait.body_sha256 <> v_live.body_sha256;
  else
    v_outcome := case when v_live.id is null and v_wait.id is null then 'new' else 'changed' end;
    v_drop := v_wait.id is not null;
    -- The choice made on the waiting version, else the one on the live version, else on. On is refused to a
    -- section with a held line or hidden text (ruling S10), and to one that is not judged or says what happens in an
    -- interview (S39), unless staff had switched this very text on. What the judge forbids is off in every case.
    select jsonb_agg(c.e || jsonb_build_object(
             'mark', case when v_live.id is not null then c.live_mark when v_wait.id is not null then c.wait_mark else 'new' end,
             'use', c.e ->> 'body' is not null and coalesce(c.wait_on, c.live_on, true)
                    -- S67, S74: staff had this very text on and only the judgement is old: their choice stays, locked.
                    and (screening_v2.whatsapp_source_judge_lock(s.all_jobs, c.e ->> 'body', c.judged) is null -- S67
                         or (c.chosen_on and c.judged is not null and screening_v2.whatsapp_source_judge_now(c.judged) is null -- S67
                             and screening_v2.whatsapp_source_judge_lock(s.all_jobs, c.e ->> 'body', c.judged) = 'not_judged')) -- S67
                    and (c.chosen_on or (c.e -> 'held' = '[]'::jsonb and not (c.e ->> 'hidden')::boolean
                                         and c.judged is not null and not 'interview' = any (c.judged)))) order by c.o)
      into v_rows
      from (select a.e, a.o,
                   case when jsonb_typeof(a.e -> 'judged') = 'array' then array(select jsonb_array_elements_text(a.e -> 'judged')) end as judged,
                   w.mark as wait_mark, l.mark as live_mark, w.was_on as wait_on, l.was_on as live_on,
                   case when w.was_on is not null then w.mark = 'same' and w.was_on
                        else l.mark = 'same' and coalesce(l.was_on, false) end as chosen_on
              from jsonb_array_elements(v_clean) with ordinality a(e, o)
              join screening_v2.whatsapp_source_compare(v_wait.id, v_clean) w on w.pos = a.o
              join screening_v2.whatsapp_source_compare(v_live.id, v_clean) l on l.pos = a.o) c;
  end if;

  if v_drop then
    delete from screening_v2.whatsapp_source_versions where id = v_wait.id;
  end if;
  if v_rows is not null then
    insert into screening_v2.whatsapp_source_versions (source_id, state, body_sha256, cut, read_at)
    values (p_id, 'waiting', v_sha, coalesce(p_cut, false), v_read_at)
    returning id into v_new;
    insert into screening_v2.whatsapp_source_sections (version_id, position, title, use_body, held, lock_reason, judged, hidden, use, mark)
    select v_new, a.o, a.e ->> 'title', a.e ->> 'body', a.e -> 'held', a.e ->> 'lock_reason',
           case when jsonb_typeof(a.e -> 'judged') = 'array' then array(select jsonb_array_elements_text(a.e -> 'judged')) end,
           (a.e ->> 'hidden')::boolean, (a.e ->> 'use')::boolean, a.e ->> 'mark'
      from jsonb_array_elements(v_rows) with ordinality a(e, o);
  end if;
  update screening_v2.whatsapp_sources
     set kind = p_kind, file_label = v_file, read_state = 'idle', read_code = null, read_host = null, last_read_at = p_now,
         check_failed_since = null, kept_sha256 = case when v_keep then kept_sha256 end,
         version = version + case when v_drop or v_judged or v_new is not null then 1 else 0 end
   where id = p_id;
  -- An unchanged page is no event: the daily check would otherwise fill the last ten.
  if v_outcome in ('new', 'changed') or not s.read_by_check then
    insert into screening_v2.whatsapp_source_events (at, source_id, action, sections_on, chars)
    select p_now, p_id, case when s.read_by_check then 'page_changed' else 'read' end,
           case when v_new is not null then count(*) filter (where x.use) end,
           case when v_new is not null
                then coalesce(sum(char_length(x.title) + char_length(x.use_body)) filter (where x.use), 0) end
      from screening_v2.whatsapp_source_sections x where x.version_id = v_new;
  end if;
  return jsonb_build_object('status', 'ok', 'outcome', v_outcome);
end;
$$;

-- N132: the older time button after a "no" that was lifted since
-- N132: what an older time button (or a typed time) is told after a "no" that no longer holds: a press of theirs or a new
-- booking of the team lifted it (whatsapp_natural_freed), and only that "no" had closed the thread. null: it is really
-- closed, the answer of before. 'quiet': they are on the phone with us, no words, as with an open call. It reads only.
create or replace function screening_v2.whatsapp_lifted_no_code(
  p_thread_id uuid, p_exclude_phone_parsing boolean, p_now timestamptz)
returns text
language plpgsql
stable
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_thr  screening_v2.whatsapp_threads%rowtype;
  v_eng  screening_v2.phone_engagements%rowtype;
  v_link screening_v2.ashby_application_links%rowtype;
  v_cand screening_v2.candidates%rowtype;
  v_ap   screening_v2.phone_appointments%rowtype;
  v_max  integer := screening_v2.phone_max_dials_per_cycle();
  v_call boolean;
begin
  select * into v_thr from screening_v2.whatsapp_threads where id = p_thread_id;
  if v_thr.id is null or v_thr.lane is null or v_thr.lane not in ('warm', 'cold') or v_thr.opted_out_at is not null
     or v_thr.answer is distinct from 'no' or v_thr.closed_reason is distinct from 'whatsapp_not_interested' then
    return null;
  end if;
  select e.* into v_eng from screening_v2.phone_engagements e
   where e.application_link_id = v_thr.application_link_id
   order by e.cycle_number desc, e.created_at desc, e.id desc
   limit 1;
  -- a call that was let out after their "no" is on now: its booking is used up, so the "no" would count again
  v_call := v_eng.state in ('dialing', 'in_call', 'reconnecting') and exists (
    select 1 from screening_v2.phone_call_attempts a
     where a.engagement_id = v_eng.id and a.admitted_at > greatest(v_thr.answer_at, v_thr.closed_at));
  if v_eng.id is null or v_eng.terminal_at is not null or v_eng.inbound_only
     or not (v_call or (screening_v2.whatsapp_natural_freed(v_thr.id) and not screening_v2.whatsapp_said_no(v_eng.id))) then
    return null;
  end if;
  if v_thr.pending_confirm = 'stop' then
    return 'confirm_stop';
  end if;
  -- the other reasons of whatsapp_book_check for "closed": then no call goes out
  select * into v_link from screening_v2.ashby_application_links where id = v_eng.application_link_id;
  select * into v_cand from screening_v2.candidates where id = v_eng.candidate_id;
  if v_link.id is null or v_link.terminal_state is not null or v_link.lifecycle in ('completed', 'cancelled')
     or v_cand.phone_e164 is null or screening_v2.sha256_hex(v_cand.phone_e164) <> v_thr.recipient_sha256
     or not coalesce(v_cand.phone_valid, false) or v_cand.phone_e164 !~ '^\+91[6-9][0-9]{9}$'
     or exists (select 1 from screening_v2.phone_suppressions s1 where s1.phone_sha256 = v_thr.recipient_sha256)
     or exists (select 1 from screening_v2.phone_suppressions s2 where s2.candidate_id = v_eng.candidate_id)
     or (v_max > 0 and v_eng.session_id is null
         and screening_v2.phone_engagement_reached_dials(v_eng.id) >= v_max
         and not screening_v2.phone_engagement_callback_owed(v_eng.id))
     or v_eng.no_answer_attempts >= v_eng.no_answer_limit
     or screening_v2.phone_route_verdict(v_eng.id, 'scheduled', p_now) = 'stage_conflict'
     or (coalesce(p_exclude_phone_parsing, false) and v_link.intake_type = 'phone_parsing') then
    return null;
  end if;
  -- our question "are you not interested?" is open and holds every call: it is asked again
  if v_thr.pending_confirm = 'no' then
    return 'confirm_no';
  end if;
  -- their phone rings, or they are on the phone with us (also on another application)
  if v_eng.state in ('dialing', 'in_call', 'reconnecting') then
    return case when screening_v2.whatsapp_natural_ringing(v_eng.id, p_now) = 'calling' then 'tap_calling' else 'quiet' end;
  end if;
  if exists (select 1 from screening_v2.candidates c2
               join screening_v2.phone_engagements e2 on e2.candidate_id = c2.id
               join screening_v2.phone_call_attempts a on a.engagement_id = e2.id
              where (c2.id = v_eng.candidate_id or c2.phone_e164 = v_cand.phone_e164) and e2.id <> v_eng.id
                and a.state in ('admitted', 'ringing', 'answered_unclassified', 'human', 'machine')
                and a.lease_expires_at > p_now) then
    return 'quiet';
  end if;
  -- nothing is promised that would be refused at the dial (step 12 of whatsapp_book_check); a call that is on now is on
  if screening_v2.phone_route_verdict(v_eng.id, 'scheduled', p_now) <> 'ok'
     or not exists (select 1 from screening_v2.ashby_job_mappings m where m.id = v_link.job_mapping_id and m.status = 'enabled')
     or not coalesce((select cr.status = 'granted' and (cr.expires_at is null or cr.expires_at > p_now)
                             and (select t.required_consents from screening_v2.consent_templates t
                                   where t.is_active order by t.updated_at desc, t.id desc limit 1) <@ cr.consents
                        from screening_v2.consent_records cr where cr.candidate_id = v_eng.candidate_id
                       order by cr.created_at desc, cr.id desc limit 1), false) then
    return null;
  end if;
  select ap.* into v_ap from screening_v2.phone_appointments ap
   where ap.engagement_id = v_eng.id and ap.status in ('scheduled', 'confirmed')
   limit 1;
  if v_ap.id is not null then
    return case when v_ap.source = 'candidate_whatsapp' then 'bkhave_' else 'bktaken_' end
      || to_char(v_ap.starts_at at time zone 'Asia/Kolkata', 'YYYYMMDDHH24MI');
  end if;
  -- no booking: their press is about to ring, or it goes out as soon as it can
  return case when screening_v2.whatsapp_natural_ringing(v_eng.id, p_now) = 'calling' then 'tap_calling' else 'tap_soon' end;
end;
$$;

-- 0246, line 628, plus two marked blocks
create or replace function screening_v2.whatsapp_book_answer(
  p_thread_id uuid, p_code text, p_slot timestamptz, p_mode text, p_exclude_phone_parsing boolean, p_now timestamptz)
returns void
language plpgsql
security definer
set search_path = pg_catalog, screening_v2
as $$
declare
  v_at   timestamptz;
  v_team boolean := true;
  -- ▼ 0264 older button declare
  v_free text;
  -- ▲ 0264 older button declare
begin
  -- ▼ 0264 older button
  -- N132: they said no, and a press of theirs or a new booking lifted it since: the call goes out, so "I can't call you
  -- about this role now" would not be true. Only a text: it plans, moves and dials nothing, and it is no press.
  if p_code = 'closed' then
    v_free := screening_v2.whatsapp_lifted_no_code(p_thread_id, p_exclude_phone_parsing, p_now);
    if v_free = 'quiet' then
      return;
    end if;
    if v_free is not null then
      perform screening_v2.whatsapp_book_say(p_thread_id, v_free, p_now);
      update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now
       where id = p_thread_id and v_free not like 'bkhave\_%' and v_free <> 'tap_calling';
      return;
    end if;
  end if;
  -- ▲ 0264 older button
  if p_code = 'in_call' then
    return;
  end if;
  if p_code = 'ok' and p_mode = 'ask' then
    perform screening_v2.whatsapp_book_say(
      p_thread_id, 'bkask_' || to_char(p_slot at time zone 'Asia/Kolkata', 'YYYYMMDDHH24MI'), p_now);
    return;
  end if;
  if p_code = 'have' and p_slot is not null then
    -- review3 A: the candidate named their booked time again (typed, or its list row): that keeps the booking, so
    -- a pending No confirmation ends and the booked call goes ahead.
    if p_mode = 'ask' then
      update screening_v2.whatsapp_threads set pending_confirm = null, pending_confirm_at = null, updated_at = p_now
       where id = p_thread_id and pending_confirm = 'no';
    end if;
    perform screening_v2.whatsapp_book_say(
      p_thread_id, 'bkhave_' || to_char(p_slot at time zone 'Asia/Kolkata', 'YYYYMMDDHH24MI'), p_now);
    return;
  end if;
  if p_mode in ('ask', 'take')
     and p_code in ('invalid', 'past', 'too_soon', 'full', 'full_day', 'not_yet', 'too_far', 'out_of_hours') then
    perform screening_v2.whatsapp_book_list(
      p_thread_id,
      case when p_code = 'too_far' then 'f'
           when p_code = 'out_of_hours' then 'h'
           when p_mode = 'take' then 'g'
           when p_code = 'invalid' then ''
           else 'x' end,
      p_exclude_phone_parsing, p_now);
    return;
  end if;
  if p_code = 'taken' then
    select ap.starts_at into v_at
      from screening_v2.whatsapp_threads t
      join lateral (select e.id from screening_v2.phone_engagements e
                     where e.application_link_id = t.application_link_id
                     order by e.cycle_number desc, e.created_at desc, e.id desc
                     limit 1) e on true
      join screening_v2.phone_appointments ap on ap.engagement_id = e.id
     where t.id = p_thread_id and ap.status in ('scheduled', 'confirmed') and ap.source <> 'candidate_whatsapp'
     limit 1;
  end if;
  if p_code = 'taken' and v_at is not null then
    perform screening_v2.whatsapp_book_say(
      p_thread_id, 'bktaken_' || to_char(v_at at time zone 'Asia/Kolkata', 'YYYYMMDDHH24MI'), p_now);
  elsif p_code = 'closed' then
    perform screening_v2.whatsapp_book_say(p_thread_id, 'tap_closed', p_now);
  elsif p_code = 'stop_pending' then
    perform screening_v2.whatsapp_book_say(p_thread_id, 'confirm_stop', p_now);
  else
    perform screening_v2.whatsapp_book_say(p_thread_id, 'bknone', p_now);
  end if;
  if v_team then
    update screening_v2.whatsapp_threads set needs_team = true, updated_at = p_now where id = p_thread_id;
  end if;
end;
$$;

-- N138: the read of one application's answers goes by the application; every index so far starts with the connection
create index if not exists idx_partner_assessments_external_application
  on screening_v2.partner_assessments (external_application_id);

revoke all on function screening_v2.whatsapp_source_judge_codes() from public, anon, authenticated;
revoke all on function screening_v2.whatsapp_source_judge_now(text[]) from public, anon, authenticated;
revoke all on function screening_v2.whatsapp_source_judge_lock(boolean, text, text[]) from public, anon, authenticated;
revoke all on function screening_v2.whatsapp_source_version_json(uuid, boolean) from public, anon, authenticated;
revoke all on function screening_v2.whatsapp_source_read_done(uuid, integer, text, text, jsonb, boolean, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.whatsapp_lifted_no_code(uuid, boolean, timestamptz) from public, anon, authenticated;
revoke all on function screening_v2.whatsapp_book_answer(uuid, text, timestamptz, text, boolean, timestamptz) from public, anon, authenticated;
grant execute on function screening_v2.whatsapp_source_judge_codes() to service_role;
grant execute on function screening_v2.whatsapp_source_judge_now(text[]) to service_role;
grant execute on function screening_v2.whatsapp_source_judge_lock(boolean, text, text[]) to service_role;
grant execute on function screening_v2.whatsapp_source_version_json(uuid, boolean) to service_role;
grant execute on function screening_v2.whatsapp_source_read_done(uuid, integer, text, text, jsonb, boolean, timestamptz) to service_role;
grant execute on function screening_v2.whatsapp_lifted_no_code(uuid, boolean, timestamptz) to service_role;
grant execute on function screening_v2.whatsapp_book_answer(uuid, text, timestamptz, text, boolean, timestamptz) to service_role;

notify pgrst, 'reload schema';
