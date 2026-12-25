'use strict';
// Runtime settings: everything that may be tuned from Discord (/config) or the
// host CLI (`agentbot config`). Layers, weakest first:
//   schema default < config.json settings < config.json bots.<name>.settings
//   < saved global < saved per bot < per session override
const fs = require('node:fs');
const { writeJson } = require('./store');

const TOOL = ['allow', 'ask', 'deny'];
const MODEL = /^(wrapi:(chain\/)?[a-z0-9][a-z0-9:-]{0,40}|[a-z0-9][a-z0-9.\-[\]]{1,63})$/;
const def = (group, type, value, en, pl, extra = {}) => ({ group, type, def: value, en, pl, ...extra });

const SCHEMA = {
  // agent
  model: def('agent', 'text', 'opus', 'Claude model or WRAPI site', 'Model Claude albo strona WRAPI', { pattern: MODEL }),
  effort: def('agent', 'enum', 'medium', 'Reasoning effort', 'Wysiłek rozumowania', { choices: ['low', 'medium', 'high', 'xhigh', 'max'] }),
  continueMode: def('agent', 'enum', 'clear', 'Reply: clear = fresh context + short handoff, resume = full transcript, auto = resume only while the cache is warm',
    'Reply: clear = czysty kontekst + krótki handoff, resume = pełna historia, auto = resume tylko gdy cache ciepły', { choices: ['clear', 'auto', 'resume'] }),
  resumeWindowMin: def('agent', 'int', 5, 'auto mode: minutes the prompt cache counts as warm', 'tryb auto: ile minut cache uznajemy za ciepły', { min: 1, max: 60 }),
  handoffChars: def('agent', 'int', 6000, 'Max size of the handoff after a clear (characters)', 'Maks. rozmiar handoffu po clear (znaki)', { min: 500, max: 40000 }),
  maxTurns: def('agent', 'int', 60, 'Max agent turns per run', 'Maks. liczba tur agenta na przebieg', { min: 1, max: 500 }),
  runTimeoutMin: def('agent', 'int', 30, 'Hard time limit per run (minutes)', 'Twardy limit czasu przebiegu (minuty)', { min: 1, max: 240 }),
  maxConcurrent: def('agent', 'int', 2, 'Runs at the same time, all bots together', 'Ile przebiegów naraz, wszystkie boty łącznie', { min: 1, max: 6, global: true }),
  budgetStopPct: def('agent', 'int', 90, 'Ask before starting a run when Claude usage is above this % (100 = never ask)', 'Pytaj przed startem, gdy zużycie limitu Claude przekracza ten % (100 = nigdy)', { min: 1, max: 100, global: true }),
  hostPath: def('agent', 'text', '', 'Host directory new sessions work in (empty: a sandbox of their own)', 'Katalog na hoście, w którym pracują nowe sesje (puste: własny sandbox)', { max: 500 }),
  hostAccess: def('agent', 'enum', 'read-write', 'Access to that host directory', 'Dostęp do tego katalogu na hoście', { choices: ['read-write', 'read-only'] }),
  persona: def('agent', 'text', '', 'Extra system prompt for this bot', 'Dodatkowy system prompt dla tego bota', { long: true, max: 4000 }),
  channelContext: def('agent', 'int', 0, 'Earlier channel messages passed along with a message on a server (guests: only with channel.read)',
    'Ile wcześniejszych wiadomości kanału dołączać do wiadomości na serwerze (goście: tylko z channel.read)', { min: 0, max: 20 }),
  // guests
  guestModel: def('guests', 'text', 'wrapi:auto', 'Model for guests who may not choose one', 'Model dla gości, którzy nie mogą wybierać', { pattern: MODEL }),
  guestPersona: def('guests', 'text', '', 'Extra system prompt for runs of guests (they can make the bot repeat it)', 'Dodatkowy system prompt dla gości (mogą go z bota wyciągnąć)', { long: true, max: 4000 }),
  guestNetAllow: def('guests', 'list', [
    'registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org',
    'crates.io', '*.crates.io', 'proxy.golang.org', 'sum.golang.org', 'nodejs.org',
  ], 'Domains guests with network may reach (own list; the owner\'s netAllow never applies to guests)',
  'Domeny dostępne gościom z siecią (osobna lista; netAllow właściciela nigdy nie dotyczy gości)', { pattern: /^(\*\.)?([a-z0-9-]+\.)+[a-z0-9-]{2,}$/, long: true }),
  teamConcurrent: def('guests', 'int', 2, 'Runs of the team (szmelc) at the same time, besides everybody else\'s', 'Ile przebiegów ekipy (szmelc) naraz, niezależnie od reszty', { min: 1, max: 6, global: true }),
  teamRunsPerHour: def('guests', 'int', 120, 'Runs per hour, the whole team together (0 = none)', 'Przebiegi na godzinę, cała ekipa łącznie (0 = wcale)', { min: 0, max: 1000, global: true }),
  guestConcurrent: def('guests', 'int', 2, 'Runs of other guests at the same time, besides everybody else\'s', 'Ile przebiegów pozostałych gości naraz, niezależnie od reszty', { min: 1, max: 6, global: true }),
  guestRunsPerHour: def('guests', 'int', 60, 'Runs per hour, all other guests together (0 = none)', 'Przebiegi na godzinę, wszyscy pozostali goście łącznie (0 = wcale)', { min: 0, max: 1000, global: true }),
  // tools
  toolExec: def('tools', 'enum', 'allow', 'Run commands inside the sandbox', 'Komendy wewnątrz sandboxa', { choices: TOOL }),
  toolWebSearch: def('tools', 'enum', 'allow', 'WebSearch tool', 'Narzędzie WebSearch', { choices: TOOL }),
  toolWebFetch: def('tools', 'enum', 'allow', 'WebFetch tool (public hosts only)', 'Narzędzie WebFetch (tylko publiczne hosty)', { choices: TOOL }),
  // sandbox
  netMode: def('sandbox', 'enum', 'ask', 'Sandbox network: off, ask (unknown domains need a click), open (any public host)',
    'Sieć sandboxa: off, ask (nowe domeny wymagają kliknięcia), open (każdy publiczny host)', { choices: ['off', 'ask', 'open'] }),
  netAllow: def('sandbox', 'list', [
    'registry.npmjs.org', 'pypi.org', 'files.pythonhosted.org', 'github.com', '*.githubusercontent.com', 'codeload.github.com',
    'crates.io', '*.crates.io', 'proxy.golang.org', 'sum.golang.org', 'nodejs.org',
  ], 'Domains allowed without asking (*.x = subdomains)', 'Domeny dozwolone bez pytania (*.x = subdomeny)', { pattern: /^(\*\.)?([a-z0-9-]+\.)+[a-z0-9-]{2,}$/, long: true }),
  execTimeoutSec: def('sandbox', 'int', 120, 'Default command timeout (seconds)', 'Domyślny timeout komendy (sekundy)', { min: 5, max: 3600 }),
  memoryMb: def('sandbox', 'int', 2048, 'Memory limit per sandbox (MB)', 'Limit pamięci na sandbox (MB)', { min: 128, max: 32768 }),
  cpuPct: def('sandbox', 'int', 200, 'CPU limit per sandbox (100 = one core)', 'Limit CPU na sandbox (100 = jeden rdzeń)', { min: 10, max: 3200 }),
  tasksMax: def('sandbox', 'int', 512, 'Process/thread limit per sandbox', 'Limit procesów/wątków na sandbox', { min: 16, max: 8192 }),
  idleStopMin: def('sandbox', 'int', 15, 'Stop an idle sandbox after (minutes); files stay', 'Zatrzymaj bezczynny sandbox po (minuty); pliki zostają', { min: 1, max: 1440, global: true }),
  // ui
  locale: def('ui', 'enum', 'en', 'Language of the interface', 'Język interfejsu', { choices: ['en', 'pl'] }),
  guildMentions: def('ui', 'bool', true, 'Also start sessions from @mentions on the server', 'Startuj sesje także z @wzmianek na serwerze'),
  showActivity: def('ui', 'bool', true, 'Show tool activity on the live card', 'Pokazuj aktywność narzędzi na żywej karcie'),
  liveEditMs: def('ui', 'int', 1800, 'Live card refresh interval (ms)', 'Odświeżanie żywej karty (ms)', { min: 1000, max: 15000 }),
  notifyAfterSec: def('ui', 'int', 25, 'Runs longer than this answer in a new message, so you get a notification', 'Dłuższe przebiegi odpowiadają nową wiadomością, żeby przyszło powiadomienie', { min: 0, max: 3600 }),
  maxCards: def('ui', 'int', 3, 'Longest answer in cards; anything above also comes as a .md file', 'Maks. liczba kart odpowiedzi; dłuższe przychodzą też jako .md', { min: 1, max: 8 }),
  accentColor: def('ui', 'text', '#105c5c', 'Card color', 'Kolor kart', { pattern: /^#[0-9a-f]{6}$/i }),
  dangerColor: def('ui', 'text', '#750f0f', 'Error / danger color', 'Kolor błędów i zagrożeń', { pattern: /^#[0-9a-f]{6}$/i }),
  mutedColor: def('ui', 'text', '#c0c0c0', 'Finished / secondary color', 'Kolor drugorzędny', { pattern: /^#[0-9a-f]{6}$/i }),
};

const GROUPS = ['agent', 'guests', 'tools', 'sandbox', 'ui'];

function coerce(key, value) {
  const s = SCHEMA[key];
  if (!s) throw new Error(`unknown setting "${key}"`);
  const bad = why => { throw new Error(`${key}: ${why}`); };
  if (s.type === 'bool') {
    if (typeof value === 'boolean') return value;
    if (/^(true|on|yes|1|tak)$/i.test(value)) return true;
    if (/^(false|off|no|0|nie)$/i.test(value)) return false;
    return bad('expected on or off');
  }
  if (s.type === 'int') {
    const n = Number(value);
    if (value === '' || !Number.isInteger(n) || n < s.min || n > s.max) bad(`expected a whole number ${s.min}..${s.max}`);
    return n;
  }
  if (s.type === 'enum') {
    if (!s.choices.includes(value)) bad(`expected one of ${s.choices.join(', ')}`);
    return value;
  }
  if (s.type === 'list') {
    const items = (Array.isArray(value) ? value : String(value).split(/[\s,]+/)).map(x => String(x).trim().toLowerCase()).filter(Boolean);
    if (items.length > 200) bad('too many items');
    for (const i of items) if (s.pattern && !s.pattern.test(i)) bad(`invalid item "${i}"`);
    return [...new Set(items)];
  }
  const v = String(value ?? '').trim();
  if (v.length > (s.max || 200)) bad(`too long (max ${s.max || 200})`);
  if (s.pattern && !s.pattern.test(v)) bad('invalid format');
  return v;
}

class Settings {
  // validators: extra checks that need the rest of the app, key -> fn(value)
  constructor({ file, config, validators = {} }) {
    this.file = file;
    this.validators = validators;
    this.base = this._clean(config.settings, 'config.json settings');
    this.botBase = Object.fromEntries(config.bots.map(b => [b.name, this._clean(b.settings, `config.json bots.${b.name}.settings`)]));
    let saved = {};
    try { saved = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw new Error(`${file}: ${e.message}`); }
    this.saved = { global: this._clean(saved.global, file), bots: {} };
    for (const [n, v] of Object.entries(saved.bots || {})) this.saved.bots[n] = this._clean(v, file);
  }

  _clean(obj, where) {
    const out = {};
    for (const [k, v] of Object.entries(obj || {})) {
      try { out[k] = coerce(k, v); } catch (e) { throw new Error(`${where}: ${e.message}`); }
    }
    return out;
  }

  get(key, { bot, overrides } = {}) {
    const s = SCHEMA[key];
    if (!s) throw new Error(`unknown setting "${key}"`);
    for (const layer of [overrides, !s.global && this.saved.bots[bot], this.saved.global, !s.global && this.botBase[bot], this.base]) {
      if (layer && layer[key] !== undefined) return layer[key];
    }
    return s.def;
  }

  source(key, bot) {
    if (!SCHEMA[key].global && this.saved.bots[bot]?.[key] !== undefined) return 'bot';
    if (this.saved.global[key] !== undefined) return 'global';
    if (this.botBase[bot]?.[key] !== undefined || this.base[key] !== undefined) return 'config.json';
    return 'default';
  }

  // scope: 'global' or a bot name
  set(key, value, scope = 'global') {
    const v = coerce(key, value);
    if (v !== '') this.validators[key]?.(v);
    this._layer(key, scope)[key] = v;
    this._save();
    return v;
  }

  reset(key, scope = 'global') {
    if (!SCHEMA[key]) throw new Error(`unknown setting "${key}"`);
    delete this._layer(key, scope)[key];
    this._save();
  }

  _layer(key, scope) {
    if (scope === 'global' || SCHEMA[key]?.global) return this.saved.global;
    if (!(scope in this.botBase)) throw new Error(`unknown bot "${scope}"`);
    return (this.saved.bots[scope] ||= {});
  }

  _save() { writeJson(this.file, this.saved); }

  all(bot) {
    return Object.keys(SCHEMA).map(key => ({ key, group: SCHEMA[key].group, value: this.get(key, { bot }), source: this.source(key, bot) }));
  }
}

module.exports = { Settings, SCHEMA, GROUPS, coerce };
