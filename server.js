'use strict';
// Servidor Neon Strike Online: serve o jogo (public/) e o multiplayer (Socket.IO) no mesmo endereço.
const http = require('http'), fs = require('fs'), path = require('path');
const { Server } = require('socket.io');
const { Store } = require('./lib/store'), { Rooms } = require('./lib/rooms');
const PORT = process.env.PORT || 3000, PUB = path.join(__dirname, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.ico': 'image/x-icon' };

const server = http.createServer((req, res) => {
  let f = decodeURIComponent(req.url.split('?')[0]);
  if (f === '/health') return res.end('ok');
  if (f === '/') f = '/index.html';
  const fp = path.join(PUB, path.normalize(f));
  if (!fp.startsWith(PUB)) { res.statusCode = 403; return res.end(); }
  fs.readFile(fp, (e, d) => { if (e) { res.statusCode = 404; return res.end('404'); } res.setHeader('Content-Type', MIME[path.extname(fp)] || 'application/octet-stream'); res.setHeader('Cache-Control', 'no-cache'); res.end(d); });
});
const io = new Server(server, { cors: { origin: process.env.CORS_ORIGIN || '*' }, maxHttpBufferSize: 1e5, pingInterval: 10000, pingTimeout: 15000 });
const store = new Store({ file: path.join(process.env.DATA_DIR || path.join(__dirname, 'data'), 'db.json') });
const online = new Map(); // uid -> Set(sockets)
const emitUser = (uid, ev, d) => { const s = online.get(uid); if (s) s.forEach(k => k.emit(ev, d)); };
const rooms = new Rooms(store, {
  room: (r, ev, d, except) => r.players.forEach(p => { if (p.uid !== except) emitUser(p.uid, ev, d); }),
  user: emitUser, presence: uid => pushFriendsOf(uid) });

function fpay(u) {
  return {
    friends: u.friends.map(id => { const f = store.user(id); if (!f) return null; const st = online.has(id) ? rooms.status(id) : { st: 'off' }; return { id, name: f.name, lv: store.pub(f).lv, st: st.st, code: st.code || null }; }).filter(Boolean),
    reqIn: u.reqIn.map(id => store.user(id)).filter(Boolean).map(x => store.pub(x)), reqOut: u.reqOut.map(id => store.user(id)).filter(Boolean).map(x => store.pub(x)) };
}
const pushF = uid => { if (online.has(uid)) emitUser(uid, 'friends', fpay(store.user(uid))); };
function pushFriendsOf(uid) { const u = store.user(uid); if (!u) return; pushF(uid); u.friends.forEach(pushF); }
const meOf = u => ({ id: u.id, name: u.name, profile: u.profile, stats: u.stats });
const fails = new Map();
const chk = ip => { const f = fails.get(ip); if (f && f.n >= 8 && Date.now() - f.t < 300000) throw new Error('Muitas tentativas. Aguarde 5 minutos.'); };
const bad = ip => { const f = fails.get(ip) || { n: 0, t: 0 }; f.n++; f.t = Date.now(); fails.set(ip, f); };

io.on('connection', s => {
  let n = 0; const rl = setInterval(() => { n = 0; }, 1000);
  const ip = String(s.handshake.headers['x-forwarded-for'] || s.handshake.address || '').split(',')[0].trim();
  const on = (ev, fn, auth = true) => s.on(ev, async (d, ack) => {
    if (++n > 200) { s.disconnect(true); return; }
    ack = typeof ack === 'function' ? ack : () => {};
    try { let u = null; if (auth) { u = store.user(s.data.uid); if (!u) throw new Error('Faça login'); } ack({ ok: true, ...(await fn(u, d && typeof d === 'object' ? d : {}) || {}) }); }
    catch (e) { ack({ ok: false, err: e.message || 'Erro' }); }
  });
  const begin = (u, fresh) => {
    s.data.uid = u.id; if (!online.has(u.id)) online.set(u.id, new Set()); online.get(u.id).add(s);
    setTimeout(() => { if (rooms.get(u.id)) rooms.away(u.id, false); pushFriendsOf(u.id); s.emit('online', { n: online.size }); }, 80);
    return { me: meOf(u), ...(fresh ? { token: store.issue(u) } : {}) };
  };
  on('auth:register', async (_, d) => { chk(ip); try { return begin(await store.register(d.name, d.pass), true); } catch (e) { bad(ip); throw e; } }, false);
  on('auth:login', async (_, d) => { chk(ip); try { const u = await store.login(d.name, d.pass); fails.delete(ip); return begin(u, true); } catch (e) { bad(ip); throw e; } }, false);
  on('auth:resume', async (_, d) => { const u = store.byToken(d.token); if (!u) throw new Error('Sessão expirada'); return begin(u, false); }, false);
  on('rank:top', () => ({ res: store.top(20) }));
  on('profile:save', (u, d) => { store.saveProfile(u, d.p); });
  on('friends:get', u => fpay(u));
  on('friends:search', (u, d) => ({ res: store.search(d.q, u) }));
  on('friends:add', (u, d) => { const b = store.fadd(u, d.id); emitUser(b.id, 'toast', { t: u.name + ' enviou um pedido de amizade' }); pushF(u.id); pushF(b.id); });
  on('friends:accept', (u, d) => { const b = store.faccept(u, d.id); emitUser(b.id, 'toast', { t: u.name + ' aceitou seu pedido' }); pushF(u.id); pushF(b.id); });
  on('friends:decline', (u, d) => { const b = store.fdecline(u, d.id); pushF(u.id); if (b) pushF(b.id); });
  on('friends:remove', (u, d) => { const b = store.fremove(u, d.id); pushF(u.id); if (b) pushF(b.id); });
  const fr = (u, id) => { id = String(id); if (!u.friends.includes(id)) throw new Error('Esse jogador não é seu amigo'); return id; };
  on('dm:get', (u, d) => ({ m: store.dmGet(u.id, fr(u, d.id)) }));
  on('dm:send', (u, d) => { const id = fr(u, d.id), t = String(d.t || '').trim().slice(0, 200); if (!t) throw new Error('Mensagem vazia'); const m = store.dmAdd(u.id, id, t); emitUser(id, 'dm', { from: u.id, name: u.name, m }); return { m }; });
  const rs = r => ({ room: rooms.state(r) });
  on('room:create', (u, d) => { const r = rooms.create(u, d); rooms.pub(r); pushFriendsOf(u.id); return rs(r); });
  on('room:join', (u, d) => rs(rooms.join(u, d.code)));
  on('room:joinFriend', (u, d) => { const id = fr(u, d.id), r = rooms.get(id); if (!r) throw new Error('Seu amigo não está em uma sala'); return rs(rooms.join(u, r.code, { code: 1 })); });
  on('room:quick', (u, d) => { const r = rooms.quick(u, d.mode); rooms.pub(r); pushFriendsOf(u.id); return rs(r); });
  on('room:leave', u => { rooms.leave(u.id); });
  on('room:list', () => ({ rooms: rooms.list() }));
  on('room:team', (u, d) => { rooms.setTeam(u.id, d.t); });
  on('room:start', u => { rooms.start(u.id); });
  on('room:invite', (u, d) => { const id = String(d.id), r = rooms.invite(u, id); if (!online.has(id)) throw new Error('Seu amigo está offline'); emitUser(id, 'invite', { from: u.name, fid: u.id, code: r.code, mode: r.mode, name: r.name }); });
  on('room:chat', (u, d) => { const r = rooms.get(u.id), t = String(d.t || '').trim().slice(0, 120); if (r && t) rooms.out.room(r, 'room:chat', { id: u.id, n: u.name, t }); });
  on('in', (u, d) => { rooms.input(u.id, d, Date.now()); });
  on('shot', (u, d) => { rooms.shot(u.id, d, Date.now()); });
  s.on('disconnect', () => {
    clearInterval(rl); const uid = s.data.uid; if (!uid) return; const set = online.get(uid); if (set) { set.delete(s); if (!set.size) { online.delete(uid); rooms.away(uid, true); pushFriendsOf(uid); } }
  });
});
setInterval(() => rooms.tick(Date.now()), 50);
setInterval(() => io.emit('online', { n: online.size }), 5000);
const bye = () => store.flush().finally(() => process.exit(0)); process.on('SIGTERM', bye); process.on('SIGINT', bye);
store.init().then(() => server.listen(PORT, () => console.log('Neon Strike Online na porta ' + PORT + (process.env.DATABASE_URL ? ' (PostgreSQL)' : ' (arquivo local)')))).catch(e => { console.error(e); process.exit(1); });
