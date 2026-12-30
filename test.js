// End-to-end check: real sockets, several players, shortened timers. Run: npm test
Object.assign(process.env, { COUNTDOWN_MS: '80', REVEAL_MS: '150', GRACE_MS: '300', HOST_GRACE_MS: '400', TIME_SCALE: '0.02' });
const assert = require('assert'), WebSocket = require('ws');
const { mark, hardModeError, score, server, rooms } = require('./server');
const sleep = ms => new Promise(r => setTimeout(r, ms));
(async () => {
  assert.deepEqual(mark('speed', 'abide'), [0, 0, 1, 0, 1]);
  assert.deepEqual(mark('allol', 'lolly'), [0, 1, 2, 1, 1]);
  assert.deepEqual(mark('eerie', 'there'), [1, 0, 1, 0, 2]);
  assert(hardModeError('mound', ['crane'], [[0, 0, 0, 2, 0]]) === null);
  assert(/must be/.test(hardModeError('those', ['crane'], [[0, 0, 0, 2, 0]])));
  assert(/letter C/.test(hardModeError('mound', ['crane'], [[1, 0, 0, 2, 0]])));
  assert.equal(score({ solved: true, ms: 0, marks: [1] }, 60000), 650);
  assert.equal(score({ solved: false, marks: [[2, 0, 2], [0, 0, 2]] }, 60000), 20);

  await new Promise(r => server.listen(0, r));
  const url = 'ws://localhost:' + server.address().port;
  const cli = async first => {
    const c = { log: [] }; c.ws = new WebSocket(url);
    c.ws.on('message', b => { const m = JSON.parse(b); c.log.push(m); if (m.t === 'state') c.s = m; if (m.t === 'joined') c.seat = m; });
    await new Promise(r => c.ws.on('open', r)); c.tx = o => c.ws.send(JSON.stringify(o)); if (first) c.tx(first); await sleep(30); return c;
  };
  const until = async (f, what, ms = 3000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) throw Error('timeout: ' + what); await sleep(5); } };

  const a = await cli({ t: 'create', name: 'Ann' }), code = a.seat.code;
  const b = await cli({ t: 'join', code: code.toLowerCase(), name: 'Ann' }), c = await cli({ t: 'join', code, name: '<b>Cy</b>' });
  assert.deepEqual(a.s.players.map(p => p.name), ['Ann', 'Ann 2', '<b>Cy</b>']);
  const bad = await cli({ t: 'join', code: 'AAAA', name: 'x' }); assert.equal(bad.log[0].t, 'error');
  b.tx({ t: 'settings', settings: { rounds: 20 } }); await sleep(20); assert.equal(a.s.settings.rounds, 10, 'only the host edits settings');
  a.tx({ t: 'settings', settings: { rounds: 3, seconds: 999 } }); await sleep(20); assert.equal(b.s.settings.rounds, 3); assert.equal(b.s.settings.seconds, 60);

  a.tx({ t: 'start' }); await until(() => b.s.phase === 'playing', 'round 1');
  const room = rooms.get(code); let ans = room.answer;
  assert(!JSON.stringify([a.log, b.log, c.log]).includes(`"${ans}"`), 'the answer must not leak');
  b.tx({ t: 'guess', word: 'zzzzz' }); await sleep(20); assert(b.log.some(m => m.t === 'bad' && /word list/.test(m.why)));
  a.tx({ t: 'guess', word: ans }); await until(() => a.s.my.solved, 'a solved');
  assert.equal(a.s.answer, ans); assert.equal(b.s.answer, null); assert.equal(b.s.players[0].words, undefined, 'letters of others stay hidden');
  a.tx({ t: 'chat', text: 'spoiler ' + ans }); await sleep(20); assert.equal(a.s.chat.length, 1); assert.equal(b.s.chat.length, 0, 'spoilers are held back');
  b.tx({ t: 'chat', text: 'help' }); await sleep(20); assert.equal(a.s.chat.length, 1);
  // drop and return to the same seat mid-round
  c.ws.close(); await sleep(30); assert.equal(a.s.players[2].on, false);
  const c2 = await cli({ t: 'join', code, token: c.seat.token, rejoin: true }); assert.equal(c2.s.you, 3); assert.equal(c2.s.my.active, true);
  b.tx({ t: 'guess', word: ans }); c2.tx({ t: 'guess', word: ans });
  await until(() => a.s.phase === 'reveal', 'early finish'); assert.equal(b.s.chat.length, 1);
  assert(a.s.players[0].score > a.s.players[1].score, 'faster scores more');

  await until(() => a.s.phase === 'playing' && a.s.round === 2, 'round 2'); assert.notEqual(room.answer, ans);
  await until(() => a.s.phase === 'reveal', 'timeout ends round'); assert.equal(a.s.players[0].gain, 0);
  a.ws.close(); await until(() => b.s.host === 2, 'host moves on');       // host vanishes
  await until(() => b.s.phase === 'playing' && b.s.round === 3, 'round 3'); 
  b.tx({ t: 'guess', word: room.answer }); c2.tx({ t: 'guess', word: room.answer });
  await until(() => b.s.phase === 'final', 'final'); assert.equal(b.s.players[1].history.length, 3);
  b.tx({ t: 'again' }); await until(() => c2.s.phase === 'lobby', 'rematch'); assert(c2.s.players.every(p => p.score === 0));
  b.tx({ t: 'kick', id: 3 }); await until(() => c2.log.some(m => m.t === 'gone'), 'kick');
  b.tx({ t: 'leave' }); await sleep(30);
  console.log('All checks passed'); process.exit(0);
})().catch(e => { console.error(e); process.exit(1); });
