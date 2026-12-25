'use strict';
// Host-side config (config.json): identity, allowlists, sandbox mounts, bots.
// Nothing here can be changed from Discord; see src/settings.js for what can.
// Fails closed: missing or malformed allowlists mean the bot accepts nothing.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { CONFIG_FILE } = require('./paths');

const SNOWFLAKE = /^\d{15,22}$/;
const BOT_NAME = /^[a-z][a-z0-9_]{0,15}$/;
const expand = p => String(p).replace(/^~(?=\/|$)/, os.homedir());

function ids(list, field) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new Error(`config.${field} must be an array of ids`);
  for (const id of list) {
    if (typeof id !== 'string' || !SNOWFLAKE.test(id)) throw new Error(`config.${field}: invalid id ${JSON.stringify(id)}`);
  }
  return [...list];
}

const names = list => (Array.isArray(list) ? list.map(String) : []);

function bots(raw) {
  const src = raw.bots ?? { opus: { tokenLookup: raw.tokenLookup } };
  if (typeof src !== 'object' || Array.isArray(src)) throw new Error('config.bots must be an object');
  return Object.entries(src).map(([name, b]) => {
    if (!BOT_NAME.test(name)) throw new Error(`config.bots: invalid bot name ${JSON.stringify(name)}`);
    b = b || {};
    return {
      name,
      label: String(b.label || name),
      enabled: b.enabled !== false,
      tokenEnv: String(b.tokenEnv || `DISCORD_TOKEN_${name.toUpperCase()}`),
      tokenLookup: Array.isArray(b.tokenLookup) ? b.tokenLookup.map(String) : ['service', 'szmelc-discord', 'bot', name],
      modules: { disabled: names(b.modules?.disabled) },
      settings: b.settings && typeof b.settings === 'object' ? b.settings : {},
    };
  });
}

function mounts(list) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new Error('config.sandbox: mounts and hostRoots must be arrays of absolute paths');
  return list.map(p => {
    const abs = expand(p);
    if (!path.isAbsolute(abs) || path.normalize(abs) !== abs || abs === '/') throw new Error(`config.sandbox: bad path ${JSON.stringify(p)}`);
    return abs;
  });
}

function normalize(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('config must be a JSON object');
  if (typeof raw.ownerId !== 'string' || !SNOWFLAKE.test(raw.ownerId)) throw new Error('config.ownerId must be a user id');
  // Single-owner by design: a second user on the list is a configuration
  // mistake. Guests and what they may do live in <state>/access.json.
  const extra = ids(raw.allowedUsers, 'allowedUsers').filter(id => id !== raw.ownerId);
  if (extra.length) throw new Error('config.allowedUsers may only contain ownerId: the bots obey exactly one person (others: /access)');
  return Object.freeze({
    ownerId: raw.ownerId,
    allowedUsers: [raw.ownerId],
    allowedGuilds: ids(raw.allowedGuilds, 'allowedGuilds'),
    deniedGuilds: ids(raw.deniedGuilds, 'deniedGuilds'),
    intents: { messageContent: raw.intents?.messageContent !== false },
    modules: { disabled: names(raw.modules?.disabled) },
    sztab: { bin: raw.sztab?.bin || 'sz', actor: raw.sztab?.actor || 'agentbot' },
    inbox: { backlog: Number(raw.inbox?.backlog) > 0 ? Number(raw.inbox.backlog) : 500 },
    bots: bots(raw),
    settings: raw.settings && typeof raw.settings === 'object' ? raw.settings : {},
    claude: { bin: expand(raw.claude?.bin || '~/.local/bin/claude') },
    budget: { bin: raw.budget?.bin ? expand(raw.budget.bin) : null },
    sandbox: {
      root: raw.sandbox?.root ? expand(raw.sandbox.root) : null, // null = <state>/sandboxes
      mounts: mounts(raw.sandbox?.mounts),                       // extra read-only host paths
      hostRoots: mounts(raw.sandbox?.hostRoots ?? ['~']),        // where sessions may work on real directories
    },
    wrapi: { bin: expand(raw.wrapi?.bin || '~/.local/bin/wrapi'), url: String(raw.wrapi?.url || 'http://127.0.0.1:8787') },
  });
}

function loadConfig(file = CONFIG_FILE) {
  return normalize(JSON.parse(fs.readFileSync(file, 'utf8')));
}

module.exports = { loadConfig, normalize, SNOWFLAKE };
