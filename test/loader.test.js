'use strict';
const { TMP } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { ModuleLoader } = require('../src/loader');
const { createModule } = require('../src/scaffold');

const dir = path.join(TMP, 'modules');
fs.mkdirSync(dir, { recursive: true });

const modSrc = (v, extra = '') => `
'use strict';
let disposed = 0;
module.exports = {
  name: 'counter',
  description: 'v${v}',
  ops: { version: () => ${v}, disposed: () => disposed },
  events: { tick(x, ctx) { ctx.seen = (ctx.seen || 0) + x; } },
  init(ctx) { ctx.setInterval(() => {}, 1000); ${extra} },
  dispose() { disposed++; globalThis.__counterDisposed = (globalThis.__counterDisposed || 0) + 1; },
};`;

test('loader: load, hot reload, failed reload keeps old version, timers cleared', async () => {
  const logs = [];
  const loader = new ModuleLoader({ dir, log: m => logs.push(m) });
  fs.writeFileSync(path.join(dir, 'counter.js'), modSrc(1));
  fs.writeFileSync(path.join(dir, '_helper.js'), 'module.exports = 1;'); // underscore files are skipped
  const r1 = await loader.loadAll();
  assert.deepEqual(r1.map(r => [r.name, r.ok]), [['counter', true]]);
  assert.equal(await loader.callOp('counter', 'version'), 1);

  const firstTimers = loader.get('counter').timers;
  assert.equal(firstTimers.size, 1);

  // Edit file -> reload picks up new code, old instance disposed, timers cleared.
  fs.writeFileSync(path.join(dir, 'counter.js'), modSrc(2));
  const [r2] = await loader.reload('counter');
  assert.ok(r2.ok && r2.reloaded);
  assert.equal(await loader.callOp('counter', 'version'), 2);
  assert.equal(globalThis.__counterDisposed, 1);
  assert.equal(firstTimers.size, 0, 'old timers cleared on dispose');

  // Syntax error -> reload fails, v2 stays active.
  fs.writeFileSync(path.join(dir, 'counter.js'), 'module.exports = {{{');
  const [r3] = await loader.reload('counter');
  assert.equal(r3.ok, false);
  assert.equal(r3.kept, true);
  assert.equal(await loader.callOp('counter', 'version'), 2);
  assert.match(loader.describe().find(m => m.name === 'counter').error, /Unexpected|SyntaxError|token/i);

  // init() throwing -> rolled back to v2.
  fs.writeFileSync(path.join(dir, 'counter.js'), modSrc(3, "throw new Error('init boom');"));
  const [r4] = await loader.reload('counter');
  assert.equal(r4.ok, false);
  assert.match(r4.error, /init boom/);
  assert.equal(await loader.callOp('counter', 'version'), 2);

  // Events dispatch to the live instance only (no duplicated listeners).
  await loader.dispatch('tick', 5);
  assert.equal(loader.get('counter').ctx.seen, 5);

  // Invalid contract is rejected.
  fs.writeFileSync(path.join(dir, 'bad.js'), "module.exports = { name: 'bad' };");
  const [rb] = await loader.reload('bad');
  assert.equal(rb.ok, false);
  assert.match(rb.error, /none of/);

  // Deleting a file + reload-all unloads it.
  fs.unlinkSync(path.join(dir, 'bad.js'));
  fs.unlinkSync(path.join(dir, 'counter.js'));
  await loader.reload();
  assert.equal(loader.get('counter'), undefined);
});

test('scaffold: new-module template loads and hot-reloads', async t => {
  // Inside the repo so the template's require('discord.js') resolves.
  const sdir = fs.mkdtempSync(path.join(__dirname, '.tmp-scaffold-'));
  t.after(() => fs.rmSync(sdir, { recursive: true, force: true }));
  const file = createModule('probe', sdir);
  assert.throws(() => createModule('probe', sdir), /refusing to overwrite/);
  assert.throws(() => createModule('../evil', sdir), /must match/);
  const loader = new ModuleLoader({ dir: sdir, log: () => {}, makeCtx: name => ({ name, log: () => {} }) });
  const [r] = await loader.loadAll();
  assert.ok(r.ok, r.error);
  assert.deepEqual(loader.commandsJSON().map(c => c.name), ['probe']);
  assert.equal((await loader.callOp('probe', 'hello', { who: 'x' })).version, 1);
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('const VERSION = 1;', 'const VERSION = 2;'));
  await loader.reload('probe');
  assert.equal((await loader.callOp('probe', 'hello', {})).version, 2);
});

test('shipped modules load with valid contracts and no command clashes', async () => {
  const loader = new ModuleLoader({ dir: path.join(__dirname, '..', 'modules'), log: () => {}, makeCtx: name => ({ name, log: () => {} }) });
  const results = await loader.loadAll();
  for (const r of results) assert.ok(r.ok, `${r.name}: ${r.error}`);
  const names = loader.commandsJSON().map(c => c.name);
  assert.equal(new Set(names).size, names.length);
  for (const n of ['reload', 'help', 'docs', 'manage', 'sztab']) assert.ok(names.includes(n), `/${n} registered`);
  assert.ok(!fs.existsSync(path.join(__dirname, '..', 'modules', 'shell.js')), 'shell.js must not exist');
});
