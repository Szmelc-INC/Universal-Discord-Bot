'use strict';
// /help: a guide with topics. The command list is generated from the loaded
// modules, so it can never drift from what is registered.
const ui = require('../src/ui');

const { guestTopics, guestBody } = require('./_lib/guest');

const { text, small, sep, row, button, option, select, card, show, desc, code } = ui;

const TOPICS = {
  start: ['Start', 'Start'], commands: ['Commands', 'Komendy'], sessions: ['Sessions and replies', 'Sesje i odpowiedzi'],
  sandbox: ['Sandbox', 'Sandbox'], safety: ['Safety', 'Bezpieczeństwo'], host: ['On the host', 'Na hoście'],
};

function commandLines(ctx, actor) {
  const local = c => (ctx.settings.get('locale', { bot: ctx.bot }) === 'pl' && c.description_localizations?.pl) || c.description;
  const usable = c => actor.owner || (ctx.needs(c.name) && actor.can(ctx.needs(c.name)));
  return ctx.core.commands().filter(usable).sort((a, b) => a.name.localeCompare(b.name)).map(c => {
    const subs = (c.options || []).filter(o => o.type === 1).map(o => o.name);
    if (c.type === 2) return `**${c.name}** · ${ctx.L('right-click a person → Apps', 'prawy klik na osobie → Aplikacje')}`;
    if (c.type === 3) return `**${c.name}** · ${ctx.L('right-click a message → Apps', 'prawy klik na wiadomości → Aplikacje')}`;
    return `**/${c.name}** ${local(c)}${subs.length ? `\n-# ${subs.join(' · ')}` : ''}`;
  }).join('\n');
}

function body(ctx, actor, topic) {
  const { L } = ctx;
  const set = k => ctx.settings.get(k, { bot: ctx.bot });
  switch (topic) {
    case 'commands': return commandLines(ctx, actor);
    case 'sessions': return L(
      `**A direct message** starts a new session with its own sandbox.\n**Reply** to any message of a session to continue it. Current mode: \`${set('continueMode')}\`.\n- \`clear\`: fresh context plus a short summary of earlier turns; the agent can look up the full text when it needs it\n- \`resume\`: the whole transcript again (more tokens)\n- \`auto\`: resume while the prompt cache is warm, otherwise clear\n\nReplies to a running session wait in line. Replying to a question answers it. Attachments and forwarded messages work too. On the server, @mention me.\n\n**Working on a real directory**: \`/new path:~/Projects-5/…\`, or start the message with a line \`cd ~/Projects-5/…\`. Its \`.git\` is read-only and secrets look empty.`,
      `**Prywatna wiadomość** zaczyna nową sesję z własnym sandboxem.\n**Odpowiedz (reply)** na dowolną wiadomość sesji, żeby ją kontynuować. Obecny tryb: \`${set('continueMode')}\`.\n- \`clear\`: czysty kontekst plus krótkie streszczenie poprzednich tur; pełny tekst agent dociąga sam, gdy go potrzebuje\n- \`resume\`: cała historia od nowa (więcej tokenów)\n- \`auto\`: resume, póki cache ciepły, potem clear\n\nOdpowiedzi do działającej sesji czekają w kolejce. Reply na pytanie jest odpowiedzią. Działają też załączniki i przekazane wiadomości. Na serwerze: @wzmianka.\n\n**Praca na prawdziwym katalogu**: \`/new path:~/Projects-5/…\` albo pierwsza linia wiadomości \`cd ~/Projects-5/…\`. Jego \`.git\` jest tylko do odczytu, a sekrety wyglądają na puste.`);
    case 'sandbox': return L(
      `Every session works in its own isolated Linux directory. Files stay until you delete them.\n**/run** executes bash, python, node, go or C right away, without an agent.\n**/sandbox** shows files, background jobs, recent network requests and limits.\nNetwork mode is \`${set('netMode')}\`. In \`ask\` mode an unknown domain sends you a card with buttons.\nA server started by the agent can be opened on the host at 127.0.0.1.`,
      `Każda sesja pracuje we własnym, odizolowanym katalogu Linuksa. Pliki zostają, dopóki ich nie usuniesz.\n**/run** od razu wykonuje bash, python, node, go albo C, bez agenta.\n**/sandbox** pokazuje pliki, zadania w tle, ostatnie żądania sieciowe i limity.\nTryb sieci: \`${set('netMode')}\`. W trybie \`ask\` nieznana domena wysyła Ci kartę z przyciskami.\nSerwer uruchomiony przez agenta otworzysz na hoście pod 127.0.0.1.`);
    case 'safety': return L(
      `Only <@${ctx.policy.ownerId}> is obeyed. Other people are guests: only what /access allows, in containers of their own, never on this machine or in your sessions.\nThe agent has no tool that touches the host. Commands and files exist only inside the sandbox: no home directory, no host services, no local network. The exception is a host directory you name yourself.\nModels called WRAPI run on other companies' web sites: what you send them leaves this machine.\nTokens, the owner, server allowlist and host mounts can only be changed in files on the host.`,
      `Słucham tylko <@${ctx.policy.ownerId}>. Inni to goście: mogą tyle, na ile pozwala /access, we własnych kontenerach, nigdy na tym komputerze ani w Twoich sesjach.\nAgent nie ma żadnego narzędzia dotykającego hosta. Komendy i pliki istnieją tylko w sandboxie: bez katalogu domowego, usług hosta i sieci lokalnej. Wyjątkiem jest katalog na hoście, który sam wskażesz.\nModele WRAPI działają na stronach innych firm: to, co im wyślesz, opuszcza ten komputer.\nTokeny, właściciela, listę serwerów i montowane katalogi zmienisz tylko w plikach na hoście.`);
    case 'host': return ui.fence('agentbot ask "prompt" --wait --path ~/x\nagentbot models\nagentbot sessions\nagentbot session <id>\nagentbot sbx ls\nagentbot sbx shell <id>\nagentbot sbx logs <id> <job>\nagentbot config\nagentbot status\nsystemctl --user status "agentbot-*"', 'bash');
    default: return L(
      `Send me a message and I get to work. Reply to my answer and we carry on.\n\n**Model** ${ctx.models.get(set('model')).label} \`${set('model')}\`\n**Quick code** /run\n**Everything adjustable** /config`,
      `Napisz do mnie, a biorę się do roboty. Odpowiedz na moją wiadomość, a pociągniemy temat dalej.\n\n**Model** ${ctx.models.get(set('model')).label} \`${set('model')}\`\n**Szybki kod** /run\n**Wszystko do ustawienia** /config`);
  }
}

function panel(ctx, actor, topic = 'start') {
  const { L } = ctx;
  const topics = actor.owner ? Object.keys(TOPICS) : guestTopics(actor);
  if (!topics.includes(topic)) topic = 'start';
  const may = cap => actor.owner || actor.can(cap);
  const me = ctx.client?.user;
  const head = `## ${me?.username || ctx.bot}\n### ${L(...TOPICS[topic])}`;
  return card([
    me?.displayAvatarURL ? ui.section(head, ui.thumb(me.displayAvatarURL({ size: 128 }))) : text(head),
    text(actor.owner || topic === 'commands' ? body(ctx, actor, topic) : guestBody(ctx, actor, topic)),
    sep(),
    select('help:topic', L('More…', 'Więcej…'), topics.map(k => option(L(...TOPICS[k]), k, undefined, { default: k === topic }))),
    row(button(L('New session', 'Nowa sesja'), 'session:newm', 'primary'), may('run') && button(L('Run code', 'Uruchom kod'), 'sandbox:runm:-'), button(L('Sessions', 'Sesje'), 'session:list:0'),
      actor.owner && button(L('Settings', 'Ustawienia'), 'config:g:agent:bot'), may('status') && button('Status', 'status:refresh')),
    small(`agent-bot · ${code(ctx.bot)}`),
  ], { color: ctx.settings.get('accentColor', { bot: ctx.bot }) });
}

module.exports = {
  name: 'help',
  description: 'Guide and command list',
  access: { commands: { help: 'chat' }, components: { topic: 'chat' } },
  commands: [{
    name: 'help', ...desc('How this bot works and what it can do', 'Jak działa ten bot i co potrafi'),
    options: [{ type: 3, name: 'topic', ...desc('Go straight to a topic', 'Przejdź od razu do tematu'), choices: Object.entries(TOPICS).map(([value, [en, pl]]) => ({ name: en, name_localizations: { pl }, value })) }],
  }],
  async execute(i, ctx) {
    const p = panel(ctx, ctx.actor(i), i.options.getString('topic') || 'start');
    // In a DM the guide may stay visible; on the server it is only for you.
    if (i.guildId) return show(i, p);
    return i.reply(p);
  },
  async components(i, ctx) { await i.update(panel(ctx, ctx.actor(i), i.values[0])); },
  ops: { list(args, ctx) { return ctx.core.modules(); } },
};
