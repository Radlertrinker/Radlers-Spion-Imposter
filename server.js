'use strict';
/*
 * Radlers Spion & Imposter – Server
 * Express liefert das Frontend aus, Socket.IO übernimmt die Echtzeit-Kommunikation.
 * Der Server ist die einzige Quelle der Wahrheit: Rollen, geheime Begriffe,
 * Reihenfolge, Abstimmung und Ergebnis werden nur hier festgelegt.
 * Jeder Spieler bekommt nur das zu sehen, was er sehen darf.
 */

const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const { Server } = require('socket.io');
const QRCode = require('qrcode');

// ------------------------------------------------------------------
// Konfiguration
// ------------------------------------------------------------------
const PORT = Number(process.env.PORT) || 3000;
const HOST_PIN = String(process.env.HOST_PIN || '').trim();
const MAX_ROOMS = Number(process.env.MAX_ROOMS) || 20;
const HUB_URL = /^https?:\/\/[^\s"'<>]+$/.test(String(process.env.HUB_URL || '')) ? String(process.env.HUB_URL) : '';
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const CUSTOM_FILE = path.join(DATA_DIR, 'eigene-kategorien.json');

const MIN_PLAYERS = 3;
const MAX_PLAYERS = 20;
const MAX_WAITING = 10;
const MAX_NAME = 20;
const MAX_TERM = 40;
const MAX_CAT_NAME = 40;
const MAX_TERMS_PER_CAT = 200;
const MIN_TERMS_PER_CAT = 3;
const MAX_CUSTOM_CATS = 100;
const MAX_SPIES = 5;

const TIMER_OPTIONS = [0, 1, 2, 3, 4, 5, 6, 8, 10, 12, 15]; // Minuten, 0 = aus
const ROUND_OPTIONS = [1, 2, 3, 4, 5];

const ROOM_IDLE_MS = 3 * 60 * 60 * 1000;    // 3 h ohne jede Aktion -> löschen
const ROOM_EMPTY_MS = 15 * 60 * 1000;       // 15 min niemand verbunden -> löschen
const ADMIN_GRACE_MS = 45 * 1000;           // so lange darf der Spielleiter offline sein
const TURN_GRACE_MS = 20 * 1000;            // so lange wartet man auf eine:n Fragende:n offline

const PIN_MAX_FAILS = 6;
const PIN_BLOCK_MS = 10 * 60 * 1000;

// ------------------------------------------------------------------
// Hilfsfunktionen
// ------------------------------------------------------------------
const CONTROL_CHARS = new RegExp('[\\u0000-\\u001f\\u007f-\\u009f\\u200b-\\u200f\\u2028-\\u202e\\u2060-\\u2069\\ufeff]', 'g');

/** Text säubern: Steuerzeichen raus, Leerraum zusammenfassen, trimmen, kürzen. */
function cleanText(value, max) {
  let s = String(value == null ? '' : value).normalize('NFC').replace(CONTROL_CHARS, '');
  s = s.replace(/\s+/g, ' ').trim();
  const chars = Array.from(s);
  if (chars.length > max) s = chars.slice(0, max).join('').trim();
  return s;
}

/** Vergleichsform: Groß-/Kleinschreibung und Leerzeichen am Rand egal. */
const norm = (s) => cleanText(s, 200).toLocaleLowerCase('de-DE');

const newId = (bytes = 6) => crypto.randomBytes(bytes).toString('hex');

function shuffle(arr) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const pick = (arr) => arr[crypto.randomInt(arr.length)];

function pinMatches(input) {
  if (!HOST_PIN) return false;
  const a = crypto.createHash('sha256').update(String(input || '').trim()).digest();
  const b = crypto.createHash('sha256').update(HOST_PIN).digest();
  return crypto.timingSafeEqual(a, b);
}

/** Vorschlag für die Anzahl der Spione/Imposter je nach Spielerzahl. */
function suggestedSpies(n) {
  if (n >= 13) return 3;
  if (n >= 7) return 2;
  return 1;
}
/** Höchstens so viele Spione, dass die Gruppe klar in der Mehrheit bleibt. */
const maxSpiesFor = (n) => Math.max(1, Math.min(MAX_SPIES, Math.floor((n - 1) / 2)));

// ------------------------------------------------------------------
// Kategorien
// ------------------------------------------------------------------
function cleanTerms(list) {
  const out = [];
  const seen = new Set();
  for (const t of Array.isArray(list) ? list : []) {
    const c = cleanText(t, MAX_TERM);
    if (!c || seen.has(norm(c))) continue;
    seen.add(norm(c));
    out.push(c);
    if (out.length >= MAX_TERMS_PER_CAT) break;
  }
  return out;
}

function loadStandardCats() {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'kategorien.json'), 'utf8'));
    const out = [];
    const seen = new Set();
    (Array.isArray(raw) ? raw : []).forEach((c, i) => {
      const name = cleanText(c && c.name, MAX_CAT_NAME);
      const begriffe = cleanTerms(c && c.begriffe);
      if (!name || begriffe.length < MIN_TERMS_PER_CAT) return;
      let id = 'std-' + (cleanText(c.id, 30).replace(/[^a-z0-9-]/gi, '') || i + 1);
      if (seen.has(id)) id += '-' + (i + 1);
      seen.add(id);
      out.push({ id, name, begriffe, custom: false });
    });
    return out;
  } catch (err) {
    console.error('kategorien.json konnte nicht gelesen werden:', err.message);
    return [];
  }
}

function loadCustomCats() {
  try {
    if (!fs.existsSync(CUSTOM_FILE)) return [];
    const raw = JSON.parse(fs.readFileSync(CUSTOM_FILE, 'utf8'));
    return (Array.isArray(raw) ? raw : [])
      .map((c) => ({
        id: /^eigen-[a-f0-9]{8}$/.test(String(c && c.id)) ? c.id : `eigen-${newId(4)}`,
        name: cleanText(c && c.name, MAX_CAT_NAME),
        begriffe: cleanTerms(c && c.begriffe),
        custom: true,
      }))
      .filter((c) => c.name && c.begriffe.length);
  } catch (err) {
    console.error('Eigene Kategorien konnten nicht gelesen werden:', err.message);
    return [];
  }
}

function saveCustomCats() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const tmp = CUSTOM_FILE + '.tmp';
    const data = customCats.map((c) => ({ id: c.id, name: c.name, begriffe: c.begriffe }));
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, CUSTOM_FILE);
    return true;
  } catch (err) {
    console.error('Eigene Kategorien konnten nicht gespeichert werden:', err.message);
    return false;
  }
}

const STD_CATS = loadStandardCats();
let customCats = loadCustomCats();
console.log(`${STD_CATS.length} Standardkategorien und ${customCats.length} eigene Kategorien geladen.`);

const allCats = () => STD_CATS.concat(customCats);
const findCat = (id) => allCats().find((c) => c.id === id);
const usableCat = (c) => c && c.begriffe.length >= MIN_TERMS_PER_CAT;

// ------------------------------------------------------------------
// Räume & Spieler
// ------------------------------------------------------------------
/** @type {Map<string, any>} */
const rooms = new Map();
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ'; // ohne I und O (Verwechslung mit 1/0)

function newRoomCode() {
  for (;;) {
    let c = '';
    for (let i = 0; i < 4; i++) c += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
    if (!rooms.has(c)) return c;
  }
}

function defaultSettings() {
  return {
    mode: 'spion',          // spion | imposter
    hostPlays: true,        // Spielleiter spielt selbst mit
    spyAuto: true,          // Anzahl Spione automatisch vorschlagen
    spyCount: 1,
    timerSpion: 8,          // Minuten Fragerunde (0 = ohne Timer)
    timerImposter: 2,       // Minuten Diskussion nach den Wortrunden (0 = ohne Timer)
    rounds: 2,              // Wortrunden vor der Abstimmung (Imposter)
    hint: 'kategorie',      // Imposter sieht: kategorie | nichts
    cats: STD_CATS.map((c) => c.id),
  };
}

function createRoom() {
  const now = Date.now();
  const room = {
    code: newRoomCode(),
    created: now,
    lastActive: now,
    emptySince: null,
    phase: 'lobby', // lobby | reveal | play | discuss | vote | guess | result
    players: [],
    adminId: null,
    settings: defaultSettings(),
    usedTerms: new Set(),
    roundNo: 0,
    round: null,
    history: [], // kurze Liste der letzten Runden (wer hat gewonnen)
  };
  rooms.set(room.code, room);
  return room;
}

// Spieler-Icons (Bier-Etiketten) wie in den anderen Radler-Spielen
const BIER_IDS = new Set(['becks', 'krombacher', 'bitburger', 'warsteiner', 'paulaner', 'erdinger', 'veltins', 'radeberger', 'jever', 'franziskaner', 'augustiner', 'hasseroeder', 'rothaus', 'flens', 'spaten', 'loewenbraeu', 'tegernseer', 'stoertebeker', 'goesser', 'chiemseer', 'oettinger', 'stiegl', 'koenig', 'diebels', 'holsten', 'astra', 'koestritzer', 'wernesgruener', 'hackerpschorr', 'hofbraeu', 'ayinger', 'andechser', 'licher', 'einbecker', 'karlsberg', 'gaffel', 'frueh', 'schneider', 'zipfer']);
const cleanAvatar = (a) => (typeof a === 'string' && BIER_IDS.has(a) ? a : '');

function newPlayer(name, key, status, avatar) {
  return {
    id: newId(),
    key,
    name,
    avatar: cleanAvatar(avatar),
    status, // active | waiting
    connected: false,
    socketId: null,
    disconnectedAt: null,
  };
}

const findPlayer = (room, id) => room.players.find((p) => p.id === id);
const nameOf = (room, id) => { const p = findPlayer(room, id); return p ? p.name : '?'; };
const nameTaken = (room, name, exceptId) =>
  room.players.some((p) => p.id !== exceptId && p.name.toLocaleLowerCase('de-DE') === name.toLocaleLowerCase('de-DE'));

/** Wer würde bei einem Start mitspielen (aktiv, verbunden, ggf. ohne Spielleiter)? */
function wouldPlay(room) {
  return room.players.filter((p) => p.status === 'active' && p.connected && (room.settings.hostPlays || p.id !== room.adminId));
}

function effectiveSpyCount(room, n) {
  const s = room.settings;
  const want = s.spyAuto ? suggestedSpies(n) : s.spyCount;
  return Math.max(1, Math.min(want, maxSpiesFor(n)));
}

// ------------------------------------------------------------------
// Rundenablauf
// ------------------------------------------------------------------
const inRound = (room, id) => !!(room.round && room.round.players.includes(id));
const isSpy = (room, id) => !!(room.round && room.round.spies.includes(id));

/** Zieht einen Begriff, der in dieser Sitzung noch nicht dran war. */
function drawTerm(room) {
  const cats = room.settings.cats.map(findCat).filter(usableCat);
  if (!cats.length) return null;
  const pool = [];
  for (const c of cats) for (const t of c.begriffe) if (!room.usedTerms.has(`${c.id}|${norm(t)}`)) pool.push({ cat: c, term: t });
  let choice;
  if (pool.length) {
    // Erst die Kategorie gleichmäßig wählen, dann den Begriff – so kommen kleine Kategorien nicht zu kurz
    const catIds = [...new Set(pool.map((x) => x.cat.id))];
    const cid = pick(catIds);
    choice = pick(pool.filter((x) => x.cat.id === cid));
  } else {
    // Alle Begriffe verbraucht: Liste für diese Kategorien wieder freigeben
    for (const c of cats) for (const t of c.begriffe) room.usedTerms.delete(`${c.id}|${norm(t)}`);
    const c = pick(cats);
    choice = { cat: c, term: pick(c.begriffe) };
  }
  room.usedTerms.add(`${choice.cat.id}|${norm(choice.term)}`);
  return choice;
}

function startRound(room) {
  const s = room.settings;
  const players = wouldPlay(room);
  // Aktive, aber gerade nicht verbundene Spieler kommen auf die Warteliste
  room.players.forEach((p) => { if (p.status === 'active' && !p.connected) p.status = 'waiting'; });
  const drawn = drawTerm(room);
  if (!drawn) return { error: 'Bitte mindestens eine Kategorie mit Begriffen auswählen.' };
  const ids = players.map((p) => p.id);
  const spyN = effectiveSpyCount(room, ids.length);
  const spies = shuffle(ids).slice(0, spyN);
  room.roundNo += 1;
  room.round = {
    no: room.roundNo,
    mode: s.mode,
    hint: s.hint,
    catId: drawn.cat.id,
    catName: drawn.cat.name,
    // Für die Rateliste: alle Begriffe, die in Frage kommen
    guessCats: s.mode === 'imposter' && s.hint === 'kategorie' ? [drawn.cat.id] : s.cats.slice(),
    term: drawn.term,
    players: ids,
    spies,
    seen: new Set(),
    // Spion
    asker: pick(ids),
    lastAsker: null,
    lastPair: null,
    questions: 0,
    askerSince: Date.now(),
    // Imposter
    order: shuffle(ids),
    turn: 0,
    roundIdx: 0,
    roundsTotal: s.rounds,
    // Timer
    timerMin: s.mode === 'spion' ? s.timerSpion : s.timerImposter,
    endsAt: null,
    // Abstimmung
    voteNo: 0,
    votes: new Map(),
    candidates: null,
    runoff: false,
    banner: null,
    voteLog: [],
    caught: [],
    // Raten
    guessers: [],
    guesses: new Map(),
    earlyGuess: null,
    result: null,
  };
  room.phase = 'reveal';
  return { ok: true };
}

/** Alle haben ihre Karte angeschaut -> Spiel beginnt. */
function beginPlay(room) {
  const r = room.round;
  room.phase = 'play';
  r.askerSince = Date.now();
  if (r.mode === 'spion' && r.timerMin > 0) r.endsAt = Date.now() + r.timerMin * 60000;
  else r.endsAt = null;
}

function maybeAllSeen(room) {
  if (room.phase !== 'reveal') return;
  const r = room.round;
  const need = r.players.filter((id) => { const p = findPlayer(room, id); return p && p.connected; });
  if (need.length && need.every((id) => r.seen.has(id))) beginPlay(room);
}

/** Imposter: nächste Person ist dran; nach der letzten Wortrunde wird diskutiert. */
function advanceTurn(room) {
  const r = room.round;
  r.turn += 1;
  if (r.turn >= r.order.length) {
    r.turn = 0;
    r.roundIdx += 1;
    if (r.roundIdx >= r.roundsTotal) {
      beginDiscuss(room);
      return;
    }
  }
}

function beginDiscuss(room) {
  const r = room.round;
  room.phase = 'discuss';
  r.endsAt = r.timerMin > 0 ? Date.now() + r.timerMin * 60000 : null;
}

function beginVote(room, candidates, banner) {
  const r = room.round;
  room.phase = 'vote';
  r.endsAt = null;
  r.voteNo += 1;
  r.votes = new Map();
  r.candidates = candidates || null;
  r.runoff = !!candidates;
  r.banner = banner || null;
}

/** Wer darf abstimmen? Alle Mitspieler außer bereits enttarnten Spionen. */
const voters = (room) => room.round.players.filter((id) => !room.round.caught.includes(id) && findPlayer(room, id));
/** Wer kann gewählt werden? */
function candidatesOf(room) {
  const r = room.round;
  const base = r.players.filter((id) => !r.caught.includes(id) && findPlayer(room, id));
  return r.candidates ? base.filter((id) => r.candidates.includes(id)) : base;
}

function maybeAllVoted(room) {
  if (room.phase !== 'vote') return;
  const r = room.round;
  const vs = voters(room);
  if (vs.length && vs.every((id) => r.votes.has(id))) tally(room);
}

function tally(room) {
  const r = room.round;
  const counts = new Map();
  for (const [voter, target] of r.votes) {
    if (!findPlayer(room, voter) || !findPlayer(room, target)) continue;
    counts.set(target, (counts.get(target) || 0) + 1);
  }
  const list = [...counts.entries()].map(([id, n]) => ({ id, name: nameOf(room, id), n })).sort((a, b) => b.n - a.n);
  const max = list.length ? list[0].n : 0;
  const leaders = list.filter((x) => x.n === max).map((x) => x.id);
  const entry = { no: r.voteNo, runoff: r.runoff, counts: list, accused: null, wasSpy: null };
  r.voteLog.push(entry);

  if (!list.length) {
    finishRound(room, 'spies', 'novotes');
    return;
  }
  if (leaders.length > 1) {
    if (!r.runoff) {
      beginVote(room, leaders, { type: 'tie', names: leaders.map((id) => nameOf(room, id)) });
      return;
    }
    finishRound(room, 'spies', 'tie');
    return;
  }
  const accused = leaders[0];
  entry.accused = { id: accused, name: nameOf(room, accused) };
  entry.wasSpy = r.spies.includes(accused);
  if (!entry.wasSpy) {
    finishRound(room, 'spies', 'innocent');
    return;
  }
  r.caught.push(accused);
  const remaining = r.spies.filter((id) => !r.caught.includes(id) && findPlayer(room, id));
  if (remaining.length) {
    beginVote(room, null, { type: 'found', name: nameOf(room, accused), remaining: remaining.length, label: r.mode === 'spion' ? 'Spion' : 'Imposter' });
    return;
  }
  // Alle entlarvt: Sie dürfen noch den Begriff raten
  room.phase = 'guess';
  r.guessers = r.caught.filter((id) => findPlayer(room, id));
  r.guesses = new Map();
  if (!r.guessers.length) finishRound(room, 'group', 'caught');
}

function maybeAllGuessed(room) {
  if (room.phase !== 'guess') return;
  const r = room.round;
  const gs = r.guessers.filter((id) => findPlayer(room, id));
  if (gs.every((id) => r.guesses.has(id))) {
    const right = [...r.guesses.values()].some((g) => g.correct);
    finishRound(room, right ? 'spies' : 'group', right ? 'caughtGuessRight' : 'caughtGuessWrong');
  }
}

function finishRound(room, winner, reason) {
  const r = room.round;
  room.phase = 'result';
  r.endsAt = null;
  r.result = { winner, reason };
  room.history.unshift({ no: r.no, mode: r.mode, winner, term: r.term });
  room.history = room.history.slice(0, 10);
}

/** Begriffe, aus denen der Spion/Imposter beim Raten auswählt. */
function guessListFor(room) {
  const r = room.round;
  const out = [];
  for (const id of r.guessCats) {
    const c = findCat(id);
    if (!c) continue;
    out.push({ cat: c.name, terms: c.begriffe.slice().sort((a, b) => a.localeCompare(b, 'de')) });
  }
  // Der gesuchte Begriff muss immer dabei sein (falls die Kategorie inzwischen geändert wurde)
  if (!out.some((g) => g.terms.some((t) => norm(t) === norm(r.term)))) out.push({ cat: r.catName, terms: [r.term] });
  return out;
}

/** Spieler verlässt mitten in der Runde: Runde so gut wie möglich weiterführen. */
function onPlayerGone(room, pid) {
  const r = room.round;
  if (!r || room.phase === 'lobby' || room.phase === 'result') return;
  if (!r.players.includes(pid)) return;
  if (r.spies.includes(pid)) {
    const left = r.spies.filter((id) => id !== pid && findPlayer(room, id) && !r.caught.includes(id));
    if (!left.length && room.phase !== 'guess') {
      finishRound(room, 'group', 'spyLeft');
      return;
    }
  }
  const alive = r.players.filter((id) => id !== pid && findPlayer(room, id));
  if (alive.length < 2) { finishRound(room, 'group', 'aborted'); return; }
  if (room.phase === 'reveal') maybeAllSeen(room);
  if (room.phase === 'play' && r.mode === 'spion' && r.asker === pid) { r.asker = pick(alive); r.lastAsker = null; r.askerSince = Date.now(); }
  if (room.phase === 'play' && r.mode === 'imposter') {
    const cur = r.order[r.turn];
    const idx = r.order.indexOf(pid);
    r.order = r.order.filter((id) => id !== pid);
    if (idx < r.turn) r.turn -= 1;
    if (cur === pid && r.turn >= r.order.length) { r.turn = r.order.length - 1; advanceTurn(room); }
  }
  if (room.phase === 'vote') {
    r.votes.delete(pid);
    for (const [v, t] of r.votes) if (t === pid) r.votes.delete(v);
    maybeAllVoted(room);
  }
  if (room.phase === 'guess') maybeAllGuessed(room);
}

// ------------------------------------------------------------------
// Sicht eines einzelnen Spielers (nur das, was er sehen darf!)
// ------------------------------------------------------------------
function catSummary(c) {
  return { id: c.id, name: c.name, count: c.begriffe.length, custom: c.custom };
}

function viewFor(room, p) {
  const isAdmin = room.adminId === p.id;
  const s = room.settings;
  const playing = wouldPlay(room).length;
  const v = {
    code: room.code,
    phase: room.phase,
    now: Date.now(),
    me: { id: p.id, name: p.name, avatar: p.avatar || '', status: p.status, isAdmin },
    players: room.players.map((x) => ({
      id: x.id,
      name: x.name,
      avatar: x.avatar || '',
      connected: x.connected,
      status: x.status,
      isAdmin: x.id === room.adminId,
      inRound: inRound(room, x.id),
    })),
    limits: { min: MIN_PLAYERS, max: MAX_PLAYERS, name: MAX_NAME, term: MAX_TERM, catName: MAX_CAT_NAME, terms: MAX_TERMS_PER_CAT, minTerms: MIN_TERMS_PER_CAT },
    settings: {
      ...s,
      playing,
      spySuggest: suggestedSpies(playing),
      spyMax: maxSpiesFor(Math.max(playing, MIN_PLAYERS)),
      spyEffective: effectiveSpyCount(room, Math.max(playing, MIN_PLAYERS)),
    },
    options: { timers: TIMER_OPTIONS, rounds: ROUND_OPTIONS },
    cats: allCats().map(catSummary),
    history: room.history,
  };
  if (room.phase === 'lobby' && isAdmin) {
    // Nur der Spielleiter bekommt die Begriffe eigener Kategorien zum Bearbeiten
    v.customTerms = Object.fromEntries(customCats.map((c) => [c.id, c.begriffe]));
  }
  const r = room.round;
  if (!r || room.phase === 'lobby') return v;

  const mine = r.players.includes(p.id);
  const spy = mine && r.spies.includes(p.id);
  const label = r.mode === 'spion' ? 'Spion' : 'Imposter';
  v.round = {
    no: r.no,
    mode: r.mode,
    hint: r.hint,
    label,
    players: r.players.filter((id) => findPlayer(room, id)),
    spyCount: r.spies.length,
    seen: [...r.seen],
    timerMin: r.timerMin,
    endsAt: r.endsAt,
    caught: r.caught.map((id) => ({ id, name: nameOf(room, id) })),
    cats: r.guessCats.map((id) => { const c = findCat(id); return c ? c.name : null; }).filter(Boolean),
  };

  // Geheime Karte
  if (mine) {
    if (spy) {
      v.round.secret = { spy: true, label, cat: r.mode === 'imposter' && r.hint === 'kategorie' ? r.catName : null, mates: null };
    } else {
      v.round.secret = { spy: false, term: r.term, cat: r.catName };
    }
  } else if (p.id === room.adminId) {
    // Spielleiter spielt nicht mit: sieht alles (verdeckt)
    v.round.secret = { host: true, term: r.term, cat: r.catName, spies: r.spies.map((id) => nameOf(room, id)), label };
  }

  if (r.mode === 'spion') {
    v.round.asker = r.asker;
    v.round.lastAsker = r.lastAsker;
    v.round.lastPair = r.lastPair;
    v.round.questions = r.questions;
  } else {
    v.round.order = r.order.filter((id) => findPlayer(room, id));
    v.round.turn = r.turn;
    v.round.roundIdx = r.roundIdx;
    v.round.roundsTotal = r.roundsTotal;
    v.round.current = r.order[r.turn] || null;
  }

  // Raten: Spion jederzeit während der Fragerunde, entlarvte Spione/Imposter am Ende
  const canGuessNow = (room.phase === 'play' || room.phase === 'discuss') && r.mode === 'spion' && spy;
  const mustGuess = room.phase === 'guess' && r.guessers.includes(p.id) && !r.guesses.has(p.id);
  if (canGuessNow || mustGuess) v.round.guessList = guessListFor(room);

  if (room.phase === 'vote') {
    v.round.vote = {
      no: r.voteNo,
      runoff: r.runoff,
      banner: r.banner,
      voters: voters(room),
      voted: [...r.votes.keys()],
      candidates: candidatesOf(room),
      mine: r.votes.get(p.id) || null,
      canVote: voters(room).includes(p.id),
    };
  }
  if (room.phase === 'guess') {
    v.round.guess = {
      guessers: r.guessers.map((id) => ({ id, name: nameOf(room, id), done: r.guesses.has(id) })),
      mustGuess,
      last: r.voteLog[r.voteLog.length - 1] || null,
    };
  }
  if (room.phase === 'result') {
    v.round.result = {
      ...r.result,
      term: r.term,
      cat: r.catName,
      spies: r.spies.map((id) => ({ id, name: nameOf(room, id) })),
      votes: r.voteLog,
      guesses: [...r.guesses.entries()].map(([id, g]) => ({ id, name: nameOf(room, id), term: g.term, correct: g.correct })),
      earlyGuess: r.earlyGuess,
    };
  }
  return v;
}

// ------------------------------------------------------------------
// Server
// ------------------------------------------------------------------
const app = express();
app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use((req, res, next) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'no-referrer');
  res.set('X-Frame-Options', 'SAMEORIGIN');
  next();
});

app.get('/healthz', (req, res) => { res.set('Access-Control-Allow-Origin', '*'); res.json({ ok: true, rooms: rooms.size }); });
app.get('/config.json', (req, res) => res.set('Cache-Control', 'no-cache').json({ hub: HUB_URL }));

app.get('/qr/:code.svg', async (req, res) => {
  const code = String(req.params.code || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
  if (code.length !== 4) return res.status(400).end();
  const host = String(req.get('host') || '').replace(/[^a-zA-Z0-9.:-]/g, '');
  const url = `${req.protocol}://${host}/?raum=${code}`;
  try {
    const svg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M', color: { dark: '#12315a', light: '#ffffff' } });
    res.type('image/svg+xml').set('Cache-Control', 'public, max-age=3600').send(svg);
  } catch (err) {
    res.status(500).end();
  }
});

app.use(express.static(path.join(__dirname, 'public'), {
  extensions: ['html'],
  setHeaders(res, filePath) {
    if (filePath.endsWith('.html')) res.set('Cache-Control', 'no-cache');
  },
}));

const server = http.createServer(app);
const io = new Server(server, {
  pingInterval: 20000,
  pingTimeout: 25000,
  maxHttpBufferSize: 64000,
});

/** Jedem verbundenen Spieler seine persönliche Sicht schicken. */
function sync(room) {
  room.lastActive = Date.now();
  for (const p of room.players) {
    if (p.connected && p.socketId) io.to(p.socketId).emit('state', viewFor(room, p));
  }
}

/** Kategorien haben sich geändert: alle Lobbys aktualisieren. */
function syncAllLobbies() {
  for (const room of rooms.values()) {
    room.settings.cats = room.settings.cats.filter((id) => findCat(id));
    if (room.phase === 'lobby') sync(room);
  }
}

function deleteRoom(room, reason) {
  for (const p of room.players) {
    if (p.socketId) {
      io.to(p.socketId).emit('roomClosed', { reason });
      const s = io.sockets.sockets.get(p.socketId);
      if (s) s.data = {};
    }
  }
  rooms.delete(room.code);
}

function pickNewAdmin(room) {
  const cands = room.players.filter((p) => p.connected && p.id !== room.adminId);
  const pref = cands.filter((p) => p.status === 'active');
  const pool = pref.length ? pref : cands;
  if (!pool.length) return false;
  room.adminId = pick(pool).id;
  return true;
}

function removePlayer(room, pid) {
  const idx = room.players.findIndex((p) => p.id === pid);
  if (idx < 0) return;
  const [p] = room.players.splice(idx, 1);
  if (p.socketId) {
    const s = io.sockets.sockets.get(p.socketId);
    if (s) s.data = {};
  }
  if (!room.players.length) {
    rooms.delete(room.code);
    return;
  }
  if (room.adminId === pid) {
    if (!pickNewAdmin(room)) room.adminId = pick(room.players).id;
  }
  onPlayerGone(room, pid);
  sync(room);
}

function attach(socket, room, p) {
  if (p.socketId && p.socketId !== socket.id) {
    const old = io.sockets.sockets.get(p.socketId);
    if (old) {
      old.data = {};
      old.emit('replaced');
    }
  }
  detach(socket);
  p.socketId = socket.id;
  p.connected = true;
  p.disconnectedAt = null;
  room.emptySince = null;
  socket.data = { code: room.code, pid: p.id };
}

function detach(socket) {
  const { code, pid } = socket.data || {};
  if (!code) return;
  const room = rooms.get(code);
  socket.data = {};
  if (!room) return;
  const p = findPlayer(room, pid);
  if (p && p.socketId === socket.id) {
    p.connected = false;
    p.socketId = null;
    p.disconnectedAt = Date.now();
    if (!room.players.some((x) => x.connected)) room.emptySince = Date.now();
    sync(room);
  }
}

// Einfache Missbrauchsbremse
const pinFails = new Map(); // ip -> {count, until}
function clientIp(socket) {
  const xf = socket.handshake.headers['x-forwarded-for'];
  if (xf) return String(xf).split(',')[0].trim();
  return socket.handshake.address || 'unknown';
}

const VALID_KEY = /^[A-Za-z0-9_-]{8,64}$/;

io.on('connection', (socket) => {
  socket.data = socket.data || {};
  let bucket = 30;
  let lastRefill = Date.now();
  const rateOk = () => {
    const now = Date.now();
    bucket = Math.min(30, bucket + ((now - lastRefill) / 1000) * 10);
    lastRefill = now;
    if (bucket < 1) return false;
    bucket -= 1;
    return true;
  };

  const on = (event, handler) => {
    socket.on(event, (data, ack) => {
      const reply = typeof ack === 'function' ? ack : () => {};
      if (!rateOk()) return reply({ error: 'Zu viele Aktionen – kurz durchatmen 🙂' });
      try {
        const res = handler(data && typeof data === 'object' ? data : {});
        reply(res || { ok: true });
      } catch (err) {
        console.error(`Fehler bei ${event}:`, err);
        reply({ error: 'Interner Fehler – bitte nochmal versuchen.' });
      }
    });
  };

  const ctx = () => {
    const { code, pid } = socket.data || {};
    const room = code && rooms.get(code);
    const p = room && findPlayer(room, pid);
    if (!room || !p) return null;
    return { room, p, isAdmin: room.adminId === p.id, r: room.round };
  };
  const adminCtx = () => {
    const c = ctx();
    if (!c) return { error: 'Du bist in keinem Raum.' };
    if (!c.isAdmin) return { error: 'Nur der Spielleiter darf das.' };
    return c;
  };

  // ---------- Raum erstellen ----------
  on('createRoom', ({ name, pin, clientKey, avatar }) => {
    const ip = clientIp(socket);
    const f = pinFails.get(ip);
    if (f && f.until > Date.now()) return { error: 'Zu viele falsche PIN-Versuche. Bitte in ein paar Minuten nochmal.' };
    if (!HOST_PIN) return { error: 'Spiele erstellen ist deaktiviert: Auf dem Server ist keine HOST_PIN gesetzt.' };
    if (!pinMatches(pin)) {
      const cur = f && f.until > Date.now() ? f : { count: 0, until: 0 };
      cur.count += 1;
      if (cur.count >= PIN_MAX_FAILS) {
        cur.until = Date.now() + PIN_BLOCK_MS;
        cur.count = 0;
      }
      pinFails.set(ip, cur);
      return { error: 'Falsche Spielleiter-PIN.' };
    }
    pinFails.delete(ip);
    if (!VALID_KEY.test(String(clientKey || ''))) return { error: 'Ungültige Sitzung – bitte Seite neu laden.' };
    const nm = cleanText(name, MAX_NAME);
    if (!nm) return { error: 'Bitte gib deinen Namen ein.' };
    if (rooms.size >= MAX_ROOMS) return { error: 'Der Server ist gerade voll. Bitte später nochmal versuchen.' };
    const room = createRoom();
    const p = newPlayer(nm, clientKey, 'active', avatar);
    room.players.push(p);
    room.adminId = p.id;
    attach(socket, room, p);
    sync(room);
    return { ok: true, code: room.code };
  });

  // ---------- Beitreten ----------
  on('joinRoom', ({ code, name, clientKey, avatar }) => {
    const c = String(code || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
    const room = rooms.get(c);
    if (!room) return { error: 'Diesen Raum gibt es nicht (mehr). Code prüfen!' };
    if (!VALID_KEY.test(String(clientKey || ''))) return { error: 'Ungültige Sitzung – bitte Seite neu laden.' };
    const nm = cleanText(name, MAX_NAME);
    if (!nm) return { error: 'Bitte gib deinen Namen ein.' };

    // 1) Wiedererkennung über die gespeicherte Spieler-ID
    let p = room.players.find((x) => x.key === clientKey);
    if (p) {
      if (nm !== p.name && !nameTaken(room, nm, p.id) && room.phase === 'lobby') p.name = nm;
      if (avatar !== undefined) p.avatar = cleanAvatar(avatar);
      attach(socket, room, p);
      sync(room);
      return { ok: true, code: room.code, resumed: true };
    }
    // 2) Gleicher Name, Spieler gerade offline -> Platz übernehmen
    const same = room.players.find((x) => x.name.toLocaleLowerCase('de-DE') === nm.toLocaleLowerCase('de-DE'));
    if (same) {
      if (same.connected) return { error: 'Dieser Name ist schon vergeben. Bitte wähle einen anderen.' };
      same.key = clientKey;
      if (avatar !== undefined) same.avatar = cleanAvatar(avatar);
      attach(socket, room, same);
      sync(room);
      return { ok: true, code: room.code, resumed: true };
    }
    // 3) Neu
    const active = room.players.filter((x) => x.status === 'active').length;
    const waiting = room.players.length - active;
    let status = 'active';
    if (room.phase !== 'lobby' || active >= MAX_PLAYERS) status = 'waiting';
    if (status === 'waiting' && waiting >= MAX_WAITING) return { error: 'Der Raum ist voll.' };
    p = newPlayer(nm, clientKey, status, avatar);
    room.players.push(p);
    attach(socket, room, p);
    sync(room);
    return { ok: true, code: room.code };
  });

  // ---------- Wiederverbinden ----------
  on('resume', ({ code, clientKey }) => {
    const c = String(code || '').toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
    const room = rooms.get(c);
    if (!room) return { error: 'gone' };
    const p = room.players.find((x) => x.key === clientKey);
    if (!p || !VALID_KEY.test(String(clientKey || ''))) return { error: 'gone' };
    attach(socket, room, p);
    if (room.phase === 'reveal') maybeAllSeen(room);
    sync(room);
    return { ok: true, code: room.code };
  });

  on('leave', () => {
    const c = ctx();
    if (!c) return { ok: true };
    socket.data = {};
    removePlayer(c.room, c.p.id);
    return { ok: true };
  });

  // ---------- Spielleiter: Lobby ----------
  on('kick', ({ pid }) => {
    const c = adminCtx();
    if (c.error) return c;
    if (pid === c.p.id) return { error: 'Du kannst dich nicht selbst entfernen.' };
    const target = findPlayer(c.room, pid);
    if (!target) return { error: 'Spieler nicht gefunden.' };
    if (target.socketId) io.to(target.socketId).emit('kicked');
    removePlayer(c.room, pid);
    return { ok: true };
  });

  on('settings', (d) => {
    const c = adminCtx();
    if (c.error) return c;
    if (c.room.phase !== 'lobby' && c.room.phase !== 'result') return { error: 'Einstellungen gehen nur zwischen den Runden.' };
    const s = c.room.settings;
    if (d.mode === 'spion' || d.mode === 'imposter') s.mode = d.mode;
    if (typeof d.hostPlays === 'boolean') s.hostPlays = d.hostPlays;
    if (typeof d.spyAuto === 'boolean') s.spyAuto = d.spyAuto;
    if (d.spyCount !== undefined) {
      const n = Number(d.spyCount);
      if (Number.isInteger(n) && n >= 1 && n <= MAX_SPIES) { s.spyCount = n; s.spyAuto = false; }
    }
    if (d.timerSpion !== undefined && TIMER_OPTIONS.includes(Number(d.timerSpion))) s.timerSpion = Number(d.timerSpion);
    if (d.timerImposter !== undefined && TIMER_OPTIONS.includes(Number(d.timerImposter))) s.timerImposter = Number(d.timerImposter);
    if (d.rounds !== undefined && ROUND_OPTIONS.includes(Number(d.rounds))) s.rounds = Number(d.rounds);
    if (d.hint === 'kategorie' || d.hint === 'nichts') s.hint = d.hint;
    if (Array.isArray(d.cats)) {
      const ids = [...new Set(d.cats.map(String))].filter((id) => findCat(id));
      s.cats = ids;
    }
    sync(c.room);
    return { ok: true };
  });

  // ---------- Eigene Kategorien (dauerhaft auf dem Server) ----------
  on('catSave', ({ id, name, terms }) => {
    const c = adminCtx();
    if (c.error) return c;
    if (c.room.phase !== 'lobby') return { error: 'Kategorien bearbeiten geht nur in der Lobby.' };
    const nm = cleanText(name, MAX_CAT_NAME);
    if (!nm) return { error: 'Bitte einen Namen für die Kategorie eingeben.' };
    const list = Array.isArray(terms) ? terms : String(terms || '').split(/[\n,;]+/);
    const begriffe = cleanTerms(list);
    if (begriffe.length < MIN_TERMS_PER_CAT) return { error: `Bitte mindestens ${MIN_TERMS_PER_CAT} verschiedene Begriffe eingeben.` };
    const clash = allCats().find((x) => x.id !== id && norm(x.name) === norm(nm));
    if (clash) return { error: 'Eine Kategorie mit diesem Namen gibt es schon.' };
    let cat;
    if (id) {
      cat = customCats.find((x) => x.id === id);
      if (!cat) return { error: 'Diese Kategorie gibt es nicht mehr.' };
      cat.name = nm;
      cat.begriffe = begriffe;
    } else {
      if (customCats.length >= MAX_CUSTOM_CATS) return { error: `Maximal ${MAX_CUSTOM_CATS} eigene Kategorien.` };
      cat = { id: `eigen-${newId(4)}`, name: nm, begriffe, custom: true };
      customCats.push(cat);
      if (!c.room.settings.cats.includes(cat.id)) c.room.settings.cats.push(cat.id);
    }
    const saved = saveCustomCats();
    syncAllLobbies();
    return { ok: true, id: cat.id, saved };
  });

  on('catDelete', ({ id }) => {
    const c = adminCtx();
    if (c.error) return c;
    if (c.room.phase !== 'lobby') return { error: 'Kategorien bearbeiten geht nur in der Lobby.' };
    const before = customCats.length;
    customCats = customCats.filter((x) => x.id !== id);
    if (customCats.length === before) return { error: 'Diese Kategorie gibt es nicht mehr.' };
    saveCustomCats();
    syncAllLobbies();
    return { ok: true };
  });

  // ---------- Runde starten ----------
  on('startRound', () => {
    const c = adminCtx();
    if (c.error) return c;
    if (c.room.phase !== 'lobby' && c.room.phase !== 'result') return { error: 'Die Runde läuft schon.' };
    // Wartende kommen jetzt dazu
    let active = c.room.players.filter((p) => p.status === 'active').length;
    for (const p of c.room.players) {
      if (p.status === 'waiting' && p.connected && active < MAX_PLAYERS) { p.status = 'active'; active += 1; }
    }
    const n = wouldPlay(c.room).length;
    if (n < MIN_PLAYERS) return { error: `Mindestens ${MIN_PLAYERS} Mitspieler nötig${c.room.settings.hostPlays ? '' : ' (ohne Spielleiter)'}.` };
    if (n > MAX_PLAYERS) return { error: `Höchstens ${MAX_PLAYERS} Mitspieler.` };
    const res = startRound(c.room);
    if (res.error) return res;
    sync(c.room);
    return { ok: true };
  });

  on('toLobby', () => {
    const c = adminCtx();
    if (c.error) return c;
    // Auch eine laufende Runde darf abgebrochen werden (der Client fragt vorher nach)
    c.room.phase = 'lobby';
    c.room.round = null;
    let active = 0;
    for (const p of c.room.players) {
      if (active < MAX_PLAYERS) { p.status = 'active'; active += 1; } else p.status = 'waiting';
    }
    sync(c.room);
    return { ok: true };
  });

  // ---------- Karte angeschaut ----------
  on('seen', () => {
    const c = ctx();
    if (!c || c.room.phase !== 'reveal' || !inRound(c.room, c.p.id)) return { ok: true };
    if (!c.r.seen.has(c.p.id)) {
      c.r.seen.add(c.p.id);
      maybeAllSeen(c.room);
      sync(c.room);
    }
    return { ok: true };
  });

  on('skipReveal', () => {
    const c = adminCtx();
    if (c.error) return c;
    if (c.room.phase !== 'reveal') return { error: 'Gerade nicht möglich.' };
    beginPlay(c.room);
    sync(c.room);
    return { ok: true };
  });

  // ---------- Spion: Wer fragt wen? ----------
  on('ask', ({ target }) => {
    const c = ctx();
    if (!c || c.room.phase !== 'play' || c.r.mode !== 'spion') return { error: 'Gerade nicht möglich.' };
    const r = c.r;
    if (c.p.id !== r.asker && !c.isAdmin) return { error: 'Du bist gerade nicht dran.' };
    if (!r.players.includes(target) || !findPlayer(c.room, target)) return { error: 'Diese Person spielt nicht mit.' };
    if (target === r.asker) return { error: 'Man kann sich nicht selbst fragen.' };
    if (target === r.lastAsker && r.players.length > 2) return { error: 'Zurückfragen ist nicht erlaubt.' };
    r.lastPair = { from: r.asker, to: target };
    r.lastAsker = r.asker;
    r.asker = target;
    r.askerSince = Date.now();
    r.questions += 1;
    sync(c.room);
    return { ok: true };
  });

  // ---------- Imposter: nächste Person ----------
  on('nextTurn', ({ turn }) => {
    const c = ctx();
    if (!c || c.room.phase !== 'play' || c.r.mode !== 'imposter') return { error: 'Gerade nicht möglich.' };
    const r = c.r;
    if (c.p.id !== r.order[r.turn] && !c.isAdmin) return { error: 'Du bist gerade nicht dran.' };
    // Doppeltes Tippen ignorieren
    if (turn !== undefined && Number(turn) !== r.roundIdx * 1000 + r.turn) return { ok: true };
    advanceTurn(c.room);
    sync(c.room);
    return { ok: true };
  });

  // ---------- Abstimmung ----------
  on('startVote', () => {
    const c = adminCtx();
    if (c.error) return c;
    if (!['play', 'discuss'].includes(c.room.phase)) return { error: 'Gerade nicht möglich.' };
    beginVote(c.room);
    sync(c.room);
    return { ok: true };
  });

  on('addTime', () => {
    const c = adminCtx();
    if (c.error) return c;
    const r = c.r;
    if (!['play', 'discuss'].includes(c.room.phase) || !r.endsAt) return { error: 'Gerade läuft kein Timer.' };
    r.endsAt = Math.max(r.endsAt, Date.now()) + 60000;
    sync(c.room);
    return { ok: true };
  });

  on('vote', ({ target }) => {
    const c = ctx();
    if (!c || c.room.phase !== 'vote') return { error: 'Gerade wird nicht abgestimmt.' };
    if (!voters(c.room).includes(c.p.id)) return { error: 'Du stimmst in dieser Runde nicht ab.' };
    if (target === c.p.id) return { error: 'Du kannst nicht für dich selbst stimmen.' };
    if (!candidatesOf(c.room).includes(target)) return { error: 'Für diese Person kann man nicht stimmen.' };
    c.r.votes.set(c.p.id, target);
    maybeAllVoted(c.room);
    sync(c.room);
    return { ok: true };
  });

  on('forceTally', () => {
    const c = adminCtx();
    if (c.error) return c;
    if (c.room.phase !== 'vote') return { error: 'Gerade nicht möglich.' };
    tally(c.room);
    sync(c.room);
    return { ok: true };
  });

  // ---------- Begriff raten ----------
  on('guess', ({ term }) => {
    const c = ctx();
    if (!c || !c.r) return { error: 'Gerade nicht möglich.' };
    const r = c.r;
    const t = cleanText(term, MAX_TERM);
    if (!t) return { error: 'Bitte einen Begriff auswählen.' };
    const correct = norm(t) === norm(r.term);
    // Spion rät mitten im Spiel
    if ((c.room.phase === 'play' || c.room.phase === 'discuss') && r.mode === 'spion') {
      if (!r.spies.includes(c.p.id)) return { error: 'Nur der Spion kann den Ort raten.' };
      r.earlyGuess = { id: c.p.id, name: c.p.name, term: t, correct };
      finishRound(c.room, correct ? 'spies' : 'group', correct ? 'earlyRight' : 'earlyWrong');
      sync(c.room);
      return { ok: true, correct };
    }
    if (c.room.phase === 'guess') {
      if (!r.guessers.includes(c.p.id)) return { error: 'Du rätst gerade nicht.' };
      if (r.guesses.has(c.p.id)) return { error: 'Du hast schon geraten.' };
      r.guesses.set(c.p.id, { term: t, correct });
      maybeAllGuessed(c.room);
      sync(c.room);
      return { ok: true, correct };
    }
    return { error: 'Gerade kann nicht geraten werden.' };
  });

  on('skipGuess', () => {
    const c = adminCtx();
    if (c.error) return c;
    if (c.room.phase !== 'guess') return { error: 'Gerade nicht möglich.' };
    for (const id of c.r.guessers) if (!c.r.guesses.has(id)) c.r.guesses.set(id, { term: '–', correct: false });
    maybeAllGuessed(c.room);
    sync(c.room);
    return { ok: true };
  });

  socket.on('disconnect', () => detach(socket));
});

// ------------------------------------------------------------------
// Takt: Timer, Spielleiter-Wechsel, Fragende überspringen, alte Räume löschen
// ------------------------------------------------------------------
let tick = 0;
setInterval(() => {
  const now = Date.now();
  tick += 1;
  for (const room of [...rooms.values()]) {
    const r = room.round;
    // Timer abgelaufen -> Abstimmung
    if (r && r.endsAt && now >= r.endsAt && (room.phase === 'play' || room.phase === 'discuss')) {
      beginVote(room, null, { type: 'timeup' });
      sync(room);
      continue;
    }
    if (tick % 5) continue; // Rest nur alle 5 s

    if (now - room.lastActive > ROOM_IDLE_MS) { deleteRoom(room, 'Der Raum wurde wegen Inaktivität geschlossen.'); continue; }
    if (room.emptySince && now - room.emptySince > ROOM_EMPTY_MS) { deleteRoom(room, 'Der Raum wurde geschlossen.'); continue; }

    let changed = false;
    const admin = findPlayer(room, room.adminId);
    if (!admin || (!admin.connected && admin.disconnectedAt && now - admin.disconnectedAt > ADMIN_GRACE_MS)) {
      if (pickNewAdmin(room)) changed = true;
    }
    // Spion: Fragende Person ist lange offline -> zufällig jemand anderes
    if (r && room.phase === 'play' && r.mode === 'spion') {
      const a = findPlayer(room, r.asker);
      if (!a || (!a.connected && a.disconnectedAt && now - a.disconnectedAt > TURN_GRACE_MS && now - r.askerSince > TURN_GRACE_MS)) {
        const online = r.players.filter((id) => { const p = findPlayer(room, id); return p && p.connected && id !== r.asker; });
        if (online.length) { r.asker = pick(online); r.lastAsker = null; r.askerSince = now; changed = true; }
      }
    }
    if (changed) sync(room);
  }
  if (tick % 5 === 0) for (const [ip, f] of pinFails) if (f.until && f.until < now) pinFails.delete(ip);
}, 1000).unref();

server.listen(PORT, () => {
  console.log(`Radlers Spion & Imposter läuft auf Port ${PORT}`);
  if (!HOST_PIN) console.warn('ACHTUNG: HOST_PIN ist nicht gesetzt – niemand kann Spiele erstellen.');
});
