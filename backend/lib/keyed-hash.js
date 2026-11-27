'use strict';

// Keyed hashes that stand in for a visitor's IP in the review and ban tables, so no raw
// address is ever stored there.
//
//   const kh = makeKeyedHash(process.env.REVIEW_SECRET);   // the CALLER reads env
//   kh.voterKey('word-counter', ip)  → hex HMAC-SHA256(secret, '<tool>:' + rateKey(ip))
//   kh.banKey(ip)                    → hex HMAC-SHA256(secret, rateKey(ip))
//   kh.netKey(ip)                    → hex HMAC-SHA256(secret, 'net:' + netPrefix(ip))   (IPv4 /24, IPv6 /48)
//
// voterKey and banKey fold the address with rateKey (lib/client-ip.js): IPv4 as is, IPv6 to its /64.
// One IPv6 subscriber holds a whole /64, so keying on the full address would let them
// vote 2^64 times and step around a ban by changing the interface id. netKey is coarser on
// purpose: it names the network (a /48 holds 65,536 /64s), so a cap on it limits what one
// provider allocation can do however many subscribers or interface ids it spreads over.
//
// Why HMAC and not a plain hash: the IPv4 space is small enough to hash exhaustively in
// minutes, so sha256(ip) is reversible by anyone holding the DB. With a secret key the
// table is useless without the secret. Rotating the secret orphans every stored key
// (old reviews can no longer be matched to their author, old bans stop matching).
//
// An address that is not a valid IP throws instead of hashing a placeholder: a shared
// placeholder key would make every such visitor "the same voter" and let them replace
// each other's reviews.

const crypto = require('crypto');
const net = require('net');
const { rateKey, netPrefix } = require('./client-ip');

const TOOL_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MIN_SECRET_BYTES = 32;

function cleanIp(ip) {
  const s = String(ip ?? '').split('%')[0];
  if (!net.isIP(s)) throw new Error('keyed-hash: not an IP address');
  return s;
}
const foldIp = ip => rateKey(cleanIp(ip));

function makeKeyedHash(secret) {
  const key = Buffer.isBuffer(secret) ? Buffer.from(secret) : Buffer.from(String(secret ?? ''), 'utf8');
  if (key.length < MIN_SECRET_BYTES) throw new Error(`keyed-hash: secret must be at least ${MIN_SECRET_BYTES} bytes`);

  const hmac = text => crypto.createHmac('sha256', key).update(text).digest('hex');

  function voterKey(toolId, ip) {
    if (typeof toolId !== 'string' || !TOOL_ID_RE.test(toolId)) throw new Error('keyed-hash: bad tool id');
    return hmac(`${toolId}:${foldIp(ip)}`);
  }

  function banKey(ip) {
    return hmac(foldIp(ip));
  }

  function netKey(ip) {
    return hmac(`net:${netPrefix(cleanIp(ip))}`);
  }

  return { voterKey, banKey, netKey };
}

module.exports = { makeKeyedHash, MIN_SECRET_BYTES };
