#!/usr/bin/env node
'use strict';
// Entry point: node main.js
// Reads config.json, fetches the token from the keyring, starts the bot and
// its local control socket. Control it with bin/agentbot.
const { loadConfig } = require('./src/config');
const { readToken } = require('./src/token');
const { Bot } = require('./src/bot');

async function main() {
  const config = loadConfig();
  if (!config.allowedGuilds.length) console.warn('WARNING: config.allowedGuilds is empty; only DMs from allowed users are accepted.');
  const bot = new Bot({ config, token: readToken(config.tokenLookup) });
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, async () => { await bot.shutdown(0); process.exit(0); });
  }
  await bot.start();
}

main().catch(e => {
  console.error(`fatal: ${e.message}`);
  process.exit(1);
});
