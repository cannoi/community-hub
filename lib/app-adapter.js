'use strict';
/** Server-side product context adapter for the Community Hub AI integration. */
const pkg = require('../package.json');
const knowledge = require('../src/assistant-knowledge');
module.exports = {
  name: 'community-hub',
  version: pkg.version,
  getContext({ lang = 'en' } = {}) { return knowledge.forAI({ lang, version: pkg.version }); },
};
