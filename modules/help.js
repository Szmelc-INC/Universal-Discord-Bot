'use strict';
// /help: lists loaded modules with their slash commands and local ops.
const { SlashCommandBuilder, MessageFlags } = require('discord.js');

module.exports = {
  name: 'help',
  description: 'List modules, slash commands and local ops',
  ownerOnly: true,
  data: new SlashCommandBuilder().setName('help').setDescription('List bot modules, commands and ops'),

  async execute(interaction, ctx) {
    const lines = ctx.core.modules().map(m =>
      `${m.loaded ? '+' : '-'} ${m.name}: ${m.description || ''}` +
      (m.commands.length ? `\n    /${m.commands.join(' /')}` : '') +
      (m.ops.length ? `\n    ops: ${m.ops.join(', ')}` : ''));
    lines.push('', 'Local control: `agentbot help` on the host.');
    await interaction.reply({ content: '```\n' + lines.join('\n').slice(0, 1900) + '\n```', flags: MessageFlags.Ephemeral });
  },

  ops: {
    list(args, ctx) { return ctx.core.modules(); },
  },
};
