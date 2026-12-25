'use strict';
// Discord Components V2 building blocks as plain API JSON (discord.js accepts
// it as is). Limits that matter: 4000 characters of text and 40 components per
// message, 25 select options, 5 buttons per row, custom_id <= 100.
const { MessageFlags } = require('discord.js');

const V2 = MessageFlags.IsComponentsV2;
const EPHEMERAL = MessageFlags.Ephemeral;
const TEXT_BUDGET = 3900;
const STYLE = { primary: 1, secondary: 2, success: 3, danger: 4, link: 5 };

const clip = (s, n) => { s = String(s ?? ''); return s.length <= n ? s : `${s.slice(0, Math.max(0, n - 1))}…`; };
const oneLine = s => String(s ?? '').replace(/\s+/g, ' ').trim();
// Inline code that cannot be broken out of.
const code = (s, n = 200) => `\`${clip(oneLine(s), n).replace(/`/g, 'ˋ') || ' '}\``;
const fence = (s, lang = '') => `\`\`\`${lang}\n${String(s).replace(/```/g, 'ˋˋˋ') || ' '}\n\`\`\``;
// Plain text that must not turn into markdown, mentions or links.
const plain = s => String(s ?? '').replace(/([\\*_~`|>#[\]()<@-])/g, '\\$1');

const text = content => ({ type: 10, content: clip(content, TEXT_BUDGET) || '​' });
const small = content => text(String(content).split('\n').map(l => `-# ${l}`).join('\n'));
const sep = (divider = true, spacing = 1) => ({ type: 14, divider, spacing });
const row = (...components) => ({ type: 1, components: components.flat().filter(Boolean).slice(0, 5) });
const button = (label, id, style = 'secondary', extra = {}) => ({ type: 2, label: clip(label, 80), custom_id: id, style: STYLE[style], ...extra });
const link = (label, url) => ({ type: 2, label: clip(label, 80), url, style: STYLE.link });
const option = (label, value, description, extra = {}) => ({ label: clip(label, 100) || '-', value: String(value), ...(description && { description: clip(oneLine(description), 100) }), ...extra });
const select = (id, placeholder, options, extra = {}) => ({ type: 1, components: [{ type: 3, custom_id: id, placeholder: clip(placeholder, 150), options: options.slice(0, 25), ...extra }] });
const section = (content, accessory) => ({ type: 9, components: [text(content)], accessory });
const thumb = url => ({ type: 11, media: { url } });
const gallery = (...urls) => ({ type: 12, items: urls.map(url => ({ media: { url } })) });
const file = name => ({ type: 13, file: { url: `attachment://${name}` } });

const colorInt = hex => parseInt(String(hex).slice(1), 16);
const container = (components, color) => ({ type: 17, ...(color && { accent_color: colorInt(color) }), components: components.flat().filter(Boolean) });

// card([...components], { color, files, ephemeral }) -> message payload
function card(components, { color, files, ephemeral = false } = {}) {
  return {
    flags: ephemeral ? V2 | EPHEMERAL : V2,
    components: [container(components, color)],
    ...(files?.length && { files }),
    allowedMentions: { parse: [], repliedUser: false },
  };
}

// Shows where a link leads: [label](https://x) becomes [label] https://x). For
// what guests make a bot say; same length, so no limit is exceeded.
const openLinks = v => (Array.isArray(v) ? v.map(openLinks) : !v || typeof v !== 'object' || Buffer.isBuffer(v) ? v
  : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === 'content' && typeof x === 'string' ? x.replace(/\]\((?=\s*<?\s*[a-z][a-z0-9+.-]*:)/gi, '] ') : k === 'components' || k === 'accessory' ? openLinks(x) : x])));

// Panels are private: opened as an ephemeral reply, then updated in place.
function show(i, payload) {
  const inPanel = i.isMessageComponent?.() && i.message.flags.has(EPHEMERAL);
  if (inPanel || (i.isModalSubmit?.() && i.isFromMessage?.() && i.message.flags.has(EPHEMERAL))) return i.update({ files: [], ...payload, flags: V2 });
  return i.reply({ ...payload, flags: V2 | EPHEMERAL });
}

// Modals: every input sits in a Label.
const field = (label, component, description) => ({ type: 18, label: clip(label, 45), ...(description && { description: clip(description, 100) }), component });
const input = (id, { long = false, value, placeholder, required = true, max = 4000 } = {}) => ({
  type: 4, custom_id: id, style: long ? 2 : 1, required, max_length: max, ...(value && { value: String(value).slice(0, max) }), ...(placeholder && { placeholder: clip(placeholder, 100) }),
});
const pick = (id, options, { required = false, placeholder } = {}) => ({ type: 3, custom_id: id, required, options: options.slice(0, 25), ...(placeholder && { placeholder }) });
const upload = (id, { max = 5 } = {}) => ({ type: 19, custom_id: id, min_values: 0, max_values: max, required: false });
const modal = (id, title, ...fields) => ({ custom_id: id, title: clip(title, 45), components: fields.flat().filter(Boolean) });

// Split markdown into chunks; a code fence cut in half is closed and reopened.
function splitMarkdown(md, max = 3400) {
  const out = [];
  let rest = String(md ?? '').trim();
  let open = null;
  while (rest) {
    const prefix = open !== null ? `\`\`\`${open}\n` : '';
    const room = max - prefix.length - 4;
    let cut = rest.length;
    if (rest.length > room) {
      cut = rest.lastIndexOf('\n\n', room);
      if (cut < room / 2) cut = rest.lastIndexOf('\n', room);
      if (cut < room / 2) cut = rest.lastIndexOf(' ', room);
      if (cut < room / 2) cut = room;
    }
    const piece = rest.slice(0, cut);
    rest = rest.slice(cut).replace(/^\n+/, '');
    for (const m of piece.matchAll(/^\s*```([\w+-]*)/gm)) open = open === null ? m[1] : null;
    out.push(prefix + piece.trimEnd() + (open !== null ? '\n```' : ''));
  }
  return out.length ? out : [''];
}

// L('English', 'Polski'): both texts live next to each other, so neither can
// go missing.
const lang = locale => (en, pl) => (locale === 'pl' && pl !== undefined ? pl : en);
const desc = (en, pl) => ({ description: clip(en, 100), description_localizations: { pl: clip(pl, 100) } });

const duration = ms => { const s = Math.round(ms / 1000); return s < 60 ? `${s}s` : s < 3600 ? `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s` : `${Math.floor(s / 3600)}h${String(Math.floor(s % 3600 / 60)).padStart(2, '0')}m`; };
const bytes = n => (n === null ? '? B' : n < 1024 ? `${n} B` : n < 1 << 20 ? `${(n / 1024).toFixed(1)} KB` : n < 1 << 30 ? `${(n / (1 << 20)).toFixed(1)} MB` : `${(n / (1 << 30)).toFixed(2)} GB`);
const tokens = n => (n < 1000 ? String(n) : n < 1e6 ? `${(n / 1000).toFixed(1)}k` : `${(n / 1e6).toFixed(2)}M`);
const ago = iso => `<t:${Math.floor(Date.parse(iso) / 1000)}:R>`;

// Pick server members; the ids arrive in i.values.
const userSelect = (id, placeholder, extra = {}) => ({ type: 1, components: [{ type: 5, custom_id: id, placeholder: clip(placeholder, 150), ...extra }] });

module.exports = {
  V2, EPHEMERAL, TEXT_BUDGET, clip, oneLine, code, fence, plain, text, small, sep, row, button, link, option, select, section, thumb, gallery, file,
  container, card, openLinks, show, field, input, pick, upload, modal, splitMarkdown, lang, desc, duration, bytes, tokens, ago, userSelect,
};
