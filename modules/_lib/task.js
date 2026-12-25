'use strict';
// Shared by the modules that start a run with a ready-made instruction: /ask,
// /tldr, /translate, /crew and the message menu. What other people wrote never
// goes into the instruction: hand it over as `quoted` or `context`.
const { small, text, card, plain, clip } = require('../../src/ui');
const { Refusal } = require('../../src/policy');
const { textOf, writer } = require('../session');

const CHANNEL_CHARS = 12000; // all messages of one summary; web AIs refuse much longer inputs

// Shows what was asked, then starts the run as a reply to that. fetch: async ()
// => { context, quoted } for what takes longer than Discord waits for a reply;
// null = there is nothing to work on.
async function start(i, ctx, { title, shown, note, prompt, fetch, ...request }) {
  const actor = ctx.actor(i);
  if (actor.owner) request.hostPath = '-'; // never the owner's default directory
  ctx.harness.vet(actor, { ...request, prompt });
  ctx.harness.room(actor); // a refusal should not leave a card behind
  const head = extra => card([small(title), shown && text(clip(plain(shown), 3500)), extra && text(extra), note && small(note)], { color: ctx.settings.get('mutedColor', { bot: ctx.bot }) });
  await i.reply(head());
  const got = fetch ? await fetch() : {};
  if (!got) return i.editReply(head(ctx.L('There is nothing to read here.', 'Nie ma tu nic do przeczytania.')));
  const { id } = await i.fetchReply();
  return ctx.harness.submit({ actor, surface: await ctx.surface(i.channelId, actor), prompt, replyTo: id, ...request, ...got });
}

const leaves = ctx => ctx.L('The text goes to AI models on other companies\' web sites.', 'Tekst trafia do modeli AI na stronach innych firm.');

// The channel the person is in, if they may read its history themselves. We can
// see more than they do, so our own rights say nothing.
async function readable(i, ctx) {
  const channel = i.channel ?? await ctx.client.channels.fetch(i.channelId).catch(() => null);
  if (channel && (!i.guildId || channel.permissionsFor?.(i.member)?.has(['ViewChannel', 'ReadMessageHistory']))) return channel;
  throw new Refusal(ctx.L('You cannot read the history of this channel.', 'Nie możesz czytać historii tego kanału.'));
}

const when = m => m.createdAt?.toISOString?.() ?? m.timestamp;

// Everything readable in a message, forwarded ones included.
const body = m => [textOf(m), ...[...(m.messageSnapshots?.values?.() ?? [])].map(textOf).filter(Boolean).map(t => `[forwarded, author unknown]\n${t}`)].filter(Boolean).join('\n');

const quote = (m, ctx) => ({ text: body(m), from: writer(m, ctx), at: when(m) });

// Messages for a context block, oldest first. The newest win when it gets too long.
function digest(messages, ctx) {
  const out = [];
  let left = CHANNEL_CHARS;
  for (const m of [...messages].sort((a, b) => (BigInt(a.id) < BigInt(b.id) ? 1 : -1))) {
    if (m.system) continue;
    const files = [...(m.attachments?.values?.() ?? [])].map(a => `[file: ${clip(a.name, 60)}]`);
    const said = clip([body(m), ...files].filter(Boolean).join('\n'), m.author?.bot ? 400 : 1000); // bots talk a lot
    if (!said) continue;
    if ((left -= said.length) < 0) break;
    out.unshift({ from: writer(m, ctx), at: when(m), text: said });
  }
  return out;
}

module.exports = { start, leaves, readable, quote, digest, CHANNEL_CHARS };
