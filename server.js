'use strict';

/**
 * APGG — Animal & Plant Guessing Game server.
 *
 * A private, chat-based "20 questions" game for two players (a couple). One
 * player is the KEEPER (picks a secret animal/plant from the catalog), the other
 * is the GUESSER (asks free-text yes/no questions and makes a final guess).
 * Roles swap each round.
 *
 * Mirrors the Wurdle architecture:
 *  - Zero npm dependencies (built-in modules only). Server-AUTHORITATIVE game
 *    state and logic. JSON over /api/*. Static files served with no-store.
 *  - All state persists to data/state.json (no DB, no accounts — players are
 *    just named slots inside a room identified by a short join code).
 *  - Live co-op via ~2s client polling of /api/room; a `rev` counter on each
 *    room lets the client cheaply detect changes.
 *
 * SECRET-REDACTION INVARIANT (the crux of the game):
 *  The secret name + its full catalog entry live ONLY in `round.secret` on the
 *  server. Every response to a client is built by `viewFor(room, viewerId)`,
 *  which splices the secret in ONLY when the viewer is the keeper (mid-round)
 *  or the round has ended (both players then see the reveal). No other code path
 *  serializes `round.secret`, so a new endpoint cannot accidentally leak it.
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');

const { loadCatalog } = require('./lib/catalog');

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

const PORT = process.env.PORT || 3100;
const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const DATA_DIR = path.join(ROOT, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

const ANIMAL_FILE = path.join(ROOT, 'AnimalGuessingCatalog.txt');
const PLANT_FILE = path.join(ROOT, 'PlantGuessingCatalog.txt');

// The keeper's quick-tap answer set (front-end renders the labels).
const ANSWER_CODES = new Set(['yes', 'no', 'sort_of', 'not_sure', 'idk']);

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no easily-confused 0/O/1/I
const CODE_LENGTH = 4;
const MAX_NAME = 24;

// Turn notifications via ntfy (https://ntfy.sh) — a free pub/sub push service.
// Each player gets a private, unguessable topic they subscribe to in the ntfy
// app; the server POSTs to the OTHER player's topic when it's their turn. No npm
// deps (built-in https), no accounts. Host overridable for self-hosting.
const NTFY_HOST = process.env.NTFY_HOST || 'ntfy.sh';
// If a player has polled/acted within this window they're "present" — they'll see
// the change live, so we skip buzzing them. Set APGG_PRESENCE_MS=0 to always notify.
const PRESENCE_WINDOW_MS = Number(process.env.APGG_PRESENCE_MS ?? 25000);
// Server-side copy of the answer labels, for notification text only.
const ANSWER_LABEL = { yes: 'Yes', no: 'No', sort_of: 'Sort of', not_sure: 'Not sure', idk: "I don't know" };

// ---------------------------------------------------------------------------
// Catalogs (parsed once on startup; the keeper-only data lives here server-side)
// ---------------------------------------------------------------------------

const CATALOGS = {};
for (const [mode, file] of [['animal', ANIMAL_FILE], ['plant', PLANT_FILE]]) {
  const { entries, byName } = loadCatalog(file);
  CATALOGS[mode] = { entries, byName };
  console.log(`Loaded ${entries.length} ${mode} entries from ${path.basename(file)}`);
}
if (!CATALOGS.animal.entries.length || !CATALOGS.plant.entries.length) {
  console.error('A catalog parsed to zero entries — cannot start.');
  process.exit(1);
}

function isMode(m) {
  return m === 'animal' || m === 'plant';
}

// The public-safe shape of a catalog entry (shown to the keeper mid-round and to
// both players once the round ends). It's the entry as parsed — there is no
// hidden field, so this is also exactly what's revealed.
function entryView(entry) {
  if (!entry) return null;
  return {
    name: entry.name,
    phylogeny: entry.phylogeny,
    speciesBinomial: entry.speciesBinomial,
    profile: entry.profile,
    gameNotes: entry.gameNotes,
    goodClue: entry.goodClue,
  };
}

// ---------------------------------------------------------------------------
// Name matching / search
// ---------------------------------------------------------------------------

function normalize(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ') // drop punctuation (commas, hyphens, periods)
    .replace(/\s+/g, ' ')
    .trim();
}

// "Bear, brown" -> "brown bear" so a natural-word-order guess matches.
function commaFlip(name) {
  const i = name.indexOf(',');
  if (i === -1) return name;
  const head = name.slice(0, i).trim();
  const tail = name.slice(i + 1).trim();
  return tail ? `${tail} ${head}` : head;
}

function levenshtein(a, b) {
  const m = a.length;
  const n = b.length;
  if (Math.abs(m - n) > 1) return 2; // we only care whether it's <= 1
  const prev = new Array(n + 1);
  for (let j = 0; j <= n; j++) prev[j] = j;
  for (let i = 1; i <= m; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= n; j++) {
      const tmp = prev[j];
      prev[j] = a[i - 1] === b[j - 1] ? diag : 1 + Math.min(diag, prev[j], prev[j - 1]);
      diag = tmp;
    }
  }
  return prev[n];
}

// Conservative: exact (normalized) or comma-flipped match, with edit-distance <= 1
// only as a typo fallback on longer names (avoids false wins across short names).
function guessMatches(guess, secretName) {
  const g = normalize(guess);
  if (!g) return false;
  const forms = new Set([normalize(secretName), normalize(commaFlip(secretName))]);
  if (forms.has(g)) return true;
  for (const f of forms) {
    if (f.length >= 6 && levenshtein(g, f) <= 1) return true;
  }
  return false;
}

function searchNames(mode, q, limit) {
  const entries = CATALOGS[mode].entries;
  const nq = normalize(q);
  if (!nq) return entries.slice(0, limit).map((e) => e.name);
  const scored = [];
  for (const e of entries) {
    const nn = normalize(e.name);
    const nf = normalize(commaFlip(e.name));
    let score = -1;
    if (nn.startsWith(nq) || nf.startsWith(nq)) score = 0; // best: prefix match
    else if (nn.includes(nq) || nf.includes(nq)) score = 1; // substring match
    else if (nn.split(' ').some((tok) => tok.startsWith(nq))) score = 2; // token-prefix
    if (score >= 0) scored.push({ name: e.name, score });
  }
  scored.sort((a, b) => a.score - b.score || a.name.localeCompare(b.name));
  return scored.slice(0, limit).map((s) => s.name);
}

// ---------------------------------------------------------------------------
// Persistent state
// ---------------------------------------------------------------------------

let state = { rooms: {} };

function loadState() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
      state = parsed && typeof parsed === 'object' ? parsed : { rooms: {} };
      state.rooms = state.rooms || {};
    }
  } catch (e) {
    console.error('Could not read state.json, starting fresh:', e.message);
    state = { rooms: {} };
  }
}

// Serialize writes so concurrent mutations never produce a torn file.
let saveChain = Promise.resolve();
function saveState() {
  const snapshot = JSON.stringify(state, null, 2);
  saveChain = saveChain
    .then(() => fs.promises.writeFile(STATE_FILE, snapshot))
    .catch((e) => console.error('Failed to write state.json:', e.message));
  return saveChain;
}

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
loadState();

// Any change to a room bumps its rev (so polling clients see "something changed")
// and persists. One call site for both keeps them in lock-step.
function touch(room) {
  room.rev = (room.rev || 0) + 1;
  room.updatedAt = new Date().toISOString();
  saveState();
}

// ---------------------------------------------------------------------------
// Rooms & players
// ---------------------------------------------------------------------------

function makeCode() {
  let code;
  do {
    code = '';
    for (let i = 0; i < CODE_LENGTH; i++) {
      code += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    }
  } while (state.rooms[code]);
  return code;
}

function cleanName(name) {
  return (String(name || '').trim() || 'Player').slice(0, MAX_NAME);
}

function findPlayer(room, playerId) {
  return room.players.find((p) => p.id === playerId) || null;
}

function otherPlayer(room, playerId) {
  return room.players.find((p) => p.id !== playerId) || null;
}

function newPlayer(id, name) {
  return {
    id,
    name: cleanName(name),
    joinedAt: new Date().toISOString(),
    lastSeenAt: Date.now(), // presence (in-memory-ish); recent => skip notifying
    ntfyTopic: null, // private ntfy topic this player subscribes to
    notifyOn: false, // whether turn-notifications are enabled
  };
}

// ---------------------------------------------------------------------------
// Turn notifications (ntfy) + presence
// ---------------------------------------------------------------------------

// HTTP headers must be ASCII; emoji/accents go in the (UTF-8) body, not here.
function asciiTitle(s) {
  return (String(s || 'APGG').replace(/[^\x20-\x7E]/g, '').trim() || 'APGG').slice(0, 80);
}

// Fire-and-forget publish to ntfy via built-in https (no deps). Never throws into
// the request path; failures (offline, ntfy down) are logged and swallowed.
function ntfyPublish(topic, { title, message, tags, priority } = {}) {
  if (!topic) return;
  const body = Buffer.from(String(message == null || message === '' ? ' ' : message), 'utf8');
  const headers = {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
    Title: asciiTitle(title || 'APGG'),
  };
  if (tags) headers.Tags = tags; // ntfy maps tag names -> emoji (e.g. "bell" -> 🔔)
  if (priority) headers.Priority = String(priority);
  try {
    const req = https.request(
      { hostname: NTFY_HOST, path: '/' + encodeURIComponent(topic), method: 'POST', headers, timeout: 8000 },
      (res) => res.resume(),
    );
    req.on('error', (e) => console.error('ntfy publish error:', e.message));
    req.on('timeout', () => req.destroy());
    req.write(body);
    req.end();
  } catch (e) {
    console.error('ntfy publish threw:', e.message);
  }
}

function markSeen(player) {
  if (player) player.lastSeenAt = Date.now();
}

// Notify a specific player (the one whose turn it now is). Skipped when they're
// off / have no topic / are actively in the app (present within the window).
function notifyPlayer(room, targetId, message, tags) {
  const target = findPlayer(room, targetId);
  if (!target || !target.notifyOn || !target.ntfyTopic) return;
  if (PRESENCE_WINDOW_MS > 0 && Date.now() - (target.lastSeenAt || 0) < PRESENCE_WINDOW_MS) return;
  ntfyPublish(target.ntfyTopic, { title: 'APGG', message, tags: tags || 'bell' });
}

function createRoom(name, playerId) {
  const code = makeCode();
  const id = playerId || crypto.randomUUID();
  const room = {
    code,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    rev: 0,
    players: [newPlayer(id, name)],
    round: null,
    history: [],
  };
  state.rooms[code] = room;
  saveState();
  return { room, playerId: id };
}

// Join semantics (built for two phones over a flaky long-distance link):
//  - known playerId already in the room  -> reconnect to that slot
//  - same display name as an existing slot -> reclaim it (reinstall keeps your id
//    and therefore your stats), returning that slot's original id
//  - otherwise, if there's a free slot    -> take it
//  - otherwise                            -> room is full
function joinRoom(code, name, playerId) {
  const room = state.rooms[code];
  if (!room) return { error: 'No room with that code', status: 404 };

  const cleaned = cleanName(name);

  const existingById = playerId && findPlayer(room, playerId);
  if (existingById) {
    existingById.name = cleaned;
    existingById.joinedAt = new Date().toISOString();
    markSeen(existingById);
    touch(room);
    return { room, playerId: existingById.id };
  }

  const byName = room.players.find((p) => normalize(p.name) === normalize(cleaned));
  if (byName) {
    byName.joinedAt = new Date().toISOString();
    markSeen(byName);
    touch(room);
    return { room, playerId: byName.id }; // adopt the original id -> stats continuity
  }

  if (room.players.length >= 2) {
    return { error: 'This room already has two players', status: 409 };
  }

  const id = playerId || crypto.randomUUID();
  const existing = room.players[0]; // the creator, who may be away — ping them
  room.players.push(newPlayer(id, name));
  touch(room);
  if (existing) notifyPlayer(room, existing.id, `👋 ${cleaned} joined your room — start a round!`, 'wave');
  return { room, playerId: id };
}

// ---------------------------------------------------------------------------
// Rounds
// ---------------------------------------------------------------------------

function sysMessage(text) {
  return { id: crypto.randomUUID(), kind: 'system', authorId: null, text, ts: new Date().toISOString() };
}

// Decide who keeps this round. First round: the player who starts it keeps.
// After that: swap from the previous round (last guesser becomes keeper).
function nextRoles(room, starterId) {
  if (room.players.length < 2) return null;
  const last = room.history.length ? room.history[room.history.length - 1] : null;
  let keeperId;
  if (last && room.players.some((p) => p.id === last.guesserId)) {
    keeperId = last.guesserId; // swap
  } else {
    keeperId = starterId; // first round (or roster changed) — starter keeps
  }
  const other = otherPlayer(room, keeperId);
  if (!other) return null;
  return { keeperId, guesserId: other.id };
}

function startRound(room, starterId) {
  const roles = nextRoles(room, starterId);
  if (!roles) return { error: 'Need two players in the room to start a round', status: 409 };
  const keeper = findPlayer(room, roles.keeperId);
  const guesser = findPlayer(room, roles.guesserId);
  room.round = {
    id: crypto.randomUUID(),
    mode: null,
    status: 'setup', // keeper is choosing mode + secret
    keeperId: roles.keeperId,
    guesserId: roles.guesserId,
    secret: null, // { name, entry } — SERVER-ONLY
    messages: [sysMessage(`${keeper.name} is the Keeper. ${guesser.name} will guess.`)],
    questionCount: 0,
    finalized: false,
    createdAt: new Date().toISOString(),
    startedAt: null,
    endedAt: null,
    winnerId: null,
  };
  markSeen(findPlayer(room, starterId));
  touch(room);
  // Ping the other player (the non-starter) that a new round began.
  const otherId = roles.keeperId === starterId ? roles.guesserId : roles.keeperId;
  const otherIsKeeper = otherId === roles.keeperId;
  notifyPlayer(room, otherId, `🎲 New round! You're the ${otherIsKeeper ? 'Keeper — pick a secret' : 'Guesser'}.`, 'game_die');
  return { room };
}

function chooseSecret(room, playerId, mode, name) {
  const r = room.round;
  if (!r) return { error: 'No round in progress', status: 409 };
  if (r.keeperId !== playerId) return { error: 'Only the Keeper can choose the secret', status: 403 };
  if (r.status !== 'setup') return { error: 'The secret is already set for this round', status: 409 };
  if (!isMode(mode)) return { error: 'Pick a mode: animal or plant', status: 400 };
  const entry = CATALOGS[mode].byName.get(normalize(name)) || CATALOGS[mode].byName.get(String(name || '').trim().toLowerCase());
  // Match by exact catalog name (case-insensitive). Fall back to a search hit.
  let chosen = entry;
  if (!chosen) {
    const hit = searchNames(mode, name, 1)[0];
    if (hit) chosen = CATALOGS[mode].byName.get(hit.toLowerCase());
  }
  if (!chosen) return { error: 'That entry is not in the catalog — pick one from the search list', status: 422 };

  r.mode = mode;
  r.secret = { name: chosen.name, entry: chosen };
  r.status = 'active';
  r.startedAt = new Date().toISOString();
  const label = mode === 'animal' ? 'an animal' : 'a plant';
  r.messages.push(sysMessage(`The Keeper picked ${label}. Ask yes/no questions, then make your guess!`));
  markSeen(findPlayer(room, playerId));
  touch(room);
  // Guesser's turn — but NEVER include the secret name in their notification.
  const keeper = findPlayer(room, playerId);
  notifyPlayer(room, r.guesserId, `🔍 ${keeper ? keeper.name : 'The Keeper'} picked ${label} — your turn to ask!`, 'mag');
  return { room };
}

function postQuestion(room, playerId, text) {
  const r = room.round;
  if (!r || r.status !== 'active') return { error: 'No active round to ask in', status: 409 };
  if (r.guesserId !== playerId) return { error: 'Only the Guesser can ask questions', status: 403 };
  const t = String(text || '').trim().slice(0, 280);
  if (!t) return { error: 'Type a question first', status: 400 };
  r.messages.push({ id: crypto.randomUUID(), kind: 'question', authorId: playerId, text: t, ts: new Date().toISOString() });
  r.questionCount += 1;
  markSeen(findPlayer(room, playerId));
  touch(room);
  const guesser = findPlayer(room, playerId);
  notifyPlayer(room, r.keeperId, `❓ ${guesser ? guesser.name : 'Guesser'} asked: ${t.slice(0, 120)}`, 'question');
  return { room };
}

function postAnswer(room, playerId, answer, text) {
  const r = room.round;
  if (!r || r.status !== 'active') return { error: 'No active round to answer in', status: 409 };
  if (r.keeperId !== playerId) return { error: 'Only the Keeper can answer', status: 403 };
  const a = answer && ANSWER_CODES.has(answer) ? answer : null;
  const t = String(text || '').trim().slice(0, 280);
  if (!a && !t) return { error: 'Tap an answer or type a reply', status: 400 };
  r.messages.push({ id: crypto.randomUUID(), kind: 'answer', authorId: playerId, answer: a, text: t, ts: new Date().toISOString() });
  markSeen(findPlayer(room, playerId));
  touch(room);
  const keeper = findPlayer(room, playerId);
  const label = a ? ANSWER_LABEL[a] || a : '';
  notifyPlayer(room, r.guesserId, `💬 ${keeper ? keeper.name : 'Keeper'} answered${label ? ': ' + label : ''}${t ? ' — ' + t : ''}`.slice(0, 150), 'speech_balloon');
  return { room };
}

function finalizeRound(room, result) {
  const r = room.round;
  if (!r || r.finalized) return;
  r.finalized = true;
  r.endedAt = new Date().toISOString();
  const keeper = findPlayer(room, r.keeperId);
  const guesser = findPlayer(room, r.guesserId);
  const duration = r.startedAt ? new Date(r.endedAt) - new Date(r.startedAt) : 0;
  room.history.push({
    id: r.id,
    mode: r.mode,
    secretName: r.secret ? r.secret.name : null,
    keeperId: r.keeperId,
    keeperName: keeper ? keeper.name : '?',
    guesserId: r.guesserId,
    guesserName: guesser ? guesser.name : '?',
    questionCount: r.questionCount,
    result, // 'won' | 'gaveup'
    winnerId: result === 'won' ? r.guesserId : null,
    startedAt: r.startedAt,
    endedAt: r.endedAt,
    durationMs: duration,
  });
}

function postGuess(room, playerId, text) {
  const r = room.round;
  if (!r || r.status !== 'active') return { error: 'No active round to guess in', status: 409 };
  if (r.guesserId !== playerId) return { error: 'Only the Guesser can make the final guess', status: 403 };
  const t = String(text || '').trim().slice(0, 80);
  if (!t) return { error: 'Type or pick a guess first', status: 400 };

  const correct = guessMatches(t, r.secret.name);
  r.messages.push({ id: crypto.randomUUID(), kind: 'guess', authorId: playerId, text: t, correct, ts: new Date().toISOString() });
  markSeen(findPlayer(room, playerId));
  const guesser = findPlayer(room, playerId);
  if (correct) {
    r.status = 'won';
    r.winnerId = playerId;
    r.messages.push(sysMessage(`🎉 ${guesser ? guesser.name : 'Guesser'} got it — it was ${r.secret.name}!`));
    finalizeRound(room, 'won');
    notifyPlayer(room, r.keeperId, `🎉 ${guesser ? guesser.name : 'Guesser'} guessed it — ${r.secret.name}!`, 'tada');
  }
  touch(room);
  return { room, correct };
}

// Giving up is the GUESSER's call only. It doesn't end the round outright — it
// moves it to 'conceded', where the Keeper (and only the Keeper) can then reveal
// the answer. The secret stays hidden from the guesser until that reveal.
function giveUp(room, playerId) {
  const r = room.round;
  if (!r || r.status !== 'active') return { error: 'No active round to give up', status: 409 };
  if (r.guesserId !== playerId) return { error: 'Only the Guesser can give up', status: 403 };
  r.status = 'conceded';
  const guesser = findPlayer(room, playerId);
  r.messages.push(sysMessage(`🏳️ ${guesser ? guesser.name : 'The Guesser'} gave up — waiting for the Keeper to reveal the answer.`));
  markSeen(guesser);
  touch(room);
  notifyPlayer(room, r.keeperId, `🏳️ ${guesser ? guesser.name : 'Guesser'} gave up — reveal the answer.`, 'white_flag');
  return { room };
}

// Revealing is the KEEPER's call, and only after the guesser has given up.
function revealRound(room, playerId) {
  const r = room.round;
  if (!r || r.status !== 'conceded') {
    return { error: 'You can only reveal after the Guesser gives up', status: 409 };
  }
  if (r.keeperId !== playerId) return { error: 'Only the Keeper can reveal the answer', status: 403 };
  r.status = 'gaveup';
  r.messages.push(sysMessage(`The answer was ${r.secret ? r.secret.name : '?'}.`));
  finalizeRound(room, 'gaveup');
  markSeen(findPlayer(room, playerId));
  touch(room);
  notifyPlayer(room, r.guesserId, `💡 The answer was ${r.secret ? r.secret.name : '?'}.`, 'bulb');
  return { room };
}

// ---------------------------------------------------------------------------
// Views (the ONLY place the secret can reach a client)
// ---------------------------------------------------------------------------

function roundView(room, viewerId) {
  const r = room.round;
  if (!r) return null;
  const ended = r.status === 'won' || r.status === 'gaveup';
  const isKeeper = viewerId === r.keeperId;

  // The secret is revealed to the keeper during play, and to everyone once the
  // round is over. In every other case it is omitted entirely.
  let secret = null;
  if (ended || isKeeper) secret = entryView(r.secret ? r.secret.entry : null);

  const keeper = findPlayer(room, r.keeperId);
  const guesser = findPlayer(room, r.guesserId);

  // Note: keeperId/guesserId (the players' own ids) are sent to both players so
  // the UI can label roles and align chat bubbles. A determined guesser could, in
  // theory, re-poll /api/room with the keeper's id to read the secret — acceptable
  // for a trusted two-person couple's room; not hardened against an adversary.
  return {
    id: r.id,
    mode: r.mode,
    status: r.status,
    keeperId: r.keeperId,
    guesserId: r.guesserId,
    keeperName: keeper ? keeper.name : '?',
    guesserName: guesser ? guesser.name : '?',
    yourRole: isKeeper ? 'keeper' : viewerId === r.guesserId ? 'guesser' : 'spectator',
    questionCount: r.questionCount,
    messages: r.messages, // questions/answers/guesses/system — never carry the secret
    ended,
    conceded: r.status === 'conceded', // guesser gave up; awaiting keeper's reveal
    won: r.status === 'won',
    secret, // null unless keeper (mid-round) or round ended
  };
}

function viewFor(room, viewerId) {
  return {
    code: room.code,
    rev: room.rev || 0,
    you: (() => {
      const p = findPlayer(room, viewerId);
      // notifyOn + ntfyTopic are the viewer's OWN notification settings (safe to
      // send to themselves); the partner's topic is never exposed in `players`.
      return p ? { id: p.id, name: p.name, notifyOn: !!p.notifyOn, ntfyTopic: p.ntfyTopic || null } : null;
    })(),
    players: room.players.map((p) => ({ id: p.id, name: p.name })),
    round: roundView(room, viewerId),
  };
}

// ---------------------------------------------------------------------------
// Stats (derived from room.history)
// ---------------------------------------------------------------------------

function buildStats(room) {
  const players = room.players.map((p) => {
    const asGuesser = room.history.filter((h) => h.guesserId === p.id);
    const solved = asGuesser.filter((h) => h.result === 'won');
    // Streaks over guesser-rounds in play order; a give-up breaks the streak.
    let best = 0;
    let run = 0;
    for (const h of asGuesser) {
      if (h.result === 'won') {
        run += 1;
        if (run > best) best = run;
      } else {
        run = 0;
      }
    }
    let current = 0;
    for (let i = asGuesser.length - 1; i >= 0; i--) {
      if (asGuesser[i].result === 'won') current += 1;
      else break;
    }
    const qcounts = solved.map((h) => h.questionCount);
    return {
      id: p.id,
      name: p.name,
      played: asGuesser.length,
      solved: solved.length,
      winRate: asGuesser.length ? Math.round((solved.length / asGuesser.length) * 100) : 0,
      currentStreak: current,
      bestStreak: best,
      fewestQuestions: qcounts.length ? Math.min(...qcounts) : null,
      avgQuestions: qcounts.length ? Math.round((qcounts.reduce((a, b) => a + b, 0) / qcounts.length) * 10) / 10 : null,
    };
  });

  const history = [...room.history].reverse().map((h) => ({
    mode: h.mode,
    secretName: h.secretName,
    keeperName: h.keeperName,
    guesserName: h.guesserName,
    questionCount: h.questionCount,
    result: h.result,
    endedAt: h.endedAt,
    durationMs: h.durationMs,
  }));

  return { players, history };
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

function sendJSON(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function parseBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1e6) {
        reject(new Error('Body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch (_) {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function getRoomOr404(res, code) {
  const room = code && state.rooms[String(code).toUpperCase()];
  if (!room) {
    sendJSON(res, 404, { error: 'Room not found' });
    return null;
  }
  return room;
}

// Apply a mutation result: forward an error, or send the viewer's room view.
function respond(res, room, viewerId, result, extra) {
  if (result.error) return sendJSON(res, result.status || 400, { error: result.error });
  return sendJSON(res, 200, { view: viewFor(result.room || room, viewerId), ...(extra || {}) });
}

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  // So phones can download + install the app straight from the server over
  // Tailscale (see public/install.html). Browsers treat this MIME as an APK.
  '.apk': 'application/vnd.android.package-archive',
};

function serveStatic(res, pathname) {
  let rel = decodeURIComponent(pathname);
  if (rel === '/') rel = '/index.html';
  const filePath = path.join(PUBLIC_DIR, rel);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    return res.end('Forbidden');
  }
  fs.readFile(filePath, (err, content) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      return res.end('Not found');
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': CONTENT_TYPES[ext] || 'application/octet-stream',
      // The mobile app loads its UI live from here — never serve a stale copy.
      'Cache-Control': 'no-store',
    });
    res.end(content);
  });
}

// ---------------------------------------------------------------------------
// API routing
// ---------------------------------------------------------------------------

async function handleApi(req, res, url) {
  const p = url.pathname;
  const method = req.method;

  // --- Catalog search (names only; safe for both keeper and guesser) ---------
  if (method === 'GET' && p === '/api/search') {
    const mode = url.searchParams.get('mode');
    if (!isMode(mode)) return sendJSON(res, 400, { error: 'mode must be animal or plant' });
    const q = url.searchParams.get('q') || '';
    // Default to returning the WHOLE matching set (so the picker can scroll the
    // entire catalog); a caller may still pass a smaller limit. Cap generously.
    const rawLimit = parseInt(url.searchParams.get('limit'), 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(rawLimit, 500) : 500;
    return sendJSON(res, 200, { results: searchNames(mode, q, limit) });
  }

  // --- Room create / join / poll --------------------------------------------
  if (method === 'POST' && p === '/api/room/create') {
    const body = await parseBody(req);
    const { room, playerId } = createRoom(body.name, body.playerId);
    return sendJSON(res, 200, { code: room.code, playerId, view: viewFor(room, playerId) });
  }

  if (method === 'POST' && p === '/api/room/join') {
    const body = await parseBody(req);
    const code = String(body.code || '').trim().toUpperCase();
    const result = joinRoom(code, body.name, body.playerId);
    if (result.error) return sendJSON(res, result.status || 400, { error: result.error });
    return sendJSON(res, 200, { code: result.room.code, playerId: result.playerId, view: viewFor(result.room, result.playerId) });
  }

  if (method === 'GET' && p === '/api/room') {
    const room = getRoomOr404(res, url.searchParams.get('code'));
    if (!room) return;
    const playerId = url.searchParams.get('playerId');
    markSeen(findPlayer(room, playerId)); // polling => present => don't buzz them
    return sendJSON(res, 200, { view: viewFor(room, playerId) });
  }

  // --- Turn notifications (ntfy) --------------------------------------------
  if (method === 'POST' && p.startsWith('/api/notify/')) {
    const body = await parseBody(req);
    const room = getRoomOr404(res, body.code);
    if (!room) return;
    const player = findPlayer(room, body.playerId);
    if (!player) return sendJSON(res, 404, { error: 'Player not found' });
    const action = p.slice('/api/notify/'.length);
    markSeen(player);

    if (action === 'setup') {
      if (!player.ntfyTopic) player.ntfyTopic = 'apgg-' + crypto.randomBytes(12).toString('hex');
      player.notifyOn = true;
      saveState();
      return sendJSON(res, 200, { enabled: true, topic: player.ntfyTopic, url: `https://${NTFY_HOST}/${player.ntfyTopic}` });
    }
    if (action === 'disable') {
      player.notifyOn = false;
      saveState();
      return sendJSON(res, 200, { enabled: false, topic: player.ntfyTopic || null });
    }
    if (action === 'test') {
      if (!player.ntfyTopic) return sendJSON(res, 400, { error: 'Turn on notifications first' });
      ntfyPublish(player.ntfyTopic, { title: 'APGG', message: `🔔 Notifications are working, ${player.name}! You'll get a buzz when it's your turn.`, tags: 'bell' });
      return sendJSON(res, 200, { ok: true });
    }
    return sendJSON(res, 404, { error: 'Unknown notify action' });
  }

  // --- Round actions ---------------------------------------------------------
  if (method === 'POST' && p.startsWith('/api/round/')) {
    const body = await parseBody(req);
    const room = getRoomOr404(res, body.code);
    if (!room) return;
    const playerId = body.playerId;
    const action = p.slice('/api/round/'.length);

    if (action === 'new') return respond(res, room, playerId, startRound(room, playerId));
    if (action === 'secret') return respond(res, room, playerId, chooseSecret(room, playerId, body.mode, body.name));
    if (action === 'question') return respond(res, room, playerId, postQuestion(room, playerId, body.text));
    if (action === 'answer') return respond(res, room, playerId, postAnswer(room, playerId, body.answer, body.text));
    if (action === 'guess') {
      const result = postGuess(room, playerId, body.text);
      return respond(res, room, playerId, result, result.error ? null : { correct: result.correct });
    }
    if (action === 'giveup') return respond(res, room, playerId, giveUp(room, playerId));
    if (action === 'reveal') return respond(res, room, playerId, revealRound(room, playerId));
    return sendJSON(res, 404, { error: 'Unknown round action' });
  }

  // --- Stats -----------------------------------------------------------------
  if (method === 'GET' && p === '/api/stats') {
    const room = getRoomOr404(res, url.searchParams.get('code'));
    if (!room) return;
    return sendJSON(res, 200, { stats: buildStats(room) });
  }

  return sendJSON(res, 404, { error: 'Not found' });
}

// ---------------------------------------------------------------------------
// Server
// ---------------------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url, 'http://localhost');
  } catch (_) {
    return sendJSON(res, 400, { error: 'Bad request' });
  }
  try {
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
    } else {
      serveStatic(res, url.pathname);
    }
  } catch (e) {
    console.error('Request error:', e.message);
    if (!res.headersSent) sendJSON(res, 500, { error: 'Server error' });
  }
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\nPort ${PORT} is already in use — APGG may already be running. Set PORT=3101 to use another.`);
  } else {
    console.error('Server error:', err.message);
  }
  process.exit(1);
});

server.listen(PORT, () => {
  console.log(`\nAPGG running at http://localhost:${PORT}`);
});
