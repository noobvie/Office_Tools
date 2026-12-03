'use strict';

// Deterministic test media: `mediaFor(id, size)` returns the same bytes for the same id every
// time (an mp4 `ftyp` box header, then a pattern seeded by the id), so a test can predict the
// sha256 of what fake-ytdlp-big.js writes.

const crypto = require('crypto');

const MiB = 1024 * 1024;

function mediaFor(id, size = 5 * MiB + 12345) {
  const buf = Buffer.alloc(size);
  let block = crypto.createHash('sha256').update(id).digest();
  for (let off = 0; off < size; off += block.length) {
    block.copy(buf, off, 0, Math.min(block.length, size - off));
    block = crypto.createHash('sha256').update(block).digest();
  }
  buf.writeUInt32BE(0x18, 0);
  buf.write('ftypmp42', 4, 'latin1');
  return buf;
}

module.exports = { mediaFor, MiB };
