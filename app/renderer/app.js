'use strict';
// Skippy renderer: auth, devices, WebRTC mesh (max 10), chat with history, file transfer over data channels.

const $ = s => document.querySelector(s);
const api = window.skippy;

const CHUNK = 64 * 1024;
const MAX_FILE = 2 * 1024 * 1024 * 1024; // 2 GB; received files stream to disk, not memory

let S = null;                 // persisted settings (from main process)
let ws = null;
let me = null;                // {id,name,callsign}
let token = '';
let pendingLogin = '';        // what the user typed, remembered as "last login"
let room = null;              // current room name when in a call
let wantedRoom = null;        // room to rejoin after a reconnect
let loggedIn = false;
let reconnectTimer = null;
let online = [];              // users currently logged in (for direct calls)
let dmWith = null;            // the other person in a direct call
let incomingCall = null, outgoingCall = null;

let localStream = null;
let micOn = true, camOn = true;
const roster = new Map();     // id -> user
const peers = new Map();      // id -> peer state
const files = new Map();      // fileId -> transfer state (blobs live only in memory)

// ---------- small helpers ----------
function show(id) {
  for (const s of document.querySelectorAll('.screen')) s.classList.toggle('hidden', s.id !== id);
}
let toastTimer;
function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.add('hidden'), 4000);
}
const fmtSize = n => n < 1024 ? n + ' B' : n < 1048576 ? (n / 1024).toFixed(1) + ' KB' : n < 1073741824 ? (n / 1048576).toFixed(1) + ' MB' : (n / 1073741824).toFixed(1) + ' GB';
const fmtTime = ts => new Date(ts).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const uuid = () => crypto.randomUUID();

// ---------- websocket ----------
function wsSend(o) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(o)); }

function connect() {
  return new Promise((resolve, reject) => {
    if (ws && ws.readyState === 1) return resolve();
    let url = ($('#server-url').value || S.serverUrl).trim();
    if (!/^wss?:\/\//.test(url)) url = 'ws://' + url;
    let sock;
    try { sock = new WebSocket(url); } catch { return reject(new Error('Bad server address.')); }
    try { serverHost = new URL(url).hostname; } catch { /* no relay host */ }
    const timer = setTimeout(() => { sock.close(); reject(new Error('Could not reach the server.')); }, 6000);
    sock.onopen = () => { clearTimeout(timer); ws = sock; resolve(); };
    sock.onerror = () => { clearTimeout(timer); reject(new Error('Could not reach the server.')); };
    sock.onmessage = ev => { let m; try { m = JSON.parse(ev.data); } catch { return; } onServer(m); };
    sock.onclose = () => { if (ws === sock) { ws = null; onDisconnected(); } };
  });
}

function onDisconnected() {
  if (!loggedIn) { if (resuming) retryResume(); return; }
  $('#conn-banner').classList.remove('hidden');
  // The server dropped us from the room, so tear down media and rebuild after reconnect.
  if (room) wantedRoom = room;
  clearCallUi();
  closeAllPeers();
  clearTimeout(reconnectTimer);
  reconnectTimer = setTimeout(reconnect, 3000);
}
async function reconnect() {
  try { await connect(); wsSend({ t: 'resume', token }); }
  catch { reconnectTimer = setTimeout(reconnect, 3000); }
}

// ---------- sign in again with the saved token ----------
// At computer startup the network or Tailscale is often not up yet, so keep trying instead of asking for the password.
let resuming = false, resumeTimer = null;
function startResume() {
  resuming = true; token = S.token;
  show('screen-resume');
  tryResume();
}
async function tryResume() {
  if (!resuming) return;
  try { await connect(); if (resuming) wsSend({ t: 'resume', token }); }
  catch { retryResume(); }
}
function retryResume() {
  if (!resuming) return;
  $('#resume-text').textContent = 'Waiting for the Skippy server. You will be signed in as soon as it answers.';
  clearTimeout(resumeTimer);
  resumeTimer = setTimeout(tryResume, 4000);
}
function stopResume() { resuming = false; clearTimeout(resumeTimer); }
$('#btn-resume-cancel').onclick = () => {
  stopResume(); token = '';
  if (ws) { ws.onclose = null; ws.close(); ws = null; }
  showLogin();
};

// ---------- settings ----------
async function openSettings() {
  const now = await api.loadSettings(); // autostart can also be changed from the tray menu
  $('#chk-autostart').checked = !!now.autostart;
  $('#chk-keepsigned').checked = S.keepSignedIn !== false;
  showModal('settings', true);
}
$('#btn-settings-login').onclick = $('#btn-settings-lobby').onclick = openSettings;
$('#btn-settings-close').onclick = () => showModal('settings', false);
$('#chk-keepsigned').onchange = e => {
  S.keepSignedIn = e.target.checked;
  // Turning it off forgets the saved login straight away; turning it on saves the current one.
  api.saveSettings({ keepSignedIn: S.keepSignedIn, token: S.keepSignedIn && loggedIn ? token : '' });
};

// ---------- server messages ----------
function onServer(m) {
  switch (m.t) {
    case 'authed': return onAuthed(m);
    case 'resume-failed':
      stopResume(); token = ''; api.saveSettings({ token: '' });
      if (loggedIn) { loggedIn = false; hardLeave(); toast('Session expired, please log in again.'); }
      return showLogin();
    case 'logged-out': return;
    case 'error':
      if (!loggedIn) $('#login-error').textContent = m.msg; else if (!$('#modal-messages').classList.contains('hidden')) $('#msg-error').textContent = m.msg; else if (!$('#modal-security').classList.contains('hidden')) $('#sec-error').textContent = m.msg; else toast(m.msg);
      if (!room) $('#join-error').textContent = m.msg;
      return;
    case 'room-full':
      wantedRoom = null;
      $('#join-error').textContent = `Room "${m.room}" is full (${m.max} participants max).`;
      return;
    case 'joined': return onJoined(m);
    case 'history': if (m.room === room) renderHistory(m.history); return;
    case 'peer-joined': roster.set(m.peer.id, m.peer); sysMsg(`${m.peer.name} joined`); makePeer(m.peer); updateCount(); return;
    case 'peer-left': {
      const u = roster.get(m.id); roster.delete(m.id);
      if (u) sysMsg(`${u.name} left`);
      closePeer(m.id); updateCount(); return;
    }
    case 'chat':
      if (m.msg.room === room) addMessage(m.msg, true);
      if (dmThread && m.msg.room === dmRoomName(dmThread.id)) addThreadMsg(m.msg); // same conversation, open in the Messages window
      return;
    case 'inbox': inbox = m.inbox || []; renderInbox(); return;
    case 'dm': return onDm(m);
    case 'dm-thread': return onDmThread(m);
    case 'signal': return onSignal(m.from, m.data);
    case 'password-reset': toast('Password changed.'); showRecoveryKey(m.recoveryKey, 'Your password is changed and every other device is signed out. This is your new recovery key - the old one no longer works.'); return;
    case 'recovery-new': $('#form-recovery').reset(); me.hasRecovery = true; showRecoveryKey(m.recoveryKey); return;
    case 'totp-required': $('#login-error').textContent = ''; showTotpStage(true); return;
    case 'totp-expired': showTotpStage(false); $('#login-error').textContent = 'Login timed out - please log in again.'; return;
    case 'totp-setup': return onTotpSetup(m);
    case 'totp-enabled': me.totp = true; showSec('codes'); $('#sec-codes-list').textContent = m.backupCodes.join('\n'); return;
    case 'totp-disabled': me.totp = false; $('#sec-error').textContent = ''; showSec('off'); toast('Two-factor authentication is off.'); return;
    case 'missed': renderMissed(m.calls || []); return;
    case 'presence': online = m.users; openRooms = m.rooms || []; renderPeople(); renderOpenRooms(); return;
    case 'calling': outgoingCall = m; $('#calling-title').textContent = `Calling ${m.to.name}…`; showModal('calling', true); ring('out'); return;
    case 'call-failed':
      outgoingCall = null; showModal('calling', false); stopRing();
      $('#call-error').textContent = m.msg; toast(m.msg); return;
    case 'incoming-call': return onIncomingCall(m);
    case 'call-cancelled':
      if (incomingCall?.callId === m.callId) { incomingCall = null; showModal('incoming', false); stopRing(); }
      return;
    case 'call-start': return startDirect(m);
    case 'call-added': outgoingCall = null; showModal('calling', false); stopRing(); toast(`${m.with.name} joined the call.`); return;
    case 'kicked': wantedRoom = null; hardLeave(); toast(m.msg); showLobby(); return;
  }
}

async function onAuthed(m) {
  const wasLoggedIn = loggedIn;
  stopResume();
  me = m.user; me.totp = !!m.totp; token = m.token; loggedIn = true;
  turnInfo = m.turn && m.turn.port ? m.turn : null;
  showTotpStage(false);
  $('#conn-banner').classList.add('hidden');
  const patch = { token: S.keepSignedIn === false ? '' : token };
  if (pendingLogin) { patch.lastLogin = pendingLogin; S.lastLogin = pendingLogin; pendingLogin = ''; }
  api.saveSettings({ ...patch, serverUrl: ($('#server-url').value || S.serverUrl).trim() });
  $('#who-lobby').textContent = $('#who-call').textContent = me.name + (me.callsign ? ` (${me.callsign})` : '');
  renderRecent(m.rooms || []);
  renderMissed([]); // the server sends the real list right after if there is one
  inbox = []; dmThread = null; renderInbox(); // likewise the inbox
  $('#login-error').textContent = '';
  $('#form-login').reset(); $('#form-register').reset(); $('#form-reset').reset();
  me.hasRecovery = !!m.hasRecovery;
  if (m.recoveryKey) showRecoveryKey(m.recoveryKey); // brand-new account
  else if (!me.hasRecovery) setTimeout(() => toast('Tip: open Security to make a recovery key in case you forget your password.'), 1500);
  if (wantedRoom) { // reconnect case: go straight back into the call
    await ensureMedia();
    wsSend({ t: 'join', room: wantedRoom });
    return;
  }
  if (!wasLoggedIn || !room) { await showLobby(); }
}

// ---------- login / register UI ----------
function showLogin() {
  stopLocal();
  showTotpStage(false);
  setTab(true);
  $('#login-id').value = S.lastLogin || '';
  $('#login-pw').value = '';
  show('screen-login');
  (S.lastLogin ? $('#login-pw') : $('#login-id')).focus();
}
function setTab(login) {
  $('#tab-login').classList.toggle('active', login);
  $('#tab-register').classList.toggle('active', !login);
  $('#form-reset').classList.add('hidden');
  $('#form-login').classList.toggle('hidden', !login);
  $('#form-register').classList.toggle('hidden', login);
  $('#login-error').textContent = '';
}
$('#tab-login').onclick = () => setTab(true);
$('#tab-register').onclick = () => setTab(false);

$('#form-login').onsubmit = async e => {
  e.preventDefault();
  $('#login-error').textContent = '';
  const id = $('#login-id').value.trim();
  try { await connect(); } catch (err) { $('#login-error').textContent = err.message; return; }
  pendingLogin = id;
  wsSend({ t: 'login', id, password: $('#login-pw').value });
};
$('#form-register').onsubmit = async e => {
  e.preventDefault();
  $('#login-error').textContent = '';
  try { await connect(); } catch (err) { $('#login-error').textContent = err.message; return; }
  pendingLogin = $('#reg-name').value.trim();
  wsSend({ t: 'register', name: $('#reg-name').value, email: $('#reg-email').value,
           callsign: $('#reg-call').value, password: $('#reg-pw').value });
};

// ---------- password recovery ----------
$('#btn-forgot').onclick = () => {
  $('#login-error').textContent = '';
  $('#reset-id').value = $('#login-id').value;
  $('#form-login').classList.add('hidden'); $('.tabs').classList.add('hidden');
  $('#form-reset').classList.remove('hidden');
  ($('#reset-id').value ? $('#reset-code') : $('#reset-id')).focus();
};
$('#btn-reset-back').onclick = () => {
  $('#form-reset').classList.add('hidden'); $('.tabs').classList.remove('hidden');
  $('#form-login').classList.remove('hidden'); $('#login-error').textContent = '';
};
$('#form-reset').onsubmit = async e => {
  e.preventDefault();
  $('#login-error').textContent = '';
  const id = $('#reset-id').value.trim();
  try { await connect(); } catch (err) { $('#login-error').textContent = err.message; return; }
  pendingLogin = id;
  wsSend({ t: 'reset-password', id, code: $('#reset-code').value, password: $('#reset-pw').value });
};
function showRecoveryKey(key, why) {
  $('#recovery-key').textContent = key;
  $('#recovery-why').textContent = why || 'Save this key somewhere safe (a password manager or a printout). If you forget your password it is the only way to get back in without asking the server\'s owner. It is shown only once.';
  showModal('recovery', true);
}
$('#btn-recovery-copy').onclick = async () => {
  try { await navigator.clipboard.writeText($('#recovery-key').textContent); toast('Recovery key copied.'); } catch { toast('Select the key and copy it by hand.'); }
};
$('#btn-recovery-done').onclick = () => { showModal('recovery', false); $('#recovery-key').textContent = ''; };
$('#form-recovery').onsubmit = e => {
  e.preventDefault(); $('#sec-error').textContent = '';
  wsSend({ t: 'recovery-new', password: $('#rec-pw').value });
};

// ---------- two-factor ----------
function showTotpStage(on) {
  $('#form-totp').classList.toggle('hidden', !on);
  $('#form-login').classList.toggle('hidden', on);
  $('.tabs').classList.toggle('hidden', on);
  if (on) { $('#totp-code').value = ''; $('#totp-code').focus(); }
  else { $('#form-login').classList.toggle('hidden', $('#tab-register').classList.contains('active')); }
}
$('#form-totp').onsubmit = e => {
  e.preventDefault();
  $('#login-error').textContent = '';
  wsSend({ t: 'login-totp', code: $('#totp-code').value });
};
$('#btn-totp-back').onclick = () => { showTotpStage(false); $('#login-error').textContent = ''; $('#login-pw').value = ''; };

function showSec(which) { // which: off | setup | codes | on
  for (const id of ['off', 'setup', 'codes', 'on']) $('#sec-' + id).classList.toggle('hidden', id !== which);
}
$('#btn-security').onclick = () => {
  $('#sec-error').textContent = '';
  $('#form-sec-enable').reset(); $('#form-sec-disable').reset();
  showSec(me.totp ? 'on' : 'off');
  showModal('security', true);
};
$('#btn-sec-close').onclick = () => { showModal('security', false); $('#sec-codes-list').textContent = ''; $('#sec-qr').removeAttribute('src'); };
$('#btn-sec-start').onclick = () => { $('#sec-error').textContent = ''; wsSend({ t: 'totp-setup' }); };
async function onTotpSetup(m) {
  $('#sec-qr').src = await api.makeQr(m.uri);
  $('#sec-secret').textContent = m.secret.match(/.{1,4}/g).join(' ');
  $('#form-sec-enable').reset();
  showSec('setup');
  $('#sec-code').focus();
}
$('#form-sec-enable').onsubmit = e => { e.preventDefault(); $('#sec-error').textContent = ''; wsSend({ t: 'totp-enable', code: $('#sec-code').value }); };
$('#form-sec-disable').onsubmit = e => {
  e.preventDefault(); $('#sec-error').textContent = '';
  wsSend({ t: 'totp-disable', password: $('#sec-pw').value, code: $('#sec-dcode').value });
};
$('#btn-sec-copy').onclick = async () => {
  try { await navigator.clipboard.writeText($('#sec-codes-list').textContent); toast('Backup codes copied.'); } catch { toast('Select the codes and copy them by hand.'); }
};

async function logout() {
  loggedIn = false; wantedRoom = null;
  clearTimeout(reconnectTimer);
  hardLeave();
  wsSend({ t: 'logout', token });
  token = ''; me = null;
  await api.saveSettings({ token: '' }); // last login name stays so the field is prefilled next time
  if (ws) { ws.onclose = null; ws.close(); ws = null; }
  clearCallUi(); online = [];
  showLogin();
  api.hideToTray(); // Skippy keeps running in the system tray; click the tray icon to log in again
}
$('#btn-logout-lobby').onclick = logout;

// ---------- devices ----------
const selMic = $('#sel-mic'), selCam = $('#sel-cam'), selSpk = $('#sel-spk');
const cMic = $('#call-mic'), cCam = $('#call-cam'), cSpk = $('#call-spk');

async function refreshDevices() {
  let list = [];
  try { list = await navigator.mediaDevices.enumerateDevices(); } catch { /* ignore */ }
  const fill = (kind, sels, saved) => {
    const devs = list.filter(d => d.kind === kind);
    for (const sel of sels) {
      sel.innerHTML = '';
      if (!devs.length) sel.add(new Option('None found', ''));
      else {
        sel.add(new Option('System default', ''));
        devs.forEach((d, i) => { if (d.deviceId !== 'default' && d.deviceId !== 'communications') sel.add(new Option(d.label || `${kind} ${i + 1}`, d.deviceId)); });
      }
      sel.value = [...sel.options].some(o => o.value === saved) ? saved : '';
    }
  };
  fill('audioinput', [selMic, cMic], S.devices.mic);
  fill('videoinput', [selCam, cCam], S.devices.cam);
  fill('audiooutput', [selSpk, cSpk], S.devices.spk);
}
// A camera/mic that appears later (hot-plug, or the OS finishing enumeration at startup) is picked up automatically.
let deviceTimer;
navigator.mediaDevices.addEventListener('devicechange', () => {
  clearTimeout(deviceTimer);
  deviceTimer = setTimeout(async () => {
    await refreshDevices();
    if (!localStream) return;
    const live = kind => localStream.getTracks().some(t => t.kind === kind && t.readyState === 'live');
    const have = sel => [...sel.options].some(o => o.value);
    if ((!live('video') && (have(selCam) || selCam.options.length > 1)) || (!live('audio') && selMic.options.length > 1)) startLocal();
  }, 400);
});

async function onDeviceChosen(kind, value) {
  S.devices[kind] = value;
  api.saveSettings({ devices: S.devices });
  await refreshDevices();
  if (kind === 'spk') applySpeaker();
  else if (!localStream && !room) return; // lobby with devices off: the choice is used when a call starts
  else await startLocal();
}
for (const [sels, kind] of [[[selMic, cMic], 'mic'], [[selCam, cCam], 'cam'], [[selSpk, cSpk], 'spk']])
  for (const sel of sels) sel.onchange = () => onDeviceChosen(kind, sel.value);

function applySpeaker() {
  for (const v of document.querySelectorAll('video.remote'))
    if (v.setSinkId) v.setSinkId(S.devices.spk || '').catch(() => toast('Could not switch speaker.'));
}

// ---------- local media ----------
let meterCtx = null, meterRaf = 0;
function stopLocal() {
  if (localStream) localStream.getTracks().forEach(t => t.stop());
  localStream = null;
  cancelAnimationFrame(meterRaf);
  if (meterCtx) { meterCtx.close().catch(() => {}); meterCtx = null; }
  $('#preview').srcObject = null;
}

async function startLocal() {
  const old = localStream;
  const audio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  if (S.devices.mic) audio.deviceId = { exact: S.devices.mic };
  const video = { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 24 } };
  if (S.devices.cam) video.deviceId = { exact: S.devices.cam };

  let stream = null, note = '';
  if (old) old.getTracks().forEach(t => t.stop()); // release the device before reopening it
  // A remembered device id can go stale (phones renumber their devices), so after the exact choice fails try the default devices.
  const anyAudio = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  const anyVideo = { width: { ideal: 640 }, height: { ideal: 360 }, frameRate: { ideal: 24 } };
  const attempts = [{ audio, video }, { audio, video: false }];
  if (S.devices.mic || S.devices.cam) attempts.push({ audio: anyAudio, video: anyVideo }, { audio: anyAudio, video: false });
  attempts.push({ audio: false, video: anyVideo });
  let micNote = '';
  for (const attempt of attempts) {
    try { stream = await navigator.mediaDevices.getUserMedia(attempt); break; } catch (e) { note = e.name; if (attempt.audio && !micNote) micNote = e.name; }
  }
  if (!stream) stream = new MediaStream();
  localStream = stream;
  for (const t of stream.getTracks()) t.onended = () => {
    if (localStream !== stream) return; // we replaced it ourselves
    toast(`Your ${t.kind === 'audio' ? 'microphone' : 'camera'} was disconnected.`);
    refreshDevices(); updateSelfTile(); applyTrackStates();
  };
  const hasA = stream.getAudioTracks().length > 0, hasV = stream.getVideoTracks().length > 0;
  $('#preview-note').textContent = hasV ? '' : (note === 'NotAllowedError' ? 'Camera access was denied.' : 'No camera available.');
  if (!hasA) toast(micNote === 'NotAllowedError'
    ? 'Microphone access is blocked - allow it for Skippy in your device settings, then press Unmute.'
    : 'No microphone available - others will not hear you. Press Unmute to try again.');
  // the system itself can silence a live microphone track (another app took it, a call came in)
  for (const t of stream.getAudioTracks()) t.onmute = () => { if (localStream === stream && room) toast('Your microphone is being blocked by the system or another app.'); };
  applyTrackStates();
  $('#preview').srcObject = stream;
  await refreshDevices(); // labels become available once permission is granted
  startMeter(stream);

  // swap the new tracks into every live connection without renegotiating
  for (const p of peers.values()) {
    await p.senders.audio?.replaceTrack(stream.getAudioTracks()[0] || null);
    if (!screenStream) await p.senders.video?.replaceTrack(stream.getVideoTracks()[0] || null);
  }
  updateSelfTile();
  recSwapLocal();
}

const noMicrophone = () => !!localStream && !localStream.getAudioTracks().some(t => t.readyState === 'live');
function applyTrackStates() {
  localStream?.getAudioTracks().forEach(t => t.enabled = micOn || !room); // in the lobby the mic stays live so the level meter works
  localStream?.getVideoTracks().forEach(t => t.enabled = camOn);
  const micShown = micOn && !noMicrophone(); // no working microphone counts as muted, so the button offers Unmute
  $('#btn-mic').textContent = micShown ? 'Mute' : 'Unmute';
  $('#btn-mic').classList.toggle('off', !micShown);
  setMicIcon($('#self-tile'), micShown);
  $('#btn-cam').textContent = camOn ? 'Stop video' : 'Start video';
  $('#btn-cam').classList.toggle('off', !camOn);
  updateSelfTile();
  for (const p of peers.values()) sendState(p);
}
function setMicIcon(tile, on) {
  const m = tile?.querySelector('.mic'); if (!m) return;
  m.textContent = on ? '🎤' : '🔇'; m.classList.toggle('muted', !on);
  m.title = on ? 'Microphone on' : 'Microphone muted';
}
function sendState(p) {
  if (p.dc?.readyState === 'open') p.dc.send(JSON.stringify({ k: 'state', mic: micOn && !noMicrophone(), cam: camOn || !!screenStream, rec: typeof recOn === 'function' && recOn() }));
}
$('#btn-mic').onclick = async () => {
  const live = localStream?.getAudioTracks().some(t => t.readyState === 'live');
  if (!live) { micOn = true; await startLocal(); return; } // no working microphone yet: Unmute asks for it again
  micOn = !micOn; applyTrackStates();
};
$('#btn-cam').onclick = () => { camOn = !camOn; applyTrackStates(); };

function startMeter(stream) {
  cancelAnimationFrame(meterRaf);
  if (meterCtx) { meterCtx.close().catch(() => {}); meterCtx = null; }
  if (!stream.getAudioTracks().length) { $('#mic-level').style.width = '0'; return; }
  meterCtx = new AudioContext();
  const an = meterCtx.createAnalyser(); an.fftSize = 512;
  meterCtx.createMediaStreamSource(new MediaStream(stream.getAudioTracks())).connect(an);
  const buf = new Uint8Array(an.fftSize);
  const tick = () => {
    an.getByteTimeDomainData(buf);
    let peak = 0; for (const v of buf) peak = Math.max(peak, Math.abs(v - 128));
    $('#mic-level').style.width = Math.min(100, peak / 128 * 140) + '%';
    meterRaf = requestAnimationFrame(tick);
  };
  tick();
}

// ---------- lobby ----------
async function showLobby() {
  room = null;
  show('screen-lobby');
  $('#join-error').textContent = '';
  await lobbyMedia();
  $('#room-name').focus();
}
// With "Keep camera and microphone off in the lobby" ticked, nothing is captured until a call starts.
const lobbyMediaOff = () => lsGet('lobbyMediaOff', '0') === '1';
async function lobbyMedia() {
  if (lobbyMediaOff()) {
    stopLocal();
    $('#preview-note').textContent = 'Camera and microphone are off until you join a call.';
    $('#mic-level').style.width = '0';
    await refreshDevices(); // keep the pickers filled even though nothing is captured
  } else await startLocal();
}
async function ensureMedia() { if (!localStream) await startLocal(); } // called before joining a room
function renderRecent(list) {
  const box = $('#recent-rooms'); box.innerHTML = '';
  if (!list.length) { box.textContent = 'None yet.'; box.classList.add('muted'); return; }
  box.classList.remove('muted');
  for (const r of list) {
    const b = document.createElement('button'); b.type = 'button'; b.textContent = r;
    b.onclick = () => joinRoom(r);
    box.appendChild(b);
  }
}
let openRooms = [];
function renderOpenRooms() {
  const box = $('#open-rooms'); box.innerHTML = '';
  if (!openRooms.length) { box.textContent = 'No rooms are in use right now.'; box.classList.add('muted'); return; }
  box.classList.remove('muted');
  for (const r of openRooms) {
    const b = document.createElement('button'); b.type = 'button';
    b.textContent = `${r.name} (${r.count})`; b.disabled = r.count >= 10;
    b.title = r.count >= 10 ? 'Room is full' : `Join ${r.name}`;
    b.onclick = () => joinRoom(r.name);
    box.appendChild(b);
  }
}
async function joinRoom(name) {
  $('#join-error').textContent = '';
  wantedRoom = name; dmWith = null;
  micOn = lsGet('startMuted', '0') !== '1'; // unmuted unless the lobby option says otherwise
  await ensureMedia();
  wsSend({ t: 'join', room: name });
}
$('#form-join').onsubmit = e => { e.preventDefault(); joinRoom($('#room-name').value.trim()); };

// ---------- call ----------
// ---- connection clock ----
let callStart = 0, callStartRoom = null;
const fmtDuration = ms => {
  const s = Math.max(0, Math.floor(ms / 1000)), h = Math.floor(s / 3600), mm = Math.floor(s % 3600 / 60), ss = s % 60;
  return (h ? h + ':' + String(mm).padStart(2, '0') : String(mm)) + ':' + String(ss).padStart(2, '0');
};
setInterval(() => { if (callStart) $('#call-timer').textContent = fmtDuration(Date.now() - callStart); }, 1000);

function onJoined(m) {
  room = m.room; wantedRoom = null;
  if (callStartRoom !== room) { // a reconnect to the same room keeps counting
    callStart = Date.now(); callStartRoom = room;
    if (!micOn) toast('You are muted - press Unmute to speak.');
  }
  $('#call-timer').textContent = fmtDuration(Date.now() - callStart);
  show('screen-call');
  $('#conn-banner').classList.add('hidden');
  roster.clear();
  roster.set(m.me.id, m.me);
  for (const p of m.peers) roster.set(p.id, p);
  $('#grid').innerHTML = '';
  $('#grid').classList.remove('spot'); layoutCustom = false;
  setChat(lsGet('chatOn', '1') === '1');
  shareChanged();
  addSelfTile();
  for (const p of m.peers) makePeer(p, true);
  renderHistory(m.history);
  updateCount();
  applyTrackStates();
  refreshDevices();
}

function updateCount() { setRoomTitle(); layoutGrid(); }
function setRoomTitle() {
  if (!room) return;
  $('#call-room').textContent = !room.startsWith('@') ? '# ' + room
    : roster.size > 2 ? '📞 Group call' : '📞 ' + (dmWith ? dmWith.name : 'Direct call');
}

// ---- free-form video windows ----
// Every tile is a window inside the grid area: drag it to move it, drag any edge or corner to resize it.
// Until you arrange things yourself the windows are tiled automatically; "Reset layout" goes back to that.
let layoutCustom = false, zTop = 1;
const GAP = 8, MIN_W = 160, MIN_H = 90;
const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const gridBox = () => ({ w: $('#grid').clientWidth, h: $('#grid').clientHeight });
const rectOf = t => ({ x: t.offsetLeft, y: t.offsetTop, w: t.offsetWidth, h: t.offsetHeight });
function setRect(t, x, y, w, h) { Object.assign(t.style, { left: x + 'px', top: y + 'px', width: w + 'px', height: h + 'px' }); }
function autoLayout() {
  const { w, h } = gridBox(); if (!w || !h) return;
  const tiles = [...$('#grid').children], n = tiles.length; if (!n) return;
  let cols = n <= 1 ? 1 : n <= 4 ? 2 : n <= 9 ? 3 : 4;
  if (window.SKIPPY_MOBILE) { // phone: pick the column count that gives the biggest 16:9 tiles for this screen shape
    let best = 0;
    for (let c = 1; c <= n; c++) {
      const r = Math.ceil(n / c), cw0 = (w - GAP * (c + 1)) / c, ch0 = (h - GAP * (r + 1)) / r;
      const a = Math.min(cw0, ch0 * 16 / 9);
      if (a > best) { best = a; cols = c; }
    }
  }
  const rows = Math.ceil(n / cols);
  const cw = (w - GAP * (cols + 1)) / cols, ch = (h - GAP * (rows + 1)) / rows;
  tiles.forEach((t, i) => {
    const c = i % cols, r = Math.floor(i / cols);
    let tw = cw, th = tw * 9 / 16; if (th > ch) { th = ch; tw = th * 16 / 9; }
    setRect(t, Math.round(GAP + c * (cw + GAP) + (cw - tw) / 2), Math.round(GAP + r * (ch + GAP) + (ch - th) / 2), Math.round(tw), Math.round(th));
  });
}
function clampAll() {
  const { w, h } = gridBox(); if (!w || !h) return;
  for (const t of $('#grid').children) {
    const r = rectOf(t), tw = Math.min(r.w, w), th = Math.min(r.h, h);
    setRect(t, clamp(r.x, 0, w - tw), clamp(r.y, 0, h - th), tw, th);
  }
}
function layoutGrid() {
  if (!layoutCustom) return autoLayout();
  const { w, h } = gridBox(); let k = 0;
  for (const t of $('#grid').children) if (!t.style.width) { // a newcomer in a hand-arranged layout cascades in
    const tw = Math.min(360, w - 2 * GAP), th = Math.round(tw * 9 / 16);
    setRect(t, clamp(GAP + k * 24, 0, Math.max(0, w - tw)), clamp(GAP + k * 24, 0, Math.max(0, h - th)), tw, th); k++;
  }
  clampAll();
}
new ResizeObserver(() => (layoutCustom ? clampAll() : autoLayout())).observe($('#grid'));


// A tile can fill the call area (double-click) or the whole screen (the full-screen button, Esc to leave).
function spotTile(tile, on) {
  for (const t of $('#grid').children) t.classList.remove('spot');
  tile.classList.toggle('spot', on);
  $('#grid').classList.toggle('spot', on);
}
function enterFull(tile) { spotTile(tile, true); document.body.classList.add('fs'); api.setFullscreen(true); }
function exitFull() { document.body.classList.remove('fs'); api.setFullscreen(false); }
document.addEventListener('keydown', e => { if (e.key === 'Escape' && document.body.classList.contains('fs')) exitFull(); });

function makeTile(user, self) {
  const tile = document.createElement('div');
  tile.className = 'tile novideo' + (self ? ' self' : '');
  tile.innerHTML = '<div class="avatar"></div><video autoplay playsinline></video><div class="label"></div><div class="state"></div><div class="mic" title="Microphone">🎤</div><button type="button" class="tile-fs" title="Full screen (Esc to leave)">⛶</button>';
  tile.querySelector('.tile-fs').onclick = e => { e.stopPropagation(); if (document.body.classList.contains('fs')) exitFull(); else enterFull(tile); };
  tile.querySelector('.avatar').textContent = (user.name[0] || '?').toUpperCase();
  tile.querySelector('.label').textContent = user.name + (self ? ' (you)' : '');
  const v = tile.querySelector('video');
  if (self) v.muted = true; else v.classList.add('remote');
  makeDraggable(tile);
  return tile;
}

function makeDraggable(tile) {
  tile.title = 'Drag to move, drag an edge or corner to resize. Double-click to fill the call area.';
  tile.querySelector('video').draggable = false;
  tile.addEventListener('dblclick', () => spotTile(tile, !tile.classList.contains('spot')));
  for (const d of ['n', 's', 'e', 'w', 'ne', 'nw', 'se', 'sw']) {
    const h = document.createElement('div'); h.className = 'rz rz-' + d; h.dataset.dir = d; tile.appendChild(h);
  }
  tile.addEventListener('pointerdown', e => {
    if (window.SKIPPY_MOBILE || e.button !== 0 || e.target.closest('button') || tile.classList.contains('spot')) return; // phone: tiles stay tiled, double-tap fills
    const dir = e.target.dataset.dir || ''; // empty = move the whole window
    const start = rectOf(tile), sx = e.clientX, sy = e.clientY;
    let moved = false;
    tile.style.zIndex = ++zTop;
    tile.setPointerCapture(e.pointerId);
    const move = ev => {
      const dx = ev.clientX - sx, dy = ev.clientY - sy;
      if (!moved) { if (Math.abs(dx) + Math.abs(dy) < 4) return; moved = true; layoutCustom = true; tile.classList.add('dragging'); }
      const { w: gw, h: gh } = gridBox();
      let { x, y, w, h } = start;
      if (!dir) { x = clamp(x + dx, 0, gw - w); y = clamp(y + dy, 0, gh - h); }
      else {
        if (dir.includes('e')) w = clamp(start.w + dx, MIN_W, gw - start.x);
        if (dir.includes('s')) h = clamp(start.h + dy, MIN_H, gh - start.y);
        if (dir.includes('w')) { x = clamp(start.x + dx, 0, start.x + start.w - MIN_W); w = start.x + start.w - x; }
        if (dir.includes('n')) { y = clamp(start.y + dy, 0, start.y + start.h - MIN_H); h = start.y + start.h - y; }
      }
      setRect(tile, x, y, w, h);
    };
    const up = () => {
      tile.removeEventListener('pointermove', move); tile.removeEventListener('pointerup', up); tile.removeEventListener('pointercancel', up);
      tile.classList.remove('dragging');
    };
    tile.addEventListener('pointermove', move); tile.addEventListener('pointerup', up); tile.addEventListener('pointercancel', up);
  });
}
$('#btn-reset-layout').onclick = () => {
  layoutCustom = false; $('#grid').classList.remove('spot');
  for (const t of $('#grid').children) { t.classList.remove('spot'); t.style.zIndex = ''; }
  autoLayout();
};
function addSelfTile() {
  const tile = makeTile(me, true); tile.id = 'self-tile';
  $('#grid').appendChild(tile);
  updateSelfTile();
}
function updateSelfTile() {
  const tile = $('#self-tile'); if (!tile) return;
  // While sharing, never show the live screen in your own tile: if Skippy is on the shared screen it would show itself
  // inside itself forever (the Droste effect). A placeholder is shown instead.
  tile.querySelector('video').srcObject = screenStream ? null : localStream;
  tile.classList.toggle('sharing', !!screenStream);
  tile.querySelector('.avatar').textContent = screenStream ? '🖥 You are sharing your screen' : (me.name[0] || '?').toUpperCase();
  tile.classList.toggle('novideo', !!screenStream || !camOn || !localStream?.getVideoTracks().some(t => t.readyState === 'live'));
}

// ---------- screen share ----------
// The screen track replaces the camera track on every connection (no renegotiation); stopping puts the camera back.
let screenStream = null;
const cameraTrack = () => localStream?.getVideoTracks()[0] || null;
async function setOutgoingVideo(track) {
  for (const p of peers.values()) await p.senders.video?.replaceTrack(track).catch(() => {});
}
async function openScreenPicker() {
  $('#screen-error').textContent = '';
  const list = $('#screen-list'); list.textContent = 'Looking for screens…';
  $('#modal-screens').classList.remove('hidden');
  let srcs = [];
  try { srcs = await api.screenSources(); } catch (e) { list.textContent = ''; $('#screen-error').textContent = 'Could not list screens.'; return; }
  list.textContent = '';
  for (const s of srcs) {
    const b = document.createElement('button'); b.type = 'button';
    const img = document.createElement('img'); img.src = s.thumb; img.alt = '';
    const lab = document.createElement('span'); lab.textContent = s.name;
    b.append(img, lab);
    b.onclick = () => startShare(s.id);
    list.appendChild(b);
  }
  if (!srcs.length) list.textContent = 'Nothing to share.';
}
async function startShare(id) {
  try {
    await api.screenPick(id);
    const stream = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 15 } }, audio: false });
    $('#modal-screens').classList.add('hidden');
    stopShare(true);
    screenStream = stream;
    const track = stream.getVideoTracks()[0];
    if ('contentHint' in track) track.contentHint = 'detail';
    track.onended = () => stopShare();
    await setOutgoingVideo(track);
    shareChanged();
  } catch (e) {
    $('#screen-error').textContent = 'Could not start sharing.';
  }
}
function stopShare(silent) {
  if (!screenStream) return;
  screenStream.getTracks().forEach(t => { t.onended = null; t.stop(); });
  screenStream = null;
  if (silent) return;
  setOutgoingVideo(cameraTrack());
  shareChanged();
}
function shareChanged() {
  $('#btn-share').textContent = screenStream ? 'Stop sharing' : 'Share screen';
  $('#btn-share').classList.toggle('on', !!screenStream);
  updateSelfTile();
  for (const p of peers.values()) sendState(p);
}
$('#btn-share').onclick = () => { if (screenStream) stopShare(); else openScreenPicker(); };
$('#btn-screens-close').onclick = () => $('#modal-screens').classList.add('hidden');

// ---------- chat panel + window sizing ----------
const lsGet = (k, d) => { try { return localStorage.getItem(k) ?? d; } catch { return d; } };
const lsSet = (k, v) => { try { localStorage.setItem(k, v); } catch {} };
let chatUnread = 0;
const chatShown = () => !$('#side').classList.contains('hidden');
function setChat(on) {
  $('#side').classList.toggle('hidden', !on);
  $('#side-resizer').classList.toggle('hidden', !on);
  if (on) chatUnread = 0;
  $('#btn-chat').textContent = on ? 'Hide chat' : chatUnread ? `Show chat (${chatUnread})` : 'Show chat';
  lsSet('chatOn', on ? '1' : '0');
  if (on) scrollLog();
}
function setChatWidth(w) {
  w = Math.max(200, Math.min(w, Math.round(window.innerWidth * 0.6)));
  $('#side').style.width = w + 'px';
  return w;
}
{
  const rs = $('#side-resizer');
  rs.onpointerdown = e => { rs.setPointerCapture(e.pointerId); rs.classList.add('active'); };
  rs.onpointermove = e => { if (rs.hasPointerCapture(e.pointerId)) setChatWidth(window.innerWidth - e.clientX); };
  rs.onpointerup = e => {
    rs.releasePointerCapture(e.pointerId); rs.classList.remove('active');
    lsSet('chatW', String(parseInt($('#side').style.width, 10) || 320));
  };
  setChatWidth(parseInt(lsGet('chatW', '320'), 10) || 320);
  const sm = $('#chk-startmuted');
  sm.checked = lsGet('startMuted', '0') === '1';
  sm.onchange = () => lsSet('startMuted', sm.checked ? '1' : '0');
  const lo = $('#chk-lobbyoff');
  lo.checked = lobbyMediaOff();
  lo.onchange = () => { lsSet('lobbyMediaOff', lo.checked ? '1' : '0'); if (!room) lobbyMedia(); };
  $('#btn-chat').onclick = () => setChat(!chatShown());
  $('#btn-devices').onclick = e => { e.stopPropagation(); $('#dev-pop').classList.toggle('hidden'); };
  document.addEventListener('click', e => { if (!e.target.closest('#dev-pop')) $('#dev-pop').classList.add('hidden'); });
  window.addEventListener('resize', () => { if (chatShown()) setChatWidth(parseInt($('#side').style.width, 10) || 320); });
}

// The server also runs a media relay (TURN) on the same host; it hands out short credentials after login, so people who
// cannot reach each other directly (two phones on mobile data, say) can still call through it.
let serverHost = '', turnInfo = null;
function iceConfig() {
  const servers = [...S.iceServers];
  if (turnInfo && serverHost) servers.push({ urls: `turn:${serverHost}:${turnInfo.port}?transport=udp`, username: turnInfo.username, credential: turnInfo.credential });
  return { iceServers: servers };
}

// The newcomer sends the first offer; people already in the room wait for it (avoids offer collisions).
function makePeer(user, initiator = false) {
  if (peers.has(user.id)) return peers.get(user.id);
  const pc = new RTCPeerConnection(iceConfig());
  const p = { user, pc, initiator, polite: me.id > user.id, making: false, ignore: false, senders: {}, stream: new MediaStream(),
              dc: null, chain: Promise.resolve(), sigChain: Promise.resolve(), incoming: null, tile: makeTile(user, false) };
  peers.set(user.id, p);
  $('#grid').appendChild(p.tile);
  const vid = p.tile.querySelector('video');
  vid.srcObject = p.stream;
  if (vid.setSinkId && S.devices.spk) vid.setSinkId(S.devices.spk).catch(() => {});

  for (const kind of ['audio', 'video']) {
    const tr = pc.addTransceiver(kind, { direction: 'sendrecv' });
    p.senders[kind] = tr.sender;
    const track = kind === 'video' && screenStream ? screenStream.getVideoTracks()[0]
      : localStream?.[kind === 'audio' ? 'getAudioTracks' : 'getVideoTracks']()[0];
    if (track) tr.sender.replaceTrack(track).catch(() => {});
  }
  p.dc = pc.createDataChannel('skippy', { negotiated: true, id: 0 });
  p.dc.binaryType = 'arraybuffer';
  p.dc.bufferedAmountLowThreshold = 256 * 1024;
  p.dc.onmessage = ev => onDataMessage(p, ev.data);
  p.dc.onopen = () => sendState(p);

  pc.onnegotiationneeded = async () => {
    if (!p.initiator && !pc.remoteDescription) return;
    try {
      p.making = true;
      await pc.setLocalDescription();
      wsSend({ t: 'signal', to: user.id, data: { description: pc.localDescription } });
    } catch (e) { console.warn('negotiation', e); } finally { p.making = false; }
  };
  pc.onicecandidate = ev => { if (ev.candidate) wsSend({ t: 'signal', to: user.id, data: { candidate: ev.candidate } }); };
  pc.ontrack = ev => {
    p.stream.addTrack(ev.track);
    if (ev.track.kind === 'audio') recPeerAudio(p);
    ev.track.onmute = () => updatePeerVideo(p);
    ev.track.onunmute = () => updatePeerVideo(p);
    updatePeerVideo(p);
  };
  pc.onconnectionstatechange = () => {
    const st = pc.connectionState;
    p.tile.querySelector('.state').textContent = st === 'connected' ? '' : st;
    if (st === 'failed') pc.restartIce();
  };
  p.tile.querySelector('.state').textContent = 'connecting';
  updateBitrates();
  layoutGrid();
  return p;
}

function updatePeerVideo(p) {
  const vt = p.stream.getVideoTracks()[0];
  p.tile.classList.toggle('novideo', !vt || vt.muted || p.camOff);
}

async function onSignal(from, data) {
  const user = roster.get(from);
  if (!user || !room) return;
  const p = peers.get(from) || makePeer(user);
  // Handle one peer's signals strictly in order, or a candidate can overtake the offer it belongs to.
  p.sigChain = p.sigChain.then(() => handleSignal(p, from, data));
}

async function handleSignal(p, from, data) {
  const pc = p.pc;
  try {
    if (data.description) {
      const collision = data.description.type === 'offer' && (p.making || pc.signalingState !== 'stable');
      p.ignore = !p.polite && collision;
      if (p.ignore) return;
      await pc.setRemoteDescription(data.description);
      if (data.description.type === 'offer') {
        await pc.setLocalDescription();
        wsSend({ t: 'signal', to: from, data: { description: pc.localDescription } });
      }
    } else if (data.candidate) {
      try { await pc.addIceCandidate(data.candidate); } catch (e) { if (!p.ignore) throw e; }
    }
  } catch (e) { console.warn('signal error', e); }
}

// Fewer people -> better quality; keep total upstream sane in a full mesh.
function updateBitrates() {
  const n = Math.max(1, peers.size);
  const maxBitrate = n <= 2 ? 800_000 : n <= 5 ? 400_000 : 200_000;
  for (const p of peers.values()) {
    const s = p.senders.video; if (!s) continue;
    const prm = s.getParameters();
    if (!prm.encodings || !prm.encodings.length) prm.encodings = [{}];
    prm.encodings[0].maxBitrate = maxBitrate;
    s.setParameters(prm).catch(() => {});
  }
}

function closePeer(id) {
  const p = peers.get(id); if (!p) return;
  if (p.incoming && !p.incoming.skip) { // transfer cut short
    const { id: fid, f } = p.incoming;
    f.failed = true; api.fileDiscard(fid); refreshFileEls(fid);
  }
  if (p.tile.classList.contains('spot')) $('#grid').classList.remove('spot');
  recDropPeer(id);
  p.dc?.close(); p.pc.close(); p.tile.remove();
  peers.delete(id);
  updateRecBadge();
  updateBitrates(); layoutGrid();
}
function closeAllPeers() { for (const id of [...peers.keys()]) closePeer(id); }

function hardLeave() {
  if (document.body.classList.contains('fs')) exitFull();
  recStop(true);
  stopShare(); // before closing the connections, so the camera is restored cleanly
  closeAllPeers();
  $('#grid').classList.remove('spot');
  if (room) wsSend({ t: 'leave' });
  room = null; roster.clear();
  callStart = 0; callStartRoom = null;
}
$('#btn-leave').onclick = async () => { wantedRoom = null; hardLeave(); await showLobby(); };

// ---------- chat ----------
const log = $('#chat-log');
function sysMsg(text) {
  const d = document.createElement('div'); d.className = 'sys'; d.textContent = text;
  log.appendChild(d); scrollLog();
}
function scrollLog() { log.scrollTop = log.scrollHeight; }

function renderHistory(list) {
  log.innerHTML = '';
  if (list.length) sysMsg('— earlier messages —');
  for (const m of list) addMessage(m, false);
  if (list.length) sysMsg('— now —');
  scrollLog();
}

// Web addresses in a message become links that open in the system browser (never inside the app window).
const URL_RE = /\b(?:https?:\/\/|www\.)[^\s<>"]+/gi;
function linkify(el, text) {
  let last = 0;
  for (const m of text.matchAll(URL_RE)) {
    let url = m[0], tail = '';
    for (;;) { // trailing punctuation belongs to the sentence, not the link; keep a closing bracket only if it is balanced
      const c = url[url.length - 1];
      const open = { ')': '(', ']': '[' }[c];
      if (/[.,;:!?'"]/.test(c) || (open && (url.split(c).length > url.split(open).length))) { tail = c + tail; url = url.slice(0, -1); } else break;
    }
    if (!/^https?:\/\/\S{1,}/i.test(url) && !/^www\.\S+\.\S+/i.test(url)) continue;
    const href = /^www\./i.test(url) ? 'https://' + url : url;
    el.append(text.slice(last, m.index));
    const a = document.createElement('a'); a.textContent = url; a.href = href; a.title = href;
    a.onclick = e => { e.preventDefault(); api.openExternal(href); };
    el.append(a, tail);
    last = m.index + m[0].length;
  }
  el.append(text.slice(last));
}
function addMessage(m, live) {
  const d = document.createElement('div');
  d.className = 'msg' + (m.userId === me.id ? ' mine' : '') + (m.kind === 'file' ? ' file' : '');
  const meta = document.createElement('div'); meta.className = 'meta';
  const b = document.createElement('b'); b.textContent = m.name;
  meta.append(b, ' · ' + fmtTime(m.ts));
  const body = document.createElement('div'); body.className = 'body';
  if (m.kind === 'file') {
    d.dataset.fileId = m.fileId || '';
    d.dataset.name = m.fileName; d.dataset.size = m.fileSize;
    d.dataset.mine = m.userId === me.id ? '1' : '';
    d.append(meta, body);
    log.appendChild(d);
    updateFileEl(d, m.fileId);
  } else {
    linkify(body, m.text);
    d.append(meta, body);
    log.appendChild(d);
  }
  if (live) scrollLog();
  if (live && m.userId !== me.id && !chatShown()) { chatUnread++; $('#btn-chat').textContent = `Show chat (${chatUnread})`; }
}

$('#chat-form').onsubmit = e => {
  e.preventDefault();
  const text = $('#chat-input').value;
  if (!text.trim()) return;
  wsSend({ t: 'chat', text });
  $('#chat-input').value = '';
};

// ---------- file transfer ----------
$('#btn-attach').onclick = () => $('#file-input').click();
$('#file-input').onchange = () => {
  const f = $('#file-input').files[0];
  $('#file-input').value = '';
  if (f) sendFile(f);
};

function sendFile(file) {
  if (!room) return;
  if (file.size > MAX_FILE) return toast(`File too large (limit ${fmtSize(MAX_FILE)}).`);
  if (!peers.size) toast('Nobody else is in the room - the file will only be logged in chat.');
  const fileId = uuid();
  files.set(fileId, { name: file.name, size: file.size, mine: true, blob: file, done: true, sent: 0, targets: 0 });
  wsSend({ t: 'file-announce', fileId, fileName: file.name, fileSize: file.size });
  // Push the bytes once the announcement is in the log (peers render the chat entry as it arrives).
  const f = files.get(fileId);
  const targets = [...peers.values()].filter(p => p.dc?.readyState === 'open');
  f.targets = targets.length;
  for (const p of targets) {
    p.chain = p.chain.then(() => pushFile(p, fileId, file)).catch(() => {});
  }
}

async function pushFile(p, fileId, file) {
  const dc = p.dc, f = files.get(fileId);
  if (!dc || dc.readyState !== 'open') return;
  dc.send(JSON.stringify({ k: 'start', id: fileId, name: file.name, size: file.size }));
  for (let off = 0; off < file.size; off += CHUNK) {
    if (dc.readyState !== 'open') return;
    if (dc.bufferedAmount > 1024 * 1024)
      await new Promise(r => dc.addEventListener('bufferedamountlow', r, { once: true }));
    const buf = await file.slice(off, off + CHUNK).arrayBuffer();
    dc.send(buf);
    f.sent += buf.byteLength;
    refreshFileEls(fileId);
  }
  dc.send(JSON.stringify({ k: 'end', id: fileId }));
}

function onDataMessage(p, data) {
  if (typeof data === 'string') {
    let m; try { m = JSON.parse(data); } catch { return; }
    if (m.k === 'state') {
      p.camOff = !m.cam; setMicIcon(p.tile, !!m.mic); updatePeerVideo(p);
      if (!!m.rec !== !!p.rec) { p.rec = !!m.rec; toast(`${p.user.name} ${p.rec ? 'started' : 'stopped'} recording this call.`); updateRecBadge(); }
      return;
    }
    if (m.k === 'start') {
      if (typeof m.size !== 'number' || m.size > MAX_FILE) { p.incoming = { skip: true }; toast(`${p.user.name} sent a file that is too large; skipped.`); return; }
      if (typeof m.id !== 'string' || !/^[0-9a-f-]{36}$/i.test(m.id)) return;
      const f = { name: String(m.name).slice(0, 200), size: m.size, got: 0, done: false, from: p.user.name };
      files.set(m.id, f);
      api.fileOpen(m.id); // main process streams it to a temp file
      p.incoming = { id: m.id, f };
      refreshFileEls(m.id);
    } else if (m.k === 'end' && p.incoming && !p.incoming.skip) {
      const { id, f } = p.incoming;
      p.incoming = null;
      api.fileClose(id).then(n => {
        if (n !== f.size) { f.failed = true; api.fileDiscard(id); } else f.done = true;
        refreshFileEls(id);
        if (f.done) toast(`Received ${f.name} from ${p.user.name}`);
      });
    } else if (m.k === 'end') p.incoming = null;
    return;
  }
  const inc = p.incoming;
  if (!inc || inc.skip) return;
  api.fileWrite(inc.id, data);
  inc.f.got += data.byteLength;
  if ((inc.f.got / CHUNK | 0) % 8 === 0) refreshFileEls(inc.id);
}

function refreshFileEls(fileId) {
  for (const el of log.querySelectorAll('.msg.file')) if (el.dataset.fileId === fileId) updateFileEl(el, fileId);
}

function updateFileEl(el, fileId) {
  const body = el.querySelector('.body');
  const f = files.get(fileId);
  const name = el.dataset.name, size = Number(el.dataset.size);
  body.innerHTML = '';
  const title = document.createElement('div');
  title.textContent = `📎 ${name} (${fmtSize(size)})`;
  body.appendChild(title);
  const status = document.createElement('div'); status.className = 'meta';
  body.appendChild(status);
  if (!f) { status.textContent = 'File not available (it is only delivered to people present when it was sent).'; return; }
  if (f.mine) {
    const total = f.size * f.targets;
    const pct = total ? Math.min(100, f.sent / total * 100) : 100;
    status.textContent = f.targets === 0 ? 'Sent (no one else was connected)' : pct >= 100 ? `Sent to ${f.targets} participant${f.targets > 1 ? 's' : ''}` : `Sending… ${pct.toFixed(0)}%`;
    if (total && pct < 100) addBar(body, pct);
    return;
  }
  if (f.failed) { status.textContent = 'Transfer interrupted.'; return; }
  if (!f.done) {
    const pct = f.size ? f.got / f.size * 100 : 0;
    status.textContent = `Receiving… ${pct.toFixed(0)}%`;
    addBar(body, pct);
    return;
  }
  const a = document.createElement('a');
  a.textContent = 'Save';
  a.onclick = async () => {
    const r = await api.fileSave(fileId, f.name);
    if (r.ok) toast(`Saved to ${r.path}`); else if (!r.canceled) toast(r.error || 'Could not save the file.');
  };
  status.append('Received · ', a);
}
function addBar(parent, pct) {
  const bar = document.createElement('div'); bar.className = 'bar';
  const inner = document.createElement('div'); inner.style.width = pct + '%';
  bar.appendChild(inner); parent.appendChild(bar);
}

// ---------- direct calls ----------
function showModal(which, on) { $('#modal-' + which).classList.toggle('hidden', !on); }
function clearCallUi() {
  incomingCall = outgoingCall = null; stopRing();
  for (const m of ['incoming', 'calling', 'people', 'security', 'messages']) showModal(m, false);
  dmThread = null;
}

let ringCtx = null, ringTimer = null;
function ring(kind) {
  stopRing();
  try {
    const ctx = ringCtx = new AudioContext();
    if (ctx.setSinkId && S.devices.spk) ctx.setSinkId(S.devices.spk).catch(() => {});
    const beep = () => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = kind === 'in' ? 880 : 440; g.gain.value = 0.12;
      o.connect(g); g.connect(ctx.destination); o.start(); o.stop(ctx.currentTime + 0.35);
    };
    beep();
    ringTimer = setInterval(beep, kind === 'in' ? 1400 : 2500);
  } catch { /* no audio output */ }
}
function stopRing() {
  clearInterval(ringTimer); ringTimer = null;
  if (ringCtx) { ringCtx.close().catch(() => {}); ringCtx = null; }
}

function renderPeople() {
  const others = online.filter(u => !me || u.id !== me.id);
  for (const box of [$('#people-list'), $('#online-list')]) {
    box.innerHTML = '';
    if (!others.length) { box.textContent = 'Nobody else is online.'; box.classList.add('muted'); continue; }
    box.classList.remove('muted');
    for (const u of others) {
      const row = document.createElement('div'); row.className = 'person';
      const nm = document.createElement('span'); nm.textContent = u.name + (u.callsign ? ` (${u.callsign})` : '');
      const b = document.createElement('button'); b.className = 'primary'; b.type = 'button'; b.textContent = 'Call';
      b.onclick = () => placeCall(u.id);
      const mb = document.createElement('button'); mb.className = 'ghost'; mb.type = 'button'; mb.textContent = 'Message'; mb.title = 'Send a message without calling';
      mb.onclick = () => { showModal('people', false); openThread(u); };
      const btns = document.createElement('span'); btns.className = 'btns'; btns.append(mb, b);
      row.append(nm, btns); box.appendChild(row);
    }
  }
}
function renderMissed(list) {
  $('#missed-box').classList.toggle('hidden', !list.length);
  const box = $('#missed-list'); box.innerHTML = '';
  for (const c of list) {
    const row = document.createElement('div'); row.className = 'person';
    const nm = document.createElement('span');
    nm.textContent = `${c.from.name}${c.from.callsign ? ` (${c.from.callsign})` : ''} - ${fmtTime(c.ts)}`;
    const call = document.createElement('button'); call.className = 'primary'; call.type = 'button'; call.textContent = 'Call back';
    call.onclick = () => { wsSend({ t: 'missed-dismiss', id: c.id }); placeCall(c.from.id); };
    const x = document.createElement('button'); x.className = 'ghost'; x.type = 'button'; x.textContent = '✕'; x.title = 'Dismiss';
    x.onclick = () => wsSend({ t: 'missed-dismiss', id: c.id });
    row.append(nm, call, x); box.appendChild(row);
  }
}
$('#btn-missed-clear').onclick = () => wsSend({ t: 'missed-dismiss', id: 'all' });
function placeCall(to) {
  $('#call-error').textContent = '';
  showModal('people', false);
  wsSend({ t: 'call', to });
}
function openPeople() { $('#call-error').textContent = ''; renderPeople(); showModal('people', true); }
$('#btn-call-lobby').onclick = $('#btn-call-call').onclick = openPeople;
$('#btn-people-close').onclick = () => showModal('people', false);
$('#form-call-name').onsubmit = e => {
  e.preventDefault();
  const v = $('#call-name').value.trim();
  if (v) { $('#call-name').value = ''; placeCall(v); }
};
$('#btn-cancel-call').onclick = () => {
  if (outgoingCall) wsSend({ t: 'call-cancel', callId: outgoingCall.callId });
  outgoingCall = null; showModal('calling', false); stopRing();
};

function onIncomingCall(m) {
  if (incomingCall) return wsSend({ t: 'call-answer', callId: m.callId, accept: false }); // already ringing: decline the second
  incomingCall = m;
  $('#incoming-title').textContent = m.from.name + (m.from.callsign ? ` (${m.from.callsign})` : '');
  showModal('incoming', true);
  ring('in');
  api.showWindow(); // bring Skippy out of the tray
  try { new Notification('Skippy', { body: `Incoming call from ${m.from.name}` }); } catch { /* ignore */ }
}
$('#btn-accept').onclick = () => {
  if (!incomingCall) return;
  wsSend({ t: 'call-answer', callId: incomingCall.callId, accept: true });
  incomingCall = null; showModal('incoming', false); stopRing();
};
$('#btn-decline').onclick = () => {
  if (!incomingCall) return;
  wsSend({ t: 'call-answer', callId: incomingCall.callId, accept: false });
  incomingCall = null; showModal('incoming', false); stopRing();
};

async function startDirect(m) {
  await ensureMedia();
  outgoingCall = null; showModal('calling', false); showModal('incoming', false); stopRing();
  dmWith = m.with;
  micOn = lsGet('startMuted', '0') !== '1'; // unmuted unless the lobby option says otherwise
  closeAllPeers(); // leave whatever room we were in; the server moves us when we join
  wantedRoom = m.room;
  wsSend({ t: 'join', room: m.room });
}

// ---------- direct messages (no call needed; stored on the server until the person reads them) ----------
let inbox = [];               // conversations: { peer, room, unread, last }
let dmThread = null;          // the person whose conversation is open in the Messages window
const threadIds = new Set();  // message ids already shown in the open conversation
const dmRoomName = id => `@${Math.min(me.id, id)}-${Math.max(me.id, id)}`;
const messagesOpen = () => !$('#modal-messages').classList.contains('hidden');

function renderInbox() {
  const n = inbox.reduce((sum, c) => sum + c.unread, 0);
  for (const b of document.querySelectorAll('.btn-msg')) {
    b.textContent = '💬 Messages';
    if (n) { const s = document.createElement('span'); s.className = 'badge'; s.textContent = n; b.appendChild(s); }
  }
  const box = $('#msg-list'); box.innerHTML = '';
  if (!inbox.length) { box.textContent = 'No messages yet.'; box.classList.add('muted'); return; }
  box.classList.remove('muted');
  for (const c of inbox) {
    const row = document.createElement('div'); row.className = 'person';
    const who = document.createElement('span'); who.className = 'who-msg' + (c.unread ? ' unread' : '');
    const nm = document.createElement('b'); nm.textContent = c.peer.name + (c.peer.callsign ? ` (${c.peer.callsign})` : '');
    const last = document.createElement('span'); last.className = 'last';
    last.textContent = (c.last.userId === me.id ? 'You: ' : '') + (c.last.kind === 'file' ? `📎 ${c.last.fileName}` : c.last.text) + ' · ' + fmtTime(c.last.ts);
    who.append(nm, last);
    who.onclick = () => openThread(c.peer);
    row.appendChild(who);
    if (c.unread) { const s = document.createElement('span'); s.className = 'badge'; s.textContent = c.unread; row.appendChild(s); }
    box.appendChild(row);
  }
}
function showInboxPane() {
  dmThread = null;
  $('#msg-thread').classList.add('hidden'); $('#msg-inbox').classList.remove('hidden');
  $('#msg-error').textContent = '';
  renderInbox();
}
function openMessages() { showInboxPane(); showModal('messages', true); }
function openThread(peer) { // peer: a user object, or just a name / callsign typed by the user
  const byName = typeof peer === 'string';
  dmThread = byName ? null : peer;
  threadIds.clear(); $('#msg-thread-log').innerHTML = '';
  $('#msg-error').textContent = '';
  showModal('messages', true);
  if (byName) return wsSend({ t: 'dm-open', with: peer });
  $('#msg-thread-title').textContent = peer.name + (peer.callsign ? ` (${peer.callsign})` : '');
  $('#msg-inbox').classList.add('hidden'); $('#msg-thread').classList.remove('hidden');
  wsSend({ t: 'dm-open', with: peer.id });
  $('#msg-input').focus();
}
function onDmThread(m) { // the server's answer to dm-open: the conversation so far
  if (!messagesOpen()) return;
  if (!dmThread || dmThread.id !== m.peer.id) { // opened by typing a name
    if (dmThread) return;
    dmThread = m.peer;
    $('#msg-thread-title').textContent = m.peer.name + (m.peer.callsign ? ` (${m.peer.callsign})` : '');
    $('#msg-inbox').classList.add('hidden'); $('#msg-thread').classList.remove('hidden');
    $('#msg-input').focus();
  }
  threadIds.clear(); $('#msg-thread-log').innerHTML = '';
  for (const x of m.history) addThreadMsg(x);
  if (!m.history.length) { const d = document.createElement('div'); d.className = 'sys'; d.textContent = 'No messages yet - say hello.'; $('#msg-thread-log').appendChild(d); }
}
function addThreadMsg(m) {
  if (threadIds.has(m.id)) return;
  threadIds.add(m.id);
  const logEl = $('#msg-thread-log');
  logEl.querySelector('.sys')?.remove();
  const d = document.createElement('div');
  d.className = 'msg' + (m.userId === me.id ? ' mine' : '') + (m.kind === 'file' ? ' file' : '');
  const meta = document.createElement('div'); meta.className = 'meta';
  const b = document.createElement('b'); b.textContent = m.name;
  meta.append(b, ' · ' + fmtTime(m.ts));
  const body = document.createElement('div'); body.className = 'body';
  if (m.kind === 'file') body.textContent = `📎 ${m.fileName} (sent during a call)`; else linkify(body, m.text);
  d.append(meta, body); logEl.appendChild(d);
  logEl.scrollTop = logEl.scrollHeight;
}
function onDm(m) {
  const msg = m.msg, mine = msg.userId === me.id;
  const other = mine ? m.peer?.id : msg.userId; // who the conversation is with
  if (messagesOpen() && dmThread && dmThread.id === other) { // being read right now
    addThreadMsg(msg);
    if (!mine) wsSend({ t: 'dm-read', with: other });
    return;
  }
  if (mine) return;
  ping();
  toast(`Message from ${msg.name}`);
  try {
    const n = new Notification(`Message from ${msg.name}`, { body: msg.text || 'sent a file' });
    n.onclick = () => { api.showWindow(); openThread({ id: msg.userId, name: msg.name, callsign: '' }); };
  } catch { /* ignore */ }
}
function ping() { // short two-note chime, quieter and briefer than a call ring
  try {
    const ctx = new AudioContext();
    if (ctx.setSinkId && S.devices.spk) ctx.setSinkId(S.devices.spk).catch(() => {});
    [660, 880].forEach((f, i) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.frequency.value = f; g.gain.value = 0.08;
      o.connect(g); g.connect(ctx.destination); o.start(ctx.currentTime + i * 0.15); o.stop(ctx.currentTime + i * 0.15 + 0.12);
    });
    setTimeout(() => ctx.close().catch(() => {}), 800);
  } catch { /* no audio output */ }
}
$('#btn-msg-lobby').onclick = $('#btn-msg-call').onclick = openMessages;
$('#btn-msg-close').onclick = () => { showModal('messages', false); dmThread = null; };
$('#btn-msg-back').onclick = showInboxPane;
$('#btn-msg-call-peer').onclick = () => { if (dmThread) { const id = dmThread.id; showModal('messages', false); dmThread = null; placeCall(id); } };
$('#form-msg-new').onsubmit = e => {
  e.preventDefault();
  const v = $('#msg-new-name').value.trim();
  if (v) { $('#msg-new-name').value = ''; openThread(v); }
};
$('#form-msg-send').onsubmit = e => {
  e.preventDefault();
  const text = $('#msg-input').value;
  if (!text.trim() || !dmThread) return;
  wsSend({ t: 'dm', to: dmThread.id, text });
  $('#msg-input').value = '';
};

// ---------- update check ----------
function newer(a, b) { // is version a newer than b?
  const x = a.split('.').map(Number), y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] || 0) - (y[i] || 0);
    if (d) return d > 0;
  }
  return false;
}
async function checkForUpdates() {
  if (S.checkUpdates === false) return;
  const info = await api.checkUpdate(($('#server-url').value || S.serverUrl).trim());
  if (!info || !info.version || !newer(info.version, S.version)) return;
  $('#update-text').textContent = `Skippy ${info.version} is available (you have ${S.version}).` + (info.notes ? ' ' + info.notes : '');
  $('#btn-update-get').classList.toggle('hidden', !info.url);
  $('#btn-update-get').onclick = () => api.openExternal(info.url);
  $('#btn-update-dismiss').onclick = () => $('#update-banner').classList.add('hidden');
  $('#update-banner').classList.remove('hidden');
}

// ---------- Tailscale check ----------
// Only relevant when the saved server is a Tailscale address (100.64.0.0/10 or *.ts.net).
function isTailscaleAddr(wsUrl) {
  let h = '';
  try { h = new URL(/^wss?:\/\//.test(wsUrl) ? wsUrl : 'ws://' + wsUrl).hostname.toLowerCase(); } catch { return false; }
  if (h.endsWith('.ts.net')) return true;
  const m = h.match(/^100\.(\d+)\.\d+\.\d+$/);
  return !!m && +m[1] >= 64 && +m[1] <= 127;
}
const TS_MSG = {
  'running': '',
  'starting': 'Tailscale is still starting or has no connection yet, so you may not be able to reach the server.',
  'stopped': 'Tailscale is not running, so you may not be able to reach the server.',
  'needs-login': 'Tailscale needs you to sign in before it can connect.',
  'not-installed': 'Tailscale does not appear to be installed on this computer.',
};
async function checkTailscale() {
  const banner = $('#ts-banner');
  const url = ($('#server-url').value || S.serverUrl).trim();
  if (S.checkTailscale === false || !isTailscaleAddr(url)) return banner.classList.add('hidden');
  const st = await api.tailscaleStatus();
  const msg = TS_MSG[st];
  if (!msg) return banner.classList.add('hidden');
  $('#ts-text').textContent = msg;
  $('#btn-ts-start').classList.toggle('hidden', st !== 'stopped' && st !== 'starting');
  banner.classList.remove('hidden');
}
function initTailscaleCheck() {
  $('#chk-tailscale').checked = S.checkTailscale !== false;
  $('#chk-tailscale').onchange = e => { S.checkTailscale = e.target.checked; api.saveSettings({ checkTailscale: e.target.checked }); checkTailscale(); };
  $('#btn-ts-dismiss').onclick = () => $('#ts-banner').classList.add('hidden');
  $('#btn-ts-start').onclick = async () => { $('#btn-ts-start').disabled = true; await api.tailscaleStart(); $('#btn-ts-start').disabled = false; checkTailscale(); };
  $('#server-url').addEventListener('change', checkTailscale);
  checkTailscale();
  setInterval(checkTailscale, 15000); // always re-check: Tailscale can drop after startup
}

// ---------- startup ----------
(async function init() {
  S = await api.loadSettings();
  S.devices = { mic: '', cam: '', spk: '', ...(S.devices || {}) };
  S.iceServers = S.iceServers || [{ urls: 'stun:stun.l.google.com:19302' }];
  $('#server-url').value = S.serverUrl;
  $('#chk-updates').checked = S.checkUpdates !== false;
  $('#chk-updates').onchange = e => { S.checkUpdates = e.target.checked; api.saveSettings({ checkUpdates: e.target.checked }); };
  checkForUpdates();
  initTailscaleCheck();
  if (/^Win/.test(navigator.platform)) $('#autostart-text').textContent = 'Start Skippy automatically when Windows starts';
  $('#chk-autostart').onchange = e => api.setAutostart(e.target.checked);
  for (const id of ['#version-login', '#version-lobby']) $(id).textContent = 'Skippy v' + S.version;
  $('#login-id').value = S.lastLogin || '';

  // Auto sign-in as the last user, if their session is still valid.
  if (S.token && S.keepSignedIn !== false) return startResume();
  showLogin();
})();
