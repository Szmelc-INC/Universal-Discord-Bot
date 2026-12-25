#!/usr/bin/env node
'use strict';
// Entry point: node main.js
// Reads config.json and .env, starts every configured bot and the local
// control socket. Control it with bin/agentbot.
const paths = require('./src/paths');
const { loadConfig } = require('./src/config');
const { loadEnv } = require('./src/env');
const { readToken } = require('./src/token');
const { App } = require('./src/app');

async function main() {
  const config = loadConfig();
  if (!config.allowedGuilds.length) console.warn('WARNING: config.allowedGuilds is empty; only DMs from the owner are accepted.');
  const env = loadEnv(paths.ENV_FILE);
  const tokens = {};
  for (const b of config.bots.filter(b => b.enabled)) {
    try { tokens[b.name] = readToken(b, env); } catch (e) { console.warn(`WARNING: ${e.message}`); }
  }
  const app = new App({ config, tokens });
  for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, async () => process.exit(await app.shutdown(0)));
  await app.start();
}

main().catch(e => {
  console.error(`fatal: ${e.message}`);
  process.exit(1);
});
