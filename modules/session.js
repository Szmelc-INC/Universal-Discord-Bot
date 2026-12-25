'use strict';
// Sessions: a plain DM starts one, a reply continues it. /new, /sessions, /stop
// and every button on session cards. Guests see and touch only their own; the
// harness decides whose a session is (own) and what a request may ask for (vet).
const ui = require('../src/ui');
const { overridesFrom } = require('../src/app');
const { Refusal, publicMessage } = require('../src/policy');
const { SCHEMA } = require('../src/settings');
const { tilde } = require('../src/hostpath');
const { engineOf } = require('../src/models');
const { modelSelects, modelOptions, suggestModels, suggestPaths, choosable } = require('./_lib/pickers');

const { text, small, sep, row, button, option, select, card, show, desc, code, plain, clip, ago } = ui;
const PAGE = 6;
const choices = list => list.map(v => ({ name: v, value: v }));
const EFFORTS = SCHEMA.effort.choices;

const colorOf = ctx => ctx.settings.get('accentColor', { bot: ctx.bot });
const fromDiscord = list => [...(list?.values?.() ?? [])].map(a => ({ name: a.name, url: a.url, size: a.size }));

const mine = (i, ctx, id) => ctx.harness.own(ctx.actor(i), String(id));
const can = (actor, cap) => actor.owner || actor.can(cap);
const picksModel = a => ['models.pick', 'models.crew', 'models.claude'].some(c => can(a, c));

function promptModal(ctx, actor, { id, title, full, sandbox }) {
  const { L } = ctx;
  const g = k => ctx.settings.get(k, { bot: ctx.bot });
  const models = full && picksModel(actor) ? modelOptions(ctx, choosable(ctx, actor)) : [];
  return ui.modal(id, title,
    ui.field(L('What should be done?', 'Co zrobić?'), ui.input('prompt', { long: true, max: Math.min(4000, actor.owner ? 4000 : actor.limits.promptChars) })),
    models.length > 0 && ui.field('Model', ui.pick('model', models, { placeholder: ctx.models.get(g(actor.owner ? 'model' : 'guestModel')).label })),
    full && can(actor, 'models.claude') && ui.field('Effort', ui.pick('effort', EFFORTS.map(m => option(m, m)), { placeholder: g('effort') })),
    full && !sandbox && actor.owner && ui.field(L('Host directory (optional)', 'Katalog na hoście (opcjonalnie)'), ui.input('path', { required: false, placeholder: '~/Projects-5/…', value: g('hostPath') || undefined, max: 500 })),
    can(actor, 'files') && ui.field(L('Files', 'Pliki'), ui.upload('files'), sandbox ? `sandbox ${sandbox}` : undefined));
}

// Shows what was asked (modals and slash options are otherwise invisible in the
// channel), then starts the run as a reply to that.
async function begin(i, ctx, { title, prompt, ...rest }) {
  const actor = ctx.actor(i);
  ctx.harness.vet(actor, { ...rest, prompt });
  ctx.harness.room(actor); // a refusal should not leave a card behind
  await i.reply(card([small(title), text(clip(actor.owner ? prompt : plain(prompt), 3500))], { color: ctx.settings.get('mutedColor', { bot: ctx.bot }) }));
  const msg = await i.fetchReply();
  return ctx.harness.submit({ actor, surface: await ctx.surface(i.channelId, actor), prompt, replyTo: msg.id, ...rest });
}

function panel(ctx, actor, s) {
  const { L } = ctx;
  const guests = ctx.harness.isGuest(s);
  const val = k => s.overrides[k] ?? ctx.settings.get(k === 'model' && guests ? 'guestModel' : k, { bot: s.bot });
  const last = s.turns.at(-1);
  const cost = s.turns.reduce((a, t) => a + (t.usage ? t.usage.in + t.usage.write + t.usage.out : 0), 0);
  const model = ctx.models.get(val('model'));
  const claude = engineOf(model.id) === 'claude';
  const host = actor.owner && !guests && ctx.sandboxes.has(s.sandboxId) && ctx.sandboxes.host(s.sandboxId);
  const pick = (key, list, label) => select(`session:opt:${s.id}:${key}`, `${label}: ${val(key)}`, list.map(v => option(v, v, undefined, { default: v === val(key) })));
  const about = `**Model** ${plain(model.label)}\n-# ${code(model.id)}`;
  const by = guests && s.turns.find(t => t.from?.id === s.ownerId)?.from;
  return card([
    text(`### ${clip(plain(s.title), 200)}`),
    small(`${code(s.id)} · ${s.bot} · ${s.status} · ${s.turns.length} ${L('turns', 'tur')} · ${ui.tokens(cost)} tok · ${ago(s.updatedAt)}\nsandbox ${code(s.sandboxId)}${host ? ` · ${code(tilde(host.path), 120)}${host.ro ? ` (${L('read-only', 'tylko odczyt')})` : ''}` : ''}${actor.owner && by ? `\n${L('Guest', 'Gość')}: ${plain(by.name)} ${code(by.id)}` : ''}`),
    last && text(ui.fence(clip(last.log?.slice(-8).join('\n') || L('no tool calls', 'bez narzędzi'), 900))),
    sep(),
    picksModel(actor) ? ui.section(about, button(L('Change', 'Zmień'), `session:models:${s.id}`)) : text(about),
    claude && model.efforts.length > 0 && can(actor, 'models.claude') && pick('effort', model.efforts, L('Effort', 'Wysiłek')),
    claude && !guests && pick('continueMode', SCHEMA.continueMode.choices, L('On reply', 'Przy odpowiedzi')),
    row(button(L('Continue', 'Kontynuuj'), `session:cont:${s.id}`, 'primary'), button(L('Stop', 'Zatrzymaj'), `session:stop:${s.id}`, 'secondary', { disabled: !['running', 'queued'].includes(s.status) }),
      can(actor, 'sandbox.write') && button('Sandbox', `sandbox:open:${s.sandboxId}`), button(L('Export', 'Eksport'), `session:export:${s.id}`), button(L('Delete', 'Usuń'), `session:del:${s.id}`, 'danger')),
    row(button(L('All sessions', 'Wszystkie sesje'), 'session:list:0'),
      guests && button(s.shared ? L('Stop sharing', 'Przestań udostępniać') : L('Share', 'Udostępnij'), `session:share:${s.id}:${s.shared ? 0 : 1}`)),
    guests && s.shared && small(L('Shared: others with that right can continue it by replying, and see its sandbox.', 'Udostępniona: osoby z tym uprawnieniem mogą ją kontynuować odpowiedzią i widzą jej sandbox.')),
    actor.owner && s.sdkSessionId && small(`${L('On the host', 'Na hoście')}: ${code(`agentbot session ${s.id}`)}`),
  ], { color: colorOf(ctx) });
}

// kind: 'list' = one's own sessions, 'guests' = everybody else's (owner only).
function list(ctx, actor, page = 0, kind = 'list') {
  const { L } = ctx;
  const own = s => (actor.owner ? !ctx.harness.isGuest(s) : s.ownerId === actor.id);
  const all = ctx.sessions.list({ bot: ctx.bot, limit: Infinity, filter: kind === 'guests' && actor.owner ? s => !own(s) : own });
  const others = actor.owner ? ctx.sessions.list({ bot: ctx.bot, limit: Infinity, filter: s => ctx.harness.isGuest(s) }).length : 0;
  const pages = Math.max(1, Math.ceil(all.length / PAGE));
  page = Math.min(Math.max(page, 0), pages - 1);
  return card([
    text(`### ${kind === 'guests' ? L('Sessions of guests', 'Sesje gości') : L('Sessions', 'Sesje')} · ${all.length}`),
    ...all.slice(page * PAGE, page * PAGE + PAGE).map(s => ui.section(`**${clip(plain(s.title), 80) || s.id}**\n-# ${code(s.id)} · ${s.status} · ${s.turns.length} ${L('turns', 'tur')} · ${ago(s.updatedAt)}`, button(L('Open', 'Otwórz'), `session:open:${s.id}`))),
    !all.length && text(L('Nothing yet. Send me a message.', 'Jeszcze nic. Napisz do mnie.')),
    sep(),
    row(button(L('New', 'Nowa'), 'session:newm', 'primary'), button('‹', `session:${kind}:${page - 1}`, 'secondary', { disabled: page === 0 }), button('›', `session:${kind}:${page + 1}:n`, 'secondary', { disabled: page >= pages - 1 }),
      kind === 'guests' ? button(L('My sessions', 'Moje sesje'), 'session:list:0:o') : others > 0 && button(`${L('Guests', 'Goście')} · ${others}`, 'session:guests:0:o')),
  ], { color: colorOf(ctx) });
}

// Text of a message that may be made of plain content, embeds or components.
function textOf(m) {
  const walk = c => [c.content, ...(c.components || []).map(walk)].filter(Boolean).join('\n');
  const preview = m.author && !m.author.bot ? '[preview of a link, not written by the author] ' : ''; // people cannot send embeds
  const parts = [m.content, ...(m.embeds || []).map(e => [e.title, e.description].filter(Boolean).join('\n')).filter(Boolean).map(t => preview + t), ...(m.components || []).map(c => walk(c.toJSON ? c.toJSON() : c))];
  return parts.filter(Boolean).join('\n').trim();
}

const uploaded = (i, ctx) => (can(ctx.actor(i), 'files') ? fromDiscord(i.fields.getUploadedFiles('files')) : []);

const actions = {
  async newm(i, ctx) { await i.showModal(promptModal(ctx, ctx.actor(i), { id: 'session:new:-', title: ctx.L('New session', 'Nowa sesja'), full: true })); },

  async new(i, ctx, box) {
    const { owner } = ctx.actor(i);
    // Guests' forms lack some fields; asking for those would throw.
    const one = k => { try { return i.fields.getStringSelectValues(k)?.[0]; } catch (e) { if (owner) throw e; return undefined; } };
    await begin(i, ctx, {
      title: ctx.L('New session', 'Nowa sesja'), prompt: i.fields.getTextInputValue('prompt'), files: uploaded(i, ctx),
      overrides: overridesFrom({ model: one('model'), effort: one('effort') }), ...(box !== '-' ? { sandboxId: box } : owner && { hostPath: i.fields.getTextInputValue('path').trim() || '-' }),
    });
  },

  async cont(i, ctx, id) {
    const s = mine(i, ctx, id);
    await i.showModal(promptModal(ctx, ctx.actor(i), { id: `session:reply:${id}`, title: clip(s.title, 45) || id, sandbox: s.sandboxId }));
  },

  async reply(i, ctx, id) {
    mine(i, ctx, id);
    await begin(i, ctx, { title: `${ctx.L('Continue', 'Kontynuacja')} ${code(id)}`, prompt: i.fields.getTextInputValue('prompt'), files: uploaded(i, ctx), sessionId: id });
  },

  async stop(i, ctx, id) { ctx.harness.stop(ctx.actor(i), String(id)); await i.deferUpdate(); },

  async retry(i, ctx, id) {
    mine(i, ctx, id);
    const actor = ctx.actor(i);
    await i.deferUpdate();
    await ctx.harness.retry(actor, id, await ctx.surface(i.channelId, actor), i.message.id);
  },

  // A failed WRAPI run, repeated by a Claude model (for this session from now on).
  async retryas(i, ctx, id, model) {
    const s = mine(i, ctx, id);
    choose(i, ctx, s, { model });
    await actions.retry(i, ctx, id);
  },

  async models(i, ctx, id) {
    const s = mine(i, ctx, id);
    const cur = s.overrides.model ?? ctx.settings.get(ctx.harness.isGuest(s) ? 'guestModel' : 'model', { bot: s.bot });
    await show(i, card([
      text(`### Model\n${plain(ctx.models.get(cur).label)} ${code(cur)}`), ...modelSelects(ctx, `session:opt:${id}:model`, cur, choosable(ctx, ctx.actor(i))),
      row(button(ctx.L('Back', 'Wróć'), `session:open:${id}`)),
    ], { color: colorOf(ctx) }));
  },

  async open(i, ctx, id) { await show(i, panel(ctx, ctx.actor(i), mine(i, ctx, id))); },
  async list(i, ctx, page) { await show(i, list(ctx, ctx.actor(i), Number(page) || 0)); },
  async guests(i, ctx, page) { await show(i, list(ctx, ctx.actor(i), Number(page) || 0, 'guests')); },
  async share(i, ctx, id, on) { await show(i, panel(ctx, ctx.actor(i), ctx.harness.share(ctx.actor(i), id, on === '1'))); },

  async opt(i, ctx, id, key) {
    const s = mine(i, ctx, id);
    choose(i, ctx, s, { [key]: i.values[0] });
    ctx.sessions.save(s);
    await show(i, panel(ctx, ctx.actor(i), s));
  },

  async export(i, ctx, id) {
    const s = mine(i, ctx, id);
    const name = `session-${id}.md`;
    await i.reply(card([ui.file(name)], { color: colorOf(ctx), ephemeral: true, files: [{ name, attachment: Buffer.from(ctx.harness.transcript(s)) }] }));
  },

  async del(i, ctx, id) {
    const { L } = ctx;
    const s = mine(i, ctx, id);
    await show(i, card([
      text(`### ${L('Delete this session?', 'Usunąć tę sesję?')}\n${clip(plain(s.title), 200)}`),
      row(button(L('Session only', 'Tylko sesję'), `session:delok:${id}:0`, 'danger'), button(L('Session and sandbox files', 'Sesję i pliki sandboxa'), `session:delok:${id}:1`, 'danger'), button(L('Cancel', 'Anuluj'), `session:open:${id}`)),
    ], { color: ctx.settings.get('dangerColor', { bot: ctx.bot }) }));
  },

  async delok(i, ctx, id, withBox) {
    mine(i, ctx, id);
    await i.deferUpdate();
    await ctx.harness.remove(ctx.actor(i), id, { sandbox: withBox === '1' });
    await i.editReply({ ...list(ctx, ctx.actor(i)), flags: ui.V2 });
  },

  // Pending questions and approvals.
  async p(i, ctx, pid, value) { await settle(i, ctx, pid, { value }); },
  async ps(i, ctx, pid) { await settle(i, ctx, pid, { value: i.values }); },
  async po(i, ctx, pid) { if (!ctx.harness.mayAnswer(ctx.actor(i), pid)) expired(ctx); await i.showModal(ui.modal(`session:pt:${pid}`, ctx.L('Your answer', 'Twoja odpowiedź'), ui.field(ctx.L('Answer', 'Odpowiedź'), ui.input('text', { long: true, max: 2000 })))); },
  async pt(i, ctx, pid) { await settle(i, ctx, pid, { text: i.fields.getTextInputValue('text') }); },

  // Buttons the agent put on its own cards.
  async btn(i, ctx, id, cid, n) {
    const s = mine(i, ctx, id);
    const b = s.cards[cid]?.buttons[Number(n)];
    if (!b) throw new Refusal(ctx.L('This button has expired.', 'Ten przycisk wygasł.'));
    const actor = ctx.actor(i);
    ctx.harness.vet(actor, { sessionId: id, prompt: b.reply });
    ctx.harness.room(actor);
    const box = i.message.components[0].toJSON();
    box.components = [...box.components.filter(c => c.type !== 1), small(`▸ ${plain(b.label)}`)];
    await i.update({ flags: ui.V2, components: [box] });
    // On a guest's card the text is not the owner's, even if the owner presses the button.
    const guest = actor.owner && ctx.harness.guestOf(s);
    await ctx.harness.submit({ actor, from: guest ? { ...guest, via: 'button' } : undefined, surface: await ctx.surface(i.channelId, actor), sessionId: id, prompt: b.reply, quoted: { text: `${s.cards[cid].title}\n${s.cards[cid].body || ''}`, from: bot({ id: i.message.id, client: i.client }, ctx) }, replyTo: i.message.id });
  },
};

// Model and effort for a session; whoever changes them must be allowed to.
function choose(i, ctx, s, set) {
  const overrides = overridesFrom(set);
  ctx.harness.vet(ctx.actor(i), { overrides });
  Object.assign(s.overrides, overrides);
}

// x: a message of ours. In a guest's session its text is theirs or was made for them.
function bot(x, ctx) {
  const s = ctx.sessions.byMessage(x.id)?.session;
  return { id: x.client?.user?.id || ctx.client?.user?.id, name: ctx.bot, group: s && ctx.harness.isGuest(s) ? 'this bot, answering a guest' : 'this bot' };
}
const expired = ctx => { throw new Refusal(ctx.L('This question has expired.', 'To pytanie już wygasło.')); };

async function settle(i, ctx, pid, answer) {
  if (!ctx.harness.answer(ctx.actor(i), pid, answer)) expired(ctx);
  await i.deferUpdate();
}

// Author of a message we did not get as an actor, for provenance.
function writer(m, ctx) {
  if (!m.author) return null;
  if (m.author.id === m.client?.user?.id) return bot(m, ctx);
  return { id: m.author.id, name: m.author.username, display: m.member?.displayName || m.author.globalName, group: m.author.bot ? 'bot' : ctx.access.groupOf(m.author.id) };
}

// Earlier messages of the channel, oldest first. Guests need channel.read, and
// get nothing they could not scroll up to themselves.
async function background(m, ctx, actor) {
  const n = m.guildId ? ctx.settings.get('channelContext', { bot: ctx.bot }) : 0;
  if (!n || !can(actor, 'channel.read')) return [];
  if (!actor.owner && !m.channel?.permissionsFor?.(m.member || actor.id)?.has('ReadMessageHistory')) return [];
  const got = await m.channel.messages.fetch({ limit: n, before: m.id }).catch(e => { ctx.log(`channel context: ${e.message}`); return new Map(); });
  return [...got.values()].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? -1 : 1)).map(x => ({ from: writer(x, ctx), at: x.createdAt?.toISOString?.(), text: clip(textOf(x), 600) })).filter(x => x.text);
}

module.exports = {
  textOf, writer, // for modules/_lib/task.js
  name: 'session',
  description: 'Agent sessions: DM = new session, reply = continue it',
  access: {
    commands: { new: 'chat', sessions: 'chat', stop: 'chat' },
    components: Object.fromEntries(Object.keys(actions).filter(a => a !== 'guests').map(a => [a, a === 'retryas' ? 'models.claude' : 'chat'])),
    events: { messageCreate: true },
  },
  commands: [
    {
      name: 'new', ...desc('Start a new agent session', 'Zacznij nową sesję agenta'),
      options: [
        { type: 3, name: 'prompt', ...desc('What to do (empty opens a form)', 'Co zrobić (puste otwiera formularz)'), max_length: 4000 },
        { type: 3, name: 'model', ...desc('Any Claude model or WRAPI site', 'Dowolny model Claude albo strona WRAPI'), autocomplete: true },
        { type: 3, name: 'effort', ...desc('Reasoning effort', 'Wysiłek rozumowania'), choices: choices(EFFORTS) },
        { type: 3, name: 'path', ...desc('Work in this host directory', 'Pracuj w tym katalogu na hoście'), autocomplete: true },
        { type: 3, name: 'access', ...desc('Access to that directory', 'Dostęp do tego katalogu'), choices: choices(SCHEMA.hostAccess.choices) },
        { type: 3, name: 'sandbox', ...desc('Work in an existing sandbox', 'Pracuj w istniejącym sandboxie'), autocomplete: true },
        { type: 11, name: 'file', ...desc('Attach a file', 'Dołącz plik') },
      ],
    },
    { name: 'sessions', ...desc('Browse, continue and manage sessions', 'Przeglądaj, kontynuuj i zarządzaj sesjami') },
    { name: 'stop', ...desc('Stop everything that is running', 'Zatrzymaj wszystko, co działa') },
  ],

  async execute(i, ctx) {
    const { L } = ctx;
    const actor = ctx.actor(i);
    if (i.commandName === 'sessions') return show(i, list(ctx, actor));
    if (i.commandName === 'stop') return show(i, card([text(`${L('Stopped', 'Zatrzymano')}: ${ctx.harness.stop(actor)}`)], { color: colorOf(ctx) }));
    const o = i.options;
    const prompt = o.getString('prompt');
    if (o.getString('sandbox')) ctx.harness.ownBox(actor, o.getString('sandbox'));
    if (!prompt) return i.showModal(promptModal(ctx, actor, { id: `session:new:${o.getString('sandbox') || '-'}`, title: L('New session', 'Nowa sesja'), full: true, sandbox: o.getString('sandbox') }));
    const file = o.getAttachment('file');
    return begin(i, ctx, {
      title: L('New session', 'Nowa sesja'), prompt, files: file ? fromDiscord(new Map([[0, file]])) : [],
      overrides: overridesFrom({ model: o.getString('model'), effort: o.getString('effort') }), sandboxId: o.getString('sandbox') || undefined,
      hostPath: o.getString('path') || undefined, hostAccess: o.getString('access') || undefined,
    });
  },

  async autocomplete(i, ctx) {
    const f = i.options.getFocused(true);
    const actor = ctx.actor(i);
    if (f.name === 'model') return i.respond(suggestModels(ctx, f.value, choosable(ctx, actor)));
    if (f.name === 'path') return i.respond(actor.owner ? suggestPaths(ctx, f.value) : []);
    const q = f.value.toLowerCase();
    return i.respond(ctx.sandboxes.list(actor.owner ? {} : { owner: actor.id }).filter(b => `${b.id} ${b.name}`.toLowerCase().includes(q)).slice(0, 25).map(b => ({ name: clip(`${b.id} · ${b.name || '-'}`, 100), value: b.id })));
  },

  async components(i, ctx) {
    const [, action, ...args] = i.customId.split(':');
    if (!Object.hasOwn(actions, action)) throw new Error('unknown action');
    await actions[action](i, ctx, ...args);
  },

  events: {
    async messageCreate(m, ctx) {
      if (m.system) return;
      const me = m.client.user.id;
      const ref = m.reference?.type === 1 ? null : m.reference?.messageId; // type 1 = forward
      const actor = ctx.actor(m);
      const hit = ref ? ctx.sessions.byMessage(ref) : null;
      if (hit && hit.session.bot !== ctx.bot) return; // the other bot's session
      if (m.guildId && !hit && !(ctx.settings.get('guildMentions', { bot: ctx.bot }) && m.mentions.users.has(me))) return;

      const prompt = m.content.replace(new RegExp(`<@!?${me}>`, 'g'), '').trim();
      const files = fromDiscord(m.attachments);
      const pid = ref && ctx.harness.pendingByMessage(ref);
      if (pid && prompt && ctx.harness.answer(actor, pid, { text: prompt })) return;

      let quoted;
      const forwarded = [...(m.messageSnapshots?.values?.() ?? [])];
      if (forwarded.length) { quoted = { text: forwarded.map(textOf).join('\n'), from: null }; files.push(...forwarded.flatMap(f => fromDiscord(f.attachments))); }
      else if (ref && !hit) quoted = await m.fetchReference().then(q => ({ text: textOf(q), from: writer(q, ctx), at: q.createdAt?.toISOString?.() })).catch(() => undefined);
      if (!prompt && !files.length && !quoted?.text) return;

      // "cd <dir>" as the first line of a new session picks a host directory.
      const cd = actor.owner && !hit && /^cd[ \t]+(\S[^\n]*)\n+([\s\S]+)$/.exec(prompt);
      const request = { ...(cd && { hostPath: cd[1] }), prompt: cd?.[2] || prompt || (files.length ? '' : 'Look at the quoted message.'), files, sessionId: hit?.session.id };
      try {
        ctx.harness.vet(actor, request);
        const surface = await ctx.surface(m.channelId, actor);
        await ctx.harness.submit({ ...request, actor, surface, quoted, context: () => background(m, ctx, actor), replyTo: m.id, turnRef: hit?.turn });
      } catch (e) {
        ctx.log(`submit failed: ${e.message}`);
        if (!actor.owner) return ctx.refuse(m, publicMessage(e, actor, ctx.L));
        await (await ctx.surface(m.channelId)).post(card([text(`### ${ctx.L('Could not start', 'Nie udało się wystartować')}\n${plain(e.message)}`)], { color: ctx.settings.get('dangerColor', { bot: ctx.bot }) }), { replyTo: m.id });
      }
    },
  },
};
