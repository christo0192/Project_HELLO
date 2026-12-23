-- 0242 (M047, dark): the documents Ask Hiku writes for people (a one-page report, a chart, a picture of the numbers).
-- Owner, 2026-12-23: "the bot should be able to generate images and pdfs for reports based on the user. give enough
-- freedom for the claude for this." Hiku cannot paint photographs, but it can write a designed page of HTML, CSS and
-- inline SVG. The chat shows it inside a sandboxed frame and the person can download it as a PDF, a PNG or an HTML file.
--
-- WHY A TABLE. A chat message's card is capped at 65,536 bytes by the database (0196), and the page Hiku wrote is far
-- larger (up to about 400 KB of source). The card in the chat carries the title, a one-line summary, the page kind and
-- the version only; the source lives here, one row per VERSION of a document, so a revision keeps the earlier version.
--
-- WHAT. One new table, screening_v2.hiku_documents, service-role only (as 0196's tables):
--   document_id + version   the key: a document keeps its id across revisions, version counts from 1;
--   conversation_id         the chat it was made in (a key to hiku_conversations: the document goes with its chat);
--   owner_id                the chat's owner (a plain uuid, as the other Hiku tables: no key to an existing table);
--   title, summary, page    what the card shows; page is one of five kinds (a4 or letter, portrait or landscape, or
--                           'image' for a single chart or picture with its own width and height in pixels);
--   html, css               the source Hiku wrote, exactly as it passed the API's checks. It is NEVER served as a page:
--                           the API assembles the final document (its own head and a Content-Security-Policy first)
--                           and the web app draws it only inside a sandboxed frame with no scripts.
-- The API reads and writes with the service role and checks the owner and the chat's state itself; no browser role
-- can reach the table (RLS on, every privilege revoked from public, anon and authenticated).
--
-- SIZE. A CHECK caps html and css at 420,000 bytes each (the API's own limit is about 400 KB together), so one document
-- can never grow without bound whatever the API does.
--
-- RETENTION AND ERASURE (stated plainly, for the owner to decide): the intended retention is 400 days after created_at, as
-- hiku_reports, but NO DELETION JOB EXISTS. Rows stay when a chat is hidden (archived): they cascade only if the chat row itself
-- is deleted, which nothing does. A candidate's erasure (lib/dsar.ts) does NOT reach them: a page may carry a candidate's name,
-- and the same is true today of chat messages and reports. Nothing here changes that.
--
-- DAILY AND PER-CHAT CAPS are counted by the API before each insert, not enforced by the database: two turns of one user at
-- the same moment could overshoot a cap by the few versions one turn may store (the engine runs one turn per chat and limits
-- a user's turns at once), and the per-turn, per-document and per-row limits bound the rest.
--
-- KEYS AND LOCKS. The only foreign key is to the new hiku_conversations table's primary key (on delete cascade, as
-- hiku_attachments: the chat's documents go with the chat). Creating it takes a brief lock on hiku_conversations;
-- lock_timeout first, as 0196 asks of later migrations. Everything else is new, so no existing row is touched or
-- rewritten. Idempotent: every statement can run twice. The migration role is not a superuser: nothing here needs one
-- (no function, no custom SET clause).
set local lock_timeout = '10s';

create table if not exists screening_v2.hiku_documents (
  document_id     uuid not null default gen_random_uuid(),
  version         integer not null default 1,
  conversation_id uuid not null references screening_v2.hiku_conversations(id) on delete cascade,
  owner_id        uuid not null,
  title           text not null,
  summary         text not null,
  page            text not null,
  width_px        integer null,
  height_px       integer null,
  html            text not null,
  css             text not null default '',
  created_at      timestamptz not null default now(),
  primary key (document_id, version),
  constraint chk_hiku_documents_version check (version between 1 and 1000),
  constraint chk_hiku_documents_title check (length(title) between 1 and 200),
  constraint chk_hiku_documents_summary check (length(summary) between 1 and 300),
  constraint chk_hiku_documents_page
    check (page in ('a4-portrait', 'a4-landscape', 'letter-portrait', 'letter-landscape', 'image')),
  constraint chk_hiku_documents_size_shape check (
    (page = 'image' and width_px is not null and height_px is not null
      and width_px between 200 and 4000 and height_px between 200 and 4000)
    or (page <> 'image' and width_px is null and height_px is null)
  ),
  constraint chk_hiku_documents_source check (
    octet_length(html) between 1 and 420000 and octet_length(css) <= 420000
  )
);

-- A person's documents of the day (the daily cap) and a chat's documents (the per-chat cap, and the listing).
create index if not exists idx_hiku_documents_owner_recent
  on screening_v2.hiku_documents (owner_id, created_at desc);
create index if not exists idx_hiku_documents_conversation
  on screening_v2.hiku_documents (conversation_id, created_at);
create index if not exists idx_hiku_documents_retention
  on screening_v2.hiku_documents (created_at);

alter table screening_v2.hiku_documents enable row level security;
revoke all on screening_v2.hiku_documents from public, anon, authenticated;
revoke all on screening_v2.hiku_documents from service_role;
grant select, insert, update, delete on screening_v2.hiku_documents to service_role;

comment on table screening_v2.hiku_documents is
  'Ask Hiku: a document Hiku wrote in a chat (HTML, CSS and inline SVG source), one row per version. The source is '
  'never served as a page: the API assembles the final document with its own Content-Security-Policy first and the '
  'web app draws it only inside a sandboxed frame without scripts. Goes with its chat. Intended retention 400 days '
  'after created_at; no deletion job exists yet.';
comment on column screening_v2.hiku_documents.document_id is 'The document''s id, kept across revisions (the first version''s id).';
comment on column screening_v2.hiku_documents.version is 'Counts from 1; a revision adds a row and keeps the earlier ones.';
comment on column screening_v2.hiku_documents.page is 'a4-portrait, a4-landscape, letter-portrait, letter-landscape, or image (a single chart or picture with width_px and height_px).';
comment on column screening_v2.hiku_documents.html is 'The body markup Hiku wrote (may carry text other people wrote, a candidate''s name): untrusted, drawn only in a sandboxed frame.';
comment on column screening_v2.hiku_documents.css is 'The stylesheet Hiku wrote: untrusted, drawn only in a sandboxed frame under a Content-Security-Policy that allows no network.';
