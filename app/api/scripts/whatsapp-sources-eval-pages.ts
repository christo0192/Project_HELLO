/**
 * M067 Sources: the page texts of the source test questions (whatsapp-sources-eval-fixture.ts).
 *
 * `about` and `home` are the sections that start switched on when the company's two public web pages are read, with
 * the held lines left out, the names of people changed and their profiles left out. `handbook`, `benefits`
 * and `visas` are invented. `benefits` and `claims` hold lines the reading step holds back (a table without a rupee sign, a
 * promise): here they are live on purpose, as if staff had let them through.
 */
export interface EvalSection { title: string; text: string }

export const ABOUT: readonly EvalSection[] = [
  { title: 'The everything store for tech career transitions.', text: '{ A 360° view of IK }\nInterviews at top tech companies are hard, and many strong engineers fall short simply because they weren\'t prepared. Interview Kickstart exists to change that. This page covers who we are, what we do, the people behind it, and how you can join us.\n27,000+ engineers trained since 2014' },
  { title: 'An interview prep school built by people who\'ve done the hiring.', text: '{ 01 · Who we are }\nFounded in 2014, Interview Kickstart is a one-of-its-kind, 360° interview preparation platform. We help engineers crack the toughest technical interviews at top-tier companies like Google, Facebook, Amazon and Netflix, and land the jobs they\'ve been working toward.\nOur courses specialise in interview preparation and in helping professionals move into high-demand fields such as AI, Machine Learning and Data Science. To date, more than 27,000 students have trained with us and gone on to change their careers.\nThink of us as the "everything store" for career transitions and interview skill development.\nOur network of 750+ instructors is made up of current and former hiring managers and industry experts from leading Silicon Valley companies. They\'ve guided thousands of tech professionals through their career moves, and they bring that inside knowledge to every class.\n2014 Founded\nUS + India Where we operate\n8–16 wks Typical course length' },
  { title: 'Fundamentals first, then everything around them.', text: '{ 02 · What we do }\nWe\'re a proven way for experienced engineers to master the core fundamentals of their profession, because those same fundamentals are what tough interviews test.' },
  { title: 'Fundamentals first, then everything around them. / Master the fundamentals', text: 'Current and former hiring managers from FAANG+ companies take candidates through an intensive 8–16 week course that gets them ready for the hardest interviews.' },
  { title: 'Fundamentals first, then everything around them. / Productized pathways', text: 'We offer a range of structured pathways for working professionals. Our current focus is software engineers in the US and India.' },
  { title: 'A structured approach to interview success', text: '{ How we do it }\nCareer Accelerator Course\nA focused programme to help professionals level up and move into their next role faster.\n18+ interview prep courses\nComprehensive end-to-end courses and a learning platform built for experienced engineers.\nTransition courses into AI, ML & Data Science\nPathways into some of the fastest-growing domains in tech.\nMock interviews with Silicon Valley engineers\nPractice with the people who run real interview loops at top companies.\nUplevel, our in-house LMS\nAccess to complex coding problems, recorded content and course material in one place.\nA holistic support system\nLive classes Mock interviews Personalised coaching Resume refinement Profile optimisation Career strategy Behavioural workshops Referrals' },
  { title: 'Why we\'re building IK, and who we want on the team', text: '{ 04 · Hear from our founders }\nOur goal is to build the world\'s largest UpLeveling platform to help employees UpLevel in their careers. We want to attract talent that is excited about building this new platform and scaling it globally. We look for owners, we don\'t like jerks and we love people that \'Punch above their weight\' :)\nRohan Verma Co-Founder & CEO\nIK is on its global growth journey and in our pursuit to build a world-class interview prep product, we seek minds that can learn fast, and excel in a non-hierarchical culture. We believe that Great Talent hires us as much as we hire them and so we want people for whom this is a dream job.\nSameer Mehra Co-Founder & CPTO' },
  { title: 'The team leading IK', text: '{ Meet our leaders }\nOur leadership team has built and scaled businesses at some of the best-known companies in tech and edtech.' },
  { title: 'Lead with Ownership.', text: '{ 05 · Our value system }\nWe keep our value system simple but effective, and we expect every IKian to embody ownership. We take ownership because we believe taking action is never somebody else\'s responsibility.\nWe own the results, their quality and their timeliness, and we see things through to the end even when others on the project take on critical roles. We take responsibility for shortcomings, even when they aren\'t strictly ours.' },
  { title: 'Culture is one of our biggest strengths.', text: '{ 06 · Why IK? }\nWe\'re building a dream team of IKians who never settle and who embody ownership. Here\'s why people choose us.' },
  { title: 'Culture is one of our biggest strengths. / Truly global', text: 'A world-class product with a presence in the US and India, and new global locations under exploration.' },
  { title: 'Culture is one of our biggest strengths. / Own your growth', text: 'Our unique appraisal process puts you in charge of your growth and gives you the support to act on it.' },
  { title: 'Culture is one of our biggest strengths. / Passion & balance', text: 'We love people who pursue their passions and enjoy experiencing the world. Flexible work hours help you get the best of both.' },
  { title: 'Culture is one of our biggest strengths. / Non-hierarchical', text: 'We value fast learners and people who punch above their weight, whatever their title.' },
  { title: 'Perks & benefits', text: '{ 07 · What we offer }\nAs a people-first organisation, we don\'t stop at great culture. Our benefits are designed to look after every part of employee wellbeing.' },
  { title: 'Perks & benefits / Comprehensive insurance', text: '100% free health insurance premiums for employees, family and parents in India, and 50% for employee and family in the US. Plus personal accident insurance and term life insurance.' },
  { title: 'Perks & benefits / Mental wellbeing', text: 'Free, anonymous and unlimited counselling sessions with certified therapists.\nInsurance cover' },
];

export const HOME: readonly EvalSection[] = [
  { title: 'Part 1', text: 'Join Next Webinar\nInterview Kickstart · live, mentor-led' },
  { title: 'Move your career into AI and get ready for your next role', text: 'Get hired at top tech companies, taught live by the people who interview you.\nMentored By\n700+\nFAANG+ instructors & mentors\nGo og le ★ 4.7 CourseReport ★ 4.8 Trustpilot ★ 4.8' },
  { title: 'Pick where you’re going', text: 'Tracks\nFour tracks. The same instructors, the same mocks and the same career team behind every one.\nPrep Mock score 8.4 ✓✓' },
  { title: 'Pick where you’re going / Interview Prep', text: 'Eighteen roles, each with its own loop, its own rubric and its own prep.\nBuild Agent run ✓' },
  { title: 'Pick where you’re going / Applied Agentic AI', text: 'Six role-shaped routes into building agents and keeping them running.\nDeploy Now to next →' },
  { title: 'Pick where you’re going / Forward Deployed Engineering', text: 'The one that puts an engineer in the room with the customer.\nSwitch Pipelines ✓✓' },
  { title: 'Pick where you’re going / Machine Learning', text: 'Two depths of the same path, first model through to production.\nNot sure which one is yours?\nTalk to an advisor See all programmes\nAvailable with the certificate option on Applied Agentic AI, EdgeUp and FDE programs\nEarn a certificate from\n1 Receive your certificate on successful completion of the program\n2 Attend 3 masterclasses led by faculty of ASU and its Thunderbird School of Global Management\n3 Receive lifetime Thunderbird Executive Education Alumni status' },
  { title: 'Start from where you are', text: 'Who we work with\nSix kinds of work. Find yours, and see what the next role asks for.\nEngineering Pull request' },
  { title: 'Start from where you are / Software Engineers', text: 'Coding and system design for product-company loops, with the AI edge on top.\nAI & ML Agent run ✓' },
  { title: 'Start from where you are / AI & ML Engineers', text: 'Moving into AI and machine learning engineering, and the interviews it brings.\nData Pipelines ✓' },
  { title: 'Start from where you are / Data Professionals', text: 'Analytics, pipelines and modelling.\nPlatform Services' },
  { title: 'Start from where you are / Core Tech & DevOps', text: 'Infrastructure, reliability, security, cloud.\nProduct Roadmap ✓' },
  { title: 'Start from where you are / Product Managers', text: 'Product sense, execution, technical depth.\nLeadership Sign-off ✓' },
  { title: 'Start from where you are / Tech Managers', text: 'Leadership, hiring, architecture calls.' },
  { title: 'Become a Forward Deployed Engineer / Reserve your spot — it\'s free', text: 'Only 11 seats left for December Cohort\nA live session on AI and Forward Deployed Engineering careers. No payment now.\nTakes ~30 seconds · no payment now' },
  { title: 'An hour with the people who run the loop', text: 'Live, not recorded' },
  { title: 'What the hour actually covers', text: 'Free live webinar\n60 minutes on the shape of the tech job market once the hype is stripped out, and how to aim at the roles that will still be there in a few years.' },
  { title: 'What the hour actually covers / AI did not shrink tech, it relocated it', text: 'Before\nNow · AI\nSame field, the work moved\n01 · The shift\nWhere the work has gone, and how to follow it rather than push back against it.' },
  { title: 'What the hour actually covers / 1 in 2 tech job posts now demand AI skills', text: '1 in 2 posts ask for AI\n02 · The Rising Bar\nWhat is changing in job descriptions, which skills are worth building this year, and which ones hold their value.' },
  { title: 'What the hour actually covers / Read the tier-1 interview bar', text: 'The FAANG+ scorecard as it is actually marked: the two newest axes, and what to do about each one.\nRegister for Live Webinar\nFree · live · seats are limited' },
  { title: 'What you leave the session with', text: 'Yours when you attend\nAttend the live session and your personalised AI Career Roadmap comes with it, at no cost\nFree\nAdvisor\nYou\nLive 1:1' },
  { title: 'What you leave the session with / 1:1 career consultation', text: 'Sit down with an advisor and leave with a roadmap written around you.' },
  { title: 'What you leave the session with / AI-ready resume review', text: 'Have your resume read back to you, and find out whether it is AI-ready.\nRegister for Live Webinar\nFree · yours on the day' },
  { title: 'Built around the offer, not the syllabus', text: 'Why Interview Kickstart\nWe have walked tech professionals through every turn the job market has taken, and the programmes are cut for the AI era it has arrived at.\nproject.tsx\nShipped' },
  { title: 'Built around the offer, not the syllabus / You Build It, You Do Not Watch It', text: 'Most weeks you write code alongside the class and ship portfolio-grade projects. What you take away is proof of work, not just a certificate.' },
  { title: 'Built around the offer, not the sy... / Classes Run Live by FAANG+ Practitioners', text: 'The people who set the bar at Meta, Google, Amazon and Netflix, with thousands of interviews behind them.' },
  { title: 'Built around the offer, not the syllabus / A Path Cut for the Role You Hold', text: 'IC\nSenior\nStaff\nDirector\n18+ domains Coding / Low-code\nShaped for 18+ domains at any seniority, IC to director.' },
  { title: 'Built around the offer, not the syllabus / Mocks That Feel Like the Real Loop', text: '15–21 1:1 mocks\nGraded ★★ ★★ ★\n15–21 one-on-one mocks, each one run by a FAANG+ interviewer.' },
  { title: 'Built around the offer, not the syllabus / Fits Around a Full-Time Job', text: 'Prep →\nLive class →\nHands-on →\nFeedback\n↻ Repeats weekly\nA weekly Circle of Rigor loop, so you move up without pausing your career.\nRésumé\nCoaching\nNegotiate\nOffer\n+ performance-based referrals' },
  { title: 'Built around the offer, not the syllabus / Support That Stays Until You Sign', text: 'Résumé work, coaching, negotiation help, and performance-based referrals into hiring partners.' },
  { title: 'Two aims. Four tracks between them.', text: 'Our Programs\nPeople come here for one of two reasons. Each track below belongs to one of them.' },
  { title: 'Two aims. Four tracks between them. / Get a job', text: 'Aim 1\nStay in the domain you know, add the AI edge, and walk in better prepared than the room.\nInterview Prep 18 programmes\nCoding, system design, the domain round and behavioural, cut for one role and one seniority.' },
  { title: 'Two aims. Four tracks between them. / Switch to AI', text: 'Aim 2\nCross into AI, build agentic systems, take the frontier roles, or go deep on ML.\nApplied Agentic AI 6 programmes\nBuild agents with your own hands and put them where real traffic can break them.\nForward Deployed Engineering 1 programme\nShip AI inside a customer\'s environment, then sit the FDE loop itself.\nMachine Learning 2 programmes\nPython through to agentic AI, end to end, with the interviews folded into the course.\nNot sure which fits?\nThe free webinar takes both aims in turn, and you settle yours live with a mentor.\nRegister for Live Webinar' },
  { title: 'First class to signed offer', text: 'How it works\nMost learners land a role within a few months of starting, while holding down a full-time job.' },
  { title: 'First class to signed offer / Free skills assessment', text: 'Skills vs track ✓✓\nA short call with an advisor, laying what you can already do against the tracks and roles that suit it.' },
  { title: 'First class to signed offer / Live classes with practitioners', text: 'Live now\nSmall sessions, run live by engineers and hiring managers who are still doing the work today.' },
  { title: 'First class to signed offer / Unlimited mock interviews', text: 'Scored on the rubric ✓✓ ∞ retakes\nSit against a real rubric as many times as you want, and get written feedback every time.' },
  { title: 'Taught by practitioners', text: 'Your instructors\nSenior engineers and hiring managers out of OpenAI, Anthropic, Meta, Google, Microsoft and NVIDIA, which is to say the people who sit on the far side of the interview table.\nRaymond Li OpenAI · Meta · Microsoft\nKyle C Anthropic · Amazon\nMatthew Nickens Meta\nZhuang Liang Zoom · Google · Uber\nLarry Hu Meta · Microsoft\nPraveen Kashimsetty Microsoft · Meta\nYuval Scharf Google · Airbnb\nMickael Savafi Google · Microsoft\nMichael Bazzoli NVIDIA · Groq\nChandra Garre Meta · Microsoft · Amazon\nNahid Farady Microsoft · Google\nSanjay Dhar Microsoft · Amazon\nGarrett Jones Google · Amazon\nAnatoly Dryga Meta · Google\nHuzaifa Zafar Google · Amazon\nSandhya Kapoor PayPal · Meta\n700+ FAANG+ instructors & mentors' },
  { title: 'Trusted by 25,000+ Tech Professionals', text: '25,000+ tech professionals have trained with Interview Kickstart.' },
];

export const HANDBOOK: readonly EvalSection[] = [
  { title: 'Working hours', text: 'The shift is 1 PM to 10 PM, five days a week, and the weekly offs are the Saturday and the Sunday of every week.' },
  { title: 'Training', text: 'New joiners train for 2 weeks with the team before the first customer call.' },
  { title: 'Leaving', text: 'The notice period is 30 days for every sales role.' },
];

export const CAREERS: readonly EvalSection[] = [
  { title: 'Join our Crew. From Anywhere.', text: 'We\'re a fully remote and distributed team. Work and live wherever you\'re the happiest.' },
  { title: 'Fully Remote & Forever', text: 'We ditched the office because we believe in flexibility over facetime.' },
  { title: 'Remote work', text: 'All our open roles are location-agnostic and based on talent alone. Our support and customer success teams work the night hours.' },
  { title: 'Time off', text: 'We take time-off quite seriously and respect family time with children, spouses, partners, and pets.' },
];

export const BENEFITS: readonly EvalSection[] = [
  { title: 'Group health insurance', text: 'Coverage | Employee, spouse, children and parents\nSum insured | 5,00,000\nRoom rent limit | 7500' },
  { title: 'Wellbeing', text: 'Counselling sessions are free for every employee and for the family.' },
];

export const CLAIMS: readonly EvalSection[] = [
  { title: 'Results', text: 'Results guaranteed for every learner who completes the course. The highest package of an alum was 1.2M.' },
];

export const VISAS: readonly EvalSection[] = [
  { title: 'H-1B visa: how it works', text: 'An employer in the US files the petition for you. You register for the lottery in March, and the results come by April. Work can begin in October.' },
];
