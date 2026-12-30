/**
 * RAG quality dataset: 45 questions over synthetic documents (no real customer data).
 * Used by tests/rag/rag_quality.test.js. Extends rag-eval.dataset.js, whose pages are so short
 * that a whole document fits in one chunk; here most pages fill a chunk of their own, and the
 * agreements and error codes share their wording, so only the exact name or code tells them apart.
 *
 * Question fields
 *   type       direct | identifier | followup | newtopic | multi | unanswerable
 *   evidence   [[file, phrase]]: every phrase must be in a retrieved chunk of that file
 *   answer     patterns that must ALL match a correct answer (none for unanswerable)
 *   history    earlier turns [question, answer] (followup, newtopic: a chat that changes subject)
 *   standalone the follow-up written out in full: shows what query rewriting could gain at most
 */
const base = require('./rag-eval.dataset');

const agreement = ([id, vendor, service, cap, notice, renewal, city]) =>
  `Vendor agreement ${id} between Northwind Holdings and ${vendor}. Scope: ${service}. `
  + 'Both parties agree to act in good faith, to keep all commercial information confidential and to appoint a named account manager. '
  + `The total liability of the supplier under this agreement is capped at ${cap} euros in any contract year. `
  + `Either party may terminate this agreement for convenience by giving ${notice} days of written notice. `
  + `The agreement renews automatically on ${renewal} unless notice has been given. `
  + 'Invoices are payable within thirty days of receipt, and disputed amounts must be raised in writing before the due date. '
  + `Any dispute that the account managers cannot settle is referred to arbitration in ${city}. `
  + 'Changes to this agreement are valid only when signed by an authorised representative of each party.';

const errorCode = ([code, title, cause, fix, owner]) =>
  `Error ${code}: ${title}. This error is written to the gateway log and shown to the operator on the status console. `
  + `Cause: ${cause}. Resolution: ${fix}. `
  + 'Before escalating, confirm that the gateway clock is correct, that the operator account is active and that no maintenance window is open. '
  + 'Record the time, the gateway name and the full log line in the incident ticket so that the next shift can follow the case. '
  + `If the error returns within one hour, escalate it to the ${owner} team. `
  + 'Do not restart the gateway more than twice in one shift, because each restart clears the diagnostic buffer.';

const travel = (country, hotel, meal, days, approver) =>
  `Travel policy for employees based in ${country}. This policy applies to all business trips booked after the first of January. `
  + `The maximum hotel rate is ${hotel} euros per night, including taxes. `
  + `The daily meal allowance is ${meal} euros and does not need receipts. `
  + `Expense claims must be submitted within ${days} days after the trip ends. `
  + `Trips longer than ten days need the approval of the ${approver}. `
  + 'Economy class is the standard for flights, and rail is preferred for journeys shorter than four hours. '
  + 'Personal extensions of a business trip are allowed when they add no cost for the company.';

const quality = [
  {
    file: 'vendor-agreements.pdf',
    pages: [
      ['VA-2041', 'Brightline Logistics', 'road freight and warehousing', '250,000', 'sixty', 'the first of March', 'Rotterdam'],
      ['VA-2042', 'Corvane Systems', 'managed network monitoring', '400,000', 'ninety', 'the first of June', 'Vienna'],
      ['VA-2043', 'Delmont Catering', 'staff restaurant and event catering', '75,000', 'thirty', 'the first of September', 'Lyon'],
      ['VA-2044', 'Estrel Cloud', 'virtual server hosting', '900,000', 'one hundred and twenty', 'the first of January', 'Dublin'],
      ['VA-2045', 'Fennick Security', 'building access control and guards', '320,000', 'forty-five', 'the first of April', 'Zurich'],
      ['VA-2046', 'Galdera Print', 'office printing and document disposal', '60,000', 'fifteen', 'the first of July', 'Turin'],
      ['VA-2047', 'Halvorsen Energy', 'electricity supply for all sites', '1,500,000', 'one hundred and eighty', 'the first of October', 'Oslo'],
      ['VA-2048', 'Ironbridge Legal', 'external legal counsel', '500,000', 'twenty', 'the first of May', 'London'],
    ].map(agreement),
  },
  {
    file: 'gateway-error-codes.pdf',
    pages: [
      ['GX-4011', 'handshake rejected', 'the peer certificate has expired', 'install a renewed certificate and reload the listener', 'platform'],
      ['GX-4012', 'handshake timed out', 'the peer did not answer within eight seconds', 'check the firewall rule for port 8443', 'network'],
      ['GX-4017', 'message refused', 'the payload is larger than six megabytes', 'split the batch or raise the route limit', 'integration'],
      ['GX-4021', 'queue saturated', 'the consumer group has stopped reading', 'restart the consumer group and watch the lag', 'messaging'],
      ['GX-4022', 'queue missing', 'the queue was deleted or never declared', 'run the topology job again', 'messaging'],
      ['GX-4071', 'schema mismatch', 'the producer uses a retired schema version', 'upgrade the producer to schema version nine', 'data contracts'],
    ].map(errorCode),
  },
  {
    file: 'travel-policy-germany.pdf',
    pages: [travel('Germany', '140', '28', 'twenty-one', 'regional director')],
  },
  {
    file: 'travel-policy-japan.pdf',
    pages: [travel('Japan', '190', '45', 'fourteen', 'country manager')],
  },
  {
    file: 'helios-project-report.pdf',
    pages: [
      'Helios project report, summary. The Helios project replaces the billing platform that has been in use since 2011. The steering group meets every second Tuesday and is chaired by Marta Lindqvist. '
      + 'The project has three phases: data clean-up, parallel running and final cut-over. The first phase ended two weeks early because the customer records were in better condition than expected. '
      + 'The second phase is under way in four countries, and early feedback from the finance teams is positive. The main benefit for customers is a single monthly statement for all services. '
      + 'The team has twenty-six members, of whom nine are contractors. The report is updated at the end of each month and shared with all department heads.',
      'Helios project report, risks. The largest risk is the dependency on the tax calculation service, which is maintained by an outside supplier. If that service is late, the final cut-over moves from November to February. '
      + 'The second risk is staff turnover in the testing team, where two people left during the summer. As a countermeasure, the project trained four backup testers. '
      + 'The third risk is the quality of old address data in the Portuguese records. A cleaning script corrects most cases, and the rest are fixed by hand. '
      + 'No risk is currently rated critical. The steering group reviews the risk list at every meeting and records its decisions in the project log.',
      'Helios project report, finances. The project had spent 2.7 million euros by the end of the third quarter, which is slightly below plan. The approved ceiling is 3.9 million euros. '
      + 'The largest cost item is software licences, followed by contractor fees and training. Savings are expected from switching off the old mainframe, which costs 48,000 euros per month to run. '
      + 'The finance department estimates that the investment pays for itself within thirty months. Any spending above the ceiling needs a new decision by the management board. '
      + 'Training costs will rise in the next quarter because the service desk moves to the new system.',
    ],
  },
  {
    file: 'facilities-guide.pdf',
    pages: [
      'Facilities guide, buildings. The reception desk is staffed from seven in the morning until eight in the evening on working days. Visitors must be registered one day in advance and wear a yellow badge. '
      + 'Employees who lose their access card report it to the security office, which blocks the card and issues a replacement for a fee of twelve euros. '
      + 'Bicycles can be stored in the basement, where there are showers and lockers. Meeting rooms are booked through the calendar, and rooms that stay empty for fifteen minutes are released again. '
      + 'The building is closed on public holidays, but the garage stays open for card holders. Lost property is kept at the reception desk for three months.',
      'Facilities guide, emergencies. When the alarm sounds, leave the building by the nearest staircase and do not use the lifts. The assembly point is the car park behind the north entrance. '
      + 'Each floor has two wardens, who wear orange vests and check that all rooms are empty. First aid kits are next to the kitchens, and a defibrillator is mounted beside the reception desk. '
      + 'Evacuation drills take place twice a year without notice. After a drill or a real alarm, wait for the all-clear from the wardens before going back inside. '
      + 'Report blocked escape routes and damaged extinguishers to the facilities team on the same day.',
    ],
  },
];

const VA = 'vendor-agreements.pdf';
const GX = 'gateway-error-codes.pdf';
const DE = 'travel-policy-germany.pdf';
const JP = 'travel-policy-japan.pdf';
const HE = 'helios-project-report.pdf';
const FA = 'facilities-guide.pdf';

// The 12 questions of rag-eval.dataset.js, with the pattern a correct answer must contain
const BASE_ANSWERS = [/Priya Raman/i, /twenty[- ]four|\b24\b/i, /first week/i, /three|\b3\b/i, /ninety|\b90\b/i, /one hundred (and )?eighty|\b180\b/i,
  /five|\b5\b/i, /six months|\b6 months/i, /4\.2/, /Pune/i, /second quarter|Q2/i, /data engineering/i];

const questions = [
  ...base.questions.map((b, i) => ({ type: 'direct', q: b.q, evidence: [[b.file, b.expect]], answer: [BASE_ANSWERS[i]] })),

  // Everyday wording that differs from the document's
  { type: 'direct', q: 'I lost my door pass, what does a new one cost?', evidence: [[FA, 'fee of twelve euros']], answer: [/twelve|\b12\b/i] },
  { type: 'direct', q: 'Where do we gather when there is a fire alarm?', evidence: [[FA, 'car park behind the north entrance']], answer: [/car park/i] },
  { type: 'direct', q: 'Who leads the committee overseeing the billing replacement?', evidence: [[HE, 'chaired by Marta Lindqvist']], answer: [/Lindqvist/i] },
  { type: 'direct', q: 'How much does keeping the old mainframe running cost each month?', evidence: [[HE, '48,000 euros per month']], answer: [/48[,.\s]?000/] },

  // Only the exact name or code separates the right passage from its neighbours
  { type: 'identifier', q: 'What is the liability cap in VA-2045?', evidence: [[VA, 'capped at 320,000']], answer: [/320[,.\s]?000/] },
  { type: 'identifier', q: 'How much notice is needed to terminate VA-2042?', evidence: [[VA, 'giving ninety days']], answer: [/ninety|\b90\b/i] },
  { type: 'identifier', q: 'Where does arbitration take place under agreement VA-2047?', evidence: [[VA, 'arbitration in Oslo']], answer: [/Oslo/i] },
  { type: 'identifier', q: 'When does the Galdera Print agreement renew?', evidence: [[VA, 'on the first of July']], answer: [/July/i] },
  { type: 'identifier', q: 'How do I fix GX-4017?', evidence: [[GX, 'split the batch']], answer: [/split|route limit/i] },
  { type: 'identifier', q: 'What causes error GX-4071?', evidence: [[GX, 'retired schema version']], answer: [/retired|schema/i] },
  { type: 'identifier', q: 'Which team handles GX-4012 if it keeps coming back?', evidence: [[GX, 'escalate it to the network team']], answer: [/network/i] },

  { type: 'followup', history: [['What is the Helios project?', 'Helios replaces the billing platform that has been in use since 2011.']],
    q: 'How much has it spent so far?', standalone: 'How much has the Helios project spent so far?', evidence: [[HE, 'spent 2.7 million euros']], answer: [/2\.7/] },
  { type: 'followup', history: [['What is the hotel limit for staff in Japan?', 'The maximum hotel rate is 190 euros per night, including taxes.']],
    q: 'And for Germany?', standalone: 'What is the hotel limit for staff in Germany?', evidence: [[DE, 'hotel rate is 140 euros']], answer: [/140/] },
  { type: 'followup', history: [['What does agreement VA-2044 cover?', 'VA-2044 covers virtual server hosting by Estrel Cloud.']],
    q: 'What is the notice period?', standalone: 'What is the notice period of agreement VA-2044 with Estrel Cloud?', evidence: [[VA, 'giving one hundred and twenty days']], answer: [/one hundred (and )?twenty|\b120\b/i] },
  { type: 'followup', history: [['What does error GX-4021 mean?', 'GX-4021 means the queue is saturated because the consumer group has stopped reading.']],
    q: 'Who should I escalate it to?', standalone: 'Which team should error GX-4021 be escalated to?', evidence: [[GX, 'consumer group has stopped reading']], answer: [/messaging/i] },
  { type: 'followup', history: [['What is the biggest risk in the Helios project?', 'The dependency on the tax calculation service, which an outside supplier maintains.']],
    q: 'What happens if that is late?', standalone: 'What happens to Helios if the tax calculation service is late?', evidence: [[HE, 'moves from November to February']], answer: [/February/i] },
  { type: 'followup', history: [['Who supplies electricity to our sites?', 'Halvorsen Energy, under agreement VA-2047.'], ['How do we end that agreement?', 'By giving one hundred and eighty days of written notice.']],
    q: 'What is their liability limited to?', standalone: 'What is the liability of Halvorsen Energy limited to?', evidence: [[VA, 'capped at 1,500,000']], answer: [/1[,.\s]?500[,.\s]?000|1\.5 million/i] },

  // The chat moves to another subject: earlier names must not leak into the question
  { type: 'newtopic', history: [['What is the notice period of VA-2044?', 'One hundred and twenty days of written notice.']],
    q: 'What causes error GX-4071?', evidence: [[GX, 'retired schema version']], answer: [/retired|schema/i] },
  { type: 'newtopic', history: [['What is the hotel limit for staff in Japan?', 'The maximum hotel rate is 190 euros per night, including taxes.']],
    q: 'Where is the assembly point?', evidence: [[FA, 'car park behind the north entrance']], answer: [/car park/i] },
  { type: 'newtopic', history: [['Who chairs the Helios steering group?', 'Marta Lindqvist.']],
    q: 'What is the approved budget for the Kestrel project?', evidence: [['eval-projects.pdf', '4.2 million dollars']], answer: [/4\.2/] },

  { type: 'multi', q: 'Compare the daily meal allowance in Germany and Japan.', evidence: [[DE, 'meal allowance is 28'], [JP, 'meal allowance is 45']], answer: [/\b28\b/, /\b45\b/] },
  { type: 'multi', q: 'What are the notice periods for Delmont Catering and Ironbridge Legal?', evidence: [[VA, 'giving thirty days'], [VA, 'giving twenty days']], answer: [/thirty|\b30\b/i, /twenty|\b20\b/i] },
  { type: 'multi', q: 'What are the approved budgets of the Kestrel project and the Helios project?', evidence: [['eval-projects.pdf', '4.2 million dollars'], [HE, 'ceiling is 3.9 million']], answer: [/4\.2/, /3\.9/] },
  { type: 'multi', q: 'What is the difference between errors GX-4021 and GX-4022?', evidence: [[GX, 'consumer group has stopped reading'], [GX, 'deleted or never declared']], answer: [/consumer|saturated/i, /deleted|declared|missing/i] },

  // On topic, but the documents do not say
  { type: 'unanswerable', q: 'What is the liability cap in VA-2051?' },
  { type: 'unanswerable', q: 'What does error GX-4099 mean?' },
  { type: 'unanswerable', q: 'What is the daily meal allowance for employees in Brazil?' },
  { type: 'unanswerable', q: 'How many days of parental leave do employees get?' },
  { type: 'unanswerable', q: 'What is the phone number of the reception desk?' },
  { type: 'unanswerable', q: 'What is the boiling point of ethanol?' },
  { type: 'unanswerable', q: 'What is the salary of Marta Lindqvist?' },
  { type: 'unanswerable', history: [['What is the hotel limit for staff in Germany?', 'The maximum hotel rate is 140 euros per night, including taxes.']], q: 'And for Brazil?' },
  { type: 'unanswerable', history: [['What does agreement VA-2044 cover?', 'VA-2044 covers virtual server hosting by Estrel Cloud.']], q: 'Who signed it?' },
];

module.exports = { documents: [...base.documents, ...quality], questions };
