'use strict';
// /access: who else may use the bots. The owner's panel over src/access.js;
// nothing is listed in an `access` map, so nobody else can open or click it.
// Ids: access:<action>:<args>. A target is u<user id> or g<group>. A scope is
// a = everywhere, s = this server (or DMs, when opened there), c = this channel.
const ui = require('../src/ui');
const { CAPS, LIMITS } = require('../src/caps');
const { parseUntil, effective } = require('../src/access-ops');

const { text, small, sep, row, button, option, select, userSelect, card, show, desc, code, clip, plain, ago } = ui;
const MENU = 'Szmelc: uprawnienia';
const OPEN = Object.keys(CAPS).filter(c => !CAPS[c].locked);
const LOCKED = Object.keys(CAPS).filter(c => CAPS[c].locked);
const PAGE = 10;
const MEMBERS = 25;
const WHY = {
  owner: ['owner', 'właściciel'], banned: ['banned', 'ban'], locked: ['owner only', 'tylko właściciel'], panic: ['panic is on', 'panika włączona'],
  switch: ['switched off', 'wyłączone'], user: ['own rule', 'własna reguła'], group: ['rule of the group', 'reguła grupy'],
  everyone: ['open to everyone', 'dostępne dla wszystkich'], default: ['default of the group', 'domyślne w grupie'], none: ['not granted', 'nieprzyznane'],
};

// ---- words -------------------------------------------------------------------

const targetOf = t => (t[0] === 'u' ? `user:${t.slice(1)}` : `group:${t.slice(1)}`);
const here = i => ({ guildId: i.guildId ?? null, channelId: i.channelId ?? null, parentId: i.channel?.isThread?.() ? i.channel.parentId : null });
const scopes = i => (i.guildId ? ['a', 's', 'c'] : ['a', 's']);
const whereOf = (i, scope) => (scope === 'a' ? '*' : scope === 'c' ? `channel:${i.channelId}` : i.guildId ? `guild:${i.guildId}` : 'dm');
const scopeName = (i, { L }, scope) => (scope === 'a' ? L('everywhere', 'wszędzie') : scope === 'c' ? L('in this channel', 'na tym kanale') : i.guildId ? L('on this server', 'na tym serwerze') : L('in DMs', 'w DM'));
const capName = ({ L }, c) => (c === '*' ? L('Everything (except sensitive)', 'Wszystko (oprócz wrażliwych)') : L(CAPS[c].en, CAPS[c].pl));
const groupInfo = (ctx, name) => ctx.access.snapshot().groups.find(g => g.name === name) || (() => { throw new Error(ctx.L(`no group "${name}"`, `nie ma grupy "${name}"`)); })();
const nameOf = (ctx, id) => ctx.client?.users?.cache?.get(id)?.username || id;
const guildName = (ctx, id) => ctx.client?.guilds?.cache?.get(id)?.name || id;

function placeName(i, ctx, where) {
  if (where === '*') return ctx.L('everywhere', 'wszędzie');
  if (where === 'dm') return ctx.L('in DMs', 'w DM');
  const [kind, id] = where.split(':');
  if (kind === 'channel') return `<#${id}>`;
  return id === i.guildId ? ctx.L('on this server', 'na tym serwerze') : `${ctx.L('on', 'na')} ${plain(clip(guildName(ctx, id), 40))}`;
}

const until = (ctx, x) => (x.until ? `, ${ctx.L('ends', 'koniec')} ${ago(x.until)}` : '');
const whyText = (i, ctx, d) => (d.needs ? `${ctx.L('needs', 'wymaga')} ${code(d.needs)}: ` : '') + ctx.L(...WHY[d.why]) + (d.rule ? ` (${placeName(i, ctx, d.rule.where)}${until(ctx, d.rule)})` : '');
const whoText = (ctx, who) => (who === '*' ? ctx.L('everybody', 'wszyscy') : who.startsWith('user:') ? `<@${who.slice(5)}>` : `${ctx.L('group', 'grupa')} ${code(who.slice(6))}`);
const ruleText = (i, ctx, r) => `${r.effect === 'allow' ? '✓' : '✗'} ${code(r.cap)} · ${whoText(ctx, r.who)} · ${placeName(i, ctx, r.where)}${r.bot === '*' ? '' : ` · ${code(r.bot)}`}${until(ctx, r)}${r.note ? ` · ${plain(clip(r.note, 60))}` : ''}`;
const banText = (i, ctx, b) => `<@${b.user}> · ${placeName(i, ctx, b.guildId ? `guild:${b.guildId}` : '*')}${until(ctx, b)}${b.reason ? ` · ${plain(clip(b.reason, 60))}` : ''}`;

// ---- shared pieces -------------------------------------------------------------

const wrap = (ctx, parts) => card([
  ...(ctx.access.snapshot().panic ? [small(ctx.L('**Panic is on**: nobody but you is served.', '**Panika włączona**: boty obsługują tylko Ciebie.'))] : []), ...parts,
], { color: ctx.settings.get(ctx.access.snapshot().panic ? 'dangerColor' : 'accentColor', { bot: ctx.bot }) });
const home = ctx => button(ctx.L('Overview', 'Przegląd'), 'access:home');
const botsOf = ctx => ctx.config.bots.map(b => b.name).slice(0, 25);
// Buttons while they fit in a row, a menu for more bots. id(bot) must differ per bot.
function botPicker(ctx, bot, prefix, suffix = '') {
  const names = botsOf(ctx);
  if (names.length > 5) return select(`${prefix}:=${suffix}`, `Bot: ${bot}`, names.map(n => option(n, n, undefined, { default: n === bot })));
  return row(names.map(n => button(ctx.config.bots.find(b => b.name === n).label, `${prefix}:${n}${suffix}`, n === bot ? 'primary' : 'secondary')));
}
const pages = (ctx, id, page, count) => (count > 1 ? [
  button('‹', `${id}:${page - 1}:b`, 'secondary', { disabled: page <= 0 }), button('›', `${id}:${page + 1}:f`, 'secondary', { disabled: page >= count - 1 }),
] : []);
const clampPage = (page, count) => Math.min(Math.max(0, Number(page) || 0), Math.max(0, count - 1));
const capSelect = (ctx, t, bot) => select(`access:cap:${t}:${bot}`, ctx.L('Change a capability…', 'Zmień uprawnienie…'), [...OPEN, '*'].map(c => option(c === '*' ? ctx.L('everything', 'wszystko') : c, c, capName(ctx, c))));
const limitSelect = (ctx, t, bot, limits) => select(`access:lim:${t}:${bot}`, ctx.L('Change a limit…', 'Zmień limit…'), Object.keys(LIMITS).map(k => option(`${k} = ${limits[k]}`, k, ctx.L(LIMITS[k].en, LIMITS[k].pl))));
const capLines = (i, ctx, judge) => OPEN.map(c => { const d = effective(judge, c); return `${d.allow ? '✓' : '✗'} ${code(c)} · ${whyText(i, ctx, d)}`; }).join('\n');
const limitLine = (limits, own = {}, used = {}) => Object.keys(LIMITS).map(k => `${k} ${k in used ? `${used[k]}/` : ''}${limits[k]}${Object.hasOwn(own, k) ? '*' : ''}`).join(' · ');

// ---- views ---------------------------------------------------------------------

function overview(i, ctx) {
  const { L } = ctx;
  const s = ctx.access.snapshot();
  const inGuild = r => r.where === '*' || r.where === whereOf(i, 's') || (r.where.startsWith('channel:') && (r.where === whereOf(i, 'c') || (i.guildId && ctx.client?.channels?.cache?.get(r.where.slice(8))?.guildId === i.guildId)));
  const off = s.rules.filter(r => r.who === '*' && inGuild(r));
  const some = (list, fmt) => (list.length ? list.slice(0, 6).map(fmt).join('\n') + (list.length > 6 ? `\n-# +${list.length - 6}` : '') : L('none', 'brak'));
  return wrap(ctx, [
    text(`### ${L('Access', 'Uprawnienia')}`),
    s.broken && text(`**${L('access.json is broken', 'access.json jest uszkodzony')}**: ${code(s.broken, 200)}`),
    text(`**${L('Groups', 'Grupy')}**\n${s.groups.map(g => `${plain(g.label)} ${code(g.name)} · ${g.name === 'everyone' ? L('the rest', 'cała reszta') : `${g.members.length} ${L('members', 'os.')}`}`).join('\n')}`),
    text(`**${L('Bans', 'Bany')}** (${s.bans.length})\n${some(s.bans, b => banText(i, ctx, b))}`),
    text(`**${L('Switched off here', 'Wyłączone tutaj')}** (${off.length})\n${some(off, r => `${code(r.cap)} · ${placeName(i, ctx, r.where)}${r.bot === '*' ? '' : ` · ${code(r.bot)}`}${until(ctx, r)}`)}`),
    sep(),
    userSelect('access:find', L('Open a person…', 'Otwórz osobę…')),
    select('access:grp', L('Open a group…', 'Otwórz grupę…'), s.groups.map(g => option(g.label, g.name, `${g.name}, rank ${g.rank}`))),
    row(button(i.guildId ? L('This server', 'Ten serwer') : L('DMs', 'DM'), 'access:srv:*'), button(L('Rules', 'Reguły'), 'access:rules:0'), button(L('Bans', 'Bany'), 'access:bans:0'), button(L('Audit log', 'Dziennik'), 'access:log:0'), button(L('New group', 'Nowa grupa'), 'access:newg')),
    row(s.panic ? button(L('Panic is ON · let guests back in', 'Panika WŁĄCZONA · wpuść gości z powrotem'), 'access:panic:off', 'success') : button(L('Panic: shut out all guests', 'Panika: odetnij wszystkich gości'), 'access:panic:on', 'danger')),
  ]);
}

function person(i, ctx, id, bot = ctx.bot) {
  const { L, access } = ctx;
  const group = access.groupOf(id);
  const head = text(`### <@${id}>\n-# ${plain(clip(nameOf(ctx, id), 40))} · ${code(id)}`);
  if (group === 'owner') return wrap(ctx, [head, text(L('The owner: everything, everywhere. No rule can change that.', 'Właściciel: wszystko i wszędzie. Żadna reguła tego nie zmieni.')), row(home(ctx))]);
  const s = access.snapshot();
  const bans = s.bans.filter(b => b.user === id);
  const q = { userId: id, bot, ...here(i) };
  const t = `u${id}`;
  const banHere = i.guildId && bans.some(b => b.guildId === i.guildId);
  return wrap(ctx, [
    head,
    text(`**${L('Group', 'Grupa')}**: ${plain(groupInfo(ctx, group).label)} ${code(group)}\n**${L('Ban', 'Ban')}**: ${bans.length ? bans.slice(0, 5).map(b => banText(i, ctx, b)).join('\n') : L('none', 'brak')}`),
    text(`**${L('May, here, on', 'Może tutaj, na')} ${code(bot)}**\n${capLines(i, ctx, c => access.decide(q, c))}`),
    small(`${L('Limits', 'Limity')} (* = ${L('set for this person', 'ustawione dla tej osoby')}): ${limitLine(access.limits(id), s.limits[`user:${id}`], access.usage(id))}`),
    sep(),
    botPicker(ctx, bot, `access:p:${id}`),
    select(`access:setg:${id}:${bot}`, L('Group…', 'Grupa…'), s.groups.map(g => option(g.label, g.name, L('Put into this group', 'Przenieś do tej grupy'), { default: g.name === group }))),
    capSelect(ctx, t, bot),
    limitSelect(ctx, t, bot, access.limits(id)),
    row(
      button(L('Ban…', 'Zbanuj…'), `access:ban:${id}:${bot}`, 'danger'),
      bans.some(b => !b.guildId) && button(L('Lift the ban', 'Zdejmij ban'), `access:unban:${id}:${bot}:a`, 'success'),
      banHere && button(L('Lift the ban on this server', 'Zdejmij ban na tym serwerze'), `access:unban:${id}:${bot}:s`, 'success'),
      home(ctx),
    ),
  ]);
}

function group(i, ctx, name, bot = ctx.bot, page = 0) {
  const { L, access } = ctx;
  const g = groupInfo(ctx, name);
  const rest = name === 'everyone';
  const count = Math.ceil(g.members.length / MEMBERS);
  page = clampPage(page, count);
  const shown = g.members.slice(page * MEMBERS, (page + 1) * MEMBERS);
  return wrap(ctx, [
    text(`### ${plain(g.label)}\n-# ${code(name)} · rank ${g.rank}${g.copy ? ` · ${L('starts from', 'na bazie')} ${code(g.copy)}` : ''}`),
    text(rest ? L('Whoever is in no other group.', 'Każdy, kto nie należy do innej grupy.')
      : `**${L('Members', 'Członkowie')}** (${g.members.length})${count > 1 ? ` · ${page + 1}/${count}` : ''}\n${shown.map(id => `<@${id}>`).join(' ') || L('none', 'brak')}`),
    text(`**${L('May, here, on', 'Może tutaj, na')} ${code(bot)}**\n${capLines(i, ctx, c => access.decideGroup(name, { bot, ...here(i) }, c))}`),
    small(`${L('Limits', 'Limity')} (* = ${L('changed', 'zmienione')}): ${limitLine(g.limits, access.snapshot().limits[`group:${name}`])}`),
    sep(),
    botPicker(ctx, bot, `access:g:${name}`),
    !rest && userSelect(`access:add:${name}:${bot}`, L('Add people…', 'Dodaj osoby…'), { min_values: 1, max_values: 25 }),
    shown.length > 0 && select(`access:rm:${name}:${bot}:${page}`, L('Remove people…', 'Usuń osoby…'), shown.map(id => option(nameOf(ctx, id), id, id)), { min_values: 1, max_values: shown.length }),
    capSelect(ctx, `g${name}`, bot),
    limitSelect(ctx, `g${name}`, bot, g.limits),
    row(pages(ctx, `access:g:${name}:${bot}`, page, count), !g.builtin && button(L('Delete the group', 'Usuń grupę'), `access:delg:${name}`, 'danger'), home(ctx)),
  ]);
}

const back = (i, ctx, t, bot) => (t[0] === 'u' ? person(i, ctx, t.slice(1), bot) : group(i, ctx, t.slice(1), bot));

// One capability of one person or group: allow, deny or default in each place.
function capability(i, ctx, t, bot, cap) {
  const { L, access } = ctx;
  if (cap !== '*' && !OPEN.includes(cap)) throw new Error(`unknown capability "${cap}"`);
  const who = targetOf(t);
  const q = { bot, ...here(i) };
  const d = cap === '*' ? null : effective(c => (t[0] === 'u' ? access.decide({ ...q, userId: t.slice(1) }, c) : access.decideGroup(t.slice(1), q, c)), cap);
  const rules = access.snapshot().rules.filter(r => r.who === who && r.cap === cap);
  const place = scope => {
    const where = whereOf(i, scope);
    const now = rules.find(r => r.where === where && r.bot === bot);
    const set = (label, effect, style) => button(label, `access:r:${t}:${cap}:${bot}:${scope}:${effect}`, (now?.effect || 'reset') === effect ? style : 'secondary');
    return [
      text(`**${scopeName(i, ctx, scope)}**${now?.until ? until(ctx, now) : ''}`),
      row(set(L('Allow', 'Pozwól'), 'allow', 'success'), set(L('Deny', 'Zabroń'), 'deny', 'danger'), set(L('Default', 'Domyślnie'), 'reset', 'primary')),
    ];
  };
  const others = rules.filter(r => !(r.bot === bot && scopes(i).some(s => whereOf(i, s) === r.where)));
  return wrap(ctx, [
    text(`### ${cap === '*' ? L('Everything', 'Wszystko') : cap}\n${capName(ctx, cap)}\n-# ${whoText(ctx, who)} · ${code(bot)}`),
    d && text(`${L('Here and now', 'Tu i teraz')}: **${d.allow ? L('allowed', 'wolno') : L('not allowed', 'nie wolno')}** · ${whyText(i, ctx, d)}`),
    cap !== '*' && CAPS[cap].sensitive && small(L('Sensitive: only a rule naming it counts, "everything" does not include it.', 'Wrażliwe: liczy się tylko reguła z tą nazwą, "wszystko" jej nie obejmuje.')),
    ...scopes(i).flatMap(place),
    others.length > 0 && small(`${L('Other rules', 'Inne reguły')}:\n${others.slice(0, 5).map(r => ruleText(i, ctx, r)).join('\n')}`),
    sep(),
    botPicker(ctx, bot, `access:cap:${t}`, `:${cap}`),
    row(button(L('Back', 'Wróć'), `access:back:${t}:${bot}`), button(L('All rules', 'Wszystkie reguły'), 'access:rules:0'), home(ctx)),
  ]);
}

// Switches: a feature off for everybody, on this server or in this channel.
function server(i, ctx, bot = '*') {
  const { L } = ctx;
  const all = ctx.access.snapshot().rules.filter(r => r.who === '*');
  const near = scopes(i);
  const find = (cap, scope) => all.find(r => r.cap === cap && r.where === whereOf(i, scope) && r.bot === bot);
  const menu = scope => select(`access:sw:${bot}:${scope}`, `${L('Switch', 'Przełącz')} ${scopeName(i, ctx, scope)}…`, ['*', ...OPEN].map(c => {
    const off = find(c, scope);
    return option(`${off ? L('Turn on', 'Włącz') : L('Turn off', 'Wyłącz')}: ${c === '*' ? L('everything', 'wszystko') : c}`, `${off ? 'on' : 'off'}:${c}`, capName(ctx, c));
  }));
  const list = near.map(scope => {
    const rules = all.filter(r => r.where === whereOf(i, scope));
    return `**${scopeName(i, ctx, scope)}**\n${rules.slice(0, 16).map(r => `✗ ${code(r.cap)}${r.bot === '*' ? '' : ` · ${code(r.bot)}`}${until(ctx, r)}`).join('\n') || L('nothing is switched off', 'nic nie jest wyłączone')}`;
  });
  const bots = ['*', ...botsOf(ctx)].slice(0, 25);
  return wrap(ctx, [
    text(`### ${i.guildId ? plain(clip(guildName(ctx, i.guildId), 60)) : L('Direct messages', 'Prywatne wiadomości')}\n${L('Switch features off for everybody but you. A person with an own "allow" rule for that place keeps them.', 'Wyłącz funkcje dla wszystkich oprócz Ciebie. Osoba z własną regułą "pozwól" dla tego miejsca je zachowuje.')}`),
    ...list.map(text),
    sep(),
    select('access:srvb', 'Bot', bots.map(b => option(b === '*' ? L('all bots', 'wszystkie boty') : b, b, undefined, { default: b === bot }))),
    ...near.map(menu),
    row(home(ctx)),
  ]);
}

function rules(i, ctx, page) {
  const { L } = ctx;
  const all = ctx.access.snapshot().rules;
  const count = Math.ceil(all.length / PAGE);
  page = clampPage(page, count);
  const shown = all.slice(page * PAGE, (page + 1) * PAGE);
  const who = r => (r.who === '*' ? L('everybody', 'wszyscy') : r.who.startsWith('user:') ? nameOf(ctx, r.who.slice(5)) : r.who.slice(6));
  return wrap(ctx, [
    text(`### ${L('Rules', 'Reguły')} (${all.length})${count > 1 ? ` · ${page + 1}/${count}` : ''}`),
    text(shown.map(r => `${code(r.id)} ${ruleText(i, ctx, r)}`).join('\n') || L('No rules: the defaults of the groups apply.', 'Brak reguł: działają domyślne uprawnienia grup.')),
    shown.length > 0 && select(`access:rrm:${page}`, L('Delete rules…', 'Usuń reguły…'), shown.map(r => option(`${r.id} · ${r.effect} ${r.cap}`, r.id, `${who(r)} · ${r.where} · ${r.bot}`)), { min_values: 1, max_values: shown.length }),
    row(pages(ctx, 'access:rules', page, count), home(ctx)),
  ]);
}

function bans(i, ctx, page) {
  const { L } = ctx;
  const all = ctx.access.snapshot().bans;
  const count = Math.ceil(all.length / PAGE);
  page = clampPage(page, count);
  const shown = all.slice(page * PAGE, (page + 1) * PAGE);
  return wrap(ctx, [
    text(`### ${L('Bans', 'Bany')} (${all.length})${count > 1 ? ` · ${page + 1}/${count}` : ''}`),
    text(shown.map(b => banText(i, ctx, b)).join('\n') || L('Nobody is banned.', 'Nikt nie ma bana.')),
    shown.length > 0 && select(`access:brm:${page}`, L('Lift bans…', 'Zdejmij bany…'), shown.map(b => option(nameOf(ctx, b.user), `${b.user}:${b.guildId || ''}`, `${b.guildId ? guildName(ctx, b.guildId) : L('everywhere', 'wszędzie')}${b.reason ? ` · ${b.reason}` : ''}`)), { min_values: 1, max_values: shown.length }),
    userSelect('access:find', L('Ban somebody: open the person…', 'Zbanuj kogoś: otwórz osobę…')),
    row(pages(ctx, 'access:bans', page, count), home(ctx)),
  ]);
}

function audit(i, ctx, page) {
  const { L } = ctx;
  page = clampPage(page, 100);
  const all = ctx.access.recent((page + 1) * PAGE + 1).reverse(); // newest first; one more tells whether there is a next page
  const shown = all.slice(page * PAGE, (page + 1) * PAGE);
  const line = ({ ts, what, by, ...rest }) => {
    const info = Object.entries(rest).filter(([, v]) => v !== null && v !== '').map(([k, v]) => `${k}=${typeof v === 'string' ? v : JSON.stringify(v)}`).join(' ');
    return `${Number.isNaN(Date.parse(ts)) ? '' : `${ago(ts)} `}**${plain(clip(what, 30))}**${by ? ` · ${/^\d{15,}$/.test(by) ? `<@${by}>` : plain(clip(by, 30))}` : ''}${info ? `\n-# ${code(info, 220)}` : ''}`;
  };
  return wrap(ctx, [
    text(`### ${L('Audit log', 'Dziennik')} · ${page + 1}`),
    text(shown.map(line).join('\n') || L('Nothing yet.', 'Jeszcze nic.')),
    row(pages(ctx, 'access:log', page, all.length > (page + 1) * PAGE ? page + 2 : page + 1), home(ctx)),
  ]);
}

// ---- clicks ----------------------------------------------------------------------

const picked = (i, bot) => (bot === '=' ? i.values[0] : bot); // "=": the bot came from a menu
const value = (i, id) => i.fields.getTextInputValue(id).trim();

const actions = {
  home: (i, ctx) => show(i, overview(i, ctx)),
  find: (i, ctx) => show(i, person(i, ctx, i.values[0])),
  p: (i, ctx, id, bot) => show(i, person(i, ctx, id, picked(i, bot))),
  grp: (i, ctx) => show(i, group(i, ctx, i.values[0])),
  g: (i, ctx, name, bot, page) => show(i, group(i, ctx, name, picked(i, bot), page)),
  back: (i, ctx, t, bot) => show(i, back(i, ctx, t, bot)),
  srv: (i, ctx, bot) => show(i, server(i, ctx, bot)),
  srvb: (i, ctx) => show(i, server(i, ctx, i.values[0])),
  rules: (i, ctx, page) => show(i, rules(i, ctx, page)),
  bans: (i, ctx, page) => show(i, bans(i, ctx, page)),
  log: (i, ctx, page) => show(i, audit(i, ctx, page)),

  panic(i, ctx, state) { ctx.access.panic(state !== 'off', i.user.id); return show(i, overview(i, ctx)); },

  setg(i, ctx, id, bot) { ctx.access.setGroup(id, i.values[0], i.user.id); return show(i, person(i, ctx, id, bot)); },
  add(i, ctx, name, bot) {
    const ids = i.values.filter(id => ctx.access.groupOf(id) !== 'owner');
    for (const id of ids) ctx.access.setGroup(id, name, i.user.id);
    return show(i, group(i, ctx, name, bot));
  },
  rm(i, ctx, name, bot, page) {
    // Somebody moved to another group in the meantime stays there.
    for (const id of i.values) if (ctx.access.groupOf(id) === name) ctx.access.setGroup(id, null, i.user.id);
    return show(i, group(i, ctx, name, bot, page));
  },

  cap(i, ctx, t, bot, cap) { return show(i, capability(i, ctx, t, picked(i, bot), cap ?? i.values[0])); },
  r(i, ctx, t, cap, bot, scope, effect) {
    const where = whereOf(i, scope);
    const who = targetOf(t);
    if (effect !== 'reset') ctx.access.addRule({ effect, cap, who, where, bot }, i.user.id);
    else for (const r of ctx.access.snapshot().rules) if (r.who === who && r.where === where && r.bot === bot && r.cap === cap) ctx.access.removeRule(r.id, i.user.id);
    return show(i, capability(i, ctx, t, bot, cap));
  },
  sw(i, ctx, bot, scope) {
    const [state, cap] = i.values[0].split(':');
    const where = whereOf(i, scope);
    if (state === 'off') ctx.access.addRule({ effect: 'deny', cap, who: '*', where, bot }, i.user.id);
    else for (const r of ctx.access.snapshot().rules) if (r.who === '*' && r.where === where && r.bot === bot && r.cap === cap) ctx.access.removeRule(r.id, i.user.id);
    return show(i, server(i, ctx, bot));
  },
  rrm(i, ctx, page) {
    const have = new Set(ctx.access.snapshot().rules.map(r => r.id));
    for (const id of i.values) if (have.has(id)) ctx.access.removeRule(id, i.user.id);
    return show(i, rules(i, ctx, page));
  },

  lim(i, ctx, t, bot) {
    const { L, access } = ctx;
    const key = i.values[0];
    const { min, max, en, pl } = LIMITS[key];
    const own = access.snapshot().limits[targetOf(t)]?.[key];
    const now = (t[0] === 'u' ? access.limits(t.slice(1)) : groupInfo(ctx, t.slice(1)).limits)[key];
    return i.showModal(ui.modal(`access:limm:${t}:${key}:${bot}`, key, ui.field(clip(L(en, pl), 45), ui.input('value', { required: false, max: 6, value: own, placeholder: String(now) }), L(`${min}–${max}; empty = default`, `${min}–${max}; puste = domyślnie`))));
  },
  limm(i, ctx, t, key, bot) { ctx.access.setLimit(targetOf(t), key, value(i, 'value') || null, i.user.id); return show(i, back(i, ctx, t, bot)); },

  ban(i, ctx, id, bot) {
    const { L } = ctx;
    return i.showModal(ui.modal(`access:banm:${id}:${bot}`, `${L('Ban', 'Ban')}: ${nameOf(ctx, id)}`,
      ui.field(L('How long', 'Na jak długo'), ui.input('for', { required: false, max: 40, placeholder: '30m, 12h, 7d' }), L('Empty = for good', 'Puste = na stałe')),
      ui.field(L('Reason (only you see it)', 'Powód (widzisz tylko Ty)'), ui.input('reason', { required: false, max: 200 })),
      i.guildId && ui.field(L('Where', 'Gdzie'), ui.pick('where', [option(L('everywhere', 'wszędzie'), 'a', undefined, { default: true }), option(L('only on this server', 'tylko na tym serwerze'), 's')], { required: true }))));
  },
  banm(i, ctx, id, bot) {
    const here = i.guildId && i.fields.getStringSelectValues('where')[0] === 's';
    ctx.access.ban(id, { guildId: here ? i.guildId : null, until: parseUntil(value(i, 'for'), ctx.access.now()), reason: value(i, 'reason') }, i.user.id);
    return show(i, person(i, ctx, id, bot));
  },
  unban(i, ctx, id, bot, scope) { ctx.access.unban(id, { guildId: scope === 's' ? i.guildId : null }, i.user.id); return show(i, person(i, ctx, id, bot)); },
  brm(i, ctx, page) {
    for (const v of i.values) {
      const [user, guildId] = v.split(':');
      if (ctx.access.snapshot().bans.some(b => b.user === user && (b.guildId || '') === guildId)) ctx.access.unban(user, { guildId: guildId || null }, i.user.id);
    }
    return show(i, bans(i, ctx, page));
  },

  newg(i, ctx) {
    const { L } = ctx;
    return i.showModal(ui.modal('access:newgm', L('New group', 'Nowa grupa'),
      ui.field(L('Name', 'Nazwa'), ui.input('name', { max: 24, placeholder: 'friends' }), 'a-z, 0-9, _ -'),
      ui.field(L('Label', 'Etykieta'), ui.input('label', { required: false, max: 40 })),
      ui.field(L('Rank', 'Ranga'), ui.input('rank', { required: false, max: 2, placeholder: '10' }), L('1–49: above everyone, below Szmelc', '1–49: nad everyone, pod Szmelcem')),
      ui.field(L('Starts with the rights of', 'Zaczyna z uprawnieniami'), ui.pick('copy', [option('everyone', 'everyone', undefined, { default: true }), option('szmelc', 'szmelc')], { required: true }))));
  },
  newgm(i, ctx) {
    const rank = value(i, 'rank');
    const g = ctx.access.createGroup(value(i, 'name').toLowerCase(), { label: value(i, 'label'), copy: i.fields.getStringSelectValues('copy')[0], ...(rank && { rank: Number(rank) }) }, i.user.id);
    return show(i, group(i, ctx, g.name));
  },
  delg(i, ctx, name) {
    const { L } = ctx;
    const g = groupInfo(ctx, name);
    return show(i, wrap(ctx, [
      text(`### ${L('Delete', 'Usunąć')} ${plain(g.label)}?\n${L(`Its ${g.members.length} member(s) go back to "everyone"; its rules and limits are deleted.`, `Członkowie (${g.members.length}) wrócą do "everyone", a reguły i limity grupy znikną.`)}`),
      row(button(L('Delete', 'Usuń'), `access:delgy:${name}`, 'danger'), button(L('Back', 'Wróć'), `access:back:g${name}:${ctx.bot}`)),
    ]));
  },
  delgy(i, ctx, name) { ctx.access.removeGroup(name, i.user.id); return show(i, overview(i, ctx)); },
};

// The core lets only the owner in; this is the second lock on the door.
const guard = (i, ctx) => { if (i.user.id !== ctx.config.ownerId) throw new Error('owner only'); };

module.exports = {
  name: 'access',
  description: 'Who may use the bots: groups, bans, rules, limits, switches, panic',
  commands: [
    {
      name: 'access', ...desc('Who may use the bots: groups, bans, limits', 'Kto może używać botów: grupy, bany, limity'), default_member_permissions: '0',
      options: [{ type: 6, name: 'user', ...desc('Open this person (empty: overview)', 'Otwórz tę osobę (puste: przegląd)') }],
    },
    { type: 2, name: MENU, default_member_permissions: '0' },
  ],

  async execute(i, ctx) {
    guard(i, ctx);
    const user = i.commandName === MENU ? i.targetUser : i.options.getUser('user');
    return show(i, user ? person(i, ctx, user.id) : overview(i, ctx));
  },

  async components(i, ctx) {
    guard(i, ctx);
    const [, action, ...args] = i.customId.split(':');
    if (!Object.hasOwn(actions, action)) throw new Error('unknown action');
    await actions[action](i, ctx, ...args);
  },
};
