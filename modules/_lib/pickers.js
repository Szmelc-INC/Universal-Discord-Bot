'use strict';
// Model and directory pickers shared by /new, /config and the session panel.
const { option, select, clip } = require('../../src/ui');
const { engineOf } = require('../../src/models');
const { tilde } = require('../../src/hostpath');

const about = (ctx, m) => (m.aboutPl ? ctx.L(m.about, m.aboutPl) : m.about) || m.id;
const toOption = (ctx, m, cur) => option(m.label, m.id, about(ctx, m), { default: m.id === cur });
// The current model stays selectable even when it is not on the list.
const withCurrent = (ctx, list, cur, engine) => (cur && engineOf(cur) === engine && !list.some(m => m.id === cur) ? [ctx.models.get(cur), ...list] : list);

// Three menus, so that nothing falls off Discord's limit of 25 options each.
function modelSelects(ctx, id, cur) {
  const claude = withCurrent(ctx, ctx.models.list('claude'), cur, 'claude');
  const wrapi = withCurrent(ctx, ctx.models.list('wrapi'), cur, 'wrapi');
  const team = m => /^wrapi:(auto|chain\/)/.test(m.id);
  return [
    ['c', 'Claude', claude],
    ['t', ctx.L('WRAPI: automatic and crews', 'WRAPI: automat i ekipy'), wrapi.filter(team)],
    ['w', ctx.L('WRAPI: single sites', 'WRAPI: pojedyncze strony'), wrapi.filter(m => !team(m))],
  ].filter(([, , list]) => list.length).map(([key, title, list]) => select(`${id}:${key}`, `${title} (${list.length})`, list.map(m => toOption(ctx, m, cur))));
}

// One menu for forms: the engine this bot uses comes first.
function modelOptions(ctx) {
  const first = engineOf(ctx.settings.get('model', { bot: ctx.bot }));
  const [a, b] = first === 'claude' ? ['claude', 'wrapi'] : ['wrapi', 'claude'];
  const other = ctx.models.list(b).slice(0, 9);
  return [...ctx.models.list(a).slice(0, 25 - other.length), ...other].map(m => toOption(ctx, m));
}

const suggestModels = (ctx, q) => ctx.models.search(q).map(m => ({ name: clip(`${m.label} · ${about(ctx, m)}`, 100), value: m.id }));

function suggestPaths(ctx, q) {
  const recent = ctx.sandboxes.list().filter(b => b.host).map(b => b.host.path);
  return ctx.hostPaths.complete(q, recent.map(tilde)).filter(p => p.length <= 100).map(p => ({ name: p, value: p }));
}

module.exports = { modelSelects, modelOptions, suggestModels, suggestPaths };
