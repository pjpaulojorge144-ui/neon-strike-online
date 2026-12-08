'use strict';
const path = require('path'), http = require('http');
const express = require('express'), { Server } = require('socket.io');
const store = require('./store'), { Match } = require('./match');

const PORT = process.env.PORT || 3000;
const app = express(); app.disable('x-powered-by');
app.get('/healthz', (q, s) => s.type('text').send('ok'));
const fs = require('fs');
const PUB = path.join(__dirname, 'public');
if (fs.existsSync(path.join(PUB, 'index.html'))) app.use(express.static(PUB));
else { const page = path.join(__dirname, 'index.html'); app.get(['/', '/index.html'], (q, s) => s.sendFile(page)); } // versão com arquivos soltos
const srv = http.createServer(app);
const origins = (process.env.ALLOWED_ORIGINS || '').split(',').map(s => s.trim()).filter(Boolean);
const io = new Server(srv, { cors: origins.length ? { origin: origins } : undefined, maxHttpBufferSize: 1e5, pingInterval: 10000, pingTimeout: 15000 });

/* ---------- estado em memória ---------- */
const socks = new Map();     // uid -> socket ativo
const rooms = new Map();     // code -> sala
const userRoom = new Map();  // uid -> sala
const awayT = new Map();     // uid -> timer de reconexão
const MAX_PLAYERS = 8, MIN_START = 2, AWAY_MS = 30000, ALPHA = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ctl = new Map(), authTry = new Map();

const emit = (uid, ev, d) => { const s = socks.get(uid); if (s) s.emit(ev, d); };
const clip = (t, n) => String(t == null ? '' : t).replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, n);
const ipOf = s => String(s.handshake.headers['x-forwarded-for'] || s.handshake.address || '').split(',')[0].trim();
function limited(s, key, n, ms) { // limite simples por socket
  const now = Date.now(), k = s.id + key, r = ctl.get(k);
  if (!r || now - r.t > ms) { ctl.set(k, { t: now, n: 1 }); return false; }
  return ++r.n > n;
}
setInterval(() => { const now = Date.now(); for (const [k, v] of ctl) if (now - v.t > 60000) ctl.delete(k); for (const [k, v] of authTry) if (now - v.t > 60000) authTry.delete(k); }, 30000).unref();

let onlineT = null;
const pushOnline = () => { if (onlineT) return; onlineT = setTimeout(() => { onlineT = null; io.emit('online', { n: socks.size }); }, 800); };

/* ---------- amigos ---------- */
function friendsView(u) {
  const row = id => { const f = store.byId(id), r = userRoom.get(id), on = socks.has(id);
    return { id, name: f.name, lv: store.lvOf(f), st: !on ? 'off' : (r && r.st === 'match' ? 'match' : 'lobby'), code: on && r && r.players.size < MAX_PLAYERS ? r.code : undefined }; };
  const nm = id => ({ id, name: store.byId(id).name });
  return { friends: u.friends.map(row), reqIn: u.reqIn.map(nm), reqOut: u.reqOut.map(nm) };
}
const pushFriends = uid => { const u = store.byId(uid); if (u && socks.has(uid)) emit(uid, 'friends', friendsView(u)); };
const notifyFriends = uid => { const u = store.byId(uid); if (u) u.friends.forEach(pushFriends); };

/* ---------- salas ---------- */
function roomView(r) {
  return { code: r.code, name: r.name, mode: r.mode, priv: r.priv ? 1 : 0, max: MAX_PLAYERS, host: r.host, st: r.st,
    players: [...r.players.values()].map(p => ({ id: p.id, n: p.n, lv: p.lv, ch: p.ch, t: p.t, away: p.away ? 1 : 0 })) };
}
const pushRoom = r => { const v = roomView(r); r.players.forEach(p => emit(p.id, 'room:state', v)); };
const toRoom = (r, ev, d) => r.players.forEach(p => emit(p.id, ev, d));
function newCode() { let c; do { c = Array.from({ length: 5 }, () => ALPHA[Math.floor(Math.random() * ALPHA.length)]).join(''); } while (rooms.has(c)); return c; }
const teamCount = (r, t) => [...r.players.values()].filter(p => p.t === t).length;

function mkRoom(u, mode, priv, auto) {
  const r = { code: newCode(), name: 'Sala de ' + u.name, mode: mode === 'tdm' ? 'tdm' : 'dm', priv: !!priv, auto: !!auto, host: u.id, st: 'lobby', players: new Map(), match: null, autoT: null, tickAt: 0, noStartUntil: 0, endT: null };
  rooms.set(r.code, r); return r;
}
function joinRoom(r, u) {
  if (userRoom.get(u.id) === r) return { ok: true, room: roomView(r) };
  if (r.players.size >= MAX_PLAYERS) return { ok: false, err: 'Sala cheia' };
  if (r.match && r.match.state === 'over') return { ok: false, err: 'A partida está terminando, tente em instantes' };
  leaveRoom(u.id, true);
  const t = r.mode === 'tdm' ? (teamCount(r, 0) <= teamCount(r, 1) ? 0 : 1) : 0;
  const p = { id: u.id, n: u.name, lv: store.lvOf(u), ch: u.profile.char | 0, t, away: false };
  r.players.set(u.id, p); userRoom.set(u.id, r);
  if (r.match) { r.match.addPlayer(p); emit(u.id, 'room:state', roomView(r)); emit(u.id, 'match:start', r.match.startPayload(u.id, roomView(r))); }
  pushRoom(r); notifyFriends(u.id); pushFriends(u.id); autoCheck(r);
  return { ok: true, room: roomView(r) };
}
function leaveRoom(uid, silent) {
  const r = userRoom.get(uid); if (!r) return;
  clearTimeout(awayT.get(uid)); awayT.delete(uid);
  r.players.delete(uid); userRoom.delete(uid);
  if (r.match) r.match.removePlayer(uid);
  if (!r.players.size) { destroyRoom(r); }
  else { if (r.host === uid) r.host = r.players.keys().next().value; pushRoom(r); autoCheck(r); }
  if (!silent) { pushFriends(uid); }
  notifyFriends(uid);
}
function destroyRoom(r) { clearTimeout(r.autoT); clearTimeout(r.endT); r.match = null; rooms.delete(r.code); }

function autoCheck(r) { // salas rápidas iniciam sozinhas com 2+ jogadores
  if (!r.auto || r.st !== 'lobby') return;
  const n = [...r.players.values()].filter(p => !p.away).length;
  if (n < MIN_START) { clearTimeout(r.autoT); r.autoT = null; return; }
  if (r.autoT) return;
  const wait = Math.max(6000, r.noStartUntil - Date.now());
  toRoom(r, 'toast', { t: 'Partida inicia em ' + Math.round(wait / 1000) + 's' });
  r.autoT = setTimeout(() => { r.autoT = null; if (rooms.has(r.code) && r.st === 'lobby') startMatch(r); }, wait);
}
function startMatch(r) {
  const ps = [...r.players.values()].filter(p => !p.away);
  if (ps.length < MIN_START) return { ok: false, err: 'Precisa de 2+ jogadores' };
  if (r.mode === 'tdm' && (!teamCount(r, 0) || !teamCount(r, 1))) ps.forEach((p, i) => { p.t = i % 2; }); // equilibra equipes
  clearTimeout(r.autoT); r.autoT = null; r.st = 'match';
  const m = r.match = new Match(r.mode, {
    send: (uid, ev, d, vol) => { const s = socks.get(uid); if (s) (vol ? s.volatile : s).emit(ev, d); },
    all: (ev, d, vol, except) => r.players.forEach(p => { if (p.id !== except) { const s = socks.get(p.id); if (s) (vol ? s.volatile : s).emit(ev, d); } }),
    end: res => endMatch(r, res)
  });
  ps.forEach(p => m.addPlayer(p));
  r.tickAt = Date.now(); pushRoom(r);
  const v = roomView(r); ps.forEach(p => emit(p.id, 'match:start', m.startPayload(p.id, v)));
  ps.forEach(p => { pushFriends(p.id); notifyFriends(p.id); });
  return { ok: true };
}
function endMatch(r, res) {
  const rows = res.rows;
  res.players.forEach(mp => {
    const u = store.byId(mp.id); if (!u) return;
    const win = res.win.includes(mp.id), rw = { co: 100 + mp.k * 20 + (win ? 250 : 0), xp: 40 + mp.k * 6 + (win ? 60 : 0), bx: 15 + mp.k * 2 + (win ? 30 : 0) };
    if (res.valid) { emit(u.id, 'profile', store.addReward(u, rw, win)); emit(u.id, 'stats', store.addStats(u, mp.k, win)); }
    else rw.co = rw.xp = rw.bx = 0;
    emit(u.id, 'match:end', { you: { win, rw }, win: res.win, sc: res.sc, rows, valid: res.valid });
  });
  r.endT = setTimeout(() => { // volta para o saguão
    if (!rooms.has(r.code)) return;
    r.st = 'lobby'; r.match = null; r.noStartUntil = Date.now() + 8000;
    for (const p of [...r.players.values()]) if (p.away) leaveRoom(p.id, true);
    if (rooms.has(r.code)) { pushRoom(r); r.players.forEach(p => pushFriends(p.id)); autoCheck(r); }
  }, 12000);
}
setInterval(() => { // relógio das partidas
  const now = Date.now();
  for (const r of rooms.values()) if (r.match) { const dt = Math.min(.25, (now - r.tickAt) / 1000); r.tickAt = now; r.match.tick(dt); }
}, 50);

/* ---------- conexões ---------- */
function attach(s, u, cb, res) {
  const old = socks.get(u.id);
  if (old && old !== s) { old.emit('toast', { t: 'Sua conta entrou em outro lugar' }); old.data.uid = null; old.disconnect(true); }
  s.data.uid = u.id; socks.set(u.id, s);
  clearTimeout(awayT.get(u.id)); awayT.delete(u.id);
  cb(Object.assign({ ok: true, me: store.me(u) }, res));
  pushOnline(); pushFriends(u.id); notifyFriends(u.id);
  const r = userRoom.get(u.id);
  if (r) { // reconectou durante uma sala/partida
    const p = r.players.get(u.id); if (p) { p.away = false; p.ch = u.profile.char | 0; }
    if (r.match) r.match.setAway(u.id, false);
    pushRoom(r);
    if (r.match && r.match.state !== 'over' && r.match.players.has(u.id)) emit(u.id, 'match:start', r.match.startPayload(u.id, roomView(r)));
  }
}
const needLogin = s => s.data.uid ? store.byId(s.data.uid) : null;

io.on('connection', s => {
  s.data.uid = null; s.emit('online', { n: socks.size });
  /* Registra um handler com ack, validação de login e limite de taxa */
  const on = (ev, auth, fn) => s.on(ev, async (d, cb) => {
    if (typeof d === 'function') { cb = d; d = {}; }
    if (typeof cb !== 'function') cb = () => {};
    try {
      if (limited(s, ev, 20, 5000)) return cb({ ok: false, err: 'Devagar! Muitas ações seguidas' });
      let u = null;
      if (auth) { u = needLogin(s); if (!u) return cb({ ok: false, err: 'Entre na sua conta' }); }
      const r = await fn(u, d && typeof d === 'object' ? d : {}, cb);
      if (r) cb(r);
    } catch (e) { console.error('[' + ev + ']', e); cb({ ok: false, err: 'Erro interno do servidor' }); }
  });

  const authIn = fn => async (u, d, cb) => {
    const ip = ipOf(s), a = authTry.get(ip) || { t: Date.now(), n: 0 };
    if (Date.now() - a.t > 60000) { a.t = Date.now(); a.n = 0; }
    if (a.n >= 12) return { ok: false, err: 'Muitas tentativas. Aguarde um minuto' };
    a.n++; authTry.set(ip, a);
    const r = await fn(d); if (!r.ok) return r;
    attach(s, r.user, cb, { token: store.newToken(r.user.id) });
  };
  on('auth:register', false, authIn(d => store.register(d.name, d.pass)));
  on('auth:login', false, authIn(d => store.login(d.name, d.pass)));
  on('auth:resume', false, async (u, d, cb) => {
    const x = store.resume(d.token); if (!x) return { ok: false, err: 'Sessão expirada' };
    attach(s, x, cb, {});
  });
  on('auth:logout', true, async (u, d) => { if (d.token) store.dropToken(d.token); leaveRoom(u.id); socks.delete(u.id); s.data.uid = null; pushOnline(); notifyFriends(u.id); return { ok: true }; });

  s.on('profile:save', d => { const u = needLogin(s); if (u && d && !limited(s, 'ps', 6, 10000)) store.saveProfile(u, d.p); });
  on('rank:top', false, async () => ({ ok: true, res: store.top(20) }));

  /* amigos */
  const fr = fn => async (u, d) => { const r = fn(u, Number(d.id)); if (r.ok) { pushFriends(u.id); if (r.b) pushFriends(r.b.id); } return { ok: r.ok, err: r.err }; };
  on('friends:search', true, async (u, d) => ({ ok: true, res: store.search(u, d.q) }));
  on('friends:add', true, fr(store.friendAdd)); on('friends:accept', true, fr(store.friendAccept));
  on('friends:decline', true, fr(store.friendDecline)); on('friends:remove', true, fr(store.friendRemove));
  on('dm:get', true, async (u, d) => { const id = Number(d.id); if (!u.friends.includes(id)) return { ok: false, err: 'Só entre amigos' }; return { ok: true, m: store.dmGet(u.id, id) }; });
  on('dm:send', true, async (u, d) => {
    const id = Number(d.id), t = clip(d.t, 200); if (!t) return { ok: false, err: 'Mensagem vazia' };
    if (!u.friends.includes(id)) return { ok: false, err: 'Só entre amigos' };
    const m = store.dmAdd(u.id, id, t); emit(id, 'dm', { from: u.id, name: u.name, m }); return { ok: true, m };
  });

  /* salas */
  const modeOf = m => m === 'tdm' ? 'tdm' : 'dm';
  on('room:quick', true, async (u, d) => {
    const mode = modeOf(d.mode); let r = [...rooms.values()].find(x => x.auto && !x.priv && x.mode === mode && x.players.size < MAX_PLAYERS && (!x.match || x.match.state !== 'over') && !x.players.has(u.id));
    if (!r) r = mkRoom(u, mode, false, true);
    return joinRoom(r, u);
  });
  on('room:create', true, async (u, d) => { leaveRoom(u.id, true); return joinRoom(mkRoom(u, modeOf(d.mode), d.priv, false), u); });
  on('room:join', true, async (u, d) => { const r = rooms.get(clip(d.code, 5).toUpperCase()); return r ? joinRoom(r, u) : { ok: false, err: 'Sala não encontrada' }; });
  on('room:joinFriend', true, async (u, d) => {
    const id = Number(d.id); if (!u.friends.includes(id)) return { ok: false, err: 'Esse jogador não é seu amigo' };
    const r = userRoom.get(id); return r ? joinRoom(r, u) : { ok: false, err: 'Seu amigo não está em uma sala' };
  });
  on('room:list', true, async () => ({ ok: true, rooms: [...rooms.values()].filter(r => !r.priv && r.players.size < MAX_PLAYERS).sort((a, b) => b.players.size - a.players.size).slice(0, 30)
    .map(r => ({ code: r.code, name: r.name, mode: r.mode, n: r.players.size, max: MAX_PLAYERS, state: r.st })) }));
  on('room:invite', true, async (u, d) => {
    const r = userRoom.get(u.id), id = Number(d.id); if (!r) return { ok: false, err: 'Você não está em uma sala' };
    if (!u.friends.includes(id)) return { ok: false, err: 'Esse jogador não é seu amigo' };
    if (!socks.has(id)) return { ok: false, err: 'Seu amigo está offline' };
    emit(id, 'invite', { from: u.name, mode: r.mode, code: r.code }); return { ok: true };
  });
  on('room:team', true, async (u, d) => {
    const r = userRoom.get(u.id); if (!r || r.st !== 'lobby' || r.mode !== 'tdm') return { ok: false, err: 'Indisponível agora' };
    const t = d.t == 1 ? 1 : 0, p = r.players.get(u.id);
    if (p.t !== t && teamCount(r, t) >= MAX_PLAYERS / 2) return { ok: false, err: 'Equipe cheia' };
    p.t = t; pushRoom(r); return { ok: true };
  });
  on('room:start', true, async (u) => {
    const r = userRoom.get(u.id); if (!r) return { ok: false, err: 'Você não está em uma sala' };
    if (r.host !== u.id) return { ok: false, err: 'Só o líder inicia a partida' };
    if (r.st !== 'lobby') return { ok: false, err: 'A partida já começou' };
    return startMatch(r);
  });
  on('room:leave', true, async (u) => { leaveRoom(u.id); return { ok: true }; });
  on('room:chat', true, async (u, d) => {
    const r = userRoom.get(u.id), t = clip(d.t, 120); if (!r || !t) return { ok: false, err: 'Mensagem vazia' };
    if (limited(s, 'chat', 4, 4000)) return { ok: false, err: 'Mais devagar no chat' };
    toRoom(r, 'room:chat', { id: u.id, n: u.name, t }); return { ok: true };
  });

  /* partida: posição e tiros (sem ack, alta frequência) */
  s.on('in', d => { const r = s.data.uid && userRoom.get(s.data.uid); if (r && r.match && !limited(s, 'in', 60, 1000)) r.match.input(s.data.uid, d); });
  s.on('shot', d => { const r = s.data.uid && userRoom.get(s.data.uid); if (r && r.match && !limited(s, 'shot', 40, 1000)) r.match.shot(s.data.uid, d); });

  s.on('disconnect', () => {
    const uid = s.data.uid; if (!uid || socks.get(uid) !== s) return;
    socks.delete(uid); pushOnline(); notifyFriends(uid);
    const r = userRoom.get(uid); if (!r) return;
    const p = r.players.get(uid); if (p) p.away = true;
    if (r.match) r.match.setAway(uid, true);
    pushRoom(r);
    awayT.set(uid, setTimeout(() => { awayT.delete(uid); if (!socks.has(uid)) leaveRoom(uid, true); }, AWAY_MS));
  });
});

srv.listen(PORT, () => console.log('NEON STRIKE online na porta ' + PORT));
const bye = () => { store.flush(); process.exit(0); };
process.on('SIGTERM', bye); process.on('SIGINT', bye);
module.exports = { srv, io };
