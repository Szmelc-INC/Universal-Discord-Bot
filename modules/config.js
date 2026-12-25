'use strict';
// /config: every runtime setting, per bot or for all bots. Identity, tokens,
// allowlists and host mounts are not settings; they only exist in config.json.
const ui = require('../src/ui');
const { SCHEMA, GROUPS } = require('../src/settings');
const { modelSelects, suggestModels, suggestPaths } = require('./_lib/pickers');

const { text, small, sep, row, button, option, select, card, show, desc, code, clip } = ui;
const MODEL_KEYS = ['model', 'guestModel'];
// guestModel only offers what guests may use; settings refuse the rest.
const offer = (ctx, key) => (key === 'guestModel' ? id => ctx.models.forGuests(id) : undefined);
const SOURCES = { bot: ['this bot', 'ten bot'], global: ['all bots', 'wszystkie boty'], 'config.json': ['config.json', 'config.json'], default: ['default', 'domyślne'] };
const TITLES = { agent: ['Agent', 'Agent'], guests: ['Guests', 'Goście'], tools: ['Tools', 'Narzędzia'], sandbox: ['Sandbox', 'Sandbox'], ui: ['Interface', 'Interfejs'] };
const format = v => (Array.isArray(v) ? (v.length ? v.join(', ') : '—') : typeof v === 'boolean' ? (v ? 'on' : 'off') : v === '' ? '—' : String(v));
const colorOf = ctx => ctx.settings.get('accentColor', { bot: ctx.bot });
const scopeOf = (ctx, scope) => (scope === 'global' ? 'global' : ctx.bot);

function group(ctx, name, scope = 'bot') {
  const { L } = ctx;
  if (!GROUPS.includes(name)) name = GROUPS[0];
  const keys = Object.keys(SCHEMA).filter(k => SCHEMA[k].group === name);
  return card([
    text(`### ${L('Settings', 'Ustawienia')} · ${L(...TITLES[name])}`),
    text(keys.map(k => `**${k}** ${code(format(ctx.settings.get(k, { bot: ctx.bot })), 70)}\n-# ${L(SCHEMA[k].en, SCHEMA[k].pl)} · ${L(...SOURCES[ctx.settings.source(k, ctx.bot)])}`).join('\n')),
    sep(),
    select(`config:key:${scope}`, L('Change a setting…', 'Zmień ustawienie…'), keys.map(k => option(k, k, L(SCHEMA[k].en, SCHEMA[k].pl)))),
    row(...GROUPS.map(g => button(L(...TITLES[g]), `config:g:${g}:${scope}`, g === name ? 'primary' : 'secondary'))),
    row(button(`${L('Apply to', 'Dotyczy')}: ${scope === 'global' ? L('all bots', 'wszystkich botów') : ctx.bot}`, `config:g:${name}:${scope === 'global' ? 'bot' : 'global'}:s`)),
  ], { color: colorOf(ctx) });
}

function detail(ctx, key, scope) {
  const { L } = ctx;
  const s = SCHEMA[key];
  if (!s) throw new Error(`unknown setting "${key}"`);
  if (s.global) scope = 'global';
  const cur = ctx.settings.get(key, { bot: ctx.bot });
  const opts = s.type === 'bool' ? ['on', 'off'] : s.choices;
  return card([
    text(`### ${key}\n${L(s.en, s.pl)}`),
    text(`${L('Now', 'Teraz')}: ${ui.fence(clip(format(cur), 1500))}`),
    small(`${L('Source', 'Źródło')}: ${L(...SOURCES[ctx.settings.source(key, ctx.bot)])} · ${L('default', 'domyślnie')}: ${code(format(s.def), 200)}${s.type === 'int' ? ` · ${s.min}–${s.max}` : ''}`),
    ...(MODEL_KEYS.includes(key) ? modelSelects(ctx, `config:v:${key}:${scope}`, cur, offer(ctx, key)) : []),
    opts && select(`config:v:${key}:${scope}`, L('Choose…', 'Wybierz…'), opts.map(o => option(o, o, undefined, { default: o === format(cur) }))),
    row(
      s.type !== 'bool' && !s.choices && button(L('Edit', 'Edytuj'), `config:e:${key}:${scope}`, 'primary'),
      button(L('Reset', 'Resetuj'), `config:r:${key}:${scope}`),
      button(L('Back', 'Wróć'), `config:g:${s.group}:${scope}`),
    ),
    small(`${L('Applies to', 'Dotyczy')}: ${scope === 'global' ? L('all bots', 'wszystkich botów') : ctx.bot}`),
  ], { color: colorOf(ctx) });
}

const actions = {
  async g(i, ctx, name, scope) { await show(i, group(ctx, name, scope)); },
  async key(i, ctx, scope) { await show(i, detail(ctx, i.values[0], scope)); },
  async v(i, ctx, key, scope) { ctx.settings.set(key, i.values[0], scopeOf(ctx, scope)); await show(i, detail(ctx, key, scope)); },
  async r(i, ctx, key, scope) { ctx.settings.reset(key, scopeOf(ctx, scope)); await show(i, detail(ctx, key, scope)); },
  async e(i, ctx, key, scope) {
    const s = SCHEMA[key];
    const cur = ctx.settings.get(key, { bot: ctx.bot });
    await i.showModal(ui.modal(`config:m:${key}:${scope}`, key, ui.field(key, ui.input('value', { long: !!s.long, required: false, value: Array.isArray(cur) ? cur.join('\n') : String(cur) }), ctx.L(s.en, s.pl))));
  },
  async m(i, ctx, key, scope) { ctx.settings.set(key, i.fields.getTextInputValue('value'), scopeOf(ctx, scope)); await show(i, detail(ctx, key, scope)); },
};

module.exports = {
  name: 'config',
  description: 'Settings: model, effort, reply mode, tools, sandbox limits, language, colors',
  commands: [{
    name: 'config', ...desc('View and change settings', 'Zobacz i zmień ustawienia'),
    options: [
      { type: 3, name: 'key', ...desc('Setting (empty opens the panel)', 'Ustawienie (puste otwiera panel)'), autocomplete: true },
      { type: 3, name: 'value', ...desc('New value; "reset" restores the default', 'Nowa wartość; "reset" przywraca domyślną'), max_length: 4000, autocomplete: true },
      { type: 3, name: 'scope', ...desc('Who it applies to (default: this bot)', 'Kogo dotyczy (domyślnie: ten bot)'), choices: [{ name: 'this bot', value: 'bot' }, { name: 'all bots', value: 'global' }] },
    ],
  }],

  async execute(i, ctx) {
    const key = i.options.getString('key');
    const value = i.options.getString('value');
    const scope = i.options.getString('scope') || 'bot';
    if (!key) return show(i, group(ctx, 'agent', scope));
    if (value === 'reset') ctx.settings.reset(key, scopeOf(ctx, scope));
    else if (value !== null) ctx.settings.set(key, value, scopeOf(ctx, scope));
    return show(i, detail(ctx, key, scope));
  },

  async autocomplete(i, ctx) {
    const f = i.options.getFocused(true);
    const q = f.value.toLowerCase();
    if (f.name === 'value') {
      const key = i.options.getString('key');
      const s = SCHEMA[key];
      if (MODEL_KEYS.includes(key)) return i.respond(suggestModels(ctx, f.value, offer(ctx, key)));
      if (key === 'hostPath') return i.respond(suggestPaths(ctx, f.value));
      return i.respond((s?.type === 'bool' ? ['on', 'off'] : s?.choices || []).concat(s ? ['reset'] : []).filter(v => v.includes(q)).map(v => ({ name: v, value: v })));
    }
    return i.respond(Object.entries(SCHEMA).filter(([k, s]) => `${k} ${s.en} ${s.pl}`.toLowerCase().includes(q)).slice(0, 25)
      .map(([k]) => ({ name: clip(`${k} = ${format(ctx.settings.get(k, { bot: ctx.bot }))}`, 100), value: k })));
  },

  async components(i, ctx) {
    const [, action, ...args] = i.customId.split(':');
    if (!Object.hasOwn(actions, action)) throw new Error('unknown action');
    await actions[action](i, ctx, ...args);
  },
};
