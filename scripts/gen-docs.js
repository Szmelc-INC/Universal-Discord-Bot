#!/usr/bin/env node
'use strict';
// Builds the offline docs index (docs/generated/index.json) from the
// INSTALLED packages only, no network:
//   - discord.js src/**/*.js JSDoc   (classes, methods, properties, events, typedefs)
//   - @discordjs/builders d.ts TSDoc (SlashCommandBuilder, EmbedBuilder, ...)
//   - discord-api-types Routes        (every Discord REST endpoint: method + path)
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const OUT = path.join(ROOT, 'docs', 'generated', 'index.json');

function pkgDir(name) {
  // Packages may not export ./package.json, so look the directory up directly.
  for (const base of [path.join(ROOT, 'node_modules'), path.join(ROOT, 'node_modules', 'discord.js', 'node_modules')]) {
    const dir = path.join(base, name);
    if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
  }
  throw new Error(`package not installed: ${name} (run npm install)`);
}
const version = dir => JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8')).version;

function walk(dir, ext) {
  const out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walk(p, ext));
    else if (e.name.endsWith(ext)) out.push(p);
  }
  return out;
}

// Yields { body: string[] (cleaned comment lines), next: string (first code line after), offset }
function* jsdocBlocks(src) {
  const re = /\/\*\*([\s\S]*?)\*\//g;
  let m;
  while ((m = re.exec(src))) {
    const body = m[1].split('\n').map(l => l.replace(/^\s*\* ?/, '').replace(/\s+$/, ''));
    const after = src.slice(re.lastIndex, re.lastIndex + 400).split('\n').map(l => l.trim()).find(l => l && !l.startsWith('//')) || '';
    yield { body, next: after, offset: m.index };
  }
}

function parseTags(lines) {
  const desc = [];
  const tags = [];
  let cur = null;
  for (const l of lines) {
    const t = /^@(\w+)\s*(.*)$/.exec(l.trim());
    if (t) { cur = { tag: t[1], text: t[2] }; tags.push(cur); continue; }
    if (cur) cur.text += `\n${l}`;
    else desc.push(l);
  }
  return { desc: clean(desc.join('\n')), tags };
}

const clean = s => s.replace(/<\/?info>|<\/?warn>/g, '').replace(/\{@link\s+([^}|\s]+)(?:\s*\|?\s*([^}]*))?\}/g, (_, a, b) => b || a).replace(/\n{3,}/g, '\n\n').trim();

function paramsOf(tags) {
  return tags.filter(t => t.tag === 'param').map(t => {
    const m = /^(?:\{([^}]*)\}\s*)?(\[?[\w.$]+(?:=[^\]]*)?\]?)\s*(?:-\s*)?([\s\S]*)$/.exec(t.text.trim()) || [];
    return { name: m[2] || t.text, type: m[1] || '', desc: clean(m[3] || '').split('\n')[0] };
  });
}

function examplesOf(tags) {
  return tags.filter(t => t.tag === 'example').slice(0, 2).map(t => t.text.replace(/```\w*\n?/g, '').trim().slice(0, 700));
}

// ---- discord.js (JS + JSDoc) ----------------------------------------------
function fromDiscordJs(dir) {
  const entries = [];
  for (const file of walk(path.join(dir, 'src'), '.js')) {
    const src = fs.readFileSync(file, 'utf8');
    const rel = path.relative(dir, file);
    const classes = [...src.matchAll(/^class (\w+)/gm)].map(m => ({ name: m[1], at: m.index }));
    const classAt = off => classes.filter(c => c.at <= off).pop()?.name;
    for (const b of jsdocBlocks(src)) {
      const { desc, tags } = parseTags(b.body);
      const has = n => tags.find(t => t.tag === n);
      if (has('private') || has('internal')) continue;
      let kind, name;
      const typedef = has('typedef');
      const event = has('event');
      if (typedef) { kind = 'typedef'; name = typedef.text.replace(/^\{[^}]*\}\s*/, '').trim().split(/\s/)[0]; }
      else if (event) { kind = 'event'; name = event.text.trim().split(/\s/)[0]; }
      else {
        const n = b.next;
        let m;
        if ((m = /^class (\w+)/.exec(n))) { kind = 'class'; name = m[1]; }
        else if ((m = /^(?:static\s+)?(?:async\s+)?(?:\*\s*)?(get|set)\s+(\w+)\s*\(/.exec(n))) { kind = 'property'; name = `${classAt(b.offset)}#${m[2]}`; }
        else if ((m = /^(static\s+)?(?:async\s+)?(?:\*\s*)?(\w+)\s*\(/.exec(n)) && !['if', 'for', 'while', 'switch', 'catch', 'function', 'return'].includes(m[2])) {
          kind = 'method'; name = `${classAt(b.offset)}${m[1] ? '.' : '#'}${m[2]}`;
        } else if ((m = /^this\.(\w+)\s*=/.exec(n))) { kind = 'property'; name = `${classAt(b.offset)}#${m[1]}`; }
        else continue;
        if (name.startsWith('undefined')) continue;
        if (kind === 'method' && /#_|#constructor$/.test(name)) continue;
      }
      if (!desc && kind !== 'typedef' && kind !== 'class') continue;
      const ret = has('returns') || has('return');
      const type = has('type');
      entries.push({
        src: 'discord.js', kind, name, desc,
        params: paramsOf(tags),
        props: tags.filter(t => t.tag === 'property').map(t => t.text.split('\n')[0]).slice(0, 30),
        returns: ret ? ret.text.split('\n')[0] : type ? type.text.split('\n')[0] : '',
        extends: has('extends')?.text.trim() || '',
        deprecated: !!has('deprecated'),
        examples: examplesOf(tags),
        file: rel,
      });
    }
  }
  return entries;
}

// ---- @discordjs/builders (d.ts + TSDoc) -------------------------------------
function fromBuilders(dir) {
  const file = path.join(dir, 'dist', 'index.d.ts');
  const src = fs.readFileSync(file, 'utf8');
  const decls = [...src.matchAll(/^(?:export )?declare (?:abstract )?(class|interface|function|const|enum) (\w+)/gm)].map(m => ({ name: m[2], at: m.index }));
  const declAt = off => decls.filter(c => c.at <= off).pop()?.name;
  const entries = [];
  for (const b of jsdocBlocks(src)) {
    const { desc, tags } = parseTags(b.body);
    if (!desc || tags.some(t => t.tag === 'internal' || t.tag === 'privateRemarks' && false)) continue;
    let m, kind, name;
    if ((m = /^(?:export )?declare (?:abstract )?(class|interface|function|const|enum) (\w+)/.exec(b.next))) { kind = m[1] === 'function' ? 'function' : 'class'; name = m[2]; }
    else if ((m = /^(?:static |readonly |abstract )*(\w+)\??\s*(\(|<|:)/.exec(b.next))) { kind = m[2] === ':' ? 'property' : 'method'; name = `${declAt(b.offset)}#${m[1]}`; }
    else continue;
    entries.push({
      src: '@discordjs/builders', kind, name, desc,
      params: tags.filter(t => t.tag === 'param').map(t => { const [n, ...d] = t.text.split(' - '); return { name: n.trim(), type: '', desc: d.join(' - ').split('\n')[0] }; }),
      returns: '', signature: b.next.slice(0, 200), examples: examplesOf(tags),
      remarks: clean(tags.find(t => t.tag === 'remarks')?.text || '').slice(0, 400),
      file: 'dist/index.d.ts',
    });
  }
  return entries;
}

// ---- discord-api-types Routes (REST endpoint list) -------------------------
function fromRoutes(dir) {
  const file = path.join(dir, '_generated_', 'rest', 'v10', 'interfaces.d.ts');
  const src = fs.readFileSync(file, 'utf8');
  const decls = [...src.matchAll(/^export interface (\w+)/gm)].map(m => ({ name: m[1], at: m.index }));
  const declAt = off => decls.filter(c => c.at <= off).pop()?.name;
  const entries = [];
  for (const b of jsdocBlocks(src)) {
    const text = b.body.join('\n');
    if (!/Route for:/.test(text)) continue;
    const endpoints = [...text.matchAll(/-\s+(GET|POST|PUT|PATCH|DELETE)\s+`([^`]+)`/g)].map(m => ({ method: m[1], path: m[2] }));
    const fn = /^(\w+)\s*\(([^)]*)\)/.exec(b.next);
    if (!fn || !endpoints.length) continue;
    const group = declAt(b.offset) === 'CDNRoutesDeclarations' ? 'CDNRoutes' : 'Routes';
    const extra = b.body.filter(l => l && !/Route for:|^-\s+(GET|POST|PUT|PATCH|DELETE)\s/.test(l.trim())).join(' ').trim();
    entries.push({
      src: 'discord-api-types', kind: 'route', name: `${group}.${fn[1]}`, desc: extra,
      params: fn[2] ? fn[2].split(',').map(p => ({ name: p.trim(), type: '', desc: '' })) : [],
      endpoints, returns: '', examples: [], file: '_generated_/rest/v10/interfaces.d.ts',
    });
  }
  return entries;
}

function build() {
  const djs = pkgDir('discord.js');
  const builders = pkgDir('@discordjs/builders');
  const apiTypes = pkgDir('discord-api-types');
  const entries = [...fromDiscordJs(djs), ...fromBuilders(builders), ...fromRoutes(apiTypes)];
  const index = {
    generatedAt: new Date().toISOString(),
    sources: { 'discord.js': version(djs), '@discordjs/builders': version(builders), 'discord-api-types': version(apiTypes) },
    entries,
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(index));
  const byKind = {};
  for (const e of entries) byKind[e.kind] = (byKind[e.kind] || 0) + 1;
  return { file: OUT, entries: entries.length, byKind, sources: index.sources };
}

module.exports = { build, OUT };

if (require.main === module) {
  const r = build();
  console.log(`docs index: ${r.entries} entries -> ${r.file}`);
  console.log(JSON.stringify({ byKind: r.byKind, sources: r.sources }));
}
