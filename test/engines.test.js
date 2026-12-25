'use strict';
// Model catalog, host directories and the WRAPI engine (with a fake `wrapi`).
const { TMP, OWNER } = require('./helpers');
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Models, engineOf } = require('../src/models');
const { createHostPaths } = require('../src/hostpath');
const { SandboxManager } = require('../src/sandbox');
const { Settings, coerce } = require('../src/settings');
const { normalize } = require('../src/config');
const { runWrapi, argv } = require('../src/wrapi');
const { systemPrompt } = require('../src/agent');

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(TMP, 'roots-')));
const mk = (...p) => { const d = path.join(ROOT, ...p); fs.mkdirSync(d, { recursive: true }); return d; };

test('models: live list, cache, effort clamping, search', async () => {
  const file = path.join(TMP, 'models.json');
  const m = new Models({
    file,
    claude: async () => [{ id: 'claude-opus-5-6', label: 'Opus 5.6', about: '', engine: 'claude', efforts: ['low', 'medium', 'high', 'max'] }, { id: 'old', label: 'Old', about: '', engine: 'claude', efforts: [] }],
    wrapi: async () => { throw new Error('server down'); },
  });
  await m.refresh();
  assert.deepEqual(m.list('claude').map(x => x.id), ['claude-opus-5-6', 'old']);
  assert.ok(m.list('wrapi').some(x => x.id === 'wrapi:auto'), 'auto is offered even without the server');
  assert.equal(m.effort('claude-opus-5-6', 'xhigh'), 'high');
  assert.equal(m.effort('claude-opus-5-6', 'low'), 'low');
  assert.equal(m.effort('old', 'high'), undefined);
  assert.equal(m.effort('claude-unknown-9', 'high'), 'high', 'an unknown id is passed on as asked');
  assert.equal(m.search('5.6')[0].id, 'claude-opus-5-6');
  assert.equal(new Models({ file, claude: async () => [], wrapi: async () => [] }).claude.length, 2, 'cached on disk');
  for (const [id, e] of [['wrapi:auto:code', 'wrapi'], ['wrapi:chain/council', 'wrapi'], ['opus', 'claude']]) { assert.equal(coerce('model', id), id); assert.equal(engineOf(id), e); }
  for (const id of ['wrapi:', 'wrapi:../x', 'wrapi:chain/', '-x', 'a b', 'wrapi:$(x)']) assert.throws(() => coerce('model', id), /invalid format/, id);
});

test('model menus show every model', () => {
  const { modelSelects, modelOptions } = require('../modules/_lib/pickers');
  const many = (n, id, engine) => Array.from({ length: n }, (_, i) => ({ id: `${id}${i}`, label: `m${i}`, about: '', engine, efforts: [] }));
  const lists = { claude: many(16, 'claude-', 'claude'), wrapi: [...many(6, 'wrapi:auto:', 'wrapi'), ...many(10, 'wrapi:chain/', 'wrapi'), ...many(16, 'wrapi:s', 'wrapi')] };
  const ctx = { bot: 'opus', L: en => en, settings: { get: () => 'claude-0' }, models: { list: e => lists[e], get: id => ({ id, label: id, about: '', efforts: [] }) } };
  const menus = modelSelects(ctx, 'x', 'claude-custom').map(r => r.components[0]);
  const values = menus.flatMap(m => m.options.map(o => o.value));
  assert.equal(values.length, 16 + 32 + 1);
  assert.ok(menus.every(m => m.options.length <= 25));
  assert.equal(menus[0].options.find(o => o.default).value, 'claude-custom', 'an unlisted current model stays visible');
  assert.equal(modelOptions(ctx).length, 25);
});

test('host directories: only owned, visible, unprotected ones', () => {
  const ok = mk('proj');
  const own = mk('group', 'bot');
  mk('group', 'other'); mk('.hidden', 'x');
  fs.symlinkSync('/etc', path.join(ROOT, 'etc-link'));
  fs.symlinkSync(own, path.join(ROOT, 'bot-link'));
  const h = createHostPaths({ roots: [ROOT], blocked: [own] });
  assert.equal(h.resolve(`${ok}/`), ok);
  assert.equal(h.resolve(path.join(ROOT, 'group', 'other')), path.join(ROOT, 'group', 'other'));
  for (const [p, why] of [['proj', /absolute/], [path.join(ROOT, 'nope'), /no such/], ['/etc', /not owned/], [path.join(ROOT, 'etc-link'), /not owned/], [path.join(ROOT, '.hidden', 'x'), /hidden/],
    [own, /own files/], [path.join(ROOT, 'group'), /own files/], [path.join(ROOT, 'bot-link'), /own files/], [`${ok}/../../..`, /outside|not owned/]]) assert.throws(() => h.resolve(p), why, p);
  assert.throws(() => createHostPaths({ roots: ['~'], blocked: [] }).resolve('~'), /home directory/);
  assert.throws(() => createHostPaths({ roots: ['~'], blocked: [] }).resolve('~/.ssh'), /hidden|no such/);
  const names = h.complete(`${ROOT}/`);
  assert.ok(names.includes(ok) && names.includes(`${path.join(ROOT, 'group')}/`), 'a blocked parent is shown as a way through');
  assert.ok(!names.some(n => /hidden|etc-link|bot-link/.test(path.basename(n))), names.join());
  assert.deepEqual(h.complete('/etc/'), []);
});

const usable = fs.existsSync('/usr/bin/bwrap') && spawnSync('/usr/bin/systemd-run', ['--user', '--quiet', '--wait', '--collect', '/usr/bin/true']).status === 0;

test('sandbox on a host directory; WRAPI engine in its slice', { skip: !usable && 'needs bwrap and a systemd user session' }, async t => {
  const runRoot = path.join(process.env.XDG_RUNTIME_DIR, `agentbot-test-e${process.pid}`);
  const settings = new Settings({ file: path.join(TMP, 'eng-settings.json'), config: normalize({ ownerId: OWNER }) });
  const m = new SandboxManager({ root: path.join(TMP, 'eng-sbx'), runRoot, settings });
  const proj = mk('repo');
  fs.mkdirSync(path.join(proj, '.git')); fs.writeFileSync(path.join(proj, '.git', 'config'), 'orig');
  fs.writeFileSync(path.join(proj, '.env'), 'TOKEN=hunter2'); fs.writeFileSync(path.join(proj, '.env.example'), 'TOKEN=');
  fs.mkdirSync(path.join(proj, 'sub')); fs.writeFileSync(path.join(proj, 'sub', 'server.key'), 'hunter2');
  const { id } = m.create({ host: { path: proj, ro: false } });
  t.after(async () => { for (const b of m.list()) await m.remove(b.id); m.close(); fs.rmSync(runRoot, { recursive: true, force: true }); });

  const r = await m.exec(id, { command: 'pwd; echo hi > new.txt; cat .env sub/server.key .env.example; echo x > .git/config; echo x > .git/hooks; rm -rf .git; mv .git g; echo cfg > "$HOME/c"; ls -A' });
  assert.match(r.output, new RegExp(`^${proj}\n`));
  assert.doesNotMatch(r.output, /hunter2/);
  assert.match(r.output, /TOKEN=/);
  assert.equal(fs.readFileSync(path.join(proj, '.git', 'config'), 'utf8'), 'orig');
  assert.equal(fs.readFileSync(path.join(proj, '.env'), 'utf8'), 'TOKEN=hunter2');
  assert.equal(fs.readFileSync(path.join(proj, 'new.txt'), 'utf8'), 'hi\n', 'the real directory is written');
  assert.ok(!fs.existsSync(path.join(proj, '.home')), 'no clutter in the project');
  assert.equal((await m.readFile(id, '.env')).size, 0);

  assert.equal(m.create({ host: { path: proj, ro: true } }).id, id, 'one sandbox per directory');
  assert.match((await m.exec(id, { command: 'echo x > ro.txt' })).output, /Read-only/);
  assert.throws(() => m.create({ host: { path: path.join(proj, 'sub'), ro: false } }), /overlaps/);
  assert.throws(() => m.create({ host: { path: ROOT, ro: false } }), /overlaps/);

  // a fake wrapi that shows its arguments, prompt and cgroup
  const bin = path.join(TMP, 'wrapi');
  fs.writeFileSync(bin, `#!/bin/sh
case "$*" in *mercury*) sleep 30;; *chatgpt*) echo '{"type":"error","text":"all of a, b are cooling down"}'; exit 1;; esac
p=$(cat); cg=$(cut -d/ -f2- /proc/self/cgroup | grep -o "agentbot-${id}.slice")
echo 'not json'
echo '{"type":"action","step":1,"action":{"tool":"read","arg":"a.txt"}}'
echo '{"type":"action","step":1,"depth":1,"action":{"tool":"run","body":"make\\ntest"}}'
echo '{"type":"result","step":1,"ok":false}'
echo '{"type":"result","step":1,"ok":true}'
echo '{"type":"note","step":2,"text":"moving to another site"}'
echo '{"type":"done","step":1,"depth":1,"ok":true,"text":"helper"}'
printf '{"type":"done","step":3,"ok":true,"text":"%s|%s"}\\n' "$p" "$cg"
`, { mode: 0o755 });
  const events = [];
  const base = { id, box: m, work: proj, inbox: m.inbox(id), maxTurns: 9, timeoutMin: 5, locale: 'pl', prompt: 'the task', model: 'wrapi:auto', signal: new AbortController().signal, onEvent: e => events.push(e) };
  const ok = await runWrapi(base, { bin });
  assert.equal(ok.text, `the task|agentbot-${id}.slice`);
  assert.equal(ok.ok, true);
  assert.deepEqual(events.filter(e => e.type === 'tool').map(e => `${e.name}:${e.arg}`), ['read:a.txt', '· run:make test', 'note:moving to another site']);
  assert.deepEqual(events.filter(e => e.type === 'tool_end').map(e => e.error), [true, false, false]);
  const bad = await runWrapi({ ...base, model: 'wrapi:chatgpt' }, { bin });
  assert.equal(bad.ok, false);
  assert.match(bad.error, /cooling down/);
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 300);
  const t0 = Date.now();
  assert.equal((await runWrapi({ ...base, model: 'wrapi:mercury', signal: ac.signal }, { bin })).error, 'aborted');
  assert.ok(Date.now() - t0 < 6000, 'Stop ends the unit');

  await m.remove(id);
  assert.ok(fs.existsSync(path.join(proj, 'new.txt')), 'removing the sandbox keeps the directory');
});

test('wrapi command line and prompts', () => {
  const run = { model: 'wrapi:auto', work: '/w', inbox: '/i', maxTurns: 5, timeoutMin: 7, locale: 'pl' };
  assert.ok(!argv(run, 'wrapi').includes('-driver'), 'auto leaves the choice to WRAPI');
  const a = argv({ ...run, model: 'wrapi:auto:code', readOnly: true, files: true }, 'wrapi');
  assert.equal(a[a.indexOf('-driver') + 1], 'auto:code');
  assert.ok(a.includes('-read-only') && a[a.indexOf('-ro') + 1] === '/i' && a.at(-1) === '-');
  assert.ok(!a.includes('-net'));
  assert.deepEqual(argv({ ...run, model: 'wrapi:chain/council' }, 'wrapi').slice(-3), ['run', 'council', '-']);
  // a guest: commands only through the box, no helpers for strangers
  const box = { runner: () => ['/bin/agentbot', 'guest-exec', 'g22222'] };
  const guest = { write: false, execTimeoutSec: 20, helpers: false };
  const g = argv({ ...run, id: 'g22222', box, guest, readOnly: true, files: true, inbox: '/inbox', maxTurns: 8, timeoutMin: 4 }, 'wrapi');
  const flag = f => g[g.indexOf(f) + 1];
  assert.deepEqual([flag('-runner'), flag('-run-timeout'), flag('-depth'), flag('-steps'), flag('-timeout')], ['/bin/agentbot guest-exec g22222', '20s', '0', '8', '4m']);
  assert.ok(g.includes('-read-only') && !g.includes('-ro') && !g.includes('-net') && g.at(-1) === '-');
  assert.ok(!argv({ ...run, box, guest: { ...guest, helpers: true } }, 'wrapi').includes('-depth'));
  for (const bad of [null, [], ['/a b', 'x']]) assert.throws(() => argv({ ...run, box: { runner: () => bad }, guest }, 'wrapi'), /no usable runner/);
  assert.throws(() => argv({ ...run, model: 'wrapi:x -net' }, 'wrapi'), /bad WRAPI model/);
  const p = host => systemPrompt({ label: 'O', work: '/w', inbox: '/i', netMode: 'ask', locale: 'en', host });
  assert.match(p({ ro: false }), /REAL project[\s\S]*every change takes effect/);
  assert.match(p({ ro: true }), /read-only: read and report/);
  assert.doesNotMatch(p(null), /REAL project/);
});
