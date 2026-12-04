'use strict';

// The text of the one API-address helper in js/common.js, so a test can run it (or hand it to the
// sandbox another script runs in) without loading the whole of common.js. Not a test file.

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..', '..', '..');

function otApiBaseSource() {
  const m = /function otApiBase\(\) \{[\s\S]*?\n\}/.exec(fs.readFileSync(path.join(ROOT, 'js', 'common.js'), 'utf8'));
  if (!m) throw new Error('js/common.js has no otApiBase()');
  return m[0];
}

module.exports = { otApiBaseSource };
