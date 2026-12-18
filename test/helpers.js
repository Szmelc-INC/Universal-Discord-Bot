'use strict';
// Test isolation: temp state dir + temp socket, set BEFORE src/paths is required.
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'agentbot-test-'));
process.env.AGENTBOT_STATE = path.join(TMP, 'state');
process.env.AGENTBOT_SOCKET = path.join(TMP, 'run', 'test.sock');

const OWNER = '818166724641030193';
const GUILD = '1510884964382806176';
const DENIED = '940431029037072416';

function testConfig() {
  return require('../src/config').normalize({
    ownerId: OWNER, allowedUsers: [OWNER], allowedGuilds: [GUILD, DENIED], deniedGuilds: [DENIED],
  });
}

module.exports = { TMP, OWNER, GUILD, DENIED, testConfig };
