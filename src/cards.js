'use strict';
// Message payloads for sessions. Pure functions: state in, Discord JSON out.
const ui = require('./ui');
const { text, small, sep, row, button, select, option, card, code, clip, plain, duration, tokens } = ui;

const MARK = { ok: '✓', bad: '✕', run: '▸' };
const activity = (tools, n) => tools.slice(-n).map(t => `${t.done ? (t.error ? MARK.bad : MARK.ok) : MARK.run} ${t.name}${t.arg ? ` ${code(t.arg, 90)}` : ''}`).join('\n');
const balance = s => ((s.match(/^\s*```/gm) || []).length % 2 ? `${s}\n\`\`\`` : s);

function live(run, { L, color, showActivity }) {
  const { s, live: v } = run;
  const head = v.phase === 'queued' ? L('Queued', 'W kolejce') : v.phase === 'waiting' ? L('Waiting for you', 'Czekam na Ciebie') : v.phase === 'stopping' ? L('Stopping', 'Zatrzymuję') : L('Working', 'Pracuję');
  let tail = v.text.trim();
  if (tail.length > 1500) tail = `…${tail.slice(-1500)}`;
  return card([
    text(`### ${head} · ${clip(plain(s.title), 90)}`),
    small(`${code(s.id)} · ${v.model || run.model}${/^wrapi:/.test(run.model) ? '' : ` · ${run.effort}`} · <t:${Math.floor(v.at / 1000)}:R>`),
    showActivity && v.tools.length > 0 && small(`${v.tools.length > 6 ? `… +${v.tools.length - 6}\n` : ''}${activity(v.tools, 6)}`),
    tail && sep(),
    tail && text(balance(tail)),
    row(button(L('Stop', 'Zatrzymaj'), `session:stop:${s.id}`, 'danger', { disabled: v.phase === 'stopping' })),
  ], { color });
}

const usageLine = (turn, L) => [
  code(turn.model || '?'), `${turn.tools} ${L('tools', 'narzędzi')}`, duration(turn.ms),
  turn.usage && `${tokens(turn.usage.in + turn.usage.write)} ${L('new', 'nowe')} / ${tokens(turn.usage.read)} cache / ${tokens(turn.usage.out)} out`,
  turn.mode !== 'new' && turn.mode,
].filter(Boolean).join(' · ');

// guest: only buttons this person can use on their own session.
function controls(s, L, guest) {
  return [
    row(
      button(L('Continue', 'Kontynuuj'), `session:cont:${s.id}`, 'primary'),
      (!guest || guest.can('sandbox.write')) && button(L('Files', 'Pliki'), `sandbox:files:${s.sandboxId}`),
      button(L('Retry', 'Ponów'), `session:retry:${s.id}`),
      button(L('Session', 'Sesja'), `session:open:${s.id}`),
    ),
  ];
}

// The finished answer as one or more payloads.
function answer(run, { L, color, danger, muted, maxCards }) {
  const { s, turn } = run;
  const guest = run.guest ? run.actor : null;
  const foot = small(`${code(s.id)} · ${usageLine(turn, L)}`);
  if (turn.status !== 'done') {
    const stopped = turn.status === 'stopped';
    const why = { max_turns: L('Turn limit reached. Continue to carry on.', 'Osiągnięto limit tur. Kontynuuj, żeby poszło dalej.'), timeout: L('Time limit reached.', 'Osiągnięto limit czasu.') }[turn.error] || turn.error;
    const partial = turn.answer.trim();
    return [card([
      text(`### ${stopped ? L('Stopped', 'Zatrzymano') : L('Run failed', 'Przebieg nieudany')}`),
      !stopped && why && text(clip(plain(why), 1200)),
      partial && sep(),
      partial && text(balance(clip(partial, 2000))),
      sep(), foot, ...controls(s, L, guest),
      !stopped && turn.engine === 'wrapi' && (!guest || guest.can('models.claude')) && row(button(L('Try again with Claude Sonnet', 'Spróbuj jeszcze raz z Claude Sonnet'), `session:retryas:${s.id}:sonnet`)),
    ], { color: stopped ? muted : danger })];
  }
  const chunks = ui.splitMarkdown(turn.answer || L('(no text)', '(brak tekstu)'));
  const cut = chunks.length > maxCards;
  const shown = chunks.slice(0, maxCards);
  return shown.map((c, i) => {
    const last = i === shown.length - 1;
    return card([
      text(c),
      last && cut && small(L('Shortened here; the full answer is attached.', 'Tu skrócone; pełna odpowiedź w załączniku.')),
      last && cut && ui.file(`answer-${s.id}-${turn.n}.md`),
      last && sep(), last && foot, ...(last ? controls(s, L, guest) : []),
    ], { color, files: last && cut ? [{ name: `answer-${s.id}-${turn.n}.md`, attachment: Buffer.from(turn.answer) }] : undefined });
  });
}

// What is left of the live card when the answer went to a new message.
function done(run, { L, muted }) {
  return card([
    small(`${run.turn.status === 'done' ? MARK.ok : MARK.bad} ${clip(plain(run.s.title), 90)} · ${duration(run.turn.ms)} · ${L('answer below', 'odpowiedź niżej')}`),
    run.live.tools.length > 0 && small(activity(run.live.tools, 10)),
  ], { color: muted });
}

function approval({ title, detail, choices, pid, decided, color, L }) {
  return card([
    text(`### ${title}`),
    detail && text(detail),
    decided !== undefined
      ? small(decided === null ? L('No answer; expired.', 'Brak odpowiedzi; wygasło.') : `▸ ${plain(decided)}`)
      : row(...choices.map(c => button(c.label, `session:p:${pid}:${c.value}`, c.style))),
  ], { color });
}

function question({ q, pid, decided, color, L, step }) {
  const multi = q.multiSelect;
  return card([
    text(`### ${plain(q.header || L('Question', 'Pytanie'))}${step ? `  ·  ${step}` : ''}\n${q.question}`),
    text(q.options.map((o, i) => `**${i + 1}. ${plain(o.label)}**${o.description ? `\n-# ${ui.oneLine(o.description)}` : ''}`).join('\n')),
    decided !== undefined ? small(decided === null ? L('No answer; the agent went on without it.', 'Brak odpowiedzi; agent poszedł dalej bez niej.') : `▸ ${plain(clip(decided, 300))}`) : null,
    decided === undefined && multi && select(`session:ps:${pid}`, L('Choose one or more', 'Wybierz jedną lub więcej'), q.options.map((o, i) => option(o.label, i, o.description)), { min_values: 1, max_values: q.options.length }),
    decided === undefined && row(...(multi ? [] : q.options.slice(0, 4).map((o, i) => button(o.label, `session:p:${pid}:${i}`, 'primary'))), button(L('Other…', 'Inna…'), `session:po:${pid}`)),
    decided === undefined && small(L('You can also just reply to this message.', 'Możesz też po prostu odpowiedzieć na tę wiadomość.')),
  ], { color });
}

// Card sent by the agent; `clicked` is the index of the pressed button.
function agentCard({ title, body, images = [], buttons = [], sid, cid, clicked, files, color }) {
  const rows = [];
  if (clicked === undefined) for (let i = 0; i < buttons.length; i += 5) rows.push(row(...buttons.slice(i, i + 5).map((b, k) => button(b.label, `session:btn:${sid}:${cid}:${i + k}`, b.style || (i + k === 0 ? 'primary' : 'secondary')))));
  return card([
    text(`### ${title}${body ? `\n${body}` : ''}`),
    images.length > 0 && ui.gallery(...images.map(n => `attachment://${n}`)),
    ...rows,
    clicked !== undefined && small(`▸ ${plain(buttons[clicked].label)}`),
  ], { color, files });
}

module.exports = { live, answer, done, approval, question, agentCard, usageLine, controls, activity };
