#!/usr/bin/env node
'use strict';
// Lists the guilds each configured bot is in (id + name) via REST, without
// connecting to the gateway. Useful to fill config.json allowlists.
// Prints only ids and names; the token never leaves this process.
const { REST, Routes } = require('discord.js');
const paths = require('../src/paths');
const { loadConfig } = require('../src/config');
const { loadEnv } = require('../src/env');
const { readToken } = require('../src/token');

(async () => {
  const env = loadEnv(paths.ENV_FILE);
  for (const bot of loadConfig().bots) {
    const rest = new REST({ version: '10' }).setToken(readToken(bot, env));
    const me = await rest.get(Routes.user('@me'));
    console.log(`${bot.name}: ${me.username} (${me.id})`);
    for (const g of await rest.get(Routes.userGuilds())) console.log(`  ${g.id}\t${g.name}`);
  }
})().catch(e => {
  console.error(`error: ${e.message}`);
  process.exit(1);
});
