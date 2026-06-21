'use strict';

/* APGG front-end. The server is authoritative for all game state; the secret
   animal/plant is only ever sent to the keeper (or to both once a round ends).
   The UI live-syncs the shared room by polling /api/room ~every 2s. */

/* Base URL for the API.
   - "" (empty) => same-origin (browser / LAN use): requests are relative.
   - The packaged Android app injects an absolute "http://<PC-IP>:3100" via
     config.js (window.APGG_API_BASE) before this script runs. */
const API_BASE = (typeof window !== 'undefined' && window.APGG_API_BASE) || '';

/* Bump on any front-end change to confirm a live update reached the device
   (shown small at the bottom of the Stats view). */
const APP_VERSION = 'v3';

const ANSWER_BUTTONS = [
  { code: 'yes', label: 'Yes' },
  { code: 'no', label: 'No' },
  { code: 'sort_of', label: 'Sort of' },
  { code: 'not_sure', label: 'Not sure' },
  { code: 'idk', label: "I don't know" },
];
const ANSWER_LABELS = Object.fromEntries(ANSWER_BUTTONS.map((b) => [b.code, b.label]));
const MODE_EMOJI = { animal: '🐾', plant: '🌿' };

const $ = (id) => document.getElementById(id);

const els = {
  playerName: $('player-name'),
  btnTheme: $('btn-theme'),
  btnMenu: $('btn-menu'),
  navPlay: $('nav-play'),
  navNotify: $('nav-notify'),
  navStats: $('nav-stats'),

  viewSetup: $('view-setup'),
  viewRoom: $('view-room'),
  viewStats: $('view-stats'),

  createForm: $('create-form'),
  createName: $('create-name'),
  joinForm: $('join-form'),
  joinCode: $('join-code'),
  joinName: $('join-name'),

  roomCodeChip: $('room-code-chip'),
  roomCode: $('room-code'),
  roomPlayers: $('room-players'),

  phaseIdle: $('phase-idle'),
  idleHint: $('idle-hint'),
  btnNewRound: $('btn-new-round'),

  phaseSetupKeeper: $('phase-setup-keeper'),
  modeToggle: $('mode-toggle'),
  secretSearch: $('secret-search'),
  secretResults: $('secret-results'),

  phaseSetupGuesser: $('phase-setup-guesser'),
  setupKeeperName: $('setup-keeper-name'),

  phasePlay: $('phase-play'),
  secretPanel: $('secret-panel'),
  roundMeta: $('round-meta'),
  chatThread: $('chat-thread'),

  guesserControls: $('guesser-controls'),
  questionForm: $('question-form'),
  questionInput: $('question-input'),
  btnOpenGuess: $('btn-open-guess'),
  btnGiveup: $('btn-giveup'),

  keeperControls: $('keeper-controls'),
  answerButtons: $('answer-buttons'),
  replyForm: $('reply-form'),
  replyInput: $('reply-input'),

  concedeGuesser: $('concede-guesser'),
  concedeKeeperName: $('concede-keeper-name'),
  concedeKeeper: $('concede-keeper'),
  concedeGuesserName: $('concede-guesser-name'),
  btnReveal: $('btn-reveal'),

  endControls: $('end-controls'),
  btnNextRound: $('btn-next-round'),

  guessModal: $('guess-modal'),
  guessClose: $('guess-close'),
  guessModeHint: $('guess-mode-hint'),
  guessSearch: $('guess-search'),
  guessResults: $('guess-results'),

  notifyModal: $('notify-modal'),
  notifyClose: $('notify-close'),
  notifyBody: $('notify-body'),

  toast: $('toast'),
};

const app = {
  roomCode: localStorage.getItem('apggRoomCode') || null,
  playerId: localStorage.getItem('apggPlayerId') || null,
  playerName: localStorage.getItem('apggPlayerName') || null,
  view: null,
  rev: -1,
  lastMsgCount: 0,
  lastStatus: null,
  secretMode: 'animal',
  busy: false,
  secretCollapsed: false,
};

// --------------------------------------------------------------------------
// API + toast
// --------------------------------------------------------------------------

async function api(path, options = {}) {
  const res = await fetch(API_BASE + path, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

let toastTimer = null;
function toast(message, ms = 1800) {
  els.toast.textContent = message;
  els.toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => els.toast.classList.add('hidden'), ms);
}

function escapeHtml(str) {
  return String(str).replace(/[&<>"']/g, (c) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[c]);
}

function fmtTime(iso) {
  try {
    return new Date(iso).toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  } catch (_) {
    return '';
  }
}

// --------------------------------------------------------------------------
// View switching
// --------------------------------------------------------------------------

function showView(name) {
  if (name !== 'room') stopPolling();
  els.viewSetup.classList.toggle('hidden', name !== 'setup');
  els.viewRoom.classList.toggle('hidden', name !== 'room');
  els.viewStats.classList.toggle('hidden', name !== 'stats');
}

// --------------------------------------------------------------------------
// Setup: create / join
// --------------------------------------------------------------------------

function openSetup() {
  showView('setup');
  els.playerName.textContent = 'APGG';
  if (app.playerName) {
    els.createName.value = app.playerName;
    els.joinName.value = app.playerName;
  }
}

function persistIdentity(code, playerId, name) {
  app.roomCode = code;
  app.playerId = playerId;
  app.playerName = name;
  localStorage.setItem('apggRoomCode', code);
  localStorage.setItem('apggPlayerId', playerId);
  localStorage.setItem('apggPlayerName', name);
}

els.createForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const name = els.createName.value.trim();
  if (!name) return toast('Enter your name first');
  try {
    const data = await api('/api/room/create', {
      method: 'POST',
      body: JSON.stringify({ name, playerId: app.playerId || undefined }),
    });
    persistIdentity(data.code, data.playerId, name);
    enterRoom(data.view);
    toast(`Room ${data.code} created — share the code!`, 2600);
  } catch (err) {
    toast(err.message);
  }
});

els.joinForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const code = els.joinCode.value.trim().toUpperCase();
  const name = els.joinName.value.trim();
  if (!code) return toast('Enter the room code');
  if (!name) return toast('Enter your name first');
  try {
    const data = await api('/api/room/join', {
      method: 'POST',
      body: JSON.stringify({ code, name, playerId: app.playerId || undefined }),
    });
    persistIdentity(data.code, data.playerId, name);
    enterRoom(data.view);
  } catch (err) {
    toast(err.message);
  }
});

// --------------------------------------------------------------------------
// Room
// --------------------------------------------------------------------------

function enterRoom(view) {
  showView('room');
  els.playerName.textContent = `${app.playerName} · ${app.roomCode}`;
  app.rev = -1; // force a full render
  app.lastMsgCount = 0;
  app.lastStatus = null;
  applyView(view);
  startPolling();
}

// Apply a fresh room view. Only display-only regions are rebuilt; the text
// inputs are static DOM and keep whatever the user is typing.
function applyView(view) {
  if (!view) return;
  app.view = view;
  app.rev = view.rev;

  renderPlayers(view);

  const round = view.round;
  const role = round ? round.yourRole : null;

  // Decide which phase panel is visible. 'conceded' (guesser gave up, awaiting
  // the keeper's reveal) renders inside the play phase too — its concede blocks
  // live there — so it must count as play, not fall through to a blank screen.
  const isIdle = !round;
  const isSetup = round && round.status === 'setup';
  const isPlay = round && (round.status === 'active' || round.status === 'conceded' || round.ended);

  els.phaseIdle.classList.toggle('hidden', !isIdle);
  els.phaseSetupKeeper.classList.toggle('hidden', !(isSetup && role === 'keeper'));
  els.phaseSetupGuesser.classList.toggle('hidden', !(isSetup && role !== 'keeper'));
  els.phasePlay.classList.toggle('hidden', !isPlay);

  if (isIdle) renderIdle(view);
  if (isSetup && role !== 'keeper') {
    els.setupKeeperName.textContent = round.keeperName || 'Your partner';
  }
  if (isPlay) renderPlay(view, round, role);
}

function renderPlayers(view) {
  els.roomCode.textContent = view.code;
  const round = view.round;
  const html = view.players.map((p) => {
    let role = '';
    if (round) {
      if (p.id === round.keeperId) role = 'role-keeper';
      else if (p.id === round.guesserId) role = 'role-guesser';
    }
    const tag = role === 'role-keeper' ? ' (Keeper)' : role === 'role-guesser' ? ' (Guesser)' : '';
    return `<span class="player-pill ${role}">${escapeHtml(p.name)}${tag}</span>`;
  });
  if (view.players.length < 2) {
    html.push('<span class="player-pill">waiting for partner…</span>');
  }
  els.roomPlayers.innerHTML = html.join('');
}

function renderIdle(view) {
  const twoPlayers = view.players.length >= 2;
  els.btnNewRound.disabled = !twoPlayers;
  els.btnNewRound.style.opacity = twoPlayers ? '1' : '0.5';
  els.idleHint.textContent = twoPlayers
    ? 'Either of you can start. The starter hides something; roles swap each round.'
    : `Share code ${view.code} with your partner — they tap “Join with a code”.`;
}

function renderPlay(view, round, role) {
  // Secret panel: keeper sees it during play; everyone sees it on reveal.
  if (round.secret) {
    renderSecretPanel(round, role, round.ended);
    els.secretPanel.classList.remove('hidden');
  } else {
    els.secretPanel.classList.add('hidden');
  }

  // Round meta line.
  const emoji = MODE_EMOJI[round.mode] || '';
  const qn = round.questionCount;
  els.roundMeta.textContent =
    `${emoji} ${round.mode ? round.mode[0].toUpperCase() + round.mode.slice(1) : ''} · ` +
    `${qn} question${qn === 1 ? '' : 's'} asked`;

  renderThread(round);

  const ended = round.ended;
  const conceded = round.conceded;
  const active = !ended && !conceded;

  // Active: guesser asks/guesses/gives-up; keeper answers.
  els.guesserControls.classList.toggle('hidden', !(active && role === 'guesser'));
  els.keeperControls.classList.toggle('hidden', !(active && role === 'keeper'));

  // Conceded: guesser waits; keeper gets the Reveal button.
  els.concedeGuesser.classList.toggle('hidden', !(conceded && role === 'guesser'));
  els.concedeKeeper.classList.toggle('hidden', !(conceded && role === 'keeper'));
  if (conceded) {
    els.concedeKeeperName.textContent = round.keeperName || 'your partner';
    els.concedeGuesserName.textContent = round.guesserName || 'Your partner';
  }

  els.endControls.classList.toggle('hidden', !ended);
}

function renderSecretPanel(round, role, ended) {
  const s = round.secret;
  const label = ended
    ? 'The answer'
    : round.conceded
    ? 'Your secret — reveal it'
    : 'Your secret — answer honestly';
  els.secretPanel.className = 'secret-panel ' + (ended ? 'reveal' : 'keeper');

  const phylo = (s.phylogeny || [])
    .map((r, i) => (i === s.phylogeny.length - 1 ? `<b>${escapeHtml(r)}</b>` : escapeHtml(r)))
    .join(' › ');
  const clue = s.goodClue
    ? `<div class="secret-clue"><span class="tag">Good clue:</span> ${escapeHtml(s.goodClue)}</div>`
    : (s.gameNotes ? `<div class="secret-clue">${escapeHtml(s.gameNotes)}</div>` : '');

  // Tapping the name opens a Google Images search for it (external browser).
  const nameLink =
    `<a class="secret-name ext" href="${imagesUrl(s.name)}" ` +
    `title="See images of ${escapeHtml(s.name)}">${escapeHtml(s.name)}<span class="img-hint">🔍</span></a>`;

  const collapsed = app.secretCollapsed && !ended;
  els.secretPanel.innerHTML =
    `<div class="secret-head">` +
    `<div><div class="secret-label">${escapeHtml(label)}</div>` +
    nameLink + `</div>` +
    (ended ? '' : `<button type="button" class="collapse-toggle" id="secret-collapse">${collapsed ? 'show' : 'hide'}</button>`) +
    `</div>` +
    (collapsed
      ? ''
      : (s.speciesBinomial ? `<div class="secret-species">${escapeHtml(s.speciesBinomial)}</div>` : '') +
        (phylo ? `<div class="secret-phylo">${phylo}</div>` : '') +
        `<div class="secret-profile">${escapeHtml(s.profile || '')}</div>` +
        clue);

  const tog = $('secret-collapse');
  if (tog) {
    tog.addEventListener('click', () => {
      app.secretCollapsed = !app.secretCollapsed;
      renderSecretPanel(round, role, ended);
    });
  }
}

// A natural-word-order Google Images query: "Bear, brown" -> "brown bear".
function imageQuery(name) {
  const i = String(name).indexOf(',');
  if (i === -1) return name;
  const head = name.slice(0, i).trim();
  const tail = name.slice(i + 1).trim();
  return tail ? `${tail} ${head}` : head;
}
function imagesUrl(name) {
  return 'https://www.google.com/search?tbm=isch&q=' + encodeURIComponent(imageQuery(name));
}

// Open an off-app URL the way each environment actually supports:
//  - Capacitor app: a same-frame navigation to an off-origin https URL is
//    intercepted by Capacitor and handed to the system browser (the app's own
//    WebView stays put). target="_blank" does NOT work there (no multi-window).
//  - normal browser: open a new tab.
function isNativeApp() {
  const c = window.Capacitor;
  return !!(c && (typeof c.isNativePlatform === 'function' ? c.isNativePlatform() : c.platform && c.platform !== 'web'));
}
function openExternal(url) {
  if (isNativeApp()) window.location.href = url;
  else window.open(url, '_blank', 'noopener');
}

function renderThread(round) {
  const me = app.playerId;
  const html = round.messages.map((m) => {
    if (m.kind === 'system') {
      return `<div class="msg system">${escapeHtml(m.text)}</div>`;
    }
    if (m.kind === 'guess') {
      const cls = m.correct ? 'correct' : 'wrong';
      const verdict = m.correct ? '✓' : '✗';
      const mine = m.authorId === me ? 'mine' : 'theirs';
      return (
        `<div class="msg guess ${cls} ${mine}">` +
        `<span class="who">guess</span>` +
        `${escapeHtml(m.text)}<span class="verdict">${verdict}</span>` +
        `<span class="time">${fmtTime(m.ts)}</span></div>`
      );
    }
    const mine = m.authorId === me;
    const side = mine ? 'mine' : 'theirs';
    const who = whoName(round, m.authorId);
    let inner = '';
    if (m.kind === 'answer' && m.answer) {
      inner += `<span class="answer-chip ${m.answer}">${escapeHtml(ANSWER_LABELS[m.answer] || m.answer)}</span>`;
    }
    if (m.text) inner += `<div>${escapeHtml(m.text)}</div>`;
    return (
      `<div class="msg ${side}">` +
      (mine ? '' : `<span class="who">${escapeHtml(who)}</span>`) +
      inner +
      `<span class="time">${fmtTime(m.ts)}</span></div>`
    );
  });
  els.chatThread.innerHTML = html.join('');
  els.chatThread.scrollTop = els.chatThread.scrollHeight;
}

function whoName(round, id) {
  if (id === round.keeperId) return round.keeperName;
  if (id === round.guesserId) return round.guesserName;
  return '';
}

// --------------------------------------------------------------------------
// Keeper: mode toggle + secret search
// --------------------------------------------------------------------------

function setMode(mode) {
  app.secretMode = mode;
  for (const btn of els.modeToggle.querySelectorAll('.mode-btn')) {
    btn.classList.toggle('active', btn.dataset.mode === mode);
  }
  els.secretSearch.disabled = false;
  els.secretSearch.placeholder = `Search ${mode}s by common name…`;
  els.secretSearch.focus();
  runSecretSearch();
}

els.modeToggle.addEventListener('click', (e) => {
  const btn = e.target.closest('.mode-btn');
  if (btn) setMode(btn.dataset.mode);
});

let secretSearchTimer = null;
els.secretSearch.addEventListener('input', () => {
  clearTimeout(secretSearchTimer);
  secretSearchTimer = setTimeout(runSecretSearch, 160);
});

async function runSecretSearch() {
  const q = els.secretSearch.value.trim();
  try {
    const data = await api(`/api/search?mode=${app.secretMode}&q=${encodeURIComponent(q)}`);
    els.secretResults.innerHTML = data.results
      .map((n) => `<button type="button" class="result-item" data-name="${escapeHtml(n)}">${escapeHtml(n)}</button>`)
      .join('') || '<p class="empty">No matches.</p>';
  } catch (err) {
    els.secretResults.innerHTML = `<p class="empty">${escapeHtml(err.message)}</p>`;
  }
}

els.secretResults.addEventListener('click', async (e) => {
  const btn = e.target.closest('.result-item');
  if (!btn || app.busy) return;
  app.busy = true;
  try {
    const data = await api('/api/round/secret', {
      method: 'POST',
      body: JSON.stringify({ code: app.roomCode, playerId: app.playerId, mode: app.secretMode, name: btn.dataset.name }),
    });
    els.secretSearch.value = '';
    els.secretResults.innerHTML = '';
    applyView(data.view);
  } catch (err) {
    toast(err.message);
  } finally {
    app.busy = false;
  }
});

// --------------------------------------------------------------------------
// Guesser: ask + guess
// --------------------------------------------------------------------------

els.questionForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = els.questionInput.value.trim();
  if (!text || app.busy) return;
  app.busy = true;
  try {
    const data = await api('/api/round/question', {
      method: 'POST',
      body: JSON.stringify({ code: app.roomCode, playerId: app.playerId, text }),
    });
    els.questionInput.value = '';
    afterLocalAction(data.view);
  } catch (err) {
    toast(err.message);
  } finally {
    app.busy = false;
  }
});

els.btnGiveup.addEventListener('click', async () => {
  if (app.busy) return;
  if (!confirm('Give up this round? Your partner will then reveal the answer.')) return;
  app.busy = true;
  try {
    const data = await api('/api/round/giveup', {
      method: 'POST',
      body: JSON.stringify({ code: app.roomCode, playerId: app.playerId }),
    });
    afterLocalAction(data.view);
    toast('You gave up — waiting for the reveal…', 2200);
  } catch (err) {
    toast(err.message);
  } finally {
    app.busy = false;
  }
});

els.btnOpenGuess.addEventListener('click', () => {
  const mode = app.view && app.view.round ? app.view.round.mode : 'animal';
  els.guessModeHint.textContent = `It's ${mode === 'animal' ? 'an animal' : 'a plant'}. Search and tap your guess (or type and press Enter).`;
  els.guessSearch.value = '';
  els.guessResults.innerHTML = '';
  els.guessModal.classList.remove('hidden');
  els.guessSearch.focus();
  runGuessSearch();
});

els.guessClose.addEventListener('click', () => els.guessModal.classList.add('hidden'));
els.guessModal.addEventListener('click', (e) => {
  if (e.target === els.guessModal) els.guessModal.classList.add('hidden');
});

let guessSearchTimer = null;
els.guessSearch.addEventListener('input', () => {
  clearTimeout(guessSearchTimer);
  guessSearchTimer = setTimeout(runGuessSearch, 160);
});
els.guessSearch.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    const text = els.guessSearch.value.trim();
    if (text) submitGuess(text);
  }
});

async function runGuessSearch() {
  const mode = app.view && app.view.round ? app.view.round.mode : 'animal';
  const q = els.guessSearch.value.trim();
  try {
    const data = await api(`/api/search?mode=${mode}&q=${encodeURIComponent(q)}`);
    els.guessResults.innerHTML = data.results
      .map((n) => `<button type="button" class="result-item" data-name="${escapeHtml(n)}">${escapeHtml(n)}</button>`)
      .join('') || '<p class="empty">No matches — press Enter to guess what you typed.</p>';
  } catch (err) {
    els.guessResults.innerHTML = `<p class="empty">${escapeHtml(err.message)}</p>`;
  }
}

els.guessResults.addEventListener('click', (e) => {
  const btn = e.target.closest('.result-item');
  if (btn) submitGuess(btn.dataset.name);
});

async function submitGuess(text) {
  if (app.busy) return;
  app.busy = true;
  try {
    const data = await api('/api/round/guess', {
      method: 'POST',
      body: JSON.stringify({ code: app.roomCode, playerId: app.playerId, text }),
    });
    els.guessModal.classList.add('hidden');
    afterLocalAction(data.view);
    if (data.correct) toast('🎉 Correct! You got it!', 3000);
    else toast(`Not “${text}” — keep going!`, 2200);
  } catch (err) {
    toast(err.message);
  } finally {
    app.busy = false;
  }
}

// --------------------------------------------------------------------------
// Keeper: answer + reveal
// --------------------------------------------------------------------------

function renderAnswerButtons() {
  els.answerButtons.innerHTML = ANSWER_BUTTONS.map(
    (b) => `<button type="button" class="answer-btn" data-a="${b.code}">${escapeHtml(b.label)}</button>`
  ).join('');
}

els.answerButtons.addEventListener('click', async (e) => {
  const btn = e.target.closest('.answer-btn');
  if (!btn || app.busy) return;
  app.busy = true;
  const text = els.replyInput.value.trim();
  try {
    const data = await api('/api/round/answer', {
      method: 'POST',
      body: JSON.stringify({ code: app.roomCode, playerId: app.playerId, answer: btn.dataset.a, text }),
    });
    els.replyInput.value = '';
    afterLocalAction(data.view);
  } catch (err) {
    toast(err.message);
  } finally {
    app.busy = false;
  }
});

els.replyForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  const text = els.replyInput.value.trim();
  if (!text || app.busy) return;
  app.busy = true;
  try {
    const data = await api('/api/round/answer', {
      method: 'POST',
      body: JSON.stringify({ code: app.roomCode, playerId: app.playerId, answer: null, text }),
    });
    els.replyInput.value = '';
    afterLocalAction(data.view);
  } catch (err) {
    toast(err.message);
  } finally {
    app.busy = false;
  }
});

els.btnReveal.addEventListener('click', async () => {
  if (app.busy) return;
  if (!confirm('Reveal the answer to your partner?')) return;
  app.busy = true;
  try {
    const data = await api('/api/round/reveal', {
      method: 'POST',
      body: JSON.stringify({ code: app.roomCode, playerId: app.playerId }),
    });
    afterLocalAction(data.view);
  } catch (err) {
    toast(err.message);
  } finally {
    app.busy = false;
  }
});

// --------------------------------------------------------------------------
// Round start (idle + next)
// --------------------------------------------------------------------------

async function newRound() {
  if (app.busy) return;
  app.busy = true;
  try {
    const data = await api('/api/round/new', {
      method: 'POST',
      body: JSON.stringify({ code: app.roomCode, playerId: app.playerId }),
    });
    app.secretCollapsed = false;
    afterLocalAction(data.view);
  } catch (err) {
    toast(err.message);
  } finally {
    app.busy = false;
  }
}

els.btnNewRound.addEventListener('click', newRound);
els.btnNextRound.addEventListener('click', newRound);

// A local action already returned a fresh view — apply it and reset the
// change-trackers so the very next poll doesn't re-toast our own move.
function afterLocalAction(view) {
  app.lastMsgCount = view.round ? view.round.messages.length : 0;
  app.lastStatus = view.round ? view.round.status : null;
  applyView(view);
}

// --------------------------------------------------------------------------
// Live sync polling (mirrors Wurdle: self-rescheduling, AbortController,
// paused off-screen, errors swallowed so the loop never dies)
// --------------------------------------------------------------------------

let polling = false;
let pollTimer = null;

function startPolling() {
  if (polling) return;
  polling = true;
  scheduleNextPoll(0);
}

function stopPolling() {
  polling = false;
  if (pollTimer) {
    clearTimeout(pollTimer);
    pollTimer = null;
  }
}

function scheduleNextPoll(delay) {
  if (!polling) return;
  pollTimer = setTimeout(runPoll, delay);
}

async function runPoll() {
  if (!polling) return;
  const onRoom = !els.viewRoom.classList.contains('hidden');
  if (onRoom && app.roomCode && !document.hidden && !app.busy) {
    try {
      await pollOnce();
    } catch (_) {
      /* transient drop (Tailscale/DERP/cellular) — ignore; keep looping */
    }
  }
  scheduleNextPoll(2000);
}

async function pollOnce() {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 5000);
  let data;
  try {
    data = await api(`/api/room?code=${encodeURIComponent(app.roomCode)}&playerId=${encodeURIComponent(app.playerId)}`, {
      signal: ctrl.signal,
    });
  } finally {
    clearTimeout(timer);
  }

  const view = data && data.view;
  if (!view || app.busy) return;
  if (view.rev === app.rev) return; // nothing changed since last look

  announceChanges(view);
  applyView(view);
}

// Toast the partner's moves (not our own, which are applied locally).
function announceChanges(view) {
  const round = view.round;
  const status = round ? round.status : null;
  const msgCount = round ? round.messages.length : 0;
  const prevStatus = app.lastStatus;
  const prevCount = app.lastMsgCount;

  if (round) {
    const myRole = round.yourRole;
    if (status !== prevStatus) {
      if (status === 'setup') toast('New round! ' + (myRole === 'keeper' ? 'Pick a secret.' : 'Partner is choosing…'), 2600);
      else if (status === 'active' && prevStatus === 'setup' && myRole === 'guesser') toast('Secret is set — start asking! 🔍', 2600);
      else if (status === 'conceded') toast(myRole === 'keeper' ? '🏳️ Partner gave up — reveal the answer!' : 'You gave up — waiting for the reveal…', 2800);
      else if (status === 'won') toast('🎉 Solved! It was ' + (round.secret ? round.secret.name : '') + '.', 3200);
      else if (status === 'gaveup') toast('Round ended — it was ' + (round.secret ? round.secret.name : '') + '.', 3200);
    } else if (msgCount > prevCount && status === 'active') {
      // New chat message from the partner.
      const last = round.messages[round.messages.length - 1];
      if (last && last.authorId && last.authorId !== app.playerId) {
        if (last.kind === 'question') toast('Partner asked a question 💬', 2000);
        else if (last.kind === 'answer') {
          const lbl = last.answer ? (ANSWER_LABELS[last.answer] || '') : 'replied';
          toast('Partner answered: ' + lbl, 2000);
        }
      }
    }
  }

  app.lastStatus = status;
  app.lastMsgCount = msgCount;
}

// --------------------------------------------------------------------------
// Stats
// --------------------------------------------------------------------------

async function openStats() {
  if (!app.roomCode) return openSetup();
  showView('stats');
  $('stats-content').innerHTML = '<p class="spinner">Loading…</p>';
  try {
    const data = await api(`/api/stats?code=${encodeURIComponent(app.roomCode)}`);
    renderStats(data.stats);
  } catch (err) {
    $('stats-content').innerHTML = `<p class="empty">${escapeHtml(err.message)}</p>`;
  }
}

function renderStats(stats) {
  const cards = stats.players
    .map((p) => {
      const flame = p.currentStreak > 0 ? '🔥' : '🌱';
      return (
        `<div class="stat-card">` +
        `<div class="name">${escapeHtml(p.name)}</div>` +
        `<div class="stat-big">${flame} ${p.currentStreak}</div>` +
        `<div class="stat-big-label">win streak</div>` +
        `<div class="stat-row"><span>Best streak</span><b>${p.bestStreak}</b></div>` +
        `<div class="stat-row"><span>Solved</span><b>${p.solved}/${p.played}${p.played ? ` (${p.winRate}%)` : ''}</b></div>` +
        `<div class="stat-row"><span>Fewest Qs</span><b>${p.fewestQuestions == null ? '—' : p.fewestQuestions}</b></div>` +
        `<div class="stat-row"><span>Avg Qs</span><b>${p.avgQuestions == null ? '—' : p.avgQuestions}</b></div>` +
        `</div>`
      );
    })
    .join('');

  let html = stats.players.length ? `<div class="stats-players">${cards}</div>` : '';

  html += '<h3 class="stats-h">Round history</h3>';
  if (!stats.history.length) {
    html += '<p class="empty">No finished rounds yet. Play one!</p>';
  } else {
    html += stats.history
      .map((h) => {
        const emoji = MODE_EMOJI[h.mode] || '';
        const badge = h.result === 'won'
          ? `<span class="badge won">solved · ${h.questionCount}Q</span>`
          : '<span class="badge gaveup">gave up</span>';
        let when = '';
        try { when = new Date(h.endedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' · ' + fmtTime(h.endedAt); } catch (_) {}
        const nameHtml = h.secretName
          ? `<a class="ext" href="${imagesUrl(h.secretName)}">${escapeHtml(h.secretName)}</a>`
          : '?';
        return (
          `<div class="hist-item"><div class="hist-left">` +
          `<div class="hist-secret"><span class="mode-emoji">${emoji}</span> ${nameHtml}</div>` +
          `<div class="hist-meta">${escapeHtml(h.guesserName)} guessed · kept by ${escapeHtml(h.keeperName)} · ${when}</div>` +
          `</div><div class="hist-right">${badge}</div></div>`
        );
      })
      .join('');
  }

  html += `<div class="stats-version">APGG · live · ${escapeHtml(APP_VERSION)}</div>`;
  $('stats-content').innerHTML = html;
}

// --------------------------------------------------------------------------
// Turn notifications (ntfy): each player subscribes to their own private topic
// in the free ntfy app; the server pings it when it's their turn.
// --------------------------------------------------------------------------

function openNotify() {
  if (!app.roomCode || !app.playerId) {
    toast('Create or join a room first');
    return openSetup();
  }
  const you = app.view && app.view.you;
  renderNotify({ enabled: !!(you && you.notifyOn), topic: (you && you.ntfyTopic) || null });
  els.notifyModal.classList.remove('hidden');
}

function renderNotify(state) {
  const intro =
    '<p class="modal-sub">Get a buzz on your phone when it’s your turn — even with APGG closed. ' +
    'Powered by the free, no-account <b>ntfy</b> app.</p>';

  if (!state.enabled || !state.topic) {
    els.notifyBody.innerHTML =
      intro +
      '<button id="notify-on" class="primary" style="width:100%">Turn on notifications</button>';
    $('notify-on').addEventListener('click', notifyTurnOn);
    return;
  }

  const topic = state.topic;
  els.notifyBody.innerHTML =
    intro +
    '<div class="notify-steps">' +
    '<div class="notify-step"><b>1.</b> Install the <b>ntfy</b> app (Google Play / App Store — free).</div>' +
    '<div class="notify-step"><b>2.</b> In ntfy, tap <b>+</b> and subscribe to this exact topic:</div>' +
    `<button id="notify-topic" class="notify-topic" title="Tap to copy">${escapeHtml(topic)} ⧉</button>` +
    `<div class="notify-step"><b>3.</b> Tap <b>Send test</b> to confirm it buzzes.</div>` +
    '</div>' +
    `<a class="ext notify-weblink" href="https://ntfy.sh/${encodeURIComponent(topic)}">Or open ntfy.sh/${escapeHtml(topic)} in a browser ↗</a>` +
    '<div class="notify-actions">' +
    '<button id="notify-test" class="primary">Send test</button>' +
    '<button id="notify-off" class="ghost">Turn off</button>' +
    '</div>';

  $('notify-topic').addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(topic); toast('Copied topic'); }
    catch (_) { toast(topic); }
  });
  $('notify-test').addEventListener('click', notifyTest);
  $('notify-off').addEventListener('click', notifyTurnOff);
}

async function notifyApi(action) {
  return api('/api/notify/' + action, {
    method: 'POST',
    body: JSON.stringify({ code: app.roomCode, playerId: app.playerId }),
  });
}

async function notifyTurnOn() {
  try {
    const data = await notifyApi('setup');
    if (app.view && app.view.you) { app.view.you.notifyOn = true; app.view.you.ntfyTopic = data.topic; }
    renderNotify({ enabled: true, topic: data.topic });
    toast('Notifications on — subscribe in the ntfy app');
  } catch (err) { toast(err.message); }
}

async function notifyTurnOff() {
  try {
    await notifyApi('disable');
    if (app.view && app.view.you) app.view.you.notifyOn = false;
    renderNotify({ enabled: false, topic: app.view && app.view.you ? app.view.you.ntfyTopic : null });
    toast('Notifications off');
  } catch (err) { toast(err.message); }
}

async function notifyTest() {
  try {
    await notifyApi('test');
    toast('Test sent — check your phone’s notifications');
  } catch (err) { toast(err.message); }
}

// --------------------------------------------------------------------------
// Theme
// --------------------------------------------------------------------------

function currentTheme() {
  return document.documentElement.getAttribute('data-theme') === 'light' ? 'light' : 'dark';
}

function applyTheme(theme) {
  const t = theme === 'light' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', t);
  try { localStorage.setItem('apggTheme', t); } catch (_) {}
  if (els.btnTheme) els.btnTheme.textContent = t === 'dark' ? '☀️' : '🌙';
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta) meta.setAttribute('content', t === 'light' ? '#ffffff' : '#0f1411');
}

// --------------------------------------------------------------------------
// Wiring
// --------------------------------------------------------------------------

applyTheme(currentTheme());
renderAnswerButtons();

els.btnTheme.addEventListener('click', () => applyTheme(currentTheme() === 'dark' ? 'light' : 'dark'));
els.btnMenu.addEventListener('click', openSetup);
els.navPlay.addEventListener('click', () => {
  if (app.roomCode) { showView('room'); startPolling(); }
  else openSetup();
});
els.navStats.addEventListener('click', openStats);
els.navNotify.addEventListener('click', openNotify);
els.notifyClose.addEventListener('click', () => els.notifyModal.classList.add('hidden'));
els.notifyModal.addEventListener('click', (e) => {
  if (e.target === els.notifyModal) els.notifyModal.classList.add('hidden');
});

// External "see images of …" links (secret/answer name, history) — route every
// click through openExternal so it works inside the Capacitor app too.
document.addEventListener('click', (e) => {
  const a = e.target.closest('a.ext');
  if (!a) return;
  e.preventDefault();
  openExternal(a.href);
});

els.roomCodeChip.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(app.roomCode);
    toast(`Copied ${app.roomCode}`);
  } catch (_) {
    toast(`Room code: ${app.roomCode}`);
  }
});

document.addEventListener('visibilitychange', () => {
  if (document.hidden) stopPolling();
  else if (!els.viewRoom.classList.contains('hidden') && app.roomCode) startPolling();
});

// --------------------------------------------------------------------------
// Boot
// --------------------------------------------------------------------------

(async function init() {
  if (app.roomCode && app.playerId) {
    try {
      const data = await api(`/api/room?code=${encodeURIComponent(app.roomCode)}&playerId=${encodeURIComponent(app.playerId)}`);
      if (data.view && data.view.you) {
        enterRoom(data.view);
        return;
      }
      // Room exists but we're not a known member — rejoin by stored name.
      if (data.view && app.playerName) {
        const rejoin = await api('/api/room/join', {
          method: 'POST',
          body: JSON.stringify({ code: app.roomCode, name: app.playerName, playerId: app.playerId }),
        });
        persistIdentity(rejoin.code, rejoin.playerId, app.playerName);
        enterRoom(rejoin.view);
        return;
      }
    } catch (_) {
      /* room gone or server unreachable — fall through to setup */
    }
  }
  openSetup();
})();
