'use strict';
// Sandboxes from Discord: /run executes a snippet right away, /sandbox manages
// files, jobs, network mode and lifetime. Guests: only their own boxes
// (harness.ownBox), no host paths, no say about the network.
const path = require('node:path');
const ui = require('../src/ui');
const { tilde } = require('../src/hostpath');
const { Refusal, publicMessage } = require('../src/policy');
const { author } = require('../src/provenance');

const { text, small, sep, row, button, option, select, card, show, desc, code, plain, clip, fence, ago, bytes } = ui;
const PAGE = 6;
const LANGS = {
  bash: ['sh', f => `bash ${f}`], python: ['py', f => `PYTHONPATH=. python3 ${f}`], node: ['mjs', f => `node ${f}`], go: ['go', f => `go run ${f}`],
  c: ['c', f => `gcc -Wall -o /tmp/a.out ${f} && /tmp/a.out`],
};
const IMAGE = /\.(png|jpe?g|gif|webp)$/i;
const MAX_UPLOAD = 10 << 20;

const runs = new Map(); // key -> { by, guest, id, lang, src, from, output, ctl }; from: whose code, null = unknown
const navs = new Map(); // key -> { by, guest, id, dir, entries }
let seq = 0;
function remember(map, actor, value) {
  const key = `${Date.now().toString(36)}${(seq++).toString(36)}`;
  map.set(key, { ...value, by: actor.id, guest: !actor.owner });
  // Old panels expire, those of guests first.
  while (map.size > 200) map.delete([...map].find(([, v]) => v.guest)?.[0] ?? map.keys().next().value);
  return key;
}
function recall(i, ctx, map, key) {
  const actor = ctx.actor(i);
  const v = map.get(key);
  if (!v || !(actor.owner || v.by === actor.id)) throw new Refusal(ctx.L('This panel is too old. Open it again.', 'Ten panel jest za stary. Otwórz go ponownie.'));
  return v;
}
const own = (i, ctx, id) => ctx.harness.ownBox(ctx.actor(i), id);
const can = (actor, cap) => actor.owner || actor.can(cap);
const colorOf = ctx => ctx.settings.get('accentColor', { bot: ctx.bot });

function codeModal(ctx, id, { lang = 'python', src } = {}) {
  const { L } = ctx;
  return ui.modal(`sandbox:run:${id}`, L('Run in sandbox', 'Uruchom w sandboxie'),
    ui.field(L('Language', 'Język'), ui.pick('lang', Object.keys(LANGS).map(l => option(l, l, undefined, { default: l === lang })), { required: true })),
    ui.field(L('Code', 'Kod'), ui.input('src', { long: true, value: src }), id === '-' ? 'sandbox scratch' : `sandbox ${id}`));
}

function resultCard(ctx, actor, key, r, state) {
  const { L } = ctx;
  const head = state ? L('Running…', 'Działa…') : r.res.aborted ? L('Stopped', 'Zatrzymano') : r.res.timedOut ? 'Timeout' : r.res.code === 0 ? 'OK' : `exit ${r.res.code}`;
  const out = r.res?.output.trimEnd() ?? '';
  const long = out.length > 2400;
  const name = 'output.txt';
  return card([
    text(`### ${head}`),
    small(`${r.lang} · sandbox ${code(r.id)}${r.res ? ` · ${(r.res.ms / 1000).toFixed(2)}s` : ''}`),
    text(fence(clip(r.src, 900), r.lang)),
    !state && text(fence(long ? `${out.slice(0, 800)}\n[...]\n${out.slice(-1500)}` : out || L('(no output)', '(brak wyjścia)'))),
    !state && long && ui.file(name),
    state ? row(button(L('Stop', 'Zatrzymaj'), `sandbox:kill:${key}`, 'danger'))
      : row(button(L('Run again', 'Jeszcze raz'), `sandbox:again:${key}`, 'primary'), button(L('Edit', 'Edytuj'), `sandbox:edit:${key}`), can(actor, 'sandbox.write') && button(L('Files', 'Pliki'), `sandbox:files:${r.id}`), button(L('Ask the agent', 'Zapytaj agenta'), `sandbox:ask:${key}`)),
  ], { color: !state && r.res.code !== 0 ? ctx.settings.get('dangerColor', { bot: ctx.bot }) : colorOf(ctx), files: !state && long ? [{ name, attachment: Buffer.from(out) }] : undefined });
}

// In a guest's box only /tmp is sure to be writable, and it is new for every
// command, so the source travels inside the command itself.
const inline = (cmd, ext, src) => { const f = `/tmp/main.${ext}`; return `echo ${Buffer.from(src).toString('base64')} | base64 -d > ${f} && ${cmd(f)}`; };

// foreign: not written by the owner. Then even their own click runs it in a guest box.
async function runCode(i, ctx, { id, lang, src, foreign = false, from }) {
  const { harness, sandboxes } = ctx;
  const actor = ctx.actor(i);
  if (from === undefined) from = author(actor);
  if (!Object.hasOwn(LANGS, lang)) throw new Error('unknown language');
  if (!actor.owner && src.length > actor.limits.promptChars) throw new Refusal(`${ctx.L('Too long. Your limit', 'Za długie. Twój limit')}: ${actor.limits.promptChars}`);
  harness.room(actor, true);
  const box = id !== '-' ? own(i, ctx, id) : actor.owner && !foreign ? sandboxes.scratch() : await harness.guestBox(actor, 'scratch', { reuse: true });
  const r = { id: box.id, lang, src, from, ctl: new AbortController() };
  const key = remember(runs, actor, r);
  const kept = runs.get(key);
  await i.reply(resultCard(ctx, actor, key, r, true));
  const [ext, cmd] = LANGS[lang];
  try {
    let command;
    if (box.owner) command = inline(cmd, ext, src);
    else {
      const file = path.join(sandboxes.home(box.id), '.run', `main.${ext}`); // not among the project's files
      await sandboxes.writeFile(box.id, file, src);
      command = cmd(file);
    }
    r.res = await harness.exec(actor, box.id, { command, signal: r.ctl.signal });
  } catch (e) {
    ctx.log(`/run in ${box.id}: ${e.message}`);
    r.res = { code: 1, output: publicMessage(e, actor, ctx.L), ms: 0 };
  }
  kept.res = r.res;
  // The interaction token lives 15 minutes; the message itself is ours.
  const msg = await i.fetchReply().catch(() => null);
  const payload = resultCard(ctx, actor, key, r, false);
  await i.editReply(payload).catch(async () => (await ctx.surface(i.channelId, actor)).edit(msg.id, payload));
}

async function panel(i, ctx, id) {
  const { L } = ctx;
  const actor = ctx.actor(i);
  const b = own(i, ctx, id);
  const hosted = !b.owner; // the owner's kind: on this machine, with ports and network modes
  const [size, jobs] = [await ctx.sandboxes.size(id), await ctx.sandboxes.jobs(id)];
  const live = hosted ? ctx.sandboxes.live?.get(id) : null;
  const running = hosted ? !!live?.pid : !!ctx.sandboxes.list({ owner: b.owner }).find(x => x.id === id)?.running;
  const mode = hosted && ctx.sandboxes.netMode(id);
  const net = (live?.netLog || []).slice(-5).map(e => `${e.ok ? '✓' : '✕'} ${e.host}${e.ok ? '' : ` (${e.why})`}`).join('\n');
  return card([
    text(`### ${plain(b.name) || 'Sandbox'}`),
    b.host && text(`**${L('Host directory', 'Katalog na hoście')}** ${code(tilde(b.host.path), 200)}${b.host.ro ? ` · ${L('read-only', 'tylko odczyt')}` : ''}`),
    small(`${code(id)} · ${running ? L('running', 'działa') : L('stopped', 'zatrzymany')} ${b.host ? '' : ` · ${bytes(size)}`} · ${ago(b.lastUsedAt)}${hosted && !b.host ? `\n${code(ctx.sandboxes.work(id), 180)}` : ''}${actor.owner && !hosted ? `\n${L('Guest', 'Gość')} ${code(b.owner)}` : ''}`),
    jobs.length > 0 && text(jobs.slice(-6).map(j => `${j.active ? '▸' : '·'} **${j.name}** ${code(j.command, 80)}${j.port && hosted ? ` → http://127.0.0.1:${j.port}` : ''}`).join('\n')),
    net && text(fence(clip(net, 600))),
    sep(),
    hosted && select(`sandbox:net:${id}`, L('Network', 'Sieć'), [
      option(L('Network: off', 'Sieć: wyłączona'), 'off', undefined, { default: mode === 'off' }),
      option(L('Network: ask for new domains', 'Sieć: pytaj o nowe domeny'), 'ask', undefined, { default: mode === 'ask' }),
      option(L('Network: any public host', 'Sieć: każdy publiczny host'), 'open', undefined, { default: mode === 'open' }),
    ]),
    jobs.length > 0 && can(actor, 'jobs') && select(`sandbox:job:${id}`, L('Job log…', 'Log zadania…'), jobs.slice(-25).map(j => option(j.name, j.name, j.command))),
    row(can(actor, 'run') && button(L('Run code', 'Uruchom kod'), `sandbox:runm:${id}`, 'primary'), button(L('Files', 'Pliki'), `sandbox:files:${id}`), button(L('New session here', 'Nowa sesja tutaj'), `sandbox:sess:${id}`),
      button(L('Stop', 'Zatrzymaj'), `sandbox:stop:${id}`, 'secondary', { disabled: !running }), button(L('Delete', 'Usuń'), `sandbox:del:${id}`, 'danger')),
    row(button(L('All sandboxes', 'Wszystkie sandboxy'), 'sandbox:list:0')),
    hosted && small(`${L('On the host', 'Na hoście')}: ${code(`agentbot sbx shell ${id}`)}`),
  ], { color: colorOf(ctx) });
}

// The owner sees everything, their own first.
const visible = (ctx, actor) => (actor.owner ? ctx.sandboxes.list().sort((a, b) => !!a.owner - !!b.owner) : ctx.sandboxes.list({ owner: actor.id }));

function list(ctx, actor, page = 0) {
  const { L } = ctx;
  const all = visible(ctx, actor);
  const pages = Math.max(1, Math.ceil(all.length / PAGE));
  page = Math.min(Math.max(page, 0), pages - 1);
  return card([
    text(`### ${L('Sandboxes', 'Sandboxy')} · ${all.length}`),
    ...all.slice(page * PAGE, page * PAGE + PAGE).map(b => ui.section(`**${clip(plain(b.name), 80) || b.id}**\n-# ${code(b.id)} · ${b.running ? L('running', 'działa') : L('stopped', 'zatrzymany')} · ${ago(b.lastUsedAt)}${actor.owner && b.owner ? ` · ${L('guest', 'gość')} ${code(b.owner)}` : ''}`, button(L('Open', 'Otwórz'), `sandbox:open:${b.id}`))),
    !all.length && text(L('None yet. /run creates one.', 'Jeszcze żadnego. /run utworzy pierwszy.')),
    sep(),
    row(button(L('New', 'Nowy'), 'sandbox:new', 'primary'), button('‹', `sandbox:list:${page - 1}`, 'secondary', { disabled: page === 0 }), button('›', `sandbox:list:${page + 1}:n`, 'secondary', { disabled: page >= pages - 1 })),
  ], { color: colorOf(ctx) });
}

async function browse(i, ctx, id, dir) {
  own(i, ctx, id);
  const { L } = ctx;
  const entries = (await ctx.sandboxes.listDir(id, dir)).slice(0, 25);
  const key = remember(navs, ctx.actor(i), { id, dir, entries });
  return card([
    text(`### ${L('Files', 'Pliki')} · ${code(dir === '.' ? '/' : dir, 120)}`),
    entries.length ? text(fence(entries.map(e => `${e.dir ? 'd' : '-'} ${(e.dir ? '' : bytes(e.size)).padStart(9)}  ${clip(e.name, 60)}`).join('\n'))) : text(L('Empty.', 'Pusto.')),
    entries.length > 0 && select(`sandbox:pick:${key}`, L('Open…', 'Otwórz…'), entries.map((e, n) => option(`${e.dir ? '▸ ' : ''}${e.name}`, n, e.dir ? undefined : bytes(e.size)))),
    row(dir !== '.' && button(L('Up', 'W górę'), `sandbox:up:${key}`), button('Sandbox', `sandbox:open:${id}`)),
  ], { color: colorOf(ctx) });
}

async function fileCard(i, ctx, id, file) {
  const hosted = !own(i, ctx, id).owner;
  const f = await ctx.sandboxes.readFile(id, file, { max: MAX_UPLOAD });
  if (f.truncated && !hosted) throw new Refusal(ctx.L('Larger than 10 MB.', 'Większy niż 10 MB.'));
  if (f.truncated) throw new Error(ctx.L(`Larger than 10 MB. On the host: ${path.join(ctx.sandboxes.work(id), file)}`, `Większy niż 10 MB. Na hoście: ${path.join(ctx.sandboxes.work(id), file)}`));
  const name = path.basename(file).replace(/[^\w.-]/g, '_') || 'file';
  const isText = !IMAGE.test(name) && !f.data.subarray(0, 8000).includes(0);
  return card([
    text(`### ${code(file, 150)}`), small(bytes(f.size)),
    IMAGE.test(name) ? ui.gallery(`attachment://${name}`) : null,
    isText && text(fence(clip(f.data.toString('utf8'), 2800), path.extname(name).slice(1).replace(/\W/g, ''))),
    !IMAGE.test(name) && f.size > 0 && ui.file(name),
  ], { color: colorOf(ctx), files: f.size > 0 ? [{ name, attachment: f.data }] : undefined });
}

const actions = {
  async list(i, ctx, page) { await show(i, list(ctx, ctx.actor(i), Number(page) || 0)); },
  async open(i, ctx, id) { await show(i, await panel(i, ctx, id)); },
  async new(i, ctx) { await show(i, await panel(i, ctx, (await create(ctx, ctx.actor(i))).id)); },
  async runm(i, ctx, id) { if (id !== '-') own(i, ctx, id); await i.showModal(codeModal(ctx, id)); },
  async run(i, ctx, id) { await runCode(i, ctx, { id, lang: i.fields.getStringSelectValues('lang')[0], src: i.fields.getTextInputValue('src') }); },
  async again(i, ctx, key) { const { id, lang, src, from } = recall(i, ctx, runs, key); await runCode(i, ctx, { id, lang, src, from }); },
  async edit(i, ctx, key) { const r = recall(i, ctx, runs, key); await i.showModal(codeModal(ctx, r.id, r)); },
  async kill(i, ctx, key) { recall(i, ctx, runs, key).ctl.abort(); await i.deferUpdate(); },
  async sess(i, ctx, id) {
    own(i, ctx, id);
    await i.showModal(ui.modal(`sandbox:sessgo:${id}`, ctx.L('New session', 'Nowa sesja'), ui.field(ctx.L('What should be done?', 'Co zrobić?'), ui.input('prompt', { long: true }), `sandbox ${id}`)));
  },
  async sessgo(i, ctx, id) { await startSession(i, ctx, id, i.fields.getTextInputValue('prompt')); },
  async ask(i, ctx, key) {
    recall(i, ctx, runs, key);
    await i.showModal(ui.modal(`sandbox:askgo:${key}`, ctx.L('Ask about this run', 'Zapytaj o ten przebieg'), ui.field(ctx.L('Question', 'Pytanie'), ui.input('prompt', { long: true, value: ctx.L('Explain the result and fix the problem if there is one.', 'Wyjaśnij wynik i napraw problem, jeśli jakiś jest.') }))));
  },
  async askgo(i, ctx, key) {
    const r = recall(i, ctx, runs, key);
    await startSession(i, ctx, r.id, i.fields.getTextInputValue('prompt'), `This ${r.lang} code was run:\n${fence(r.src, r.lang)}\nexit code ${r.res?.code}, output:\n${fence(clip(r.res?.output || '', 1500))}`, r.from);
  },
  async files(i, ctx, id) { await show(i, await browse(i, ctx, id, '.')); },
  async up(i, ctx, key) { const n = recall(i, ctx, navs, key); await show(i, await browse(i, ctx, n.id, path.dirname(n.dir))); },
  async pick(i, ctx, key) {
    const n = recall(i, ctx, navs, key);
    const e = n.entries[Number(i.values[0])];
    const p = path.join(n.dir, e.name);
    if (e.dir) return show(i, await browse(i, ctx, n.id, p));
    return i.reply({ ...(await fileCard(i, ctx, n.id, p)), flags: ui.V2 | ui.EPHEMERAL });
  },
  async net(i, ctx, id) {
    if (!['off', 'ask', 'open'].includes(i.values[0])) throw new Error('bad mode');
    if (own(i, ctx, id).owner) throw new Error('the network of a guest\'s box follows their rights');
    ctx.sandboxes.patch(id, { netMode: i.values[0] });
    await show(i, await panel(i, ctx, id));
  },
  async job(i, ctx, id) {
    const name = i.values[0];
    own(i, ctx, id);
    const log = await ctx.sandboxes.jobLogs(id, name, 60);
    await i.reply(card([text(`### ${code(name)}`), text(fence(log.slice(-3000) || '(…)')), row(button(ctx.L('Stop job', 'Zatrzymaj zadanie'), `sandbox:jobstop:${id}:${name}`, 'danger'))], { color: colorOf(ctx), ephemeral: true }));
  },
  async jobstop(i, ctx, id, name) { own(i, ctx, id); await ctx.sandboxes.stopJob(id, name); await show(i, await panel(i, ctx, id)); },
  async stop(i, ctx, id) { own(i, ctx, id); await i.deferUpdate(); await ctx.sandboxes.stop(id); await i.editReply({ ...(await panel(i, ctx, id)), flags: ui.V2 }); },
  async del(i, ctx, id) {
    const { L } = ctx;
    const b = own(i, ctx, id);
    const used = ctx.sessions.list({ limit: Infinity }).filter(s => s.sandboxId === id).length;
    await show(i, card([
      text(b.host ? `### ${L('Delete this sandbox?', 'Usunąć ten sandbox?')}\n${L('The files stay', 'Pliki zostają')}: ${code(tilde(b.host.path), 200)}`
        : `### ${L('Delete this sandbox and all its files?', 'Usunąć ten sandbox i wszystkie jego pliki?')}\n${plain(b.name)} ${code(id)} · ${bytes(await ctx.sandboxes.size(id))}`),
      used > 0 && small(L(`${used} session(s) use it; they will continue in an empty one.`, `Korzysta z niego ${used} sesji; będą kontynuowane w pustym.`)),
      row(button(L('Delete', 'Usuń'), `sandbox:delok:${id}`, 'danger'), button(L('Cancel', 'Anuluj'), `sandbox:open:${id}`)),
    ], { color: ctx.settings.get('dangerColor', { bot: ctx.bot }) }));
  },
  async delok(i, ctx, id) {
    own(i, ctx, id);
    if ([...ctx.harness.running.values()].some(r => r.s.sandboxId === id)) throw new Refusal(ctx.L('A session is working in it. Stop it first.', 'Pracuje w nim sesja. Najpierw ją zatrzymaj.'));
    await i.deferUpdate();
    await ctx.sandboxes.remove(id);
    await i.editReply({ ...list(ctx, ctx.actor(i)), flags: ui.V2 });
  },
};

// A box asked for by hand is a new one or none: no silent reuse as for sessions.
function create(ctx, actor) {
  if (actor.owner) return ctx.sandboxes.create({ bot: ctx.bot });
  if (visible(ctx, actor).length >= actor.limits.boxes) throw new Refusal(`${ctx.L('Delete one first. Your limit', 'Najpierw usuń któryś. Twój limit')}: ${actor.limits.boxes}`);
  return ctx.harness.guestBox(actor, '');
}

async function startSession(i, ctx, id, prompt, quoted, from) {
  const actor = ctx.actor(i);
  ctx.harness.vet(actor, { sandboxId: id, prompt });
  ctx.harness.room(actor);
  await i.reply(card([small(`${ctx.L('New session', 'Nowa sesja')} · sandbox ${code(id)}`), text(clip(actor.owner ? prompt : plain(prompt), 3500))], { color: ctx.settings.get('mutedColor', { bot: ctx.bot }) }));
  const msg = await i.fetchReply();
  await ctx.harness.submit({ actor, surface: await ctx.surface(i.channelId, actor), prompt, quoted: quoted && { text: quoted, from }, sandboxId: id, replyTo: msg.id });
}

const all = (cap, ...names) => Object.fromEntries(names.map(n => [n, cap]));

module.exports = {
  runCode, // for the message menu in modules/tools.js
  name: 'sandbox',
  description: 'Isolated sandboxes: run code, browse files, manage jobs and network',
  access: {
    commands: { run: 'run', sandbox: 'sandbox.write' },
    components: { // net: owner only
      ...all('run', 'runm', 'run', 'again', 'edit', 'kill'), ...all('chat', 'sess', 'sessgo', 'ask', 'askgo'), ...all('jobs', 'job', 'jobstop'),
      ...all('sandbox.write', 'list', 'open', 'new', 'files', 'up', 'pick', 'stop', 'del', 'delok'),
    },
  },
  commands: [
    {
      name: 'run', ...desc('Run code in a sandbox (empty opens an editor)', 'Uruchom kod w sandboxie (puste otwiera edytor)'),
      options: [
        { type: 3, name: 'code', ...desc('Code or shell command', 'Kod lub komenda powłoki'), max_length: 4000 },
        { type: 3, name: 'lang', ...desc('Language (default: bash)', 'Język (domyślnie: bash)'), choices: Object.keys(LANGS).map(v => ({ name: v, value: v })) },
        { type: 3, name: 'sandbox', ...desc('Which sandbox (default: scratch)', 'Który sandbox (domyślnie: scratch)'), autocomplete: true },
      ],
    },
    { name: 'sandbox', ...desc('Manage sandboxes', 'Zarządzaj sandboxami'), options: [{ type: 3, name: 'id', ...desc('Open this one', 'Otwórz ten'), autocomplete: true }] },
  ],

  async execute(i, ctx) {
    const o = i.options;
    if (i.commandName === 'sandbox') return show(i, o.getString('id') ? await panel(i, ctx, o.getString('id')) : list(ctx, ctx.actor(i)));
    const id = o.getString('sandbox') || '-';
    const src = o.getString('code');
    if (id !== '-') own(i, ctx, id);
    if (!src) return i.showModal(codeModal(ctx, id, { lang: o.getString('lang') || undefined }));
    return runCode(i, ctx, { id, lang: o.getString('lang') || 'bash', src });
  },

  async autocomplete(i, ctx) {
    const q = i.options.getFocused().toLowerCase();
    await i.respond(visible(ctx, ctx.actor(i)).filter(b => `${b.id} ${b.name}`.toLowerCase().includes(q)).slice(0, 25).map(b => ({ name: clip(`${b.id} · ${b.name || '-'}`, 100), value: b.id })));
  },

  async components(i, ctx) {
    const [, action, ...args] = i.customId.split(':');
    if (!Object.hasOwn(actions, action)) throw new Error('unknown action');
    await actions[action](i, ctx, ...args);
  },
};
