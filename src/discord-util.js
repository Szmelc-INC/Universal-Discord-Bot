'use strict';
// Small helpers shared by the core and modules. No client state here.

const MAX_CONTENT = 2000;

// Split text into Discord-sized chunks, preferring newline boundaries.
function splitText(text, max = MAX_CONTENT) {
  const out = [];
  let rest = String(text ?? '');
  while (rest.length > max) {
    let cut = rest.lastIndexOf('\n', max);
    if (cut < max / 2) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, '');
  }
  if (rest.length || !out.length) out.push(rest);
  return out;
}

function serializeMessage(m, botId) {
  return {
    id: m.id,
    ts: m.createdAt?.toISOString?.() ?? null,
    kind: m.guildId ? 'guild' : 'dm',
    guildId: m.guildId ?? null,
    channelId: m.channelId,
    channelName: m.channel?.name ?? null,
    author: { id: m.author?.id, name: m.author?.username, bot: !!m.author?.bot },
    content: m.content ?? '',
    attachments: [...(m.attachments?.values?.() ?? [])].map(a => ({ name: a.name, url: a.url, size: a.size })),
    embeds: m.embeds?.length ?? 0,
    replyTo: m.reference?.messageId ?? null,
    mentionsBot: botId ? !!m.mentions?.users?.has?.(botId) : false,
  };
}

// --since accepts a snowflake, an ISO date, or a relative duration (90s, 10m, 2h, 1d).
const DISCORD_EPOCH = 1420070400000n;
function sinceToSnowflake(since, now = Date.now()) {
  if (since === undefined || since === null || since === '') return null;
  const s = String(since);
  if (/^\d{15,22}$/.test(s)) return s;
  let ms;
  const rel = /^(\d+)\s*(s|m|h|d)$/.exec(s);
  if (rel) ms = now - Number(rel[1]) * { s: 1e3, m: 6e4, h: 36e5, d: 864e5 }[rel[2]];
  else ms = Date.parse(s);
  if (!Number.isFinite(ms)) throw new Error(`cannot parse --since "${s}" (snowflake, ISO date or 10m/2h/1d)`);
  return ((BigInt(Math.floor(ms)) - DISCORD_EPOCH) << 22n).toString();
}

module.exports = { splitText, serializeMessage, sinceToSnowflake, MAX_CONTENT };
