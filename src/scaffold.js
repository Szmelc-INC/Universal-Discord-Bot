'use strict';
// `agentbot new-module <name>`: writes modules/<name>.js from the template.
const fs = require('node:fs');
const path = require('node:path');
const { NAME_RE } = require('./loader');
const { TEMPLATE_FILE } = require('./paths');

function createModule(name, dir) {
  if (!name || !NAME_RE.test(name)) throw new Error('module name must match /^[a-z][a-z0-9_-]{0,31}$/');
  const file = path.join(dir, `${name}.js`);
  if (fs.existsSync(file)) throw new Error(`refusing to overwrite ${file}`);
  const tmpl = fs.readFileSync(TEMPLATE_FILE, 'utf8');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, tmpl.replaceAll('__NAME__', name), { flag: 'wx' });
  return file;
}

module.exports = { createModule };
