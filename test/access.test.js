'use strict';
const { TMP, OWNER, GUILD } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { normalize } = require('../src/config');
const { Access, decide, parse } = require('../src/access');
const { accessOps, parseUntil } = require('../src/access-ops');
const { CAPS, LIMITS, GROUPS } = require('../src/caps');
const ipc = require('../src/ipc');
const ui = require('../src/ui');
const panel = require('../modules/access');

const [ANN, BOB, CID] = ['200000000000000001', '200000000000000002', '200000000000000003'];
const GUILD2 = '1510884964382806177';
const [CHAN, THREAD, CHAN2] = ['300000000000000001', '300000000000000002', '300000000000000003'];
const T0 = Date.parse('2026-06-01T12:00:00Z');
const HOUR = 3600e3;
const config = normalize({ ownerId: OWNER, allowedGuilds: [GUILD], bots: { opus: { label: 'Opus' }, agents: { label: 'Szmelc Agents' } } });

let n = 0;
function make({ raw, at = T0 } = {}) {
  const dir = path.join(TMP, `access-${++n}`);
  fs.mkdirSync(dir, { recursive: true });
  const clock = { t: at };
  const logs = [];
  const opts = { file: path.join(dir, 'access.json'), auditFile: path.join(dir, 'audit.jsonl'), config, now: () => clock.t, log: m => logs.push(m) };
  if (raw !== undefined) fs.writeFileSync(opts.file, typeof raw === 'string' ? raw : JSON.stringify(raw));
  return { access: new Access(opts), opts, clock, logs, dir };
}

// The pure core: rules in short form, one question.
const env = { ownerId: OWNER, bots: new Set(['opus', 'agents']), now: T0 };
const at = { userId: ANN, bot: 'agents', guildId: GUILD, channelId: CHAN, parentId: null };
const R = (effect, cap, who, where = '*', bot = '*', extra = {}) => ({ effect, cap, who, where, bot, ...extra });
const ask = (raw, cap, q = {}) => { const s = parse(raw, env, m => assert.fail(m)); const d = decide(s, env, { ...at, ...q }, cap); return `${d.allow ? 'yes' : 'no'} ${d.why}`; };
const me = `user:${ANN}`;
const g = `guild:${GUILD}`;
const c = `channel:${CHAN}`;

test('decision: owner, bans, locked, panic, unknown things', () => {
  const ban = extra => ({ bans: [{ user: ANN, ...extra }], rules: [R('allow', '*', me)] });
  assert.equal(ask({ panic: true }, 'host', { userId: OWNER }), 'yes owner');
  assert.equal(ask({}, 'chat'), 'yes default');
  assert.equal(ask({}, 'run'), 'no none');
  assert.equal(ask({}, 'chat', { bot: 'opus' }), 'no none');
  assert.equal(ask({ users: { [ANN]: 'szmelc' } }, 'run'), 'yes default');
  assert.equal(ask(ban({}), 'chat'), 'no banned');
  assert.equal(ask(ban({}), 'host'), 'no banned');
  assert.equal(ask(ban({ guildId: GUILD }), 'chat'), 'no banned');
  assert.equal(ask(ban({ guildId: GUILD }), 'chat', { guildId: GUILD2 }), 'yes user');
  assert.equal(ask(ban({ until: '2026-06-01T11:00:00Z' }), 'chat'), 'yes user');
  for (const cap of Object.keys(CAPS).filter(x => CAPS[x].locked)) assert.equal(ask({ panic: true, rules: [R('allow', '*', me)] }, cap), 'no locked');
  assert.equal(ask({ panic: true, rules: [R('allow', 'chat', me, c)] }, 'chat'), 'no panic');
  for (const cap of ['nope', 'constructor', '__proto__', '', undefined, null, '*']) assert.equal(ask({ rules: [R('allow', '*', me)] }, cap), 'no none');
  for (const userId of [undefined, null, '', 'x', 123, '__proto__']) assert.equal(ask({}, 'chat', { userId }), 'no none');
  for (const bot of [undefined, 'other', 'constructor', '*']) assert.equal(ask({ rules: [R('allow', '*', me)] }, 'chat', { bot }), 'no none');
});

test('decision: direct messages need "dm" as well', () => {
  const dm = { guildId: null, channelId: CHAN2 };
  assert.equal(ask({}, 'chat', dm), 'no none');
  assert.equal(ask({ users: { [ANN]: 'szmelc' } }, 'run', dm), 'yes default');
  assert.equal(ask({ rules: [R('allow', 'dm', me)] }, 'chat', dm), 'yes default');
  assert.equal(ask({ rules: [R('allow', 'dm', me)] }, 'run', dm), 'no none');
  assert.equal(ask({ rules: [R('allow', 'run', me, 'dm')] }, 'run', dm), 'no none');
  assert.equal(ask({ users: { [ANN]: 'szmelc' }, rules: [R('deny', 'dm', '*')] }, 'chat', dm), 'no switch');
  assert.equal(ask({ users: { [ANN]: 'szmelc' }, rules: [R('deny', 'run', me, 'dm')] }, 'run', dm), 'no user');
  assert.equal(ask({ users: { [ANN]: 'szmelc' }, rules: [R('deny', 'run', me, 'dm')] }, 'run'), 'yes default');
  assert.equal(ask({ users: { [ANN]: 'szmelc' }, rules: [R('deny', 'run', me, g)] }, 'run', dm), 'yes default');
});

test('decision: a switch yields only to a user rule at least as narrow', () => {
  const team = { users: { [ANN]: 'szmelc' } };
  const sw = (where, ...rules) => ask({ ...team, rules: [R('deny', 'run', '*', where), ...rules] }, 'run');
  assert.equal(sw('*'), 'no switch');
  assert.equal(sw('*', R('allow', 'run', me)), 'no switch');       // "everywhere" is not a named place
  assert.equal(sw('*', R('allow', 'run', me, g)), 'yes user');
  assert.equal(sw(g, R('allow', 'run', me, g)), 'yes user');
  assert.equal(sw(g, R('allow', 'run', me, c)), 'yes user');
  assert.equal(sw(c, R('allow', 'run', me, g)), 'no switch');
  assert.equal(sw(c, R('allow', 'run', me, c)), 'yes user');
  assert.equal(sw(g, R('allow', 'run', 'group:szmelc', c)), 'no switch'); // groups never pass a switch
  assert.equal(sw(g, R('allow', 'run', me, `guild:${GUILD2}`)), 'no switch');
  assert.equal(sw(g, R('allow', 'run', me, g), R('deny', 'run', me, c)), 'no user');
  assert.equal(sw(`guild:${GUILD2}`), 'yes default');
  assert.equal(ask({ ...team, rules: [R('deny', '*', '*', g)] }, 'files'), 'no switch');
  assert.equal(ask({ ...team, rules: [R('deny', 'run', '*', g, 'opus')] }, 'run'), 'yes default');
  // Two switches: the narrower one has to be matched.
  assert.equal(sw(g, R('deny', 'run', '*', c), R('allow', 'run', me, g)), 'no switch');
});

test('decision: precedence among rules and ties', () => {
  const best = (...rules) => ask({ rules }, 'run');
  assert.equal(best(R('allow', 'run', me), R('deny', 'run', 'group:everyone', c)), 'yes user');
  assert.equal(best(R('deny', 'run', me), R('allow', 'run', me, g)), 'yes user');
  assert.equal(best(R('allow', 'run', me, g), R('deny', 'run', me, c)), 'no user');
  assert.equal(best(R('allow', 'run', me, '*', 'agents'), R('deny', 'run', me, g)), 'no user');       // place before bot
  assert.equal(best(R('deny', 'run', me), R('allow', '*', me, '*', 'agents')), 'yes user');            // bot before capability
  assert.equal(best(R('deny', '*', me), R('allow', 'run', me)), 'yes user');                           // exact capability
  assert.equal(best(R('allow', 'run', me), R('deny', 'run', me)), 'no user');                          // tie: deny
  assert.equal(best(R('deny', 'run', me), R('allow', 'run', me)), 'no user');
  assert.equal(best(R('allow', 'run', me, '*', 'opus')), 'no none');
  assert.equal(best(R('allow', 'run', 'group:everyone')), 'yes group');
  assert.equal(best(R('allow', 'run', `user:${BOB}`)), 'no none');
});

test('decision: threads, expiry, sensitive capabilities', () => {
  const inThread = { channelId: THREAD, parentId: CHAN };
  assert.equal(ask({ rules: [R('allow', 'run', me, c)] }, 'run', inThread), 'yes user');
  assert.equal(ask({ rules: [R('allow', 'run', me, c), R('deny', 'run', me, `channel:${THREAD}`)] }, 'run', inThread), 'no user');
  assert.equal(ask({ rules: [R('deny', 'chat', '*', c)] }, 'chat', inThread), 'no switch');
  assert.equal(ask({ rules: [R('allow', 'run', me, '*', '*', { until: '2026-06-01T11:59:59Z' })] }, 'run'), 'no none');
  assert.equal(ask({ rules: [R('allow', 'run', me, '*', '*', { until: '2026-06-01T12:00:01Z' })] }, 'run'), 'yes user');
  assert.equal(ask({ rules: [R('allow', '*', me, c)] }, 'models.claude'), 'no none');
  assert.equal(ask({ rules: [R('allow', 'models.claude', me)] }, 'models.claude'), 'yes user');
});

test('decision: everyone rules reach teams, custom groups start from their copy', () => {
  const base = { groups: { pals: { rank: 5, label: 'Pals', copy: 'szmelc' }, new: { rank: 1 } }, users: { [ANN]: 'pals', [BOB]: 'new', [CID]: 'szmelc' } };
  assert.equal(ask(base, 'run'), 'yes default');
  assert.equal(ask(base, 'run', { userId: BOB }), 'no none');
  assert.equal(ask(base, 'chat', { userId: BOB }), 'yes default');
  assert.equal(ask({ ...base, rules: [R('allow', 'models.claude', 'group:everyone')] }, 'models.claude', { userId: CID }), 'yes everyone');
  assert.equal(ask({ ...base, rules: [R('deny', 'chat', 'group:everyone')] }, 'chat', { userId: CID }), 'yes default');
  assert.equal(ask({ ...base, rules: [R('deny', 'run', 'group:szmelc'), R('allow', 'run', 'group:everyone')] }, 'run', { userId: CID }), 'no group');
  // Where everyone is refused, their wider allow does not help teams either.
  assert.equal(ask({ ...base, rules: [R('allow', 'run', 'group:everyone'), R('deny', 'run', 'group:everyone', c)] }, 'run', { userId: BOB }), 'no none');
});

test('writes: bad input is refused, the owner and reserved names are safe', () => {
  const { access, opts } = make();
  const rule = (over, re) => assert.throws(() => access.addRule({ effect: 'allow', cap: 'run', who: me, ...over }, 'cli'), re);
  rule({ cap: 'nope' }, /unknown capability/);
  rule({ cap: 'constructor' }, /unknown capability/);
  rule({ cap: 'host' }, /cannot be granted/);
  rule({ who: '*' }, /only deny/);
  rule({ who: `user:${OWNER}` }, /owner/);
  rule({ who: 'group:owner' }, /no group/);
  rule({ who: 'group:constructor' }, /no group/);
  rule({ who: 'user:1' }, /not a user id/);
  rule({ where: 'guild:x' }, /place/);
  rule({ where: 'nowhere' }, /place/);
  rule({ bot: 'ghost' }, /unknown bot/);
  rule({ effect: 'maybe' }, /effect/);
  rule({ until: '2020-01-01' }, /past/);
  rule({ until: 'tomorrow' }, /ISO/);
  assert.throws(() => access.addRule(undefined, 'cli'), /effect/);
  assert.throws(() => access.ban(OWNER, {}, 'cli'), /owner/);
  assert.throws(() => access.setGroup(OWNER, 'szmelc', 'cli'), /owner/);
  assert.throws(() => access.setLimit(`user:${OWNER}`, 'steps', 5, 'cli'), /owner/);
  assert.throws(() => access.setGroup(ANN, 'owner', 'cli'), /no group/);
  assert.throws(() => access.setGroup(ANN, 'toString', 'cli'), /no group/);
  assert.throws(() => access.setGroup('__proto__', 'szmelc', 'cli'), /not a user id/);
  for (const name of ['owner', 'everyone', 'szmelc']) {
    assert.throws(() => access.createGroup(name, {}, 'cli'), /reserved/);
    assert.throws(() => access.removeGroup(name, 'cli'), /cannot be removed/);
  }
  for (const name of ['__proto__', 'A b', '', null, 'x'.repeat(25)]) assert.throws(() => access.createGroup(name, {}, 'cli'), /invalid group name/);
  assert.throws(() => access.createGroup('vip', { rank: 50 }, 'cli'), /rank/);
  assert.throws(() => access.createGroup('vip', { copy: 'constructor' }, 'cli'), /copy/);
  assert.throws(() => access.setLimit(me, 'nope', 1, 'cli'), /unknown limit/);
  assert.throws(() => access.setLimit(me, 'nope', null, 'cli'), /unknown limit/);
  for (const v of [0, 201, 1.5, 'x', '', undefined, {}]) assert.throws(() => access.setLimit(me, 'steps', v, 'cli'), /whole number/);
  assert.throws(() => access.panic('off', 'cli'), /true or false/);
  assert.equal(fs.existsSync(opts.file), false, 'nothing was saved');
  // A name that is also a property of every object is an ordinary group.
  access.createGroup('constructor', { copy: 'szmelc' }, 'cli');
  access.setGroup(ANN, 'constructor', 'cli');
  assert.equal(new Access(opts).groupOf(ANN), 'constructor');
  assert.equal(new Access(opts).decide(at, 'run').allow, true);
});

test('changes persist, replace, expire and are audited', () => {
  const { access, opts, clock } = make();
  const a = access.addRule({ effect: 'allow', cap: 'run', who: me, where: g, bot: 'agents' }, 'cli');
  const b = access.addRule({ effect: 'deny', cap: 'run', who: me, where: g, bot: 'agents', until: '2026-06-01T13:00:00Z' }, OWNER);
  assert.match(b.id, /^r[a-z0-9]{5}$/);
  assert.deepEqual(access.snapshot().rules.map(r => r.id), [b.id]);
  assert.notEqual(a.id, b.id);
  assert.equal(access.decide(at, 'run').rule.id, b.id);
  access.ban(ANN, { guildId: GUILD, until: '2026-06-01T12:30:00Z', reason: 'spam' }, 'cli');
  access.ban(ANN, {}, 'cli');
  assert.equal(access.isBanned(ANN, GUILD2).guildId, null);
  access.unban(ANN, {}, 'cli');
  assert.equal(access.isBanned(ANN, null), null);
  assert.equal(access.isBanned(ANN, GUILD).reason, 'spam');
  assert.throws(() => access.unban(ANN, {}, 'cli'), new RegExp(`but: guild:${GUILD}`));
  assert.equal(fs.statSync(opts.file).mode & 0o777, 0o600);
  assert.equal(fs.statSync(opts.auditFile).mode & 0o777, 0o600);
  clock.t += 2 * HOUR;
  assert.equal(access.isBanned(ANN, GUILD), null);
  assert.deepEqual(access.snapshot().rules, []);
  access.setGroup(BOB, 'szmelc', 'cli'); // any save prunes what has expired
  const disk = JSON.parse(fs.readFileSync(opts.file, 'utf8'));
  assert.deepEqual([disk.rules, disk.bans, disk.users], [[], [], { [BOB]: 'szmelc' }]);
  assert.deepEqual(access.recent(2).map(e => [e.what, e.by]), [['unban', 'cli'], ['group', 'cli']]);
  assert.equal(access.recent(500).length, 6);
  access.createGroup('pals', {}, 'cli');
  access.setGroup(BOB, 'pals', 'cli');
  access.addRule({ effect: 'allow', cap: 'run', who: 'group:pals' }, 'cli');
  access.setLimit('group:pals', 'steps', 9, 'cli');
  access.removeGroup('pals', 'cli');
  assert.equal(access.groupOf(BOB), 'everyone');
  assert.deepEqual([access.snapshot().rules, access.snapshot().limits], [[], {}]);
});

test('audit: rotates and keeps one old file', () => {
  const { access, opts } = make();
  fs.writeFileSync(opts.auditFile, `${JSON.stringify({ ts: 'x', what: 'old', pad: 'x'.repeat(5 << 20) })}\n`);
  access.note({ what: 'one' });
  access.note({ what: 'two' });
  assert.ok(fs.existsSync(`${opts.auditFile}.1`));
  assert.deepEqual(access.recent(2).map(e => e.what), ['one', 'two']);
  assert.deepEqual(access.recent(9).map(e => e.what), ['old', 'one', 'two']);
});

test('limits: user over group over defaults', () => {
  const { access } = make();
  assert.deepEqual(access.limits(ANN), GROUPS.everyone.limits);
  access.setLimit('group:everyone', 'steps', '5', 'cli');
  access.setLimit(me, 'steps', 7, 'cli');
  assert.equal(access.limits(ANN).steps, 7);
  assert.equal(access.limits(BOB).steps, 5);
  access.setGroup(ANN, 'szmelc', 'cli');
  assert.equal(access.limits(ANN).steps, 7);
  access.setLimit(me, 'steps', null, 'cli');
  assert.equal(access.limits(ANN).steps, GROUPS.szmelc.limits.steps);
  access.createGroup('pals', { copy: 'szmelc' }, 'cli');
  access.setGroup(BOB, 'pals', 'cli');
  assert.equal(access.limits(BOB).memoryMb, GROUPS.szmelc.limits.memoryMb);
  assert.deepEqual(Object.keys(access.limits(OWNER)), Object.keys(LIMITS));
});

test('quotas: sliding windows, refusals are free, a restart remembers', () => {
  const { access, opts, clock } = make();
  const ann = access.actor({ userId: ANN, bot: 'agents', guildId: GUILD, via: 'message' });
  for (let k = 0; k < 4; k++) { assert.deepEqual(access.take(ann), { ok: true }); clock.t += 60e3; }
  const no = access.take(ann);
  assert.deepEqual(no, { ok: false, why: 'runsPerHour', retryAt: new Date(T0 + HOUR).toISOString() });
  for (let k = 0; k < 50; k++) access.take(ann);
  const again = new Access(opts);
  assert.deepEqual(again.take(ann), no);
  assert.deepEqual(again.usage(ANN), { runsPerHour: 4, runsPerDay: 4 });
  assert.equal(again.take({ id: BOB }).ok, true, 'counted per person');
  clock.t = T0 + HOUR;
  assert.equal(again.take(ann).ok, true);
  assert.equal(again.take(ann).ok, false);
  again.setLimit(me, 'runsPerHour', 1000, 'cli');
  while (again.usage(ANN).runsPerDay < 15) assert.equal(again.take(ann).ok, true);
  assert.deepEqual(again.take(ann), { ok: false, why: 'runsPerDay', retryAt: new Date(T0 + 24 * HOUR).toISOString() });
  again.setLimit(me, 'runsPerHour', 0, 'cli');
  assert.deepEqual(again.take(ann), { ok: false, why: 'runsPerHour', retryAt: null });
  for (let k = 0; k < 40; k++) assert.equal(again.take({ id: OWNER }).ok, true);
  assert.equal(again.take(null).ok, false);
  assert.equal(again.take({}).ok, false);
});

test('actor: frozen, live rights, no actor without identity', () => {
  const { access } = make();
  const a = access.actor({ userId: ANN, name: 'ann', display: 'Ann', bot: 'agents', guildId: GUILD, guildName: 'S', channelId: CHAN, channelName: 'c', via: 'mention' });
  assert.deepEqual([a.group, a.rank, a.owner, a.place.dm, a.can('chat'), a.can('run')], ['everyone', 0, false, false, true, false]);
  assert.ok(Object.isFrozen(a) && Object.isFrozen(a.place) && Object.isFrozen(a.limits));
  access.addRule({ effect: 'allow', cap: 'run', who: me }, 'cli');
  assert.equal(a.can('run'), true);
  access.panic(true, 'cli');
  assert.equal(a.can('run'), false);
  const o = access.actor({ userId: OWNER, bot: 'opus', via: 'cli' });
  assert.deepEqual([o.owner, o.group, o.rank, o.can('host'), o.place.dm], [true, 'owner', 100, true, true]);
  assert.throws(() => access.actor({ bot: 'agents', via: 'message' }), /user id/);
  assert.throws(() => access.actor(), /user id/);
  assert.throws(() => access.actor({ userId: ANN, bot: 'agents', via: 'magic' }), /how it came/);
});

test('file: hot reload, a broken edit keeps the last good state', () => {
  const { access, opts, logs } = make({ raw: { users: { [ANN]: 'szmelc' } } });
  const write = x => fs.writeFileSync(opts.file, typeof x === 'string' ? x : JSON.stringify(x));
  assert.equal(access.groupOf(ANN), 'szmelc');
  write({ users: {}, bans: [{ user: BOB }] });
  assert.equal(access.groupOf(ANN), 'everyone');
  assert.ok(access.isBanned(BOB, GUILD));
  for (const bad of ['{ "users": ', '[]', { bans: {} }]) {
    write(bad);
    const before = logs.length;
    for (let k = 0; k < 5; k++) assert.ok(access.isBanned(BOB, GUILD));
    assert.equal(logs.length, before + 1, 'logged once');
    assert.ok(access.snapshot().broken);
  }
  access.panic(true, 'cli'); // must work even now; the unfinished edit is kept aside
  assert.ok(fs.existsSync(`${opts.file}.bad`));
  const again = new Access(opts);
  assert.ok(again.isBanned(BOB, GUILD) && again.snapshot().panic);
  fs.unlinkSync(opts.file);
  assert.ok(access.isBanned(BOB, GUILD), 'a vanished file does not lift bans');
});

test('file: broken from the start shuts guests out and is not overwritten', () => {
  const { access, opts } = make({ raw: '{ oops' });
  assert.equal(access.decide(at, 'chat').why, 'panic');
  assert.equal(access.decide({ ...at, userId: OWNER }, 'chat').allow, true);
  assert.equal(access.panic(true, 'cli'), true);
  assert.throws(() => access.panic(false, 'cli'), /broken/);
  assert.throws(() => access.ban(BOB, {}, 'cli'), /broken/);
  assert.equal(fs.readFileSync(opts.file, 'utf8'), '{ oops');
  fs.writeFileSync(opts.file, '{}');
  assert.equal(access.decide(at, 'chat').allow, true);
});

test('file: bad entries are skipped with a log line, denials survive typos', () => {
  const { access, logs } = make({ raw: `{
    "__proto__": { "panic": true }, "panicc": true,
    "users": { "${ANN}": "ghosts", "${OWNER}": "szmelc", "__proto__": "szmelc", "${BOB}": "szmelc" },
    "groups": { "owner": {}, "everyone": {}, "__proto__": { "rank": 5 } },
    "bans": [{ "user": "${CID}", "until": "someday" }, { "user": "${OWNER}" }, 7],
    "rules": [{ "effect": "allow", "cap": "nope", "who": "${me}" }, { "effect": "allow", "cap": "run", "who": "${me}", "until": "soon" },
      { "effect": "deny", "cap": "files", "who": "group:szmelc", "until": "soon" }, null],
    "limits": { "user:${BOB}": { "steps": 3, "nope": 1, "boxes": 9999 }, "group:ghosts": { "steps": 1 } } }` });
  const s = access.snapshot();
  assert.equal(s.panic, false);
  assert.deepEqual(s.users, { [BOB]: 'szmelc' });
  assert.deepEqual(s.groups.map(x => x.name), ['szmelc', 'everyone']);
  assert.deepEqual(s.bans.map(b => [b.user, b.until]), [[CID, null]]);
  assert.deepEqual(s.rules.map(r => [r.effect, r.cap, r.until]), [['deny', 'files', null]]);
  assert.deepEqual(s.limits, { [`user:${BOB}`]: { steps: 3 } });
  assert.ok(logs.length >= 13);
  assert.equal(access.decide({ ...at, userId: OWNER }, 'host').allow, true);
  assert.equal(make({ raw: { panic: 'yes' } }).access.decide(at, 'chat').why, 'panic');
});

test('durations and dates', () => {
  assert.equal(parseUntil('30m', T0), '2026-06-01T12:30:00.000Z');
  assert.equal(parseUntil('7d', T0), '2026-06-08T12:00:00.000Z');
  assert.equal(parseUntil('2026-07-01', T0), '2026-07-01T00:00:00.000Z');
  assert.equal(parseUntil('', T0), null);
  for (const bad of ['7', 'soon', '0m', '2020-01-01', '-3d']) assert.throws(() => parseUntil(bad, T0));
});

// ---- the CLI against a throwaway socket

test('cli: every action end to end', async t => {
  const { access } = make({ at: Date.now() });
  const socket = path.join(TMP, 'access-cli.sock');
  const server = await ipc.createServer(socket, (op, args) => { assert.equal(op, 'access'); return accessOps(access, args, 'cli'); });
  t.after(() => server.close());
  const run = (...args) => new Promise(res => execFile(process.execPath, [path.join(__dirname, '..', 'bin', 'agentbot'), '--socket', socket, ...args], (e, stdout, stderr) => res({ code: e ? e.code : 0, out: stdout, err: stderr })));
  const ok = async (line, re) => { const r = await run(...line.split(' ')); assert.equal(r.code, 0, `${line}: ${r.err}`); if (re) assert.match(r.out, re, line); return r.out; };
  const no = async (line, re) => { const r = await run(...line.split(' ')); assert.notEqual(r.code, 0, line); assert.match(r.err + r.out, re, line); };

  await ok(`access group szmelc add @${ANN} <@${BOB}>`, /2 member/);
  await ok(`acl group szmelc rm ${BOB}`, /1 member/);
  await no(`access group szmelc add ${BOB} 12`, /user id/);
  await no(`access group szmelc add ${BOB} ${OWNER}`, /owner/);
  assert.equal(access.groupOf(BOB), 'everyone', 'all or nothing');
  await no(`access group szmelc rm ${BOB}`, /not in/);
  await ok('access groups', /everyone/);
  await ok(`access allow run user:${BOB} --on guild:${GUILD} --bot agents --for 7d --note trial`, /allow run .* until .*"trial"/);
  await ok(`access check ${BOB} run --bot agents`, /yes.*user/);
  await no(`access check ${CID} run`, /no .*none/);
  await ok('access deny tools group:szmelc', /deny/);
  await ok(`access off run --on guild:${GUILD}`, /everybody/);
  await no('access on run', /but: guild/);
  await ok(`access on run --on guild:${GUILD}`, /removed/);
  await ok(`access who ${BOB} --on guild:${GUILD} --bot agents`, /yes {2}run +user/);
  await ok(`access ban ${CID} --on guild:${GUILD} --for 7d --reason spam`, /banned/);
  await ok('access bans', /spam/);
  await no(`access unban ${CID}`, /not banned everywhere/);
  await ok(`access unban ${CID} --on guild:${GUILD}`, /unbanned/);
  await ok('access limit group:szmelc runsPerHour 50', /= 50/);
  await ok('access limit group:szmelc runsPerHour default', /= 30/);
  await no(`access limit user:${BOB} runsPerHour`, /value missing/);
  await no(`access limit user:${BOB} steps 5 --on guild:${GUILD}`, /no --on/);
  await ok('access group-new pals --rank 7 --copy szmelc --label Pals', /rank 7/);
  await ok('access group-rm pals', /removed/);
  await ok('access panic on', /ON/);
  await ok('access', /panic +ON/);
  await no('access panic maybe', /on or off/);
  await ok('access panic off', /off/);
  const list = JSON.parse(await ok('--json access rules'));
  assert.equal(list.length, 2);
  await ok(`access rule-rm ${list[0].id}`, /removed/);
  await ok('access log -n 3', /rule-rm by cli/);
  await no('access nonsense', /unknown action/);
  await no(`access ban ${CID} forever`, /usage/);
  await no('access who', /usage/);
});

// ---- the panel

const EPH = { has: () => true };
function click(customId, { values, fields = {}, channelId = CHAN, guildId = GUILD, user = OWNER, thread } = {}) {
  const i = {
    customId, values, channelId, guildId, user: { id: user }, message: { flags: EPH }, channel: thread ? { isThread: () => true, parentId: thread } : { isThread: () => false },
    isMessageComponent: () => true, update: async p => { i.sent = p; }, reply: async p => { i.sent = p; }, showModal: async m => { i.modal = m; },
    fields: { getTextInputValue: k => fields[k] || '', getStringSelectValues: k => fields[k] || [] },
  };
  return i;
}
const long = 'ąę`*_~<@1>'.repeat(4);
const ctxOf = (access, { locale = 'pl', bots } = {}) => ({
  access, bot: 'agents', config: bots ? { ...config, bots } : config, L: ui.lang(locale), settings: { get: k => (k === 'dangerColor' ? '#750f0f' : '#105c5c') },
  client: { users: { cache: { get: () => ({ username: long.slice(0, 32) }) } }, guilds: { cache: { get: () => ({ name: long.repeat(3) }) } }, channels: { cache: { get: () => ({ guildId: GUILD }) } } },
});

// Everything Discord would refuse.
function checkMessage(p, what) {
  let count = 0;
  let chars = 0;
  const ids = new Set();
  (function walk(list) {
    for (const x of list) {
      count++;
      if (x.type === 10) { chars += x.content.length; assert.ok(x.content.length > 0, what); }
      if (x.custom_id !== undefined) { assert.ok(x.custom_id.length <= 100, `${what}: ${x.custom_id}`); assert.ok(!ids.has(x.custom_id), `${what}: twice ${x.custom_id}`); ids.add(x.custom_id); }
      if (x.type === 1) assert.ok(x.components.length >= 1 && x.components.length <= 5, `${what}: row`);
      if (x.type === 2) assert.ok(x.label.length >= 1 && x.label.length <= 80, what);
      if (x.type === 3) {
        assert.ok(x.options.length >= 1 && x.options.length <= 25, `${what}: ${x.options.length} options`);
        assert.equal(new Set(x.options.map(o => o.value)).size, x.options.length, `${what}: same value twice`);
        for (const o of x.options) assert.ok(o.label.length <= 100 && o.value.length <= 100 && (o.description || '').length <= 100, what);
      }
      if (x.components) walk(x.components);
    }
  })(p.components);
  assert.ok(count <= 40, `${what}: ${count} components`);
  assert.ok(chars <= 4000, `${what}: ${chars} characters`);
  assert.deepEqual(p.allowedMentions, { parse: [], repliedUser: false }, what);
  return ids;
}

const id = k => String(400000000000000000n + BigInt(k));
function crowded() {
  const { access } = make();
  const names = Array.from({ length: 20 }, (_, k) => `g${String(k).padStart(2, '0')}${'x'.repeat(21)}`);
  names.forEach((name, k) => access.createGroup(name, { label: long, copy: 'szmelc', rank: 1 + k }, 'cli'));
  const raw = { ...JSON.parse(fs.readFileSync(access.file, 'utf8')), users: {}, rules: [], bans: [], limits: {} };
  for (let k = 0; k < 60; k++) raw.users[id(k)] = names[0];
  const far = '2027-01-01T00:00:00Z';
  const extra = { until: far, note: long.repeat(5), bot: 'agents' };
  for (const cap of [...Object.keys(CAPS).filter(x => !CAPS[x].locked), '*']) {
    for (const where of ['*', g, c, `guild:${GUILD2}`]) {
      raw.rules.push({ effect: 'deny', cap, who: '*', where, ...extra }, { effect: 'deny', cap, who: `user:${id(1)}`, where, ...extra }, { effect: 'allow', cap, who: `group:${names[0]}`, where, ...extra });
    }
  }
  for (let k = 0; k < 40; k++) raw.bans.push({ user: id(k), guildId: k % 2 ? GUILD : null, until: far, reason: long.repeat(5) });
  for (const x of [null, GUILD2, CHAN, CHAN2, THREAD]) raw.bans.push({ user: id(1), guildId: x, until: far, reason: long.repeat(5) });
  raw.limits[`user:${id(1)}`] = raw.limits[`group:${names[0]}`] = Object.fromEntries(Object.entries(LIMITS).map(([k, l]) => [k, l.max]));
  fs.writeFileSync(access.file, JSON.stringify(raw));
  for (let k = 0; k < 40; k++) access.note({ what: long, by: long, text: long.repeat(50), user: id(k) });
  return { access, big: names[0] };
}

test('panel: every view stays within Discord\'s limits with a lot of data', async () => {
  const { access, big } = crowded();
  const lots = Array.from({ length: 25 }, (_, k) => ({ name: `bot${k}`, label: long }));
  for (const [locale, bots, where] of [['pl'], ['en'], ['pl', lots], ['pl', undefined, { guildId: null }], ['pl', undefined, { channelId: THREAD, thread: CHAN }]]) {
    const ctx = ctxOf(access, { locale, bots });
    for (const [cid, values] of [
      ['access:home'], ['access:find', [id(1)]], [`access:p:${id(1)}:opus`], ['access:find', [OWNER]], ['access:grp', [big]], [`access:g:${big}:agents:2:f`], ['access:grp', ['everyone']],
      [`access:cap:u${id(1)}:agents`, ['models.claude']], [`access:cap:g${big}:agents`, ['*']], ['access:srv:*'], ['access:srv:agents'], ['access:rules:0'], ['access:rules:999'], ['access:bans:1'],
      ['access:log:0'], ['access:log:3'], [`access:delg:${big}`],
    ]) {
      const i = click(cid, { values, ...where });
      await panel.components(i, ctx);
      checkMessage(i.sent, `${cid} ${locale}`);
    }
  }
  access.panic(true, 'cli');
  const i = click('access:home');
  await panel.components(i, ctxOf(access));
  assert.ok(checkMessage(i.sent, 'panic').has('access:panic:off'));
  for (const m of ['access:newg', `access:ban:${id(1)}:agents`, `access:lim:u${id(1)}:agents`]) {
    const j = click(m, { values: ['keepDays'] });
    await panel.components(j, ctxOf(access));
    assert.ok(j.modal.custom_id.length <= 100 && j.modal.title.length <= 45 && j.modal.components.length <= 5);
  }
});

test('panel: every button and menu it offers leads somewhere', async () => {
  const { access } = make();
  access.createGroup('pals', {}, 'cli');
  access.setGroup(ANN, 'pals', 'cli');
  access.ban(ANN, { guildId: GUILD }, 'cli');
  access.addRule({ effect: 'deny', cap: 'run', who: '*', where: g }, 'cli');
  const ctx = ctxOf(access, { locale: 'en' });
  const seen = new Set();
  const queue = [['access:home', undefined], ['access:find', [ANN]], [`access:cap:u${ANN}:agents`, ['run']], ['access:grp', ['pals']]];
  while (queue.length) {
    const [cid, values] = queue.shift();
    const key = cid.split(':')[1];
    if (/^(delgy|panic|unban|rrm|brm|rm|r|add|setg|sw)$/.test(key) || seen.has(cid + values)) continue; // they change things: next test
    seen.add(cid + values);
    const i = click(cid, { values });
    await panel.components(i, ctx);
    if (!i.sent) { assert.ok(i.modal, cid); continue; }
    checkMessage(i.sent, cid);
    for (const x of i.sent.components[0].components.flatMap(y => y.components || [])) {
      if (x.disabled) continue;
      if (x.type === 2) queue.push([x.custom_id, undefined]);
      if (x.type === 3) queue.push([x.custom_id, [x.options[0].value]]);
      if (x.type === 5) queue.push([x.custom_id, [ANN]]);
    }
  }
  assert.ok(seen.size > 30, `${seen.size} views`);
});

test('panel: clicks change the rules', async () => {
  const { access } = make();
  const ctx = ctxOf(access);
  const go = async (cid, o) => { const i = click(cid, o); await panel.components(i, ctx); return i; };
  await go('access:newgm', { fields: { name: 'Pals', rank: '5', copy: ['szmelc'] } });
  await go('access:add:pals:agents', { values: [ANN, BOB, OWNER] });
  assert.deepEqual(access.snapshot().groups.find(x => x.name === 'pals').members, [ANN, BOB]);
  await go('access:rm:pals:agents:0', { values: [BOB] });
  assert.equal(access.groupOf(BOB), 'everyone');
  await go(`access:setg:${BOB}:agents`, { values: ['szmelc'] });
  assert.equal(access.groupOf(BOB), 'szmelc');
  await go(`access:r:u${CID}:run:agents:s:allow`);
  assert.deepEqual([access.decide({ ...at, userId: CID }, 'run').why, access.decide({ ...at, userId: CID, guildId: GUILD2 }, 'run').why], ['user', 'none']);
  await go(`access:r:u${CID}:run:agents:s:reset`);
  assert.equal(access.snapshot().rules.length, 0);
  await go('access:r:gpals:run:agents:c:deny');
  assert.equal(access.decide(at, 'run').why, 'group');
  await go('access:sw:*:s', { values: ['off:tools'] });
  assert.equal(access.decide(at, 'tools').why, 'switch');
  await go('access:sw:*:s', { values: ['on:tools'] });
  await go('access:sw:*:s', { values: ['on:tools'] }); // a stale panel does not flip it back
  assert.equal(access.decide(at, 'tools').why, 'default');
  await go(`access:limm:u${ANN}:steps:agents`, { fields: { value: '12' } });
  assert.equal(access.limits(ANN).steps, 12);
  await go(`access:limm:u${ANN}:steps:agents`, { fields: {} });
  assert.equal(access.limits(ANN).steps, 40);
  await go(`access:banm:${CID}:agents`, { fields: { for: '12h', reason: 'x', where: ['s'] } });
  assert.deepEqual([access.isBanned(CID, GUILD).until, access.isBanned(CID, GUILD2)], [new Date(T0 + 12 * HOUR).toISOString(), null]);
  await go('access:brm:0', { values: [`${CID}:${GUILD}`] });
  assert.equal(access.isBanned(CID, GUILD), null);
  await go('access:rrm:0', { values: access.snapshot().rules.map(r => r.id) });
  assert.equal(access.snapshot().rules.length, 0);
  await go('access:delgy:pals');
  assert.equal(access.groupOf(ANN), 'everyone');
  await go('access:panic:on');
  assert.equal(access.decide(at, 'chat').why, 'panic');
  await go('access:panic:off');
  assert.equal(access.decide(at, 'chat').allow, true);
  assert.equal(access.recent(1)[0].by, OWNER);
});

test('panel: owner only, slash command and context menu', async () => {
  const { access } = make();
  const ctx = ctxOf(access);
  assert.equal(panel.access, undefined);
  await assert.rejects(panel.components(click('access:panic:off', { user: ANN }), ctx), /owner only/);
  await assert.rejects(panel.execute({ user: { id: ANN }, commandName: 'access' }, ctx), /owner only/);
  await assert.rejects(panel.components(click('access:constructor'), ctx), /unknown action/);
  const run = async over => { let sent; await panel.execute({ ...click(''), isMessageComponent: () => false, reply: async p => { sent = p; }, ...over }, ctx); return sent; };
  const menu = await run({ commandName: 'Szmelc: uprawnienia', targetUser: { id: ANN } });
  assert.ok(menu.flags & ui.EPHEMERAL);
  assert.match(JSON.stringify(menu), new RegExp(`<@${ANN}>`));
  assert.match(JSON.stringify(await run({ commandName: 'access', options: { getUser: () => null } })), /access:find/);
  assert.deepEqual(panel.commands.map(x => [x.type || 1, x.default_member_permissions]), [[1, '0'], [2, '0']]);
});

test('deny * also takes away sensitive capabilities granted by name', () => {
  const { decide, parse } = require('../src/access');
  const env = { ownerId: '100000000000000001', bots: new Set(['agents']), now: 0 };
  const user = '100000000000000002';
  const at = rules => decide(parse({ rules }, env), env, { userId: user, bot: 'agents', guildId: '100000000000000003' }, 'models.claude').allow;
  const grant = { effect: 'allow', cap: 'models.claude', who: `user:${user}` };
  assert.equal(at([grant]), true);
  assert.equal(at([grant, { effect: 'deny', cap: '*', who: '*' }]), false);
  assert.equal(at([grant, { effect: 'deny', cap: '*', who: `user:${user}`, where: 'guild:100000000000000003' }]), false);
  assert.equal(at([{ effect: 'allow', cap: '*', who: `user:${user}` }]), false);
});
