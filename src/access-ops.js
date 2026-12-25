'use strict';
// The control socket op "access": one action per call, plain data in and out.
// Also the friendly parsing (ids, durations) shared with the Discord panel.
const { CAPS, isCap } = require('./caps');

const UNITS = { m: 60e3, h: 3600e3, d: 86400e3, w: 7 * 86400e3 };
const fail = msg => { throw new Error(msg); };

// "30m", "12h", "7d", "2w" or an ISO date -> ISO time; empty -> null (no end).
function parseUntil(text, now = Date.now()) {
  const s = String(text ?? '').trim();
  if (!s) return null;
  const m = /^(\d{1,5})\s*([mhdw])$/i.exec(s);
  const t = m ? now + Number(m[1]) * UNITS[m[2].toLowerCase()] : /^\d{4}-\d{2}-\d{2}(T.+)?$/.test(s) ? Date.parse(s) : NaN;
  if (Number.isNaN(t)) fail(`expected a duration like 30m, 12h, 7d or an ISO date, got "${s.slice(0, 40)}"`);
  if (t <= now) fail(`"${s}" is not in the future`);
  return new Date(t).toISOString();
}

// ID, @ID, <@ID>, user:ID -> ID
function parseUser(text) {
  const m = /^(?:user:|<@!?|@)?(\d{15,22})>?$/.exec(String(text ?? '').trim());
  return m ? m[1] : fail(`expected a user id, got ${JSON.stringify(text ?? null)}`);
}

const parseWho = text => (/^(group:.+|\*)$/.test(String(text ?? '').trim()) ? String(text).trim() : `user:${parseUser(text)}`);

// Where to ask about. Without a place: the first allowed server, because a
// null server would mean "in a direct message".
function parsePlace(access, args) {
  const home = args.guild || access.config.allowedGuilds.find(g => !access.config.deniedGuilds.includes(g)) || null;
  const [, kind, id] = /^(guild|channel):(\d{15,22})$/.exec(args.where || '') || [];
  if (args.where && args.where !== '*' && args.where !== 'dm' && !kind) fail(`place: expected dm, guild:ID or channel:ID, got ${JSON.stringify(args.where)}`);
  if (args.where === 'dm') return { guildId: null, channelId: null, parentId: null };
  return { guildId: kind === 'guild' ? id : home, channelId: kind === 'channel' ? id : args.channel || null, parentId: args.parent || null };
}

const guildOf = where => {
  if (!where || where === '*') return null;
  return /^guild:(.+)$/.exec(where)?.[1] || fail('a ban covers everything or one server (guild:ID)');
};

function botsOf(access, bot) {
  if (!bot || bot === '*') return [...access.bots];
  return access.bots.has(bot) ? [bot] : fail(`unknown bot "${bot}" (have: ${[...access.bots].join(', ')})`);
}

// What a person can really use: nothing works without "chat" (Bot.may).
// judge: cap => decision. needs: the capability that is missing instead.
function effective(judge, cap) {
  const d = judge(cap);
  if (!d.allow || d.why === 'owner' || cap === 'chat') return d;
  const chat = judge('chat');
  return chat.allow ? d : { ...chat, needs: 'chat' };
}

const ACTIONS = {
  show: access => access.snapshot(),

  who(access, args) {
    const id = parseUser(args.id);
    const place = parsePlace(access, args);
    return {
      id, group: access.groupOf(id), ban: access.isBanned(id, place.guildId), place, limits: access.limits(id), usage: access.usage(id),
      bots: botsOf(access, args.bot).map(bot => ({ bot, caps: Object.keys(CAPS).map(cap => { const { allow, why, rule, needs } = effective(c => access.decide({ userId: id, bot, ...place }, c), cap); return { cap, allow, why, rule, needs }; }) })),
    };
  },

  check(access, args) {
    const id = parseUser(args.id);
    if (!isCap(args.cap)) fail(`unknown capability "${args.cap ?? ''}" (have: ${Object.keys(CAPS).join(', ')})`);
    const place = parsePlace(access, args);
    return botsOf(access, args.bot).map(bot => ({ id, cap: args.cap, bot, place, ...effective(c => access.decide({ userId: id, bot, ...place }, c), args.cap) }));
  },

  allow: (access, args, by) => rule(access, 'allow', args.who, args, by),
  deny: (access, args, by) => rule(access, 'deny', args.who, args, by),

  // The switch: off = "nobody here", on = that switch removed again.
  off: (access, args, by) => rule(access, 'deny', '*', args, by),
  on(access, args, by) {
    const where = args.where || '*';
    const all = access.snapshot().rules.filter(r => r.who === '*' && r.cap === args.cap);
    const mine = all.filter(r => r.where === where && (!args.bot || r.bot === args.bot));
    if (!mine.length) fail(`no switch for "${args.cap ?? ''}" at ${where}${all.length ? `, but: ${all.map(r => `${r.where} (bot ${r.bot})`).join(', ')}` : ''}`);
    for (const r of mine) access.removeRule(r.id, by);
    return { removed: mine, remaining: all.filter(r => !mine.includes(r)) };
  },

  'rule-rm': (access, args, by) => access.removeRule(args.id, by),
  rules: access => access.snapshot().rules,
  groups: access => access.snapshot().groups,

  group(access, args, by) {
    const find = () => access.snapshot().groups.find(g => g.name === args.name) || fail(`no group "${args.name ?? ''}"`);
    find();
    if (args.op) {
      if (args.op !== 'add' && args.op !== 'rm') fail('group: expected add or rm');
      const ids = [...new Set([].concat(args.ids ?? []).map(parseUser))];
      if (!ids.length) fail('group: no user ids');
      // Check everybody first, so that a typo does not leave half of them done.
      for (const id of ids) {
        const g = access.groupOf(id);
        if (g === 'owner') fail('the owner cannot be put in a group');
        if (args.op === 'rm' && g !== args.name) fail(`${id} is not in "${args.name}" (group: ${g})`);
      }
      for (const id of ids) access.setGroup(id, args.op === 'add' ? args.name : null, by);
    }
    return find();
  },
  'group-new': (access, args, by) => access.createGroup(args.name, { label: args.label, ...(args.rank !== undefined && { rank: Number(args.rank) }), ...(args.copy && { copy: args.copy }) }, by),
  'group-rm'(access, args, by) { access.removeGroup(args.name, by); return { removed: args.name }; },

  ban: (access, args, by) => access.ban(parseUser(args.id), { guildId: guildOf(args.where), until: parseUntil(args.until, access.now()), reason: args.reason }, by),
  unban(access, args, by) {
    const user = parseUser(args.id);
    const guildId = guildOf(args.where);
    access.unban(user, { guildId }, by);
    return { user, guildId };
  },
  bans: access => access.snapshot().bans,

  limit(access, args, by) {
    const target = parseWho(args.target);
    if (target === '*') fail('expected user:ID or group:NAME');
    const [, kind, name] = /^(user|group):(.+)$/.exec(target);
    const all = () => (kind === 'user' ? access.limits(name) : (access.snapshot().groups.find(g => g.name === name) || fail(`no group "${name}"`)).limits);
    if (args.key) access.setLimit(target, args.key, args.value === 'default' ? null : args.value ?? fail(`value missing: a number or "default"`), by);
    return { target, key: args.key || null, limits: all() };
  },

  panic(access, args, by) {
    if (args.state !== undefined) access.panic(args.state === 'on' || (args.state !== 'off' && fail('panic: expected on or off')), by);
    return { panic: access.snapshot().panic };
  },
  log: (access, args) => access.recent(args.n || 30),
};

const rule = (access, effect, who, args, by) => access.addRule({
  effect, cap: args.cap, who: parseWho(who), where: args.where || '*', bot: args.bot || '*', until: parseUntil(args.until, access.now()), note: args.note,
}, by);

function accessOps(access, args = {}, by = 'cli') {
  const action = args.action || 'show';
  if (!Object.hasOwn(ACTIONS, action)) fail(`unknown action "${action}" (have: ${Object.keys(ACTIONS).join(', ')})`);
  return ACTIONS[action](access, args, by);
}

module.exports = { accessOps, effective, parseUntil, parseUser, parseWho };
