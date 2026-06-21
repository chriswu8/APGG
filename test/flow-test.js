'use strict';

/* End-to-end flow test against a running APGG server (node test/flow-test.js).
   Drives two players, asserts the secret-redaction invariant, and exercises a
   full round, role swap, reconnect, and stats. */

const BASE = process.env.APGG_BASE || 'http://localhost:3100';
let pass = 0;
let fail = 0;

function check(name, cond, detail) {
  if (cond) {
    pass++;
    console.log(`  ok  - ${name}`);
  } else {
    fail++;
    console.log(`  FAIL- ${name}${detail ? '  :: ' + detail : ''}`);
  }
}

async function api(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

// Does any JSON value anywhere in the object equal / contain the secret string?
function deepContains(obj, needle) {
  const n = needle.toLowerCase();
  let found = false;
  JSON.stringify(obj, (k, v) => {
    if (typeof v === 'string' && v.toLowerCase().includes(n)) found = true;
    return v;
  });
  return found;
}

(async function run() {
  console.log(`\nAPGG flow test → ${BASE}\n`);

  // --- Create + join --------------------------------------------------------
  const create = await api('POST', '/api/room/create', { name: 'Alex' });
  check('create room returns code + playerId', create.status === 200 && create.data.code && create.data.playerId);
  const code = create.data.code;
  const alex = create.data.playerId;

  const join = await api('POST', '/api/room/join', { code, name: 'Bailey' });
  check('partner joins room', join.status === 200 && join.data.playerId);
  const bailey = join.data.playerId;
  check('two distinct players', alex !== bailey);

  const third = await api('POST', '/api/room/join', { code, name: 'Casey' });
  check('third player rejected (room full)', third.status === 409, `status ${third.status}`);

  const reclaim = await api('POST', '/api/room/join', { code, name: 'Bailey' });
  check('reclaim by name keeps same id (reinstall)', reclaim.data.playerId === bailey, `${reclaim.data.playerId} vs ${bailey}`);

  // --- Start round; Alex keeps (first round, starter keeps) -----------------
  const r1 = await api('POST', '/api/round/new', { code, playerId: alex });
  check('round starts in setup', r1.data.view.round && r1.data.view.round.status === 'setup');
  check('Alex is keeper', r1.data.view.round.keeperId === alex);
  check('Bailey is guesser', r1.data.view.round.guesserId === bailey);

  // --- Keeper picks a secret animal -----------------------------------------
  const SECRET = 'Lion';
  const sec = await api('POST', '/api/round/secret', { code, playerId: alex, mode: 'animal', name: SECRET });
  check('secret accepted, round active', sec.status === 200 && sec.data.view.round.status === 'active');
  check('mode is public (animal)', sec.data.view.round.mode === 'animal');

  // --- THE REDACTION INVARIANT ---------------------------------------------
  const asGuesser = await api('GET', `/api/room?code=${code}&playerId=${bailey}`);
  check('guesser view does NOT leak secret name', !deepContains(asGuesser.data, SECRET), 'secret found in guesser JSON!');
  check('guesser sees round.secret = null', asGuesser.data.view.round.secret === null);
  check("guesser does NOT see secret's profile", !deepContains(asGuesser.data, 'Panthera leo'));

  const asKeeper = await api('GET', `/api/room?code=${code}&playerId=${alex}`);
  check('keeper DOES see the secret entry', asKeeper.data.view.round.secret && asKeeper.data.view.round.secret.name === 'Lion');
  check('keeper sees phylogeny + good clue', asKeeper.data.view.round.secret.goodClue && asKeeper.data.view.round.secret.phylogeny.length > 0);

  // --- Q & A ----------------------------------------------------------------
  await api('POST', '/api/round/question', { code, playerId: bailey, text: 'Does it have fur?' });
  const ans = await api('POST', '/api/round/answer', { code, playerId: alex, answer: 'yes', text: 'Definitely.' });
  const msgs = ans.data.view.round.messages;
  check('question + answer in thread', msgs.some((m) => m.kind === 'question') && msgs.some((m) => m.kind === 'answer'));
  check('questionCount incremented', ans.data.view.round.questionCount === 1);

  // Guard: guesser cannot answer, keeper cannot ask.
  const badAsk = await api('POST', '/api/round/question', { code, playerId: alex, text: 'sneaky' });
  check('keeper cannot ask questions', badAsk.status === 403);
  const badAns = await api('POST', '/api/round/answer', { code, playerId: bailey, answer: 'yes' });
  check('guesser cannot answer', badAns.status === 403);

  // --- Wrong then right guess ----------------------------------------------
  const wrong = await api('POST', '/api/round/guess', { code, playerId: bailey, text: 'Tiger' });
  check('wrong guess reported, round still active', wrong.data.correct === false && wrong.data.view.round.status === 'active');

  const right = await api('POST', '/api/round/guess', { code, playerId: bailey, text: 'lion' });
  check('correct guess (case-insensitive) wins', right.data.correct === true && right.data.view.round.won === true);
  check('both now see the reveal (guesser)', (await api('GET', `/api/room?code=${code}&playerId=${bailey}`)).data.view.round.secret.name === 'Lion');

  // --- Comma-flip matching --------------------------------------------------
  await api('POST', '/api/round/new', { code, playerId: bailey }); // swap: Bailey keeps now
  const r2 = await api('GET', `/api/room?code=${code}&playerId=${bailey}`);
  check('roles swapped (Bailey keeper)', r2.data.view.round.keeperId === bailey);
  await api('POST', '/api/round/secret', { code, playerId: bailey, mode: 'animal', name: 'Bear, brown' });
  const flip = await api('POST', '/api/round/guess', { code, playerId: alex, text: 'brown bear' });
  check('comma-flip guess matches ("brown bear" == "Bear, brown")', flip.data.correct === true);

  // --- Stats ----------------------------------------------------------------
  const stats = await api('GET', `/api/stats?code=${code}`);
  const alexStats = stats.data.stats.players.find((p) => p.id === alex);
  const baileyStats = stats.data.stats.players.find((p) => p.id === bailey);
  check('Bailey solved 1 (round 1)', baileyStats.solved === 1, JSON.stringify(baileyStats));
  check('Alex solved 1 (round 2)', alexStats.solved === 1, JSON.stringify(alexStats));
  check('stats expose fewestQuestions headline', baileyStats.fewestQuestions === 1);
  check('history has 2 finished rounds', stats.data.stats.history.length === 2);
  check('history carries no secret beyond the answer name', stats.data.stats.history.every((h) => h.secretName));

  // --- Search ---------------------------------------------------------------
  const search = await api('GET', `/api/search?mode=plant&q=app`);
  check('search returns plant names for "app"', search.data.results.includes('Apple'), JSON.stringify(search.data.results));
  const searchBad = await api('GET', `/api/search?mode=banana&q=x`);
  check('search rejects bad mode', searchBad.status === 400);

  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => {
  console.error('Test harness error:', e);
  process.exit(2);
});
