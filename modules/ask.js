'use strict';
// /ask: the simple way in. One question, one answer, no form; replying to the
// answer continues it like any session.
const { desc } = require('../src/ui');
const { overridesFrom } = require('../src/app');
const { suggestModels, choosable } = require('./_lib/pickers');
const { start } = require('./_lib/task');

module.exports = {
  name: 'ask',
  description: 'Ask a question; the answer can be continued by replying',
  access: { commands: { ask: 'chat' } },
  commands: [{
    name: 'ask', ...desc('Ask me anything; reply to the answer to go on', 'Zapytaj o cokolwiek; odpowiedz na odpowiedź, żeby pociągnąć temat'),
    options: [
      { type: 3, name: 'question', ...desc('Your question', 'Twoje pytanie'), required: true, max_length: 4000 },
      { type: 11, name: 'file', ...desc('Attach a file', 'Dołącz plik') },
      { type: 3, name: 'model', ...desc('Which AI answers (default: automatic)', 'Które AI odpowiada (domyślnie: automatycznie)'), autocomplete: true },
    ],
  }],
  async execute(i, ctx) {
    const prompt = i.options.getString('question');
    const f = i.options.getAttachment('file');
    await start(i, ctx, {
      title: ctx.L('Question', 'Pytanie'), shown: prompt, prompt,
      files: f ? [{ name: f.name, url: f.url, size: f.size }] : [], overrides: overridesFrom({ model: i.options.getString('model') }),
    });
  },
  async autocomplete(i, ctx) { await i.respond(suggestModels(ctx, i.options.getFocused(), choosable(ctx, ctx.actor(i)))); },
};
