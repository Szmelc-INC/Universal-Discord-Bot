'use strict';
// What a guest may know about the bot and about themselves: /help and /me.
const { plain, code } = require('../../src/ui');
const { CAPS, isCap } = require('../../src/caps');

// Capabilities this person has right here.
const allowed = actor => Object.keys(CAPS).filter(c => isCap(c) && !CAPS[c].locked && actor.can(c));

function usageLines(ctx, actor) {
  const { L } = ctx;
  const { limits: l } = actor;
  const used = ctx.access.usage?.(actor.id) || {};
  const left = k => (used[k] === undefined ? `${l[k]}` : `${Math.max(0, l[k] - used[k])}/${l[k]}`);
  return [
    `${L('Runs left', 'Zostało przebiegów')}: **${left('runsPerHour')}** ${L('this hour', 'w tej godzinie')}, **${left('runsPerDay')}** ${L('today', 'na dobę')}`,
    `${L('One run', 'Jeden przebieg')}: ${l.runTimeoutMin} min, ${l.steps} ${L('steps', 'kroków')} · ${L('at once', 'naraz')}: ${l.concurrent}`,
    `${L('Message', 'Wiadomość')}: ${l.promptChars} ${L('characters', 'znaków')}${actor.can('files') ? `, ${l.filesMb} MB ${L('of files', 'plików')}` : ''}`,
    (actor.can('run') || actor.can('sandbox.write')) && `Sandbox: ${l.boxes} × ${l.diskMb} MB, ${l.memoryMb} MB RAM, ${l.execTimeoutSec} s ${L('per command', 'na komendę')} · ${L('deleted after', 'usuwany po')} ${l.keepDays} ${L('days unused', 'dniach bez użycia')}`,
  ].filter(Boolean).join('\n');
}

const summary = (ctx, actor) => `${ctx.L('Group', 'Grupa')}: **${plain(actor.label)}** · bot ${code(ctx.bot)}\n${ctx.L('Allowed here', 'Dozwolone tutaj')}:\n${allowed(actor).map(c => `- ${ctx.L(CAPS[c].en, CAPS[c].pl)}`).join('\n') || '-'}`;

const guestTopics = actor => ['start', 'commands', 'sessions', ...(actor.can('run') || actor.can('sandbox.write') ? ['sandbox'] : []), 'safety'];

function guestBody(ctx, actor, topic) {
  const { L } = ctx;
  switch (topic) {
    case 'sessions': return L(
      `**@mention me**${actor.can('dm') ? ' or write a direct message' : ''} to start a session. **Reply** to my answer to continue it; you can continue your own sessions only${actor.can('sessions.join') ? ', and those others have shared' : ''}.\n/sessions lists yours: continue, export, share or delete them. /stop ends your runs.`,
      `**Oznacz mnie (@)**${actor.can('dm') ? ' albo napisz prywatnie' : ''}, żeby zacząć sesję. **Odpowiedz (reply)** na moją odpowiedź, żeby ją kontynuować; tylko własne sesje${actor.can('sessions.join') ? ' i te, które inni udostępnili' : ''}.\n/sessions pokazuje Twoje: kontynuuj, eksportuj, udostępnij albo usuń. /stop kończy Twoje przebiegi.`);
    case 'sandbox': return L(
      `Code runs in a container that is yours alone.${actor.can('run') ? '\n**/run** executes bash, python, node, go or C right away.' : ''}${actor.can('sandbox.write') ? '\n**/sandbox** shows your files.' : ''}\nNetwork: ${actor.can('sandbox.net') ? 'package and code sites only' : 'none'}.`,
      `Kod działa w kontenerze, który jest tylko Twój.${actor.can('run') ? '\n**/run** od razu wykonuje bash, python, node, go albo C.' : ''}${actor.can('sandbox.write') ? '\n**/sandbox** pokazuje Twoje pliki.' : ''}\nSieć: ${actor.can('sandbox.net') ? 'tylko strony z pakietami i kodem' : 'brak'}.`);
    case 'safety': return L(
      'What you write is passed to AI models on other companies\' web sites. Do not send passwords or private data. The owner of the bot can read your sessions; other people cannot, unless you share them. Answers can be wrong: check what matters.',
      'To, co piszesz, trafia do modeli AI na stronach innych firm. Nie wysyłaj haseł ani prywatnych danych. Właściciel bota może czytać Twoje sesje; inni nie, chyba że je udostępnisz. Odpowiedzi bywają błędne: sprawdzaj to, co ważne.');
    default: return `${L('Ask me something: @mention me on the server.', 'Zapytaj mnie o coś: oznacz mnie (@) na serwerze.')}\n\n${summary(ctx, actor)}\n\n${usageLines(ctx, actor)}`;
  }
}

module.exports = { summary, usageLines, guestTopics, guestBody };
