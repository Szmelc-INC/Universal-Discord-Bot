'use strict';
// /reload [module]: owner-only hot reload of modules (same as `agentbot reload`).
const { SlashCommandBuilder, MessageFlags } = require('discord.js');

module.exports = {
  name: 'reload',
  description: 'Hot-reload modules without restarting the bot',
  ownerOnly: true,
  data: new SlashCommandBuilder()
    .setName('reload')
    .setDescription('Hot-reload bot modules (owner only)')
    .addStringOption(o => o.setName('module').setDescription('Module name; empty = all').setRequired(false).setAutocomplete(true)),

  async autocomplete(interaction, ctx) {
    const q = interaction.options.getFocused().toLowerCase();
    const names = ctx.core.modules().map(m => m.name).filter(n => n.includes(q)).slice(0, 25);
    await interaction.respond(names.map(n => ({ name: n, value: n })));
  },

  async execute(interaction, ctx) {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const module = interaction.options.getString('module') || undefined;
    const r = await ctx.core.reload({ module });
    const lines = r.results.map(m => `${m.ok ? 'ok ' : 'ERR'} ${m.name}${m.ok ? ` v${m.version}` : `: ${m.error}`}`);
    lines.push(r.commands?.error ? `commands: sync failed: ${r.commands.error}` : `commands: ${r.commands?.changed ? 'synced' : 'unchanged'}`);
    await interaction.editReply('```\n' + lines.join('\n').slice(0, 1900) + '\n```');
  },
};
