'use strict';
// The other engine: `wrapi agent`, free web AIs working on the sandbox's
// directory. WRAPI brings its own confinement (files through os.Root, commands
// in bubblewrap without network, secrets masked, .git read-only); it runs as a
// unit in the sandbox's slice, so our limits and Stop apply to it as well.
// For guests its commands run in their gVisor box instead (--runner).
const { clip, oneLine } = require('./ui');

function context({ inbox, files, persona, standing, guest }) {
  return [
    guest ? 'You are a helpful assistant on a Discord server.' : 'You work for one owner who writes to you on Discord.',
    standing,
    'Your @done summary is the complete answer they see: put the result itself there, in Discord Markdown (headings, bold, lists, fenced code; no tables, no HTML), under 3000 characters. If the task is a question, answer it there without touching files.',
    guest && !guest.write ? 'The directory is read-only; commands may write to /tmp.' : '',
    files ? `Attached files are readable by commands in ${inbox}.` : '',
    persona,
  ].filter(Boolean).join('\n');
}

// How commands of a guest's agent get into the box. No box, no run: without
// --runner they would run in WRAPI's bubblewrap, on our kernel.
function guestFlags(run) {
  const runner = run.box.runner(run.id);
  if (!runner?.length || runner.some(a => !a || /\s/.test(a))) throw new Error('this box has no usable runner');
  return ['-runner', runner.join(' '), '-run-timeout', `${run.guest.execTimeoutSec}s`, ...(run.guest.helpers ? [] : ['-depth', '0'])];
}

function argv(run, bin) {
  const driver = run.model.slice('wrapi:'.length);
  if (!/^(chain\/)?[a-z0-9][a-z0-9:-]{0,40}$/.test(driver)) throw new Error(`bad WRAPI model ${JSON.stringify(run.model)}`);
  // Chains answer a question; they get no directory.
  if (driver.startsWith('chain/')) {
    return [bin, 'chain', '-json', '-time', `${run.timeoutMin}m`, '-patience', '3m',
      '-context', `${run.standing}\nThe text to work on is the message block; leave the header and tags out of the answer. Markdown without tables.`, 'run', driver.slice(6), '-'];
  }
  return [bin, 'agent', '-C', run.work, '-json', '-steps', String(run.maxTurns), '-timeout', `${run.timeoutMin}m`, '-patience', '3m',
    ...(driver === 'auto' ? [] : ['-driver', driver]), // without a driver WRAPI picks for agents itself
    ...(run.readOnly ? ['-read-only'] : []),
    ...(run.guest ? guestFlags(run) : run.files ? ['-ro', run.inbox] : []), // a guest's box shows its inbox itself
    '-context', context(run), '-'];
}

// Same contract as runAgent() in agent.js.
async function runWrapi(run, { bin, log = () => {} }) {
  const res = { ok: false, text: '', error: null, sdkSessionId: null, model: run.model, usage: null, cost: 0, turns: 0 };
  let n = 0;
  const open = []; // actions of the agent and its helpers, innermost last
  const onLine = line => {
    let e;
    try { e = JSON.parse(line); } catch { return; }
    if (e.type === 'step' && typeof e.step === 'string') e = { type: 'action', action: { tool: e.step || 'step', arg: e.text } }; // a chain's step
    if (e.type === 'action' && e.action) {
      const id = `w${++n}`;
      open.push(id);
      run.onEvent({ type: 'tool', id, name: `${'· '.repeat(e.depth || 0)}${e.action.tool}`, arg: clip(oneLine(e.action.arg || e.action.body || ''), 120) });
    } else if (e.type === 'result') {
      const id = open.pop();
      if (id) run.onEvent({ type: 'tool_end', id, error: !e.ok });
    } else if (['note', 'wait', 'handover'].includes(e.type) && e.text) {
      const id = `w${++n}`;
      run.onEvent({ type: 'tool', id, name: e.type, arg: clip(oneLine(e.text), 120) });
      run.onEvent({ type: 'tool_end', id, error: false });
    } else if (e.type === 'done' && !e.depth) {
      Object.assign(res, { ok: true, text: e.text || '', turns: e.step || 0 });
    } else if (e.type === 'error') {
      res.error = e.text;
    }
  };
  run.onEvent({ type: 'init', model: run.model });
  try {
    const { code, stderr } = await run.box.hostUnit(run.id, argv(run, bin), { stdin: run.prompt, onLine, signal: run.signal });
    if (run.signal.aborted) return { ...res, ok: false, error: 'aborted' };
    if (!res.ok) {
      res.error = code === 3 && /step/i.test(res.error || '') ? 'max_turns' : res.error || oneLine(stderr).slice(-400) || `wrapi exited with ${code}`;
      log(`[wrapi] ${res.error}`);
    }
  } catch (e) { res.ok = false; res.error = e.message; }
  return res;
}

module.exports = { runWrapi, argv };
