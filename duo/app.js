'use strict';
/* Phone <-> phone camera: one phone is the CAMERA, the other the CONTROLLER (live view, snapshots, zoom).
 * Pairing = two QR codes (see pairing.js); after that everything runs phone-to-phone over WebRTC on the LAN.
 *
 * Data channel "ctl" (JSON text + binary photo chunks):
 *   controller -> camera: hello | snap {id, q:'max'|'fast'} | set {zoom|torch|facing} | ping {ts}
 *   camera -> controller: caps {zoom:{min,max,step,value}|null, torch, flip, facing, w, h} | state {zoom,torch,facing}
 *                         photo {id,w,h,size,mime,chunks} + <chunks> binary messages | error {msg} | pong {ts}
 */
(() => {
  const $ = (s) => document.querySelector(s);
  const P = window.DuoPairing;
  const SCREENS = ['home', 'ctrlPair', 'camPair', 'ctrlLive', 'camLive'];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);

  const S = {
    screen: 'home', role: null,
    pc: null, dc: null,                       // the peer connection / data channel of the current pairing
    stream: null, track: null, canFlip: false, facing: 'environment',   // camera role
    scanner: null, scanStream: null, offerUrl: '', answerCode: '',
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

  // ================================================================== CONTROLLER
  async function startController() {
    closeLink(); stopScanOverlay(); S.role = 'controller'; S.offerUrl = ''; show('ctrlPair');
    status('#ctrlStatus', 'Preparing the code…');
    try {
      const o = await P.createOffer();
      S.pc = o.pc; S.dc = o.dc;
      S.offerUrl = `${location.origin}${location.pathname}#${o.code}`;
      P.drawQR($('#offerQR'), S.offerUrl, Math.min(innerWidth - 64, 380));
      wireController(o.pc, o.dc);
      status('#ctrlStatus', 'Waiting for the camera phone…');
    } catch (e) { status('#ctrlStatus', 'Could not create the code: ' + e.message, true); }
  }

  function wireController(pc, dc) {
    dc.binaryType = 'arraybuffer';
    pc.ontrack = (e) => { $('#remoteVideo').srcObject = e.streams[0] || new MediaStream([e.track]); };
    dc.onopen = () => {
      stopScanOverlay(); show('ctrlLive'); setChip('live', 'ok');
      S.lastPong = Date.now(); S.pingT = setInterval(ctrlPing, 2000);
      send({ t: 'hello' }); toast('Connected');
    };
    dc.onmessage = (ev) => onCtrlMessage(ev.data);
    dc.onclose = () => { if (S.pc === pc) ctrlLost('The camera phone disconnected'); };
    let dropT;
    pc.onconnectionstatechange = () => {
      const st = pc.connectionState;
      if (st === 'failed' || st === 'closed') ctrlLost('Connection lost');
      else if (st === 'disconnected') { setChip('reconnecting…', 'bad'); clearTimeout(dropT); dropT = setTimeout(() => pc.connectionState === 'disconnected' && ctrlLost('Connection lost'), 8000); }
      else if (st === 'connected') setChip('live', 'ok');
    };
  }

  function ctrlLost(msg) {
    if (S.role !== 'controller' || !S.pc) return;
    toast(msg + ' — pair again', true);
    startController();
  }
  function ctrlPing() {
    send({ t: 'ping', ts: Date.now() });
    const idle = Date.now() - S.lastPong;
    if (idle > 15000) ctrlLost('The camera phone stopped answering');
    else if (idle > 6000) setChip('weak connection', 'bad');
  }
  function setChip(text, cls) { const c = $('#liveChip'); c.textContent = (cls === 'ok' ? '● ' : '') + text; c.className = 'chip ' + (cls || ''); }

  async function useAnswer(text) {
    const parsed = P.parse(text);
    if (!parsed) return toast('That is not a pairing code', true);
    if (parsed.kind !== 'a') return toast('That is the remote’s own code: show it to the camera phone instead', true);
    if (S.role !== 'controller' || !S.pc || S.pc.signalingState !== 'have-local-offer') return toast('This code belongs to an older pairing: start again', true);
    stopScanOverlay(); status('#ctrlStatus', 'Connecting…');
    try { await P.acceptAnswer(S.pc, text); } catch (e) { return status('#ctrlStatus', 'Could not use that code: ' + e.message, true); }
    const pc = S.pc;
    setTimeout(() => { if (S.pc === pc && S.screen === 'ctrlPair') status('#ctrlStatus', 'Not connected yet. Are both phones on the same Wi-Fi/hotspot (and is "client isolation" off)? You can start over with Back.', true); }, 12000);
  }

  async function startScanAnswer() {
    $('#scanMsg').textContent = 'Point at the QR code on the camera phone';
    $('#scanOverlay').hidden = false;
    try {
      S.scanStream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } } });
      const v = $('#scanVideo'); v.srcObject = S.scanStream; await v.play().catch(() => {});
      S.scanner = await P.startScanner(v, (text) => { if (P.parse(text)) useAnswer(text); else $('#scanMsg').textContent = 'That is not a pairing code — keep looking for the camera phone’s code'; });
    } catch (e) {
      stopScanOverlay(); toast('Cannot use the camera to scan (' + (e.name || e.message) + '). Paste the code instead.', true);
      $('#ctrlPair details').open = true;
    }
  }

  // ---- controller: messages from the camera phone
  function onCtrlMessage(data) {
    if (typeof data !== 'string') return onPhotoChunk(data);
    let m; try { m = JSON.parse(data); } catch (e) { return; }
    switch (m.t) {
      case 'caps': S.caps = m; S.facing = m.facing || S.facing; buildControls(); break;
      case 'state': Object.assign(S.state, m); syncControls(); break;
      case 'photo': S.incoming = { meta: m, parts: [], got: 0 }; break;
      case 'error': toast('Camera phone: ' + m.msg, true); endSnap(); break;
      case 'pong': S.lastPong = Date.now(); S.rtt = Date.now() - m.ts; setChip(`live · ${S.rtt} ms`, 'ok'); break;
      default: break;
    }
  }

  function buildControls() {
    const c = S.caps, z = $('#zoom');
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
    view.addEventListener('pointerdown', (e) => { if (e.target.closest('button')) return; pts.set(e.pointerId, { x: e.clientX, y: e.clientY }); if (pts.size === 2) { d0 = dist(); z0 = S.state.zoom || (S.caps.zoom && S.caps.zoom.min) || 1; } });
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

  async function startCamera(offerText) {
    closeLink(); stopScanOverlay(); S.role = 'camera'; S.answerCode = ''; show('camPair'); camPairUI('scan');
    status('#camStatus', 'Starting the camera…');
    try { await ensureCamera(); }
    catch (e) { status('#camStatus', 'Cannot use the camera: ' + (e.name === 'NotAllowedError' ? 'permission denied. Allow the camera for this page and try again.' : e.message), true); return; }
    if (offerText) return useOffer(offerText);
    await startCamScanner();
    status('#camStatus', 'Waiting for the remote phone’s code…');
  }
  function camPairUI(mode) { $('#camScan').hidden = mode !== 'scan'; $('#camAnswer').hidden = mode !== 'answer'; }

  async function startCamScanner() {
    stopScanner();
    try { S.scanner = await P.startScanner($('#camPreview'), (text) => { if (P.parse(text)) useOffer(text); }); }
    catch (e) { toast('Cannot scan here (' + e.message + '). Paste the code instead.', true); $('#camScan details').open = true; }
  }

  async function useOffer(text) {
    const parsed = P.parse(text);
    if (!parsed) return toast('That is not a pairing code', true);
    if (parsed.kind !== 'o') return toast('That is a camera-phone code: show it to the remote instead', true);
    if (S.role !== 'camera') S.role = 'camera';
    if (S.pc) return;                                   // already answering one
    stopScanner(); status('#camStatus', 'Connecting…');
    try {
      if (!S.track || S.track.readyState !== 'live') await ensureCamera();
      const a = await P.createAnswer(text, S.track, (dc) => wireCamera(dc));
      S.pc = a.pc; S.answerCode = a.code; wireCamPc(a.pc);
      P.drawQR($('#answerQR'), a.code, Math.min(innerWidth - 64, 380));
      camPairUI('answer'); status('#camStatus', 'Waiting for the remote phone to scan this…');
      const pc = a.pc;
      setTimeout(() => { if (S.pc === pc && S.screen === 'camPair') status('#camStatus', 'Not connected yet. Same Wi-Fi/hotspot? If the remote cannot scan this, press Copy code and paste it there.', true); }, 25000);
    } catch (e) {
      status('#camStatus', 'Could not use that code: ' + e.message, true);
      if (S.pc) { try { S.pc.close(); } catch (x) { /* ignore */ } S.pc = null; }
      camPairUI('scan'); startCamScanner();
    }
  }

  function wireCamPc(pc) {
    let dropT;
    pc.onconnectionstatechange = () => {
      const st = pc.connectionState;
      if (st === 'failed' || st === 'closed') camLost('Connection lost');
      else if (st === 'disconnected') { clearTimeout(dropT); dropT = setTimeout(() => pc.connectionState === 'disconnected' && camLost('Connection lost'), 8000); }
    };
  }

  function wireCamera(dc) {
    S.dc = dc; dc.binaryType = 'arraybuffer'; dc.bufferedAmountLowThreshold = 256 * 1024;
    dc.onopen = () => { show('camLive'); status('#camStatus', ''); setLiveStatus('● Streaming to the remote phone'); toast('Connected'); };
    dc.onmessage = (ev) => onCamMessage(ev.data);
    dc.onclose = () => camLost('The remote phone disconnected');
    if (dc.readyState === 'open') dc.onopen();
  }
  function setLiveStatus(t) { $('#camLiveStatus').innerHTML = ''; const d = document.createElement('span'); d.className = 'dot-ok'; d.textContent = '● '; $('#camLiveStatus').append(d, t.replace(/^● /, '')); }

  function camLost(msg) {
    if (S.role !== 'camera' || !S.pc) return;
    closeLink(); S.answerCode = ''; $('#dim').hidden = true;
    toast(msg + ' — waiting for a new pairing', true);
    show('camPair'); camPairUI('scan'); status('#camStatus', 'Waiting for the remote phone’s code…'); startCamScanner();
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
  function sendCaps() {
    const c = trackCaps(), st = S.track.getSettings();
    send({ t: 'caps', zoom: c.zoom ? { min: c.zoom.min, max: c.zoom.max, step: c.zoom.step || 0.1, value: st.zoom || c.zoom.min } : null,
      torch: !!c.torch, flip: S.canFlip, facing: S.facing, w: st.width, h: st.height, photo: 'ImageCapture' in window });
  }
  function sendState() { const st = S.track.getSettings(); send({ t: 'state', zoom: st.zoom, torch: !!st.torch, facing: S.facing }); }

  async function doSet(m) {
    if (m.facing && m.facing !== S.facing) {
      await ensureCamera(m.facing);
      const sender = S.pc.getSenders().find((s) => s.track && s.track.kind === 'video') || S.pc.getSenders()[0];
      await sender.replaceTrack(S.track); sendCaps(); return;
    }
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
  function fragmentCode() { const m = /^#?(WD1[oa]\.[A-Za-z0-9_-]+)/.exec(location.hash); return m && m[1]; }

  function init() {
    $('#ver').textContent = 'v' + (self.APP_VERSION || '?') + (self.APP_BUILD && self.APP_BUILD !== 'dev' ? '+' + self.APP_BUILD : '');
    document.querySelectorAll('[data-go]').forEach((b) => (b.onclick = goHome));
    $('#btnController').onclick = startController;
    $('#btnCamera').onclick = () => startCamera();
    $('#btnPhotos').onclick = () => ($('#gallery').hidden = false);
    $('#btnGallery').onclick = () => ($('#gallery').hidden = false);
    $('#btnGalleryClose').onclick = () => ($('#gallery').hidden = true);
    $('#btnClearAll').onclick = async () => { if (S.photos.length && confirm(`Delete all ${S.photos.length} photos from this phone?`)) for (const p of [...S.photos]) await deletePhoto(p); };
    $('#lbClose').onclick = () => ($('#lightbox').hidden = true);
    $('#lbSave').onclick = () => lbPhoto && saveFile(lbPhoto);
    $('#lbShare').onclick = () => lbPhoto && shareFile(lbPhoto);
    $('#lbDelete').onclick = async () => { if (lbPhoto && confirm('Delete this photo?')) { await deletePhoto(lbPhoto); $('#lightbox').hidden = true; } };

    $('#btnScanAnswer').onclick = startScanAnswer;
    $('#btnScanCancel').onclick = stopScanOverlay;
    $('#btnUseAnswer').onclick = () => useAnswer($('#answerPaste').value);
    $('#btnUseOffer').onclick = () => useOffer($('#offerPaste').value);
    $('#btnCopyOffer').onclick = () => navigator.clipboard.writeText(S.offerUrl).then(() => toast('Link copied'), () => toast('Could not copy', true));
    $('#btnShareOffer').onclick = () => (navigator.share ? navigator.share({ url: S.offerUrl, title: 'Pair with my phone' }).catch(() => {}) : navigator.clipboard.writeText(S.offerUrl).then(() => toast('Link copied')));
    $('#btnCopyAnswer').onclick = () => navigator.clipboard.writeText(S.answerCode).then(() => toast('Code copied'), () => toast('Could not copy', true));

    $('#btnSnap').onclick = snap;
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

    // opened from the controller's QR code with the offer in the link: become the camera right away
    // (also when the page is already open and only the #fragment changes, e.g. a link opened in the same tab / installed app)
    const fromFragment = () => {
      const code = fragmentCode(); if (!code) return;
      history.replaceState(null, '', location.pathname + location.search);
      if (code.startsWith('WD1o.')) startCamera(code);
      else toast('That is the camera phone’s code. On the remote press “Scan the camera phone’s code” instead of opening it.', true);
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

  window.Duo = { S, P, show, startController, startCamera, useAnswer, useOffer, snap, sendZoom, goHome,
    offerUrl: () => S.offerUrl, answerCode: () => S.answerCode };
  init();
})();
