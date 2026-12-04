/* Screen Share — page logic.
   Signaling: the /share-ws WebSocket (host / join / knock / admit / signal …), a pure relay.
   Media and the "session" DataChannel: one RTCPeerConnection from js/rtc-peer.js, host impolite,
   viewer polite. Pointer and drawing: overlay.js. Protocols: flowcharts/webrtc-tools.md. */
'use strict';

const API = otApiBase();
const $ = id => document.getElementById(id);
const Overlay = window.ScreenShareOverlay;
const { CTL_RE, DC_MAX_BYTES, CHAT_MAX, cleanDc } = window.ScreenShareProtocol;

const CODE_RE = /^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$/;   // the Chat Room alphabet (no 0/O/1/I/L)
const CODE_STRIP = /[^ABCDEFGHJKMNPQRSTUVWXYZ23456789]/g;
const LOG_MAX = 300;
const KNOCK_MS = 60_000;
const CHAT_IN_PER_10S = 20;
// ?relay=1 forces TURN-only ICE: the way to prove a relay server works.
const FORCE_RELAY = new URLSearchParams(location.search).get('relay') === '1';
const HAS_RTC = typeof RTCPeerConnection === 'function' && !!window.OTRtc;
const CAN_SHARE = HAS_RTC && !!(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function');
const CAN_PIP = 'documentPictureInPicture' in window;

const noMedia = () => ({ t: 'media', screen: false, mic: false, cam: false, screenStreamId: '', camStreamId: '' });

const S = {
  role: null,              // 'host' | 'viewer' | null (lobby)
  ws: null,
  code: '',
  inSession: false,
  knockId: null, knockTimer: 0,
  pendingAdmit: null,      // host: viewerId admitted, its `viewer` frame not yet received
  peerName: '',
  viewerId: null,          // host: the admitted viewer's id, to match peer-left
  gen: 0,                  // bumped on every peer teardown; async work started earlier checks it
  peer: null, peerReady: null, dc: null, restarted: false,
  screen: null,            // host's getDisplayMedia stream
  noScreenAudio: false,    // this browser rejected audio:true once
  mic: null, cam: null,    // local MediaStreamTracks
  micBusy: false, camBusy: false,   // a getUserMedia prompt is open
  sendScreen: null, sendAv: null,   // container streams: their ids reach the peer as msid
  senders: { sv: null, sa: null, mic: null, cam: null },
  remote: new Map(),       // remote stream id → MediaStream
  remoteMedia: noMedia(),
  hint: 'detail',
  mode: 'off', color: 0, fit: true,
  routeTimer: 0,
  chatIn: [],              // arrival times of recent incoming chat lines
  pip: null,               // { win, video, detach }
};

const model = Overlay.createModel();
model.attach($('overlay'), $('mainVideo'), window);

/* ── small helpers ── */
const cleanName = s => String(s ?? '').replace(CTL_RE, '').trim().slice(0, 32);
const errName = err => (err && err.name) || 'Error';
const liveTrack = t => !!t && t.readyState === 'live';
const screenTrack = () => (S.screen && S.screen.getVideoTracks()[0]) || null;
const sharing = () => liveTrack(screenTrack());
const peerLabel = () => (S.role === 'host' ? (S.peerName || 'Viewer') : 'Host');
function stopTrack(t) { if (t) { try { t.stop(); } catch { /* already stopped */ } } }
function show(id, on) { $(id).hidden = !on; }
function savedName() { try { return cleanName(localStorage.getItem('ss-name')); } catch { return ''; } }
function saveName(n) { try { localStorage.setItem('ss-name', n); } catch { /* storage blocked */ } }

/* ── WebSocket (signaling) ── */
function wsUrl() { return API.replace(/^http/, 'ws').replace(/\/+$/, '') + '/share-ws'; }
function wsSend(obj) { if (S.ws && S.ws.readyState === 1) S.ws.send(JSON.stringify(obj)); }
function closeWs() { const ws = S.ws; S.ws = null; if (ws) { try { ws.close(); } catch { /* closing */ } } }
function openWs(onOpen) {
  closeWs();
  let ws;
  try { ws = new WebSocket(wsUrl()); } catch { endAll('Could not reach the server. Try again in a moment.', true); return; }
  S.ws = ws;
  let opened = false;
  ws.onopen = () => { opened = true; if (S.ws === ws) onOpen(); };
  ws.onmessage = e => {
    if (S.ws !== ws || typeof e.data !== 'string') return;
    let m; try { m = JSON.parse(e.data); } catch { return; }
    if (m && typeof m.type === 'string') onServer(m);
  };
  ws.onclose = () => {
    if (S.ws !== ws) return;
    S.ws = null;
    if (!S.role) return;
    // Never opened: the server refused the upgrade (tool paused/hidden → 503) or is down.
    endAll(opened ? 'Lost the connection to the server, so the session has ended.'
                  : 'Screen Share is unavailable right now (the service is offline or paused).', true);
  };
  ws.onerror = () => { try { ws.close(); } catch { /* closing */ } };
}

function onServer(m) {
  switch (m.type) {
    case 'hosted':
      if (S.role !== 'host' || typeof m.code !== 'string' || !CODE_RE.test(m.code)) return;
      S.code = m.code;
      $('hostCode').textContent = m.code;
      setHostStatus(true, 'waiting for a viewer');
      return;
    case 'knock':     if (S.role === 'host' && !S.inSession) showKnock(m.viewerId, m.name); return;
    case 'viewer':
      if (S.role !== 'host') return;
      hideKnock();
      S.pendingAdmit = null;
      S.viewerId = m.viewerId;
      S.peerName = cleanName(m.name) || 'Viewer';
      enterSession();
      S.peerReady = startPeer();
      return;
    case 'peer-left':   // the admitted viewer went, or a pending knock was withdrawn / timed out
      if (S.role !== 'host') return;
      if (S.knockId !== null && m.viewerId === S.knockId) { hideKnock(); $('hostErr').textContent = 'The request was withdrawn or expired.'; return; }
      if (S.pendingAdmit !== null && m.viewerId === S.pendingAdmit) { admitFailed('The viewer left before the session started. Nothing was shared.'); return; }
      if (S.inSession && m.viewerId === S.viewerId) viewerGone(`${S.peerName || 'The viewer'} left.`);
      return;
    case 'waiting':   if (S.role === 'viewer') { show('lobby', false); show('waitPanel', true); } return;
    case 'admitted':
      if (S.role !== 'viewer' || S.inSession) return;
      enterSession();
      S.peerReady = startPeer();
      return;
    case 'denied':
      if (S.role === 'viewer') endAll(m.reason === 'timeout' ? 'The host did not answer in time. You can ask again.' : 'The host declined your request.', true);
      return;
    case 'kicked':  if (S.role === 'viewer') endAll('The host removed you from the session. You can ask to watch again with the same code after a short wait.', true); return;
    case 'ended':
      if (m.reason === 'expired') endAll('The session reached its time limit and was closed. Start a new one to continue.', false);
      else if (S.role === 'viewer') endAll('The host ended the session.', false);
      return;
    case 'signal':  onSignal(m.data); return;
    case 'error':   onServerError(m); return;
  }
}

function serverErrorText(m) {
  if (typeof m.message === 'string' && m.message && ['cooldown', 'blocked', 'knock-limit'].includes(m.code)) return m.message.replace(CTL_RE, '').slice(0, 200);
  if (m.code === 'cooldown') return 'You were turned away a moment ago. Wait, then ask again.';
  if (m.code === 'blocked') return 'The host has turned down too many requests from you in this session.';
  if (m.code === 'knock-limit') return 'Too many requests to this session from this page.';
  if (m.code === 'busy') return 'Someone is already watching (or waiting to) in that session.';
  if (m.code === 'not-found') return 'No session with that code. Check it and try again.';
  return typeof m.message === 'string' && m.message ? m.message.replace(CTL_RE, '').slice(0, 200) : 'Something went wrong. Try again.';
}
function onServerError(m) {
  const text = serverErrorText(m);
  if (S.inSession) { sysMsg(text); return; }
  if (S.role === 'host' && S.code) {
    if (S.pendingAdmit !== null) admitFailed(text); else $('hostErr').textContent = text;
    return;
  }
  // cooldown: back on the join form with the code kept and "Ask to watch" locked until retryAfter runs out.
  // blocked: refused for the rest of that session, so the code is dropped. knock-limit: this socket is
  // spent on that session; reloading the page is the way to start clean.
  endAll(text, true);
  if (m.code === 'cooldown') startCooldown(m.retryAfter);
  if (m.code === 'blocked' || m.code === 'knock-limit') $('joinCode').value = '';
  show('reloadBtn', m.code === 'knock-limit');
}

/** Viewer: lock the join button for retryAfter seconds (server value, clamped), with a countdown. */
let cooldownTimer = 0;
function startCooldown(retryAfter) {
  const secs = Number.isFinite(retryAfter) ? Math.min(3600, Math.max(1, Math.ceil(retryAfter))) : 60;
  const until = Date.now() + secs * 1000;
  clearInterval(cooldownTimer);
  const tick = () => {
    const left = Math.ceil((until - Date.now()) / 1000);
    if (left <= 0 || S.role) {
      clearInterval(cooldownTimer); cooldownTimer = 0;
      if (!S.role) { $('joinBtn').disabled = !HAS_RTC; $('lobbyInfo').textContent = left <= 0 ? 'You can ask to watch again now.' : ''; }
      return;
    }
    $('joinBtn').disabled = true;
    $('lobbyInfo').textContent = `You can ask again in ${left} s.`;
  };
  tick();
  cooldownTimer = setInterval(tick, 1000);
}

function onSignal(data) {
  if (!S.peerReady || !data || typeof data !== 'object') return;
  const gen = S.gen;
  S.peerReady.then(() => { if (gen === S.gen && S.peer) S.peer.handleSignal(data); });
}

/* ── Lobby ── */
function startHosting() {
  if (!CAN_SHARE || S.role) return;
  $('lobbyErr').textContent = ''; $('lobbyInfo').textContent = ''; $('hostErr').textContent = '';
  S.role = 'host'; S.code = '';
  $('hostCode').textContent = '········';
  setHostStatus(false, 'connecting…');
  show('lobby', false); show('hostPanel', true);
  openWs(() => { setHostStatus(true, 'getting a code…'); wsSend({ type: 'host' }); });
}
function startJoin() {
  if (!HAS_RTC || S.role || cooldownTimer) return;
  show('reloadBtn', false);
  const code = $('joinCode').value.toUpperCase().replace(CODE_STRIP, '');
  const name = cleanName($('joinName').value);
  $('lobbyErr').textContent = ''; $('lobbyInfo').textContent = '';
  if (!CODE_RE.test(code)) { $('lobbyErr').textContent = 'Enter the 8-character code.'; return; }
  if (!name) { $('lobbyErr').textContent = 'Enter your name so the host knows who is asking.'; return; }
  saveName(name);
  S.role = 'viewer'; S.code = code;
  $('joinBtn').disabled = true;
  openWs(() => wsSend({ type: 'join', code, name }));
}
function setHostStatus(on, text) {
  $('hostDot').className = 'ss-dot ' + (on ? 'on' : 'off');
  $('hostStatus').textContent = text;
}

function showKnock(viewerId, name) {
  if (!(typeof viewerId === 'string' && viewerId.length <= 64) && !Number.isFinite(viewerId)) return;
  S.knockId = viewerId;
  $('knockName').textContent = cleanName(name) || 'Someone';
  $('hostErr').textContent = '';
  show('knockBox', true);
  const until = Date.now() + KNOCK_MS;
  clearInterval(S.knockTimer);
  const tick = () => {
    const left = Math.ceil((until - Date.now()) / 1000);
    if (left <= 0) { hideKnock(); $('hostErr').textContent = 'The request expired.'; return; }
    $('knockLeft').textContent = `(expires in ${left} s)`;
  };
  tick();
  S.knockTimer = setInterval(tick, 1000);
}
function hideKnock() { clearInterval(S.knockTimer); S.knockTimer = 0; S.knockId = null; show('knockBox', false); }
function admit() {
  if (S.knockId === null) return;
  S.pendingAdmit = S.knockId;
  wsSend({ type: 'admit', viewerId: S.knockId });
  hideKnock();
  if (!sharing()) pickScreen();   // inside the Admit click, so the picker has its user gesture
}
/** Host: an admit that never became a session (viewer left, or the server refused the admit). */
function admitFailed(text) {
  S.pendingAdmit = null;
  if (S.screen) { S.screen.getTracks().forEach(stopTrack); S.screen = null; showPreview(); }
  $('hostErr').textContent = text;
  updateUi();
}
function deny() {
  if (S.knockId === null) return;
  wsSend({ type: 'deny', viewerId: S.knockId });
  hideKnock();
}

/* ── Session view ── */
function enterSession() {
  S.inSession = true;
  show('lobby', false); show('hostPanel', false); show('waitPanel', false); show('session', true);
  $('session').dataset.role = S.role;
  $('sessCode').textContent = S.code;
  $('roleLabel').textContent = S.role === 'host' ? `Sharing with ${S.peerName}` : 'Watching';
  $('leaveBtn').textContent = S.role === 'host' ? 'End session' : 'Leave';
  $('bannerName').textContent = S.peerName;
  $('mainVideo').muted = S.role === 'host';   // the host's preview of its own screen never plays sound
  $('chatLog').textContent = '';
  setConn('warn', 'connecting…');
  sysMsg(S.role === 'host'
    ? `${S.peerName} was admitted. Only what you pick in the browser's picker is shown.`
    : 'You are in. The host is choosing what to share…');
  updateUi();
}

function setConn(kind, text) {
  $('connDot').className = 'ss-dot ' + kind;
  $('connText').textContent = text;
}

function updateUi() {
  const host = S.role === 'host';
  const live = sharing();
  const rm = S.remoteMedia;
  show('shareBanner', host && S.inSession && live);
  document.title = (host && live ? '🔴 Sharing — ' : '') + 'Screen Share — Share Your Screen in the Browser, No Install | Office Tools';

  let ph = '';
  if (host && !live) ph = 'You are not sharing anything. Click “Share screen” to pick a screen, window or tab.';
  if (!host && !(rm.screen && S.remote.get(rm.screenStreamId))) {
    ph = S.dc && S.dc.readyState === 'open' ? 'The host is not sharing right now.' : 'Waiting for the host’s screen…';
  }
  $('placeholder').textContent = ph;
  show('placeholder', !!ph);

  $('shareBtn').textContent = live ? '🖥️ Share something else' : '🖥️ Share screen';
  $('hintBtn').textContent = S.hint === 'detail' ? '📄 Sharp text' : '🎞️ Smooth motion';
  show('pipBtn', host && CAN_PIP && live);
  $('pipBtn').textContent = S.pip ? '🪟 Close floating preview' : '🪟 Floating preview';

  const micLive = liveTrack(S.mic);
  $('micBtn').textContent = !micLive ? '🎤 Turn on mic' : S.mic.enabled ? '🎤 Mic on — mute' : '🔇 Muted — unmute';
  $('micBtn').setAttribute('aria-pressed', String(micLive && S.mic.enabled));
  $('camBtn').textContent = S.cam ? '📷 Camera off' : '📷 Camera';
  $('camBtn').setAttribute('aria-pressed', String(!!S.cam));
  $('micBtn').disabled = S.micBusy;
  $('camBtn').disabled = S.camBusy;

  for (const [id, m] of [['modeOff', 'off'], ['modePtr', 'ptr'], ['modeDraw', 'draw']]) $(id).setAttribute('aria-pressed', String(S.mode === m));
  $('overlay').classList.toggle('input', !host && S.mode !== 'off');
  document.querySelectorAll('.ss-swatch').forEach(b => b.setAttribute('aria-pressed', String(Number(b.dataset.c) === S.color)));
  $('fitBtn').textContent = S.fit ? '🔍 Actual size' : '🔍 Fit to window';

  $('overlayNote').textContent = host
    ? `Pointer and drawings from ${S.peerName || 'the viewer'} appear only on this preview${CAN_PIP ? ' and in the floating preview window' : ''} — never on your real desktop. Nobody can control your computer.`
    : 'Your laser pointer and drawings appear on the host’s preview of their screen, not on their real desktop. You cannot control their computer.';
}

/* ── Peer connection ── */
async function startPeer() {
  const gen = S.gen;
  await OTRtc.refreshIce(API);
  if (gen !== S.gen || !S.inSession) return;
  S.sendScreen = new MediaStream();
  S.sendAv = new MediaStream();
  S.senders = { sv: null, sa: null, mic: null, cam: null };
  S.remote = new Map();
  S.remoteMedia = noMedia();
  S.restarted = false;
  S.peer = OTRtc.createPeer({
    polite: S.role === 'viewer',
    forceRelay: FORCE_RELAY,
    sendSignal: data => wsSend({ type: 'signal', data }),
    onTrack: e => { if (gen === S.gen) onRemoteTrack(e); },
    onDataChannel: ch => { if (gen === S.gen && ch.label === 'session') setupDc(ch); },
    onState: st => { if (gen === S.gen) onPcState(st); },
  });
  if (S.role === 'host') {
    setupDc(S.peer.pc.createDataChannel('session', { ordered: true }));
    pushScreenTracks();
  }
}

function onPcState(st) {
  clearInterval(S.routeTimer); S.routeTimer = 0;
  if (st === 'connected') {
    S.restarted = false;   // each later drop gets its own ICE restart
    setConn('on', 'connected');
    const poll = () => {
      if (!S.peer) return;
      OTRtc.routeType(S.peer.pc).then(t => {
        if (!S.peer || S.peer.pc.connectionState !== 'connected') return;
        setConn('on', t === 'relayed' ? 'connected · relayed (encrypted)' : t === 'direct' ? 'connected · direct peer-to-peer' : 'connected');
      });
    };
    poll();
    S.routeTimer = setInterval(poll, 5000);
  } else if (st === 'disconnected') {
    setConn('warn', 'connection unstable — reconnecting…');
  } else if (st === 'failed') {
    if (!S.restarted && S.peer) {
      S.restarted = true;
      setConn('warn', 'reconnecting…');
      try { S.peer.pc.restartIce(); } catch { /* old browser: no ICE restart */ }
    } else {
      setConn('off', 'connection failed');
      sysMsg('The connection failed. Both networks may block direct connections and no relay was available.');
    }
  } else if (st === 'connecting' || st === 'new') {
    setConn('warn', 'connecting…');
  }
}

/* A sender is created once (addTrack → renegotiation) and swapped with replaceTrack afterwards,
   so the stream id the peer learned for it never changes. Assignment is synchronous on purpose:
   two overlapping calls must not both addTrack the same slot. */
function setSender(key, track, stream) {
  const pc = S.peer && S.peer.pc;
  if (!pc) return Promise.resolve();
  const s = S.senders[key];
  if (s) return s.replaceTrack(track).catch(() => {});
  if (track) { try { S.senders[key] = pc.addTrack(track, stream); } catch { /* pc closed */ } }
  return Promise.resolve();
}
function pushScreenTracks() {
  const v = sharing() ? screenTrack() : null;
  const a = v ? S.screen.getAudioTracks()[0] || null : null;
  return Promise.all([setSender('sv', v, S.sendScreen), setSender('sa', a, S.sendScreen)]);
}

function mediaState() {
  return {
    t: 'media',
    screen: S.role === 'host' && sharing(),
    mic: liveTrack(S.mic) && S.mic.enabled,
    cam: liveTrack(S.cam),
    screenStreamId: S.sendScreen ? S.sendScreen.id : '',
    camStreamId: S.sendAv ? S.sendAv.id : '',
  };
}
const sendMedia = () => dcSend(mediaState());

/* ── Host: screen capture ── */
async function pickScreen() {
  if (!CAN_SHARE) return;
  const gen = S.gen;
  let stream;
  try {
    stream = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: { ideal: 30, max: 30 } },
      audio: !S.noScreenAudio,
      selfBrowserSurface: 'exclude',   // Chromium: keep this tab out of the list (a hall of mirrors)
      surfaceSwitching: 'include',
    });
  } catch (err) {
    if (errName(err) === 'TypeError' && !S.noScreenAudio) S.noScreenAudio = true;
    const msg = errName(err) === 'NotAllowedError'
      ? 'The picker was closed, so nothing is being shared. Click “Share screen” to try again.'
      : `Could not capture the screen (${errName(err)}). Click “Share screen” to try again.`;
    if (S.inSession) sysMsg(msg); else $('hostErr').textContent = msg;
    return;
  }
  const v = stream.getVideoTracks()[0];
  // The picker may resolve before the server's `viewer` frame (pendingAdmit), but if the viewer left or the
  // session ended meanwhile, capture for nobody is dropped.
  if (!v || S.role !== 'host' || gen !== S.gen || !(S.inSession || S.pendingAdmit !== null)) {
    stream.getTracks().forEach(stopTrack);
    if (v && S.role === 'host' && !S.inSession) $('hostErr').textContent = 'The viewer was no longer there when you picked a screen, so nothing was shared.';
    return;
  }
  if (S.screen && S.screen !== stream) S.screen.getTracks().forEach(stopTrack);
  S.screen = stream;
  try { v.contentHint = S.hint; } catch { /* unsupported */ }
  v.addEventListener('ended', () => { if (S.screen === stream) screenStopped('You stopped sharing from the browser’s bar.'); });
  showPreview();
  await pushScreenTracks();
  sendMedia();
  if (S.inSession) sysMsg(`Sharing your screen with ${S.peerName}.`);
  updateUi();
}
function showPreview() {
  const src = sharing() ? new MediaStream([screenTrack()]) : null;
  $('mainVideo').srcObject = src;
  if (src) $('mainVideo').play().catch(() => {});
  if (S.pip) { S.pip.video.srcObject = src; if (src) S.pip.video.play().catch(() => {}); }
}
function screenStopped(why) {
  if (S.screen) S.screen.getTracks().forEach(stopTrack);
  S.screen = null;
  closePip();
  showPreview();
  pushScreenTracks().then(sendMedia);
  if (S.inSession && why) sysMsg(why + ' The viewer stays connected — click “Share screen” to share again.');
  updateUi();
}
function toggleHint() {
  S.hint = S.hint === 'detail' ? 'motion' : 'detail';
  const v = screenTrack();
  if (v) { try { v.contentHint = S.hint; } catch { /* unsupported */ } }
  updateUi();
}

/* ── Mic / camera (both roles) ── */
async function toggleMic() {
  if (liveTrack(S.mic)) { S.mic.enabled = !S.mic.enabled; sendMedia(); updateUi(); return; }
  if (S.micBusy) return;
  const gen = S.gen;
  let track;
  S.micBusy = true; updateUi();
  try {
    const st = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
    track = st.getAudioTracks()[0];
  } catch (err) { sysMsg(`Microphone unavailable (${errName(err)}).`); return; }
  finally { S.micBusy = false; updateUi(); }
  // A track that arrives after the session moved on, or while one is already live, is released at once.
  if (!track || gen !== S.gen || !S.peer || liveTrack(S.mic)) { stopTrack(track); return; }
  S.mic = track;
  track.addEventListener('ended', () => { if (S.mic === track) { S.mic = null; sendMedia(); updateUi(); } });
  await setSender('mic', track, S.sendAv);
  sendMedia(); updateUi();
}
async function toggleCam() {
  if (S.cam) {
    const t = S.cam; S.cam = null; stopTrack(t);
    await setSender('cam', null, S.sendAv);
    $('selfCam').srcObject = null; show('selfCam', false);
    sendMedia(); updateUi();
    return;
  }
  if (S.camBusy) return;
  const gen = S.gen;
  let track;
  S.camBusy = true; updateUi();
  try {
    const st = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 15, max: 24 } } });
    track = st.getVideoTracks()[0];
  } catch (err) { sysMsg(`Camera unavailable (${errName(err)}).`); return; }
  finally { S.camBusy = false; updateUi(); }
  if (!track || gen !== S.gen || !S.peer || S.cam) { stopTrack(track); return; }
  S.cam = track;
  track.addEventListener('ended', () => { if (S.cam === track) toggleCam(); });
  $('selfCam').srcObject = new MediaStream([track]); show('selfCam', true);
  $('selfCam').play().catch(() => {});
  await setSender('cam', track, S.sendAv);
  sendMedia(); updateUi();
}

/* ── Remote media ── */
function onRemoteTrack(e) {
  const st = e.streams && e.streams[0];
  if (!st) return;   // every sender on this page attaches a stream; a bare track has no known role
  S.remote.set(st.id, st);
  routeRemote();
}
function playEl(el) {
  el.play().catch(err => {
    if (errName(err) !== 'NotAllowedError') return;
    // Autoplay with sound refused: play muted and offer one click to turn sound on.
    if (!el.muted && el.tagName === 'VIDEO') { el.muted = true; el.play().catch(() => {}); }
    show('unmuteBtn', true);
  });
}
function attach(el, stream) {
  if (el.srcObject === stream) return;
  el.srcObject = stream;
  if (stream) playEl(el);
}
function routeRemote() {
  const rm = S.remoteMedia;
  const scr = rm.screen ? S.remote.get(rm.screenStreamId) || null : null;
  const av = S.remote.get(rm.camStreamId) || null;
  if (S.role === 'viewer') attach($('mainVideo'), scr);
  attach($('remoteCam'), rm.cam ? av : null);
  show('remoteCam', !!(rm.cam && av));
  attach($('remoteAudio'), av);
  updateUi();
}
function unmute() {
  show('unmuteBtn', false);
  if (S.role === 'viewer') { $('mainVideo').muted = false; $('mainVideo').play().catch(() => {}); }
  $('remoteAudio').play().catch(() => {});
}

/* ── DataChannel "session" (validation: protocol.js) ── */
function setupDc(ch) {
  S.dc = ch;
  ch.onopen = () => { if (S.dc === ch) { sendMedia(); updateUi(); } };
  ch.onclose = () => { if (S.dc === ch) { S.dc = null; updateUi(); } };
  ch.onmessage = e => { if (S.dc === ch) onDcMessage(e.data); };
}
function dcSend(obj) {
  const dc = S.dc;
  if (!dc || dc.readyState !== 'open') return false;
  if (obj.t === 'ptr' && dc.bufferedAmount > 256 * 1024) return false;   // a stale pointer is worthless; skip it under backpressure
  try { dc.send(JSON.stringify(obj)); return true; } catch { return false; }
}

function onDcMessage(raw) {
  if (typeof raw !== 'string' || raw.length > DC_MAX_BYTES) return;
  let m; try { m = JSON.parse(raw); } catch { return; }
  const msg = cleanDc(m);
  if (!msg) return;
  const host = S.role === 'host';
  switch (msg.t) {
    case 'chat': {
      const now = Date.now();
      S.chatIn = S.chatIn.filter(t => now - t < 10_000);
      if (S.chatIn.length >= CHAT_IN_PER_10S) return;
      S.chatIn.push(now);
      addChat(peerLabel(), msg.text, false);
      return;
    }
    case 'ptr':   if (host) model.pointer(msg.x, msg.y); return;
    case 'draw':  if (host) model.stroke('v' + msg.id, msg.pts, msg.color); return;
    case 'clear': model.clear(); return;
    case 'media': {
      const was = S.remoteMedia;
      S.remoteMedia = msg;
      if (!host && was.screen && !msg.screen) sysMsg('The host stopped sharing.');
      if (!host && !was.screen && msg.screen) sysMsg('The host is sharing their screen.');
      routeRemote();
      return;
    }
    case 'bye': sysMsg(`${peerLabel()} is leaving.`); return;
  }
}

/* ── Chat ── */
function appendLog(node) {
  const log = $('chatLog');
  const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 40;
  log.appendChild(node);
  while (log.childElementCount > LOG_MAX) log.firstElementChild.remove();
  if (atBottom) log.scrollTop = log.scrollHeight;
}
function addChat(who, text, mine) {
  const wrap = document.createElement('div');
  wrap.className = 'ss-msg' + (mine ? ' mine' : '');
  const meta = document.createElement('div');
  meta.className = 'ss-msg-meta';
  let time = '';
  try { time = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); } catch { /* no Intl */ }
  meta.textContent = who + (time ? ' · ' + time : '');
  const bubble = document.createElement('div');
  bubble.className = 'ss-bubble';
  bubble.textContent = text;
  wrap.append(meta, bubble);
  appendLog(wrap);
}
function sysMsg(text) {
  const d = document.createElement('div');
  d.className = 'ss-sys';
  d.textContent = text;
  appendLog(d);
}
function sendChat() {
  const input = $('chatInput');
  const text = input.value.replace(CTL_RE, '').trim().slice(0, CHAT_MAX);
  if (!text) return;
  if (!dcSend({ t: 'chat', text })) { sysMsg('Not connected yet — message not sent.'); return; }
  addChat('You', text, true);
  input.value = '';
}

/* ── Viewer view controls ── */
function setMode(m) { S.mode = m; updateUi(); }
function sizeStage() {
  const v = $('mainVideo'), stage = $('stage');
  if (S.fit || !v.videoWidth) { stage.style.width = ''; stage.style.height = ''; return; }
  const dpr = window.devicePixelRatio || 1;   // one video pixel per device pixel
  stage.style.width = Math.round(v.videoWidth / dpr) + 'px';
  stage.style.height = Math.round(v.videoHeight / dpr) + 'px';
}
function toggleFit() {
  S.fit = !S.fit;
  $('viewport').classList.toggle('actual', !S.fit);
  sizeStage(); updateUi();
}
function toggleFullscreen() {
  const vp = $('viewport');
  if (document.fullscreenElement || document.webkitFullscreenElement) {
    (document.exitFullscreen || document.webkitExitFullscreen).call(document);
    return;
  }
  const req = vp.requestFullscreen || vp.webkitRequestFullscreen;
  if (req) { Promise.resolve(req.call(vp)).catch(() => {}); return; }
  // iOS Safari has fullscreen for <video> only: the marks layer cannot come along.
  const v = $('mainVideo');
  if (v.webkitEnterFullscreen) v.webkitEnterFullscreen();
}

/* ── Host: Document Picture-in-Picture preview (Chromium) ── */
async function togglePip() {
  if (S.pip) { closePip(); return; }
  if (!CAN_PIP || !sharing()) return;
  let surface;
  try { surface = await Overlay.openPipWindow(); }
  catch (err) { sysMsg(`Could not open the floating preview (${errName(err)}).`); return; }
  const { win, video, canvas } = surface;
  S.pip = { win, video, detach: model.attach(canvas, video, win) };
  win.addEventListener('pagehide', () => {
    if (!S.pip || S.pip.win !== win) return;
    S.pip.detach(); S.pip = null; updateUi();
  });
  showPreview();
  updateUi();
}
function closePip() {
  const p = S.pip;
  if (!p) return;
  S.pip = null;
  p.detach();
  try { p.win.close(); } catch { /* already closed */ }
}

/* ── Teardown ── */
function teardownPeer() {
  S.gen++;
  clearInterval(S.routeTimer); S.routeTimer = 0;
  if (S.dc) { try { S.dc.close(); } catch { /* closed */ } S.dc = null; }
  if (S.peer) { S.peer.close(); S.peer = null; }
  S.peerReady = null;
  stopTrack(S.mic); S.mic = null;
  stopTrack(S.cam); S.cam = null;
  S.senders = { sv: null, sa: null, mic: null, cam: null };
  S.remote = new Map();
  S.remoteMedia = noMedia();
  for (const id of ['remoteCam', 'selfCam', 'remoteAudio']) $(id).srcObject = null;
  show('remoteCam', false); show('selfCam', false); show('unmuteBtn', false);
  if (S.role === 'viewer') $('mainVideo').srcObject = null;
  model.clear();
}
/** Host: the viewer is gone (left, removed, or dropped). The code stays valid for a new knock;
 *  the capture stops, so nothing keeps running for nobody. */
function viewerGone(text) {
  teardownPeer();
  screenStopped('');
  S.inSession = false; S.peerName = ''; S.viewerId = null; S.pendingAdmit = null;
  show('session', false); show('hostPanel', true);
  $('hostErr').textContent = text + ' Your code still works if they want to come back.';
  setHostStatus(true, 'waiting for a viewer');
  updateUi();
}
/** Back to the lobby. isError picks the red line over the neutral one. */
function endAll(text, isError) {
  const wasViewer = S.role === 'viewer', code = S.code;
  teardownPeer();
  if (S.screen) { S.screen.getTracks().forEach(stopTrack); S.screen = null; }
  closePip();
  hideKnock();
  S.role = null; S.inSession = false; S.code = ''; S.peerName = ''; S.viewerId = null; S.pendingAdmit = null; S.mode = 'off';
  closeWs();
  $('mainVideo').srcObject = null;
  show('session', false); show('hostPanel', false); show('waitPanel', false); show('lobby', true);
  $('joinBtn').disabled = !HAS_RTC || !!cooldownTimer;
  if (wasViewer && code) $('joinCode').value = code;
  $('lobbyErr').textContent = isError ? text || '' : '';
  $('lobbyInfo').textContent = isError ? '' : text || '';
  updateUi();
}
function leave() {
  if (S.role === 'host') {
    dcSend({ t: 'bye' });
    wsSend({ type: 'end' });
    endAll('You ended the session.', false);
  } else if (S.role === 'viewer') {
    dcSend({ t: 'bye' });
    wsSend({ type: 'leave' });
    endAll('You left the session.', false);
  }
}
function kick() {
  if (S.role !== 'host' || !S.inSession) return;
  wsSend({ type: 'kick' });
  viewerGone(`You removed ${S.peerName || 'the viewer'}.`);
}

/* ── Wiring ── */
(function init() {
  if (!HAS_RTC) {
    $('hostBtn').disabled = true; $('joinBtn').disabled = true;
    $('lobbyErr').textContent = 'This browser does not support WebRTC, which screen sharing needs. Try a current Chrome, Edge, Firefox or Safari.';
  } else if (!CAN_SHARE) {
    $('hostBtn').disabled = true;
    $('hostUnsupported').textContent = window.isSecureContext
      ? 'This browser cannot share its screen — most phones and tablets cannot. You can still watch someone else’s screen here.'
      : 'Screen sharing needs a secure (https) page.';
    show('hostUnsupported', true);
  }

  $('joinName').value = savedName();
  const fromHash = decodeURIComponent(location.hash.slice(1)).toUpperCase().replace(CODE_STRIP, '');
  if (CODE_RE.test(fromHash)) $('joinCode').value = fromHash;
  // The code is a bearer secret: keep it out of history and out of anything that copies the URL.
  if (location.hash) { try { history.replaceState(null, '', location.pathname + location.search); } catch { /* sandboxed */ } }

  Overlay.PALETTE.forEach((c, i) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'ss-swatch';
    b.dataset.c = String(i);
    b.style.background = c;
    b.setAttribute('aria-label', 'Pen colour ' + (i + 1));
    b.addEventListener('click', () => { S.color = i; if (S.mode === 'off') S.mode = 'draw'; updateUi(); });
    $('palette').appendChild(b);
  });
  Overlay.bindInput(model, $('overlay'), $('mainVideo'), {
    mode: () => (S.role === 'viewer' && S.dc && S.dc.readyState === 'open' ? S.mode : 'off'),
    color: () => S.color,
    send: dcSend,
  });

  $('hostBtn').addEventListener('click', startHosting);
  $('reloadBtn').addEventListener('click', () => location.reload());
  $('joinBtn').addEventListener('click', startJoin);
  $('joinCode').addEventListener('input', e => { e.target.value = e.target.value.toUpperCase().replace(CODE_STRIP, ''); });
  for (const id of ['joinCode', 'joinName']) $(id).addEventListener('keydown', e => { if (e.key === 'Enter') startJoin(); });
  $('copyCodeBtn').addEventListener('click', e => { if (S.code) copyText(S.code, e.currentTarget); });
  $('copyLinkBtn').addEventListener('click', e => { if (S.code) copyText(location.origin + location.pathname + '#' + S.code, e.currentTarget); });
  $('hostCancelBtn').addEventListener('click', leave);
  $('waitCancelBtn').addEventListener('click', leave);
  $('admitBtn').addEventListener('click', admit);
  $('denyBtn').addEventListener('click', deny);
  $('leaveBtn').addEventListener('click', leave);
  $('kickBtn').addEventListener('click', kick);
  $('bannerStopBtn').addEventListener('click', () => screenStopped('You stopped sharing.'));
  $('shareBtn').addEventListener('click', pickScreen);
  $('hintBtn').addEventListener('click', toggleHint);
  $('pipBtn').addEventListener('click', togglePip);
  $('micBtn').addEventListener('click', toggleMic);
  $('camBtn').addEventListener('click', toggleCam);
  $('unmuteBtn').addEventListener('click', unmute);
  $('modeOff').addEventListener('click', () => setMode('off'));
  $('modePtr').addEventListener('click', () => setMode('ptr'));
  $('modeDraw').addEventListener('click', () => setMode('draw'));
  $('clearBtn').addEventListener('click', () => { model.clear(); dcSend({ t: 'clear' }); });
  $('fitBtn').addEventListener('click', toggleFit);
  $('fsBtn').addEventListener('click', toggleFullscreen);
  $('mainVideo').addEventListener('resize', sizeStage);
  $('chatSend').addEventListener('click', sendChat);
  $('chatInput').addEventListener('keydown', e => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); sendChat(); } });
  window.addEventListener('pagehide', () => {
    dcSend({ t: 'bye' });
    if (S.role === 'host') wsSend({ type: 'end' });
    else if (S.role === 'viewer') wsSend({ type: 'leave' });
  });
  updateUi();
})();
