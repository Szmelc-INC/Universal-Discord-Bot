'use strict';
// /remind: a message to oneself, later. Delivered where it was set, pinging only
// the person who set it. Kept in one file per bot: both bots share dataDir.
const fs = require('node:fs');
const path = require('node:path');
const { text, small, card, show, desc, code, plain, clip, oneLine } = require('../src/ui');
const { writeJson, newId } = require('../src/store');
const { Refusal } = require('../src/policy');

const MAX = 20; // per person
const YEAR = 365 * 864e5;
const TRIES = 5;
const RETRY = 5 * 60e3;

let items = null; // read on first use: { id, user: { id, name, display }, place, text, at, made, tries?, next? }
let sending = null;

const fileOf = ctx => path.join(ctx.dataDir, `${ctx.bot}.json`);
const save = ctx => writeJson(fileOf(ctx), items);
// A broken file makes every use fail instead of being overwritten.
function load(ctx) {
  if (items) return;
  try { items = JSON.parse(fs.readFileSync(fileOf(ctx), 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; items = []; }
}
const mine = actor => items.filter(r => r.user.id === actor.id).sort((a, b) => a.at - b.at);
const stamp = (ms, style) => `<t:${Math.floor(ms / 1000)}:${style}>`;

// 10m, 1h30m, 3d · 18:30 (the next one) · 2026-12-31 18:30, in the time zone of
// the host. -> ms, or null when it is not a time.
function parseWhen(s, now = Date.now()) {
  s = s.trim().toLowerCase();
  const rel = /^(?=\d)(?:(\d{1,3})\s*d)?\s*(?:(\d{1,4})\s*h)?\s*(?:(\d{1,6})\s*m(?:in)?)?$/.exec(s);
  if (rel) return now + (Number(rel[1] || 0) * 1440 + Number(rel[2] || 0) * 60 + Number(rel[3] || 0)) * 60e3;
  const abs = /^(?:(\d{4})-(\d{1,2})-(\d{1,2})[ t]+)?(\d{1,2}):(\d{2})$/.exec(s);
  if (!abs) return null;
  const [y, mo, d, h, mi] = abs.slice(1).map(Number);
  if (h > 23 || mi > 59) return null;
  if (abs[1]) {
    const t = new Date(y, mo - 1, d, h, mi);
    return t.getMonth() === mo - 1 && t.getDate() === d ? t.getTime() : null; // no 31 February
  }
  const t = new Date(now);
  t.setHours(h, mi, 0, 0);
  if (t.getTime() <= now) { t.setDate(t.getDate() + 1); t.setHours(h, mi, 0, 0); }
  return t.getTime();
}

function add(i, ctx) {
  const { L } = ctx;
  const actor = ctx.actor(i);
  const now = Date.now();
  const at = parseWhen(i.options.getString('when'), now);
  if (at === null) throw new Refusal(L('I do not understand this time. Examples: 10m, 2h, 3d, 18:30, 2026-12-31 18:30', 'Nie rozumiem tego czasu. Przykłady: 10m, 2h, 3d, 18:30, 2026-12-31 18:30'));
  if (at <= now) throw new Refusal(L('This time has passed.', 'Ten czas już minął.'));
  if (at > now + YEAR) throw new Refusal(L('At most one year ahead.', 'Najwyżej rok naprzód.'));
  if (mine(actor).length >= MAX) throw new Refusal(L(`You already have ${MAX} reminders. Cancel one first.`, `Masz już ${MAX} przypomnień. Najpierw któreś anuluj.`));
  const { id, name, display, place } = actor;
  const r = { id: newId('r'), user: { id, name, display }, place: { ...place }, text: clip(i.options.getString('text'), 1000), at, made: now };
  items.push(r);
  save(ctx);
  return `### ${L('Reminder set', 'Przypomnienie ustawione')}\n${stamp(at, 'f')} (${stamp(at, 'R')}) · ${code(r.id)}\n${plain(r.text)}`;
}

function list(ctx, actor) {
  const own = mine(actor);
  return `### ${ctx.L('Your reminders', 'Twoje przypomnienia')} · ${own.length}\n${own.map(r => `${code(r.id)} ${stamp(r.at, 'f')} · ${plain(clip(oneLine(r.text), 60))}`).join('\n') || ctx.L('None.', 'Brak.')}`;
}

function cancel(ctx, actor, id) {
  const r = mine(actor).find(x => x.id === id);
  if (!r) throw new Refusal(ctx.L('You have no such reminder.', 'Nie masz takiego przypomnienia.'));
  items = items.filter(x => x !== r);
  save(ctx);
  return `### ${ctx.L('Cancelled', 'Anulowano')}\n${plain(r.text)}`;
}

// Still on the server and able to see the channel.
async function present(ctx, { user, place }) {
  if (place.dm) return true;
  const channel = await ctx.core.resolveTarget(place.channelId);
  const member = await channel.guild.members.fetch({ user: user.id, force: true }).catch(e => { if (e.code === 10007) return null; throw e; }); // Unknown Member
  return !!member && !!channel.permissionsFor(member)?.has('ViewChannel');
}

async function deliver(ctx, now) {
  load(ctx);
  for (const r of items.filter(x => (x.next ?? x.at) <= now)) {
    const { guildId, guildName, channelId, channelName, parentId } = r.place;
    const who = { userId: r.user.id, bot: ctx.bot, guildId, channelId, parentId };
    if (ctx.access.decide(who, 'tools').why === 'panic') continue; // passes; they get it afterwards
    // Off the list first: better lost in a crash than sent again and again.
    items = items.filter(x => x !== r);
    save(ctx);
    try {
      const actor = ctx.access.actor({ ...who, name: r.user.name, display: r.user.display, guildName, channelName, via: 'command' });
      if (!actor.can('chat') || !actor.can('tools') || !await present(ctx, r)) { ctx.log(`${r.id} dropped: ${r.user.id} may not use the bot there any more`); continue; }
      const surface = await ctx.surface(channelId, actor);
      await surface.post(card([
        text(`### ${ctx.L('Reminder', 'Przypomnienie')}\n<@${r.user.id}> ${plain(r.text)}`), small(`${ctx.L('set', 'ustawione')} ${stamp(r.made, 'f')}`),
      ], { color: ctx.settings.get('accentColor', { bot: ctx.bot }) }), { mention: r.user.id });
    } catch (e) {
      const tries = (r.tries || 0) + 1;
      ctx.log(`${r.id}: ${e.message}${tries < TRIES ? '' : ', given up'}`);
      if (tries < TRIES) { items.push({ ...r, tries, next: now + RETRY }); save(ctx); }
    }
  }
}

// One round at a time: a slow one must not overlap with the next.
function check(ctx, now = Date.now()) { return (sending ||= deliver(ctx, now).catch(e => ctx.log(e.message)).finally(() => { sending = null; })); }

module.exports = {
  name: 'remind',
  description: 'Personal reminders',
  access: { commands: { remind: 'tools' } },
  commands: [{
    name: 'remind', ...desc('Reminders for yourself', 'Przypomnienia dla siebie'),
    options: [
      {
        type: 1, name: 'me', ...desc('Set a reminder', 'Ustaw przypomnienie'),
        options: [
          { type: 3, name: 'when', ...desc('10m, 2h, 3d, 18:30 or 2026-12-31 18:30 (Polish time)', '10m, 2h, 3d, 18:30 albo 2026-12-31 18:30 (czas polski)'), required: true, max_length: 30 },
          { type: 3, name: 'text', ...desc('What to remind you of', 'O czym przypomnieć'), required: true, max_length: 1000 },
        ],
      },
      { type: 1, name: 'list', ...desc('Your reminders', 'Twoje przypomnienia') },
      { type: 1, name: 'cancel', ...desc('Cancel a reminder', 'Anuluj przypomnienie'), options: [{ type: 3, name: 'id', ...desc('Which one', 'Które'), required: true, autocomplete: true }] },
    ],
  }],

  async execute(i, ctx) {
    load(ctx);
    const actor = ctx.actor(i);
    const sub = i.options.getSubcommand();
    const out = sub === 'me' ? add(i, ctx) : sub === 'cancel' ? cancel(ctx, actor, i.options.getString('id')) : list(ctx, actor);
    await show(i, card([text(out)], { color: ctx.settings.get('accentColor', { bot: ctx.bot }) }));
  },
  async autocomplete(i, ctx) {
    load(ctx);
    const q = i.options.getFocused().toLowerCase();
    await i.respond(mine(ctx.actor(i)).filter(r => `${r.id} ${r.text}`.toLowerCase().includes(q)).map(r => ({ name: clip(`${r.id} · ${new Date(r.at).toLocaleString('pl')} · ${oneLine(r.text)}`, 100), value: r.id })));
  },

  init(ctx) {
    ctx.setInterval(() => check(ctx), 15e3).unref();
  },
  dispose() { return sending; }, // the next instance reads the file this round still writes
  parseWhen, check,
};
