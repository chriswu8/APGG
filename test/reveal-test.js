'use strict';

/* Exercises the give-up / reveal flow (v2 rules):
   - ONLY the guesser can give up (keeper give-up is rejected)
   - giving up moves the round to 'conceded' (not over); secret still hidden from guesser
   - ONLY the keeper can reveal, and ONLY after a give-up (reveal while active rejected,
     guesser reveal rejected)
   - revealing ends the round 'gaveup' and shows the secret to BOTH
   - a give-up counts as a played-but-unsolved guesser round, breaks the streak,
     and is excluded from fewestQuestions

   Run with the server up. */

const BASE = process.env.APGG_BASE || 'http://localhost:3100';
let pass = 0, fail = 0;
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log(`  ok  - ${name}`); }
  else { fail++; console.log(`  FAIL- ${name}${detail ? '  :: ' + detail : ''}`); }
};
async function api(method, path, body) {
  const res = await fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
const deepContains = (obj, needle) => {
  const n = needle.toLowerCase(); let f = false;
  JSON.stringify(obj, (k, v) => { if (typeof v === 'string' && v.toLowerCase().includes(n)) f = true; return v; });
  return f;
};

(async function run() {
  console.log(`\nAPGG give-up / reveal test -> ${BASE}\n`);
  const create = await api('POST', '/api/room/create', { name: 'Pat' });
  const code = create.data.code, pat = create.data.playerId;
  const sam = (await api('POST', '/api/room/join', { code, name: 'Sam' })).data.playerId;

  // Round 1: Pat keeps, Sam guesses one question and WINS -> Sam streak = 1, 1 question.
  await api('POST', '/api/round/new', { code, playerId: pat });
  await api('POST', '/api/round/secret', { code, playerId: pat, mode: 'animal', name: 'Lion' });
  await api('POST', '/api/round/question', { code, playerId: sam, text: 'Big cat?' });
  const win = await api('POST', '/api/round/guess', { code, playerId: sam, text: 'Lion' });
  check('round 1: Sam wins (1 question)', win.data.correct === true);

  // Round 2: swap -> Sam keeps, Pat guesses.
  await api('POST', '/api/round/new', { code, playerId: sam });
  await api('POST', '/api/round/secret', { code, playerId: sam, mode: 'plant', name: 'Apple' });

  // Keeper cannot reveal while the round is still active.
  const earlyReveal = await api('POST', '/api/round/reveal', { code, playerId: sam });
  check('keeper CANNOT reveal before a give-up', earlyReveal.status === 409, `status ${earlyReveal.status}`);
  // Keeper cannot give up.
  const keeperGiveup = await api('POST', '/api/round/giveup', { code, playerId: sam });
  check('keeper CANNOT give up (guesser-only)', keeperGiveup.status === 403, `status ${keeperGiveup.status}`);

  // Guesser gives up -> conceded.
  const conceded = await api('POST', '/api/round/giveup', { code, playerId: pat });
  check('guesser give-up -> conceded', conceded.data.view.round.status === 'conceded' && conceded.data.view.round.conceded === true);
  check('conceded round is NOT ended yet', conceded.data.view.round.ended === false);

  // During conceded: guesser still cannot see the secret; keeper can.
  const patConceded = await api('GET', `/api/room?code=${code}&playerId=${pat}`);
  check('guesser does NOT see secret while conceded', patConceded.data.view.round.secret === null && !deepContains(patConceded.data, 'Apple'));
  const samConceded = await api('GET', `/api/room?code=${code}&playerId=${sam}`);
  check('keeper still sees secret while conceded', samConceded.data.view.round.secret && samConceded.data.view.round.secret.name === 'Apple');

  // Guesser cannot reveal.
  const guesserReveal = await api('POST', '/api/round/reveal', { code, playerId: pat });
  check('guesser CANNOT reveal', guesserReveal.status === 403, `status ${guesserReveal.status}`);

  // Keeper reveals -> gaveup, both see the secret.
  const reveal = await api('POST', '/api/round/reveal', { code, playerId: sam });
  check('keeper reveal -> gaveup', reveal.data.view.round.status === 'gaveup');
  const patAfter = await api('GET', `/api/room?code=${code}&playerId=${pat}`);
  check('guesser sees secret after reveal (both)', patAfter.data.view.round.secret && patAfter.data.view.round.secret.name === 'Apple');

  // Round 3: swap -> Pat keeps, Sam guesses, Sam gives up, Pat reveals.
  await api('POST', '/api/round/new', { code, playerId: pat });
  await api('POST', '/api/round/secret', { code, playerId: pat, mode: 'animal', name: 'Octopus, common' });
  await api('POST', '/api/round/question', { code, playerId: sam, text: 'Lives in water?' });
  await api('POST', '/api/round/giveup', { code, playerId: sam });
  await api('POST', '/api/round/reveal', { code, playerId: pat });

  // Stats: Sam guessed in R1 (won) and R3 (gaveup); the give-up breaks the streak.
  const stats = (await api('GET', `/api/stats?code=${code}`)).data.stats;
  const samStats = stats.players.find((p) => p.id === sam);
  check('Sam played 2 guesser rounds', samStats.played === 2, JSON.stringify(samStats));
  check('Sam solved 1', samStats.solved === 1, JSON.stringify(samStats));
  check('give-up BROKE Sam current streak (0)', samStats.currentStreak === 0, `current=${samStats.currentStreak}`);
  check('Sam best streak preserved (1)', samStats.bestStreak === 1, `best=${samStats.bestStreak}`);
  check('fewestQuestions excludes the give-up (=1 from the win)', samStats.fewestQuestions === 1, `fewest=${samStats.fewestQuestions}`);
  const gaveups = stats.history.filter((h) => h.result === 'gaveup');
  check('history records 2 give-up rounds', gaveups.length === 2, `gaveups=${gaveups.length}`);

  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('harness error:', e); process.exit(2); });
