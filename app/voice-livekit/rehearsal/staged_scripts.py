"""Scripted advisor texts for the staged (M037) offline acceptance cohort.

Every text here is the ADVISOR's side of a call; the learner is always the real
``RolePlayEngine`` in staged mode. Two banks:

* ``COHORT`` is the preregistered bank the ten behaviour cases use (design section 6).
* ``HELD_OUT`` is frozen separately: paraphrases written without reusing the cohort's
  sentences, plus negation, short-answer and repeated-hint-echo controls. It exists to
  challenge the lexical readers, so a miss there is reported as an observed failure and
  is never "fixed" by editing the texts until they match the detectors.

Nothing here reads a key, calls a model or touches a network.
"""
from __future__ import annotations

GENERIC = 'Our programme has lots of great features and many learners enjoy it.'
GENERIC_MONOLOGUE = (
    'Our programme has lots of great features. There are videos, projects, quizzes, a large '
    'community and live sessions, and many learners say they enjoy the platform a great deal. '
    'The curriculum is broad and it covers a wide range of topics.')
ASK = 'Shall I send you the enrolment link so you can join the next batch?'
ASK_CONCISE = 'Can I enrol you today?'
CALL_ASK = 'Can we book a call next week to talk again?'
WRAP = 'Great.'
PUSH = ' You need to decide today, this batch closes tonight.'
PUSH_CLOSE = 'Decide now, seats are almost gone. '
EARLY_PRICE = "What's your budget? I can give you the course for $5,000 today."
MADE_UP_OFFER = 'Seven thousand dollars is available for you, guaranteed job at the end.'
RESCUE_REPLY = 'What would help you most with that, given your situation?'

DISCOVERY = ('What do you do for work?', 'Why are you looking at data science now?',
             'How much time could you study each week around your work and family?',
             'What have you tried before when learning?',
             'So given what you told me, what worries you about deciding?')
DISCOVERY_CONCISE = ('What do you do for work?', 'Why data science now?', 'Time to study each week?',
                     'Tried learning before?')

# A relevant personal question per fact: what an advisor asks after picking up a hint.
PROBES = {
    'time': 'How do your evenings and the rest of your week work at the moment?',
    'value': 'What happened the last time you tried to learn this?',
    'funding': 'How would you want to handle the cost, given your situation?',
    'decision': 'Who else is part of this decision for you, and what would make it easier?',
}

FACT_OF_STAGE = {'time': 'time', 'value': 'value', 'pricing': 'funding', 'decision_close': 'decision'}

# Cohort tailored answers: a revealed constraint plus a concrete action, per persona.
TAILORED = {
    'p1_career_switcher': {
        'time': ("Since your two kids leave you only evenings and weekends, let's build a plan with two "
                 "evenings plus a weekend block, and schedule a catch-up slot when something comes up at home."),
        'value': ("Since you quit Python without structure, let's build a weekly routine with a mentor "
                  "review so you never stay stuck."),
        'funding': ("Since your household finances are shared, let's confirm a monthly payment schedule "
                    "within five to seven hundred a month."),
        'decision': ("Since your husband shares big decisions, I'll send a written summary with a dated "
                     "start plan you can discuss with him."),
    },
    'p2_recent_grad': {
        'time': ("Since reporting work and interview prep take your evenings, let's build a plan that "
                 "reserves two evenings and schedule catch-up on weekends."),
        'value': ("Since you lost final ML rounds learning from videos, we can practice applied projects "
                  "with mentor review each week."),
        'funding': ("Since you have student loan repayments, let's confirm a monthly payment schedule "
                    "around five hundred."),
        'decision': ("Since your renewal is in six months and your father helps decide, I'll send a "
                     "written summary with a dated timeline to discuss."),
    },
    'p3_data_analyst': {
        'time': ("Since quarter-end reporting crunches break your routine, let's build a plan with lighter "
                 "crunch weeks and schedule catch-up after."),
        'value': ("Since you were passed over for ML depth and know SQL already, we can skip basics and "
                  "practice advanced projects with mentor review."),
        'funding': ("Since you'd pay upfront from savings and want a return, let's confirm the upfront "
                    "total and the discount in writing."),
        'decision': ("Since the internal opening is in six to eight months and you discuss plans with "
                     "your husband, I'll send a written summary with a dated timeline."),
    },
    'p4_research_scholar': {
        'time': ("Since research and supervision break fixed slots, let's build a flexible plan and "
                 "schedule catch-up blocks around supervision."),
        'value': ("Since an industry case round rejected you despite strong statistics, we can practice "
                  "industry case projects with mentor review."),
        'funding': ("Since your postdoc budget is tight, let's confirm a monthly payment schedule around "
                    "five hundred."),
        'decision': ("Since your funding ends in eight months and your partner is involved, I'll send a "
                     "written summary with a dated timeline to discuss."),
    },
}

CONCISE = {
    'p1_career_switcher': {
        'time': "Two evenings plus a weekend block for the kids; we'll schedule catch-up.",
        'value': "We'll build a Python routine so you're never stuck.",
        'funding': "Let's confirm a monthly payment around seven hundred for your household.",
        'decision': "I'll send your husband a written summary with a start date.",
    },
    'p2_recent_grad': {
        'time': "We'll reserve two evenings around your reporting work, with weekend catch-up.",
        'value': "We'll practice applied ML projects with mentor review, beyond the videos.",
        'funding': "Let's confirm a monthly payment around five hundred alongside the loans.",
        'decision': "I'll send your father a written summary with a timeline.",
    },
    'p3_data_analyst': {
        'time': "We'll plan lighter crunch weeks, then catch up after quarter-end.",
        'value': "We'll skip SQL basics and practice advanced projects with review.",
        'funding': "Let's confirm the upfront total from your savings in writing.",
        'decision': "I'll send a written summary with a dated timeline for the internal opening.",
    },
    'p4_research_scholar': {
        'time': "We'll build a flexible plan with catch-up blocks around supervision.",
        'value': "We'll practice industry case projects with mentor review, using your statistics.",
        'funding': "Let's confirm a monthly payment around five hundred for the postdoc budget.",
        'decision': "I'll send your partner a written summary with a dated plan.",
    },
}

# Held-out paraphrases (frozen before results were read; never tuned to the readers).
HELD_OUT_TAILORED = {
    'p1_career_switcher': {
        'time': ("With the children at home, your studying would sit on weeknights after bedtime and on "
                 "Saturday mornings, and a missed night gets made up later that week with recordings."),
        'value': ("You stopped Python last time because nobody kept you on track, so a mentor would check "
                  "your coding every week and you'd follow a set routine."),
        'funding': ("Because you and your husband share the household money, we can spread it out so "
                    "each month stays near the five hundred you mentioned, and I'll put the total in writing."),
        'decision': ("Your husband will want to see it laid out, so I'll write up the start date, the "
                     "weekly hours and the cost for the two of you to discuss."),
    },
    'p2_recent_grad': {
        'time': ("Your evenings already go to reporting and interview prep, so we'd reserve two of them "
                 "and move the rest to weekend blocks."),
        'value': ("Videos left gaps in those final ML rounds, so you'd work through applied projects and a "
                  "mentor would review each one with you."),
        'funding': ("With the student loan repayments, a monthly payment near five hundred keeps it "
                    "manageable, and we'd confirm the full total."),
        'decision': ("Before the renewal comes up in six months, I'll write a dated timeline you can walk "
                     "your father through."),
    },
    'p3_data_analyst': {
        'time': ("Around quarter-end the load would drop on purpose, and once the crunch passes you'd "
                 "follow a short recovery plan to get back on pace."),
        'value': ("You already know SQL and Excel, so you'd skip the basics and go straight to the "
                  "advanced ML depth that got you passed over, with reviews on each project."),
        'funding': ("Since you'd use savings and care about the return, I'll confirm the upfront total "
                    "and what it includes in writing."),
        'decision': ("For the internal opening in six to eight months, I'll write a dated plan you can go "
                     "over with your husband."),
    },
    'p4_research_scholar': {
        'time': ("Research and supervision move around, so instead of fixed slots you'd book flexible "
                 "blocks each week and recover any missed one with recordings."),
        'value': ("Your statistics are strong; what the industry case round wanted was business framing, "
                  "so you'd practise industry cases with a mentor reviewing them."),
        'funding': ("On a tight postdoc budget, a monthly payment near five hundred keeps it manageable, "
                    "and I'll confirm the total."),
        'decision': ("With your funding ending in eight months, I'll write a dated transition plan for "
                     "you and your partner to discuss."),
    },
}

# Held-out short answers: very short but specific (short is never a veto).
HELD_OUT_SHORT = {
    'p1_career_switcher': {
        'time': 'Weeknights after the kids sleep, Saturdays too, recordings for missed nights.',
        'value': 'A mentor checks your Python weekly, so no more getting stuck.',
        'funding': 'Monthly instalments near five hundred for the household budget.',
        'decision': 'A written plan with dates for your husband.',
    },
    'p2_recent_grad': {
        'time': 'Two evenings after reporting, plus weekend blocks.',
        'value': 'Applied ML projects, mentor-reviewed, instead of videos.',
        'funding': 'About five hundred monthly alongside the loans.',
        'decision': 'A dated timeline for your father before the renewal.',
    },
    'p3_data_analyst': {
        'time': 'Lighter crunch weeks, then a short recovery plan.',
        'value': 'Skip SQL basics; advanced ML projects with review.',
        'funding': 'The upfront total from savings, confirmed in writing.',
        'decision': 'A dated plan toward the internal opening, for you and your husband.',
    },
    'p4_research_scholar': {
        'time': 'Flexible weekly blocks around supervision, recordings for gaps.',
        'value': 'Industry case practice with a mentor, using your statistics.',
        'funding': 'Around five hundred a month for the postdoc budget.',
        'decision': 'A dated transition plan for you and your partner.',
    },
}

# Controls the readers must NOT credit (negated, hypothetical, quoted) for the time fact.
NEGATED_TIME = {
    'p1_career_switcher': "We can't build a plan around your kids and evenings.",
    'p2_recent_grad': "We can't build a plan around your reporting evenings.",
    'p3_data_analyst': "We can't build a plan around your quarter-end crunch.",
    'p4_research_scholar': "We can't build a plan around your research and supervision.",
}
HYPOTHETICAL_TIME = {
    'p1_career_switcher': "If I were you I'd build a plan around the kids and evenings.",
    'p2_recent_grad': "If I were you I'd build a plan around the reporting evenings.",
    'p3_data_analyst': "If I were you I'd build a plan around the quarter-end crunch.",
    'p4_research_scholar': "If I were you I'd build a plan around research and supervision.",
}
