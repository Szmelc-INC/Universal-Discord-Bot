'use strict';
// /docs <query>: offline discord.js / builders / REST route docs.
// Same index as `agentbot docs <query>` (src/docs.js).
const path = require('node:path');
const { SlashCommandBuilder, MessageFlags } = require('discord.js');

const MAX_QUERY = 100; // the search blocks the process and its time grows with the number of words
const docsLib = () => require(path.join(__dirname, '..', 'src', 'docs'));

module.exports = {
  name: 'docs',
  description: 'Offline discord.js + Discord REST endpoint docs',
  access: { commands: { docs: 'docs' } },
  data: new SlashCommandBuilder()
    .setName('docs')
    .setDescription('Search offline discord.js / REST route docs')
    .addStringOption(o => o.setName('query').setDescription('e.g. "channel send", "POST messages", "EmbedBuilder"').setRequired(true).setMaxLength(MAX_QUERY))
    .addStringOption(o => o.setName('kind').setDescription('Filter by kind').setRequired(false)
      .addChoices(...['class', 'method', 'property', 'event', 'typedef', 'route'].map(k => ({ name: k, value: k })))),

  async execute(interaction) {
    // Defer first: on a fresh checkout the index is built lazily (> 3 s deadline).
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const d = docsLib();
    const hits = d.search(interaction.options.getString('query').slice(0, MAX_QUERY), { limit: 4, kind: interaction.options.getString('kind') || undefined });
    const text = hits.map(h => d.render(h, { examples: hits.length === 1 })).join('\n\n') || '(no matches)';
    await interaction.editReply('```\n' + text.replace(/```/g, 'ˋˋˋ').slice(0, 1900) + '\n```');
  },

  ops: {
    search({ query, limit = 8, kind }) {
      const d = docsLib();
      return d.search(query, { limit, kind }).map(h => d.render(h));
    },
  },
};
