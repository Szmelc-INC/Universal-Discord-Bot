'use strict';
// An App without Discord, models and containers: fake surfaces that check every
// payload, fake messages and interactions.
const { TMP, OWNER, GUILD } = require('./helpers');
const assert = require('node:assert/strict');
const path = require('node:path');
const { normalize } = require('../src/config');
const { App } = require('../src/app');
const { makeBoxes } = require('./fakes');
const ui = require('../src/ui');

const ME = '1583437937490661438';
const until = async (fn, ms = 3000) => { const end = Date.now() + ms; for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error(`timeout: ${fn}`); await new Promise(r => setTimeout(r, 5)); } };

// Discord's documented limits, checked on every payload the tests produce.
function check(payload) {
  if (payload.content) { assert.ok(payload.content.length <= 2000 && !payload.components); return payload; }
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
  process.env.AGENTBOT_STATE = path.join(TMP, `state-${process.pid}-${++dir}`);
  const config = normalize({ ownerId: OWNER, allowedGuilds: [GUILD], bots: { opus: { label: 'Opus' }, agents: { settings: { model: 'sonnet' } } }, settings: { liveEditMs: 1000, ...settings } });
  const app = new App({
    config,
    sandboxes: a => makeBoxes({ root: path.join(process.env.AGENTBOT_STATE, 'sandboxes'), runRoot: path.join(TMP, `run-${dir}`, 'sbx'), settings: a.settings }),
    tokens: { opus: 'x', agents: 'y' }, agent, socketPath: path.join(TMP, `run-${dir}`, 's.sock'),
  });
  app.models.refresh = async () => {};
  const site = (id, login = false) => ({ id: `wrapi:${id}`, label: id, about: '', engine: 'wrapi', efforts: [], status: 'ok', login });
  app.models.sites = ['chain/council', 'chain/translate', 'chain/build', 'chain/watch', 'chain/my-own', 'mercury', 'chatgpt'].map(id => site(id)).concat(site('private', true));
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
  return { app, log, surface, newId, owner: app.cli('opus') };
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

module.exports = { ME, until, check, flat, buttonId, setup, message, interaction };
