/* js/rtc-peer.js — shared WebRTC plumbing, exposed as window.OTRtc. Opt-in: include it after
   js/common.js only on pages that open peer connections (File Drop, Screen Share).

   Two pieces, both page-agnostic (no DOM, no signaling transport of their own):

   refreshIce([apiBase]) → Promise<RTCConfiguration-ish {iceServers}>
     ICE servers come from the backend (GET /api/tools/turn → {iceServers, ttl}) so a TURN password
     is never baked into a public page: the server hands out short-lived credentials. TURN is the
     relay for networks where STUN alone finds no path (AP/client isolation, symmetric NAT). The
     answer is cached until a minute before the credentials lapse (never less than a minute),
     concurrent callers share one fetch, and any failure keeps the last good config — at first the
     STUN-only fallback, so direct connections still work with no TURN server at all. Call it (and
     await it) before creating the first peer so TURN is in the config that peer is built with.

   createPeer(opts) → { pc, polite, handleSignal(data), close(), closed }
     One RTCPeerConnection driven by the "perfect negotiation" pattern: either side may add tracks
     or channels at any time; onnegotiationneeded makes the offer, and when both sides offer at
     once the impolite peer ignores the incoming offer while the polite one rolls back and answers.
     The two ends MUST pick opposite `polite` values. Signals are {sdp} or {candidate} objects; the
     caller moves them over its own transport. handleSignal() applies them strictly in arrival
     order, so a candidate never races ahead of the description it belongs to.
       opts.polite         boolean
       opts.sendSignal     function(data) — required; deliver data to the other peer
       opts.onTrack        function(RTCTrackEvent)
       opts.onDataChannel  function(RTCDataChannel) — a channel the OTHER side created
       opts.onState        function(connectionState)
       opts.onError        function(Error) — negotiation errors; ignored when omitted
       opts.config         RTCConfiguration — default: the cached refreshIce() result
       opts.forceRelay     boolean — iceTransportPolicy 'relay' (testing a TURN server)

   routeType(pc) → Promise<'direct' | 'relayed' | null>
     From getStats(): the selected candidate pair, 'relayed' when either end is a TURN candidate.
     null while nothing is selected yet or when the browser reports no pair. */
(function () {
  'use strict';

  const FALLBACK_ICE = [{ urls: ['stun:stun.cloudflare.com:3478', 'stun:stun.l.google.com:19302'] }];
  let iceConfig = { iceServers: FALLBACK_ICE };
  let iceExpiry = 0;
  let iceInFlight = null;

  function baseUrl(apiBase) {
    if (apiBase) return String(apiBase).replace(/\/+$/, '');
    return typeof otApiBase === 'function' ? otApiBase() : '';
  }

  function refreshIce(apiBase) {
    if (Date.now() < iceExpiry) return Promise.resolve(iceConfig);
    if (iceInFlight) return iceInFlight;
    const url = baseUrl(apiBase) + '/api/tools/turn';
    iceInFlight = (async () => {
      try {
        const r = await fetch(url, { cache: 'no-store' });
        if (r.ok) {
          const j = await r.json();
          if (j && Array.isArray(j.iceServers) && j.iceServers.length) {
            iceConfig = { iceServers: j.iceServers };
            iceExpiry = Date.now() + Math.max(60, (Number(j.ttl) || 3600) - 60) * 1000;
          }
        }
      } catch { /* keep the last good (or fallback) config */ }
      finally { iceInFlight = null; }
      return iceConfig;
    })();
    return iceInFlight;
  }

  function createPeer(opts) {
    const o = opts || {};
    if (typeof o.sendSignal !== 'function') throw new TypeError('createPeer: sendSignal is required');
    const report = typeof o.onError === 'function' ? o.onError : () => {};
    const config = Object.assign({}, o.config || iceConfig);
    if (o.forceRelay) config.iceTransportPolicy = 'relay';

    const pc = new RTCPeerConnection(config);
    const polite = !!o.polite;
    let makingOffer = false;
    let ignoreOffer = false;
    let closed = false;
    let chain = Promise.resolve();

    const send = data => { if (!closed) o.sendSignal(data); };

    pc.onicecandidate = e => send({ candidate: e.candidate });
    pc.onnegotiationneeded = async () => {
      try {
        makingOffer = true;
        await pc.setLocalDescription();
        send({ sdp: pc.localDescription });
      } catch (err) { if (!closed) report(err); }
      finally { makingOffer = false; }
    };
    if (typeof o.onTrack === 'function') pc.ontrack = e => { if (!closed) o.onTrack(e); };
    if (typeof o.onDataChannel === 'function') pc.ondatachannel = e => { if (!closed) o.onDataChannel(e.channel); };
    if (typeof o.onState === 'function') pc.onconnectionstatechange = () => { if (!closed) o.onState(pc.connectionState); };

    async function apply(data) {
      if (closed || !data || typeof data !== 'object') return;
      try {
        if (data.sdp) {
          const isOffer = data.sdp.type === 'offer';
          const collision = isOffer && (makingOffer || pc.signalingState !== 'stable');
          ignoreOffer = !polite && collision;
          if (ignoreOffer) return;
          await pc.setRemoteDescription(data.sdp);
          if (isOffer) {
            await pc.setLocalDescription();
            send({ sdp: pc.localDescription });
          }
        } else if ('candidate' in data) {
          if (data.candidate) {
            try { await pc.addIceCandidate(data.candidate); }
            catch (err) { if (!ignoreOffer && !closed) report(err); }
          }
        }
      } catch (err) { if (!closed) report(err); }
    }

    return {
      pc,
      polite,
      handleSignal(data) { chain = chain.then(() => apply(data)); return chain; },
      close() {
        if (closed) return;
        closed = true;
        try { pc.close(); } catch { /* already closed */ }
      },
      get closed() { return closed; },
    };
  }

  async function routeType(pc) {
    try {
      const stats = await pc.getStats();
      let pair = null;
      stats.forEach(r => {
        if (!pair && r.type === 'transport' && r.selectedCandidatePairId) pair = stats.get(r.selectedCandidatePairId) || null;
      });
      if (!pair) stats.forEach(r => { if (!pair && r.type === 'candidate-pair' && r.selected) pair = r; });
      if (!pair) return null;
      const local = stats.get(pair.localCandidateId);
      const remote = stats.get(pair.remoteCandidateId);
      if (!local || !remote) return null;
      return local.candidateType === 'relay' || remote.candidateType === 'relay' ? 'relayed' : 'direct';
    } catch { return null; }
  }

  window.OTRtc = Object.freeze({
    FALLBACK_ICE,
    refreshIce,
    iceConfig: () => iceConfig,
    createPeer,
    routeType,
  });
})();
