'use strict';
// Who may do what, where, on which bot. The contract is ACCESS.md, the
// vocabulary src/caps.js. Everything that is unknown, malformed or missing
// means "no". The decision itself (`decide`) is a pure function of a parsed
// state; class Access adds the file, the quotas and the audit trail.
const fs = require('node:fs');
const path = require('node:path');
const { CAPS, LIMITS, GROUPS, OWNER_RANK, isCap } = require('./caps');
const { SNOWFLAKE } = require('./config');
const { logLine } = require('./discord-util');
const { writeJson, newId, ID_RE } = require('./store');

const GROUP_NAME = /^[a-z][a-z0-9_-]{0,23}$/;
const ISO = /^\d{4}-\d{2}-\d{2}(T[\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/;
const VIAS = ['message', 'reply', 'mention', 'command', 'menu', 'button', 'form', 'cli'];
const MAX_GROUPS = 20; // custom ones; with the built-in ones they fit one Discord menu
const AUDIT_MAX = 5 << 20;
const DAY = 86400e3;
const WINDOWS = [['runsPerHour', 3600e3], ['runsPerDay', DAY]];

const fail = msg => { throw new Error(msg); };
const isId = v => typeof v === 'string' && SNOWFLAKE.test(v);
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const short = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const show = v => short(JSON.stringify(v), 60);

// ---- state ---------------------------------------------------------------
// { panic, users: Map(id -> group), groups: Map(name -> { rank, label, copy }),
//   bans: [ban], rules: [rule], limits: Map(target -> { key: value }) }
// Bans and rules are frozen: they are replaced, never edited.

const empty = () => ({ panic: false, users: new Map(), groups: new Map(), bans: [], rules: [], limits: new Map() });
const clone = s => ({ ...s, users: new Map(s.users), groups: new Map(s.groups), bans: [...s.bans], rules: [...s.rules], limits: new Map([...s.limits].map(([k, v]) => [k, { ...v }])) });
const active = (x, now) => !x.until || Date.parse(x.until) > now;
const hasGroup = (s, name) => typeof name === 'string' && (Object.hasOwn(GROUPS, name) || s.groups.has(name));
const baseOf = (s, name) => (Object.hasOwn(GROUPS, name) ? GROUPS[name] : GROUPS[s.groups.get(name).copy]);
const groupIn = (s, env, id) => (id === env.ownerId ? 'owner' : s.users.get(id) || 'everyone');

function checkUser(env, id) {
  if (!isId(id)) fail(`not a user id: ${show(id)}`);
  if (id === env.ownerId) fail('the owner cannot be banned, limited, put in a group or named in a rule');
  return id;
}

function checkTarget(s, env, target) {
  const [, kind, name] = /^(user|group):(.+)$/.exec(typeof target === 'string' ? target : '') || fail(`expected user:ID or group:NAME, got ${show(target)}`);
  if (kind === 'user') checkUser(env, name);
  else if (!hasGroup(s, name)) fail(`no group "${short(name, 40)}"`); // "owner" is not a group either
  return target;
}

function checkUntil(v) {
  if (v === undefined || v === null || v === '') return null;
  const t = typeof v === 'string' && ISO.test(v) ? Date.parse(v) : NaN;
  if (Number.isNaN(t)) fail(`not an ISO date: ${show(v)}`);
  return new Date(t).toISOString();
}

function checkLimit(key, value) {
  if (!Object.hasOwn(LIMITS, key)) fail(`unknown limit ${show(key)} (have: ${Object.keys(LIMITS).join(', ')})`);
  const { min, max } = LIMITS[key];
  const n = typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value.trim())) ? Number(value) : NaN;
  if (!Number.isInteger(n) || n < min || n > max) fail(`${key}: expected a whole number ${min}..${max}`);
  return n;
}

function makeGroup(name, { rank = 10, label, copy = 'everyone' } = {}) {
  if (typeof name !== 'string' || !GROUP_NAME.test(name)) fail(`invalid group name ${show(name)} (a-z, 0-9, _ and -, at most 24 characters)`);
  if (name === 'owner' || Object.hasOwn(GROUPS, name)) fail(`the group name "${name}" is reserved`);
  const top = GROUPS.szmelc.rank - 1; // custom groups sit between everyone and szmelc
  if (!Number.isInteger(rank) || rank < 1 || rank > top) fail(`rank: expected a whole number 1..${top}`);
  if (!Object.hasOwn(GROUPS, copy)) fail(`copy: expected one of ${Object.keys(GROUPS).join(', ')}`);
  return Object.freeze({ rank, label: short(label, 40) || name, copy });
}

function makeRule(s, env, r) {
  if (!isObj(r)) fail('not a rule');
  const { effect, cap, who, where = '*', bot = '*' } = r;
  if (effect !== 'allow' && effect !== 'deny') fail('effect: expected allow or deny');
  if (cap !== '*' && !isCap(cap)) fail(`unknown capability ${show(cap)}`);
  if (cap !== '*' && CAPS[cap].locked) fail(`"${cap}" belongs to the owner and cannot be granted`);
  if (who === '*') { if (effect !== 'deny') fail('a rule for everybody (*) is a switch and can only deny; use group:everyone to allow'); }
  else checkTarget(s, env, who);
  if (where !== '*' && where !== 'dm' && !(typeof where === 'string' && /^(guild|channel):/.test(where) && isId(where.slice(where.indexOf(':') + 1)))) fail(`place: expected *, dm, guild:ID or channel:ID, got ${show(where)}`);
  if (bot !== '*' && !env.bots.has(bot)) fail(`unknown bot ${show(bot)} (have: ${[...env.bots].join(', ')})`);
  return Object.freeze({ id: r.id, effect, cap, who, where, bot, until: checkUntil(r.until), note: short(r.note, 200), by: short(r.by, 40), at: short(r.at, 40) });
}

function makeBan(env, b) {
  if (!isObj(b)) fail('not a ban');
  const guildId = b.guildId ?? null;
  if (guildId !== null && !isId(guildId)) fail(`not a server id: ${show(guildId)}`);
  return Object.freeze({ user: checkUser(env, b.user), guildId, until: checkUntil(b.until), reason: short(b.reason, 200), by: short(b.by, 40), at: short(b.at, 40) });
}

// File -> state. A wrong overall shape throws (the caller keeps the old state);
// single bad entries are dropped with a warning.
function parse(raw, env, warn = () => {}) {
  if (!isObj(raw)) fail('expected a JSON object');
  for (const k of ['users', 'groups', 'limits']) if (raw[k] !== undefined && !isObj(raw[k])) fail(`"${k}" must be an object`);
  for (const k of ['bans', 'rules']) if (raw[k] !== undefined && !Array.isArray(raw[k])) fail(`"${k}" must be a list`);
  const s = empty();
  for (const k of Object.keys(raw)) if (!Object.hasOwn(s, k)) warn(`unknown key ${show(k)} ignored`);
  s.panic = ![undefined, null, false].includes(raw.panic); // anything odd counts as on
  const each = (what, list, fn) => { for (const x of list) try { fn(x); } catch (e) { warn(`${what} ${show(x)} ignored: ${e.message}`); } };
  // What takes something away must not vanish over a typo in its end date.
  const strict = x => {
    try { checkUntil(x?.until); return x; } catch (e) { warn(`${e.message}: treated as permanent`); return { ...x, until: null }; }
  };
  each('group', Object.entries(raw.groups || {}), ([name, g]) => s.groups.set(name, makeGroup(name, isObj(g) ? g : fail('not a group'))));
  each('user', Object.entries(raw.users || {}), ([id, g]) => { checkUser(env, id); if (!hasGroup(s, g)) fail(`no group ${show(g)}`); if (g !== 'everyone') s.users.set(id, g); });
  const place = b => {
    if (!isObj(b) || (b.guildId ?? null) === null || isId(b.guildId)) return b;
    warn(`not a server id: ${show(b.guildId)}: the ban counts everywhere`);
    return { ...b, guildId: null };
  };
  each('ban', raw.bans || [], b => s.bans.push(makeBan(env, strict(place(b)))));
  each('rule', raw.rules || [], r => {
    const id = ID_RE.test(r?.id) && !s.rules.some(x => x.id === r.id) ? r.id : newId('r');
    s.rules.push(makeRule(s, env, { ...(r?.effect === 'deny' ? strict(r) : r), id }));
  });
  each('limits', Object.entries(raw.limits || {}), ([target, values]) => {
    checkTarget(s, env, target);
    if (!isObj(values)) fail('not an object');
    const ok = {};
    each(`limit of ${target}`, Object.entries(values), ([k, v]) => { ok[k] = checkLimit(k, v); });
    if (Object.keys(ok).length) s.limits.set(target, ok);
  });
  return s;
}

const toJSON = s => ({ panic: s.panic, users: Object.fromEntries(s.users), groups: Object.fromEntries(s.groups), bans: s.bans, rules: s.rules, limits: Object.fromEntries(s.limits) });

// ---- the decision ----------------------------------------------------------

const findBan = (s, userId, guildId, now) => s.bans.find(b => b.user === userId && (b.guildId === null || b.guildId === guildId) && active(b, now)) || null;

// How narrow a place is, or -1 when we are not there. A thread is narrower than its channel.
function width(where, { guildId, channelId, parentId }) {
  if (where === '*') return 0;
  if (where === 'dm') return (guildId ?? null) === null ? 1 : -1;
  const id = where.slice(where.indexOf(':') + 1);
  if (where.startsWith('guild:')) return id === guildId ? 1 : -1;
  return id === channelId ? 3 : id === parentId ? 2 : -1;
}

// env: { ownerId, bots: Set of names, now: ms }
function decide(s, env, q, cap) {
  const { userId, bot } = q;
  const group = groupIn(s, env, userId);
  const out = (allow, why, rule = null) => ({ allow, why, rule, group });
  if (group === 'owner') return out(true, 'owner');
  if (!isId(userId)) return out(false, 'none');
  if (findBan(s, userId, q.guildId, env.now)) return out(false, 'banned');
  if (!isCap(cap) || !env.bots.has(bot)) return out(false, 'none');
  if (CAPS[cap].locked) return out(false, 'locked');
  if (s.panic) return out(false, 'panic');

  const near = s.rules.filter(r => (r.bot === '*' || r.bot === bot) && active(r, env.now)).map(r => ({ r, w: width(r.where, q) })).filter(x => x.w >= 0);
  const judge = c => {
    // Sensitive ones have to be granted by name; taking away needs no such care.
    const covers = r => r.cap === c || (r.cap === '*' && (r.effect === 'deny' || !CAPS[c].sensitive));
    const rules = who => near.filter(({ r }) => r.who === who && covers(r)).sort((a, b) => b.w - a.w
      || (b.r.bot !== '*') - (a.r.bot !== '*') || (b.r.cap !== '*') - (a.r.cap !== '*') || (b.r.effect === 'deny') - (a.r.effect === 'deny'));
    const mine = rules(`user:${userId}`);
    const [off] = rules('*');
    if (off && !mine.some(x => x.r.effect === 'allow' && x.w > 0 && x.w >= off.w)) return out(false, 'switch', off.r);
    if (mine.length) return out(mine[0].r.effect === 'allow', 'user', mine[0].r);
    const [own] = rules(`group:${group}`);
    if (own) return out(own.r.effect === 'allow', 'group', own.r);
    // Only what everyone may really do here counts: a narrower deny cancels a wider allow.
    const [all] = rules('group:everyone');
    if (all?.r.effect === 'allow') return out(true, 'everyone', all.r);
    const { caps } = baseOf(s, group);
    return Object.hasOwn(caps, bot) && caps[bot].includes(c) ? out(true, 'default') : out(false, 'none');
  };
  if ((q.guildId ?? null) === null && cap !== 'dm') {
    const dm = judge('dm');
    if (!dm.allow) return dm;
  }
  return judge(cap);
}

// ---- the service -------------------------------------------------------------

class Access {
  constructor({ file, auditFile, config, now = Date.now, log = (...a) => console.log(logLine(new Date().toISOString(), ...a)) }) {
    this.file = file;
    this.auditFile = auditFile;
    this.inputFile = `${auditFile.replace(/\.jsonl$/, '')}.input.jsonl`;
    this.usageFile = `${file.replace(/\.json$/, '')}.usage.json`;
    this.config = config;
    this.now = now;
    this.log = log;
    this.ownerId = config.ownerId;
    this.bots = new Set([...config.bots.map(b => b.name), ...Object.values(GROUPS).flatMap(g => Object.keys(g.caps))]);
    this.state = empty();
    this.broken = null; // why the file on disk is not what is in force
    this.onChange = null; // called after every change: whoever lost their rights has to stop now
    this.lost = false;  // broken from the start: there is no last good state
    this._sync();
    this._loadUsage();
  }

  _env() { return { ownerId: this.ownerId, bots: this.bots, now: this.now() }; }

  _signature() {
    try { const st = fs.statSync(this.file); return `${st.mtimeMs}:${st.size}:${st.ino}`; }
    catch (e) { return e.code === 'ENOENT' ? null : e.code; }
  }

  // Called before every read and change: picks up edits made on disk.
  _sync() {
    const sig = this._signature();
    if (sig === this.sig) return this.state;
    const first = this.sig === undefined;
    this.sig = sig;
    if (first && sig === null) return this.state;
    try {
      this.state = parse(JSON.parse(fs.readFileSync(this.file, 'utf8')), this._env(), w => this.log(`[access] ${this.file}: ${w}`));
      this.broken = null;
      this.lost = false;
    } catch (e) {
      this.broken = e.message;
      if (first) { this.lost = true; this.state = { ...empty(), panic: true }; }
      this.log(`[access] ${this.file}: ${e.message}; ${this.lost ? 'nobody but the owner gets in until it is fixed' : 'keeping the last good rules'}`);
    }
    return this.state;
  }

  _save(s) {
    if (this.broken && this.sig !== null) { // somebody's unfinished edit: keep it for them
      fs.renameSync(this.file, `${this.file}.bad`);
      this.log(`[access] the broken ${this.file} was kept as ${this.file}.bad`);
    }
    writeJson(this.file, toJSON(s));
    this.sig = this._signature();
    this.broken = null;
  }

  // All or nothing: the new state counts only after it is on disk.
  _change(by, entry, fn) {
    this._sync();
    if (this.lost) fail(`${this.file} is broken (${this.broken}): fix it, or delete it and restart`);
    const now = this.now();
    const s = clone(this.state);
    const result = fn(s, { by: short(by, 40) || '?', at: new Date(now).toISOString() });
    for (const k of ['bans', 'rules']) s[k] = s[k].filter(x => active(x, now));
    this._save(s);
    this.state = s;
    this.note({ ...entry, by: short(by, 40) || '?' });
    this._changed();
    return result;
  }

  _changed() { try { this.onChange?.(); } catch (e) { this.log(`[access] after a change: ${e.message}`); } }

  _future(until) {
    const v = checkUntil(until);
    if (v && Date.parse(v) <= this.now()) fail(`${v} is in the past`);
    return v;
  }

  // ---- questions

  decide(q, cap) { return decide(this._sync(), this._env(), q || {}, cap); }
  // The same for a member of a group who has no rules of their own (panels).
  decideGroup(group, q, cap) {
    const nobody = '000000000000000000';
    return decide({ ...this._sync(), users: new Map([[nobody, group]]) }, this._env(), { ...q, userId: nobody }, cap);
  }
  groupOf(userId) { return groupIn(this._sync(), this._env(), userId); }
  isBanned(userId, guildId) { return findBan(this._sync(), userId, guildId, this.now()); }

  // The owner has no limits; the highest values keep callers free of special cases.
  limits(userId) {
    const group = this.groupOf(userId);
    if (group === 'owner') return Object.fromEntries(Object.entries(LIMITS).map(([k, l]) => [k, l.max]));
    return { ...this._groupLimits(group), ...this.state.limits.get(`user:${userId}`) };
  }

  _groupLimits(name) { return { ...baseOf(this.state, name).limits, ...this.state.limits.get(`group:${name}`) }; }

  actor({ userId, name, display, bot, guildId = null, guildName, channelId = null, channelName, parentId = null, via } = {}) {
    if (!isId(userId)) fail('an actor needs a user id');
    if (!VIAS.includes(via)) fail(`an actor needs to say how it came: ${VIAS.join(', ')}`);
    const group = this.groupOf(userId);
    const owner = group === 'owner';
    const info = owner ? { label: 'Owner', rank: OWNER_RANK } : this.state.groups.get(group) || GROUPS[group];
    const text = v => (v === undefined || v === null ? null : String(v).slice(0, 100));
    const q = { userId, bot, guildId, channelId, parentId };
    return Object.freeze({
      id: userId, name: text(name) || userId, display: text(display) || text(name) || userId,
      group, label: info.label, rank: info.rank, owner, bot, via,
      place: Object.freeze({ dm: guildId === null, guildId, guildName: text(guildName), channelId, channelName: text(channelName), parentId }),
      can: cap => this.decide(q, cap).allow, // asked again each time: rights may change while a run waits
      limits: Object.freeze(this.limits(userId, { guildId })),
    });
  }

  // ---- quotas: sliding windows over the start times of the last day

  _loadUsage() {
    this.usageOf = new Map();
    try {
      for (const [id, list] of Object.entries(JSON.parse(fs.readFileSync(this.usageFile, 'utf8')))) {
        if (isId(id) && Array.isArray(list)) this.usageOf.set(id, list.filter(Number.isFinite).sort((a, b) => a - b));
      }
    } catch (e) { if (e.code !== 'ENOENT') this.log(`[access] ${this.usageFile}: ${e.message}; counting from zero`); }
  }

  usage(userId) {
    const hits = this.usageOf.get(userId) || [];
    return Object.fromEntries(WINDOWS.map(([key, ms]) => [key, hits.filter(t => t > this.now() - ms).length]));
  }

  take(actor) {
    const id = actor?.id;
    if (!isId(id)) return { ok: false, why: 'none', retryAt: null };
    if (id === this.ownerId) return { ok: true };
    const now = this.now();
    const limits = this.limits(id); // not actor.limits: they may be old by now
    let no = null;
    for (const [why, ms] of WINDOWS) {
      const hits = (this.usageOf.get(id) || []).filter(t => t > now - ms);
      if (hits.length < limits[why]) continue;
      const at = limits[why] === 0 ? Infinity : hits[hits.length - limits[why]] + ms;
      if (!no || at > no.at) no = { why, at };
    }
    if (no) return { ok: false, why: no.why, retryAt: no.at === Infinity ? null : new Date(no.at).toISOString() };
    this.usageOf.set(id, [...(this.usageOf.get(id) || []), now]);
    for (const [u, hits] of this.usageOf) {
      const recent = hits.filter(t => t > now - DAY);
      if (recent.length) this.usageOf.set(u, recent); else this.usageOf.delete(u);
    }
    try { writeJson(this.usageFile, Object.fromEntries(this.usageOf)); } catch (e) { this.log(`[access] quota not saved: ${e.message}`); }
    return { ok: true };
  }

  // ---- changes

  setGroup(userId, group, by) {
    checkUser(this, userId);
    const name = group ?? 'everyone';
    this._change(by, { what: 'group', user: userId, group: name }, s => {
      if (!hasGroup(s, name)) fail(`no group ${show(name)}`);
      if (name === 'everyone') s.users.delete(userId); else s.users.set(userId, name);
    });
    return name;
  }

  createGroup(name, opts, by) {
    const g = makeGroup(name, opts || {});
    this._change(by, { what: 'group-new', group: name, ...g }, s => {
      if (s.groups.has(name)) fail(`group "${name}" already exists`);
      if (s.groups.size >= MAX_GROUPS) fail(`at most ${MAX_GROUPS} custom groups`);
      s.groups.set(name, g);
    });
    return { name, ...g };
  }

  // Its members fall back to "everyone"; its rules and limits go with it.
  removeGroup(name, by) {
    if (name === 'owner' || (typeof name === 'string' && Object.hasOwn(GROUPS, name))) fail(`the group "${name}" cannot be removed`);
    this._change(by, { what: 'group-rm', group: name }, s => {
      if (!s.groups.delete(name)) fail(`no group ${show(name)}`);
      for (const [id, g] of s.users) if (g === name) s.users.delete(id);
      s.rules = s.rules.filter(r => r.who !== `group:${name}`);
      s.limits.delete(`group:${name}`);
    });
  }

  ban(userId, { guildId = null, until, reason } = {}, by) {
    const b = makeBan(this, { user: userId, guildId, until: this._future(until), reason });
    return this._change(by, { what: 'ban', user: userId, guildId, until: b.until, reason: b.reason }, (s, stamp) => {
      const full = Object.freeze({ ...b, ...stamp });
      s.bans = [...s.bans.filter(x => x.user !== userId || x.guildId !== guildId), full];
      return full;
    });
  }

  unban(userId, { guildId = null } = {}, by) {
    if (!isId(userId)) fail(`not a user id: ${show(userId)}`);
    this._change(by, { what: 'unban', user: userId, guildId }, s => {
      const theirs = s.bans.filter(b => b.user === userId && active(b, this.now()));
      if (!theirs.some(b => b.guildId === guildId)) {
        const where = b => (b.guildId ? `guild:${b.guildId}` : 'everywhere');
        fail(`${userId} is not banned ${where({ guildId })}${theirs.length ? `, but: ${theirs.map(where).join(', ')}` : ''}`);
      }
      s.bans = s.bans.filter(b => b.user !== userId || b.guildId !== guildId);
    });
  }

  addRule(rule, by) {
    this._sync();
    const until = this._future(rule?.until);
    const { effect, cap, who, where, bot, note } = rule || {};
    const r = makeRule(this.state, this, { id: newId('r'), effect, cap, who, where, bot, until, note });
    const { id, ...entry } = r;
    return this._change(by, { what: 'rule', id, effect, cap, who, where: entry.where, bot: entry.bot, until, note: entry.note }, (s, stamp) => {
      const full = Object.freeze({ ...r, ...stamp });
      s.rules = [...s.rules.filter(x => !['who', 'where', 'bot', 'cap'].every(k => x[k] === full[k])), full];
      return full;
    });
  }

  removeRule(id, by) {
    const r = this._sync().rules.find(x => x.id === id) || fail(`no rule ${show(id)}`);
    this._change(by, { what: 'rule-rm', id, effect: r.effect, cap: r.cap, who: r.who, where: r.where, bot: r.bot }, s => { s.rules = s.rules.filter(x => x.id !== id); });
    return r;
  }

  setLimit(target, key, value, by) {
    this._sync();
    checkTarget(this.state, this, target);
    const n = value === null ? null : checkLimit(key, value);
    if (!Object.hasOwn(LIMITS, key)) fail(`unknown limit ${show(key)}`);
    this._change(by, { what: 'limit', target, key, value: n }, s => {
      const all = { ...s.limits.get(target) };
      if (n === null) delete all[key]; else all[key] = n;
      if (Object.keys(all).length) s.limits.set(target, all); else s.limits.delete(target);
    });
    return n;
  }

  panic(on, by) {
    if (typeof on !== 'boolean') fail('panic: expected true or false');
    if (on) {
      this._sync();
      this.state = { ...this.state, panic: true }; // counts at once, even if the disk refuses the save
      this._changed();
      if (this.lost) return true;
    }
    this._change(by, { what: 'panic', on }, s => { s.panic = on; });
    return on;
  }

  // ---- audit trail and overview

  // What guests write has a file of its own: spam must not rotate the changes away.
  note(entry) {
    const file = entry.what === 'input' ? this.inputFile : this.auditFile;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
      try { if (fs.statSync(file).size > AUDIT_MAX) fs.renameSync(file, `${file}.1`); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      fs.appendFileSync(file, `${JSON.stringify({ ts: new Date(this.now()).toISOString(), ...entry })}\n`, { mode: 0o600 });
    } catch (e) { this.log(`[access] audit: ${e.message}`); } // a full disk must not undo a ban
  }

  // The last n entries, oldest first.
  recent(n = 50) {
    const read = f => { try { return fs.readFileSync(f, 'utf8').split('\n').filter(Boolean); } catch { return []; } };
    const want = Math.max(1, Math.floor(Number(n)) || 50);
    const last = file => {
      let lines = read(file);
      if (lines.length < want) lines = read(`${file}.1`).concat(lines);
      return lines.slice(-want).flatMap(l => { try { return [JSON.parse(l)]; } catch { return []; } });
    };
    const at = e => Date.parse(e?.ts) || 0;
    return [...last(this.auditFile), ...last(this.inputFile)].sort((a, b) => at(a) - at(b)).slice(-want);
  }

  snapshot() {
    const s = this._sync();
    const now = this.now();
    const members = name => [...s.users].filter(([, g]) => g === name).map(([id]) => id);
    const group = (name, g) => ({
      name, label: g.label, rank: g.rank, builtin: Object.hasOwn(GROUPS, name), copy: g.copy || null, members: members(name),
      caps: baseOf(s, name).caps, limits: this._groupLimits(name),
    });
    return structuredClone({
      panic: s.panic, broken: this.broken, bots: [...this.bots],
      groups: [...Object.entries(GROUPS), ...s.groups].map(([name, g]) => group(name, g)).sort((a, b) => b.rank - a.rank || a.name.localeCompare(b.name)),
      users: Object.fromEntries(s.users), bans: s.bans.filter(b => active(b, now)), rules: s.rules.filter(r => active(r, now)), limits: Object.fromEntries(s.limits),
    });
  }
}

module.exports = { Access, decide, parse, VIAS, GROUP_NAME };
