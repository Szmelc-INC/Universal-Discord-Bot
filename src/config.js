'use strict';
// Config loading + validation. Fails closed: missing or malformed allowlists
// mean the bot accepts nothing. No secrets ever live in config.json.
const fs = require('node:fs');
const { CONFIG_FILE } = require('./paths');

const SNOWFLAKE = /^\d{15,22}$/;

function ids(list, field) {
  if (list === undefined) return [];
  if (!Array.isArray(list)) throw new Error(`config.${field} must be an array of ids`);
  for (const id of list) {
    if (typeof id !== 'string' || !SNOWFLAKE.test(id)) throw new Error(`config.${field}: invalid id ${JSON.stringify(id)}`);
  }
  return [...list];
}

function normalize(raw) {
  if (!raw || typeof raw !== 'object') throw new Error('config must be a JSON object');
  const cfg = {
    ownerId: raw.ownerId,
    allowedUsers: ids(raw.allowedUsers, 'allowedUsers'),
    allowedGuilds: ids(raw.allowedGuilds, 'allowedGuilds'),
    deniedGuilds: ids(raw.deniedGuilds, 'deniedGuilds'),
    tokenLookup: Array.isArray(raw.tokenLookup) ? raw.tokenLookup.map(String) : undefined,
    intents: { messageContent: raw.intents?.messageContent !== false },
    modules: { disabled: Array.isArray(raw.modules?.disabled) ? raw.modules.disabled.map(String) : [] },
    sztab: { bin: raw.sztab?.bin || 'sz', actor: raw.sztab?.actor || 'agentbot' },
    inbox: { backlog: Number(raw.inbox?.backlog) > 0 ? Number(raw.inbox.backlog) : 500 },
  };
  if (typeof cfg.ownerId !== 'string' || !SNOWFLAKE.test(cfg.ownerId)) throw new Error('config.ownerId must be a user id');
  if (!cfg.allowedUsers.includes(cfg.ownerId)) cfg.allowedUsers.push(cfg.ownerId);
  return Object.freeze(cfg);
}

function loadConfig(file = CONFIG_FILE) {
  return normalize(JSON.parse(fs.readFileSync(file, 'utf8')));
}

module.exports = { loadConfig, normalize, SNOWFLAKE };
