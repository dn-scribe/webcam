'use strict';
/* IP Webcam PWA — camera, controls, snapshots, recording, and the WebSocket link to the Python hub.
   Protocol: see docs/SPEC.md */
(() => {
const PROTO = 1;
const $ = (s) => document.querySelector(s);
const video = $('#video');

// ---------- settings ----------
const DEFAULTS = {
  photoRes: 'max', aspect: 'native', facing: 'environment', deviceId: '', res: '1280x720', fps: 30, audio: false, bitrate: 'medium', codec: 'auto',
  streamOn: false, streamFps: 10, streamWidth: 640, streamQuality: 0.6, snapQuality: 0.92,
  adv: {}, ui: {},
  hub: { host: '', port: 8765, token: '', tls: location.protocol !== 'http:', auto: true, name: 'cam-' + Math.random().toString(36).slice(2, 6), range: '', hubName: '' },
};
const CAMERA_KEYS = ['facing', 'deviceId', 'res', 'fps', 'audio', 'aspect'];
const STREAM_KEYS = ['streamFps', 'streamWidth', 'streamQuality', 'snapQuality'];
const REC_KEYS = ['bitrate', 'codec', 'photoRes'];
let S = load();
function load() {
  try { const j = JSON.parse(localStorage.getItem('webcam.settings') || '{}');
    return { ...DEFAULTS, ...j, adv: { ...(j.adv || {}) }, ui: { ...(j.ui || {}) }, hub: { ...DEFAULTS.hub, ...(j.hub || {}) } };
  } catch { return structuredClone(DEFAULTS); }
}
function save() { try { localStorage.setItem('webcam.settings', JSON.stringify(S)); } catch {} }

// ---------- ui helpers ----------
let toastTimer;
function toast(msg, ms = 3000) {
  const t = $('#toast'); t.textContent = msg; t.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => (t.hidden = true), ms);
}
const stamp = () => new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
function download(blob, name) {
  const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 30000);
}

// ---------- camera ----------
let recDiag = null, stream = null, track = null, caps = {}, devices = [];

// Ask for the resolution strictly first (Android treats "ideal" as a hint and often hands back 640x480), in both
// orientations, and only then fall back to the soft request.
async function openStream(w, h) {
  const base = { frameRate: { ideal: Number(S.fps) } }, ratio = ASPECTS[S.aspect];
  if (S.deviceId) base.deviceId = { exact: S.deviceId }; else base.facingMode = { ideal: S.facing };
  const mk = (W, H, strict) => ({ ...base, width: strict ? { exact: W } : { ideal: W }, height: strict ? { exact: H } : { ideal: H }, ...(!strict && ratio ? { aspectRatio: { ideal: W > H ? ratio : 1 / ratio } } : {}) });
  const attempts = S.res === 'max' ? [[w, h, false]] : [[w, h, true], [h, w, true], [w, h, false]];
  let last;
  for (const [W, H, strict] of attempts) {
    try { return await navigator.mediaDevices.getUserMedia({ video: mk(W, H, strict), audio: !!S.audio }); }
    catch (e) { last = e; if (!['OverconstrainedError', 'ConstraintNotSatisfiedError'].includes(e.name)) throw e; }
  }
  throw last;
}
async function startCamera() {
  stopCamera();
  let [w, h] = S.res === 'max' ? [4096, 2160] : S.res.split('x').map(Number);
  if (ASPECTS[S.aspect]) { const long = Math.max(w, h); w = long; h = Math.round(long / ASPECTS[S.aspect] / 2) * 2; }   // resolution = long edge, aspect decides the rest
  try {
    stream = await openStream(w, h);
  } catch (e) {
    if (S.audio) { S.audio = false; toast('Microphone unavailable, continuing without'); return startCamera(); }
    toast('Camera error: ' + e.name); throw e;
  }
  track = stream.getVideoTracks()[0];
  video.srcObject = stream;
  await video.play().catch(() => {});
  if (video.videoWidth === 0) await new Promise((r) => video.addEventListener('loadedmetadata', r, { once: true }));
  caps = track.getCapabilities ? track.getCapabilities() : {};
  devices = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
  for (const [k, val] of Object.entries(S.adv)) await applyAdv(k, val, true);
  buildUI();
  updateCamInfo();
  warnLowRes(w, h);
  requestWake();
  sendState();
}
function warnLowRes(w, h) {
  const st = track.getSettings(), got = Math.max(st.width || 0, st.height || 0), want = Math.max(w, h);
  if (S.res !== 'max' && got && got < want * 0.85) toast(`Camera delivers ${st.width}×${st.height}, below the ${S.res} requested`, 6000);
}
function stopCamera() {
  if (stream) stream.getTracks().forEach((t) => t.stop());
  stream = track = null;
}
// ---------- aspect ratio: preview, photos, clips and the live stream all share ONE output frame (WYSIWYG) ----------
const ASPECTS = { '16:9': 16 / 9, '4:3': 4 / 3, '3:2': 3 / 2, '1:1': 1, '21:9': 21 / 9 };
const srcAR = () => (video.videoWidth ? video.videoWidth / video.videoHeight : 16 / 9);
// target ratio for a source of the given orientation (portrait sources get the portrait version of the ratio)
function arFor(w, h) { const r = ASPECTS[S.aspect]; const portrait = h > w; if (r) return portrait ? 1 / r : r; const v = srcAR(); return (v < 1) === portrait ? v : 1 / v; }
const outAR = () => arFor(video.videoWidth || 16, video.videoHeight || 9);
function cropRect(w, h, ar) {      // largest centred rectangle of aspect `ar` inside w×h
  const cur = w / h;
  if (Math.abs(cur - ar) / ar < 0.01) return { sx: 0, sy: 0, sw: w, sh: h };
  if (cur > ar) { const sw = Math.round(h * ar); return { sx: Math.round((w - sw) / 2), sy: 0, sw, sh: h }; }
  const sh = Math.round(w / ar); return { sx: 0, sy: Math.round((h - sh) / 2), sw: w, sh };
}
const needsCrop = () => { const r = cropRect(video.videoWidth || 1, video.videoHeight || 1, outAR()); return r.sw !== video.videoWidth || r.sh !== video.videoHeight; };
function layoutFrame() {          // the preview box has exactly the output aspect: what you see is what you get
  const view = $('.view'), fr = $('#frame'), vw = view.clientWidth, vh = view.clientHeight, ar = outAR(); if (!vw || !vh) return;
  let w = vw, h = w / ar; if (h > vh) { h = vh; w = h * ar; }
  fr.style.width = Math.round(w) + 'px'; fr.style.height = Math.round(h) + 'px';
  video.style.objectFit = needsCrop() ? 'cover' : 'contain';
}
function updateCamInfo() {
  const st = track ? track.getSettings() : {}, vw = video.videoWidth || st.width;
  if (!vw) { $('#camInfo').textContent = ''; return; }
  const vh = video.videoHeight || st.height, r = cropRect(vw, vh, outAR());
  $('#camInfo').textContent = `${r.sw}×${r.sh}${r.sw !== vw || r.sh !== vh ? ` (cam ${vw}×${vh})` : ''} @${Math.round(st.frameRate || 0)}`;
  layoutFrame();
}
async function applyAdv(key, value, quiet) {
  if (!track) return;
  try { await track.applyConstraints({ advanced: [{ [key]: value }] }); S.adv[key] = value; }
  catch (e) { if (!quiet) toast(`${key}: not supported`); }
}

// Apply a partial settings object (from UI or hub). Returns error string or null.
async function applySettings(p) {
  let restart = false;
  if (p.width && p.height) p = { ...p, res: `${p.width}x${p.height}` };
  const cam = CAMERA_KEYS.filter((k) => k in p && p[k] !== S[k]);
  if (cam.length) {
    if (recorder) return 'cannot change camera while recording';
    if ('facing' in p && !('deviceId' in p)) S.deviceId = '';
    cam.forEach((k) => (S[k] = p[k])); restart = true;
  }
  for (const k of STREAM_KEYS) if (k in p) S[k] = Number(p[k]);
  for (const k of REC_KEYS) if (k in p) S[k] = String(p[k]);
  if ('streamOn' in p) S.streamOn = !!p.streamOn;
  if (restart) await startCamera();
  for (const [k, v] of Object.entries(p)) {
    if (CAMERA_KEYS.includes(k) || STREAM_KEYS.includes(k) || REC_KEYS.includes(k) || ['width', 'height', 'streamOn', 'res'].includes(k)) continue;
    if (k in caps) await applyAdv(k, v);
  }
  save(); syncUI(); updateCamInfo(); streamLoop(); sendState();
  if (!restart && track) buildUI();   // keep the two copies of each control in sync
  return null;
}

// ---------- dynamic device controls ----------
const ADV_KEYS = ['zoom', 'torch', 'exposureMode', 'exposureCompensation', 'exposureTime', 'focusMode',
  'focusDistance', 'whiteBalanceMode', 'colorTemperature', 'iso', 'brightness', 'contrast', 'saturation', 'sharpness'];
const QUICK_KEYS = ['zoom', 'torch', 'exposureCompensation', 'focusDistance'];
function mkControl(k) {
  const c = caps[k]; if (c === undefined) return null;
  const cur = (track.getSettings() || {})[k];
  const lab = document.createElement('label'); let inp;
  if (typeof c === 'boolean' || (Array.isArray(c) && c.every((x) => typeof x === 'boolean'))) {
    lab.className = 'row'; inp = Object.assign(document.createElement('input'), { type: 'checkbox', checked: !!(S.adv[k] ?? cur) });
    inp.onchange = () => applySettings({ [k]: inp.checked });
    lab.append(inp, k);
  } else if (Array.isArray(c)) {
    inp = document.createElement('select'); c.forEach((o) => inp.add(new Option(o, o))); inp.value = S.adv[k] ?? cur ?? c[0];
    inp.onchange = () => applySettings({ [k]: inp.value }); lab.append(k, inp);
  } else if (typeof c === 'object' && 'min' in c) {
    inp = Object.assign(document.createElement('input'), { type: 'range', min: c.min, max: c.max, step: c.step || (c.max - c.min) / 100 });
    inp.value = S.adv[k] ?? cur ?? c.min;
    const val = Object.assign(document.createElement('span'), { className: 'val', textContent: ' ' + Number(inp.value).toFixed(2) });
    inp.oninput = () => (val.textContent = ' ' + Number(inp.value).toFixed(2));
    inp.onchange = () => applySettings({ [k]: Number(inp.value) });
    lab.append(k, val, inp);
  } else return null;
  return lab;
}
function buildUI() {
  const dev = $('#selDevice'); dev.innerHTML = '';
  devices.forEach((d, i) => dev.add(new Option(d.label || `Camera ${i + 1}`, d.deviceId)));
  const curDev = track && track.getSettings().deviceId; if (curDev) dev.value = curDev;
  const box = $('#advControls'), quick = $('#quickBody'); box.innerHTML = ''; quick.innerHTML = '';
  let n = 0;
  if (track) for (const k of ADV_KEYS) {
    const el = mkControl(k); if (!el) continue;
    box.append(el); n++;
    if (QUICK_KEYS.includes(k)) quick.append(mkControl(k));
  }
  if (!n) box.innerHTML = '<p class="hint">This camera/browser exposes no extra controls.</p>';
  $('#quick').hidden = !quick.children.length; placeAll();
}
// ---------- movable controls ----------
const clamp = (v, lo, hi) => Math.min(Math.max(v, lo), hi);
const WIDGETS = { bar: { el: '#actions', def: { x: 0.5, y: 0.97, vert: false } }, quick: { el: '#quick', def: { x: 0.02, y: 0.45, vert: false } } };
const isFree = () => S.ui.layout === 'free';
function place(name) {
  const w = WIDGETS[name], el = $(w.el);
  if (!isFree()) { el.style.left = el.style.top = ''; el.classList.remove('vert'); return; }   // docked: CSS grid positions it
  const host = el.offsetParent; if (!host || el.hidden) return;
  const p = { ...w.def, ...(S.ui[name] || {}) };
  el.classList.toggle('vert', !!p.vert);
  const W = Math.max(0, host.clientWidth - el.offsetWidth), H = Math.max(0, host.clientHeight - el.offsetHeight);
  el.style.left = clamp(p.x * W, 0, W) + 'px'; el.style.top = clamp(p.y * H, 0, H) + 'px';
}
function placeAll() { Object.keys(WIDGETS).forEach(place); }
function initWidgets() {
  for (const [name, w] of Object.entries(WIDGETS)) {
    const el = $(w.el), grip = el.querySelector('.grip'), rot = el.querySelector('.rot');
    grip.onpointerdown = (e) => {
      e.preventDefault(); grip.setPointerCapture(e.pointerId);
      const host = el.offsetParent, hr = host.getBoundingClientRect(), r = el.getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top;
      const W = host.clientWidth - el.offsetWidth, H = host.clientHeight - el.offsetHeight;
      const move = (m) => { el.style.left = clamp(m.clientX - hr.left - dx, 0, W) + 'px'; el.style.top = clamp(m.clientY - hr.top - dy, 0, H) + 'px'; };
      const up = () => {
        grip.removeEventListener('pointermove', move); grip.removeEventListener('pointerup', up);
        S.ui[name] = { ...(S.ui[name] || w.def), x: W > 0 ? parseFloat(el.style.left) / W : 0, y: H > 0 ? parseFloat(el.style.top) / H : 0 }; save();
      };
      grip.addEventListener('pointermove', move); grip.addEventListener('pointerup', up);
    };
    rot.onclick = () => { S.ui[name] = { ...w.def, ...(S.ui[name] || {}), vert: !(S.ui[name] || w.def).vert }; save(); place(name); };
  }
  addEventListener('resize', placeAll);
  $('#btnFull').onclick = toggleFull;
  $('#btnResetLayout').onclick = () => { S.ui = { layout: S.ui.layout }; save(); placeAll(); toast('Floating layout reset'); };
  $('#selLayout').onchange = (e) => setLayout(e.target.value);
  setLayout(isFree() ? 'free' : 'docked');
  initPinchZoom(); initSheet();
  new ResizeObserver(layoutFrame).observe($('.view')); video.addEventListener('loadedmetadata', updateCamInfo); video.addEventListener('resize', updateCamInfo);
}
// Docked (default): the video takes all the space left and the controls sit around it. Floating: controls drag over the video.
function setLayout(mode) {
  S.ui.layout = mode; save();
  const free = mode === 'free', stage = $('.stage');
  stage.classList.toggle('free', free);
  (free ? $('.view') : stage).append($('#quick'), $('#actions'));
  $('#selLayout').value = mode; placeAll();
}
function toggleFull() {
  if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
  else document.documentElement.requestFullscreen?.().catch(() => toast('Full screen not available here'));
}
// pinch on the video = zoom (when the camera exposes zoom)
function initPinchZoom() {
  const view = $('.view'), pts = new Map(); let start = null, busy = false;
  const dist = () => { const [a, b] = [...pts.values()]; return Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY); };
  view.addEventListener('pointerdown', (e) => {
    if (e.target.closest('.widget, button')) return;
    pts.set(e.pointerId, e);
    if (pts.size === 2 && caps.zoom) start = { d: dist(), z: S.adv.zoom ?? (track && track.getSettings().zoom) ?? caps.zoom.min };
  });
  view.addEventListener('pointermove', (e) => {
    if (!pts.has(e.pointerId)) return; pts.set(e.pointerId, e);
    if (pts.size !== 2 || !start || busy) return;
    busy = true; applyAdv('zoom', clamp(start.z * dist() / start.d, caps.zoom.min, caps.zoom.max), true).finally(() => (busy = false));
  });
  const end = (e) => { pts.delete(e.pointerId); if (pts.size < 2 && start) { start = null; save(); buildUI(); sendState(); } };
  view.addEventListener('pointerup', end); view.addEventListener('pointercancel', end);
}
// settings sheet (everything that is not an immediate control)
let sheetAuto = false;
function openSheet(auto) { $('#sheet').hidden = false; sheetAuto = !!auto; }
function initSheet() {
  $('#btnSheet').onclick = () => openSheet(false);
  $('#btnSheetClose').onclick = () => ($('#sheet').hidden = true);
  addEventListener('keydown', (e) => { if (e.key === 'Escape' && !$('#preview').open) $('#sheet').hidden = true; });
}
function syncUI() {
  $('#selAspect').value = S.aspect;
  $('#selRes').value = S.res; $('#selFps').value = String(S.fps); $('#selBitrate').value = S.bitrate; $('#selPhoto').value = S.photoRes; $('#selCodec').value = S.codec; $('#chkAudio').checked = S.audio;
  $('#chkStream').checked = S.streamOn; $('#stFps').value = S.streamFps; $('#stWidth').value = S.streamWidth;
  $('#stQual').value = S.streamQuality; $('#snQual').value = S.snapQuality;
}

// ---------- frames / snapshots ----------
const scratch = document.createElement('canvas');
function grab(maxW, quality) {     // centre-cropped to the output aspect, optionally scaled down to maxW
  const vw = video.videoWidth, vh = video.videoHeight;
  if (!vw) return Promise.reject(new Error('no video'));
  const { sx, sy, sw, sh } = cropRect(vw, vh, outAR()), sc = maxW && sw > maxW ? maxW / sw : 1;
  scratch.width = Math.round(sw * sc); scratch.height = Math.round(sh * sc);
  scratch.getContext('2d').drawImage(video, sx, sy, sw, sh, 0, 0, scratch.width, scratch.height);
  return new Promise((res, rej) => scratch.toBlob((b) => (b ? res({ blob: b, w: scratch.width, h: scratch.height }) : rej(new Error('encode failed'))), 'image/jpeg', quality));
}
// crop a still (e.g. the 4:3 full-sensor photo) to the same frame the preview shows
async function framePhoto(blob) {
  const bmp = await createImageBitmap(blob), r = cropRect(bmp.width, bmp.height, arFor(bmp.width, bmp.height));
  if (r.sw === bmp.width && r.sh === bmp.height) { const o = { blob, w: bmp.width, h: bmp.height }; bmp.close(); return o; }
  const c = document.createElement('canvas'); c.width = r.sw; c.height = r.sh;
  c.getContext('2d').drawImage(bmp, r.sx, r.sy, r.sw, r.sh, 0, 0, r.sw, r.sh); bmp.close();
  const out = await new Promise((res) => c.toBlob(res, 'image/jpeg', Math.max(S.snapQuality, 0.9)));
  return { blob: out, w: r.sw, h: r.sh };
}
let snaps = [], snapSeq = 0;   // persisted photos, newest first
// Full-sensor photo through ImageCapture.takePhoto() (e.g. 12 MP), not a crop of the video frame (often <= 1080p).
// S.photoRes: 'max' | 'video' | '<N>mp'. Falls back to the video frame when unsupported.
async function takeStill() {
  if (S.photoRes === 'video' || !track || !('ImageCapture' in window)) return null;
  try {
    const ic = new ImageCapture(track), pc = await ic.getPhotoCapabilities(), opt = {};
    if (pc.imageWidth && pc.imageHeight) {
      const mp = /^(\d+(?:\.\d+)?)mp$/.exec(S.photoRes || ''), maxW = pc.imageWidth.max, maxH = pc.imageHeight.max;
      const k = mp ? Math.min(1, Math.sqrt((+mp[1] * 1e6) / (maxW * maxH))) : 1;
      const snapTo = (v, r) => Math.min(r.max, Math.max(r.min, r.step > 1 ? Math.round(v / r.step) * r.step : Math.round(v)));
      opt.imageWidth = snapTo(maxW * k, pc.imageWidth); opt.imageHeight = snapTo(maxH * k, pc.imageHeight);
    }
    return await framePhoto(await ic.takePhoto(opt));
  } catch (e) { console.warn('takePhoto failed, using video frame', e); return null; }
}
async function snap(quality, id) {
  const { blob, w, h } = (await takeStill()) || (await grab(0, quality ?? S.snapQuality));
  const ts = Date.now(), item = { id: ts * 100 + (snapSeq++ % 100), kind: 'photo', name: `snap-${stamp()}-${String(ts % 1000).padStart(3, '0')}.jpg`, type: 'image/jpeg', size: blob.size, ts, w, h, blob };
  snaps.unshift(item); idb.put('snaps', item).catch(() => {}); renderLib(); storageInfo(); flash();
  if (id != null && wsOpen()) {
    sendJSON({ t: 'snap_meta', id, w, h, size: blob.size, mime: 'image/jpeg' });
    const head = new Uint8Array(5); head[0] = 2; new DataView(head.buffer).setUint32(1, id);
    ws.send(new Blob([head, blob]));
  }
  return { blob, name: item.name };
}
function flash() { video.style.opacity = 0.3; setTimeout(() => (video.style.opacity = 1), 90); }

// ---------- streaming ----------
let streamTimer, inflight = false;
function streamLoop() {
  clearTimeout(streamTimer);
  if (!S.streamOn || !wsOpen()) return;
  const period = 1000 / Math.max(1, S.streamFps);
  if (!inflight && ws.bufferedAmount < 512 * 1024 && video.readyState >= 2) {
    inflight = true;
    grab(S.streamWidth, S.streamQuality)
      .then(({ blob }) => { if (wsOpen()) ws.send(new Blob([new Uint8Array([1]), blob])); })
      .catch(() => {}).finally(() => (inflight = false));
  }
  streamTimer = setTimeout(streamLoop, period);
}

// ---------- recording (chunks persisted to IndexedDB, not RAM) ----------
const BITRATES = { low: 1e6, medium: 2.5e6, high: 5e6, max: 10e6 };
let recorder = null, recSize = 0, recStart = 0, recTick, lastRec = null, recId = 0, recWrites = [], recMem = [];
let recs = [];   // finished recordings' metadata, newest first

const idb = (() => {
  let dbp;
  const open = () => dbp || (dbp = new Promise((res, rej) => {
    const r = indexedDB.open('webcam', 2);
    r.onupgradeneeded = () => { const db = r.result, has = (n) => db.objectStoreNames.contains(n);
      if (!has('chunks')) db.createObjectStore('chunks', { keyPath: ['rec', 'idx'] });
      if (!has('recs')) db.createObjectStore('recs', { keyPath: 'id' });
      if (!has('snaps')) db.createObjectStore('snaps', { keyPath: 'id' }); };
    r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error);
  }));
  const run = async (store, mode, fn) => { const db = await open(); return new Promise((res, rej) => {
    const tx = db.transaction(store, mode), st = tx.objectStore(store), out = fn(st);
    tx.oncomplete = () => res(out && 'result' in out ? out.result : undefined); tx.onerror = () => rej(tx.error); }); };
  return {
    put: (store, v) => run(store, 'readwrite', (st) => st.put(v)),
    all: (store) => run(store, 'readonly', (st) => st.getAll()),
    chunks: (rec) => run('chunks', 'readonly', (st) => st.getAll(IDBKeyRange.bound([rec, 0], [rec, Infinity]))),
    delSnap: (id) => run('snaps', 'readwrite', (st) => st.delete(id)),
    del: async (rec) => { await run('chunks', 'readwrite', (st) => st.delete(IDBKeyRange.bound([rec, 0], [rec, Infinity]))); await run('recs', 'readwrite', (st) => st.delete(rec)); },
  };
})();
async function recBlob(meta) {
  const parts = (await idb.chunks(meta.id)).map((c) => c.blob);
  return new Blob(parts, { type: meta.type });
}
function pickMime() {
  const h264 = ['video/mp4;codecs=avc1', 'video/mp4'], vp9 = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
  const order = S.codec === 'vp9' ? [...vp9, ...h264] : S.codec === 'h264' ? [...h264, ...vp9] : [...h264, ...vp9];
  return order.find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
}
let cropStop = null;
function croppedStream() {        // canvas pipeline so clips match the cropped preview exactly
  const vw = video.videoWidth, vh = video.videoHeight, r = cropRect(vw, vh, outAR());
  const c = document.createElement('canvas'); c.width = r.sw & ~1; c.height = r.sh & ~1;
  const g = c.getContext('2d'); let on = true;
  const draw = () => { if (!on) return; g.drawImage(video, r.sx, r.sy, r.sw, r.sh, 0, 0, c.width, c.height); if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(draw); else setTimeout(draw, 1000 / (Number(S.fps) || 30)); };
  draw();
  const out = c.captureStream(Number(S.fps) || 30); stream.getAudioTracks().forEach((t) => out.addTrack(t));
  cropStop = () => { on = false; }; return out;
}
function startRec() {
  if (recorder || !stream) return 'not ready';
  if (!window.MediaRecorder) return 'MediaRecorder unsupported';
  const mime = pickMime();
  recSize = 0; recWrites = []; recMem = []; recId = Math.floor(Date.now() / 1000);
  const id = recId; let idx = 0;
  recorder = new MediaRecorder(needsCrop() ? croppedStream() : stream, { ...(mime && { mimeType: mime }), videoBitsPerSecond: BITRATES[S.bitrate] || BITRATES.medium, audioBitsPerSecond: 96000 });
  recDiag = { mime: recorder.mimeType || mime, req: mime, tracks: stream.getTracks().map((t) => `${t.kind}:${t.readyState}${t.muted ? ':muted' : ''}`), events: 0, err: null };
  recorder.onerror = (e) => { recDiag.err = String((e.error && (e.error.name + ': ' + e.error.message)) || e.type); reportRec(); };
  recorder.ondataavailable = (e) => {
    recDiag.events++;
    if (!e.data.size) return;
    recSize += e.data.size; const i = idx++;
    recWrites.push(idb.put('chunks', { rec: id, idx: i, blob: e.data }).catch(() => recMem.push({ rec: id, idx: i, blob: e.data })));
  };
  recorder.onstop = async () => {
    clearInterval(recTick); if (cropStop) { cropStop(); cropStop = null; }
    const type = recorder.mimeType || mime || 'video/webm', started = recStart;
    recorder = null; recUI();
    await Promise.all(recWrites);
    let thumb = null; try { thumb = (await grab(240, 0.6)).blob; } catch {}
    const meta = { id, kind: 'video', thumb, type, name: `rec-${stamp()}.${type.includes('mp4') ? 'mp4' : 'webm'}`, size: recSize, secs: (Date.now() - started) / 1000, ts: Date.now() };
    if (recMem.length) { meta.mem = new Blob(recMem.sort((a, b) => a.idx - b.idx).map((c) => c.blob), { type }); }  // IndexedDB failed: keep in RAM
    else await idb.put('recs', meta).catch(() => {});
    recs.unshift(meta); lastRec = meta; recUI(); renderLib(); reportRec(); toast(`Recorded ${(meta.size / 1e6).toFixed(1)} MB`); storageInfo();
  };
  recorder.start(1000); recStart = Date.now();
  recTick = setInterval(() => { recUI(); reportRec(); }, 1000);
  recUI(); reportRec();
  return null;
}
function stopRec() { if (recorder && recorder.state !== 'inactive') recorder.stop(); }
function recUI() {
  const on = !!recorder;
  $('#btnRec').classList.toggle('rec', on);
  $('#btnRec').innerHTML = on ? '⏹<small>Stop</small>' : '⏺<small>Record</small>';
  $('#recBadge').hidden = !on;
  const s = Math.floor((Date.now() - recStart) / 1000); $('#recTime').textContent = `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  $('#btnDl').disabled = !lastRec || on;
  ['selDevice', 'selRes', 'selAspect', 'selFps', 'chkAudio', 'btnFlip', 'selBitrate', 'selCodec'].forEach((i) => ($('#' + i).disabled = on));
}
function reportRec() { sendJSON({ t: 'rec_status', ...recStatus() }); }
const recStatus = () => ({ diag: recDiag, state: recorder ? 'recording' : 'idle', elapsed: recorder ? (Date.now() - recStart) / 1000 : 0, size: recSize, last: lastRec && { id: lastRec.id, size: lastRec.size, name: lastRec.name } });
const blobOf = (meta) => (meta.mem ? Promise.resolve(meta.mem) : recBlob(meta));
async function sendChunks(blob, kind, id) {   // binary: [kind][id u32][index u32][bytes]
  const CH = 256 * 1024; let idx = 0;
  for (let off = 0; off < blob.size; off += CH, idx++) {
    while (wsOpen() && ws.bufferedAmount > 2 * CH) await new Promise((r) => setTimeout(r, 20));
    if (!wsOpen()) throw new Error('disconnected');
    const head = new Uint8Array(9); head[0] = kind;
    const dv = new DataView(head.buffer); dv.setUint32(1, id); dv.setUint32(5, idx);
    ws.send(new Blob([head, blob.slice(off, off + CH)]));
  }
  return idx;
}
async function sendRecording(id) {
  const meta = recs.find((r) => r.id === id) || lastRec;
  if (!meta) throw new Error('no recording');
  const blob = await blobOf(meta), chunks = await sendChunks(blob, 3, meta.id);
  sendJSON({ t: 'rec_file_end', id: meta.id, size: blob.size, mime: meta.type, chunks, name: meta.name });
}

// ---------- library (videos + photos) ----------
const itemKey = (i) => `${i.kind}:${i.id}`;
const allItems = () => [...recs, ...snaps].sort((a, b) => b.ts - a.ts);
const blobOfItem = (i) => (i.kind === 'photo' ? Promise.resolve(i.blob) : blobOf(i));
let libFilter = 'all', selMode = false; const sel = new Set(), thumbUrls = new Map();
function thumbUrl(i) {
  const k = itemKey(i); if (thumbUrls.has(k)) return thumbUrls.get(k);
  const src = i.kind === 'photo' ? i.blob : i.thumb, u = src ? URL.createObjectURL(src) : null;
  thumbUrls.set(k, u); return u;
}
function forgetItem(i) { const u = thumbUrls.get(itemKey(i)); if (u) URL.revokeObjectURL(u); thumbUrls.delete(itemKey(i)); sel.delete(itemKey(i)); }
const fmtSize = (n) => (n > 1e6 ? (n / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1e3)) + ' KB');
const fmtDur = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
const guard = (fn) => (...a) => fn(...a).catch((e) => e.name !== 'AbortError' && toast(String(e.message || e)));

async function shareItems(items) {
  const files = await Promise.all(items.map(async (i) => new File([await blobOfItem(i)], i.name, { type: i.type })));
  if (navigator.canShare && navigator.canShare({ files })) await navigator.share({ files, title: files.length === 1 ? files[0].name : `${files.length} files` });
  else toast('Sharing files is not supported here — use Download');
}
async function downloadItems(items) { for (const i of items) { download(await blobOfItem(i), i.name); if (items.length > 1) await new Promise((r) => setTimeout(r, 400)); } }
async function deleteItems(items, ask = true) {
  if (!items.length || (ask && !confirm(`Delete ${items.length === 1 ? items[0].name : items.length + ' items'}? This cannot be undone.`))) return;
  for (const i of items) {
    if (i.kind === 'photo') { await idb.delSnap(i.id).catch(() => {}); snaps = snaps.filter((x) => x !== i); }
    else { await idb.del(i.id).catch(() => {}); recs = recs.filter((x) => x !== i); if (lastRec === i) lastRec = recs[0] || null; }
    forgetItem(i);
  }
  renderLib(); recUI(); storageInfo();
}
async function renameItem(i) {
  const dot = i.name.lastIndexOf('.'), ext = dot > 0 ? i.name.slice(dot) : '', base = dot > 0 ? i.name.slice(0, dot) : i.name;
  const n = prompt('Rename', base); if (n === null) return;
  const clean = n.trim().replace(/[\\/:*?"<>|]/g, '_'); if (!clean) return;
  i.name = clean + ext;
  if (i.kind === 'photo') await idb.put('snaps', i); else { const { mem, ...m } = i; await idb.put('recs', m); }
  renderLib();
}
function renderLib() {
  const items = allItems(), shown = items.filter((i) => libFilter === 'all' || (libFilter === 'video') === (i.kind === 'video'));
  $('#libCount').textContent = items.length ? `(${recs.length} 🎞 · ${snaps.length} 📷)` : '';
  document.querySelectorAll('#libFilter button').forEach((b) => b.classList.toggle('on', b.dataset.f === libFilter));
  $('#libSelect').textContent = selMode ? 'Done' : 'Select';
  $('#libActions').hidden = !selMode; $('#libSelN').textContent = `${sel.size} selected`;
  ['#libDl', '#libShare', '#libDel', '#libPush'].forEach((b) => ($(b).disabled = !sel.size));
  const grid = $('#libGrid'); grid.innerHTML = '';
  if (!shown.length) grid.innerHTML = '<p class="hint">Nothing here yet — take a snapshot or record a clip.</p>';
  for (const i of shown) {
    const card = document.createElement('div'); card.className = 'card' + (sel.has(itemKey(i)) ? ' sel' : '');
    const u = thumbUrl(i);
    card.innerHTML = (u ? `<img src="${u}" alt="">` : '<div class="noimg">🎞</div>') +
      (i.kind === 'video' ? `<span class="tag">▶ ${fmtDur(i.secs || 0)}</span>` : '') + (selMode ? `<span class="chk">${sel.has(itemKey(i)) ? '✔' : ''}</span>` : '') +
      `<div class="cap"></div>`;
    card.querySelector('.cap').textContent = `${i.name.replace(/^(snap|rec)-/, '')} · ${i.w && i.kind === 'photo' ? i.w + '×' + i.h + ' · ' : ''}${fmtSize(i.size)}`;
    card.onclick = () => { if (selMode) { sel.has(itemKey(i)) ? sel.delete(itemKey(i)) : sel.add(itemKey(i)); renderLib(); } else openPreview(i); };
    grid.append(card);
  }
  notifyLib();
}
let pvUrl = null;
async function openPreview(i) {
  const dlg = $('#preview'), body = $('#pvBody'); body.innerHTML = '';
  const blob = await blobOfItem(i); pvUrl = URL.createObjectURL(blob);
  const el = document.createElement(i.kind === 'photo' ? 'img' : 'video'); el.src = pvUrl;
  if (i.kind === 'video') Object.assign(el, { controls: true, autoplay: false, playsInline: true });
  body.append(el); $('#pvName').textContent = `${i.name} · ${fmtSize(i.size)}`;
  $('#pvDl').onclick = guard(() => downloadItems([i])); $('#pvShare').onclick = guard(() => shareItems([i])); $('#pvPush').onclick = guard(() => pushToHub([i]));
  $('#pvRename').onclick = guard(async () => { await renameItem(i); $('#pvName').textContent = `${i.name} · ${fmtSize(i.size)}`; });
  $('#pvDel').onclick = guard(async () => { await deleteItems([i]); if (!allItems().includes(i)) dlg.close(); });
  dlg.showModal();
}
$('#preview').addEventListener('close', () => { if (pvUrl) URL.revokeObjectURL(pvUrl); pvUrl = null; $('#pvBody').innerHTML = ''; });
$('#pvClose').onclick = () => $('#preview').close();
document.querySelectorAll('#libFilter button').forEach((b) => (b.onclick = () => { libFilter = b.dataset.f; renderLib(); }));
$('#libSelect').onclick = () => { selMode = !selMode; sel.clear(); renderLib(); };
$('#libAll').onclick = () => { const shown = [...document.querySelectorAll('#libGrid .card')].length; const items = allItems().filter((i) => libFilter === 'all' || (libFilter === 'video') === (i.kind === 'video')); items.length && sel.size === items.length ? sel.clear() : items.forEach((i) => sel.add(itemKey(i))); renderLib(); };
const selected = () => allItems().filter((i) => sel.has(itemKey(i)));
$('#libDl').onclick = guard(() => downloadItems(selected()));
$('#libShare').onclick = guard(() => shareItems(selected()));
$('#libDel').onclick = guard(() => deleteItems(selected()));
$('#libPush').onclick = guard(() => pushToHub(selected()));

// ---- library <-> hub (list / download / delete / push) ----
const libMeta = (i) => ({ kind: i.kind, id: i.id, name: i.name, type: i.type, size: i.size, ts: i.ts, secs: i.secs, w: i.w, h: i.h });
let libSig = '';
function notifyLib(force) {
  if (!wsOpen()) return;
  const items = allItems(), sig = items.map((i) => itemKey(i) + i.name).join('|');
  if (!force && sig === libSig) return; libSig = sig;
  sendJSON({ t: 'lib', items: items.map(libMeta) });
}
const thumbCache = new Map();
async function thumbData(i) {
  const k = itemKey(i); if (thumbCache.has(k)) return thumbCache.get(k);
  let blob = i.thumb || null;
  if (i.kind === 'photo') {
    const bmp = await createImageBitmap(i.blob, { resizeWidth: 240 }), c = document.createElement('canvas');
    c.width = bmp.width; c.height = bmp.height; c.getContext('2d').drawImage(bmp, 0, 0); bmp.close();
    blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.6));
  }
  const url = blob ? await new Promise((r) => { const f = new FileReader(); f.onload = () => r(f.result); f.readAsDataURL(blob); }) : null;
  thumbCache.set(k, url); return url;
}
const findItem = (kind, id) => allItems().find((i) => i.kind === kind && i.id === id);
async function libFile(req, i, push) {
  const blob = await blobOfItem(i), chunks = await sendChunks(blob, 4, req);
  sendJSON({ t: 'lib_file_end', req, push: !!push, kind: i.kind, id: i.id, name: i.name, mime: i.type, size: blob.size, chunks });
}
async function pushToHub(items) {
  if (!wsOpen()) throw new Error('not connected to a hub');
  for (const i of items) await libFile(Math.floor(Math.random() * 2 ** 31), i, true);
  toast(`Sent ${items.length} file${items.length > 1 ? 's' : ''} to the PC`);
}

async function storageInfo() {
  try {
    const e = await navigator.storage.estimate(); const persisted = navigator.storage.persisted ? await navigator.storage.persisted() : false;
    const mine = [...recs, ...snaps].reduce((a, r) => a + r.size, 0);
    $('#storInfo').textContent = `Phone storage: library uses ${(mine / 1e6).toFixed(0)} MB · app quota ${(e.usage / 1e6).toFixed(0)} / ${(e.quota / 1e9).toFixed(1)} GB${persisted ? ' · protected' : ''}`;
  } catch {}
}
async function loadRecs() {
  try {
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist();
    const metas = await idb.all('recs'), have = new Set(metas.map((m) => m.id));
    // recover recordings interrupted by a crash/kill: chunks exist but no metadata
    const orphan = new Map();
    for (const c of await idb.all('chunks')) if (!have.has(c.rec)) { const o = orphan.get(c.rec) || { size: 0, type: c.blob.type }; o.size += c.blob.size; orphan.set(c.rec, o); }
    for (const [id, o] of orphan) {
      const type = o.type || 'video/webm', m = { id, kind: 'video', type, size: o.size, secs: 0, ts: id * 1000, name: `recovered-${id}.${type.includes('mp4') ? 'mp4' : 'webm'}` };
      await idb.put('recs', m); metas.push(m);
    }
    metas.forEach((m) => (m.kind = 'video'));
    recs = metas.sort((a, b) => b.ts - a.ts); lastRec = recs[0] || null;
    snaps = (await idb.all('snaps')).sort((a, b) => b.ts - a.ts);
  } catch {}
  renderLib(); recUI(); storageInfo();
}

// ---------- hub connection ----------
let ws = null, reconnectTimer, wantConn = false, backoff = 1000, failures = 0;
const wsOpen = () => ws && ws.readyState === 1;
const sendJSON = (o) => { if (wsOpen()) ws.send(JSON.stringify(o)); };
function setConn(state, text) {
  $('#connDot').className = 'dot ' + state; $('#connText').textContent = text;
  try { if (state === 'on') localStorage.setItem('webcam.wasConnected', '1'); } catch {}
}
function hubUrl(scheme) {
  const h = S.hub; return `${scheme}://${h.host}:${h.port}`;
}
// ---- LAN discovery: find the hub by probing the local /24 (works once the phone trusts the hub's certificate) ----
function localIPv4s() {
  return new Promise((res) => {
    const ips = new Set(); let pc;
    try { pc = new RTCPeerConnection({ iceServers: [] }); } catch { return res([]); }
    const fin = () => { try { pc.close(); } catch {} res([...ips]); };
    pc.createDataChannel('x');
    pc.onicecandidate = (e) => { if (!e.candidate) return fin(); const m = /(\d+\.\d+\.\d+\.\d+)/.exec(e.candidate.candidate); if (m && !m[1].startsWith('0.')) ips.add(m[1]); };
    pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(fin); setTimeout(fin, 2500);
  });
}
const nameMatch = (name, pat) => {
  if (!pat) return true; const n = (name || '').toLowerCase(), q = pat.toLowerCase();
  if (n === q) return true;
  return /[*?]/.test(q) ? new RegExp('^' + q.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$').test(n) : n.includes(q);
};
const isPrivateIP = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(ip);
const parseRange = (txt) => (txt || '').split(/[,\s]+/).map((x) => /^(\d+\.\d+\.\d+)(\.\d+(\/\d+)?)?\.?$/.exec(x.trim())).filter(Boolean).map((m) => m[1] + '.');
function probeHost(host, port, tls, timeout = 2500) {
  return new Promise((res) => {
    let done = false, sock; const fin = (v) => { if (done) return; done = true; clearTimeout(t); try { sock.close(); } catch {} res(v); };
    const t = setTimeout(() => fin(null), timeout);
    try { sock = new WebSocket(`${tls ? 'wss' : 'ws'}://${host}:${port}/ws`); } catch { return res(null); }
    sock.onopen = () => sock.send(JSON.stringify({ t: 'probe' }));
    sock.onmessage = (e) => { try { const m = JSON.parse(e.data); fin(m.t === 'hub' ? { host, ...m } : null); } catch { fin(null); } };
    sock.onerror = () => fin(null); sock.onclose = () => fin(null);
  });
}
async function scanLan(hosts, { port = S.hub.port, tls = S.hub.tls, conc = 48, onProgress } = {}) {
  const found = []; let i = 0, done = 0;
  await Promise.all(Array.from({ length: Math.min(conc, hosts.length) }, async () => {
    while (i < hosts.length) { const h = hosts[i++]; const r = await probeHost(h, port, tls); if (r) found.push(r); onProgress && onProgress(++done, hosts.length); }
  }));
  return found;
}
let scanning = false;
async function findHub() {
  if (scanning) return; scanning = true; readHub();
  const hint = (t) => ($('#connHint').textContent = t), pick = $('#hubPick'); pick.innerHTML = '';
  try {
    let found = [];
    if (S.hub.host) { hint(`Trying ${S.hub.host}…`); const r = await probeHost(S.hub.host, S.hub.port, S.hub.tls); if (r && nameMatch(r.name, S.hub.hubName)) found = [r]; }
    if (!found.length) {
      let prefixes = parseRange(S.hub.range);
      if (!prefixes.length) prefixes = [...new Set((await localIPv4s()).filter(isPrivateIP).map((ip) => ip.split('.').slice(0, 3).join('.') + '.'))];
      if (!prefixes.length) return hint('Could not work out this network’s address range — type it under “Scan range” (e.g. 192.168.1) and try again.');
      const hosts = prefixes.flatMap((p) => Array.from({ length: 254 }, (_, k) => p + (k + 1)));
      const all = await scanLan(hosts, { onProgress: (d, n) => d % 8 === 0 && hint(`Scanning ${prefixes.join(' ')}x … ${d}/${n}`) });
      found = all.filter((f) => nameMatch(f.name, S.hub.hubName));
      if (!found.length && all.length) return hint(`Found ${[...new Set(all.map((f) => `“${f.name}”`))].join(', ')} but none named “${S.hub.hubName}”. Check the Hub name, or clear it to accept any hub.`);
    }
    if (!found.length) return hint('No hub found. Is it running on this Wi-Fi (port ' + S.hub.port + ')? The phone must also trust its certificate: install the hub CA once (download https://<hub-ip>:' + S.hub.port + '/ca.crt) — or type the hub address above.');
    if (found.length === 1) return useHub(found[0]);
    hint(`${found.length} hubs found — pick one:`);
    found.forEach((f) => pick.append(Object.assign(document.createElement('button'), { textContent: `${f.name || 'hub'} · ${f.host} (${f.cameras} cam)`, onclick: () => { pick.innerHTML = ''; useHub(f); } })));
  } finally { scanning = false; }
}
function useHub(f) {
  S.hub.host = f.host; if (f.tokenRequired && !S.hub.token) { $('#connHint').textContent = `Hub ${f.host} requires a token — enter it and press Connect.`; fillHub(); save(); return; }
  save(); fillHub(); $('#connHint').textContent = `Found hub ${f.host}`; $('#btnConnect').textContent = 'Disconnect'; backoff = 1000; failures = 0; connect();
}

async function probe() {
  const h = S.hub, ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 5000);
  try { await fetch(`https://${h.host}:${h.port}/`, { mode: 'no-cors', cache: 'no-store', signal: ctl.signal }); return 'ok'; }
  catch { return ctl.signal.aborted ? 'timeout' : 'fail'; } finally { clearTimeout(t); }
}
async function diagnose() {
  const h = S.hub; if (!h.host) return 'Enter the hub address first.';
  $('#connHint').textContent = 'Testing…';
  const r = await probe(), where = `${h.host}:${h.port}`;
  const msg = {
    ok: `✔ ${where} is reachable and its certificate is trusted, yet the socket failed. Check the token matches the hub, and that the hub is the current webcam_hub.py.`,
    timeout: `✖ No answer from ${where} within 5 s. Wrong IP? Phone on a different Wi-Fi/guest network? PC firewall blocking Python (allow it on private networks)?`,
    fail: `✖ ${where} refused or its certificate isn't trusted. Tap “Trust hub certificate”: if the page doesn't load → hub not running / wrong port / network. If it shows “Webcam hub OK” after the warning → accept it, come back and retry.`,
  }[r];
  $('#connHint').textContent = msg; return msg;
}
function connect() {
  clearTimeout(reconnectTimer);
  if (ws) { ws.onclose = null; try { ws.close(); } catch {} }
  const h = S.hub;
  if (!h.host) { $('#connHint').textContent = 'Enter the hub address.'; return; }
  wantConn = true;
  const tls = h.tls || location.protocol === 'https:';
  if (location.protocol === 'https:' && !h.tls) { $('#connHint').textContent = 'HTTPS pages can only use wss:// — TLS forced on.'; $('#hubTls').checked = h.tls = true; }
  const url = hubUrl(tls ? 'wss' : 'ws') + '/ws';
  setConn('wait', 'connecting…');
  $('#certLink').href = `https://${h.host}:${h.port}/`; $('#certLink').hidden = !tls;
  try { ws = new WebSocket(url); } catch (e) { setConn('off', 'bad address'); return; }
  let opened = false;
  ws.binaryType = 'blob';
  ws.onopen = () => { opened = true; sendJSON({ t: 'hello', token: h.token, name: h.name || 'phone', app: 'webcam-pwa', proto: PROTO, version: self.APP_VERSION }); };
  ws.onmessage = onMessage;
  ws.onerror = () => {};
  const t0 = performance.now();
  ws.onclose = (e) => {
    const dt = Math.round(performance.now() - t0), was = opened;
    clearTimeout(streamTimer); setConn('off', 'offline'); $('#btnConnect').textContent = wantConn && h.auto ? 'Disconnect' : 'Connect'; ws = null;
    if (e.code === 4401) { $('#connHint').textContent = 'Hub rejected the token.'; wantConn = false; return; }
    if (!was && !failures++) diagnose();          // first failure of a run: explain why
    if (!was && failures === 3 && h.auto) findHub();  // IP may have changed (DHCP): look for the hub again
    if (wantConn && h.auto) {
      const wait = backoff; reconnectTimer = setTimeout(connect, wait); backoff = Math.min(backoff * 1.6, 10000);
      setConn('off', `offline · attempt ${failures} failed (${dt} ms, code ${e.code}) · retry ${Math.round(wait / 1000)}s`);
    } else setConn('off', `offline (code ${e.code})`);
  };
}
function disconnect() { try { localStorage.removeItem('webcam.wasConnected'); } catch {} wantConn = false; clearTimeout(reconnectTimer); if (ws) { ws.onclose = null; ws.close(); ws = null; } setConn('off', 'offline'); }

async function onMessage(ev) {
  if (typeof ev.data !== 'string') return;
  let m; try { m = JSON.parse(ev.data); } catch { return; }
  try {
    switch (m.t) {
      case 'welcome': backoff = 1000; failures = 0; libSig = ''; setConn('on', (m.hub || 'hub') + ' · ' + S.hub.host + (m.name && m.name !== S.hub.name ? ' · as ' + m.name : '')); $('#connHint').textContent = ''; $('#pConn').open = false; if (sheetAuto) { $('#sheet').hidden = true; sheetAuto = false; } sendState(); reportRec(); streamLoop(); notifyLib(); break;
      case 'ping': sendJSON({ t: 'pong' }); break;
      case 'get_state': sendState(); break;
      case 'set': { const e = await applySettings(m.settings || {}); if (e) sendJSON({ t: 'error', msg: e }); break; }
      case 'stream': {
        const p = { streamOn: !!m.on }; if (m.fps) p.streamFps = m.fps; if (m.width) p.streamWidth = m.width; if (m.quality) p.streamQuality = m.quality;
        await applySettings(p); break;
      }
      case 'snap': await snap(m.quality, m.id); break;
      case 'lib_list': sendJSON({ t: 'lib', req: m.req, items: allItems().map(libMeta) }); break;
      case 'lib_thumb': { const i = findItem(m.kind, m.id); if (i) sendJSON({ t: 'lib_thumb', kind: m.kind, id: m.id, data: await thumbData(i) }); break; }
      case 'lib_get': { const i = findItem(m.kind, m.id); if (!i) { sendJSON({ t: 'error', req: m.req, msg: 'not found' }); break; } await libFile(m.req, i, false); break; }
      case 'lib_delete': { const found = (m.items || []).map((x) => findItem(x.kind, x.id)).filter(Boolean); await deleteItems(found, false); notifyLib(true); break; }
      case 'rec': {
        let e = null;
        if (m.action === 'start') e = startRec();
        else if (m.action === 'stop') stopRec();
        else if (m.action === 'send') await sendRecording(m.id);
        else if (m.action === 'discard') { const r = recs.find((x) => x.id === m.id) || lastRec; if (r) await deleteItems([r], false); }
        if (e) sendJSON({ t: 'error', id: m.id, msg: e });
        break;
      }
    }
  } catch (e) { sendJSON({ t: 'error', id: m.id, msg: String(e.message || e) }); }
}
function sendState() {
  if (!wsOpen()) return;
  const st = track ? track.getSettings() : {};
  sendJSON({
    t: 'state', version: self.APP_VERSION, build: self.APP_BUILD,
    settings: { facing: S.facing, deviceId: S.deviceId, res: S.res, aspect: S.aspect, fps: S.fps, audio: S.audio, bitrate: S.bitrate, codec: S.codec, photoRes: S.photoRes, streamFps: S.streamFps, streamWidth: S.streamWidth, streamQuality: S.streamQuality, snapQuality: S.snapQuality, ...S.adv },
    caps, devices: devices.map((d) => ({ id: d.deviceId, label: d.label })),
    video: { w: st.width, h: st.height, fps: st.frameRate }, recording: recStatus(), streaming: S.streamOn,
  });
}

// ---------- wake lock ----------
let wake = null;
async function requestWake() { try { if (navigator.wakeLock && !wake && document.visibilityState === 'visible') { wake = await navigator.wakeLock.request('screen'); wake.onrelease = () => (wake = null); } } catch {} }
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { requestWake(); reg && reg.update().catch(() => {}); } });

// ---------- service worker / versions / install ----------
let reg = null, deferredInstall = null;
async function clearAllAndReload() {
  try { for (const k of await caches.keys()) if (k.startsWith('webcam-')) await caches.delete(k); } catch {}
  try { for (const r of await navigator.serviceWorker.getRegistrations()) if (!r.scope.includes('/duo/')) await r.unregister(); } catch {}
  location.reload();
}
async function initSW() {
  const cur = `${self.APP_VERSION}+${self.APP_BUILD}`;
  $('#verText').textContent = 'v' + cur;
  let prev = null; try { prev = localStorage.getItem('webcam.ver'); localStorage.setItem('webcam.ver', cur); } catch {}
  if (prev && prev !== cur) toast(`Updated ${prev} → ${cur}`, 5000);
  if (!('serviceWorker' in navigator)) return;
  const hadController = !!navigator.serviceWorker.controller;
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => { if (hadController && !reloaded && !recorder) { reloaded = true; location.reload(); } });
  try { reg = await navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' }); reg.update().catch(() => {}); } catch (e) { console.warn('SW', e); }
}
window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferredInstall = e; $('#btnInstall').hidden = false; });
window.addEventListener('appinstalled', () => { $('#btnInstall').hidden = true; toast('Installed'); });

// ---------- wire up ----------
function readHash() {
  if (!location.hash.startsWith('#')) return false;
  const p = new URLSearchParams(location.hash.slice(1));
  if (!p.get('hub')) return false;
  const [host, port] = p.get('hub').split(':');
  Object.assign(S.hub, { host, port: Number(port) || 8765 });
  if (p.has('token')) S.hub.token = p.get('token');
  if (p.has('tls')) S.hub.tls = p.get('tls') !== '0';
  if (p.has('name')) S.hub.name = p.get('name');
  if (p.has('hubname')) S.hub.hubName = p.get('hubname');
  history.replaceState(null, '', location.pathname + location.search);
  save(); return true;
}
function fillHub() {
  const h = S.hub; $('#hubHost').value = h.host; $('#hubPort').value = h.port; $('#hubToken').value = h.token;
  $('#hubTls').checked = h.tls; $('#hubAuto').checked = h.auto; $('#devName').value = h.name; $('#scanRange').value = h.range || ''; $('#hubName').value = h.hubName || '';
}
function readHub() {
  Object.assign(S.hub, { host: $('#hubHost').value.trim(), port: Number($('#hubPort').value) || 8765, token: $('#hubToken').value.trim(),
    tls: $('#hubTls').checked, auto: $('#hubAuto').checked, name: $('#devName').value.trim() || S.hub.name, range: $('#scanRange').value.trim(), hubName: $('#hubName').value.trim() });
  save();
}

$('#btnSnap').onclick = () => snap().then(({ name }) => toast('Saved ' + name)).catch((e) => toast(e.message));
$('#btnRec').onclick = () => { if (recorder) stopRec(); else { const e = startRec(); if (e) toast(e); } };
$('#btnDl').onclick = async () => lastRec && download(await blobOf(lastRec), lastRec.name);
$('#selBitrate').onchange = (e) => applySettings({ bitrate: e.target.value });
$('#selCodec').onchange = (e) => applySettings({ codec: e.target.value });
$('#btnFlip').onclick = () => applySettings({ facing: S.facing === 'user' ? 'environment' : 'user', deviceId: '' });
$('#selDevice').onchange = (e) => applySettings({ deviceId: e.target.value });
$('#selAspect').onchange = (e) => applySettings({ aspect: e.target.value });
$('#selPhoto').onchange = (e) => applySettings({ photoRes: e.target.value });
$('#selRes').onchange = (e) => applySettings({ res: e.target.value });
$('#selFps').onchange = (e) => applySettings({ fps: Number(e.target.value) });
$('#chkAudio').onchange = (e) => applySettings({ audio: e.target.checked });
$('#chkStream').onchange = (e) => applySettings({ streamOn: e.target.checked });
['stFps:streamFps', 'stWidth:streamWidth', 'stQual:streamQuality', 'snQual:snapQuality'].forEach((s) => {
  const [id, key] = s.split(':'); $('#' + id).onchange = (e) => applySettings({ [key]: Number(e.target.value) });
});
$('#btnConnect').onclick = () => { readHub(); if (wantConn && ws) { disconnect(); $('#btnConnect').textContent = 'Connect'; } else { backoff = 1000; failures = 0; connect(); $('#btnConnect').textContent = 'Disconnect'; } };
$('#btnFind').onclick = () => findHub();
$('#btnTest').onclick = () => { readHub(); diagnose(); };
$('#btnUpdate').onclick = () => { toast('Clearing cache…'); clearAllAndReload(); };
$('#btnInstall').onclick = async () => { if (deferredInstall) { deferredInstall.prompt(); deferredInstall = null; } };

(async function init() {
  const fromHash = readHash();
  fillHub(); save(); syncUI(); recUI(); initWidgets(); loadRecs(); await initSW();
  try { await startCamera(); } catch {}
  if (!fromHash && !S.hub.host) { openSheet(true); setTimeout(findHub, 1500); }   // first run: show the connection panel   // nothing saved yet: look for a hub on the LAN
  if (fromHash || (S.hub.host && S.hub.auto && localStorage.getItem('webcam.wasConnected') === '1')) { $('#btnConnect').textContent = 'Disconnect'; connect(); }
  window.webcam = { layoutFrame, cropRect, outAR, S, applySettings, snap, connect, disconnect, findHub, scanLan, probeHost }; // debugging / tests
})();
})();
