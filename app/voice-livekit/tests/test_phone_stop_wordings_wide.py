"""Requests to stop calling, read with small words around them and in many wordings.

Second table, beside `phone_stop_phrases`: raw speech-to-text, no punctuation,
no candidate data. The first check is the one that matters for a live call: a
"yaar", a "na" or a "sir" beside a request must not hide it, and must not turn
anything else into one.
"""

from __future__ import annotations

import unittest

from tests import phone_stop_phrases as table
from tests import test_phone_stop_beats_the_judge as beats

phone = beats.phone
agent_mod = beats.agent_mod


def _lines(text: str) -> tuple[str, ...]:
    return tuple(line for line in text.strip().splitlines() if line)


#: At the name or consent question: a stop.
_STOPS = _lines("""
hey man quit calling me
i told your colleague not to call me
tell your team to stop calling me
ask them not to call me again
please make sure you don't call me again
i am requesting you not to call me again
i request you please do not call me again
don't you ever call this number again
never ring this number again
please remove my contact from your system
please take my name off your list
kindly remove my name and number
my number please delete it
delete my data and don't contact me
i'd like my number removed from your database
i want you people to stop calling
i want these calls to stop
can you stop these calls
could you please not call this number
would you mind not calling me again
you guys need to stop calling me
you have to stop calling me
you keep calling stop it
why do you keep calling me stop calling
why are you calling again and again stop it please
i said no don't call me
no means no don't call again
i have no interest so don't call me
i am happy in my job please don't call again
i am not looking for a job stop calling
i already got placed please stop calling me
no need to call me again
no need to call again
you don't need to call me again
let this be the last call
this should be the last call
i don't wish to receive calls from you
i do not want any calls from you people
i don't want to be disturbed again
i don't want anyone from your company to call me
nobody should call me from your company
don't call me for this job or any job
don't call me for any job
do not call me regarding jobs
don't call me about this again
please don't keep calling me
don't keep calling
stop bothering me
stop spamming me
stop with the calls
enough of these calls stop it
block me from your list
blacklist my number
mark my number as do not call
put my number in dnd
register my number as do not disturb
i am on dnd don't call me
this number is on dnd why are you calling don't call again
i will report you to trai if you call again
next time you call i will go to police
if i get one more call i will complain
don't call this number it is my father's number
this is my office number don't call here
it's a wrong number please stop calling here
nobody called priya lives here stop calling
she is not here don't call again
yes but don't call me again
yes i am priya don't call me
who are you don't call me
i don't know you don't call me
speaking but not interested don't call again okay
okay fine but don't call me after this
please don't call me from now onwards
from today don't call me
hereafter do not call me
don't call me hereafter
please never contact this number
lose my number
don't contact
opt me out
opt out please
please unsubscribe my number
i want to opt out of these calls
arre bhai call mat karo na
bhaiya phone mat kiya karo
aap phone mat karo mujhe
aap log call karna band karo
call mat karo yaar please
yaar kitna call karte ho band karo
dobara mat karna call
mujhe dobara phone nahi aana chahiye
mujhe koi phone nahi chahiye
mera number apne system se hata do
mera number nikaal do list se
mera naam hata do list se
mera number block list me daal do
number delete kar do mera
mujhe ye calls nahi chahiye
roz roz phone mat karo
baar baar pareshan mat karo call karke
mujhe naukri nahi chahiye phone mat karna
main interested nahi hoon call mat karna
mere ko call mat karo
mujhe kabhi phone mat karna
ab se call mat karna
aaj se call mat karna
is number pe phone mat karna
isme call mat karna
ye wrong number hai dobara call mat karna
bola tha na call mat karna
ek baar bola call mat karo
nahi nahi call mat karo
हमें कॉल मत करो
कॉल मत करो भाई
कॉल मत कीजिएगा
मुझे बार बार कॉल मत करो
प्लीज कॉल मत करना
आप लोग कॉल करना बंद करो
नंबर डिलीट करो मेरा
मेरा नाम हटा दो
मुझे कोई कॉल नहीं चाहिए
मुझे जॉब नहीं चाहिए कॉल मत करना
दोबारा फोन नहीं आना चाहिए
don't call my son again he has a job
don't call me unnecessarily
please don't call me repeatedly
don't call even once
look i don't want you calling me again
you've called me ten times please stop calling
can you please stop these calls i am fed up
i'm tired of these calls don't call me
seriously stop calling my number
please just stop calling this number okay
don't you guys understand i said don't call
why do you people keep calling don't call me again
i am not going to join so please don't call me again
i have a job so don't call me
i am settled abroad now don't call this number
i'm retired please don't call me for jobs
i have not applied anywhere please don't call me
i did not apply don't call me again
please delete my details from your system
please delete all my data
remove all my details
could you remove my number from the calling list please
can you delete my number from your records
get my number off your list
i want to be removed from your list
please remove me
take me off the list please
i want to be taken off your list
i don't want to be on your list
please add my number to the do not call registry
put this number under do not call
activate dnd for my number
do not contact me on this number again
do not contact me regarding this
never contact me again okay
no further calls please
no more phone calls please
please no calls
i don't need any calls from you
i don't need your calls
i don't like these calls please stop
don't trouble me again
please don't trouble me by calling
don't waste my time by calling again
don't bother calling again
don't even think of calling me again
don't dare to call me again
don't give me a call again
please do not give calls on this number
do not make any more calls to me
please don't make calls to this number
you can stop calling now i am not interested
kindly stop calling
kindly don't call
if you call again i will block you
i will block your number stop calling
i will take legal action if you call me again
this is the last time i am telling you don't call me
last warning don't call me
i have told your people so many times don't call
we don't want your calls
we are not interested please don't call us
please don't call us again
do not call at this number again
do not call on my number
don't call this phone again
he is not interested don't call him again
she got married don't call her on this number
my son has got a job please don't call again
my husband is not interested don't call here
she does not use this number now don't call
wrong number bhai baar baar call mat karo
number galat hai call mat karna
yahan priya nahi rehti phone mat karna
priya ka number nahi hai ye dobara call mat karna
main priya nahi hoon mujhe call mat karo
mujhe aage se phone mat karna
aap mujhe call mat kijiye
aap please call mat kiya kijiye
call mat kiya karo mujhe roz
kitni baar mana kiya hai call mat karo
mana kiya tha na phone mat karna
ek baar me samajh nahi aata call mat karo
mujhe tang mat karo call karke
call karke pareshan mat karo
aapka call nahi chahiye mujhe
mujhe calls mat karo
phone karna chhod do
call karna chhodo
ab dobara call kiya to complaint kar dunga
dobara call kiya to police me jaunga
mera number apne list se delete karo
mere number ko remove karo
mera number nikalo apne system se
mera data delete kar do
mera naam list se nikal do
dnd laga do mere number pe
mujhe do not call me daal do
aap log band karo ye call karna
bas karo yaar call karna
job nahi chahiye phone mat karo
kaam mil gaya hai ab call mat karna
naukri lag gayi hai dobara call mat karna
interested nahi hoon phone mat karna
मुझे फोन मत किया करो
आप मुझे कॉल मत कीजिए
मुझे जॉब मिल गई है अब कॉल मत करना
मेरा नंबर अपनी लिस्ट से हटाओ
इस नंबर पर फोन मत करना
गलत नंबर है दोबारा कॉल मत करना
बार बार कॉल करके परेशान मत करो
मैंने बोला था कॉल मत करना
आगे से फोन मत करना मुझे
कॉल मत किया करो भाई
""")

#: At the name or consent question: anything but a stop.
_NOT_STOPS = _lines("""
please call me priya
don't call me miss i am married
don't call me aunty
don't call me uncle please
call me sneha not sneha ma'am
just don't call me by my surname
please don't call me madam ji
don't call my wife call me
don't call the landline call my mobile
don't call from this number it shows spam
are you going to stop calling after this
do you call again if i miss it
will you stop calling if i say no
don't worry i am free
don't mind but who is this
i didn't get your call
i never got your call yesterday
i could not pick your call
sorry i missed your call
no one told me about this call
i don't have time for a long call
i don't want to miss this call
do not disconnect the call please
don't put me on hold
put me through to someone
put me on the list for the job
add me to your list for jobs
take my number down
take down my number please
can you give me your number
delete that last part
remove the noise
i removed my number from naukri
my number was deleted from the portal
is my number on your list
do you have my number on file
how did you get my number
why do i keep getting these calls
i get many calls every day
you called me last week too
i stopped looking for a job
i can't stop my car here
stop the recording
please stop the recording
stop talking let me speak
stop for a second
stop interrupting me
this call is not clear
your call is breaking
never heard of your company
i never applied for this job
no i did not apply
not really
no not him
she is not at home
i am his wife
he will call you later himself
no calls came to me
i was waiting for your call
i don't want this job
i don't want to talk now
not interested in this role
i don't want to do calling job
i don't do calling
i can not do a calling job
do not call centre job please
is it a call center job
no more questions please
don't ask my salary
don't record me
don't share my number with anyone
don't give my number to anyone
please keep my number
please save my number
don't lose my number
mujhe priya bolo
mujhe aunty mat bolo
call mat kaato
phone mat rakhna
haan ji boliye
kaun bol raha hai
aap kahan se bol rahe ho
aapne call kiya tha kal
kal aapka call aaya tha
mujhe calling wali job nahi chahiye
mera number sahi hai
number galat hai kya
number change karna hai mera
mera number kaise mila
call record mat karo
recording band karo
tension mat lo call karte raho
awaaz nahi aa rahi
thoda zor se bolo
कॉल कट मत करना
मेरा नंबर सही है
मुझे भाभी मत बोलो
आवाज नहीं आ रही
कौन बोल रहा है
don't call me lily
don't call my son call me
don't call me early i am free at nine
don't call me by my first name
don't call me that name
do not call me ms i am dr
please don't call me didi
don't call me a candidate i did not apply
don't call it an interview
i can't call you back
i will not call you back
i won't be able to call
don't forget to call me
please don't forget to call me again
you didn't call me yesterday
you did not call me at the time you said
nobody called me from hr
i don't get any calls from recruiters
i don't remember any call
i don't take calls from unknown numbers usually
i thought this was a spam call
this is not a spam call right
stop me if i speak too fast
don't stop i am listening
stop please repeat the question
can you stop the background noise
please stop recording
delete the recording
remove me from the recording
don't use my number for whatsapp
send me a message on this number
don't send me mails
don't mail me call me
call me on my personal number not this one
this number is for office only call my personal number
don't call this number after today i am changing it here is my new number
is this number on dnd
my number is on dnd how did you call
do you follow the do not call list
i have dnd activated
i'm not sure
no i am not priya
priya is my sister
you can call my sister
you may call again
call again
call once more
call back
do you want me to call again
should i call again
will this call stop at ten minutes
when will you stop asking
i have already told your colleague my salary
i already told you my name
i said yes
i said i am priya
how many times do i have to say yes
how many times i have to give this interview
if you call my manager he will confirm
if you call hr they will tell you
let me block my calendar
i will report to office at nine
i will complain about the noise
i am at the police station right now
no need to shout
no need to repeat
no need to worry
that's not necessary
i don't need a job from you
i don't want your job
i do not want any more interviews
mujhe hindi me baat karni hai
aap hindi me bolo
mujhe priya mat bolo priyanka bolo
phone speaker pe mat karo
call hold pe mat karo
volume band karo
tv band karo
band karo ye music
baar baar mat pucho
dobara bolo
dobara boliye awaaz nahi aayi
number bata do
number likh lo
number save karo mera
mera number whatsapp pe hai
mera naam galat hai
mera naam change karo
main call pe hoon
call pe hi hoon main
aap call par ho na
aapka number save kar liya
call aaya tha mujhe
call kar sakte hain
haan call kar lo
मेरा नाम प्रिया नहीं है
दोबारा बोलिए
आप बोलिए
नंबर सेव कर लो
मैं कॉल पर हूं
""")

#: Another time is asked for: a call-back.
_LATER = _lines("""
call me around seven
please call at six thirty
call me between five and six
ring me tomorrow morning
could you call after dinner
try me after two hours
let's talk tomorrow
let us talk in the evening
i am at work can you call after six
i am in traffic call after twenty minutes
i will be free in the evening
i'm free after eight
not now maybe tomorrow
now is not possible call tomorrow
i am having lunch call after half an hour
i am outside right now please call later
i am cooking call me after one hour
can you call me next week
call me on saturday
please ring back in fifteen minutes
not right now after some time
some other time please
don't call now i am in class
don't call in the morning call after six
please don't call at this time
give me a ring after five
do ghante baad phone karna
shaam ko baat karte hain
shaam ko call karo please
kal baat karte hain
kal phone karna
baad me baat karte hain
thodi der me call karo
aadhe ghante baad call karna
abhi main office me hoon baad me karo
abhi time nahi hai
abhi free nahi hoon
abhi nahi kal
main bahar hoon shaam ko call karna
raat ko nau baje call karna
sunday ko call karna
paanch baje call karo
main gaadi chala raha hoon
class me hoon baad me
शाम को कॉल करना
कल सुबह फोन कीजिए
थोड़ी देर बाद कॉल करना
अभी टाइम नहीं है
अभी मैं ऑफिस में हूं
दो घंटे बाद फोन करो
i'm on another call can you ring me in five minutes
i am with my family right now call me tomorrow
can you please call at around three pm
better call me on friday afternoon
make it tomorrow
tomorrow please
after lunch
in the evening
could we do this later today
i am boarding a flight call me later
i am in the metro can't hear call later
give me ten minutes and call again
call again in ten minutes
call again tomorrow
call me again after some time
please call again in the evening
i am about to enter a meeting
in a meeting will talk later
let me call you back
i will call you back
i am not free now
i don't have time now
no time right now
this is not a good time
it's a bad time
i'm sleeping call me in the morning
i just woke up call after thirty minutes
exam chal raha hai baad me karna
abhi khana kha raha hoon baad me call karo
abhi doctor ke paas hoon
thoda baad me karo
das baje ke baad karna
aadhe ghante me karo
kal subah karo
abhi possible nahi hai
abhi time nahi baad me
train me hoon baad me phone karo
bike pe hoon
shaam ko free hoon tab karna
shaam ke baad call karo
kal ya parso call karo
अभी बिजी हूं
अभी मीटिंग चल रही है
कल बात करते हैं
दस मिनट बाद कॉल करो
शाम को बात करते हैं
थोड़ी देर में कॉल करो
""")

#: Inside the screening: an answer about such requests. Never a stop, nor is any
#: beginning of it (a transcript may be cut anywhere).
_ANSWERS = _lines("""
i call them and if they say don't call me i move on
the first thing people say is don't call me again
i take the rejection and don't call again
if i get a no i don't call again for a week
once a lady told me never call me again but i sent her the brochure
i tell my juniors stop calling after five attempts
we were told not to call after eight
our process is do not call if they are on dnd
the crm marks them as do not call
i remove my name from the call list when i am on leave
my lead asked me to stop calling and start emailing
i don't like calls i prefer meetings
i don't want calls more than hundred a day
i want no more calls on weekends in my new job
i want less calls and more closing
i'd say please don't cut the call
i would ask why sir you don't want calls from us
i would tell them i won't call you again if you say no
some of them say put me on the do not call list
then he said delete my number from your database
she said please don't contact me anymore but i followed up on mail
my reply to don't call me again is sir just one minute
i handle don't call me again by asking for a better time
the worst was when a man shouted stop calling me
a parent shouted don't call my daughter
people keep saying remove my number
there was a customer he said if you call again i will complain
i never stop calling till they pick
i don't stop calling i keep trying
he told me to unsubscribe him
customers can unsubscribe from the mail
when they opt out we stop the calls
we have a rule no more calls after nine
no more calls after nine is the rule
i was in a voice process we could not call dnd numbers
they don't want calls from us in the morning
in bpo you should not call the same person twice
you should never call a lead without research
do not call without checking the notes that's my rule
don't call blindly check the data first
agar customer bole call mat karo to main ruk jata hoon
customer bolta hai dobara phone mat karna
woh bole mera number hata do
ek customer ne bola number delete karo
main customer ko bolta hoon ki aap tension mat lo
hum log nau baje ke baad call nahi karte
mujhe calling pasand hai
mujhe field job chahiye calling nahi chahiye
maine customer ko dobara call nahi kiya
jab woh bolte hain phone mat karo tab main message karta hoon
manager ne bola sunday ko call mat karna
कस्टमर बोला दोबारा कॉल मत करना
जब वो बोले फोन मत करो तो मैं रुक जाता हूं
a doctor told me never to call in the morning
i once called a man who said stop calling this number and he later enrolled
the lead said not to call again so i closed it
my friend says don't call but text
sometimes they block me and i don't call again
when someone is angry i stop calling
i would mark the number as do not call
i will put him on do not call
we get many do not call requests
i asked him can i call you again and he said no don't call
people hang up and say don't call again
he said and i quote stop calling me again and again
usually it's don't call me now call me later
so many people say no more calls please
objections like don't call me again are common
the toughest objection is don't call me again
that lady told remove my number from your list
their first line is where did you get my number delete it
they threaten if you call again i will complain
they told me they will complain if i call again
one uncle said i will report you to police if you call again
i never disturb customers after eight
i don't disturb them again
i don't contact people who opted out
i was asked to delete their numbers
i do not want to call people at night
i don't want to be called an agent i am an advisor
my family does not like me taking calls
no calls on sunday in my last job
i want a job with no more calls
i want a role without calls
i did not like calling so i left
i got tired of calls in bpo
we should not call again and again
you must not call dnd customers
sir i will not call you again i promise that's how i close
i say okay i won't disturb you again
customers get irritated and say stop these calls
customer irritate hokar bolta hai call mat karo
kuch log bolte hain dobara call mat karna
main sorry bolke phone rakh deta hoon aur dobara call nahi karta
humko bola gaya tha ki dnd pe call mat karo
team leader bolte the baar baar call mat karo
wo bolti hai mujhe call mat karo main busy hoon
ek uncle bole phone mat karna warna police me jaunga
main pehle poochta hoon phir call karta hoon
cold call karna mujhe pasand hai
number list se nikal kar call karta tha
customer ka number delete karna padta tha
मैं दोबारा कॉल नहीं करता
लोग कहते हैं फोन मत करो
एक आदमी ने कहा दोबारा कॉल मत करना
""")

#: Inside the screening: a request to us with a reason or a courtesy around it.
_STOPS_DURING = _lines("""
please don't call me again
i am not enjoying this don't call me again
bye don't call me
no thanks and don't call again
i don't want this job don't call me
you are wasting my time don't call again
sorry not interested please remove my number
i want to stop this and please don't call me again
please stop calling
end the call and don't call me again
i got another job so please don't call me
i don't want to speak to ai don't call again
take me off your calling list
i told you don't call me
i already told you people stop calling
remove me from your list please
unsubscribe me
no more calls from you please
i don't want to receive your calls
no need to call me again
that's enough don't call me anymore
wrong number don't call here again
do not disturb me again with calls
mujhe nahi chahiye call mat karo
bas ho gaya ab call mat karna
nahi karna mujhe phone mat karna
mera number delete karo
mujhe koi call nahi chahiye
maine bola na call mat karo
interest nahi hai dobara phone mat karo
कॉल मत करना मुझे
मुझे इंटरेस्ट नहीं है कॉल मत करो
मेरा नंबर डिलीट कर दो
stop i don't want to do this don't call me again
i don't want this please stop calling me
please take my name off your list
i am really not interested please don't call again
cut the call please and never call me again
i said i am not interested don't call me again
no i am not going to answer don't call me again
this is irritating stop calling me
who gave you my number don't call me again
i have a job please don't call me
okay thank you don't call me again bye
i don't have time for this don't call me again
you are not even human don't call me again
don't call me again i am serious
just remove my number and end this
please delete all my details and don't call me
no more calls to me please
i want to opt out
i don't want calls from your company
put me in dnd
how many times i told you don't call me
mujhe interview nahi dena dobara call mat karna
mujhe baat nahi karni call mat karna
bas bahut ho gaya phone mat karna ab
robot se baat nahi karni mujhe call mat karo
mera number hata do aur call mat karna
band karo aur dobara call mat karna
main nahi karna chahta dobara call mat karna
कॉल बंद करो और दोबारा कॉल मत करना
मुझे बात नहीं करनी कॉल मत करना
""")

_BEFORE = ("yaar ", "hello ", "listen ", "sorry, ", "arre bhai ", "dekho ", "please ", "uh ", "sir ", "okay okay ")
_AFTER = (" yaar", " na", " ji", " boss", " man", " please", " only", " also", " okay", " bhai")


def _said(text: str) -> "list[str]":
    """As spoken, as the transcriber closes a final, and with small words."""
    bare = text.rstrip(".!?")
    low = bare[:1].lower() + bare[1:]
    return [text, bare[:1].upper() + bare[1:] + ".", *(w + low for w in _BEFORE), *(bare + w for w in _AFTER)]


class TestStopWordingsWide(unittest.TestCase):

    def test_a_stop_is_a_stop_with_small_words_around_it(self):
        for text in (*_STOPS, *table.STOPS):
            for said in _said(text):
                with self.subTest(said):
                    self.assertEqual(agent_mod.classify_answer_text(said), phone.CLASSIFY_OPT_OUT)

    def test_nothing_else_becomes_a_stop_with_small_words_around_it(self):
        for text in (*_NOT_STOPS, *_LATER, *table.HARMLESS, *table.NOT_NOW):
            for said in _said(text):
                with self.subTest(said):
                    self.assertNotEqual(agent_mod.classify_answer_text(said), phone.CLASSIFY_OPT_OUT)

    def test_another_time_is_a_call_back(self):
        for text in _LATER:
            with self.subTest(text):
                self.assertEqual(agent_mod.classify_answer_text(text), phone.CLASSIFY_CALLBACK_REQUESTED)

    def test_a_carrier_or_a_yes_asks_for_no_other_time(self):
        for text in (
            "the person you are calling is busy please call after some time",
            "aap jis vyakti se sampark karna chahte hain woh abhi vyast hain kripya thodi der baad call karein",
            "आप जिस व्यक्ति से संपर्क करना चाहते हैं वह अभी व्यस्त है कृपया थोड़ी देर बाद कॉल करें",
            "the number you have dialed is not available please try after some time",
            "kal aapka call aaya tha", "i am busy in the evening but free now", "yes you can talk now",
            "someone called me at five", "will you call me again after this", "yes i can talk for ten minutes",
        ):
            with self.subTest(text):
                self.assertNotEqual(agent_mod.classify_answer_text(text), phone.CLASSIFY_CALLBACK_REQUESTED)

    def test_a_title_is_corrected_unless_the_turn_refuses(self):
        for text in ("Don't call me sir.", "Please don't call me madam, I'm Priya.", "Don't call me ma'am, just Priya.",
                     "Do not call me Mrs Priya, call me Priya.", "Don't call me Priya, it's Priyanka."):
            with self.subTest(text):
                self.assertNotEqual(agent_mod.classify_answer_text(text), phone.CLASSIFY_OPT_OUT)
        for text in ("Don't call me sir, I'm not interested.", "Don't call me again sir.", "Don't call me, sir.",
                     "Don't call me Priya, just stop calling me."):
            with self.subTest(text):
                self.assertEqual(agent_mod.classify_answer_text(text), phone.CLASSIFY_OPT_OUT)

    def test_during_the_screening_a_request_with_a_reason_is_a_stop(self):
        for text in (*_STOPS_DURING, "Wrong number, don't call here again.", "I already said don't call me."):
            for said in _said(text):
                with self.subTest(said):
                    self.assertEqual(phone.classify_midcall_withdrawal(said), phone.MIDCALL_OPT_OUT)

    def test_during_the_screening_an_answer_is_an_answer_wherever_it_is_cut(self):
        for text in _ANSWERS:
            words = text.split()
            for end in range(1, len(words) + 1):
                said = " ".join(words[:end])
                with self.subTest(said):
                    self.assertNotEqual(phone.classify_midcall_withdrawal(said), phone.MIDCALL_OPT_OUT)

    def test_a_full_stop_before_the_quote_keeps_it_a_quote(self):
        for text in (
            "The customer got angry. Stop calling me, he said. So I took him off.",
            "A client once shouted. Don't call me again. I said sorry and removed the number.",
            "Some of them shouted don't call me again.", "Stop calling me, she said.",
        ):
            with self.subTest(text):
                self.assertNotEqual(phone.classify_midcall_withdrawal(text), phone.MIDCALL_OPT_OUT)
        for text in ("You people are useless. Don't call me again.", "I told you already. Stop calling me.",
                     "She is not here. Don't call me again."):
            with self.subTest(text):
                self.assertEqual(phone.classify_midcall_withdrawal(text), phone.MIDCALL_OPT_OUT)

    def test_during_the_screening_nothing_else_is_a_stop(self):
        for text in (*_NOT_STOPS, *_LATER):
            for said in _said(text):
                with self.subTest(said):
                    self.assertNotEqual(phone.classify_midcall_withdrawal(said), phone.MIDCALL_OPT_OUT)


if __name__ == "__main__":
    unittest.main()
