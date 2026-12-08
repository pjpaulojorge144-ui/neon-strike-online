'use strict';
// Contas, amigos, DMs e progresso. Dados em memória + persistência em arquivo JSON
// (DATA_DIR) ou em PostgreSQL online (DATABASE_URL, ex.: Neon/Supabase/Render).
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const scrypt = (p, salt) => new Promise((res, rej) => crypto.scrypt(p, salt, 32, (e, k) => e ? rej(e) : res(k)));
const rm = (a, x) => { const i = a.indexOf(x); if (i >= 0) a.splice(i, 1); };
const PK = ['xp', 'rp', 'co', 'di', 'char', 'wp', 'pet', 'bx', 'prem', 'daily'];
const AK = ['oc', 'ow', 'op', 'wl', 'bf', 'bq'];

class Store {
  constructor(opts = {}) { this.recs = new Map(); this.dirty = new Set(); this.names = new Map(); this.tokens = new Map(); this.file = opts.file || null; this.pg = null; this.timer = null; }
  async init() {
    if (process.env.DATABASE_URL) {
      const { Pool } = require('pg');
      this.pg = new Pool({ connectionString: process.env.DATABASE_URL, ssl: process.env.PGSSL === 'disable' ? false : { rejectUnauthorized: false } });
      await this.pg.query('create table if not exists ns_records(id text primary key, data jsonb not null)');
      (await this.pg.query('select id,data from ns_records')).rows.forEach(r => this.recs.set(r.id, r.data));
    } else if (this.file && fs.existsSync(this.file)) {
      const o = JSON.parse(fs.readFileSync(this.file, 'utf8')); for (const k in o) this.recs.set(k, o[k]);
    }
    for (const [k, v] of this.recs) if (k[0] === 'u') { this.names.set(v.name.toLowerCase(), v.id); v.tokens.forEach(h => this.tokens.set(h, v.id)); }
  }
  touch(k) { this.dirty.add(k); if (!this.timer) this.timer = setTimeout(() => { this.timer = null; this.flush().catch(e => console.error('db:', e.message)); }, 1500); }
  async flush() {
    const keys = [...this.dirty]; this.dirty.clear();
    if (this.pg) { for (const k of keys) await this.pg.query('insert into ns_records(id,data) values($1,$2) on conflict(id) do update set data=excluded.data', [k, this.recs.get(k)]); }
    else if (this.file) { fs.mkdirSync(path.dirname(this.file), { recursive: true }); const o = {}; for (const [k, v] of this.recs) o[k] = v; const t = this.file + '.tmp'; fs.writeFileSync(t, JSON.stringify(o)); fs.renameSync(t, this.file); }
  }
  user(id) { return this.recs.get('u' + id); }
  pub(u) { return { id: u.id, name: u.name, lv: 1 + Math.floor((u.profile.xp || 0) / 150) }; }
  async register(name, pass) {
    name = String(name || '').trim(); pass = String(pass || '');
    if (!/^[A-Za-z0-9_]{3,12}$/.test(name)) throw new Error('Nome: 3 a 12 letras, números ou _');
    if (pass.length < 6 || pass.length > 64) throw new Error('Senha: mínimo 6 caracteres');
    const salt = crypto.randomBytes(16).toString('hex'), hash = (await scrypt(pass, salt)).toString('hex');
    if (this.names.has(name.toLowerCase())) throw new Error('Nome já está em uso');
    let id; do { id = String(100000 + crypto.randomInt(900000)); } while (this.user(id));
    const u = { id, name, salt, hash, tokens: [], profile: {}, stats: { k: 0, d: 0, w: 0, l: 0, m: 0 }, friends: [], reqIn: [], reqOut: [], created: Date.now() };
    this.recs.set('u' + id, u); this.names.set(name.toLowerCase(), id); this.touch('u' + id); return u;
  }
  async login(name, pass) {
    const id = this.names.get(String(name || '').trim().toLowerCase()), u = id && this.user(id);
    if (!u) throw new Error('Usuário ou senha inválidos');
    const h = await scrypt(String(pass || ''), u.salt);
    if (!crypto.timingSafeEqual(h, Buffer.from(u.hash, 'hex'))) throw new Error('Usuário ou senha inválidos');
    return u;
  }
  issue(u) { const t = crypto.randomBytes(24).toString('hex'); u.tokens.push(sha(t)); this.tokens.set(sha(t), u.id); while (u.tokens.length > 5) this.tokens.delete(u.tokens.shift()); this.touch('u' + u.id); return t; }
  byToken(t) { const id = this.tokens.get(sha(String(t || ''))); return id ? this.user(id) : null; }
  saveProfile(u, p) {
    if (!p || typeof p !== 'object') return; const o = u.profile;
    for (const k of PK) if (Number.isFinite(p[k])) o[k] = p[k];
    for (const k of AK) if (Array.isArray(p[k]) && p[k].length < 80) o[k] = p[k].filter(Number.isFinite);
    if (p.ev && typeof p.ev === 'object') o.ev = { m: +p.ev.m || 0, s: +p.ev.s || 0, t: +p.ev.t || 0, k: +p.ev.k || 0, cl: Array.isArray(p.ev.cl) ? p.ev.cl.filter(Number.isFinite).slice(0, 20) : [] };
    this.touch('u' + u.id);
  }
  reward(u, r) { const o = u.profile; o.co = (o.co == null ? 5200 : o.co) + r.co; o.xp = (o.xp || 900) + r.xp; o.bx = (o.bx || 230) + r.bx; this.touch('u' + u.id); }
  stats(u, d) { for (const k in d) u.stats[k] = (u.stats[k] || 0) + d[k]; this.touch('u' + u.id); }
  search(q, me) {
    q = String(q || '').trim().toLowerCase().replace(/^#/, ''); if (q.length < 2) return []; const r = [];
    for (const [k, v] of this.recs) {
      if (k[0] !== 'u' || v.id === me.id) continue;
      if (v.id === q || v.name.toLowerCase().includes(q)) { r.push({ ...this.pub(v), rel: me.friends.includes(v.id) ? 'friend' : me.reqOut.includes(v.id) ? 'sent' : me.reqIn.includes(v.id) ? 'received' : 'none' }); if (r.length >= 10) break; }
    }
    return r;
  }
  top(n) { const r = []; for (const [k, v] of this.recs) if (k[0] === 'u') r.push({ id: v.id, name: v.name, rp: v.profile.rp || 0, lv: this.pub(v).lv, k: v.stats.k, w: v.stats.w }); return r.sort((a, b) => b.rp - a.rp || b.k - a.k).slice(0, n); }
  fadd(a, bid) {
    const b = this.user(String(bid)); if (!b || b.id === a.id) throw new Error('Jogador não encontrado');
    if (a.friends.includes(b.id)) throw new Error('Vocês já são amigos');
    if (a.reqOut.includes(b.id)) throw new Error('Pedido já enviado');
    if (a.reqIn.includes(b.id)) return this.faccept(a, b.id);
    if (a.reqOut.length >= 50 || b.reqIn.length >= 50) throw new Error('Limite de pedidos atingido');
    a.reqOut.push(b.id); b.reqIn.push(a.id); this.touch('u' + a.id); this.touch('u' + b.id); return b;
  }
  faccept(a, bid) {
    const b = this.user(String(bid)); if (!b || !a.reqIn.includes(b.id)) throw new Error('Pedido inexistente');
    rm(a.reqIn, b.id); rm(b.reqOut, a.id); if (!a.friends.includes(b.id)) a.friends.push(b.id); if (!b.friends.includes(a.id)) b.friends.push(a.id);
    this.touch('u' + a.id); this.touch('u' + b.id); return b;
  }
  fdecline(a, bid) { const b = this.user(String(bid)); rm(a.reqIn, String(bid)); if (b) rm(b.reqOut, a.id); this.touch('u' + a.id); if (b) this.touch('u' + b.id); return b; }
  fremove(a, bid) { const b = this.user(String(bid)); rm(a.friends, String(bid)); if (b) rm(b.friends, a.id); this.touch('u' + a.id); if (b) this.touch('u' + b.id); return b; }
  dmKey(a, b) { return 'd' + [a, b].sort().join('-'); }
  dmGet(a, b) { return (this.recs.get(this.dmKey(a, b)) || { m: [] }).m; }
  dmAdd(a, b, t) { const k = this.dmKey(a, b); let r = this.recs.get(k); if (!r) { r = { m: [] }; this.recs.set(k, r); } const m = { f: a, t, ts: Date.now() }; r.m.push(m); if (r.m.length > 100) r.m.shift(); this.touch(k); return m; }
}
module.exports = { Store };
