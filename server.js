// Wordrush: authoritative game server. The answer never leaves this process
// until a round is over (or until you personally run out of guesses).
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');

const num = (k, d) => (process.env[k] ? Number(process.env[k]) : d);
const PORT = num('PORT', 3000);
const COUNTDOWN_MS = num('COUNTDOWN_MS', 3500);
const REVEAL_MS = num('REVEAL_MS', 9000);
const GRACE_MS = num('GRACE_MS', 10000);        // a dropped player holds the round open this long
const HOST_GRACE_MS = num('HOST_GRACE_MS', 20000); // then the host role moves on
const TIME_SCALE = num('TIME_SCALE', 1);         // tests only: shortens rounds
const MAX_PLAYERS = 12, MAX_ROOMS = 1000, TRIES = 6;

// ---------- words ----------
const raw = JSON.parse(fs.readFileSync(path.join(__dirname, 'words.json'), 'utf8'));
const WORDS = {};
for (const n of [4, 5, 6]) {
  const guesses = new Set();
  for (let i = 0; i < raw[n].guesses.length; i += n) guesses.add(raw[n].guesses.slice(i, i + n));
  WORDS[n] = { answers: raw[n].answers, guesses };
}

// 2 = right spot, 1 = elsewhere in the word, 0 = absent. Handles repeated letters.
function mark(guess, answer) {
  const out = Array(guess.length).fill(0), left = {};
  for (let i = 0; i < guess.length; i++) {
    if (guess[i] === answer[i]) out[i] = 2;
    else left[answer[i]] = (left[answer[i]] || 0) + 1;
  }
  for (let i = 0; i < guess.length; i++) {
    if (!out[i] && left[guess[i]] > 0) { out[i] = 1; left[guess[i]]--; }
  }
  return out;
}

// Hard mode: every hint so far must be reused. Returns an error string or null.
function hardModeError(guess, words, marks) {
  for (let r = 0; r < words.length; r++) {
    const need = {};
    for (let i = 0; i < guess.length; i++) {
      if (marks[r][i] === 2 && guess[i] !== words[r][i]) return `Hard mode: letter ${i + 1} must be ${words[r][i].toUpperCase()}`;
      if (marks[r][i]) need[words[r][i]] = (need[words[r][i]] || 0) + 1;
    }
    for (const c in need) if (guess.split(c).length - 1 < need[c]) return `Hard mode: use the letter ${c.toUpperCase()}`;
  }
  return null;
}

// 100 for solving, 50 per guess saved, up to 300 for time left. Unsolved: 10 per green in the best row.
function score(p, totalMs) {
  if (p.solved) {
    const left = Math.max(0, 1 - p.ms / totalMs);
    return 100 + 50 * (TRIES - p.marks.length) + Math.round(300 * left);
  }
  return 10 * Math.max(0, ...p.marks.map(m => m.filter(x => x === 2).length));
}

// ---------- rooms ----------
const rooms = new Map();
const DEFAULTS = { rounds: 10, seconds: 60, length: 5, hard: false };
const ALLOWED = { rounds: [3, 5, 10, 15, 20], seconds: [30, 60, 90, 120, 180], length: [4, 5, 6, 'mix'], hard: [true, false] };

function newCode() {
  const L = 'BCDFGHJKLMNPQRSTVWXZ';
  let c;
  do { c = Array.from({ length: 4 }, () => L[crypto.randomInt(L.length)]).join(''); } while (rooms.has(c));
  return c;
}
const clean = s => String(s ?? '').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/g, ' ').replace(/\s+/g, ' ').trim();
const clip = (s, n) => Array.from(clean(s)).slice(0, n).join('');

function applySettings(room, s) {
  if (!s || typeof s !== 'object') return;
  for (const k in ALLOWED) if (ALLOWED[k].includes(s[k])) room.settings[k] = s[k];
}
function createRoom(settings) {
  const room = {
    code: newCode(), host: null, phase: 'lobby', round: 0, settings: { ...DEFAULTS }, players: [], chat: [],
    used: new Set(), answer: null, len: 5, endAt: 0, totalMs: 0, startAt: 0, timer: null, seq: 0, touched: Date.now(),
  };
  applySettings(room, settings);
  rooms.set(room.code, room);
  return room;
}
function addPlayer(room, name) {
  let base = clip(name, 14) || 'Player', nm = base, i = 2;
  while (room.players.some(p => p.name.toLowerCase() === nm.toLowerCase())) nm = `${base} ${i++}`;
  const taken = new Set(room.players.map(p => p.hue));
  let hue = 0; while (taken.has(hue)) hue++;
  const p = {
    id: ++room.seq, token: crypto.randomBytes(16).toString('hex'), name: nm, hue, ws: null, lastSeen: Date.now(),
    score: 0, prevRank: 0, active: false, words: [], marks: [], done: false, solved: false, ms: 0, gain: 0, history: [],
  };
  room.players.push(p);
  if (!room.host) room.host = p.id;
  return p;
}

const send = (ws, o) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); };

function snapshot(room, me) {
  const over = room.phase === 'reveal' || room.phase === 'final';
  const inRound = room.phase === 'playing';
  return {
    t: 'state', code: room.code, you: me.id, host: room.host, phase: room.phase, round: room.round,
    settings: room.settings, len: room.len, msLeft: Math.max(0, room.endAt - Date.now()), totalMs: room.totalMs,
    answer: over || (inRound && me.done && me.active) ? room.answer : null,
    my: { words: me.words, marks: me.marks, active: me.active, done: me.done, solved: me.solved, gain: me.gain },
    players: room.players.map(p => ({
      id: p.id, name: p.name, hue: p.hue, on: !!p.ws, score: p.score, active: p.active, done: p.done, solved: p.solved,
      marks: p.marks, gain: over ? p.gain : 0, ms: p.done ? p.ms : 0, prevRank: p.prevRank,
      ...(over ? { words: p.words } : {}),
      ...(room.phase === 'final' ? { history: p.history } : {}),
    })),
    // chat written by people who already finished stays hidden from those still guessing
    chat: room.chat.filter(m => !(m.fin && inRound && me.active && !me.done && m.round === room.round)),
  };
}
function broadcast(room) {
  room.touched = Date.now();
  for (const p of room.players) if (p.ws) send(p.ws, snapshot(room, p));
}
function phase(room, name, ms, next) {
  clearTimeout(room.timer);
  room.phase = name;
  room.endAt = ms ? Date.now() + ms : 0;
  room.totalMs = ms || 0;
  room.timer = ms ? setTimeout(next, ms) : null;
}

function startRound(room) {
  if (!room.players.some(p => p.ws)) return toLobby(room); // nobody left: do not run rounds for an empty room
  room.round++;
  room.len = room.settings.length === 'mix' ? [4, 5, 6][crypto.randomInt(3)] : room.settings.length;
  const pool = WORDS[room.len].answers;
  do { room.answer = pool[crypto.randomInt(pool.length)]; } while (room.used.has(room.answer));
  room.used.add(room.answer);
  if (room.used.size > 400) room.used.clear();
  for (const p of room.players) Object.assign(p, { active: !!p.ws, words: [], marks: [], done: false, solved: false, ms: 0, gain: 0 });
  phase(room, 'countdown', COUNTDOWN_MS, () => {
    // whoever arrived during the countdown plays too
    for (const p of room.players) if (p.ws) p.active = true;
    phase(room, 'playing', room.settings.seconds * 1000 * TIME_SCALE, () => endRound(room));
    room.startAt = Date.now();
    broadcast(room);
  });
  broadcast(room);
}
function rank(room) {
  const s = [...room.players].sort((a, b) => b.score - a.score);
  for (const p of s) p.prevRank = 1 + s.filter(q => q.score > p.score).length;
}
function endRound(room) {
  if (room.phase !== 'playing') return;
  rank(room);
  for (const p of room.players) {
    if (p.active) {
      p.gain = score(p, room.totalMs);
      p.score += p.gain;
      p.history.push({ round: room.round, solved: p.solved, n: p.marks.length, ms: p.ms, gain: p.gain });
    } else p.gain = 0;
  }
  const last = room.round >= room.settings.rounds;
  phase(room, 'reveal', REVEAL_MS, () => (last ? finish(room) : startRound(room)));
  broadcast(room);
}
function finish(room) { phase(room, 'final'); broadcast(room); }
function toLobby(room) {
  phase(room, 'lobby');
  room.round = 0; room.answer = null;
  room.players = room.players.filter(p => p.ws || Date.now() - p.lastSeen < 60000);
  for (const p of room.players) Object.assign(p, { score: 0, prevRank: 0, active: false, words: [], marks: [], done: false, solved: false, ms: 0, gain: 0, history: [] });
  fixHost(room);
  broadcast(room);
}
function checkAllDone(room) {
  if (room.phase !== 'playing') return;
  const waiting = room.players.some(p => p.active && !p.done && (p.ws || Date.now() - p.lastSeen < GRACE_MS));
  if (!waiting && room.players.some(p => p.active)) endRound(room);
}
function fixHost(room) {
  const h = room.players.find(p => p.id === room.host);
  if (h && (h.ws || Date.now() - h.lastSeen < HOST_GRACE_MS)) return false;
  const n = room.players.find(p => p.ws);
  if (!n || n.id === room.host) return false;
  room.host = n.id;
  return true;
}
function removePlayer(room, p) {
  room.players = room.players.filter(q => q !== p);
  if (room.host === p.id) { room.host = null; const n = room.players.find(q => q.ws) || room.players[0]; if (n) room.host = n.id; }
  if (!room.players.length) { clearTimeout(room.timer); rooms.delete(room.code); return; }
  checkAllDone(room);
  broadcast(room);
}

// ---------- messages ----------
function attach(ws, room, p) {
  if (p.ws && p.ws !== ws) { p.ws.ctx = null; send(p.ws, { t: 'gone', why: 'You opened this party in another tab.' }); p.ws.close(); }
  p.ws = ws; p.lastSeen = Date.now(); ws.ctx = { room, p };
  send(ws, { t: 'joined', code: room.code, token: p.token });
  broadcast(room);
}
function detach(ws) {
  if (!ws.ctx) return;
  const { room, p } = ws.ctx; ws.ctx = null;
  if (p.ws !== ws) return;
  p.ws = null; p.lastSeen = Date.now();
  broadcast(room);
  setTimeout(() => { if (rooms.get(room.code) === room) checkAllDone(room); }, GRACE_MS + 50).unref();
  setTimeout(() => { if (rooms.get(room.code) === room && fixHost(room)) broadcast(room); }, HOST_GRACE_MS + 50).unref();
}

function handle(ws, m) {
  if (m.t === 'ping') return send(ws, { t: 'pong' });
  if (m.t === 'create') {
    if (ws.ctx) return;
    if (rooms.size >= MAX_ROOMS) return send(ws, { t: 'error', why: 'The server is full. Try again in a few minutes.' });
    const room = createRoom(m.settings);
    return attach(ws, room, addPlayer(room, m.name));
  }
  if (m.t === 'join') {
    if (ws.ctx) return;
    const room = rooms.get(String(m.code || '').toUpperCase());
    if (!room) {
      ws.misses = (ws.misses || 0) + 1;
      send(ws, { t: 'error', gone: true, why: 'No party with that code. Check it, or ask the host for a new one.' });
      if (ws.misses > 15) ws.close();
      return;
    }
    const back = m.token && room.players.find(p => p.token === m.token);
    if (back) return attach(ws, room, back);
    if (m.rejoin) return send(ws, { t: 'error', gone: true, why: 'You are no longer in that party. Join again with the code.' });
    if (room.players.length >= MAX_PLAYERS) return send(ws, { t: 'error', why: `That party is full (${MAX_PLAYERS} players).` });
    return attach(ws, room, addPlayer(room, m.name));
  }

  if (!ws.ctx) return;
  const { room, p } = ws.ctx, isHost = room.host === p.id;
  switch (m.t) {
    case 'leave': ws.ctx = null; p.ws = null; return removePlayer(room, p);
    case 'settings': if (isHost && room.phase === 'lobby') { applySettings(room, m.settings); broadcast(room); } return;
    case 'start': if (isHost && room.phase === 'lobby') { room.used.size > 200 && room.used.clear(); startRound(room); } return;
    case 'next':
      if (isHost && room.phase === 'reveal') (room.round >= room.settings.rounds ? finish : startRound)(room);
      return;
    case 'again': if (isHost && room.phase === 'final') toLobby(room); return;
    case 'end': if (isHost && room.phase !== 'lobby' && room.phase !== 'final') toLobby(room); return;
    case 'kick': {
      const q = isHost && room.players.find(x => x.id === m.id && x !== p);
      if (!q) return;
      if (q.ws) { q.ws.ctx = null; send(q.ws, { t: 'gone', why: 'The host removed you from the party.' }); q.ws = null; }
      return removePlayer(room, q);
    }
    case 'guess': {
      if (room.phase !== 'playing' || !p.active || p.done) return send(ws, { t: 'bad', why: '' });
      const g = String(m.word || '').toLowerCase();
      if (g.length !== room.len) return send(ws, { t: 'bad', why: 'Not enough letters' });
      if (!WORDS[room.len].guesses.has(g)) return send(ws, { t: 'bad', why: 'Not in the word list' });
      if (p.words.includes(g)) return send(ws, { t: 'bad', why: 'You already tried that' });
      if (room.settings.hard) { const e = hardModeError(g, p.words, p.marks); if (e) return send(ws, { t: 'bad', why: e }); }
      p.words.push(g); p.marks.push(mark(g, room.answer));
      if (g === room.answer) p.solved = true;
      if (p.solved || p.words.length >= TRIES) { p.done = true; p.ms = Math.min(room.totalMs, Date.now() - room.startAt); }
      broadcast(room);
      return checkAllDone(room);
    }
    case 'chat': {
      const text = clip(m.text, 160);
      const playing = room.phase === 'playing' && p.active;
      if (!text || (playing && !p.done)) return;
      room.chat.push({ id: ++room.seq, from: p.id, name: p.name, hue: p.hue, text, fin: room.phase === 'playing', round: room.round });
      if (room.chat.length > 50) room.chat.shift();
      return broadcast(room);
    }
    case 'react': {
      const ok = ['😂', '🔥', '😭', '👏', '🤯', '🐢'];
      if (!ok.includes(m.e)) return;
      for (const q of room.players) send(q.ws, { t: 'react', from: p.id, e: m.e });
    }
  }
}

// ---------- http + sockets ----------
const FILES = { '/': ['index.html', 'text/html; charset=utf-8', 'no-cache'], '/font.woff2': ['font.woff2', 'font/woff2', 'public, max-age=31536000'] };
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/healthz') { res.writeHead(200); return res.end('ok'); }
  const f = FILES[url];
  if (!f) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('Not found'); }
  fs.readFile(path.join(__dirname, f[0]), (e, buf) => {
    if (e) { res.writeHead(500); return res.end(); }
    res.writeHead(200, { 'content-type': f[1], 'cache-control': f[2], 'x-content-type-options': 'nosniff' });
    res.end(buf);
  });
});
const wss = new WebSocketServer({ server, maxPayload: 4096 });
wss.on('connection', ws => {
  ws.alive = true; ws.budget = 30; ws.budgetAt = Date.now();
  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', () => {});
  ws.on('close', () => detach(ws));
  ws.on('message', buf => {
    ws.alive = true;
    const now = Date.now(); // token bucket: 10 messages/s sustained, bursts of 30
    ws.budget = Math.min(30, ws.budget + (now - ws.budgetAt) / 100) - 1; ws.budgetAt = now;
    if (ws.budget < 0) return send(ws, { t: 'bad', why: 'Slow down a little' });
    let m; try { m = JSON.parse(buf); } catch { return; }
    if (m && typeof m === 'object') try { handle(ws, m); } catch (e) { console.error(e); }
  });
});
setInterval(() => {
  for (const ws of wss.clients) { if (!ws.alive) { ws.terminate(); continue; } ws.alive = false; ws.ping(); }
  for (const r of rooms.values()) if (!r.players.some(p => p.ws) && Date.now() - r.touched > 15 * 60000) { clearTimeout(r.timer); rooms.delete(r.code); }
}, 15000).unref();

if (require.main === module) server.listen(PORT, () => console.log(`Wordrush on http://localhost:${PORT}`));
module.exports = { mark, hardModeError, score, server, rooms };
