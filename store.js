'use strict';
/* Persistência (arquivo JSON), contas, amigos e mensagens diretas. Sem dependências externas. */
const fs = require('fs'), path = require('path'), crypto = require('crypto'), { promisify } = require('util');
const scrypt = promisify(crypto.scrypt);
const DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const FILE = path.join(DIR, 'db.json');
const NAME_RE = /^[A-Za-z0-9_\u00C0-\u00FF]{3,12}$/;
const MAX_FRIENDS = 100, TOKEN_TTL = 60 * 864e5;

let db = { nextId: 10000001, users: {}, tokens: {}, dms: {} };
try {
  fs.mkdirSync(DIR, { recursive: true });
  if (fs.existsSync(FILE)) db = Object.assign(db, JSON.parse(fs.readFileSync(FILE, 'utf8')));
} catch (e) { console.error('[db] erro ao carregar:', e.message); }

let timer = null;
function flush() {
  clearTimeout(timer); timer = null;
  try { const tmp = FILE + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(db)); fs.renameSync(tmp, FILE); }
  catch (e) { console.error('[db] erro ao salvar:', e.message); }
}
const save = () => { if (!timer) timer = setTimeout(flush, 1500); };

const nameKey = n => n.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const byId = id => db.users[Number(id)] || null;
const byName = n => { const k = nameKey(String(n || '')); return Object.values(db.users).find(u => u.key === k) || null; };
const lvOf = u => 1 + Math.floor((u.profile.xp || 0) / 150);
const me = u => ({ id: u.id, name: u.name, profile: u.profile, stats: u.stats });

async function hashPw(pw, salt) { return (await scrypt(pw, salt, 32)).toString('hex'); }

async function register(name, pass) {
  name = String(name || '').trim(); pass = String(pass || '');
  if (!NAME_RE.test(name)) return { ok: false, err: 'Nick: 3 a 12 letras, números ou _' };
  if (pass.length < 6 || pass.length > 64) return { ok: false, err: 'Senha: mínimo de 6 caracteres' };
  if (byName(name)) return { ok: false, err: 'Esse nick já está em uso' };
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = await hashPw(pass, salt);
  if (byName(name)) return { ok: false, err: 'Esse nick já está em uso' }; // revalida após o await
  const id = db.nextId++;
  const u = { id, name, key: nameKey(name), salt, hash, profile: {}, stats: { k: 0, w: 0, m: 0 }, friends: [], reqIn: [], reqOut: [], created: Date.now() };
  db.users[id] = u; save();
  return { ok: true, user: u };
}
async function login(name, pass) {
  const u = byName(String(name || '').trim());
  if (!u) return { ok: false, err: 'Nick ou senha incorretos' };
  const h = await hashPw(String(pass || ''), u.salt);
  const a = Buffer.from(h, 'hex'), b = Buffer.from(u.hash, 'hex');
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, err: 'Nick ou senha incorretos' };
  return { ok: true, user: u };
}
function newToken(uid) {
  const t = crypto.randomBytes(32).toString('hex'), now = Date.now();
  for (const k in db.tokens) if (now - db.tokens[k].ts > TOKEN_TTL) delete db.tokens[k];
  db.tokens[sha(t)] = { uid, ts: now }; save(); return t;
}
function resume(t) {
  const r = db.tokens[sha(String(t || ''))];
  if (!r || Date.now() - r.ts > TOKEN_TTL) return null;
  return byId(r.uid);
}
function dropToken(t) { delete db.tokens[sha(String(t || ''))]; save(); }

/* ---- perfil (sanitiza o que o cliente envia) ---- */
const NUM = { xp: [0, 1e9], rp: [0, 1e6], co: [0, 1e9], di: [0, 1e8], char: [0, 50], wp: [0, 20], pet: [-1, 50], bx: [0, 1e7], prem: [0, 1], daily: [0, 1e13] };
const ARR = ['oc', 'ow', 'op', 'wl', 'bf', 'bq'];
function clean(v, d = 0) {
  if (d > 4) return undefined;
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  if (typeof v === 'boolean') return v;
  if (typeof v === 'string') return v.slice(0, 40);
  if (Array.isArray(v)) return v.slice(0, 100).map(x => clean(x, d + 1)).filter(x => x !== undefined);
  if (v && typeof v === 'object') {
    const o = {}; let n = 0;
    for (const k of Object.keys(v)) { if (++n > 30) break; if (/^[\w-]{1,20}$/.test(k)) { const c = clean(v[k], d + 1); if (c !== undefined) o[k] = c; } }
    return o;
  }
  return undefined;
}
function saveProfile(u, p) {
  if (!p || typeof p !== 'object') return;
  for (const k in NUM) if (typeof p[k] === 'number' && Number.isFinite(p[k])) u.profile[k] = Math.min(NUM[k][1], Math.max(NUM[k][0], Math.round(p[k])));
  for (const k of ARR) if (Array.isArray(p[k])) u.profile[k] = clean(p[k]);
  if (p.ev && typeof p.ev === 'object') u.profile.ev = clean(p.ev);
  save();
}
function addReward(u, rw, win) {
  const p = u.profile;
  p.xp = (p.xp || 0) + rw.xp; p.co = (p.co || 0) + rw.co; p.bx = (p.bx || 0) + rw.bx;
  p.rp = Math.max(0, (p.rp || 0) + (win ? 25 : -8));
  save(); return { xp: p.xp, co: p.co, bx: p.bx, rp: p.rp };
}
function addStats(u, kills, win) { u.stats.k += kills; u.stats.m++; if (win) u.stats.w++; save(); return u.stats; }

function top(n = 20) {
  return Object.values(db.users).sort((a, b) => (b.profile.rp || 0) - (a.profile.rp || 0) || b.stats.k - a.stats.k).slice(0, n)
    .map(u => ({ id: u.id, name: u.name, lv: lvOf(u), k: u.stats.k, w: u.stats.w, rp: u.profile.rp || 0 }));
}

/* ---- amigos ---- */
const rel = (a, id) => a.friends.includes(id) ? 'friend' : a.reqOut.includes(id) ? 'sent' : a.reqIn.includes(id) ? 'received' : 'none';
function search(a, q) {
  q = String(q || '').trim(); if (!q) return [];
  const k = nameKey(q), isId = /^\d{5,}$/.test(q);
  return Object.values(db.users).filter(u => u.id !== a.id && (isId ? String(u.id) === q : u.key.includes(k))).slice(0, 10)
    .map(u => ({ id: u.id, name: u.name, lv: lvOf(u), rel: rel(a, u.id) }));
}
const pull = (arr, id) => { const i = arr.indexOf(id); if (i >= 0) arr.splice(i, 1); };
function friendAdd(a, id) {
  const b = byId(id); if (!b || b.id === a.id) return { ok: false, err: 'Jogador não encontrado' };
  if (a.friends.includes(b.id)) return { ok: false, err: 'Vocês já são amigos' };
  if (a.reqOut.includes(b.id)) return { ok: false, err: 'Pedido já enviado' };
  if (a.friends.length >= MAX_FRIENDS || b.friends.length >= MAX_FRIENDS) return { ok: false, err: 'Limite de amigos atingido' };
  if (a.reqIn.includes(b.id)) return friendAccept(a, b.id);
  if (b.reqIn.length >= 50) return { ok: false, err: 'Esse jogador tem pedidos demais' };
  a.reqOut.push(b.id); b.reqIn.push(a.id); save(); return { ok: true, b };
}
function friendAccept(a, id) {
  const b = byId(id); if (!b || !a.reqIn.includes(b.id)) return { ok: false, err: 'Pedido não encontrado' };
  pull(a.reqIn, b.id); pull(b.reqOut, a.id); a.friends.push(b.id); b.friends.push(a.id); save(); return { ok: true, b };
}
function friendDecline(a, id) { const b = byId(id); if (!b) return { ok: false, err: 'Jogador não encontrado' }; pull(a.reqIn, b.id); pull(b.reqOut, a.id); save(); return { ok: true, b }; }
function friendRemove(a, id) { const b = byId(id); if (!b) return { ok: false, err: 'Jogador não encontrado' }; pull(a.friends, b.id); pull(b.friends, a.id); save(); return { ok: true, b }; }

/* ---- mensagens diretas ---- */
const dkey = (a, b) => Math.min(a, b) + '_' + Math.max(a, b);
const dmGet = (a, b) => (db.dms[dkey(a, b)] || []).slice(-60).map(m => ({ f: m.f, t: m.t }));
function dmAdd(a, b, t) { const k = dkey(a, b), l = db.dms[k] || (db.dms[k] = []); const m = { f: a, t, ts: Date.now() }; l.push(m); if (l.length > 100) l.shift(); save(); return { f: a, t }; }

module.exports = { register, login, newToken, resume, dropToken, byId, byName, me, lvOf, saveProfile, addReward, addStats, top, search, friendAdd, friendAccept, friendDecline, friendRemove, dmGet, dmAdd, flush, NAME_RE };
