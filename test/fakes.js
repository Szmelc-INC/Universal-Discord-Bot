'use strict';
// Small stand-ins for the parts other files own (ACCESS.md, sections 1 and 4).
// Access: the real one when it is there, else the contract in miniature.
const path = require('node:path');
const { CAPS, LIMITS, GROUPS, OWNER_RANK, isCap } = require('../src/caps');
const { SandboxManager } = require('../src/sandbox');
const { newId } = require('../src/store');

class FakeAccess {
  constructor({ config, now = Date.now }) { Object.assign(this, { ownerId: config.ownerId, now, users: {}, bans: new Set(), rules: [], over: {}, starts: [], audit: [], off: false }); }
  groupOf(id) { return id === this.ownerId ? 'owner' : this.users[id] || 'everyone'; }
  limits(id) {
    const g = this.groupOf(id);
    return g === 'owner' ? Object.fromEntries(Object.entries(LIMITS).map(([k, l]) => [k, l.max])) : { ...GROUPS[g].limits, ...this.over[`group:${g}`], ...this.over[`user:${id}`] };
  }
  decide({ userId, bot, guildId = null, channelId, parentId }, cap) {
    const group = this.groupOf(userId);
    const no = why => ({ allow: false, why, rule: null, group });
    if (group === 'owner') return { allow: true, why: 'owner', rule: null, group };
    if (this.bans.has(userId)) return no('banned');
    if (!isCap(cap) || CAPS[cap].locked) return no('locked');
    if (this.off) return no('panic');
    const places = ['*', ...(guildId ? [`guild:${guildId}`, `channel:${channelId}`, `channel:${parentId}`] : ['dm'])];
    const judge = c => {
      const hits = this.rules.filter(r => places.includes(r.where) && ['*', bot].includes(r.bot) && (r.cap === c || (r.cap === '*' && !CAPS[c].sensitive)));
      const r = hits.find(x => x.who === '*') || hits.find(x => x.who === `user:${userId}`) || hits.find(x => x.who === `group:${group}`);
      return r ? r.effect === 'allow' : !!GROUPS[group].caps[bot]?.includes(c);
    };
    return (guildId || cap === 'dm' || judge('dm')) && judge(cap) ? { allow: true, why: 'default', rule: null, group } : no('none');
  }
  actor({ userId, name, display, bot, guildId = null, guildName = null, channelId = null, channelName = null, parentId = null, via }) {
    const group = this.groupOf(userId);
    const owner = group === 'owner';
    return Object.freeze({
      id: userId, name: name || userId, display: display || name || userId, group, label: owner ? 'Owner' : GROUPS[group].label, rank: owner ? OWNER_RANK : GROUPS[group].rank, owner, bot, via,
      place: Object.freeze({ dm: !guildId, guildId, guildName, channelId, channelName, parentId }),
      can: cap => this.decide({ userId, bot, guildId, channelId, parentId }, cap).allow, limits: Object.freeze(this.limits(userId)),
    });
  }
  take(actor) {
    const mine = this.starts.filter(([id, t]) => id === actor.id && t > this.now() - 3600e3);
    if (mine.length >= this.limits(actor.id).runsPerHour) return { ok: false, why: 'runsPerHour', retryAt: new Date(this.now() + 1000).toISOString() };
    this.starts.push([actor.id, this.now()]);
    return { ok: true };
  }
  usage(id) { const n = this.starts.filter(s => s[0] === id).length; return { runsPerHour: n, runsPerDay: n }; }
  setGroup(id, g) { if (g) this.users[id] = g; else delete this.users[id]; }
  ban(id) { this.bans.add(id); }
  addRule(r) { this.rules.unshift({ where: '*', bot: '*', ...r }); }
  setLimit(target, key, value) { (this.over[target] ||= {})[key] = value; }
  panic(on) { this.off = on; }
  note(e) { this.audit.push(e); }
  recent(n) { return this.audit.slice(-n); }
}

function makeAccess(opts) {
  let Access = FakeAccess;
  try { ({ Access } = require('../src/access')); } catch (e) { if (e.code !== 'MODULE_NOT_FOUND') throw e; }
  return new Access(opts);
}

// Boxes over the real host manager and guest boxes that only exist in memory.
function makeBoxes({ root, runRoot, settings }) {
  const host = new SandboxManager({ root, runRoot, settings });
  const items = new Map();
  const calls = [];
  const need = id => items.get(id) || (() => { throw new Error(`no sandbox ${id} in ${root}`); })();
  const guest = {
    meta: id => structuredClone(need(id)), has: id => items.has(id), host: () => null, work: id => `${root}/${id}/work`, dir: id => `${root}/${id}`, inbox: id => `${root}/${id}/inbox`,
    inside: () => ({ work: '/work', inbox: '/inbox' }), runner: id => ['/usr/bin/agentbot', 'guest-exec', id],
    async configure(id, profile) { need(id).profile = profile; calls.push(['configure', id, profile]); },
    addInbox: (id, name) => `${root}/${id}/inbox/${path.basename(String(name)).replace(/[^\w.-]/g, '_')}`,
    exec: async (id, o) => { calls.push(['exec', id, o]); return { code: 0, output: 'out', ms: 1 }; },
    tree: async () => [], size: async () => 0, jobs: async () => [{ name: 'web', command: 'x', active: true }], jobLogs: async () => 'log', stopJob: async id => { calls.push(['stopJob', id]); },
    listDir: async () => [{ dir: false, size: 3, name: 'a.txt' }], readFile: async () => ({ data: Buffer.from('abc'), size: 3, truncated: false }),
    stop: async id => { calls.push(['stop', id]); }, remove: async id => { items.delete(id); }, patch() { throw new Error('not for guests'); },
  };
  const boxes = {
    calls, live: host.live, root,
    set onAsk(fn) { host.onAsk = fn; },
    create: o => host.create(o), scratch: () => host.scratch(), sweep: async () => {}, recover: async () => {}, close: () => host.close(), netMode: id => host.netMode(id),
    createGuest({ name, bot, owner, profile }) {
      const now = new Date().toISOString();
      const m = { id: newId('g'), name, bot, owner, profile, createdAt: now, lastUsedAt: now };
      items.set(m.id, m);
      return m;
    },
    list: ({ owner } = {}) => [...(owner ? [] : host.list()), ...[...items.values()].filter(b => !owner || b.owner === owner).map(b => ({ ...b }))],
  };
  for (const [k, fn] of Object.entries(guest)) {
    const own = { inside: id => ({ work: host.work(id), inbox: host.inbox(id) }), runner: () => null, configure() { throw new Error('host sandboxes have no profile'); } }[k];
    boxes[k] = (id, ...a) => (String(id).startsWith('g') ? fn(id, ...a) : own ? own(id) : host[k](id, ...a));
  }
  return boxes;
}

module.exports = { makeAccess, makeBoxes };
