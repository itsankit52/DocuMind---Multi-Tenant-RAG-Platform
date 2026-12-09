/**
 * Phase 3.5 — repeatable RAG retrieval evaluation dataset.
 * Three synthetic documents (one fact per page, with distractor pages that share vocabulary) and
 * questions whose ground truth is the page holding the answer. Used by tests/rag/rag_eval.test.js
 * offline (fake Cloudflare: hashed bag-of-words embeddings — a lexical proxy) and, unchanged, with
 * CLOUDFLARE_LIVE_TESTS=1 against the real embedding model.
 * No real customer data.
 */
const documents = [
  {
    file: 'eval-handbook.pdf',
    pages: [
      'Employee handbook. The incident response lead is Priya Raman, reachable through the on-call rotation.',
      'Employee handbook. Annual leave is twenty-four working days per calendar year for full-time staff.',
      'Employee handbook. The quarterly review meeting takes place in the first week of every quarter.',
      'Employee handbook. Remote work is allowed up to three days per week with manager approval.',
    ],
  },
  {
    file: 'eval-policies.pdf',
    pages: [
      'Security policy. The backup retention period is ninety days for production databases.',
      'Security policy. Passwords must be rotated every one hundred and eighty days for service accounts.',
      'Security policy. Laptops must use full-disk encryption and lock after five minutes of inactivity.',
      'Security policy. Access reviews for administrator roles happen every six months.',
    ],
  },
  {
    file: 'eval-projects.pdf',
    pages: [
      'Project register. The approved budget for the Kestrel project is 4.2 million dollars.',
      'Project register. The Orion data center is located in the city of Pune.',
      'Project register. The Falcon migration is scheduled to finish in the second quarter.',
      'Project register. The Heron analytics platform is owned by the data engineering team.',
    ],
  },
];

/** expect: a phrase that only the ground-truth page contains. */
const questions = [
  { q: 'Who is the incident response lead?', file: 'eval-handbook.pdf', expect: 'Priya Raman' },
  { q: 'How many days of annual leave do full-time staff get?', file: 'eval-handbook.pdf', expect: 'twenty-four working days' },
  { q: 'When does the quarterly review meeting take place?', file: 'eval-handbook.pdf', expect: 'first week of every quarter' },
  { q: 'How many days per week is remote work allowed?', file: 'eval-handbook.pdf', expect: 'three days per week' },
  { q: 'What is the backup retention period?', file: 'eval-policies.pdf', expect: 'ninety days' },
  { q: 'How often must service account passwords be rotated?', file: 'eval-policies.pdf', expect: 'one hundred and eighty days' },
  { q: 'After how many minutes must laptops lock?', file: 'eval-policies.pdf', expect: 'five minutes of inactivity' },
  { q: 'How often are administrator access reviews done?', file: 'eval-policies.pdf', expect: 'every six months' },
  { q: 'What is the approved budget for the Kestrel project?', file: 'eval-projects.pdf', expect: '4.2 million dollars' },
  { q: 'In which city is the Orion data center located?', file: 'eval-projects.pdf', expect: 'city of Pune' },
  { q: 'When is the Falcon migration scheduled to finish?', file: 'eval-projects.pdf', expect: 'second quarter' },
  { q: 'Which team owns the Heron analytics platform?', file: 'eval-projects.pdf', expect: 'data engineering team' },
];

module.exports = { documents, questions };
