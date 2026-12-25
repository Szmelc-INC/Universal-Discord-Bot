'use strict';
// The whole harness without Discord and without Claude: fake surface, fake
// agent, real store, settings, sandbox registry and Discord modules.
const { TMP, OWNER, GUILD } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { normalize } = require('../src/config');
const { App, overridesFrom } = require('../src/app');
const { handoff } = require('../src/harness');
const { Settings, SCHEMA } = require('../src/settings');
const { SessionStore } = require('../src/store');
const { parseEnv, loadEnv } = require('../src/env');
const { readToken } = require('../src/token');
const { webFetchAllowed, childEnv, systemPrompt } = require('../src/agent');
const ui = require('../src/ui');

const ME = '1583437937490661438';
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timeout: ${fn}`); await new Promise(r => setTimeout(r, 5)); } };

// Discord's documented limits, checked on every payload the tests produce.
function check(payload) {
  let n = 0;
  let chars = 0;
  const ids = new Set();
  const walk = c => {
    n++;
    if (c.type === 10) { chars += c.content.length; assert.ok(c.content.length > 0, 'empty text'); }
    if (c.custom_id !== undefined) { assert.ok(c.custom_id.length <= 100); assert.ok(!ids.has(c.custom_id), `duplicate custom_id ${c.custom_id}`); ids.add(c.custom_id); }
    if (c.type === 1) assert.ok(c.components.length >= 1 && c.components.length <= 5, 'row size');
    if (c.type === 2) assert.ok(c.label.length >= 1 && c.label.length <= 80);
    if (c.type === 3) { assert.ok(c.options.length >= 1 && c.options.length <= 25); assert.equal(new Set(c.options.map(o => o.value)).size, c.options.length); for (const o of c.options) assert.ok(o.label.length <= 100 && (o.description === undefined || (o.description.length > 0 && o.description.length <= 100))); }
    if (c.type === 13) assert.ok(payload.files?.some(f => `attachment://${f.name}` === c.file.url), 'file without attachment');
    for (const x of [...(c.components || []), ...(c.accessory ? [c.accessory] : [])]) walk(x);
  };
  assert.ok(payload.flags & ui.V2, 'components v2 flag');
  payload.components.forEach(walk);
  assert.ok(n <= 40, `${n} components`);
  assert.ok(chars <= 4000, `${chars} characters`);
  return payload;
}
const flat = p => JSON.stringify(p.components);
const buttonId = (p, re) => [...flat(p).matchAll(/"custom_id":"([^"]+)"/g)].map(m => m[1]).find(id => re.test(id));

let dir = 0;
function setup(agent, settings = {}) {
  process.env.AGENTBOT_STATE = path.join(TMP, `state-${++dir}`);
  const app = new App({
    config: normalize({ ownerId: OWNER, allowedGuilds: [GUILD], bots: { opus: { label: 'Opus' }, agents: { settings: { model: 'sonnet' } } }, settings: { liveEditMs: 1000, ...settings } }),
    tokens: { opus: 'x', agents: 'y' }, agent, socketPath: path.join(TMP, `run-${dir}`, 's.sock'),
  });
  app.harness.tickMs = 5;
  app.sandboxes.tree = async () => ['a.txt (3 B)']; // no bwrap needed here
  const log = [];
  let next = 1400000000000000000n + BigInt(dir) * 1000000n;
  const newId = () => String(next++);
  const surface = (bot = 'opus') => ({
    bot, channelId: 'dm',
    post: async (p, o = {}) => { const id = newId(); log.push({ op: 'post', id, p: check(p), ...o }); return id; },
    edit: async (id, p) => { log.push({ op: 'edit', id, p: check(p) }); },
  });
  for (const b of app.bots.values()) {
    b.surface = async () => surface(b.name);
    b.client = { user: { id: b.name === 'opus' ? ME : '1583439771043106838', username: b.name, tag: b.name }, ws: { ping: 1 }, guilds: { cache: new Map() } };
  }
  return { app, log, surface, newId };
}

const message = (over = {}) => ({
  id: over.id, author: { id: OWNER, bot: false, username: 'sx66' }, guildId: null, channelId: 'dm', content: 'hello', system: false, attachments: new Map(), embeds: [], components: [],
  mentions: { users: new Map() }, reference: null, client: { user: { id: ME } }, react: async () => {}, ...over,
});

function interaction(customId, extra = {}) {
  const calls = [];
  const rec = k => async p => { if (p?.components && k !== 'showModal') check(p); calls.push([k, p]); };
  return {
    calls, customId, user: { id: OWNER, username: 'sx66' }, guildId: null, channelId: 'dm', id: '1', commandName: extra.commandName,
    isAutocomplete: () => false, isChatInputCommand: () => !!extra.commandName, isMessageComponent: () => !extra.fields && !extra.commandName, isModalSubmit: () => !!extra.fields, isFromMessage: () => true,
    message: { id: '55', flags: { has: () => false }, components: [{ toJSON: () => ({ type: 17, components: [{ type: 10, content: 'x' }, { type: 1, components: [] }] }) }] },
    reply: rec('reply'), update: rec('update'), deferUpdate: rec('deferUpdate'), editReply: rec('editReply'), showModal: rec('showModal'), followUp: rec('followUp'),
    fetchReply: async () => ({ id: '77' }), options: { data: [], getString: () => null, getAttachment: () => null, getFocused: () => '' }, ...extra,
  };
}

test('DM starts a session, reply continues it with a cleared context', async () => {
  const seen = [];
  const { app, log, surface } = setup(async run => { seen.push(run); run.onEvent({ type: 'tool', id: 't', name: 'exec', arg: 'ls `x`' }); run.onEvent({ type: 'tool_end', id: 't' }); return { ok: true, text: `answer ${seen.length}`, sdkSessionId: `sdk-${seen.length}`, usage: { in: 1, write: 2, read: 3, out: 4 }, model: 'm' }; });
  const a = await app.harness.submit({ surface: surface(), prompt: 'first task', replyTo: '1400000000000000001' });
  await a.done;
  assert.equal(seen[0].resume, null);
  assert.ok(!seen[0].prompt.includes('<handoff>'));
  assert.equal(seen[0].model, 'opus');
  const card = log.filter(e => e.op === 'edit').at(-1);
  assert.match(flat(card.p), /answer 1/);
  // both the card and the owner's own message lead back to the session
  for (const id of [card.id, '1400000000000000001']) assert.equal(app.sessions.byMessage(id).session.id, a.s.id);

  const b = await app.harness.submit({ surface: surface(), prompt: 'second', sessionId: a.s.id });
  await b.done;
  assert.equal(seen[1].resume, null, 'default mode never replays the transcript');
  assert.match(seen[1].prompt, /<handoff>[\s\S]*first task[\s\S]*answer 1[\s\S]*a\.txt[\s\S]*<\/handoff>\n\nsecond$/);
  assert.equal(seen[1].id, seen[0].id, 'same sandbox');
  assert.match(seen[1].history(1), /first task/);

  app.settings.set('continueMode', 'resume');
  assert.equal(app.sessions.get(a.s.id).turns[1].engine, 'claude');
  await (await app.harness.submit({ surface: surface(), prompt: 'third', sessionId: a.s.id })).done;
  assert.equal(seen[2].resume, 'sdk-2');
  assert.equal(seen[2].prompt, 'third');
});

test('module routing: DM, reply, other bot, strangers, mentions', async () => {
  const subs = [];
  const { app, newId } = setup(async () => ({ ok: true, text: 'ok' }));
  app.harness.submit = async a => { subs.push(a); return {}; };
  const opus = app.bot('opus');
  const agents = app.bot('agents');
  await opus.loader.load('session'); await agents.loader.load('session');
  const handlers = {};
  opus.client.on = (ev, fn) => { handlers[ev] = fn; };
  opus.wire();
  const dm = over => handlers.messageCreate(message({ id: newId(), ...over }));

  await dm({ author: { id: '123456789012345678', bot: false } });
  await dm({ author: { id: OWNER, bot: true } });
  await dm({ guildId: '940431029037072416' });
  assert.equal(subs.length, 0, 'strangers, bots and foreign guilds are ignored');
  await dm({});
  assert.equal(subs.at(-1).sessionId, undefined);
  const s = app.sessions.create({ bot: 'opus', sandboxId: 'b22222', title: 't' });
  app.sessions.link('500', s.id, 1);
  await dm({ reference: { type: 0, messageId: '500' } });
  assert.equal(subs.at(-1).sessionId, s.id);
  await dm({ guildId: GUILD, content: 'just chatting' });
  assert.equal(subs.length, 2, 'server chatter without a mention is ignored');
  await dm({ guildId: GUILD, content: `<@${ME}> do it`, mentions: { users: new Map([[ME, {}]]) } });
  assert.equal(subs.at(-1).prompt, 'do it');
  const foreign = app.sessions.create({ bot: 'agents', sandboxId: 'b33333', title: 't' });
  app.sessions.link('600', foreign.id, 1);
  await dm({ guildId: GUILD, reference: { type: 0, messageId: '600' }, mentions: { users: new Map([[ME, {}]]) } });
  assert.equal(subs.length, 3, 'a reply to the other bot is not ours');
  // a host agent blocked in wait-reply gets the message instead of a new session
  const id = newId();
  const waiting = app.inbox.waitFor({ after: String(BigInt(id) - 1n), authorIds: [OWNER] }, { timeoutMs: 1000 });
  await handlers.messageCreate(message({ id }));
  assert.equal((await waiting).id, id);
  assert.equal(subs.length, 3);
});

test('questions, approvals, agent buttons and stop work through real components', async () => {
  const got = {};
  const { app, log } = setup(async run => {
    if (got.cont) { got.contPrompt = run.prompt; return { ok: true, text: 'continued' }; }
    got.answers = await run.ask([
      { header: 'Color', question: 'Which?', multiSelect: false, options: [{ label: 'Red', description: 'r' }, { label: 'Blue', description: 'b' }] },
      { header: 'Many', question: 'Which ones?', multiSelect: true, options: [{ label: 'A', description: '' }, { label: 'B', description: '' }] },
      { header: 'Free', question: 'Say it', multiSelect: false, options: [{ label: 'X', description: '' }, { label: 'Y', description: '' }] },
    ]);
    got.approved = await run.approve('mcp__box__exec', { command: 'rm -rf ```x```' });
    await run.out.card({ title: 'Next?', body: 'pick', buttons: [{ label: 'Deploy', reply: 'deploy it' }] });
    return { ok: true, text: 'done' };
  });
  const opus = app.bot('opus');
  await opus.loader.loadAll();
  const click = async (id, extra) => { const i = interaction(id, extra); await opus.onInteraction(i); return i; };
  const last = re => until(() => { const e = [...log].reverse().find(x => x.op === 'post' && buttonId(x.p, re)); return e && { ...e, cid: buttonId(e.p, re) }; });

  const run = await app.harness.submit({ surface: await opus.surface(), prompt: 'go' });
  const q1 = await last(/^session:p:\w+:1$/);
  const stranger = interaction(q1.cid, { user: { id: '123456789012345678' } });
  await opus.onInteraction(stranger);
  assert.equal(stranger.calls.length, 0, 'a stranger clicking gets nothing');
  await click(q1.cid);
  const q2 = await last(/^session:ps:/);
  await click(q2.cid, { values: ['0', '1'] });
  await until(() => log.some(e => e.op === 'post' && /Say it/.test(flat(e.p))));
  const q3 = log.findLast(e => e.op === 'post');
  await app.bot('opus').loader.get('session').mod.events.messageCreate(message({ id: '900', content: 'my own words', reference: { type: 0, messageId: q3.id } }), opus.loader.get('session').ctx);
  await click((await last(/^session:p:\w+:yes$/)).cid);
  await run.done;
  assert.deepEqual(got.answers, { 'Which?': 'Blue', 'Which ones?': 'A, B', 'Say it': 'my own words' });
  assert.equal(got.approved, true);
  const expired = await click(q1.cid);
  assert.match(expired.calls[0][1].content, /expired/);

  got.cont = true;
  await click((await last(/^session:btn:/)).cid);
  await until(() => got.contPrompt);
  assert.match(got.contPrompt, /deploy it$/);
});

test('stop, queue order, failure and long answers', async () => {
  let release;
  const { app, log, surface } = setup(async run => {
    if (run.prompt === 'boom') throw new Error('exploded');
    if (run.prompt === 'long') return { ok: true, text: `# T\n${'word '.repeat(6000)}` };
    return new Promise(r => { release = () => r({ ok: true, text: 'x' }); run.signal.addEventListener('abort', () => r({ ok: false, error: 'aborted', text: 'partial' })); });
  }, { maxConcurrent: 1 });
  const a = await app.harness.submit({ surface: surface(), prompt: 'one' });
  const b = await app.harness.submit({ surface: surface(), prompt: 'two', sessionId: a.s.id });
  assert.equal(app.harness.running.size, 1);
  assert.equal(app.harness.queue.length, 1);
  release();
  assert.equal((await a.done).status, 'done');
  await until(() => app.harness.running.size === 1);
  assert.equal(app.harness.stop(a.s.id), 1);
  assert.equal((await b.done).status, 'stopped');
  const boom = await (await app.harness.submit({ surface: surface(), prompt: 'boom' })).done;
  assert.equal(boom.status, 'failed');
  assert.match(flat(log.at(-1).p), /exploded/);
  await (await app.harness.submit({ surface: surface(), prompt: 'long' })).done;
  assert.ok(log.at(-1).p.files[0].attachment.length > 20000, 'full text attached');
  // a restart turns unfinished work into "interrupted"
  const s = app.sessions.create({ bot: 'opus', sandboxId: 'b22222' });
  s.status = 'running'; s.turns.push({ n: 1, user: 'u', status: 'running' }); app.sessions.save(s);
  assert.equal(new SessionStore(app.sessions.dir).get(s.id).turns[0].status, 'interrupted');
});

test('budget guard asks first', async () => {
  let ran = 0;
  const { app, log, surface } = setup(async () => { ran++; return { ok: true, text: 'x' }; });
  app.harness.budget = async () => ({ d7: 95, h5: 3 });
  const run = await app.harness.submit({ surface: surface(), prompt: 'x' });
  const e = await until(() => log.find(x => buttonId(x.p, /:no$/)));
  assert.equal(ran, 0);
  app.harness.answer(buttonId(e.p, /:no$/).split(':')[2], { value: 'no' });
  assert.equal((await run.done).status, 'stopped');
  assert.equal(ran, 0);
});

test('web AIs on a host directory need consent once; engine switch never resumes', async () => {
  const seen = [];
  const { app, log, surface } = setup(async run => { seen.push(run); return { ok: true, text: 'x', sdkSessionId: run.model.startsWith('wrapi') ? null : 'sdk' }; }, { continueMode: 'resume' });
  const proj = path.join(TMP, 'consent'); fs.mkdirSync(proj, { recursive: true });
  app.harness.hostPaths = { resolve: p => p };
  const answer = async v => { const e = await until(() => { const x = log.findLast(l => l.op === 'post' && buttonId(l.p, /:yes$/)); return x && app.harness.pending.has(buttonId(x.p, /:yes$/).split(':')[2]) && x; }); app.harness.answer(buttonId(e.p, /:yes$/).split(':')[2], { value: v }); };
  const no = await app.harness.submit({ surface: surface(), prompt: 'a', hostPath: proj, overrides: { model: 'wrapi:auto' } });
  await answer('no');
  assert.equal((await no.done).status, 'stopped');
  assert.equal(seen.length, 0);
  const yes = await app.harness.submit({ surface: surface(), prompt: 'b', hostPath: proj, hostAccess: 'read-only', overrides: { model: 'wrapi:auto' } });
  await answer('yes');
  await yes.done;
  assert.equal(yes.s.sandboxId, no.s.sandboxId, 'same directory, same sandbox');
  assert.equal(seen[0].work, proj);
  assert.equal(seen[0].readOnly, true);
  await (await app.harness.submit({ surface: surface(), prompt: 'c', sessionId: yes.s.id, overrides: { model: 'opus' } })).done; // not asked: Claude
  await (await app.harness.submit({ surface: surface(), prompt: 'd', sessionId: yes.s.id })).done;
  assert.deepEqual(seen.map(r => r.resume), [null, null, 'sdk']);
  assert.doesNotMatch((await (async () => { await (await app.harness.submit({ surface: surface(), prompt: 'e', sessionId: yes.s.id, overrides: { model: 'wrapi:auto' } })).done; return seen.at(-1).prompt; })()), /history tool/);
});

test('every panel is a valid Components V2 payload, in both languages', async () => {
  const { app, surface } = setup(async () => ({ ok: true, text: 'x' }));
  app.sandboxes.size = async () => 1234;
  app.budget = async () => ({ d7: 40, h5: 10, reason: 'fine' });
  const bot = app.bot('opus');
  const results = await bot.loader.loadAll();
  assert.deepEqual(results.filter(r => !r.ok), []);
  const { s } = await app.harness.submit({ surface: surface(), prompt: '**weird** `title` <@1> '.repeat(20) });
  for (let i = 0; i < 9; i++) app.sessions.create({ bot: 'opus', sandboxId: s.sandboxId, title: `t${i}` });
  for (const locale of ['en', 'pl']) {
    app.settings.set('locale', locale);
    const ids = ['session:list:0', 'session:list:1', `session:open:${s.id}`, `session:models:${s.id}`, `session:del:${s.id}`, `session:export:${s.id}`, 'sandbox:list:0', `sandbox:open:${s.sandboxId}`, `sandbox:del:${s.sandboxId}`, 'status:refresh',
      ...['agent', 'tools', 'sandbox', 'ui'].map(g => `config:g:${g}:bot`)];
    for (const id of ids) {
      const i = interaction(id);
      await bot.onInteraction(i);
      assert.ok(i.calls[0]?.[1]?.components, `${id}: ${JSON.stringify(i.calls)}`);
    }
    for (const key of Object.keys(SCHEMA)) { const i = interaction('config:key:bot', { values: [key] }); await bot.onInteraction(i); assert.equal(i.calls[0][0], 'reply', key); }
    for (const t of ['start', 'commands', 'sessions', 'sandbox', 'safety', 'host']) { const i = interaction('help:topic', { values: [t] }); await bot.onInteraction(i); assert.equal(i.calls[0][0], 'update'); }
    for (const c of ['help', 'sessions', 'stop', 'sandbox', 'config', 'status']) { const i = interaction(undefined, { commandName: c }); await bot.onInteraction(i); assert.ok(i.calls[0][1].components, `/${c} ${JSON.stringify(i.calls)}`); }
    for (const [id, extra] of [['session:newm'], [`session:cont:${s.id}`], ['sandbox:runm:-'], ['config:e:persona:bot'], ['config:e:netAllow:bot'], [undefined, { commandName: 'new' }], [undefined, { commandName: 'run' }]]) {
      const i = interaction(id, extra);
      await bot.onInteraction(i);
      const [kind, m] = i.calls[0];
      assert.equal(kind, 'showModal', `${id}: ${JSON.stringify(i.calls)}`);
      assert.ok(m.title.length <= 45 && m.components.length <= 5 && m.components.every(c => c.type === 18 && c.label.length <= 45));
    }
  }
  // Discord's limits for command definitions
  for (const c of bot.loader.commandsJSON()) { assert.ok(c.name.length <= 32 && (c.type > 1 ? c.description === undefined : c.description.length <= 100) && (c.options || []).length <= 25); }
});

test('settings: layers, validation, scopes', () => {
  const file = path.join(TMP, 'settings-test.json');
  const config = normalize({ ownerId: OWNER, settings: { effort: 'low' }, bots: { opus: {}, agents: { settings: { model: 'sonnet' } } } });
  const s = new Settings({ file, config });
  assert.equal(s.get('model', { bot: 'agents' }), 'sonnet');
  assert.equal(s.get('effort', { bot: 'opus' }), 'low');
  s.set('model', 'haiku', 'opus');
  s.set('maxConcurrent', '3', 'opus'); // global-only key ignores the bot scope
  assert.equal(s.get('maxConcurrent'), 3);
  assert.equal(s.get('model', { bot: 'opus', overrides: { model: 'opus' } }), 'opus');
  assert.equal(new Settings({ file, config }).get('model', { bot: 'opus' }), 'haiku');
  s.reset('model', 'opus');
  assert.equal(s.source('model', 'opus'), 'default');
  assert.throws(() => s.set('ownerId', 'x'), /unknown setting/);
  assert.throws(() => s.set('maxTurns', '0'), /1\.\.500/);
  assert.throws(() => s.set('model', '--dangerously x'), /invalid format/);
  assert.throws(() => s.set('netAllow', 'localhost'), /invalid item/);
  assert.throws(() => s.set('model', 'opus', 'nobody'), /unknown bot/);
  assert.throws(() => overridesFrom({ netMode: 'open' }), /cannot be set per session/);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});

test('tokens: .env wins, keyring is the fallback, nothing leaks into the environment', () => {
  assert.deepEqual(parseEnv('# c\nA=1\nexport B="x y"\nC=\'q\' \nbad line\nD=v # note'), { A: '1', B: 'x y', C: 'q', D: 'v' });
  const file = path.join(TMP, 'envtest');
  fs.writeFileSync(file, 'DISCORD_TOKEN_OPUS=tok\n', { mode: 0o644 });
  const env = loadEnv(file);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const [bot] = normalize({ ownerId: OWNER }).bots;
  assert.equal(readToken(bot, env, () => { throw new Error('unused'); }), 'tok');
  assert.equal(readToken(bot, {}, () => 'ring'), 'ring');
  assert.equal(process.env.DISCORD_TOKEN_OPUS, undefined);
  assert.ok(!Object.keys(childEnv()).some(k => /TOKEN|DBUS|SOCK|DISPLAY/.test(k)));
});

test('agent helpers: web fetch filter, prompt, handoff budget', () => {
  for (const u of ['http://localhost/x', 'http://127.0.0.1', 'https://192.168.1.1', 'http://[::1]/', 'file:///etc/passwd', 'http://router.lan', 'http://nas/', 'nonsense', 'http://169.254.169.254/']) assert.equal(webFetchAllowed(u), false, u);
  assert.equal(webFetchAllowed('https://example.com/a?b'), true);
  assert.match(systemPrompt({ label: 'Opus', work: '/w', inbox: '/i', netMode: 'ask', locale: 'pl', persona: 'Be brief.' }), /Be brief\.$/);
  const turns = Array.from({ length: 50 }, (_, i) => ({ n: i + 1, user: `q${i + 1} ${'u'.repeat(3000)}`, answer: 'a'.repeat(9000), status: 'done' }));
  const h = handoff({ id: 's22222', turns }, { maxChars: 6000 });
  assert.ok(h.length < 7500, String(h.length));
  assert.match(h, /Turn 50/);
  assert.match(h, /older turn\(s\) are left out/);
});

test('markdown splitting keeps code fences balanced', () => {
  const parts = ui.splitMarkdown(`intro\n\`\`\`js\n${'let x = 1;\n'.repeat(900)}\`\`\`\nend`);
  assert.ok(parts.length > 2);
  for (const p of parts) { assert.ok(p.length <= 3400); assert.equal((p.match(/```/g) || []).length % 2, 0); }
  assert.ok(ui.splitMarkdown('x'.repeat(10000)).every(p => p.length <= 3400));
});
