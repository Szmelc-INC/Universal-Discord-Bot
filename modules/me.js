'use strict';
// /me: which group you are in, what you may do here and what is left of it.
const { text, sep, card, show, desc } = require('../src/ui');
const { summary, usageLines } = require('./_lib/guest');

module.exports = {
  name: 'me',
  description: 'Your group, rights, limits and usage',
  access: { commands: { me: 'chat' } },
  commands: [{ name: 'me', ...desc('Your group, what you may do here and what is left', 'Twoja grupa, co tu możesz i ile zostało') }],
  async execute(i, ctx) {
    const actor = ctx.actor(i);
    await show(i, card([
      text(`### ${ctx.L('You here', 'Ty tutaj')}`), text(summary(ctx, actor)), sep(),
      text(actor.owner ? ctx.L('You are the owner: no limits.', 'Jesteś właścicielem: bez limitów.') : usageLines(ctx, actor)),
    ], { color: ctx.settings.get('accentColor', { bot: ctx.bot }) }));
  },
};
