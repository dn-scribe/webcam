'use strict';
/* Phone <-> phone camera: one phone is the CAMERA, the other the CONTROLLER (live view, snapshots, zoom).
 * Pairing = ONE scan: the phone that shows the QR code (as camera or as remote) is the offerer; the phone that scans it answers
 * through an encrypted relay mailbox (relay.js), or, offline, by showing a second QR code (see pairing.js). After that everything
 * runs phone-to-phone over WebRTC on the LAN.
 *
 * Data channel "ctl" (JSON text + binary photo chunks):
 *   controller -> camera: hello | snap {id, q:'max'|'fast'} | set {zoom|torch|facing} | ping {ts}
 *   camera -> controller: caps {zoom:{min,max,step,value}|null, torch, flip, facing, w, h} | state {zoom,torch,facing}
 *                         photo {id,w,h,size,mime,chunks} + <chunks> binary messages | error {msg} | pong {ts}
 */
(() => {
  const $ = (s) => document.querySelector(s);
  const P = window.DuoPairing;
  const SCREENS = ['home', 'pair', 'join', 'ctrlLive', 'camLive'];
  const R = window.DuoRelay;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

  const S = {
    screen: 'home', role: null,
    pc: null, dc: null,                       // the peer connection / data channel of the current pairing
    stream: null, track: null, canFlip: false, facing: 'environment',   // camera role
    scanner: null, scanStream: null, offerUrl: '', answerCode: '', key: '', rl: null,
    caps: {}, state: {}, quality: 'max', pingT: null, lastPong: 0, rtt: 0,
    incoming: null, snapWait: null, wake: null, photos: [],
  };

  // ------------------------------------------------------------------ small UI helpers
  let toastT;
  function toast(msg, err) {
    const t = $('#toast'); t.textContent = msg; t.classList.toggle('err', !!err); t.hidden = false;
    clearTimeout(toastT); toastT = setTimeout(() => (t.hidden = true), err ? 6000 : 3000);
  }
  const status = (sel, msg, err) => { const e = $(sel); e.textContent = msg || ''; e.classList.toggle('err', !!err); };
  function show(id) {
    for (const s of SCREENS) $('#' + s).hidden = s !== id;
    S.screen = id;
    if (id === 'ctrlLive' || id === 'camLive') requestWake(); else releaseWake();
  }
  async function requestWake() {
    try { if (navigator.wakeLock && !S.wake) { S.wake = await navigator.wakeLock.request('screen'); S.wake.addEventListener('release', () => (S.wake = null)); } } catch (e) { /* not allowed: fine */ }
  }
  function releaseWake() { try { if (S.wake) S.wake.release(); } catch (e) { /* ignore */ } S.wake = null; }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && (S.screen === 'ctrlLive' || S.screen === 'camLive')) requestWake(); });

  // ------------------------------------------------------------------ teardown
  function stopScanner() { if (S.scanner) { S.scanner.stop(); S.scanner = null; } }
  function stopScanOverlay() {
    stopScanner();
    if (S.scanStream) { S.scanStream.getTracks().forEach((t) => t.stop()); S.scanStream = null; }
    $('#scanVideo').srcObject = null; $('#scanOverlay').hidden = true;
  }
  function closeLink() {
    clearInterval(S.pingT); S.pingT = null;
    for (const c of [S.dc, S.pc]) { try { if (c) { c.onclose = null; c.onopen = null; c.onmessage = null; if ('onconnectionstatechange' in c) c.onconnectionstatechange = null; c.close(); } } catch (e) { /* ignore */ } }
    if (S.rl) { S.rl.close(); S.rl = null; }
    S.pc = S.dc = null; S.incoming = null; S.snapWait = null; S.caps = {}; S.state = {};
    $('#remoteVideo').srcObject = null;
  }
  function releaseCamera() {
    if (S.stream) S.stream.getTracks().forEach((t) => t.stop());
    S.stream = S.track = null;
    for (const id of ['#camPreview', '#camLivePreview']) $(id).srcObject = null;
  }
  function goHome() { stopScanOverlay(); closeLink(); releaseCamera(); $('#dim').hidden = true; S.role = null; show('home'); }

  // ------------------------------------------------------------------ data channel send
  const send = (m) => { try { if (S.dc && S.dc.readyState === 'open') { S.dc.send(JSON.stringify(m)); return true; } } catch (e) { /* closed */ } return false; };
  const bufferedLow = (dc) => new Promise((r) => { const t = setTimeout(r, 200); dc.addEventListener('bufferedamountlow', () => { clearTimeout(t); r(); }, { once: true }); });

  // ================================================================== PAIRING
  const pairUrl = (code, key) => `${location.origin}${location.pathname}#${code}~${key}`;
  const linked = () => { stopScanOverlay(); if (S.rl) { S.rl.close(); S.rl = null; } };
  const camErr = (e) => (e && e.name === 'NotAllowedError' ? 'Cannot use the camera: permission denied. Allow the camera for this page and try again.' : 'Cannot use the camera: ' + (e && e.message));

  /** This phone SHOWS the QR code; `role` is what this phone will be ('camera' | 'controller'). */
  async function startShow(role) {
    closeLink(); stopScanOverlay(); S.role = role; S.offerUrl = ''; S.answerCode = ''; S.key = '';
    show('pair');
    $('#pairTitle').textContent = role === 'camera' ? 'Camera: connect to the remote' : 'Remote: connect to the camera phone';
    $('#pairOffline').open = false;
    status('#pairStatus', role === 'camera' ? 'Starting the camera…' : 'Preparing the code…');
    try {
      if (role === 'camera') { try { await ensureCamera(); } catch (e) { return status('#pairStatus', camErr(e), true); } }
      const o = await P.createOffer(role, S.track);
      if (S.role !== role || S.screen !== 'pair') { try { o.pc.close(); } catch (e) { /* ignore */ } return; }   // the user went back meanwhile
      S.pc = o.pc; S.dc = o.dc; S.key = R.newKey();
      S.offerUrl = pairUrl(o.code, S.key);
      P.drawQR($('#offerQR'), S.offerUrl, Math.min(innerWidth - 64, 380));
      wirePc(role, o.pc); wireDc(role, o.dc);
      status('#pairStatus', 'Waiting for the other phone to scan…');
      const pc = o.pc, key = S.key;
      R.listen(key, (text) => applyAnswer(text, pc), (st) => {
        if (S.pc !== pc || S.screen !== 'pair') return;
        if (st === 'error') { status('#pairStatus', 'Cannot reach the relay (no internet?). Use “Pair offline” below.', true); }
        else if (st === 'open') status('#pairStatus', 'Waiting for the other phone to scan…');
      }).then((l) => { if (S.pc === pc) S.rl = l; else l.close(); });
    } catch (e) { status('#pairStatus', 'Could not create the code: ' + e.message, true); }
  }

  /** An answer arrived (from the relay, or scanned / pasted). */
  async function applyAnswer(text, pc) {
    if (S.pc !== pc || pc.signalingState !== 'have-local-offer') return false;
    try { await P.acceptAnswer(pc, text); } catch (e) { status('#pairStatus', 'Could not use that answer: ' + e.message, true); return false; }
    status('#pairStatus', 'Connecting…');
    setTimeout(() => { if (S.pc === pc && S.screen === 'pair') status('#pairStatus', 'Not connected yet. Are both phones on the same Wi-Fi/hotspot (and is “client isolation” off)? You can start over with Back.', true); }, 25000);
    return true;
  }

  /** Offline path / pasted text on the phone that SHOWS a code: apply the other phone's answer code. */
  async function useAnswer(text) {
    const parsed = P.parse(text);
    if (!parsed) return toast('That is not a pairing code', true);
    if (parsed.kind !== 'a') return toast('That is a code to scan with the other phone: show it there, then scan the code that comes back', true);
    if (!S.pc || S.pc.signalingState !== 'have-local-offer') return toast('This code belongs to an older pairing: start again', true);
    stopScanOverlay();
    return applyAnswer(text, S.pc);
  }

  /** This phone SCANNED (or was given) the other phone's code: take the opposite role and answer. */
  async function startJoin(text) {
    const o = P.parse(text);
    if (!o) return toast('That is not a pairing code', true);
    if (o.kind !== 'o') return toast('That is an answer code: it belongs to the phone that is showing the first code', true);
    closeLink(); stopScanOverlay();
    const role = P.offerRole(o.sdp) === 'controller' ? 'camera' : 'controller', key = P.keyOf(text);
    S.role = role; S.key = ''; S.offerUrl = ''; S.answerCode = '';
    show('join'); $('#joinAnswer').hidden = true; $('#joinView').hidden = role !== 'camera';
    $('#joinTitle').textContent = role === 'camera' ? 'Camera: connecting…' : 'Remote: connecting…';
    status('#joinStatus', role === 'camera' ? 'Starting the camera…' : 'Connecting…');
    if (role === 'controller') releaseCamera();
    try {
      if (role === 'camera') { try { await ensureCamera(); } catch (e) { return status('#joinStatus', camErr(e), true); } }
      if (S.screen !== 'join') return;                                  // the user went back while the camera was starting
      const a = await P.createAnswer(text, S.track, { onChannel: (dc) => wireDc(role, dc), onTrack: setRemoteVideo });
      if (S.screen !== 'join' || S.role !== role) { try { a.pc.close(); } catch (e) { /* ignore */ } return; }
      const pc = a.pc; S.pc = pc; S.answerCode = a.code; S.key = key; wirePc(role, pc);
      P.drawQR($('#answerQR'), a.code, Math.min(innerWidth - 64, 380));
      const reveal = (msg) => { if (S.pc !== pc || S.screen !== 'join') return; $('#joinAnswer').hidden = false; status('#joinStatus', msg, true); };
      if (!key) return reveal('This code has no automatic reply. Show the code below to the other phone:');
      try { await R.post(key, a.code); }
      catch (e) { return reveal('Could not reach the relay (no internet?). Show the code below to the other phone instead:'); }
      status('#joinStatus', 'Answer sent — connecting…');
      setTimeout(() => reveal('Not connected yet. Same Wi-Fi/hotspot? If it stays like this, show the code below to the other phone:'), 12000);
    } catch (e) {
      status('#joinStatus', 'Could not use that code: ' + e.message, true);
      if (S.pc) { try { S.pc.close(); } catch (x) { /* ignore */ } S.pc = null; }
    }
  }

  /** Any pasted/scanned text: an offer -> join; an answer -> apply it here. */
  function useAny(text) {
    const p = P.parse(text);
    if (!p) return toast('That is not a pairing code', true);
    return p.kind === 'o' ? startJoin(text) : useAnswer(text);
  }

  // ---- in-app QR scanner (the other phone can also just use its camera app)
  async function startScan() {
    $('#scanMsg').textContent = 'Point at the QR code on the other phone';
    $('#scanOverlay').hidden = false;
    try {
      const own = S.stream && S.track && S.track.readyState === 'live';
      const stream = own ? S.stream : (S.scanStream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } }));
      const v = $('#scanVideo'); v.srcObject = stream; await v.play().catch(() => {});
      S.scanner = await P.startScanner(v, (text) => { if (P.parse(text)) useAny(text); else $('#scanMsg').textContent = 'That is not a pairing code — keep looking for the other phone’s code'; });
    } catch (e) {
      stopScanOverlay(); toast('Cannot use the camera to scan (' + (e.name || e.message) + '). Paste the code instead.', true);
      (S.screen === 'pair' ? $('#pairOffline') : $('#homePaste').closest('details')).open = true;
    }
  }

  // ================================================================== CONTROLLER (remote) wiring
  const setRemoteVideo = (e) => { $('#remoteVideo').srcObject = e.streams[0] || new MediaStream([e.track]); };

  function wirePc(role, pc) {
    let dropT;
    const lost = role === 'controller' ? ctrlLost : camLost;
    if (role === 'controller') pc.ontrack = setRemoteVideo;
    pc.onconnectionstatechange = () => {
      const st = pc.connectionState;
      if (S.pc !== pc) return;
      if (st === 'failed' || st === 'closed') lost('Connection lost');
      else if (st === 'disconnected') { if (role === 'controller') setChip('reconnecting…', 'bad'); clearTimeout(dropT); dropT = setTimeout(() => pc.connectionState === 'disconnected' && lost('Connection lost'), 8000); }
      else if (st === 'connected' && role === 'controller') setChip('live', 'ok');
    };
  }
  function wireDc(role, dc) { return role === 'controller' ? wireController(dc) : wireCamera(dc); }

  function wireController(dc) {
    S.dc = dc; dc.binaryType = 'arraybuffer';
    dc.onopen = () => {
      linked(); show('ctrlLive'); setChip('live', 'ok');
      S.lastPong = Date.now(); clearInterval(S.pingT); S.pingT = setInterval(ctrlPing, 2000);
      send({ t: 'hello' }); toast('Connected');
    };
    dc.onmessage = (ev) => onCtrlMessage(ev.data);
    dc.onclose = () => { if (S.dc === dc) ctrlLost('The camera phone disconnected'); };
    if (dc.readyState === 'open') dc.onopen();
  }

  function ctrlLost(msg) {
    if (S.role !== 'controller' || !S.pc) return;
    toast(msg + ' — pair again', true);
    startShow('controller');
  }
  function ctrlPing() {
    send({ t: 'ping', ts: Date.now() });
    const idle = Date.now() - S.lastPong;
    if (idle > 15000) ctrlLost('The camera phone stopped answering');
    else if (idle > 6000) setChip('weak connection', 'bad');
  }
  function setChip(text, cls) { const c = $('#liveChip'); c.textContent = (cls === 'ok' ? '● ' : '') + text; c.className = 'chip ' + (cls || ''); }

  // ---- controller: messages from the camera phone
  function onCtrlMessage(data) {
    if (typeof data !== 'string') return onPhotoChunk(data);
    let m; try { m = JSON.parse(data); } catch (e) { return; }
    switch (m.t) {
      case 'caps': S.caps = m; S.facing = m.facing || S.facing; buildControls(); break;
      case 'state': Object.assign(S.state, m); syncControls(); syncPanel(m.cur); break;
      case 'photo': S.incoming = { meta: m, parts: [], got: 0 }; break;
      case 'error': toast('Camera phone: ' + m.msg, true); endSnap(); break;
      case 'pong': S.lastPong = Date.now(); S.rtt = Date.now() - m.ts; setChip(`live · ${S.rtt} ms`, 'ok'); break;
      default: break;
    }
  }

  function buildPanel() {
    const ctl = S.caps.ctl || { ranges: {}, modes: {}, res: [] }, cur = S.cur = Object.assign({}, S.caps.cur), box = $('#camPanel');
    const any = Object.keys(ctl.ranges).length || Object.keys(ctl.modes).length || ctl.res.length > 1;
    $('#btnCamSet').hidden = !any; if (!any) box.hidden = true;
    box.innerHTML = '';
    const head = document.createElement('div'); head.className = 'chead'; head.innerHTML = '<span>Camera controls</span>';
    const x = document.createElement('button'); x.className = 'mini'; x.textContent = '✕'; x.onclick = () => { box.hidden = true; $('#btnCamSet').classList.remove('on'); };
    head.append(x); box.append(head);
    const row = (label) => { const r = document.createElement('div'); r.className = 'crow'; const l = document.createElement('span'); l.textContent = label; r.append(l); box.append(r); return r; };
    const set = (k, v) => { cur[k] = v; send({ t: 'set', adv: { [k]: v } }); };
    if (ctl.res.length > 1) {
      const r = row('Resolution'), sel = document.createElement('select'); sel.dataset.k = 'res';
      for (const o of ctl.res) sel.add(new Option(o.replace('x', ' × '), o));
      sel.value = cur.res; sel.onchange = () => set('res', sel.value); r.append(sel);
    }
    for (const [k, d] of Object.entries(ctl.modes)) {
      const r = row(MODE_LABEL[k] || k), sel = document.createElement('select'); sel.dataset.k = k;
      for (const o of d.options) sel.add(new Option(o, o));
      sel.value = cur[k] ?? d.value; sel.onchange = () => set(k, sel.value); r.append(sel);
    }
    for (const [k, d] of Object.entries(ctl.ranges)) {
      const r = row(RANGE_LABEL[k] || k), inp = document.createElement('input'), out = document.createElement('b');
      Object.assign(inp, { type: 'range', min: d.min, max: d.max, step: d.step }); inp.dataset.k = k; inp.value = cur[k] ?? d.value;
      const fmt = () => { const t = (+inp.value).toFixed(d.step < 1 ? 2 : 0); out.textContent = t.includes('.') ? t.replace(/\.?0+$/, '') : t; }; inp._fmt = fmt;
      fmt(); let t = 0;
      inp.oninput = () => { fmt(); if (Date.now() - t > 120) { t = Date.now(); set(k, +inp.value); } };
      inp.onchange = () => set(k, +inp.value); r.append(inp, out);
    }
  }
  const RANGE_LABEL = { exposureCompensation: 'Exposure', exposureTime: 'Shutter time', iso: 'ISO', colorTemperature: 'Colour temp (K)', focusDistance: 'Focus distance', brightness: 'Brightness', contrast: 'Contrast', saturation: 'Saturation', sharpness: 'Sharpness' };
  const MODE_LABEL = { focusMode: 'Focus', exposureMode: 'Exposure mode', whiteBalanceMode: 'White balance' };
  function syncPanel(cur) {
    if (!cur) return; Object.assign(S.cur ||= {}, cur);
    for (const el of document.querySelectorAll('#camPanel [data-k]')) {
      const v = cur[el.dataset.k]; if (v === undefined || document.activeElement === el) continue;
      el.value = v; if (el._fmt) el._fmt();
    }
  }

  function buildControls() {
    const c = S.caps, z = $('#zoom'); buildPanel();
    $('#zoomRow').hidden = !c.zoom;
    if (c.zoom) { z.min = c.zoom.min; z.max = c.zoom.max; z.step = c.zoom.step || 0.1; z.value = c.zoom.value ?? c.zoom.min; S.state.zoom = +z.value; }
    $('#btnTorch').hidden = !c.torch; $('#btnFlip').hidden = !c.flip;
    syncControls();
  }
  function syncControls() {
    const st = S.state;
    if (S.caps.zoom && typeof st.zoom === 'number' && document.activeElement !== $('#zoom')) $('#zoom').value = st.zoom;
    $('#zoomVal').textContent = (+$('#zoom').value).toFixed(1) + '×';
    $('#btnTorch').classList.toggle('on', !!st.torch);
  }

  // zoom: slider + pinch, throttled
  let zoomSendT = 0, zoomPending = null;
  function sendZoom(v) {
    if (!S.caps.zoom) return;
    v = clamp(v, S.caps.zoom.min, S.caps.zoom.max); zoomPending = v; S.state.zoom = v;
    $('#zoomVal').textContent = v.toFixed(1) + '×'; $('#zoom').value = v;
    if (Date.now() - zoomSendT > 90) { zoomSendT = Date.now(); send({ t: 'set', zoom: v }); zoomPending = null; }
    else clearTimeout(sendZoom.t), (sendZoom.t = setTimeout(() => { if (zoomPending != null) { send({ t: 'set', zoom: zoomPending }); zoomSendT = Date.now(); zoomPending = null; } }, 100));
  }
  function initPinch() {
    const view = $('#remoteView'), pts = new Map(); let d0 = 0, z0 = 1;
    const dist = () => { const [a, b] = [...pts.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
    view.addEventListener('pointerdown', (e) => { if (e.target.closest('button, #camPanel')) return; pts.set(e.pointerId, { x: e.clientX, y: e.clientY }); if (pts.size === 2) { d0 = dist(); z0 = S.state.zoom || (S.caps.zoom && S.caps.zoom.min) || 1; } });
    view.addEventListener('pointermove', (e) => { if (!pts.has(e.pointerId)) return; pts.set(e.pointerId, { x: e.clientX, y: e.clientY }); if (pts.size === 2 && S.caps.zoom && d0) sendZoom(z0 * dist() / d0); });
    const end = (e) => { pts.delete(e.pointerId); if (pts.size < 2) d0 = 0; };
    view.addEventListener('pointerup', end); view.addEventListener('pointercancel', end);
  }

  // snapshot
  function snap() {
    if (S.snapWait) return;
    const id = Date.now();
    if (!send({ t: 'snap', id, q: S.quality })) return toast('Not connected', true);
    S.snapWait = { id, t: setTimeout(() => { toast('The photo did not arrive (try “Fast” size)', true); endSnap(); }, 30000) };
    $('#btnSnap').disabled = true;
    const f = $('#flash'); f.classList.add('go'); setTimeout(() => f.classList.remove('go'), 60);
  }
  function endSnap() { if (S.snapWait) clearTimeout(S.snapWait.t); S.snapWait = null; $('#btnSnap').disabled = false; }

  function onPhotoChunk(buf) {
    const inc = S.incoming; if (!inc) return;
    inc.parts.push(buf); inc.got += buf.byteLength;
    if (inc.parts.length < inc.meta.chunks) return;
    S.incoming = null; endSnap();
    const blob = new Blob(inc.parts, { type: inc.meta.mime || 'image/jpeg' });
    if (blob.size !== inc.meta.size) return toast('The photo arrived damaged: try again', true);
    savePhoto({ id: inc.meta.id, ts: Date.now(), blob, w: inc.meta.w, h: inc.meta.h });
    toast(`Photo saved · ${inc.meta.w}×${inc.meta.h} · ${(blob.size / 1e6).toFixed(1)} MB`);
  }

  // ================================================================== CAMERA
  async function ensureCamera(facing) {
    if (S.stream && S.track && S.track.readyState === 'live' && !facing) return;
    const want = facing || S.facing;
    const base = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } };
    let stream;
    try { stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { ...base, facingMode: { exact: want } } }); }
    catch (e) { stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { ...base, facingMode: { ideal: want } } }); }
    const old = S.stream;
    S.stream = stream; S.track = stream.getVideoTracks()[0]; S.facing = (S.track.getSettings().facingMode || want);
    S.track.addEventListener('ended', () => toast('The camera stopped (screen locked, or another app took it)', true));
    try { S.canFlip = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput').length > 1; } catch (e) { S.canFlip = false; }
    for (const id of ['#camPreview', '#camLivePreview']) { const v = $(id); v.srcObject = stream; v.play().catch(() => {}); }
    if (old) old.getTracks().forEach((t) => t.stop());
    return S.track;
  }

  function wireCamera(dc) {
    S.dc = dc; dc.binaryType = 'arraybuffer'; dc.bufferedAmountLowThreshold = 256 * 1024;
    dc.onopen = () => { linked(); show('camLive'); setLiveStatus('● Streaming to the remote phone'); toast('Connected'); };
    dc.onmessage = (ev) => onCamMessage(ev.data);
    dc.onclose = () => { if (S.dc === dc) camLost('The remote phone disconnected'); };
    if (dc.readyState === 'open') dc.onopen();
  }
  function setLiveStatus(t) { $('#camLiveStatus').innerHTML = ''; const d = document.createElement('span'); d.className = 'dot-ok'; d.textContent = '● '; $('#camLiveStatus').append(d, t.replace(/^● /, '')); }

  function camLost(msg) {
    if (S.role !== 'camera' || !S.pc) return;
    $('#dim').hidden = true;
    toast(msg + ' — pair again', true);
    startShow('camera');
  }

  // ---- camera: commands from the controller
  async function onCamMessage(data) {
    let m; try { m = JSON.parse(data); } catch (e) { return; }
    try {
      switch (m.t) {
        case 'hello': sendCaps(); break;
        case 'ping': send({ t: 'pong', ts: m.ts }); break;
        case 'snap': await doSnap(m); break;
        case 'set': await doSet(m); break;
        default: break;
      }
    } catch (e) { send({ t: 'error', msg: String(e.message || e) }); }
  }

  function trackCaps() { try { return S.track.getCapabilities ? S.track.getCapabilities() : {}; } catch (e) { return {}; } }
  // Extra controls the remote can drive, straight from the track's capabilities (shown only when the camera has them).
  const RANGES = { exposureCompensation: 'Exposure', exposureTime: 'Shutter time', iso: 'ISO', colorTemperature: 'Colour temp (K)', focusDistance: 'Focus distance', brightness: 'Brightness', contrast: 'Contrast', saturation: 'Saturation', sharpness: 'Sharpness' };
  const MODES = { focusMode: 'Focus', exposureMode: 'Exposure mode', whiteBalanceMode: 'White balance' };
  const RES = [[3840, 2160], [2560, 1440], [1920, 1080], [1280, 720], [854, 480], [640, 480]];
  const MANUAL_FOR = { focusDistance: ['focusMode', 'manual'], colorTemperature: ['whiteBalanceMode', 'manual'], exposureTime: ['exposureMode', 'manual'], iso: ['exposureMode', 'manual'] };
  function describeCtl() {
    const c = trackCaps(), st = S.track.getSettings(), out = { ranges: {}, modes: {}, res: [] };
    for (const k of Object.keys(RANGES)) if (c[k] && typeof c[k].min === 'number' && c[k].max > c[k].min) out.ranges[k] = { min: c[k].min, max: c[k].max, step: c[k].step || (c[k].max - c[k].min) / 100, value: st[k] ?? c[k].min };
    for (const k of Object.keys(MODES)) if (Array.isArray(c[k]) && c[k].length > 1) out.modes[k] = { options: c[k], value: st[k] };
    if (c.width && c.height) out.res = RES.filter(([w, h]) => w <= c.width.max && h <= c.height.max && w >= (c.width.min || 0)).map(([w, h]) => `${w}x${h}`);
    return out;
  }
  function readCtl() {
    const st = S.track.getSettings(), v = {};
    for (const k of [...Object.keys(RANGES), ...Object.keys(MODES)]) if (st[k] !== undefined) v[k] = st[k];
    v.res = `${st.width}x${st.height}`;
    return v;
  }
  async function applyCtl(a) {
    const c = trackCaps(), adv = {};
    for (const [k, val] of Object.entries(a || {})) {
      if (RANGES[k] && c[k] && typeof val === 'number') {
        adv[k] = clamp(val, c[k].min, c[k].max);
        const [mk, mv] = MANUAL_FOR[k] || [];
        if (mk && Array.isArray(c[mk]) && c[mk].includes(mv)) adv[mk] = mv;
      } else if (MODES[k] && Array.isArray(c[k]) && c[k].includes(val)) adv[k] = val;
    }
    if (Object.keys(adv).length) await S.track.applyConstraints({ advanced: [adv] });
    if (typeof (a || {}).res === 'string' && /^\d+x\d+$/.test(a.res)) {
      const [w, h] = a.res.split('x').map(Number);
      await S.track.applyConstraints({ width: { ideal: w }, height: { ideal: h } });
    }
  }
  function sendCaps() {
    const c = trackCaps(), st = S.track.getSettings();
    send({ t: 'caps', zoom: c.zoom ? { min: c.zoom.min, max: c.zoom.max, step: c.zoom.step || 0.1, value: st.zoom || c.zoom.min } : null,
      torch: !!c.torch, flip: S.canFlip, facing: S.facing, w: st.width, h: st.height, photo: 'ImageCapture' in window, ctl: describeCtl(), cur: readCtl() });
  }
  function sendState() { const st = S.track.getSettings(); send({ t: 'state', zoom: st.zoom, torch: !!st.torch, facing: S.facing, cur: readCtl() }); }

  async function doSet(m) {
    if (m.facing && m.facing !== S.facing) {
      await ensureCamera(m.facing);
      const sender = S.pc.getSenders().find((s) => s.track && s.track.kind === 'video') || S.pc.getSenders()[0];
      await sender.replaceTrack(S.track); sendCaps(); return;
    }
    if (m.adv) { await applyCtl(m.adv); sendState(); if (m.adv.res) sendCaps(); return; }
    const adv = {};
    if (typeof m.zoom === 'number') { const z = trackCaps().zoom; if (z) adv.zoom = clamp(m.zoom, z.min, z.max); }
    if (typeof m.torch === 'boolean' && trackCaps().torch) adv.torch = m.torch;
    if (Object.keys(adv).length) { await S.track.applyConstraints({ advanced: [adv] }); sendState(); }
  }

  /** A still: full-sensor via ImageCapture when allowed, else a frame grab (<= 1920 px). */
  async function capture(q) {
    if (q !== 'fast' && 'ImageCapture' in window) {
      try { const blob = await new ImageCapture(S.track).takePhoto(); const b = await createImageBitmap(blob); const r = { blob, w: b.width, h: b.height }; b.close(); return r; }
      catch (e) { /* fall through to the frame grab */ }
    }
    const v = $('#camLivePreview'); if (!v.videoWidth) throw new Error('no video yet');
    const k = Math.min(1, 1920 / v.videoWidth), c = document.createElement('canvas');
    c.width = Math.round(v.videoWidth * k); c.height = Math.round(v.videoHeight * k);
    c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
    const blob = await new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('encode failed'))), 'image/jpeg', 0.92));
    return { blob, w: c.width, h: c.height };
  }

  async function doSnap(m) {
    const { blob, w, h } = await capture(m.q);
    const dc = S.dc, buf = await blob.arrayBuffer(), CH = 16 * 1024, chunks = Math.ceil(buf.byteLength / CH);
    send({ t: 'photo', id: m.id, w, h, size: buf.byteLength, mime: blob.type || 'image/jpeg', chunks });
    for (let i = 0; i < chunks; i++) {
      while (dc.readyState === 'open' && dc.bufferedAmount > 1024 * 1024) await bufferedLow(dc);
      if (dc.readyState !== 'open') return;
      dc.send(buf.slice(i * CH, (i + 1) * CH));
    }
  }

  // ================================================================== photos (controller side, kept in IndexedDB)
  const DB = { p: null };
  const db = () => DB.p ||= new Promise((res, rej) => {
    const r = indexedDB.open('duo-photos', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('photos', { keyPath: 'id' });
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  });
  async function dbRun(mode, fn) { const d = await db(); return new Promise((res, rej) => { const tx = d.transaction('photos', mode), st = tx.objectStore('photos'), out = fn(st); tx.oncomplete = () => res(out && 'result' in out ? out.result : undefined); tx.onerror = () => rej(tx.error); }); }
  async function loadPhotos() { try { S.photos = (await dbRun('readonly', (st) => st.getAll())).sort((a, b) => b.ts - a.ts); } catch (e) { S.photos = []; } renderPhotos(); }
  async function savePhoto(p) {
    S.photos.unshift(p); renderPhotos();
    try { await dbRun('readwrite', (st) => st.put(p)); } catch (e) { toast('Could not store the photo on this phone: save it now from the gallery', true); }
  }
  const urls = new Map();
  const urlOf = (p) => { if (!urls.has(p.id)) urls.set(p.id, URL.createObjectURL(p.blob)); return urls.get(p.id); };
  function renderPhotos() {
    $('#photoCount').textContent = S.photos.length ? `(${S.photos.length})` : '';
    const strip = $('#strip'); strip.innerHTML = '';
    for (const p of S.photos.slice(0, 14)) { const i = new Image(); i.src = urlOf(p); i.alt = ''; i.onclick = () => openLightbox(p); strip.append(i); }
    const grid = $('#galleryGrid'); grid.innerHTML = '';
    for (const p of S.photos) { const i = new Image(); i.src = urlOf(p); i.alt = ''; i.loading = 'lazy'; i.onclick = () => openLightbox(p); grid.append(i); }
    $('#galleryEmpty').hidden = S.photos.length > 0;
  }
  const photoName = (p) => { const d = new Date(p.ts), z = (n) => String(n).padStart(2, '0'); return `snap-${d.getFullYear()}${z(d.getMonth() + 1)}${z(d.getDate())}-${z(d.getHours())}${z(d.getMinutes())}${z(d.getSeconds())}.${/png/.test(p.blob.type) ? 'png' : /webp/.test(p.blob.type) ? 'webp' : 'jpg'}`; };
  let lbPhoto = null;
  function openLightbox(p) { lbPhoto = p; $('#lbImg').src = urlOf(p); $('#lightbox').hidden = false; }
  function saveFile(p) { const a = Object.assign(document.createElement('a'), { href: urlOf(p), download: photoName(p) }); document.body.append(a); a.click(); a.remove(); }
  async function shareFile(p) {
    const f = new File([p.blob], photoName(p), { type: p.blob.type });
    if (navigator.canShare && navigator.canShare({ files: [f] })) { try { await navigator.share({ files: [f] }); } catch (e) { /* cancelled */ } }
    else toast('Sharing is not available here: use Save', true);
  }
  async function deletePhoto(p) {
    S.photos = S.photos.filter((x) => x.id !== p.id); const u = urls.get(p.id); if (u) { URL.revokeObjectURL(u); urls.delete(p.id); }
    try { await dbRun('readwrite', (st) => st.delete(p.id)); } catch (e) { /* ignore */ }
    renderPhotos();
  }

  // ================================================================== wiring
  function fragmentCode() { const m = /^#?(WD1[oa]\.[A-Za-z0-9_-]+(?:~[A-Za-z0-9_-]{22})?)/.exec(location.hash); return m && m[1]; }

  function init() {
    $('#ver').textContent = 'v' + (self.APP_VERSION || '?') + (self.APP_BUILD && self.APP_BUILD !== 'dev' ? '+' + self.APP_BUILD : '');
    document.querySelectorAll('[data-go]').forEach((b) => (b.onclick = goHome));
    $('#btnShowCamera').onclick = () => startShow('camera');
    $('#btnShowRemote').onclick = () => startShow('controller');
    $('#btnScanCode').onclick = startScan;
    $('#btnUseHomePaste').onclick = () => useAny($('#homePaste').value);
    $('#btnPhotos').onclick = () => ($('#gallery').hidden = false);
    $('#btnGallery').onclick = () => ($('#gallery').hidden = false);
    $('#btnGalleryClose').onclick = () => ($('#gallery').hidden = true);
    $('#btnClearAll').onclick = async () => { if (S.photos.length && confirm(`Delete all ${S.photos.length} photos from this phone?`)) for (const p of [...S.photos]) await deletePhoto(p); };
    $('#lbClose').onclick = () => ($('#lightbox').hidden = true);
    $('#lbSave').onclick = () => lbPhoto && saveFile(lbPhoto);
    $('#lbShare').onclick = () => lbPhoto && shareFile(lbPhoto);
    $('#lbDelete').onclick = async () => { if (lbPhoto && confirm('Delete this photo?')) { await deletePhoto(lbPhoto); $('#lightbox').hidden = true; } };

    $('#btnScanAnswer').onclick = startScan;
    $('#btnScanCancel').onclick = stopScanOverlay;
    $('#btnUseAnswer').onclick = () => useAnswer($('#answerPaste').value);
    $('#btnCopyOffer').onclick = () => navigator.clipboard.writeText(S.offerUrl).then(() => toast('Link copied'), () => toast('Could not copy', true));
    $('#btnShareOffer').onclick = () => (navigator.share ? navigator.share({ url: S.offerUrl, title: 'Connect to my phone' }).catch(() => {}) : navigator.clipboard.writeText(S.offerUrl).then(() => toast('Link copied')));
    $('#btnCopyAnswer').onclick = () => navigator.clipboard.writeText(S.answerCode).then(() => toast('Code copied'), () => toast('Could not copy', true));

    $('#btnSnap').onclick = snap;
    $('#btnCamSet').onclick = () => { const b = $('#camPanel'); b.hidden = !b.hidden; $('#btnCamSet').classList.toggle('on', !b.hidden); };
    $('#zoom').oninput = (e) => sendZoom(+e.target.value);
    $('#btnTorch').onclick = () => send({ t: 'set', torch: !S.state.torch });
    $('#btnFlip').onclick = () => send({ t: 'set', facing: S.facing === 'user' ? 'environment' : 'user' });
    $('#btnQuality').onclick = () => { S.quality = S.quality === 'max' ? 'fast' : 'max'; $('#btnQuality').textContent = S.quality === 'max' ? 'Full' : 'Fast'; toast(S.quality === 'max' ? 'Photos: full sensor resolution' : 'Photos: fast (up to 1920 px)'); };
    $('#btnDisconnect').onclick = () => { if (confirm('Disconnect from the camera phone?')) goHome(); };
    $('#btnStop').onclick = goHome;
    $('#btnDim').onclick = () => ($('#dim').hidden = false);
    $('#dim').onclick = () => ($('#dim').hidden = true);
    initPinch();

    let deferred = null;
    addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferred = e; $('#btnInstall').hidden = false; });
    $('#btnInstall').onclick = async () => { if (deferred) { deferred.prompt(); deferred = null; $('#btnInstall').hidden = true; } };

    loadPhotos();
    registerSW();

    // opened from the other phone's QR code (the offer is in the link): answer it right away
    // (also when the page is already open and only the #fragment changes, e.g. a link opened in the same tab / installed app)
    const fromFragment = () => {
      const code = fragmentCode(); if (!code) return;
      history.replaceState(null, '', location.pathname + location.search);
      if (code.startsWith('WD1o.')) startJoin(code);
      else toast('That is an answer code: scan it from the phone that shows the first code (Pair offline › Scan).', true);
    };
    addEventListener('hashchange', fromFragment);
    fromFragment();
  }

  async function registerSW() {
    if (!('serviceWorker' in navigator)) return;
    try {
      const had = !!navigator.serviceWorker.controller;
      navigator.serviceWorker.addEventListener('controllerchange', () => { if (had) { if (S.screen === 'home') location.reload(); else toast('Updated: reload when you are done'); } });
      await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' });
    } catch (e) { /* no SW (file://, private mode): the page still works online */ }
  }

  window.Duo = { S, P, R, show, startShow, startJoin, startScan, useAnswer, useAny, snap, sendZoom, goHome,
    offerUrl: () => S.offerUrl, answerCode: () => S.answerCode };
  init();
})();
