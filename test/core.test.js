'use strict';
const { TMP, OWNER, GUILD, DENIED, testConfig } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createPolicy } = require('../src/policy');
const { normalize } = require('../src/config');
const { Inbox } = require('../src/inbox');
const { splitText, sinceToSnowflake } = require('../src/discord-util');
const ipc = require('../src/ipc');
const { Bot } = require('../src/bot');

const SOCKET = process.env.AGENTBOT_SOCKET;

test('policy: allowlist at both edges, denied guild wins', () => {
  const p = createPolicy(testConfig());
  assert.ok(p.acceptMessage({ authorId: OWNER, guildId: GUILD }));
  assert.ok(p.acceptMessage({ authorId: OWNER, guildId: null }), 'owner DM');
  assert.ok(!p.acceptMessage({ authorId: OWNER, guildId: DENIED }), 'denied guild');
  assert.ok(!p.acceptMessage({ authorId: '123456789012345678', guildId: GUILD }), 'stranger');
  assert.ok(!p.acceptMessage({ authorId: OWNER, authorBot: true, guildId: GUILD }), 'bots');
  assert.ok(!p.acceptInteraction({ userId: '123456789012345678', guildId: null }));
  assert.doesNotThrow(() => p.assertTarget({ guildId: GUILD }));
  assert.throws(() => p.assertTarget({ guildId: DENIED }), /allowlist/);
  assert.throws(() => p.assertTarget({ dmRecipientId: '123456789012345678' }), /allowlist/);
  assert.throws(() => p.assertTarget({}), /neither/);
  assert.deepEqual(p.allowedGuilds, [GUILD]);
});

test('config fails closed on bad input', () => {
  assert.throws(() => normalize({ ownerId: 'x' }), /ownerId/);
  assert.throws(() => normalize({ ownerId: OWNER, allowedGuilds: 'all' }), /array/);
  assert.throws(() => normalize({ ownerId: OWNER, allowedUsers: [123] }), /invalid id/);
  assert.throws(() => normalize({ ownerId: OWNER, allowedUsers: [OWNER, '123456789012345678'] }), /exactly one person/);
  assert.throws(() => normalize({ ownerId: OWNER, sandbox: { mounts: ['/home/../etc'] } }), /bad path/);
  assert.deepEqual(normalize({ ownerId: OWNER }).allowedGuilds, []);
  assert.deepEqual(normalize({ ownerId: OWNER }).allowedUsers, [OWNER]);
});

test('util: splitText and --since parsing', () => {
  const parts = splitText('a'.repeat(1500) + '\n' + 'b'.repeat(1500));
  assert.equal(parts.length, 2);
  assert.ok(parts.every(p => p.length <= 2000));
  assert.equal(splitText('x'.repeat(4500)).length, 3);
  assert.equal(sinceToSnowflake('1510884964382806176'), '1510884964382806176');
  assert.ok(BigInt(sinceToSnowflake('10m')) > 0n);
  assert.throws(() => sinceToSnowflake('yesterday-ish'), /cannot parse/);
});

test('inbox: append + backlog-first waitFor, timeout, persisted tail', async () => {
  const file = path.join(TMP, 'inbox-test.jsonl');
  const inbox = new Inbox(file, { backlog: 10 });
  inbox.append({ id: '1000000000000000001', kind: 'dm', channelId: 'c', author: { id: OWNER }, content: 'early' });
  // Reply that arrived BEFORE wait-reply was called is still found (no race).
  const hit = await inbox.waitFor({ after: '1000000000000000000', authorIds: [OWNER] }, { timeoutMs: 100 });
  assert.equal(hit.content, 'early');
  const pending = inbox.waitFor({ after: '1000000000000000001', authorIds: [OWNER] }, { timeoutMs: 2000 });
  inbox.append({ id: '1000000000000000002', kind: 'dm', channelId: 'c', author: { id: '999999999999999999' }, content: 'stranger' });
  inbox.append({ id: '1000000000000000003', kind: 'dm', channelId: 'c', author: { id: OWNER }, content: 'late' });
  assert.equal((await pending).content, 'late');
  assert.equal(await inbox.waitFor({ after: '1000000000000000003' }, { timeoutMs: 50 }), null);
  const reopened = new Inbox(file);
  assert.equal(reopened.recent().length, 3);
});

test('bot core over the socket (no Discord): ops routing, wait-reply, target policy', async t => {
  const bot = new Bot({ config: testConfig(), token: 'not-a-real-token', });
  assert.ok(!JSON.stringify(Object.keys(bot)).includes('_token'), 'token is not enumerable');
  await bot.loader.loadAll();
  // Minimal fake client for target resolution.
  bot.client = { user: { id: '1583437937490661438' }, users: { fetch: async () => { throw new Error('should not fetch'); } } };
  const srv = await ipc.createServer(SOCKET, (op, args, meta) => bot.handle(op, args, meta));
  t.after(() => srv.close());
  const req = (op, args, o) => ipc.request(SOCKET, op, args, o);

  assert.equal((await req('ping')).pong, true);
  const mods = await req('modules');
  assert.ok(mods.find(m => m.name === 'manage' && m.loaded));
  assert.ok((await req('call', { target: 'help.list' })).length >= 5);
  await assert.rejects(req('call', { target: 'help.nope' }), /no op/);
  await assert.rejects(req('call', { target: 'sztab.show', args: { id: 'S-0001' } }), /secrets are not exposed/);
  await assert.rejects(req('call', { target: 'sztab.add', args: { kind: 'task', title: '--evil' } }), /must not start/);
  await assert.rejects(req('call', { target: 'sztab.ls', args: { argv: ['secret'] } }), /unsupported/);
  await assert.rejects(req('send', { target: 'dm:123456789012345678', text: 'x' }), /allowlist/);
  await assert.rejects(req('send', { target: `${DENIED}/general`, text: 'x' }), /no text channel/);

  const waiting = req('wait-reply', { after: '1100000000000000000', timeout: 5 }, { timeoutMs: 8000 });
  setTimeout(() => bot.inbox.append({ id: '1100000000000000001', kind: 'dm', channelId: 'c', author: { id: OWNER }, content: 'pong from owner' }), 100);
  const r = await waiting;
  assert.equal(r.timedOut, false);
  assert.equal(r.message.content, 'pong from owner');
  const r2 = await req('wait-reply', { after: '1100000000000000001', timeout: 1 }, { timeoutMs: 5000 });
  assert.equal(r2.timedOut, true);
  for (const name of [...bot.loader.modules.keys()]) await bot.loader.unload(name);
});
