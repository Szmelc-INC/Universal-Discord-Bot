'use strict';
// /crew: several web AIs work on one question. The kinds are WRAPI chains; which
// ones exist for guests is decided in src/models.js, here are the useful few.
const { desc } = require('../src/ui');
const { GUEST_CHAINS } = require('../src/models');
const { Refusal } = require('../src/policy');
const { start, leaves } = require('./_lib/task');

const idOf = kind => `wrapi:chain/${kind}`;
const KINDS = Object.fromEntries(Object.entries({
  council: ['council: several answers, merged', 'council: kilka odpowiedzi, scalone w jedną'],
  debate: ['debate: for, against, verdict', 'debate: za, przeciw, werdykt'],
  research: ['research: searches the web, writes a report', 'research: szuka w sieci, pisze raport'],
  verify: ['verify: checks claims on the web', 'verify: sprawdza twierdzenia w sieci'],
  critique: ['critique: weaknesses of a text or idea', 'critique: słabości tekstu lub pomysłu'],
  refine: ['refine: writes, reviews, improves', 'refine: pisze, recenzuje, poprawia'],
}).filter(([kind]) => GUEST_CHAINS.has(idOf(kind))));

module.exports = {
  name: 'crew',
  description: 'One question for a crew of several web AIs',
  access: { commands: { crew: 'models.crew' } },
  commands: [{
    name: 'crew', ...desc('Let several AIs work on one question (takes a few minutes)', 'Daj jedno pytanie kilku AI naraz (trwa kilka minut)'),
    options: [
      { type: 3, name: 'question', ...desc('Question, claim or text', 'Pytanie, twierdzenie albo tekst'), required: true, max_length: 4000 },
      { type: 3, name: 'kind', ...desc('How they work together', 'Jak mają współpracować'), required: true, choices: Object.entries(KINDS).map(([value, [en, pl]]) => ({ name: en, name_localizations: { pl }, value })) },
    ],
  }],
  async execute(i, ctx) {
    const { L } = ctx;
    const kind = i.options.getString('kind');
    if (!Object.hasOwn(KINDS, kind)) throw new Refusal(L('Unknown kind.', 'Nieznany rodzaj.'));
    const model = idOf(kind);
    ctx.models.refresh().catch(() => {});
    if (!ctx.models.forGuests(model)) throw new Refusal(L('This crew is not available right now. Try again in a moment.', 'Ta ekipa jest teraz niedostępna. Spróbuj za chwilę.'));
    const prompt = i.options.getString('question');
    await start(i, ctx, { title: `${L('Crew', 'Ekipa')} · ${L(...KINDS[kind])}`, shown: prompt, note: leaves(ctx), prompt, overrides: { model } });
  },
};
