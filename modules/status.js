'use strict';
// /status: bots, runs, sandboxes and Claude usage on one card.
const ui = require('../src/ui');

const { text, small, sep, row, button, card, show, desc, code, clip, plain } = ui;
const bar = pct => { const n = Math.round(Math.min(Math.max(pct, 0), 100) / 5); return `\`${'█'.repeat(n)}${'░'.repeat(20 - n)}\` ${Math.round(pct)}%`; };

async function panel(ctx) {
  const { L } = ctx;
  const s = await ctx.app.status();
  const runs = [...ctx.harness.running.values()];
  const sites = ctx.models.list('wrapi').filter(m => m.status);
  const cooling = sites.filter(m => m.status !== 'ok');
  return card([
    text(`### ${L('Status', 'Status')}`),
    text(s.bots.map(b => `**${plain(b.tag)}** ${code(b.model)} · ${b.wsPingMs < 0 ? '–' : `${b.wsPingMs} ms`}${b.messageContentIntent ? '' : ` · ${L('no message content intent', 'brak intentu treści')}`}`).join('\n')),
    small(`${L('up', 'działa')} ${ui.duration(s.uptimeSec * 1000)} · pid ${s.pid}${s.systemd ? ' · systemd' : ''}`),
    sep(),
    text(`**${L('Runs', 'Przebiegi')}** ${runs.length}/${ctx.settings.get('maxConcurrent')} · ${L('queued', 'w kolejce')} ${s.harness.queued} · ${L('sessions', 'sesje')} ${s.harness.sessions}\n${runs.map(r => `▸ ${code(r.s.id)} ${clip(plain(r.s.title), 60)} · <t:${Math.floor(r.live.at / 1000)}:R>`).join('\n')}`.trim()),
    text(`**${L('Sandboxes', 'Sandboxy')}** ${s.sandboxes.running} ${L('running', 'działa')} / ${s.sandboxes.total}`),
    sites.length > 0 && text(`**WRAPI** ${sites.length - cooling.length} ${L('sites ready', 'stron gotowych')}${cooling.length ? ` · ${L('resting', 'odpoczywa')}: ${cooling.map(m => plain(m.label)).join(', ').slice(0, 300)}` : ''}`),
    s.budget && text(`**Claude**\n5h ${bar(s.budget.h5)}\n7d ${bar(s.budget.d7)}\n-# ${clip(plain(s.budget.reason), 200)}${s.budget.stale ? ` · ${L('old data', 'stare dane')}` : ''}`),
    sep(),
    row(button(L('Refresh', 'Odśwież'), 'status:refresh', 'primary'), button(L('Sessions', 'Sesje'), 'session:list:0'), button(L('Sandboxes', 'Sandboxy'), 'sandbox:list:0'), button(L('Settings', 'Ustawienia'), 'config:g:agent:bot')),
  ], { color: ctx.settings.get('accentColor', { bot: ctx.bot }) });
}

// For guests: is it up, is there a line, what are my runs doing. Nothing about
// the machine, other people's sessions or the owner's usage.
function shortPanel(ctx, actor) {
  const { L } = ctx;
  const { harness } = ctx;
  const mine = [...harness.running.values(), ...harness.queue].filter(r => r.actor.id === actor.id);
  const guests = [...harness.running.values()].filter(r => r.guest).length;
  const places = ctx.settings.get('guestConcurrent') + ctx.settings.get('teamConcurrent');
  return card([
    text(`### ${L('Status', 'Status')} · ${plain(ctx.client.user.username)}`),
    text(`${L('Online', 'Działa')} · ${L('guest runs', 'przebiegi gości')} ${guests}/${places} · ${L('in line', 'w kolejce')} ${harness.queue.filter(r => r.guest).length}`),
    mine.length > 0 && text(mine.map(r => `▸ ${code(r.s.id)} ${clip(plain(r.s.title), 60)} · ${r.turn.status === 'queued' ? L('queued', 'w kolejce') : `<t:${Math.floor(r.live.at / 1000)}:R>`}`).join('\n')),
    row(button(L('Refresh', 'Odśwież'), 'status:refresh', 'primary'), actor.can('chat') && button(L('Sessions', 'Sesje'), 'session:list:0')),
  ], { color: ctx.settings.get('accentColor', { bot: ctx.bot }) });
}

const answer = async (i, ctx) => show(i, ctx.actor(i).owner ? await panel(ctx) : shortPanel(ctx, ctx.actor(i)));

module.exports = {
  name: 'status',
  description: 'Bots, runs, sandboxes and Claude usage',
  commands: [{ name: 'status', ...desc('Bots, runs, sandboxes, Claude usage', 'Boty, przebiegi, sandboxy, zużycie Claude') }],
  access: { commands: { status: 'status' }, components: { refresh: 'status' } },
  execute: answer,
  components: answer,
};
