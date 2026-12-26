"""M065: somebody else at the candidate's phone, who shows it only by speaking
ABOUT the candidate, or by answering for a place.

They never say "I am not her" and give no name. With a "no", a "yes" (to the
place, not to the name) or neither in front, and twice in nearly the same words,
because we ask again. At the latest then it is a wrong person and the recording
goes. The second list is the other half: people whose recording must stay.
"""

from __future__ import annotations

import unittest

from tests import test_phone_inbound_gate as gate_case
from tests.test_phone_inbound_gate import DEFER

import gate_judge
import phone_inbound as inbound

NAMES = ("Priya", "Sharma")
CONFIRMED, WRONG, UNSURE = (
    gate_judge.INTENT_IDENTITY_CONFIRMED, gate_judge.INTENT_WRONG_PERSON, gate_judge.INTENT_UNCLEAR)
LATER, QUESTION = gate_judge.INTENT_NOT_NOW_BUSY, gate_judge.INTENT_QUESTION

#: (what they say, what they say when asked again)
SOMEBODY_ELSE = (
    # where the candidate is, away or busy
    ("No, he's in the canteen.", "He's in the canteen, I told you."),
    ("She's out right now.", "She is out, call later."),
    ("He's at the gym.", "He is at the gym right now."),
    ("Yes, she's in the kitchen.", "Yes, she's in the kitchen right now."),
    ("She went to the market.", "I said she went to the market."),
    ("He has gone to drop the kids.", "He's gone to drop the kids."),
    ("Priya went out.", "Priya has gone out."),
    ("Priya is in a class.", "Priya is in a class now."),
    ("Yes, Priya is busy.", "Yes, but Priya is busy."),
    ("I'm afraid she's in a meeting.", "She's still in a meeting."),
    ("Madam is not in the office today.", "Madam is not in today."),
    ("Sir is travelling.", "Sir is travelling this week."),
    ("She's taking a bath.", "She is taking a bath."),
    ("Not at home.", "She's not at home."),
    ("Gone out.", "She's gone out."),
    # when they are back
    ("He'll be back by six.", "He will be back in the evening."),
    ("She comes home at seven.", "She comes home only at seven."),
    ("He will be available after lunch.", "After lunch he will be available."),
    ("Yes, she'll be back tomorrow.", "Yes, she will be back tomorrow."),
    # without the phone
    ("She left her phone here.", "She left her phone at home."),
    ("He doesn't have his phone with him.", "He does not have the phone with him."),
    ("She forgot her phone.", "She forgot the phone at home."),
    ("His phone is with me.", "His phone is with me today."),
    ("Her phone is charging, she's outside.", "Her phone is charging here."),
    # a place
    ("This is the reception.", "Yes, this is the reception."),
    ("Yes, this is the office.", "Yes, this is the office."),
    ("Yes, reception.", "Yes, reception."),
    ("Front desk, tell me.", "This is the front desk."),
    ("You've reached the clinic.", "Yes, you have reached the clinic."),
    ("This is a mobile shop.", "Yes, this is a shop."),
    ("Hello, security desk.", "Security desk, yes."),
    # a child, the name with an address, whom to ask when
    ("Mummy is not home.", "Mummy is not home."), ("Papa is not at home.", "Papa is not at home now."), ("Mom's in the kitchen.", "Mom is in the kitchen."),
    ("Priya didi is not at home.", "Priya didi is not at home."), ("Priya madam is out.", "Priya ma'am is out."),
    ("You can talk to her in the evening.", "You can speak to her in the evening."),
    # in Hindi
    ("Woh bahar gayi hain.", "Bola na, woh bahar gayi hain."),
    ("Nahi, woh so rahi hai.", "Woh so rahi hai abhi."),
    ("Abhi ghar pe nahi hai.", "Ghar pe nahi hai abhi."),
    ("Haan, woh kaam pe gaya hai.", "Haan, woh kaam pe gaya hai."),
    ("Priya bahar gayi hai.", "Priya abhi bahar gayi hai."),
    ("Woh shaam ko aayegi.", "Woh shaam tak aa jayegi."),
    ("Woh phone ghar pe chhod gayi hai.", "Phone ghar pe chhod ke gayi hai."),
    ("Uska phone mere paas hai.", "Uska phone mere paas hai abhi."),
    ("Madam abhi meeting mein hain.", "Madam meeting mein hain."),
    ("Haan, yeh dukaan hai.", "Haan ji, yeh dukaan hai."),
    ("Bhaiya office gaye hain.", "Bhaiya office gaye hain abhi."),
    ("वो बाहर गई हैं।", "वो बाहर गई हैं अभी।"),
    ("जी, वह घर पर नहीं है।", "वह घर पर नहीं है।"),
    ("हाँ, यह दुकान है।", "हाँ, यह दुकान है।"),
)
#: The recording stays, and no verdict against them.
KEPT = (
    ("I'm at the office.", "Yes, speaking."), ("I'm out right now.", "Yes, it's me."), ("My brother is not here.", "Yes, this is Priya."),
    ("I'm at the reception.", "Yes, this is Priya."), ("I'm in a meeting.", "I'm in a meeting."), ("Yes, I'm at the shop.", "Yes, speaking."),
    ("This is my office number.", "Yes, this is Priya."), ("He called me from this number.", "Yes, speaking."),
    ("My mother is not at home.", "Yes, this is Priya."), ("My papa is out.", "Yes, speaking."),
    ("She told me to call back.", "She told me to call this number."), ("My son is sleeping, speak softly.", "My son is sleeping, yes speaking."),
    ("My daughter is sick, she's sleeping.", "Yes, this is Priya."), ("It's too loud here.", "It's too loud here."),
    ("I left my phone at home yesterday.", "Yes, speaking."), ("Someone from your team called, he was asking about a job.", "Yes, it's me."),
    ("My husband is out, tell me.", "Yes, speaking."), ("I am going to the market.", "I am going to the market."),
    ("Is she out?", "Who is out?"), ("Who's this?", "Which office is this?"), ("Hmm.", "Hmm, hello?"), ("Hello?", "Hello, I can't hear you."),
    ("I'll give her the phone.", ""), ("She's coming, hold on.", ""), ("Main office mein hoon.", "Haan, bol rahi hoon."),
    ("Main bahar hoon abhi.", "Main bahar hoon."), ("Main ghar pe nahi hoon.", "Haan main hi bol rahi hoon."),
    ("Mera bhai ghar pe nahi hai.", "Haan, bol rahi hoon."), ("Main so rahi thi.", "Haan ji, boliye."),
    ("Mera phone kharab hai.", "Mera phone kharab hai."), ("Bahar hoon.", "Haan, bol rahi hoon."), ("मैं बाहर हूँ।", "मैं बाहर हूँ।"),
    ("मैं घर पर नहीं हूँ।", "मैं घर पर नहीं हूँ।"), ("It's a bad line.", "The line is not good."), ("The network is bad here.", "It's not clear."),
    ("Out right now, call later.", "I'm out right now."), ("At work.", "I'm at work."), ("They called me yesterday.", "They called me."),
    ("Is this the office?", "Is this the hiring office?"), ("Yes, from the office.", "Yes, I'm from the office, speaking."),
    ("Woh call aaya tha mujhe.", "Woh call aaya tha."), ("Yeh kaunsa office hai?", "Kaun bol raha hai?"),
)

#: Written after the reader, to see what it had not been shown.
MORE_STRANGERS = (
    "He stepped away from his desk.", "No, she's on leave today.", "Yes yes, she's at work.", "She'll call you when she's free.",
    "He is driving, call in an hour.", "She's with a patient.", "He's on another call.", "She isn't here.", "Priya's not around.",
    "Priya isn't home yet.", "He doesn't carry this phone.", "This phone stays at home, she's at college.",
    "She's in the shower, can I take a message?", "Reception, how can I help?", "Yes, this is the hostel office.", "This is a restaurant.",
    "He's in Pune this week.", "She won't be back till Monday.", "He'll return at nine.", "They're both out.", "Woh nahane gaya hai.",
    "Woh office mein hai.", "Priya college mein hai.", "Woh abhi ghar par nahin hai, baad mein call karna.", "Uske paas phone nahi hai.",
    "Woh toh kal aayega.", "Haan, reception.", "Ji, yeh hospital hai.", "Madam lunch pe gayi hain.", "Didi so rahi hai.",
    "No, he's playing outside.", "She has a class until four.", "He just left.", "वो सो रही है।", "मैडम ऑफिस में नहीं हैं।",
)
MORE_KEPT = (
    "He left me a message.", "She sent me a message about a job.", "She asked me to call this number.", "He wanted to talk to me.",
    "He mentioned an opening.", "She was very polite.", "He said to call back.", "Priya will do.", "Priya was sleeping, now I'm here.",
    "I'm on leave today.", "I'm driving, but tell me.", "I'm on another call.", "He said there is a job.", "I'll be back at nine.",
    "I was out when you called.", "I was in the shower.", "Priya here, I'm out.", "Yes this is Priya, I was sleeping.",
    "I'm in Pune this week.", "My mother is not well, she's in hospital.", "My phone was at home.",
    "Your colleague called me, she said to call back.", "The lady said she will call me.", "Is she available?",
    "Main office se bol rahi hoon.", "Main abhi drive kar rahi hoon.", "Meri mummy so rahi hai.", "Mera beta so raha hai, dheere boliye.",
    "Main nahane gayi thi.", "Mujhe call aaya tha office se.", "Haan main Priya, ghar pe hoon.", "I'm working right now.",
    "It's noisy, I'm in the market.", "He's asking who it is.", "Is this about the job?", "She called me yesterday.", "Priya is me.",
    "Priya is speaking.", "Priya is here.", "Priya is available.", "मैं ऑफिस में हूँ।", "मेरी बेटी सो रही है।", "I am outside, wait.",
    "Yes, she is speaking.",
)


class AboutThem(unittest.IsolatedAsyncioTestCase):
    async def run_call(self, first, second, judge):
        case, phases = gate_case.InboundGate(), {}
        judged = None if judge is None else {first: judge, second: judge}
        replies = ["I got a missed call.", first] + ([second] if second else [])
        result = await case.gate(replies, judge=judged, verdicts=["unclear"] * 4, phase_out=phases)
        wrong = bool(case.client.kw(DEFER)) and case.client.kw(DEFER)[0].get("inbound_deferral") == "wrong_person"
        return result, wrong, "not_the_candidate" in phases, case.h.spoken

    async def test_somebody_else_is_known_after_the_second_reply(self):
        for first, second in SOMEBODY_ELSE:
            for judge in (None, WRONG, UNSURE, LATER, QUESTION):
                with self.subTest(first=first, judge=judge):
                    result, wrong, thrown_away, spoken = await self.run_call(first, second, judge)
                    self.assertFalse(result.assessment_allowed)
                    self.assertTrue(wrong and thrown_away)
                    self.assertEqual(spoken[-1], inbound.WRONG_PERSON_TEXT)
            with self.subTest(first=first, judge="confirmed"):  # a judge that hears a yes to the name
                result, wrong, thrown_away, _ = await self.run_call(first, second, CONFIRMED)
                self.assertTrue(wrong and thrown_away)

    async def test_i_am_with_the_name_on_record_is_the_candidate(self):
        for text in ("He's my brother talking in the back, I'm Priya.", "No, he is my husband, I'm Priya.", "She's my colleague, she's out, I am Priya.",
                     "My son is crying, my name is Priya.", "Nahi, woh mera bhai hai, main Priya bol rahi hoon.", "I'm Priya Sharma, he's asking who it is."):
            for judge in (None, WRONG, UNSURE, CONFIRMED):
                with self.subTest(text=text, judge=judge):
                    _, wrong, thrown_away, spoken = await self.run_call(text, None, judge)
                    self.assertFalse(wrong or thrown_away)
                    self.assertIn(gate_case.CONSENT, spoken)
        for text in ("I'm Priya's mother.", "I'm not Priya.", "I am Priya mother.", "Main Priya ki mummy hoon.", "I'm Priya aunty.", "This is not Priya, I'm Rohan."):
            self.assertFalse(inbound.says_i_am_them(text, NAMES), text)

    def test_more_of_both_in_one_reading(self):
        for text in MORE_STRANGERS:
            self.assertTrue(inbound.about_them(text, NAMES), text)
        for text in MORE_KEPT:
            self.assertFalse(inbound.about_them(text, NAMES) or inbound.says_somebody_else(text, NAMES), text)

    async def test_everybody_else_keeps_the_recording(self):
        for first, second in KEPT:
            for judge in (None, UNSURE):
                with self.subTest(first=first, judge=judge):
                    result, wrong, thrown_away, _ = await self.run_call(first, second, judge)
                    self.assertFalse(wrong or thrown_away)
            for text in (first, second):
                self.assertFalse(inbound.says_somebody_else(text, NAMES), text)


if __name__ == "__main__":
    unittest.main()
