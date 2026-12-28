/** "No call for N days": the same as "after N days" (28 December). The second half was written after the reader. */
export const DAYS_OFF: ReadonlyArray<[string, number]> = [
  ["please don't call me for the next three days", 3], ['dont call for 3 days', 3], ['not free for the next 3 days', 3], ['agle 2-3 din call mat karna', 3], ['3 din tak free nahi hoon', 3], ['agle teen din free nahi hu', 3],
  ['I am travelling for the next 2 days', 2], ['Busy for 2 days', 2], ['No calls for the next 2 days please', 2], ["I can't talk for 2 days", 2], ['Sorry, I am out of station for 3 days', 3], ['Please do not call me for 2 to 3 days', 3],
  ['For the next 3 days I am not available', 3], ['अगले 3 दिन कॉल मत करना', 3], ['3 दिन तक फ्री नहीं हूँ', 3], ['agle do teen din busy hoon', 3], ["Hi, I am travelling. Please don't call me for the next 3 days.", 3], ['I have exams for the next 5 days', 5], ["Don't call me for 5 days", 5],
  ['2 din tak phone mat karna', 2], ['I am on leave for 2 days', 2], ['main 3 din ke liye bahar hoon', 3], ['next 2 days not possible to talk', 2], ["I won't be available for the next two days", 2], ['Not able to take calls for the next 3 days', 3],
  ['Kindly do not call for the next 2 days as I am travelling', 2], ['Can not take calls for next 3 days', 3], ['I am in my village for 3 days, no network', 3], ['agle 2 din mat call karo', 2], ['2 din ke liye bahar ja raha hoon', 2], ['Exam hai agle 3 din', 3],
  ['Not available for 2 days', 2], ['main agle 4 din available nahi rahunga', 4], ['pls dont ring me for 2 days', 2], ['Hello mam, I will be busy for next 3 days', 3], ['I will not be free for two days', 2], ['next 3 days busy', 3], ['3 दिन तक कॉल मत करो', 3],
  ['Abhi 2 din tak baat nahi ho payegi', 2], ['My phone will be off for 2 days', 2], ['I am sick, please dont call me for 3 days', 3], ['Travelling for 1 day', 1], ['Unavailable for the next 2 days', 2], ['do din baat nahi kar sakta', 2], ["Can't talk for the next couple of days", 2],
  ["Don't call me for the next 3 days, I'm in hospital", 3], ['Mai 3 din busy hu, uske baad call karna', 3], ['Bhai 2 din call mat karo please', 2], ['do not call me for the next two days as I have exams', 2], ['Dont call me for 7 days', 7], ['not available for the next 4 days', 4],
  // the last review of 28 December: "no" as their answer, "not possible" of somebody who is away
  ['No, on leave for 2 days', 2], ['No, in hospital for 3 days', 3], ['not possible for the next 2 days, I am travelling', 2], ['Not possible for 3 days, I am in hospital', 3],
  ['possible nahi hai, 3 din tak bahar hoon', 3], ['dont call for 3 days, I am not in station', 3], ['I am on leave for 2 days, we can talk after that', 2],
];
/** Not that: the job, the past, a STOP without an end, somebody free. */
export const NOT_DAYS_OFF: readonly string[] = [
  'the training is for 3 days', 'is the interview for 3 days?', 'I worked there for 3 days', "don't call me again", "don't call me for this job", 'stop calling me for 3 days', 'never call me, not even in 3 days', "I don't want to work for 3 days without pay", 'I am free for 3 days',
  'I am free for the next 3 days', 'You called me 3 days ago, dont call', "Don't call me. The training is for 3 days", 'Do I work 6 days?', '3 din ki training hai', 'is it 5 days working?', "don't message me for 3 days", 'I did not get a call for 3 days', 'No call came for 3 days', 'Nobody called for 3 days',
  'I was busy for 3 days', 'Mujhe 3 din se call nahi aaya', "I don't work for 2 days in a week", 'not interested for the next 3 days', "I have not been able to talk for 3 days", 'I waited for 3 days, no call', "why didn't you call for 3 days", '3 din se busy hoon',
  'I can join after 3 days', 'Leave for 3 days is possible?', 'I am unwell for 3 days now', "please don't call before 3 days notice",
  'I worked nights for 3 days', 'The trial is for 2 days', 'You did not call for 2 days', 'I am available for 3 days', "Don't call me, I took another job 2 days back", 'It takes 3 days to reach', 'dont call me ever', 'I took leave for 2 days last month', 'I have 3 days left in my job', 'Do not contact me for the next 3 days or ever',
  'No reply for 3 days', '2 din pehle call aaya tha', 'I was travelling for 3 days', 'mera phone 3 din se band hai', 'I am not interested, dont call for 3 days', 'stop', 'Dont call me about jobs of 6 days', 'main 3 din kaam nahi karunga', 'No leave for 3 days', 'I cannot work for 6 days',
  // the opposite, or not certain
  'I am not available to work for 3 days', 'I cannot attend training for 3 days', 'I can not come to office for 3 days', 'I am not available for 3 days training', 'Not possible for 6 days', 'I will not be available for 6 days working',
  'I am not able to work for 6 days in office', 'is it possible to take leave for 3 days', 'leave for 2 days', 'exam for 3 days', '2 days exam', 'travel for 2 days',
  'I am free for 2 days, not after that', 'I am not free, I am in training for 3 days', "don't call me ever, not in 3 days", 'do not call me for 3 days, or again', 'dont call me for 3 days please stop', 'not for 3 days',
  'I do not want a call for 3 days work', 'I want a call, not for 3 days', 'I will be available for the next 2 days', 'call me in the next 2 days', 'call me for the next 2 days', 'please call me within 2 days, not busy',
  'not a holiday for 3 days', 'no holiday for 6 days', 'no leave for the first 3 days', 'I am not in the city for 3 days job', '2 days a week I cannot travel', 'I can travel for 2 days',
  'Do you call for 3 days?', 'I am off for 2 days a week', 'I will take call for 3 days', 'I will be not busy for the next 2 days', 'I am never busy for the next 2 days', 'I do not have a holiday for 3 days',
  'not on leave for 3 days', 'I am not busy for the next 3 days', 'I have no exams for the next 3 days', 'please call, I am not away for 3 days', '3 din tak call nahi aaya', '3 din call nahi aaya',
  '3 din nahi kar sakta kaam', '2 din call nahi kiya aapne', 'main 2 din call pe nahi tha', 'You can call, busy for 2 days is over', 'do not call me I will call you in 3 days',
];
