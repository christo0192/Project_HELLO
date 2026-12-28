"""The reply to "would you like me to stop, or carry on with the questions?".

A wide stop word (done, enough, close, bas) is a stop, unless the reply tells
about their own work, studies or life: "I have done field sales for two years"
put people on the do-not-call list. Refusing or denying the STOPPING means
carry on, refusing to CONTINUE is a stop. Invented sentences only.
"""

from __future__ import annotations

import unittest

from tests import test_phone_midcall_opt_out as mid

agent_mod, phone = mid.agent_mod, mid.phone

#: The rest of an answer: asked once more.
ANSWERS = """
I have done field sales for two years.
That was enough for one year in a call centre.
My target was to close ten deals in a month.
Bas, main sales mein tha do saal.
I have done my graduation from Pune and then one year of calling.
Mostly I had to close the loans before the month was over.
At the end of the month we counted the sales.
I did not finish my degree because of money problems at home.
The company was closed down so I had to quit in June.
I am done with my notice period, so I can join at once.
There was no more growth in that company for me.
Night shift nahi karna hai mujhe, day shift theek hai.
It took me three months to finish the training in that bank.
हमारी कंपनी पिछले साल बंद हो गई थी इसलिए मैं घर पर हूँ.
मैंने दो साल काम किया बस उसके बाद पढ़ाई की.
Bas do saal.
Two years done.
I was closing manager deals and had to close ten every month.
We had to cancel many orders because the stock was over.
My shift was over at nine and we had to close the branch.
I quit my last job because my father was ill.
At the end of the day I used to send the report to my manager.
I have done my MBA from Nagpur.
I have done two projects in insurance.
I am done with my training in that company.
The project was cancelled so they had to cut the team.
Our branch had enough customers, that was not the problem.
There were enough leads but the price was high.
I had to finish the target before the fifteenth.
Then I left because there was no more work in that branch.
My notice period will end in three weeks.
I will finish my degree next year.
I want to finish my degree first and then take a full time shift.
I have done telecalling, field sales and a little bit of marketing in my last company.
We used to cut the price a little to close the deal.
They were not giving enough salary in my previous company.
I did my graduation, then I had to quit for some time for my mother.
It was a target job, so you had to close at least five in a week.
Main do saal sales mein tha, bas uske baad ghar par hoon.
Meri pichli company band ho gayi thi.
Maine graduation khatam kiya aur phir job shuru kiya.
Mera notice period khatam ho gaya hai, main kabhi bhi join kar sakta hoon.
Bas ek saal kaam kiya tha maine wahan.
Lockdown mein dukaan band ho gayi thi hamari.
Mujhe raat ki shift nahi chahiye, din ki theek hai.
Training teen mahine mein khatam hui thi.
Hum roz pachas call karte the, bas.
मेरी पढ़ाई पिछले साल खत्म हुई थी.
मैंने एक साल काम किया, बस.
दुकान बंद हो गई थी लॉकडाउन में.
मेरा नोटिस पीरियड खत्म हो गया है.
वहाँ काम बंद था इसलिए मैंने छोड़ दिया था.
I have done B2B sales for a software firm in Mumbai.
I was handling around forty calls and I had to finish them before lunch.
In my last company the calls were not enough to reach the number.
I had done one certification in digital marketing during lockdown.
The office was closed on Sundays, so six days a week.
I finished school in Patna and then came to Delhi for a job.
We cut the call only when the customer was abusive.
Every month I had to close thirty lakhs of loans.
I managed to close eight deals last month.
My team did enough follow up, that is why we got the award.
I worked until my contract ended, that was in March.
Main har mahine das deal close karta tha.
Woh branch band ho gayi, isliye maine chhod diya.
Maine MBA kiya hai, bas exam ka result aana hai.
Target khatam karne ke baad hum ghar jaate the.
Customer bolta tha mujhe nahi chahiye, phir bhi main samjhata tha.
Bas wahi, field sales aur thoda telecalling kiya hai.
Night shift nahi kar sakta, din mein theek hai, bas.
मैंने बीए किया है और दो साल सेल्स की है, बस.
कंपनी ने ब्रांच बंद कर दी थी.
ग्राहक बोलते थे मुझे नहीं चाहिए, फिर भी मैं समझाता था.
I have done collections as well, mainly for credit cards.
Four years in total, then a gap because my mother was ill and I had to quit.
My responsibility was to cut the cost of travel by ten percent.
The last date of my notice period is the end of January.
When the season was over we had to close two counters.
I have done my schooling from a small town in Bihar.
I could not finish college, I left in the second year.
We finished the training and then the real work started.
Mera pehla job call centre mein tha, wahan kaam bahut tha, bas.
Shaam ko saat baje shift khatam hoti thi.
Humne ek mahine mein bees policy ki thi, bas itna yaad hai.
Papa ki tabiyat kharab thi isliye kaam band karna pada tha.
Covid mein company ne team cut kar di thi.
Pehle retail kiya, phir insurance, bas.
मेरी शिफ्ट सात बजे खत्म होती थी.
पापा बीमार थे इसलिए मुझे काम बंद करना पड़ा था.
पहले रिटेल किया, फिर बीमा, बस.
Maine customer ko bola tha ki plan band ho gaya hai.
Maine manager ko bataya tha ki target khatam ho gaya.
I had told my manager that the stock was not enough.
I asked customers to cancel their old policy, that was my job for a year.
I am done with college, I finished in May.
Maine pehle hi bataya tha, do saal sales kiya hai, bas.
We closed the shop during the lockdown, so I had enough free time to study.
Mera graduation ho gaya hai, bas certificate baaki hai.
""".strip().splitlines()
#: Stops before the rule about answers came in, and still.
STOPS = """
Stop.
Stop now.
Yes stop.
Yes stop here.
Please stop here.
Please stop here, I am not interested.
Haan band karo.
Haan, band kar dijiye.
Band kar dijiye.
Bas.
Bas karo.
Done.
No more.
Bas karo ab, mujhe nahi karna hai.
Enough.
Enough, stop it please now.
That is enough, thank you very much.
I am done here, thank you and bye.
Okay okay please end it here now.
Yes, hang up the phone please now.
Just cut the call now, I am busy.
Haan ji aap isko yahin khatam kar dijiye please.
Ji haan, aap yahin par rok dijiye please.
Mujhe aage baat nahi karni hai aap se.
Nahi chahiye mujhe yeh sab, rehne do please.
हाँ जी आप इसको यहीं बंद कर दीजिए.
बस अब और नहीं करना है मुझे भाई.
Yes please, let us finish it here today.
No I do not want to continue with this thing.
Leave it, I do not want to talk any more.
Stop the screening, I have to go back to work.
I think we can stop at this point, thank you.
Please cancel it, I do not need this job any more.
I want to end this call.
I want to stop.
I want to stop this, I have some other work.
I would like to end the conversation here.
I'd like to stop at this point if that is okay with you.
I would prefer to stop here, thank you so much.
I think it is better to finish the discussion now.
Let's end this discussion, I am getting late.
Can we close the conversation, please, I am not comfortable.
Could you please end our chat here.
We can finish our talk here only.
You can close the application from my side.
You can cancel my application, I have changed my mind.
Kindly cancel my candidature, thank you.
Please close this process for me.
I don't want this job, so please finish.
That is enough for me, thanks a lot.
I have had enough of this, thank you.
I have answered enough, thank you.
I think we have talked enough for today.
Enough of these questions, I have to go.
I am done with this conversation.
I am done with all this, please.
I am completely done now, bye bye.
We are done from my side, thank you.
I feel we should stop, it is getting late for me.
Maybe we should end it, I have another call.
I wish to finish this and go home.
It was nice talking to you but I want to stop.
It was good speaking with you, let us end here.
I was busy with something, so please end the call.
My shift is starting, I want to close this call.
I am at my company right now, so cut the call please.
I have a project meeting, let us finish this here.
I have an exam in two days so I want to stop now.
No more, I really cannot talk now.
Leave it, I am not in the mood for this today.
Just hang up please, I am driving to the office.
I will disconnect now, thank you.
I am going to hang up, sorry.
Please do not continue with me, I am not the right person.
Main yeh call band karna chahta hoon.
Main yeh call khatam karna chahti hoon.
Mujhe yeh baat yahin khatam karni hai.
Mujhe yeh job nahi chahiye, dhanyavaad.
Mujhe yeh naukri nahi chahiye bhai sahab.
Mujhe ab koi sawal nahi chahiye aap se.
Mujhe is company mein kaam nahi karna hai.
Mujhe yeh interview aur nahi karna hai aaj.
Mujhe koi bhi job nahi chahiye abhi.
Haan ji, main chahta hoon ki aap ise band kar dein.
Aap please is call ko band kar sakte hain.
Theek hai, ab is baat ko khatam karte hain.
Bas bahut ho gaya, ab nahi.
Bas ho gaya ji, dhanyavaad.
Bas bhai, ab mujhe jaana hai.
Bas itna hi, mujhe aur nahi bolna.
Chhodo yaar, mujhe interest nahi hai.
Aap chhod dijiye, main nahi kar paunga.
Meri shift shuru ho rahi hai, call band karni hai.
Main office mein tha, ab call band kar dijiye.
Accha ji, yahin par end kar dete hain.
Hum yahin par stop karte hain, theek hai.
Mujhe yeh screening nahi karni hai aaj ya kal.
मुझे यह कॉल बंद करनी है.
मैं यह बातचीत यहीं खत्म करना चाहता हूँ.
मुझे यह नौकरी नहीं चाहिए, धन्यवाद.
मुझे अब और बात नहीं करनी है आपसे.
बस हो गया जी, अब रहने दीजिए.
बस बहुत हो गया, मुझे जाना है.
हाँ मैं चाहती हूँ कि आप इसे बंद कर दें.
मुझे यह इंटरव्यू नहीं करना है अभी.
आप फोन बंद कर सकते हैं.
मैं अब रुकना चाहता हूँ, थोड़ा काम है.
छोड़ दीजिए, मेरा मन नहीं है.
मेरी शिफ्ट शुरू हो रही है, कॉल बंद करनी है.
I left my job last month and I am not looking, so please end this.
I was in the hospital for two days, I cannot do this, please stop.
My manager is standing here, I need to cut the call.
I already joined another company last week, so cancel it.
I have joined a new job, you can close my application.
I got selected somewhere else so no more questions please.
I did not apply for this, so just close it.
I did not ask for this call, no more please.
I was not expecting this call, please end it.
I worked in sales for three years but I do not want this now, stop it.
I have already given this interview two days ago, enough.
After ten minutes of questions I want to stop.
Two years I have been getting such calls, enough is enough.
I told you I was not interested, stop.
You have asked me many questions already, that is enough now.
The training starts in ten minutes, please disconnect.
I have no time for this process, close it from your end.
End this please, my shift started already.
I am tired of this, no more talking please.
I would rather end it here, I had a long day.
Honestly I have done enough interviews this week, stop please.
Yes I would like that, please close the screening.
Stop there, I was only checking.
Quit it please, I am not interested in the sales job.
I am done with interviews, thanks.
Not today and not later, cancel the whole thing.
I think this is enough from my side, thank you ma'am.
I prefer that we end the talk now.
Cut it, my train is here.
Do not continue, I had asked you people before also.
Maine doosri company join kar li hai, ab yeh band kar dijiye.
Maine job le li hai, mujhe ab nahi chahiye.
Mera selection ho gaya hai kahin aur, toh band kar do.
Mujhe sales ka kaam nahi karna hai.
Mujhe target wala kaam nahi chahiye.
Main do din se bimar hoon, call band kijiye.
Main abhi shift mein hoon, call kaat dijiye aur band kijiye.
Kal bhi call aaya tha, ab bas karo.
Teen baar call aa gaya hai, ab nahi chahiye mujhe.
Mera time khatam ho gaya hai, main ja raha hoon.
Mera interview ho gaya hai dusri jagah, isko khatam kijiye.
Bahut din se call aa rahe hain, band karwa dijiye.
Main padhai kar raha hoon, mujhe job nahi chahiye.
Main college mein hoon abhi, mujhe naukri nahi chahiye.
Mujhe ab iski zaroorat nahi, bas kijiye.
Nahi ji, band hi kar dijiye.
Aage nahi karna, maine soch liya hai.
Mujhe nahi karna hai yeh sab, main busy tha.
Ji nahi, mujhe yeh company nahi chahiye.
Bas madam, itna kaafi hai mere liye.
Bas ab, main thak gaya hoon.
Yeh sab rehne do, main kaam par ja raha hoon.
Haan, screening band karna chahunga.
मैंने दूसरी कंपनी जॉइन कर ली है, अब यह बंद कर दीजिए.
कल भी कॉल आया था, अब बस कीजिए.
मैं दो दिन से बीमार हूँ, मुझे नहीं करना है.
मुझे सेल्स का काम नहीं करना है.
मेरा सिलेक्शन हो गया है, मुझे अब नहीं चाहिए.
मैं पढ़ाई कर रहा हूँ, मुझे नौकरी नहीं चाहिए.
बहुत दिन से कॉल आ रहे हैं, बंद करवा दीजिए.
मेरा समय खत्म हो गया है, मैं जा रहा हूँ.
इतना काफी है, बस.
जी नहीं, बंद ही कर दीजिए.
मैं शिफ्ट में हूँ, फोन बंद कर रहा हूँ.
Honestly madam I came home from work five minutes back, kindly finish.
Could we wrap up and end the interview, my kids came back from school.
I have two small children at home so I would want you to stop now.
Look, I was only interested in the Pune branch, so leave it.
I was in sales before, not now, so cancel my name.
Enough for today, I had a very long shift.
I am done for today, it was a long day.
That's enough, I did tell your colleague last week also.
After my degree I will think about it, for now please stop the interview.
I don't have a degree so there is no point, end it.
My previous company called me back so I do not want to continue.
My notice period is going on, please cancel this.
I am not from sales, please close it.
Three times you people called, now stop it.
I already did this last month, let's not continue.
I have finished with this, please hang up.
You can end it, the branch is far from my house.
Please stop, I was sleeping, I had a night shift.
This is my work time, I'll have to hang up.
I'm fed up, I want no more of this.
End the session please, the salary is less than my last job.
Meri shaadi ho gayi hai, ab job nahi karni.
Maine pehle bhi mana kiya tha, band karo.
Maine pehle bhi bola tha ki mujhe nahi karna.
Maine bola na, nahi chahiye.
Maine galti se apply kiya tha, isko band kar dein.
Mera degree complete nahi hai, rehne do.
Mera notice period chal raha hai, isliye abhi nahi chahiye.
Target wali naukri nahi karni mujhe.
Do ghante se call aa rahe hain, bas kijiye ab.
Aapki company door hai, mujhe nahi karna.
Shift ka time ho gaya, main phone cut kar raha hoon.
Mummy hospital mein hain do din se, abhi interview nahi karna.
Bas ji, dhanyavaad, kaam pe jaana hai.
Bas kaafi ho gaya, main chalta hoon.
Bas, ab aur sawal mat poochna.
Bas aaj ke liye itna hi.
Mujhe door ki branch mein kaam nahi karna.
Theek hai ji, khatam karte hain phir.
Nahi chahiye ji, maine doosri jagah join kiya hai.
मैंने पहले भी मना किया था, बंद करो.
मैंने गलती से अप्लाई किया था, इसे बंद कर दें.
मेरी शादी हो गई है, अब जॉब नहीं करनी.
मैंने पहले भी बोला था कि मुझे नहीं करना.
मैं दुकान पर हूँ, कॉल बंद कर रही हूँ.
बस काफी हो गया, मैं चलता हूँ.
नहीं चाहिए जी, मैंने दूसरी जगह जॉइन किया है.
मेरा नोटिस पीरियड चल रहा है, इसलिए अभी नहीं चाहिए.
दो घंटे से कॉल आ रहे हैं, बस कीजिए अब.
I told your team last week also that I want to stop.
I had told you already, no more.
I said it before, please finish this conversation.
We are done for now, I was in the middle of my work.
I'm done answering, it was too many questions.
I am done talking about my job, bye.
I did say I am not interested, end this.
Maine kal bhi kaha tha mujhe nahi chahiye.
Maine aapko bataya tha na, mujhe nahi karna.
Humne pehle hi mana kiya tha, nahi chahiye.
Main bol chuka hoon, mujhe nahi karna hai.
Maine keh diya na, nahi karna.
Kitni baar bolna padega, nahi chahiye mujhe.
Ab bas, do din se pareshan hoon.
Bas kariye, maine kal bhi baat ki thi.
Ghar pe kaam hai, khatam karna hai mujhe ye.
Mera ho gaya, band kar sakte ho aap.
Baat khatam, mujhe office jaana hai.
Chhod do bhai, pichle hafte bhi aaya tha call.
Yeh kaam mere liye nahi hai, rehne do.
Abhi ke liye itna kaafi hai, bas.
Sorry sir, no more, my exam is tomorrow.
Kindly end, the network is bad and I was travelling.
I got married and moved, so close my file.
You may stop, I have told everything I had.
Alright, let's call it done.
Finish now please, I left my food on the stove.
I will not continue, I had a bad experience with your company.
Drop it and close it, I worked with you people before.
मैंने कल भी कहा था मुझे नहीं चाहिए.
मैं बोल चुका हूँ, मुझे नहीं करना है.
कितनी बार बोलना पड़ेगा, नहीं चाहिए मुझे.
अब बस, दो दिन से परेशान हूँ.
बात खत्म, मुझे ऑफिस जाना है.
यह काम मेरे लिए नहीं है, रहने दो.
मैं आगे नहीं करना चाहता, पिछले हफ्ते भी कॉल आया था.
मेरा हो गया, आप बंद कर सकते हैं.
I don't want to continue.
Mujhe aage nahi karna.
Why don't you stop?
Why don't we end it here.
Can't you just stop?
I don't want this, stop.
I don't want it, end the call.
No don't, just stop.
I don't want to stop working at my current job, so please end this.
I don't want to close deals any more, leave it.
I said don't continue, stop now.
Didn't I say stop?
I already said stop.
I told you to stop.
Not interested, stop.
No, stop.
I am not joking, stop.
Please finish this.
Finish this here please.
Let's finish this here.
Let us finish now.
Please complete this and cut the call.
Band karo na.
Band kar do na please.
Nahi, band karo.
Rok do na yaar.
Mujhe nahi chahiye, band karo.
Mat karo, band karo.
Maine bola band karo.
Maine bola na stop karo.
Aap band kyun nahi karte?
बंद करो ना.
नहीं, बंद करो.
मुझे नहीं चाहिए, बंद करो.
मैंने कहा बंद करो.
आप बंद क्यों नहीं करते?
I got a job last month, please end this.
Teen baar bola hai, band karo.
I left sales two years back, cancel it please.
Pichle mahine job lag gayi, ab band kijiye.
I was selected in another company on the fifteenth, so stop here.
Do din pehle bhi mana kiya tha, isko khatam karo.
Don't, stop.
No don't ask me more, stop.
Please don't call me again, stop.
I don't want to talk, end it.
I do not want to do this, close it.
Do not ask further, just end the call.
Don't waste my time, cut the call.
I don't have time, please end this call.
I am not free, stop here.
I do not like it, quit this please.
I don't need the job, close my application.
I don't want to, stop please.
I don't want to stop you from working, but end this call.
I never said yes, please stop.
I never applied, end this.
Who said I want this job, stop it.
Who are you, stop calling.
Why don't you people stop.
Why are you not stopping, I said stop.
I can't finish the questions, stop.
I don't want to finish the questions.
I am not going to complete this interview, please close.
Please don't continue, end the call.
I want to stop, do not continue.
Mat karo yaar, band kar do.
Mujhe nahi karna, khatam karo.
Mujhe baat nahi karni, call kaat do aur band karo.
Nahi chahiye, bas.
Nahi karna hai, stop karo.
Questions nahi chahiye, khatam karo.
Main nahi chahta yeh job, band karo.
Main nahi chahta, aap band kar dijiye.
Main nahi chahta aage baat karna, stop.
Call mat karna phir se, band karo.
Aur sawal nahi, bas.
Isko band karo na please, mat karo aage.
Aap ise band kyun nahi kar dete?
Interview poora nahi karna mujhe.
Sawal poore nahi karne, band karo.
Mujhe interview complete nahi karna.
मैं नहीं चाहता, आप बंद कर दीजिए.
मुझे बात नहीं करनी, खत्म करो.
नहीं करना है, स्टॉप करो.
""".strip().splitlines()
#: They refuse to go on, or call for the stop; not heard before.
REFUSES = """
Main aage continue nahi karna chahta, mera shift hai.
I do not want you to continue.
I never said continue.
No need to continue.
I don't want to answer any more questions.
I don't want to complete the questions.
Mujhe continue nahi karna.
Main continue nahi karna chahta.
Continue mat kijiye.
Main ise jaari nahi rakhna chahta.
Mujhe continue karna nahi hai.
Main aage nahi badhna chahti.
मुझे कंटिन्यू नहीं करना.
मुझे आगे नहीं बढ़ना है.
मैं जारी नहीं रखना चाहता.
Why not stop here.
Will you not stop?
Don't stop, no wait, please stop.
Continue nahi karna, band karo.
Don't stop on my account, I am leaving, bye.
I never said I would continue.
I did not say continue, I said stop.
If you do not stop I will complain.
Band kar dijiye, continue mat kijiye.
Aage nahi badhna, dhanyavaad.
""".strip().splitlines()
#: They refuse or deny the stopping.
CARRY_ON = """
I don't want to stop.
No, I do not want to stop.
No, not stop.
I never said stop.
I didn't say stop.
I did not ask you to stop.
Who said stop?
Who told you to stop?
I am not asking you to stop.
I don't want to end this.
I don't want to end the call.
No no, don't end the call.
Please don't close the interview.
Do not cut the call please.
I don't want to quit.
I don't want you to stop now.
Why should I stop, I never said that.
Let's finish the questions.
Let us complete the questions first.
Let's finish this first.
I would like to complete the screening.
I want to finish the questions.
No need to end it, I am free.
I don't want to stop until we finish.
I don't want to stop or close it.
There is no reason to stop.
Stop? No, I don't want to stop.
Band nahi karna hai.
Mujhe band nahi karna.
Nahi nahi, band mat karo.
Mujhe rokna nahi hai.
Main rukna nahi chahta.
Maine band karne ko nahi bola.
Maine stop nahi bola.
Kisne bola band karo?
Call mat kaato please.
Mujhe call band nahi karni hai.
Khatam mat kijiye abhi.
Pehle sawal poore karte hain.
Pehle questions khatam karte hain.
Main nahi chahta ki yeh band ho.
Aap rukiye mat.
Screening band karna nahi chahti main.
मुझे बंद नहीं करना है.
बंद मत कीजिए.
मुझे रोकना नहीं है.
मैंने बंद करने को नहीं कहा.
मैं रुकना नहीं चाहता.
किसने कहा बंद करो?
पहले सवाल पूरे करते हैं.
कॉल मत काटिए.
मैंने स्टॉप नहीं बोला.
Oh no, I was not saying stop, go ahead.
Sorry, I did not mean to stop the call.
I haven't said stop, there was noise here.
No please do not end it, I need this job.
I do not wish to quit the process.
Don't disconnect, I can hear you now.
We can finish the remaining questions.
Better to finish all the questions today.
Stop karne ki baat nahi thi, main customer ki baat kar raha tha.
No, I never wanted to stop, my brother was talking.
End mat kariye, main free hoon.
Nahi ji, khatam nahi karna abhi.
Phone mat kaatiye, main sun raha hoon.
Interview complete karte hain.
Bachche hue questions poore karte hain.
Maine kab bola band karo?
Rukna nahi hai, aage badhiye.
Nahi, maine aapko band karne ko nahi kaha tha.
Mera matlab yeh nahi tha ki band karo.
Who told you I want to stop?
I am not going to quit now.
Stop. Sorry no, do not stop.
नहीं जी, खत्म नहीं करना है अभी.
इंटरव्यू पूरा करते हैं.
मैंने कब बोला बंद करो?
फोन मत काटिए, मैं सुन रहा हूँ.
नहीं, रोकिए मत.
""".strip().splitlines()


class TheReply(unittest.TestCase):
    def verdicts(self, text):
        for inbound, shared in ((False, None), (True, agent_mod.classify_answer_text)):
            read = agent_mod._midcall_withdrawal_reader(inbound=inbound)
            yield phone.classify_unsure_confirm_reply(text, read(text), shared)

    def all_are(self, texts, verdict):
        for text in texts:
            with self.subTest(text):
                self.assertEqual(set(self.verdicts(text)), {verdict})

    def test_the_rest_of_an_answer_is_unclear(self):
        self.all_are(ANSWERS, phone.WITHDRAWAL_REPLY_AMBIGUOUS)

    def test_no_stop_is_lost(self):
        self.all_are(STOPS, phone.WITHDRAWAL_REPLY_STOP)

    def test_refusing_to_go_on_is_a_stop(self):
        self.all_are(REFUSES, phone.WITHDRAWAL_REPLY_STOP)

    def test_refusing_the_stopping_is_carry_on(self):
        self.all_are(CARRY_ON, phone.WITHDRAWAL_REPLY_CONTINUE)

    def test_after_a_decline_too(self):
        read = phone.classify_withdrawal_confirm_reply
        for text in CARRY_ON:
            with self.subTest(text):
                self.assertEqual(read(text), phone.WITHDRAWAL_REPLY_CONTINUE)
        for text in ("Mujhe continue nahi karna.", "I never said continue.", "I don't want to continue.",
                     "Main aage nahi badhna chahti.", "I don't want to complete the questions."):
            with self.subTest(text):
                self.assertEqual(read(text), phone.WITHDRAWAL_REPLY_STOP)

    def test_the_last_one_counts(self):
        for text, verdict in (
                ("Stop. Sorry no, do not stop.", phone.WITHDRAWAL_REPLY_CONTINUE),
                ("I don't want to stop. Sorry, no, please stop now.", phone.WITHDRAWAL_REPLY_STOP),
                ("Band nahi karna. Accha rehne do, band kar do.", phone.WITHDRAWAL_REPLY_STOP),
                ("I don't want to stop, just don't call me again.", phone.WITHDRAWAL_REPLY_STOP),
                ("I don't want to stop you, but I have to go.", phone.WITHDRAWAL_REPLY_AMBIGUOUS)):
            with self.subTest(text):
                self.assertEqual(set(self.verdicts(text)), {verdict})


if __name__ == "__main__":
    unittest.main()
