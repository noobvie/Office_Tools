# WebRTC tools — File Drop, Chat Room, Screen Share

Read this before touching `js/rtc-peer.js`, `tools/screen-share/`, `tools/file-drop/`, or any of the
`/drop-ws`, `/chat-ws`, `/share-ws` signaling code.

## How the three relate

| Tool | Signaling socket | Payload path | Server sees |
|---|---|---|---|
| File Drop (`tools/file-drop/`) | `/drop-ws` — peers grouped by public IP + 6-digit room codes | WebRTC DataChannel, browser ↔ browser | SDP/ICE only |
| Chat Room (`tools/chat-room/`) | `/chat-ws` — 8-char room codes, many members | messages relayed by the server in memory; files uploaded and deleted with the room | everything (not WebRTC) |
| Screen Share (`tools/screen-share/`) | `/share-ws` — 8-char code (Chat Room alphabet), one host + one viewer, knock/admit | WebRTC media tracks + one DataChannel `session` | SDP/ICE + the viewer's display name |

All three WebSockets go through the shared upgrade router (`backend/lib/ws-common.js`: Origin check,
tool-state gate, frame parsing) and each has its own `location = /tools-api/<x>-ws` block in
`lib/nginx.sh` (the generic `/tools-api/` block lacks the Upgrade headers). The page builds the URL
from `otApiBase()`: `API.replace(/^http/, 'ws') + '/share-ws'`.

ICE servers for both WebRTC tools come from `GET /api/tools/turn` → `{iceServers, ttl}` (short-lived
TURN credentials; STUN-only fallback when it fails). A new WebRTC tool needs its id on that row of
`backend/lib/tool-state-routes.js`.

## `js/rtc-peer.js` — `window.OTRtc` (opt-in include, after common.js)

Page-agnostic: no DOM, no transport. Used by File Drop and Screen Share. The semantics below were
extracted from File Drop's original inline code, so a change here changes File Drop too.

- `refreshIce([apiBase])` → `Promise<{iceServers}>`. Cached until a minute before `ttl` lapses (min
  60 s), concurrent callers share one fetch, failures keep the last good config. **Await it before
  creating the first peer** so TURN is in that peer's config.
- `iceConfig()` → the current cached config. `FALLBACK_ICE` → the STUN-only list.
- `createPeer({ polite, sendSignal, onTrack, onDataChannel, onState, onError, config, forceRelay })`
  → `{ pc, polite, handleSignal(data), close(), closed }`. Perfect negotiation: `onnegotiationneeded`
  makes the offer; on an offer collision the impolite side ignores it, the polite side rolls back and
  answers. The two ends must choose opposite `polite`. Signals are `{sdp}` / `{candidate}` objects
  (`{candidate:null}` = end of candidates); `handleSignal` applies them strictly in arrival order.
  `forceRelay` sets `iceTransportPolicy:'relay'`.
- `routeType(pc)` → `'direct' | 'relayed' | null` from the selected candidate pair in `getStats()`.

## `/share-ws` protocol (JSON frames)

Authoritative description: header of `backend/lib/screen-share-signaling.js`. Summary:

- `{type:'host'}` → `{type:'hosted', code, id}`.
- `{type:'join', code, name}` → viewer `{type:'waiting'}`, host `{type:'knock', viewerId, name}`;
  or `{type:'error', code:'busy'|'not-found'|'too-many', message}`.
  Re-knock limits (server messages shown with textContent): `code:'cooldown'` + `retryAfter` seconds
  (denied or removed recently — the viewer stays on the join form, code kept, "Ask to watch" locked
  with a countdown), `code:'blocked'` (refused for the rest of that session — the code is dropped),
  `code:'knock-limit'` (this socket knocked 5 times on that session — ends, offers a page reload).
  A socket that closes without ever opening (tool paused/hidden → 503, or server down) reads as
  "unavailable", not "lost the connection".
- host `{type:'admit', viewerId}` → viewer `{type:'admitted', hostId}`, host `{type:'viewer', viewerId, name}`.
  host `{type:'deny', viewerId}` → viewer `{type:'denied'}`. Unanswered knock → viewer
  `{type:'denied', reason:'timeout'}`, host `{type:'peer-left', viewerId}`.
- `{type:'signal', data}` relayed only inside the admitted pair; dropped before admit.
- host `{type:'kick'}` → viewer `{type:'kicked'}` and host `{type:'peer-left'}`; viewer `{type:'leave'}`
  → host `{type:'peer-left'}`. The code stays valid: a removed viewer may knock again after the cooldown.
- host `{type:'end'}` / host socket close → viewer `{type:'ended'}`, session deleted. Session age
  limit → both get `{type:'ended', reason:'expired'}`.

## DataChannel `session` protocol (peer ↔ peer)

The host creates the channel (label `session`, ordered). Every message is JSON and validated on
receipt in `cleanDc()` (`tools/screen-share/protocol.js`): unknown `t`, wrong field types,
non-finite numbers, over-length strings or arrays → the whole message is dropped. Raw frames over
32 KB are dropped before parsing.

| Message | Rules |
|---|---|
| `{t:'chat', text}` | string ≤ 2000, control/bidi-override chars stripped, rendered with `textContent`; receiver keeps ≤ 20 per 10 s |
| `{t:'ptr', x, y}` | finite numbers clamped to 0..1; sender throttles to ~30 Hz; host only |
| `{t:'draw', id, pts, color}` | `id` `[A-Za-z0-9_-]{1,32}`, `pts` 1..200 `[x,y]` pairs (clamped), `color` integer index into `ScreenShareOverlay.PALETTE` — never a CSS string; a stroke streams as several messages with the same `id`; the overlay keeps ≤ 1000 points per stroke and ≤ 20 000 across live strokes, drops points past either cap, and never refreshes a full stroke's fade clock; host only |
| `{t:'clear'}` | either side |
| `{t:'media', screen, mic, cam, screenStreamId, camStreamId}` | booleans (`=== true`), ids strings ≤ 100; sent on channel open and on every change |
| `{t:'bye'}` | courtesy before leaving; the socket events are what actually end things |

`screen` tells the viewer the host paused sharing, since a
`replaceTrack(null)` only mutes the remote track.

## Screen Share media model

- Every sender attaches a container stream whose id reaches the peer as the msid: `sendScreen`
  (screen video + tab/system audio) and `sendAv` (mic + webcam). The receiver routes a track by
  matching `e.streams[0].id` against `screenStreamId` / `camStreamId` from the `media` message.
- A sender slot is created once with `addTrack` (renegotiates) and swapped with `replaceTrack`
  afterwards (no renegotiation), so the msid never changes: re-sharing after the browser's own
  "Stop sharing" (`track.onended`), camera off/on and mic re-acquire all reuse the slot.
- Screen track `contentHint` is `'detail'` (sharp text) by default, toggled to `'motion'`.
- The viewer's pointer/drawings render only on the host's in-page preview and its optional Document
  Picture-in-Picture window (Chromium, feature-detected). Each overlay surface runs rAF on its own
  window, because Chrome stops rAF in a hidden/covered tab — the host's tab while it presents.
- Coordinates are normalised to the video's content box after `object-fit: contain` letterboxing
  (`ScreenShareOverlay.contentBox`).
- `?relay=1` on the page URL forces TURN-only ICE, for testing a relay server.

## Files

- `js/rtc-peer.js` — OTRtc (shared).
- `tools/file-drop/index.html` — one inline script. `getPC(peerId)` wraps `OTRtc.createPeer` in a
  per-peer record `{pc, peer, dc, …}`: polite = `String(myId) > String(peerId)`, signals go over
  `/drop-ws` as `{type:'signal', to, data}`, the sender creates the `drop` DataChannel
  (`ensureChannel`, 25 s timeout), `failed`/`closed` → `teardownPeer` → `peer.close()`; negotiation
  errors are `console.warn`ed. Every path that may create a peer awaits `OTRtc.refreshIce()` first.
- `tools/screen-share/index.html` (markup + CSS), `screen-share.js` (signaling, media, DC, chat),
  `overlay.js` (pointer/draw model, input, painting, the PiP window), `protocol.js` (DataChannel message validation).
- ⚠ `scripts/check-tools.js` scans `js/*.js` and tool `index.html` (plus `sw.js` for hosts), not
  other page-local `.js` files: review `tools/screen-share/*.js` by eye for innerHTML, console and colours.
