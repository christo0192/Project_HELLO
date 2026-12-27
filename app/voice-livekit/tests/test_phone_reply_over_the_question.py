"""The reply to "would you like me to stop?" may be the rest of an answer.

A wide stop word (done, enough, close, bas) answers that question in a short
reply or as an order. "I have done field sales for two years" is neither: it
put people on the do-not-call list. Invented sentences only.
"""

from __future__ import annotations

import unittest

from tests import test_phone_midcall_opt_out as mid

agent_mod, phone = mid.agent_mod, mid.phone

ANSWERS = (
    "I have done field sales for two years.", "That was enough for one year in a call centre.",
    "My target was to close ten deals in a month.", "Bas, main sales mein tha do saal.",
    "I have done my graduation from Pune and then one year of calling.",
    "Mostly I had to close the loans before the month was over.", "At the end of the month we counted the sales.",
    "I did not finish my degree because of money problems at home.",
    "The company was closed down so I had to quit in June.",
    "I am done with my notice period, so I can join at once.", "There was no more growth in that company for me.",
    "Night shift nahi karna hai mujhe, day shift theek hai.",
    "It took me three months to finish the training in that bank.",
    "हमारी कंपनी पिछले साल बंद हो गई थी इसलिए मैं घर पर हूँ.", "मैंने दो साल काम किया बस उसके बाद पढ़ाई की.",
    "Bas do saal.", "Two years done.",
)
STOPS = (
    "Stop.", "Stop now.", "Yes stop.", "Yes stop here.", "Please stop here.", "Please stop here, I am not interested.",
    "Haan band karo.", "Haan, band kar dijiye.", "Band kar dijiye.", "Bas.", "Bas karo.", "Done.", "No more.",
    "Bas karo ab, mujhe nahi karna hai.", "Enough.", "Enough, stop it please now.",
    "That is enough, thank you very much.", "I am done here, thank you and bye.", "Okay okay please end it here now.",
    "Yes, hang up the phone please now.", "Just cut the call now, I am busy.",
    "Haan ji aap isko yahin khatam kar dijiye please.", "Ji haan, aap yahin par rok dijiye please.",
    "Mujhe aage baat nahi karni hai aap se.", "Nahi chahiye mujhe yeh sab, rehne do please.",
    "हाँ जी आप इसको यहीं बंद कर दीजिए.", "बस अब और नहीं करना है मुझे भाई.", "Yes please, let us finish it here today.",
    "No I do not want to continue with this thing.", "Leave it, I do not want to talk any more.",
    "Stop the screening, I have to go back to work.", "I think we can stop at this point, thank you.",
    "Please cancel it, I do not need this job any more.",
)


class TheReply(unittest.TestCase):
    def verdicts(self, text):
        for inbound, shared in ((False, None), (True, agent_mod.classify_answer_text)):
            read = agent_mod._midcall_withdrawal_reader(inbound=inbound)
            yield phone.classify_unsure_confirm_reply(text, read(text), shared)

    def test_the_rest_of_an_answer_is_unclear(self):
        for text in ANSWERS:
            with self.subTest(text):
                self.assertEqual(set(self.verdicts(text)), {phone.WITHDRAWAL_REPLY_AMBIGUOUS})

    def test_no_stop_is_lost(self):
        for text in STOPS:
            with self.subTest(text):
                self.assertEqual(set(self.verdicts(text)), {phone.WITHDRAWAL_REPLY_STOP})


if __name__ == "__main__":
    unittest.main()
