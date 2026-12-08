'use strict';
/* Motor da partida: o servidor é a autoridade sobre vida, dano, abates e respawn. */
const WD = [ // mesma ordem do cliente: AR, SMG, Escopeta, Sniper, Pistola
  { d: 24, rt: .085, pel: 1, rg: 80 }, { d: 14, rt: .06, pel: 1, rg: 45 },
  { d: 12, rt: 1.0, pel: 9, rg: 30 }, { d: 110, rt: 1.35, pel: 1, rg: 200 }, { d: 20, rt: .15, pel: 1, rg: 50 }];
const BOUNDS = [46, 82], RESPAWN = 3, PROT = 1.5, MAX_SPEED = 8.6;
const SPAWNS = [ // [x, z, equipe preferida] (livres de obstáculos da arena)
  [50, 48.5, 0], [58, 49, 0], [70, 49, 0], [78, 48.5, 0], [50, 55, 0], [78, 52, 0],
  [78, 79.5, 1], [70, 79, 1], [58, 79, 1], [50, 79.5, 1], [78, 73, 1], [50, 75, 1]];
const yawTo = (x, z) => Math.atan2(-(64 - x), -(64 - z));
const r2 = n => Math.round(n * 100) / 100, r3 = n => Math.round(n * 1000) / 1000;
const num = (v, lo, hi) => (typeof v === 'number' && Number.isFinite(v)) ? Math.min(hi, Math.max(lo, v)) : null;
const vec3 = a => Array.isArray(a) && a.length === 3 && a.every(n => typeof n === 'number' && Number.isFinite(n)) ? a.map(r2) : null;

class Match {
  /* io: { send(uid, ev, data, volatile), all(ev, data, volatile), end(result) } */
  constructor(mode, io) {
    this.mode = mode; this.io = io; this.players = new Map();
    this.kl = mode === 'tdm' ? 30 : 15; this.tl = 300; this.tlLeft = this.tl;
    this.cd = 5; this.state = 'cd'; this.sc = [0, 0]; this.t0 = Date.now(); this.t0play = 0;
  }
  spawnFor(p) {
    const foes = [...this.players.values()].filter(q => q !== p && q.alive && (this.mode !== 'tdm' || q.t !== p.t));
    let best = null, bs = -1;
    for (const s of SPAWNS) {
      if (this.mode === 'tdm' && s[2] !== p.t) continue;
      let dmin = 99; for (const q of foes) dmin = Math.min(dmin, Math.hypot(q.x - s[0], q.z - s[1]));
      const sc = dmin + Math.random() * 6; if (sc > bs) { bs = sc; best = s; }
    }
    best = best || SPAWNS[0];
    return { x: best[0], y: 0, z: best[1], yaw: yawTo(best[0], best[1]) };
  }
  addPlayer(info) { // info: { id, n, t }
    const p = { id: info.id, n: info.n, t: info.t | 0, x: 64, y: 0, z: 64, yaw: 0, pit: 0, cr: 0, w: 0, hp: 100, alive: 0, k: 0, d: 0,
      respawnAt: 0, protUntil: 0, lastShot: [0, 0, 0, 0, 0], lastAny: 0, lastIn: Date.now(), away: false };
    const s = this.spawnFor(p); Object.assign(p, s);
    this.players.set(p.id, p);
    if (this.state === 'cd') p.alive = 1; else p.respawnAt = Date.now() + 1500; // entrou com a partida rolando
    return p;
  }
  removePlayer(id) {
    this.players.delete(id);
    if (this.state !== 'over' && this.players.size < 2) this.finish();
  }
  setAway(id, away) {
    const p = this.players.get(id); if (!p) return;
    p.away = away;
    if (away) { p.alive = 0; p.respawnAt = Infinity; }
    else { p.alive = 0; p.respawnAt = Date.now() + 1500; p.lastIn = Date.now(); }
  }
  startPayload(id, room) {
    const p = this.players.get(id);
    return { room, kl: this.kl, tl: Math.ceil(this.tlLeft), cd: Math.max(0, Math.ceil(this.cd)), me: { x: p.x, y: p.y, z: p.z, yaw: p.yaw }, playing: this.state === 'play' ? 1 : 0 };
  }
  /* ---- entrada do jogador (posição) ---- */
  input(id, d) {
    const p = this.players.get(id); if (!p || !p.alive || this.state !== 'play' || !d || typeof d !== 'object') return;
    const x = num(d.x, -1e3, 1e3), y = num(d.y, -50, 50), z = num(d.z, -1e3, 1e3), yaw = num(d.yaw, -1e3, 1e3), pit = num(d.pit, -3, 3);
    if (x === null || y === null || z === null || yaw === null || pit === null) return;
    const now = Date.now(), dt = Math.min(.5, Math.max(.02, (now - p.lastIn) / 1000)); p.lastIn = now;
    const lim = MAX_SPEED * 1.5 * dt + 1.5;
    const out = x < BOUNDS[0] - .5 || x > BOUNDS[1] + .5 || z < BOUNDS[0] - .5 || z > BOUNDS[1] + .5 || y < -1 || y > 12;
    if (out || Math.hypot(x - p.x, z - p.z) > lim || Math.abs(y - p.y) > 14 * dt + 2) {
      this.io.send(id, 'corr', { x: p.x, y: p.y, z: p.z }); return;
    }
    p.x = x; p.y = y; p.z = z; p.yaw = yaw; p.pit = pit; p.cr = d.cr ? 1 : 0;
    const w = d.w | 0; if (w >= 0 && w < WD.length) p.w = w;
  }
  /* ---- tiro: o cliente informa quem foi atingido, o servidor valida e aplica o dano ---- */
  shot(id, d) {
    const p = this.players.get(id); if (!p || !p.alive || this.state !== 'play' || !d) return;
    const wi = d.w; if (!Number.isInteger(wi) || wi < 0 || wi >= WD.length) return;
    const w = WD[wi], now = Date.now();
    if (now - p.lastShot[wi] < w.rt * 1000 * .6 || now - p.lastAny < 35) return; // limite de cadência
    p.lastShot[wi] = now; p.lastAny = now;
    const o = vec3(d.o), dir = vec3(d.d); if (!o || !dir) return;
    if (Math.hypot(o[0] - p.x, o[2] - p.z) > 6 || Math.abs(o[1] - (p.y + 1.5)) > 4) return; // origem incompatível com a posição
    this.io.all('fx', { w: wi, o, d: dir }, false, id);
    const hits = Array.isArray(d.hits) ? d.hits.slice(0, w.pel) : [], dealt = new Map();
    for (const h of hits) {
      if (!h || typeof h !== 'object') continue;
      const t = this.players.get(Number(h.id));
      if (!t || t === p || !t.alive || now < t.protUntil) continue;
      if (this.mode === 'tdm' && t.t === p.t) continue;
      if (Math.hypot(t.x - p.x, t.z - p.z) > w.rg * 1.2 + 3) continue;
      dealt.set(t, (dealt.get(t) || 0) + w.d * (h.hs ? 2 : 1));
    }
    if (!dealt.size) return;
    this.io.send(id, 'hit', {});
    for (const [t, dm] of dealt) {
      if (!t.alive) continue;
      t.hp = Math.max(0, t.hp - dm); this.io.send(t.id, 'hp', { hp: t.hp });
      if (t.hp <= 0) this.kill(p, t, wi);
      if (this.state === 'over') return;
    }
  }
  kill(a, v, wi) {
    v.alive = 0; v.d++; a.k++; if (this.mode === 'tdm') this.sc[a.t]++;
    v.respawnAt = Date.now() + RESPAWN * 1000;
    this.io.all('kill', { bn: a.n, tn: v.n, by: a.id, to: v.id, w: wi }, false);
    this.io.send(v.id, 'dead', { bn: a.n, t: RESPAWN });
    this.checkEnd();
  }
  checkEnd() {
    if (this.state === 'over') return;
    if (this.mode === 'tdm' ? Math.max(this.sc[0], this.sc[1]) >= this.kl : [...this.players.values()].some(p => p.k >= this.kl)) this.finish();
  }
  /* ---- relógio da partida (chamado a cada 50 ms) ---- */
  tick(dt) {
    if (this.state === 'over') return;
    const now = Date.now();
    if (this.state === 'cd') {
      this.cd -= dt;
      if (this.cd <= 0) { this.state = 'play'; this.t0play = now; this.io.all('match:go', {}, false); }
    } else {
      this.tlLeft -= dt;
      for (const p of this.players.values()) if (!p.alive && !p.away && now >= p.respawnAt) {
        const s = this.spawnFor(p); Object.assign(p, s, { hp: 100, alive: 1, cr: 0, pit: 0, protUntil: now + PROT * 1000, lastIn: now });
        this.io.send(p.id, 'respawn', s); this.io.send(p.id, 'hp', { hp: 100 });
      }
      if (this.tlLeft <= 0) { this.tlLeft = 0; this.finish(); return; }
    }
    this.io.all('snap', { tl: Math.ceil(this.tlLeft), sc: this.mode === 'tdm' ? this.sc : null,
      p: [...this.players.values()].map(p => [p.id, r2(p.x), r2(p.y), r2(p.z), r3(p.yaw), r3(p.pit), p.cr, p.w, p.hp, p.alive ? 1 : 0, p.k, p.d]) }, true);
  }
  finish() {
    if (this.state === 'over') return;
    this.state = 'over';
    const ps = [...this.players.values()].filter(p => !p.away), dur = this.t0play ? (Date.now() - this.t0play) / 1000 : 0;
    let win = [];
    if (this.mode === 'tdm') { if (this.sc[0] !== this.sc[1]) { const t = this.sc[0] > this.sc[1] ? 0 : 1; win = ps.filter(p => p.t === t).map(p => p.id); } }
    else { const m = Math.max(0, ...ps.map(p => p.k)); if (m > 0) win = ps.filter(p => p.k === m).map(p => p.id); }
    const rows = [...this.players.values()].sort((a, b) => b.k - a.k || a.d - b.d).map(p => ({ id: p.id, n: p.n, t: p.t, k: p.k, d: p.d }));
    this.io.end({ rows, win, sc: this.mode === 'tdm' ? this.sc : null, valid: dur >= 45 && ps.length >= 2, dur, players: ps });
  }
}
module.exports = { Match, WD };
