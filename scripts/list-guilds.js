#!/usr/bin/env node
'use strict';
// Lists the guilds the bot account is in (id + name) via REST, without
// connecting to the gateway. Useful to fill config.json allowlists.
// Prints only ids and names; the token never leaves this process.
const { REST, Routes } = require('discord.js');
const { readToken } = require('../src/token');

(async () => {
  const rest = new REST({ version: '10' }).setToken(readToken());
  const me = await rest.get(Routes.user('@me'));
  console.log(`bot: ${me.username} (${me.id})`);
  const guilds = await rest.get(Routes.userGuilds());
  for (const g of guilds) console.log(`${g.id}\t${g.name}`);
})().catch(e => {
  console.error(`error: ${e.message}`);
  process.exit(1);
});
