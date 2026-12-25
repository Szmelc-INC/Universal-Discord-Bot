'use strict';
// Sessions: a plain DM starts one, a reply continues it. /new, /sessions, /stop
// and every button on session cards.
const ui = require('../src/ui');
const { overridesFrom } = require('../src/app');
const { SCHEMA } = require('../src/settings');
const { tilde } = require('../src/hostpath');
const { engineOf } = require('../src/models');
const { modelSelects, modelOptions, suggestModels, suggestPaths } = require('./_lib/pickers');

const { text, small, sep, row, button, option, select, card, show, desc, code, plain, clip, ago } = ui;
const PAGE = 6;
const choices = list => list.map(v => ({ name: v, value: v }));
const EFFORTS = SCHEMA.effort.choices;

const colorOf = ctx => ctx.settings.get('accentColor', { bot: ctx.bot });
const fromDiscord = list => [...(list?.values?.() ?? [])].map(a => ({ name: a.name, url: a.url, size: a.size }));

function need(ctx, id) {
  const s = ctx.sessions.get(id);
  if (!s) throw new Error(ctx.L('This session no longer exists.', 'Ta sesja już nie istnieje.'));
  return s;
}

function promptModal(ctx, { id, title, full, sandbox }) {
  const { L } = ctx;
  return ui.modal(id, title,
    ui.field(L('What should be done?', 'Co zrobić?'), ui.input('prompt', { long: true })),
    full && ui.field('Model', ui.pick('model', modelOptions(ctx), { placeholder: ctx.models.get(ctx.settings.get('model', { bot: ctx.bot })).label })),
    full && ui.field('Effort', ui.pick('effort', EFFORTS.map(m => option(m, m)), { placeholder: ctx.settings.get('effort', { bot: ctx.bot }) })),
    full && !sandbox && ui.field(L('Host directory (optional)', 'Katalog na hoście (opcjonalnie)'), ui.input('path', { required: false, placeholder: '~/Projects-5/…', value: ctx.settings.get('hostPath', { bot: ctx.bot }) || undefined, max: 500 })),
    ui.field(L('Files', 'Pliki'), ui.upload('files'), sandbox ? `sandbox ${sandbox}` : undefined));
}

// Shows what was asked (modals and slash options are otherwise invisible in the
// channel), then starts the run as a reply to that.
async function begin(i, ctx, { title, prompt, ...rest }) {
  await i.reply(card([small(title), text(clip(prompt, 3500))], { color: ctx.settings.get('mutedColor', { bot: ctx.bot }) }));
  const msg = await i.fetchReply();
  return ctx.harness.submit({ surface: await ctx.surface(i.channelId), prompt, replyTo: msg.id, ...rest });
}

function panel(ctx, s) {
  const { L } = ctx;
  const val = k => s.overrides[k] ?? ctx.settings.get(k, { bot: s.bot });
  const last = s.turns.at(-1);
  const cost = s.turns.reduce((a, t) => a + (t.usage ? t.usage.in + t.usage.write + t.usage.out : 0), 0);
  const model = ctx.models.get(val('model'));
  const host = ctx.sandboxes.has(s.sandboxId) && ctx.sandboxes.host(s.sandboxId);
  const pick = (key, list, label) => select(`session:opt:${s.id}:${key}`, `${label}: ${val(key)}`, list.map(v => option(v, v, undefined, { default: v === val(key) })));
  return card([
    text(`### ${clip(plain(s.title), 200)}`),
    small(`${code(s.id)} · ${s.bot} · ${s.status} · ${s.turns.length} ${L('turns', 'tur')} · ${ui.tokens(cost)} tok · ${ago(s.updatedAt)}\nsandbox ${code(s.sandboxId)}${host ? ` · ${code(tilde(host.path), 120)}${host.ro ? ` (${L('read-only', 'tylko odczyt')})` : ''}` : ''}`),
    last && text(ui.fence(clip(last.log?.slice(-8).join('\n') || L('no tool calls', 'bez narzędzi'), 900))),
    sep(),
    ui.section(`**Model** ${plain(model.label)}\n-# ${code(model.id)}`, button(L('Change', 'Zmień'), `session:models:${s.id}`)),
    engineOf(model.id) === 'claude' && model.efforts.length > 0 && pick('effort', model.efforts, L('Effort', 'Wysiłek')),
    engineOf(model.id) === 'claude' && pick('continueMode', SCHEMA.continueMode.choices, L('On reply', 'Przy odpowiedzi')),
    row(button(L('Continue', 'Kontynuuj'), `session:cont:${s.id}`, 'primary'), button(L('Stop', 'Zatrzymaj'), `session:stop:${s.id}`, 'secondary', { disabled: !['running', 'queued'].includes(s.status) }),
      button('Sandbox', `sandbox:open:${s.sandboxId}`), button(L('Export', 'Eksport'), `session:export:${s.id}`), button(L('Delete', 'Usuń'), `session:del:${s.id}`, 'danger')),
    row(button(L('All sessions', 'Wszystkie sesje'), 'session:list:0')),
    s.sdkSessionId && small(`${L('On the host', 'Na hoście')}: ${code(`agentbot session ${s.id}`)}`),
  ], { color: colorOf(ctx) });
}

function list(ctx, page = 0) {
  const { L } = ctx;
  const all = ctx.sessions.list({ bot: ctx.bot, limit: Infinity });
  const pages = Math.max(1, Math.ceil(all.length / PAGE));
  page = Math.min(Math.max(page, 0), pages - 1);
  return card([
    text(`### ${L('Sessions', 'Sesje')} · ${all.length}`),
    ...all.slice(page * PAGE, page * PAGE + PAGE).map(s => ui.section(`**${clip(plain(s.title), 80) || s.id}**\n-# ${code(s.id)} · ${s.status} · ${s.turns.length} ${L('turns', 'tur')} · ${ago(s.updatedAt)}`, button(L('Open', 'Otwórz'), `session:open:${s.id}`))),
    !all.length && text(L('Nothing yet. Send me a message.', 'Jeszcze nic. Napisz do mnie.')),
    sep(),
    row(button(L('New', 'Nowa'), 'session:newm', 'primary'), button('‹', `session:list:${page - 1}`, 'secondary', { disabled: page === 0 }), button('›', `session:list:${page + 1}:n`, 'secondary', { disabled: page >= pages - 1 })),
  ], { color: colorOf(ctx) });
}

// Text of a message that may be made of plain content, embeds or components.
function textOf(m) {
  const walk = c => [c.content, ...(c.components || []).map(walk)].filter(Boolean).join('\n');
  const parts = [m.content, ...(m.embeds || []).map(e => [e.title, e.description].filter(Boolean).join('\n')), ...(m.components || []).map(c => walk(c.toJSON ? c.toJSON() : c))];
  return parts.filter(Boolean).join('\n').trim();
}

const actions = {
  async newm(i, ctx) { await i.showModal(promptModal(ctx, { id: 'session:new:-', title: ctx.L('New session', 'Nowa sesja'), full: true })); },

  async new(i, ctx, box) {
    const one = k => i.fields.getStringSelectValues(k)?.[0];
    await begin(i, ctx, {
      title: ctx.L('New session', 'Nowa sesja'), prompt: i.fields.getTextInputValue('prompt'), files: fromDiscord(i.fields.getUploadedFiles('files')),
      overrides: overridesFrom({ model: one('model'), effort: one('effort') }), ...(box !== '-' ? { sandboxId: box } : { hostPath: i.fields.getTextInputValue('path').trim() || '-' }),
    });
  },

  async cont(i, ctx, id) {
    const s = need(ctx, id);
    await i.showModal(promptModal(ctx, { id: `session:reply:${id}`, title: clip(s.title, 45) || id, sandbox: s.sandboxId }));
  },

  async reply(i, ctx, id) {
    need(ctx, id);
    await begin(i, ctx, { title: `${ctx.L('Continue', 'Kontynuacja')} ${code(id)}`, prompt: i.fields.getTextInputValue('prompt'), files: fromDiscord(i.fields.getUploadedFiles('files')), sessionId: id });
  },

  async stop(i, ctx, id) { ctx.harness.stop(id); await i.deferUpdate(); },

  async retry(i, ctx, id) {
    need(ctx, id);
    await i.deferUpdate();
    await ctx.harness.retry(id, await ctx.surface(i.channelId), i.message.id);
  },

  // A failed WRAPI run, repeated by a Claude model (for this session from now on).
  async retryas(i, ctx, id, model) {
    const s = need(ctx, id);
    Object.assign(s.overrides, overridesFrom({ model }));
    await actions.retry(i, ctx, id);
  },

  async models(i, ctx, id) {
    const s = need(ctx, id);
    const cur = s.overrides.model ?? ctx.settings.get('model', { bot: s.bot });
    await show(i, card([
      text(`### Model\n${plain(ctx.models.get(cur).label)} ${code(cur)}`), ...modelSelects(ctx, `session:opt:${id}:model`, cur),
      row(button(ctx.L('Back', 'Wróć'), `session:open:${id}`)),
    ], { color: colorOf(ctx) }));
  },

  async open(i, ctx, id) { await show(i, panel(ctx, need(ctx, id))); },
  async list(i, ctx, page) { await show(i, list(ctx, Number(page) || 0)); },

  async opt(i, ctx, id, key) {
    const s = need(ctx, id);
    Object.assign(s.overrides, overridesFrom({ [key]: i.values[0] }));
    ctx.sessions.save(s);
    await show(i, panel(ctx, s));
  },

  async export(i, ctx, id) {
    const s = need(ctx, id);
    const name = `session-${id}.md`;
    await i.reply(card([ui.file(name)], { color: colorOf(ctx), ephemeral: true, files: [{ name, attachment: Buffer.from(ctx.harness.transcript(s)) }] }));
  },

  async del(i, ctx, id) {
    const { L } = ctx;
    const s = need(ctx, id);
    await show(i, card([
      text(`### ${L('Delete this session?', 'Usunąć tę sesję?')}\n${clip(plain(s.title), 200)}`),
      row(button(L('Session only', 'Tylko sesję'), `session:delok:${id}:0`, 'danger'), button(L('Session and sandbox files', 'Sesję i pliki sandboxa'), `session:delok:${id}:1`, 'danger'), button(L('Cancel', 'Anuluj'), `session:open:${id}`)),
    ], { color: ctx.settings.get('dangerColor', { bot: ctx.bot }) }));
  },

  async delok(i, ctx, id, withBox) {
    need(ctx, id);
    await i.deferUpdate();
    await ctx.harness.remove(id, { sandbox: withBox === '1' });
    await i.editReply({ ...list(ctx), flags: ui.V2 });
  },

  // Pending questions and approvals.
  async p(i, ctx, pid, value) { await settle(i, ctx, pid, { value }); },
  async ps(i, ctx, pid) { await settle(i, ctx, pid, { value: i.values }); },
  async po(i, ctx, pid) { await i.showModal(ui.modal(`session:pt:${pid}`, ctx.L('Your answer', 'Twoja odpowiedź'), ui.field(ctx.L('Answer', 'Odpowiedź'), ui.input('text', { long: true, max: 2000 })))); },
  async pt(i, ctx, pid) { await settle(i, ctx, pid, { text: i.fields.getTextInputValue('text') }); },

  // Buttons the agent put on its own cards.
  async btn(i, ctx, id, cid, n) {
    const s = need(ctx, id);
    const b = s.cards[cid]?.buttons[Number(n)];
    if (!b) throw new Error(ctx.L('This button has expired.', 'Ten przycisk wygasł.'));
    const box = i.message.components[0].toJSON();
    box.components = [...box.components.filter(c => c.type !== 1), small(`▸ ${plain(b.label)}`)];
    await i.update({ flags: ui.V2, components: [box] });
    await ctx.harness.submit({ surface: await ctx.surface(i.channelId), sessionId: id, prompt: b.reply, quoted: `${s.cards[cid].title}\n${s.cards[cid].body || ''}`, replyTo: i.message.id });
  },
};

async function settle(i, ctx, pid, answer) {
  if (!ctx.harness.answer(pid, answer)) throw new Error(ctx.L('This question has expired.', 'To pytanie już wygasło.'));
  await i.deferUpdate();
}

module.exports = {
  name: 'session',
  description: 'Agent sessions: DM = new session, reply = continue it',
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
    if (i.commandName === 'sessions') return show(i, list(ctx));
    if (i.commandName === 'stop') return show(i, card([text(`${L('Stopped', 'Zatrzymano')}: ${ctx.harness.stop()}`)], { color: colorOf(ctx) }));
    const o = i.options;
    const prompt = o.getString('prompt');
    if (!prompt) return i.showModal(promptModal(ctx, { id: `session:new:${o.getString('sandbox') || '-'}`, title: L('New session', 'Nowa sesja'), full: true, sandbox: o.getString('sandbox') }));
    const file = o.getAttachment('file');
    return begin(i, ctx, {
      title: L('New session', 'Nowa sesja'), prompt, files: file ? fromDiscord(new Map([[0, file]])) : [],
      overrides: overridesFrom({ model: o.getString('model'), effort: o.getString('effort') }), sandboxId: o.getString('sandbox') || undefined,
      hostPath: o.getString('path') || undefined, hostAccess: o.getString('access') || undefined,
    });
  },

  async autocomplete(i, ctx) {
    const f = i.options.getFocused(true);
    if (f.name === 'model') return i.respond(suggestModels(ctx, f.value));
    if (f.name === 'path') return i.respond(suggestPaths(ctx, f.value));
    const q = f.value.toLowerCase();
    return i.respond(ctx.sandboxes.list().filter(b => `${b.id} ${b.name}`.toLowerCase().includes(q)).slice(0, 25).map(b => ({ name: clip(`${b.id} · ${b.name || '-'}`, 100), value: b.id })));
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
      const hit = ref ? ctx.sessions.byMessage(ref) : null;
      if (hit && hit.session.bot !== ctx.bot) return; // the other bot's session
      if (m.guildId && !hit && !(ctx.settings.get('guildMentions', { bot: ctx.bot }) && m.mentions.users.has(me))) return;

      const prompt = m.content.replace(new RegExp(`<@!?${me}>`, 'g'), '').trim();
      const files = fromDiscord(m.attachments);
      const pid = ref && ctx.harness.pendingByMessage(ref);
      if (pid && prompt) { ctx.harness.answer(pid, { text: prompt }); return; }

      let quoted;
      const forwarded = [...(m.messageSnapshots?.values?.() ?? [])];
      if (forwarded.length) { quoted = forwarded.map(textOf).join('\n'); files.push(...forwarded.flatMap(f => fromDiscord(f.attachments))); }
      else if (ref && !hit) quoted = await m.fetchReference().then(textOf).catch(() => undefined);
      if (!prompt && !files.length && !quoted) return;

      // "cd <dir>" as the first line of a new session picks a host directory.
      const cd = !hit && /^cd[ \t]+(\S[^\n]*)\n+([\s\S]+)$/.exec(prompt);
      const surface = await ctx.surface(m.channelId);
      try {
        await ctx.harness.submit({ surface, hostPath: cd?.[1], prompt: cd?.[2] || prompt || (files.length ? '' : 'Look at the forwarded message.'), files, quoted, replyTo: m.id, sessionId: hit?.session.id, turnRef: hit?.turn });
      } catch (e) {
        ctx.log(`submit failed: ${e.message}`);
        await surface.post(card([text(`### ${ctx.L('Could not start', 'Nie udało się wystartować')}\n${plain(e.message)}`)], { color: ctx.settings.get('dangerColor', { bot: ctx.bot }) }), { replyTo: m.id });
      }
    },
  },
};
