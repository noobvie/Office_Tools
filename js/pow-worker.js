// Proof-of-work solver for the admin sign-in and the public review form, run in a Web Worker
// so the page stays usable. js/pow-worker.js and admin/js/pow-worker.js are one file kept in
// two places (the admin copy is served behind the network gate, the public one to everyone);
// a backend test fails when they differ.
//
//   in:  { token, bits }      the server's challenge (backend/lib/bot-guard/pow.js)
//   out: { solution }         a decimal counter i with sha256(`${token}:${i}`) starting with
//                             at least `bits` zero bits, as a string
//        { progress: i }      now and then, so the page can show it is alive
//        { error }            the message was not a usable challenge
//
// SHA-256 is written out here instead of calling crypto.subtle: the digest call is
// asynchronous and an order of magnitude slower in a tight loop. Only the first output word
// is needed (bits <= 32), and the result is tested against node's crypto in the backend tests.

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const H_INIT = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
const MAX_DIGITS = 16;          // the server accepts a solution of at most 16 digits
const REPORT_EVERY = 1 << 16;

const w = new Int32Array(64);
const H = new Int32Array(8);

const ror = (x, n) => (x >>> n) | (x << (32 - n));

/** Fold one 64-byte block of `buf` (from `off`) into H. */
function compress(buf, off) {
  for (let t = 0; t < 16; t++) {
    const j = off + t * 4;
    w[t] = (buf[j] << 24) | (buf[j + 1] << 16) | (buf[j + 2] << 8) | buf[j + 3];
  }
  for (let t = 16; t < 64; t++) {
    const a = w[t - 15];
    const b = w[t - 2];
    w[t] = (w[t - 16] + (ror(a, 7) ^ ror(a, 18) ^ (a >>> 3)) + w[t - 7] + (ror(b, 17) ^ ror(b, 19) ^ (b >>> 10))) | 0;
  }
  let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
  for (let t = 0; t < 64; t++) {
    const t1 = (h + (ror(e, 6) ^ ror(e, 11) ^ ror(e, 25)) + ((e & f) ^ (~e & g)) + K[t] + w[t]) | 0;
    const t2 = ((ror(a, 2) ^ ror(a, 13) ^ ror(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
    h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
  }
  H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
  H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
}

/** First 32 bits of sha256(buf[0..len)) as an unsigned number; `buf` is padded in place and
 *  must hold a whole number of blocks past `len`. */
function firstWord(buf, len) {
  buf.fill(0, len);
  buf[len] = 0x80;
  const total = Math.ceil((len + 9) / 64) * 64;
  const bitLen = len * 8;
  buf[total - 4] = (bitLen >>> 24) & 255; buf[total - 3] = (bitLen >>> 16) & 255;
  buf[total - 2] = (bitLen >>> 8) & 255; buf[total - 1] = bitLen & 255;
  for (let k = 0; k < 8; k++) H[k] = H_INIT[k];
  for (let off = 0; off < total; off += 64) compress(buf, off);
  return H[0] >>> 0;
}

/** The smallest i whose hash meets `bits` (1..32), as a decimal string. */
function solve(token, bits, report) {
  const prefix = new TextEncoder().encode(`${token}:`);
  const buf = new Uint8Array(Math.ceil((prefix.length + MAX_DIGITS + 9) / 64) * 64);
  buf.set(prefix);
  for (let i = 0; i < 1e15; i++) {
    const digits = String(i);
    let len = prefix.length;
    for (let j = 0; j < digits.length; j++) buf[len++] = digits.charCodeAt(j);
    if (Math.clz32(firstWord(buf, len)) >= bits) return digits;
    if (report && i % REPORT_EVERY === REPORT_EVERY - 1) report(i + 1);
  }
  return null;
}

self.onmessage = e => {
  const { token, bits } = e.data || {};
  if (typeof token !== 'string' || !token || !Number.isInteger(bits) || bits < 1 || bits > 32) {
    self.postMessage({ error: 'bad challenge' });
    return;
  }
  self.postMessage({ solution: solve(token, bits, n => self.postMessage({ progress: n })) });
};
