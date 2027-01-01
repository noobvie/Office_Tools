'use strict';

// DATA: which tools use each backend endpoint, for the tool-state gate (lib/tool-state-gate.js).
// An endpoint answers 503 only when EVERY tool listed for it is not live, so an endpoint
// two tools share keeps working while one of them is paused.
//
// Keys are "METHOD path" with the path exactly as office-tools-server.js registers it;
// "WS path" is a WebSocket upgrade path. Built from the API paths each tools/<id>/ page
// calls (grep for /api/, /ip, /drop-ws, /chat-ws, /share-ws); test/router-coverage.test.js fails when
// a route of the server is in neither list, when a row names a route the server no longer
// has, or when a tool page calls an endpoint whose row does not list it.
//
// A new backend endpoint for a tool = one row here.

const ROUTES = {
  // Share
  'POST /api/tools/s':                       ['url-shortener'],
  'POST /api/tools/p':                       ['pastebin'],
  'GET /api/tools/p/:code':                  ['pastebin'],
  'POST /api/tools/f':                       ['file-share'],
  'GET /api/tools/f/:code':                  ['file-share'],
  'GET /api/tools/f/:code/download':         ['file-share'],
  'GET /api/tools/turn':                     ['file-drop', 'webrtc-ice-test', 'screen-share'],
  'WS /drop-ws':                             ['file-drop'],
  'WS /chat-ws':                             ['chat-room'],
  'WS /share-ws':                            ['screen-share'],
  'POST /api/chat/:code/upload':             ['chat-room'],
  'GET /api/chat/:code/file/:id':            ['chat-room'],

  // Network & Web. /api/portcheck has no tool page caller: it is the public probe service
  // the port checker stands for (external setup pages call it).
  'GET /api/resolve':                        ['port-checker'],
  'GET /api/portcheck':                      ['port-checker'],
  'GET /api/portcheckbatch':                 ['port-checker'],
  'GET /api/net/ping':                       ['ping'],
  'GET /api/net/traceroute':                 ['traceroute'],
  'GET /api/net/ptr':                        ['reverse-dns'],
  'GET /api/net/uptime':                     ['website-status'],
  'GET /api/net/proxy':                      ['web-proxy'],
  'GET /api/net/redirects':                  ['url-expander'],
  'GET /api/domain/whois':                   ['domain-checker'],
  'GET /api/domain/rdap':                    ['domain-checker'],
  'GET /api/domain/dns':                     ['dns-lookup', 'domain-checker'],
  'GET /api/domain/availability':            ['domain-checker'],
  'POST /api/domain/ai-suggest':             ['domain-checker'],
  'GET /api/ip/geo':                         ['ip-location', 'my-ip', 'vpn-leak-test', 'speed-test'],
  // The IP echo; the ip4./ip6. hostnames proxy to /ip for my-ip's "both at once" card.
  'GET /ip':                                 ['my-ip', 'dnsbl-checker', 'speed-test'],
  'GET /api/ip':                             ['my-ip', 'dnsbl-checker', 'speed-test'],
  'GET /api/speed/ping':                     ['speed-test'],
  'GET /api/speed/down':                     ['speed-test'],
  'POST /api/speed/up':                      ['speed-test'],

  // Email
  'GET /api/email/validate':                 ['email-validator'],
  'GET /api/email/disposable':               ['disposable-email'],
  'GET /api/email/deliverability':           ['email-deliverability'],
  'GET /api/email/dnsbl':                    ['dnsbl-checker'],
  'POST /api/email/inbox/new':               ['temp-inbox'],
  'GET /api/email/inbox/:address/messages':  ['temp-inbox'],
  'DELETE /api/email/inbox/:address':        ['temp-inbox'],
  // Called by the mail server, not a page: a paused inbox refuses mail (the MTA retries).
  'POST /api/email/inbox/ingest':            ['temp-inbox'],

  // Media
  'POST /api/photo/prompt':                  ['photo-editor'],
  // The page calls these through nginx's /yt-api/ prefix, which maps to /api/yt/.
  'GET /api/yt/':                            ['yt-downloader'],
  'GET /api/yt/status':                      ['yt-downloader'],
  'POST /api/yt/code':                       ['yt-downloader'],
  'POST /api/yt/jobs':                       ['yt-downloader'],
  'GET /api/yt/job':                         ['yt-downloader'],
  'POST /api/yt/job/cancel':                 ['yt-downloader'],
  'GET /api/yt/file':                        ['yt-downloader'],
};

// Endpoints no single tool owns; never gated.
const SHARED_INFRA = [
  'GET /api/captcha',         // the create forms of several tools and the feedback form
  'POST /api/feedback',       // the feedback form on every page
  'GET /api/health',
  'POST /api/tools/view',     // view counter (every page)
  'GET /api/tools/popular',   // hub
  'GET /api/tools/state',     // the states themselves
  // Ratings and comments, and the bot challenge their form needs. A review route answers only
  // for a live tool by itself (routes/reviews-public.js); they are not part of any tool's API.
  'GET /api/reviews/:tool',
  'POST /api/reviews/:tool',
  'POST /api/reviews/:tool/:id/report',
  'GET /api/bot/challenge',
  'GET /api/donate',          // the wallet on pages/donate.html (not a tool page)
  // Resolves a short link for the /s/<code> redirect page. Links already handed out keep
  // working in every state of the url-shortener; only creating new ones (POST /api/tools/s)
  // is gated.
  'GET /api/tools/s/:code',
  // The YouTube home worker (no page calls them). A paused tool must not strand a job that is
  // already uploading; the requester routes above are what the tool state stops.
  'POST /api/yt/worker/claim',
  'POST /api/yt/worker/heartbeat',
  'POST /api/yt/worker/upload/init',
  'PUT /api/yt/worker/chunk',
  'POST /api/yt/worker/complete',
  'POST /api/yt/worker/fail',
  'GET /api/yt/worker/ping',
];

// Prefixes outside the public API: the internal renderer is reached only through nginx's
// named location (lib/nginx_toolstate.sh).
const INTERNAL_PREFIXES = ['/internal/'];

module.exports = { ROUTES, SHARED_INFRA, INTERNAL_PREFIXES };
