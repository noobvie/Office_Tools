'use strict';

// The tool registry (OT_TOOLS) as the admin process sees it: parsed from the deployed
// <webRoot>/js/common.js by lib/tool-registry.js and re-read when that file changes, so a
// deploy that adds or drafts a tool shows up without restarting the admin. The mtime is
// checked at most every few seconds; a failed re-read keeps the last good list.

const fs = require('fs');
const path = require('path');
const toolRegistry = require('../../lib/tool-registry');

const RECHECK_MS = 5000;

/** → { getRegistry() → Array | null, webRoot }. `webRoot` null = no registry (tests). */
function makeRegistrySource({ webRoot, now = Date.now, recheckMs = RECHECK_MS } = {}) {
  const file = webRoot ? path.join(webRoot, 'js', 'common.js') : null;
  let list = null;
  let mtime = -1;
  let checkedAt = -Infinity;

  function getRegistry() {
    if (!file) return null;
    const t = now();
    if (list && t - checkedAt < recheckMs) return list;
    checkedAt = t;
    try {
      const m = fs.statSync(file).mtimeMs;
      if (m !== mtime || !list) {
        list = toolRegistry.loadFromFile(file);
        mtime = m;
      }
    } catch (e) {
      if (!list) console.error('[admin] cannot read the tool registry:', e?.message || e);
    }
    return list;
  }

  return { getRegistry, webRoot: webRoot || null };
}

/** The deployed site root: the parent of the first candidate tools/ directory that has a
 *  js/common.js beside it (TOOLS_DIR, deploy.sh's web root, the repo checkout); null if none. */
function findWebRoot(env = process.env) {
  const dir = toolRegistry.findToolsDir(toolRegistry.defaultToolsDirs(env));
  return dir ? path.dirname(dir) : null;
}

module.exports = { makeRegistrySource, findWebRoot, RECHECK_MS };
