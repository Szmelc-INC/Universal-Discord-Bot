'use strict';
// Hot-reloadable module registry.
//
// Module contract (modules/<name>.js, all fields optional except one of
// commands/events/ops):
//   name        string, defaults to the file name
//   description string
//   ownerOnly   boolean, default true (slash commands only run for the owner)
//   data | commands  SlashCommandBuilder (or array) registered on allowlisted guilds
//   execute(interaction, ctx)       slash command handler
//   autocomplete(interaction, ctx)
//   events      { messageCreate(message, ctx), messageReactionAdd(reaction, user, ctx), ready(ctx) }
//               dispatched by the core AFTER the allowlist filter; modules never
//               call client.on() themselves, so reloads cannot leak listeners
//   ops         { opName(args, ctx) } callable locally: `agentbot call <module>.<op>`
//   init(ctx) / dispose(ctx)  lifecycle; timers made via ctx.setInterval/ctx.setTimeout
//               are cleared automatically on dispose
//
// Reload is transactional: the new code is required and validated first; if
// that or its init() fails, the old instance stays active.
const fs = require('node:fs');
const path = require('node:path');

const NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/;

class ModuleLoader {
  constructor({ dir, makeCtx = name => ({ name }), disabled = [], log = console.log }) {
    this.dir = dir;
    this.makeCtx = makeCtx;
    this.disabled = new Set(disabled);
    this.log = log;
    this.modules = new Map(); // name -> { mod, ctx, timers, file, loadedAt, version }
    this.errors = new Map();  // name -> last error message
    this.version = 0;
  }

  files() {
    if (!fs.existsSync(this.dir)) return [];
    return fs.readdirSync(this.dir)
      .filter(f => f.endsWith('.js') && !f.startsWith('_'))
      .map(f => f.slice(0, -3))
      .filter(n => NAME_RE.test(n))
      .sort();
  }

  _bust(name) {
    const file = path.join(this.dir, `${name}.js`);
    const subdir = path.join(this.dir, name) + path.sep;
    const shared = path.join(this.dir, '_lib') + path.sep;
    for (const key of Object.keys(require.cache)) {
      if (key === file || key.startsWith(subdir) || key.startsWith(shared)) delete require.cache[key];
    }
  }

  _require(name) {
    const file = path.join(this.dir, `${name}.js`);
    if (!fs.existsSync(file)) throw new Error(`no such module file: ${file}`);
    this._bust(name);
    const mod = require(file);
    validate(mod, name);
    return { mod, file };
  }

  _commandsOf(mod) {
    const list = mod.commands ? [].concat(mod.commands) : mod.data ? [mod.data] : [];
    return list.map(c => (typeof c.toJSON === 'function' ? c.toJSON() : c));
  }

  _conflicts(name, mod) {
    const mine = this._commandsOf(mod).map(c => c.name);
    for (const [other, entry] of this.modules) {
      if (other === name) continue;
      const theirs = this._commandsOf(entry.mod).map(c => c.name);
      const clash = mine.find(c => theirs.includes(c));
      if (clash) return `command /${clash} already provided by module ${other}`;
    }
    return null;
  }

  _makeEntry(name, mod, file) {
    const timers = new Set();
    const ctx = Object.assign(this.makeCtx(name), {
      setInterval: (fn, ms) => { const t = setInterval(fn, ms); timers.add(t); return t; },
      setTimeout: (fn, ms) => { const t = setTimeout(() => { timers.delete(t); fn(); }, ms); timers.add(t); return t; },
    });
    return { mod, ctx, timers, file, loadedAt: new Date().toISOString(), version: ++this.version };
  }

  async _dispose(name, entry) {
    for (const t of entry.timers) { clearInterval(t); clearTimeout(t); }
    entry.timers.clear();
    if (typeof entry.mod.dispose === 'function') {
      try { await entry.mod.dispose(entry.ctx); }
      catch (e) { this.log(`[loader] ${name}.dispose failed: ${e.message}`); }
    }
  }

  // Load or reload one module. Returns { name, ok, error?, version? }.
  async load(name) {
    if (!NAME_RE.test(name)) return { name, ok: false, error: 'invalid module name' };
    if (this.disabled.has(name)) return { name, ok: false, error: 'module is disabled in config' };
    let fresh;
    try {
      fresh = this._require(name);
      const clash = this._conflicts(name, fresh.mod);
      if (clash) throw new Error(clash);
    } catch (e) {
      this.errors.set(name, e.message);
      this.log(`[loader] ${name}: load failed, keeping previous version: ${e.message}`);
      return { name, ok: false, error: e.message, kept: this.modules.has(name) };
    }

    const old = this.modules.get(name);
    if (old) await this._dispose(name, old);

    const entry = this._makeEntry(name, fresh.mod, fresh.file);
    try {
      if (typeof fresh.mod.init === 'function') await fresh.mod.init(entry.ctx);
    } catch (e) {
      await this._dispose(name, entry);
      this.errors.set(name, `init: ${e.message}`);
      this.log(`[loader] ${name}: init failed: ${e.message}`);
      if (old) {
        // Roll back to the previous instance.
        const back = this._makeEntry(name, old.mod, old.file);
        try { if (typeof old.mod.init === 'function') await old.mod.init(back.ctx); this.modules.set(name, back); }
        catch { this.modules.delete(name); }
      }
      return { name, ok: false, error: `init: ${e.message}`, kept: !!old };
    }

    this.modules.set(name, entry);
    this.errors.delete(name);
    this.log(`[loader] ${old ? 'reloaded' : 'loaded'} ${name} (v${entry.version})`);
    return { name, ok: true, version: entry.version, reloaded: !!old };
  }

  async unload(name) {
    const entry = this.modules.get(name);
    if (!entry) return false;
    await this._dispose(name, entry);
    this.modules.delete(name);
    this._bust(name);
    return true;
  }

  async loadAll() {
    const results = [];
    for (const name of this.files()) {
      if (this.disabled.has(name)) continue;
      results.push(await this.load(name));
    }
    return results;
  }

  // reload(name) or reload all (also drops modules whose file was deleted).
  async reload(name) {
    if (name) return [await this.load(name)];
    const present = new Set(this.files());
    for (const n of [...this.modules.keys()]) if (!present.has(n)) await this.unload(n);
    return this.loadAll();
  }

  get(name) { return this.modules.get(name); }

  commandsJSON() {
    const out = [];
    for (const { mod } of this.modules.values()) out.push(...this._commandsOf(mod));
    return out;
  }

  findCommand(commandName) {
    for (const [name, entry] of this.modules) {
      if (this._commandsOf(entry.mod).some(c => c.name === commandName)) return { name, ...entry };
    }
    return null;
  }

  async callOp(name, op, args) {
    const entry = this.modules.get(name);
    if (!entry) throw new Error(`module not loaded: ${name}`);
    const fn = entry.mod.ops?.[op];
    if (typeof fn !== 'function') throw new Error(`module ${name} has no op "${op}"`);
    return fn.call(entry.mod, args || {}, entry.ctx);
  }

  async dispatch(event, ...args) {
    for (const [name, entry] of this.modules) {
      const fn = entry.mod.events?.[event];
      if (typeof fn !== 'function') continue;
      try { await fn.call(entry.mod, ...args, entry.ctx); }
      catch (e) { this.log(`[loader] ${name}.events.${event} failed: ${e.message}`); }
    }
  }

  describe() {
    const names = new Set([...this.files(), ...this.modules.keys()]);
    return [...names].sort().map(name => {
      const e = this.modules.get(name);
      return {
        name,
        loaded: !!e,
        disabled: this.disabled.has(name),
        version: e?.version ?? null,
        loadedAt: e?.loadedAt ?? null,
        description: e?.mod.description || '',
        commands: e ? this._commandsOf(e.mod).map(c => c.name) : [],
        ops: e ? Object.keys(e.mod.ops || {}) : [],
        events: e ? Object.keys(e.mod.events || {}) : [],
        error: this.errors.get(name) || null,
      };
    });
  }
}

function validate(mod, name) {
  if (!mod || typeof mod !== 'object') throw new Error('module must export an object');
  if (mod.name !== undefined && mod.name !== name) throw new Error(`exported name "${mod.name}" must match file name "${name}"`);
  const hasCmd = !!(mod.data || mod.commands);
  if (!hasCmd && !mod.events && !mod.ops) throw new Error('module exports none of data/commands, events, ops');
  if (hasCmd && typeof mod.execute !== 'function') throw new Error('module with commands must export execute(interaction, ctx)');
  for (const [k, v] of Object.entries(mod.ops || {})) if (typeof v !== 'function') throw new Error(`ops.${k} is not a function`);
  for (const [k, v] of Object.entries(mod.events || {})) if (typeof v !== 'function') throw new Error(`events.${k} is not a function`);
}

module.exports = { ModuleLoader, validate, NAME_RE };
