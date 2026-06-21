'use strict';

/* Verifies turn-notifications end to end against a throwaway server started with
   APGG_PRESENCE_MS=0 (so presence-gating never suppresses a notification):
   - setup mints a private per-player ntfy topic; a player's own topic shows in
     view.you but the PARTNER's topic is never exposed
   - a game event publishes to the right player's topic (confirmed by polling ntfy)
   - the guesser's "secret is set" notification NEVER contains the secret name
   - /test publishes; /disable turns it off

   Requires outbound access to ntfy.sh. Run via: node test/notify-test.js
   (expects the server on APGG_BASE, default http://localhost:3199). */

const BASE = process.env.APGG_BASE || 'http://localhost:3199';
const NTFY = 'https://ntfy.sh';
let pass = 0, fail = 0;
const check = (name, cond, detail) => {
  if (cond) { pass++; console.log(`  ok  - ${name}`); }
  else { fail++; console.log(`  FAIL- ${name}${detail ? '  :: ' + detail : ''}`); }
};
async function api(method, path, body) {
  const res = await fetch(BASE + path, { method, headers: { 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
  return { status: res.status, data: await res.json().catch(() => ({})) };
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// Pull recent messages for a topic as an array of {title,message,tags}.
async function pollTopic(topic) {
  const res = await fetch(`${NTFY}/${encodeURIComponent(topic)}/json?poll=1&since=5m`);
  const text = await res.text();
  return text.split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l); } catch (_) { return {}; } })
    .filter((m) => m.event === 'message');
}
const bodies = (msgs) => msgs.map((m) => m.message || '').join(' || ');

(async function run() {
  console.log(`\nAPGG notifications test -> ${BASE} (ntfy: ${NTFY})\n`);

  const create = await api('POST', '/api/room/create', { name: 'Pat' });
  const code = create.data.code, pat = create.data.playerId;
  const sam = (await api('POST', '/api/room/join', { code, name: 'Sam' })).data.playerId;

  // --- Setup mints topics ----------------------------------------------------
  const setupPat = await api('POST', '/api/notify/setup', { code, playerId: pat });
  const setupSam = await api('POST', '/api/notify/setup', { code, playerId: sam });
  const topicPat = setupPat.data.topic, topicSam = setupSam.data.topic;
  check('setup returns a topic for each player', !!topicPat && !!topicSam && topicPat !== topicSam, `${topicPat} / ${topicSam}`);
  check('topics are app-namespaced + random', /^apgg-[0-9a-f]{24}$/.test(topicPat), topicPat);
  check('setup reports enabled', setupPat.data.enabled === true);

  // --- view.you exposes own settings; partner topic is NOT leaked ------------
  const asSam = await api('GET', `/api/room?code=${code}&playerId=${sam}`);
  check('view.you shows my notifyOn', asSam.data.view.you.notifyOn === true);
  check('view.you shows my own topic', asSam.data.view.you.ntfyTopic === topicSam);
  check("partner's topic is NOT in my room view", !JSON.stringify(asSam.data).includes(topicPat), 'partner topic leaked!');

  // --- Round: Pat keeps (Lion), Sam guesses ----------------------------------
  await api('POST', '/api/round/new', { code, playerId: pat });
  await api('POST', '/api/round/secret', { code, playerId: pat, mode: 'animal', name: 'Lion' }); // -> notifies Sam
  await api('POST', '/api/round/question', { code, playerId: sam, text: 'Does it breathe air?' }); // -> notifies Pat

  await sleep(3000); // let the fire-and-forget ntfy publishes land

  const patMsgs = await pollTopic(topicPat);
  const samMsgs = await pollTopic(topicSam);

  check('KEEPER got the question notification', /breathe air/i.test(bodies(patMsgs)), bodies(patMsgs));
  check('GUESSER got a "secret is set" notification', /picked an animal/i.test(bodies(samMsgs)), bodies(samMsgs));
  check('GUESSER notification does NOT leak the secret ("Lion")', !/lion/i.test(bodies(samMsgs)), bodies(samMsgs));

  // --- Correct guess notifies the keeper -------------------------------------
  await api('POST', '/api/round/guess', { code, playerId: sam, text: 'Lion' });
  await sleep(3000);
  const patMsgs2 = await pollTopic(topicPat);
  check('keeper notified of the win', /guessed it/i.test(bodies(patMsgs2)));

  // --- Test + disable --------------------------------------------------------
  await api('POST', '/api/notify/test', { code, playerId: sam });
  await sleep(2500);
  check('test notification delivered', /working/i.test(bodies(await pollTopic(topicSam))));

  const off = await api('POST', '/api/notify/disable', { code, playerId: sam });
  check('disable turns notifications off', off.data.enabled === false);
  const testAfterOff = await api('POST', '/api/notify/test', { code, playerId: pat }); // pat still on -> ok
  check('test still works for an enabled player', testAfterOff.status === 200);

  console.log(`\n${pass} passed, ${fail} failed\n`);
  process.exit(fail ? 1 : 0);
})().catch((e) => { console.error('harness error:', e); process.exit(2); });
