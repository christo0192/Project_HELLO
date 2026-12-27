/**
 * Invented sources (M067) for the browser specs and the screenshots: one list with most states, one page
 * with held and hidden sections, one page that changed, one that is over the limit, and the worst case.
 */
import type { Source, SourceSection } from '../../src/lib/bot-sources-types';
import { IDLE, makeLive, makeSection, makeSource, makeVersion } from '../../src/test/botSourcesFixtures';
import { BK_JOB_BDA, BK_JOB_SALES, BK_LONG_JOB } from './bot-knowledge';

const on = (title: string, body: string, over: Partial<SourceSection> = {}) => makeSection({ title, body, ...over });

const about = () => [
  on('What to wear', 'Smart casual clothes are fine on every day. There is no uniform.'),
  on('Leave', 'You get 18 days of leave in a year, and public holidays on top. Leave starts to count from your first day.'),
  on('Your first month', 'Your first week is for meeting people and learning the tools.\n\nTeams sit together, and every new joiner gets a buddy for the first month.'),
];

/** "Needs review": switched-on sections, a section with held lines, one of only held lines, a hidden and a locked one. */
export function careersPage(): Source {
  return makeSource({
    label: 'Careers page',
    url: 'https://www.example.com/careers',
    waiting: makeVersion([
      ...about(),
      on('Health insurance', 'Every employee gets health insurance from the first day.\nYour parents can be added after six months.', {
        use: false,
        held: [
          { text: 'The sum insured is Rs 5,00,000 for each family.', reason: 'money' },
          { text: 'Write to benefits@example.com to add your parents.', reason: 'contact' },
        ],
      }),
      on('Offer and joining', '', { body: null, use: false, locked: true, held: [{ text: 'You will get your offer letter within two days.', reason: 'promise' }] }),
      on('Where we sit', 'Nobody here has a fixed desk.', { use: false, locked: true, lock_reason: 'jobs_differ', judged: ['place'] }),
      on('Meeting the team', 'You talk to two people from the team, and then to the manager.', { use: false, judged: ['interview'] }),
      on('Our book club', 'We read one book a month and talk about it over tea.', { use: false, locked: true, lock_reason: 'not_judged', judged: null }),
      on('Do I need a laptop?', 'No. You get a laptop on your first day.', { use: false, hidden: true }),
      on('Call us on 00000 00000', 'Our team is happy to talk to you about life at the company.', { use: false, locked: true, lock_reason: 'contact' }),
    ]),
  });
}

/** "Page changed": live, with a new text of the page to look at. */
export function changedPage(): Source {
  const [hours, leave, office] = about();
  return makeSource({
    label: 'About us page',
    live: makeLive([hours, leave, on('Cab service', 'Cabs are there for everyone who leaves after 9 pm.')]),
    waiting: makeVersion([
      { ...hours },
      { ...leave, body: 'You get 21 days of leave in a year, and public holidays on top. Leave starts to count from your first day.', mark: 'changed' },
      { ...office, mark: 'new', use: false },
    ]),
  });
}

export function manySources(): Source[] {
  return [
    changedPage(),
    careersPage(),
    makeSource({ label: 'Sales handbook 2026.pdf', kind: 'pdf', url: null, file_label: 'Sales handbook 2026.pdf', bot: 'lexy', all_jobs: false, job_mapping_id: BK_JOB_SALES, job_title: BK_LONG_JOB, live: makeLive(about()) }),
    makeSource({ label: 'Training plan', kind: 'word', url: null, file_label: 'Training plan.docx', bot: 'christy', all_jobs: false, job_mapping_id: BK_JOB_BDA, job_title: 'Business Development Associate', read: { ...IDLE, state: 'reading' }, last_read_at: null }),
    makeSource({ label: 'Benefits', url: 'https://www.example.com/benefits', read: { ...IDLE, state: 'failed', code: 'login_needed' }, last_read_at: null }),
    makeSource({ label: 'Life at the company', url: 'https://www.example.com/life', live: makeLive(about()), check_failed_since: '2026-09-12T06:00:00.000Z', check_failed_code: 'site_refused' }),
    makeSource({ label: 'Campus brochure.pdf', kind: 'pdf', url: null, file_label: 'Campus brochure.pdf', all_jobs: false, job_mapping_id: '5b000000-0000-4000-8000-0000000000ff', job_title: 'Campus Ambassador', job_removed: true, live: makeLive(about()) }),
  ];
}

/** 23,000 characters live already, and a page that does not fit beside them. */
export function overLimit(): [Source, Source] {
  const page = careersPage();
  const extra = Array.from({ length: 4 }, (_, i) =>
    on(`Our story, part ${i + 1}`, 'We started with a small team and one idea: good training changes careers. '.repeat(6).trim()));
  return [
    makeSource({ label: 'Company handbook.pdf', kind: 'pdf', url: null, file_label: 'Company handbook.pdf', live: makeLive(Array.from({ length: 23 }, (_, i) => on(`Chapter ${i + 1}`, 'word '.repeat(200).trim()))) }),
    { ...page, waiting: makeVersion([...extra, ...(page.waiting?.sections ?? [])]) },
  ];
}

export const LONG_WORD = 'Pneumono'.repeat(15);
export const LONG_NAME = `${'Everything about working with us in every city '.repeat(2)}${'\u0939\u092E\u093E\u0930\u0947 \u0928\u093F\u092F\u092E'}`.slice(0, 118);

/** 60 sections, 200 held lines in one of them, a word of 120 letters without a space, Devanagari, long names. */
export function worstCase(): Source {
  const sections = Array.from({ length: 58 }, (_, i) => on(`Section ${i + 1}`, `Fact number ${i + 1} about the company.`));
  return makeSource({
    label: LONG_NAME,
    url: `https://www.example.com/${'a-very-long-address-'.repeat(12)}`,
    all_jobs: false,
    job_mapping_id: BK_JOB_SALES,
    job_title: BK_LONG_JOB,
    waiting: makeVersion([
      on(LONG_WORD, `${LONG_WORD}\n\u0939\u0930 \u0915\u0930\u094D\u092E\u091A\u093E\u0930\u0940 \u0915\u094B \u092A\u0939\u0932\u0947 \u0926\u093F\u0928 \u0938\u0947 \u092C\u0940\u092E\u093E \u092E\u093F\u0932\u0924\u093E \u0939\u0948\u0964`),
      on('Prices', 'The prices of the courses.', { use: false, held: Array.from({ length: 200 }, (_, i) => ({ text: i % 9 ? `Course ${i} costs Rs ${i},000` : LONG_WORD, reason: 'money' })) }),
      ...sections,
    ], { cut: true }),
  });
}
