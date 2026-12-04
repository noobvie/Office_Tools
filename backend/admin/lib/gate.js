'use strict';

// The admin network gate: who may even see that an admin exists.
//
//   decide(ip, countryHeader, { allowCidrs, allowCountries }) → 'allow' | 'deny'
//   explain(…same…)                                          → { allow, via: 'cidr'|'country'|null }
//
// Order: a source address inside ADMIN_ALLOW_CIDRS is always allowed. Otherwise the
// visitor's country must be in ADMIN_ALLOW_COUNTRIES. Everything else is denied (the
// server answers a plain 404).
//
// Trust: `ip` must be clientIp(req) (lib/client-ip.js: X-Real-IP believed only from the
// loopback nginx) and `countryHeader` must be nginx's X-OT-Country, which nginx fills
// from CF-IPCountry ONLY when the TCP peer is a Cloudflare range and leaves empty
// otherwise. A forged CF-IPCountry sent straight to the origin therefore arrives here as
// an empty country, and an empty or unknown country can pass the CIDR list only.
//
// Fail closed everywhere: an unparsable ip, an empty or malformed country, Cloudflare's
// 'XX' (unknown) and an invalid list entry all count as "not allowed". Two empty lists
// deny everyone; the deploy-menu break-glass adds the SSH client's address.

const net = require('net');

const COUNTRY_RE = /^[A-Z0-9]{2}$/;   // ISO 3166-1 alpha-2, plus Cloudflare's T1 (Tor)
const UNKNOWN_COUNTRIES = new Set(['XX']);

// Widest prefix a SAVED allow-list entry may have: an IPv4 /16 (65,536 addresses) and an
// IPv6 /32 (a provider-sized allocation). A CIDR entry also lifts the 50/h global lockout
// for the source (lib/auth.js), so a wide one hands every address inside it a guessing
// budget. A /16 or /32 still covers an ISP block the operator knowingly picks; anything
// wider (even `0.0.0.0/1` + `128.0.0.0/1`, which together are the whole internet) needs
// the break-glass CLI's --force. Entries already stored are honoured by compile() as is.
const MIN_PREFIX = Object.freeze({ ipv4: 16, ipv6: 32 });

/** IPv4-mapped IPv6 (::ffff:1.2.3.4 or ::ffff:102:304) → the IPv4 address; else unchanged. */
function unmap(ip) {
  const s = String(ip ?? '').trim().split('%')[0];
  if (!net.isIPv6(s)) return s;
  const dotted = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
  if (dotted && net.isIPv4(dotted[1])) return dotted[1];
  const hex = s.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i);
  if (hex) {
    const a = parseInt(hex[1], 16), b = parseInt(hex[2], 16);
    return [a >> 8, a & 255, b >> 8, b & 255].join('.');
  }
  return s;
}

/** "203.0.113.0/24" | "2001:db8::/48" | a bare address → { address, prefix, family } or null.
 *  A /0 is refused: "0.0.0.0/0" in an ALLOW list is almost always a typo for "nothing",
 *  and it would open the admin to the whole internet. */
function parseCidr(entry) {
  if (typeof entry !== 'string') return null;
  const s = entry.trim();
  const m = s.match(/^([^/\s]+)(?:\/(\d{1,3}))?$/);
  if (!m) return null;
  let address = m[1];
  let prefix = m[2] === undefined ? null : Number(m[2]);
  const mapped = unmap(address);
  if (mapped !== address && net.isIPv4(mapped)) {            // a mapped-v4 entry is a v4 entry
    if (prefix !== null) { if (prefix < 96) return null; prefix -= 96; }
    address = mapped;
  }
  const family = net.isIPv4(address) ? 'ipv4' : net.isIPv6(address) ? 'ipv6' : null;
  if (!family) return null;
  const max = family === 'ipv4' ? 32 : 128;
  if (prefix === null) prefix = max;
  if (prefix < 1 || prefix > max) return null;
  return { address, prefix, family };
}

/** Upper-case a country code; '' when it is missing, malformed or unknown. */
function normalizeCountry(c) {
  const s = typeof c === 'string' ? c.trim().toUpperCase() : '';
  return COUNTRY_RE.test(s) && !UNKNOWN_COUNTRIES.has(s) ? s : '';
}

// The last compiled lists, keyed by their content (not object identity, so a caller that
// edits the arrays in place can never be served a stale list).
let cache = { key: null, value: null };

function compile(settings) {
  const key = JSON.stringify([settings?.allowCidrs ?? null, settings?.allowCountries ?? null]);
  if (cache.key === key) return cache.value;
  const list = new net.BlockList();   // used as an ALLOW list despite the class name
  let cidrCount = 0;
  for (const e of Array.isArray(settings?.allowCidrs) ? settings.allowCidrs : []) {
    const c = parseCidr(e);
    if (!c) continue;                  // skipping a bad ALLOW entry fails closed
    list.addSubnet(c.address, c.prefix, c.family);
    cidrCount++;
  }
  const countries = new Set();
  for (const c of Array.isArray(settings?.allowCountries) ? settings.allowCountries : []) {
    const n = normalizeCountry(c);
    if (n) countries.add(n);
  }
  const out = { list, cidrCount, countries };
  cache = { key, value: out };
  return out;
}

function explain(ip, countryHeader, settings) {
  const { list, cidrCount, countries } = compile(settings);
  const addr = unmap(ip);
  const family = net.isIPv4(addr) ? 'ipv4' : net.isIPv6(addr) ? 'ipv6' : null;
  if (!family) return { allow: false, via: null };
  if (cidrCount && list.check(addr, family)) return { allow: true, via: 'cidr' };
  const country = normalizeCountry(countryHeader);
  if (country && countries.has(country)) return { allow: true, via: 'country' };
  return { allow: false, via: null };
}

function decide(ip, countryHeader, settings) {
  return explain(ip, countryHeader, settings).allow ? 'allow' : 'deny';
}

/** null when the parsed entry's prefix is narrow enough to save, else the reason. */
function widePrefixProblem(c) {
  const min = MIN_PREFIX[c.family];
  if (c.prefix >= min) return null;
  return `${c.address}/${c.prefix} is wider than a /${min} (${c.family === 'ipv4' ? 'IPv4' : 'IPv6'}); ` +
    'every address inside it would get its own password guesses';
}

/** Validate and normalise lists before they are saved (admin settings, break-glass CLI).
 *  Prefixes wider than MIN_PREFIX are refused unless `allowWide` (only the CLI's --force
 *  passes it; the web settings route must not).
 *  → { ok, errors: [string], value: { allowCidrs, allowCountries } } */
function validateGateSettings({ allowCidrs = [], allowCountries = [] } = {}, { allowWide = false } = {}) {
  const errors = [];
  const cidrs = [];
  const countries = [];
  if (!Array.isArray(allowCidrs)) errors.push('allowCidrs must be a list');
  else for (const e of allowCidrs) {
    const c = parseCidr(e);
    if (!c) { errors.push(`not a valid address or CIDR: ${String(e).slice(0, 64)}`); continue; }
    const wide = allowWide ? null : widePrefixProblem(c);
    if (wide) { errors.push(wide); continue; }
    const text = `${c.address}/${c.prefix}`;
    if (!cidrs.includes(text)) cidrs.push(text);
  }
  if (!Array.isArray(allowCountries)) errors.push('allowCountries must be a list');
  else for (const e of allowCountries) {
    const n = normalizeCountry(e);
    if (!n) { errors.push(`not a valid country code: ${String(e).slice(0, 8)}`); continue; }
    if (!countries.includes(n)) countries.push(n);
  }
  if (cidrs.length > 256) errors.push('at most 256 CIDR entries');
  if (countries.length > 300) errors.push('at most 300 countries');
  return { ok: errors.length === 0, errors, value: { allowCidrs: cidrs, allowCountries: countries } };
}

module.exports = {
  decide, explain, parseCidr, normalizeCountry, validateGateSettings, widePrefixProblem, unmap, compile, MIN_PREFIX,
};
