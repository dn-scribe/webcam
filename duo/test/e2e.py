#!/usr/bin/env python3
"""End-to-end test of the phone-to-phone page: two browser contexts play the two phones (fake camera).
    python duo/test/e2e.py            (pip install playwright; CHROMIUM=/path/to/chrome if Playwright's own browser is not installed)
The public relay (ntfy.sh) is replaced by a small local mock with the same wire behaviour (POST /<topic>, GET /<topic>/sse).
Checks: ONE-scan pairing in both directions (remote shows the code / camera shows the code), the relay only sees ciphertext, QR round
trip through a real rendered image, live video, snapshots, zoom/torch, ping, re-pairing, the fallback second QR when the relay is
unreachable, the in-page scanner loop, offline start. Screenshots -> build/duo-shots/."""
import base64, http.server, json, os, queue, socketserver, sys, threading, time, urllib.request
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

ROOT = Path(__file__).resolve().parents[2]
SHOTS = ROOT / "build" / "duo-shots"; SHOTS.mkdir(parents=True, exist_ok=True)
ok = True
def check(label, cond, extra=""):
    global ok
    ok = ok and bool(cond)
    print(("PASS " if cond else "FAIL ") + label + (f"   [{extra}]" if extra and not cond else ""), flush=True)

class Quiet(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **k): super().__init__(*a, directory=str(ROOT), **k)
    def log_message(self, *a): pass
    def end_headers(self): self.send_header("Cache-Control", "no-cache"); super().end_headers()
srv = socketserver.ThreadingTCPServer(("127.0.0.1", 0), Quiet); srv.daemon_threads = True
PORT = srv.server_address[1]; threading.Thread(target=srv.serve_forever, daemon=True).start()
BASE = f"http://localhost:{PORT}/duo/"


# ---- a local stand-in for ntfy.sh: POST /<topic> publishes, GET /<topic>/sse streams (since=all replays). /__fail?on=1 makes it return 503.
RELAY = {"topics": {}, "log": [], "fail": False, "lock": threading.Lock()}
class MockRelay(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _cors(self): self.send_header("Access-Control-Allow-Origin", "*"); self.send_header("Access-Control-Allow-Headers", "*")
    def do_OPTIONS(self): self.send_response(204); self._cors(); self.end_headers()
    def do_POST(self):
        topic = self.path.strip("/"); body = self.rfile.read(int(self.headers.get("Content-Length", 0))).decode()
        with RELAY["lock"]:
            RELAY["log"].append({"path": self.path, "body": body, "ctype": self.headers.get("Content-Type", "")})
            if RELAY["fail"]: self.send_response(503); self._cors(); self.end_headers(); return
            t = RELAY["topics"].setdefault(topic, {"msgs": [], "subs": []})
            msg = {"id": str(len(t["msgs"]) + 1), "time": int(time.time()), "event": "message", "topic": topic, "message": body}
            t["msgs"].append(msg)
            for q in t["subs"]: q.put(msg)
        self.send_response(200); self._cors(); self.send_header("Content-Type", "application/json"); self.end_headers(); self.wfile.write(json.dumps(msg).encode())
    def do_GET(self):
        if self.path.startswith("/__fail"):
            RELAY["fail"] = "on=1" in self.path; self.send_response(200); self._cors(); self.end_headers(); return
        if self.path.startswith("/__log"):
            self.send_response(200); self._cors(); self.end_headers(); self.wfile.write(json.dumps(RELAY["log"]).encode()); return
        topic = self.path.strip("/").split("/")[0]
        RELAY["log"].append({"path": self.path, "body": "", "ctype": ""})
        if RELAY["fail"]: self.send_response(503); self._cors(); self.end_headers(); return
        q = queue.Queue()
        with RELAY["lock"]:
            t = RELAY["topics"].setdefault(topic, {"msgs": [], "subs": []}); t["subs"].append(q); old = list(t["msgs"]) if "since=all" in self.path else []
        self.send_response(200); self._cors(); self.send_header("Content-Type", "text/event-stream"); self.end_headers()
        try:
            self.wfile.write(b'event: open\ndata: {"event":"open"}\n\n'); self.wfile.flush()
            for m in old: self.wfile.write(f"event: message\ndata: {json.dumps(m)}\n\n".encode()); self.wfile.flush()
            while True:
                try: m = q.get(timeout=10); self.wfile.write(f"event: message\ndata: {json.dumps(m)}\n\n".encode())
                except queue.Empty: self.wfile.write(b": keepalive\n\n")
                self.wfile.flush()
        except Exception: pass
        finally:
            with RELAY["lock"]: t["subs"].remove(q)
class ThreadingHTTP(socketserver.ThreadingMixIn, http.server.HTTPServer): daemon_threads = True
relay = ThreadingHTTP(("127.0.0.1", 0), MockRelay); RPORT = relay.server_address[1]
threading.Thread(target=relay.serve_forever, daemon=True).start()
RELAY_URL = f"http://localhost:{RPORT}"
def relay_fail(on): urllib.request.urlopen(f"http://127.0.0.1:{RPORT}/__fail?on={1 if on else 0}").read()
def relay_log(): return json.loads(urllib.request.urlopen(f"http://127.0.0.1:{RPORT}/__log").read())

# The fake Chromium camera has no zoom/torch: pretend it does and record what the page applies.
SPY = """(() => {
  const proto = MediaStreamTrack.prototype, cap = proto.getCapabilities, set = proto.getSettings, apply = proto.applyConstraints;
  window.__applied = []; window.__zoom = 1; window.__torch = false;
  window.__cur = { exposureCompensation: 0, colorTemperature: 5000, focusMode: 'continuous', whiteBalanceMode: 'continuous', focusDistance: 0.5 };
  const EXTRA = k => k in window.__cur;
  proto.getCapabilities = function () { const c = cap.call(this); if (this.kind === 'video') { c.zoom = { min: 1, max: 5, step: 0.1 }; c.torch = true;
    c.exposureCompensation = { min: -3, max: 3, step: 0.5 }; c.colorTemperature = { min: 2800, max: 7500, step: 100 }; c.focusDistance = { min: 0.1, max: 2, step: 0.05 };
    c.focusMode = ['continuous', 'manual']; c.whiteBalanceMode = ['continuous', 'manual']; } return c; };
  proto.getSettings = function () { const s = set.call(this); if (this.kind === 'video') { s.zoom = window.__zoom; s.torch = window.__torch; Object.assign(s, window.__cur); } return s; };
  proto.applyConstraints = function (c) { const adv = (c && c.advanced && c.advanced[0]) || {};
    if ('zoom' in adv || 'torch' in adv || Object.keys(adv).some(EXTRA)) { window.__applied.push(adv); if ('zoom' in adv) window.__zoom = adv.zoom; if ('torch' in adv) window.__torch = adv.torch;
      for (const k of Object.keys(adv)) if (EXTRA(k)) window.__cur[k] = adv[k]; return Promise.resolve(); }
    return apply.call(this, c); };
})();"""

DECODE = """async (src) => { const img = new Image(); img.src = src; await img.decode(); const c = document.createElement('canvas'); c.width = img.width; c.height = img.height;
  const g = c.getContext('2d'); g.drawImage(img, 0, 0); return DuoPairing.decodeImageData(g.getImageData(0, 0, c.width, c.height)); }"""
def qr_png(page, selector, name):
    path = SHOTS / name; page.locator(selector).screenshot(path=str(path))
    return "data:image/png;base64," + base64.b64encode(path.read_bytes()).decode()

with sync_playwright() as p:
    launch = dict(args=["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"])
    if os.environ.get("CHROMIUM"): launch["executable_path"] = os.environ["CHROMIUM"]
    b = p.chromium.launch(**launch)
    vp = {"width": 412, "height": 839}
    ctl_ctx = b.new_context(viewport=vp, permissions=["camera"], has_touch=True)      # controller scans with its camera
    cam_ctx = b.new_context(viewport=vp, permissions=["camera"], has_touch=True)
    cam_ctx.add_init_script(SPY)
    for c in (ctl_ctx, cam_ctx): c.add_init_script(f"window.DUO_RELAY = '{RELAY_URL}';")
    ctl, cam = ctl_ctx.new_page(), cam_ctx.new_page()
    errors = []
    for name, pg in (("controller", ctl), ("camera", cam)):
        pg.on("pageerror", lambda e, n=name: errors.append(f"{n}: {e}"))
        pg.on("console", lambda m, n=name: errors.append(f"{n}: {m.text}") if m.type == "error" else None)
    ctl.goto(BASE); cam.goto(BASE)
    check("home screen renders on both phones", ctl.is_visible("#btnShowRemote") and cam.is_visible("#btnShowCamera") and ctl.is_visible("#btnScanCode"))
    ctl.screenshot(path=str(SHOTS / "1-home.png"))

    # =========== A. the REMOTE shows the code, the camera phone scans it with an ordinary QR app (= opens the link): ONE scan
    ctl.click("#btnShowRemote")
    ctl.wait_for_function("Duo.offerUrl().length > 50", timeout=10000)
    offer_url = ctl.evaluate("Duo.offerUrl()")
    key = ctl.evaluate("Duo.S.key")
    check("offer link carries the relay key and is short enough for a comfortable QR", "~" + key in offer_url and len(offer_url) < 340, len(offer_url))
    ctl.screenshot(path=str(SHOTS / "2-remote-shows-code.png"))
    img = qr_png(ctl, "#offerQR", "offer-qr.png")
    decoded = cam.evaluate(DECODE, img)
    check("offer QR (real screenshot) decodes to the exact link", decoded == offer_url, decoded)

    cam.goto(decoded)                                           # what a QR scanner app does: open the link. Nothing else is touched.
    ctl.wait_for_function("Duo.S.screen === 'ctrlLive'", timeout=25000)
    cam.wait_for_function("Duo.S.screen === 'camLive'", timeout=25000)
    check("ONE scan: both phones reach the live screens with no second code", True)
    check("the scanning phone took the opposite role (camera) and never showed an answer QR", cam.evaluate("Duo.S.role") == "camera" and cam.evaluate("document.getElementById('joinAnswer').hidden"))
    check("deep link was removed from the address bar", "#" not in cam.url)
    posts = [m for m in relay_log() if m["path"].strip("/") and not m["path"].startswith("/__") and m["body"]]
    check("exactly one message went through the relay, as text/plain (no CORS preflight)", len(posts) == 1 and posts[0]["ctype"].startswith("text/plain"), posts)
    blob = json.dumps(relay_log())
    check("the relay saw only ciphertext: no SDP, no candidates, no key, no IP address", all(x not in blob for x in ("candidate", "WD1", "ice-ufrag", key, "192.168", "127.0.0.1:")) and "duo-" in blob)
    ctl.wait_for_function("(() => { const v = document.getElementById('remoteVideo'); return v.videoWidth > 0 && v.currentTime > 0.3; })()", timeout=15000)
    check("controller shows the camera phone's live video", ctl.evaluate("document.getElementById('remoteVideo').videoWidth") > 0)
    ctl.wait_for_function("document.getElementById('liveChip').textContent.includes(' ms')", timeout=10000)
    check("ping/pong latency shown", True)
    ctl.wait_for_function("!document.getElementById('zoomRow').hidden", timeout=5000)
    check("zoom slider appears when the camera supports zoom", ctl.is_visible("#zoom") and ctl.is_visible("#btnTorch"))
    ctl.screenshot(path=str(SHOTS / "4-controller-live.png")); cam.screenshot(path=str(SHOTS / "5-camera-live.png"))

    # ---- snapshots
    ctl.click("#btnSnap")
    ctl.wait_for_function("Duo.S.photos.length === 1", timeout=30000)
    ph = ctl.evaluate("""async () => { const p = Duo.S.photos[0]; const u = new Uint8Array(await p.blob.slice(0, 3).arrayBuffer()); return {w: p.w, h: p.h, size: p.blob.size, magic: [...u]}; }""")
    check("full-size snapshot arrives as an image (a real phone gives a JPEG; the fake camera a PNG)", ph["size"] > 2000 and (ph["magic"][:2] == [255, 216] or ph["magic"] == [137, 80, 78]) and ph["w"] > 0, ph)
    ctl.click("#btnQuality")
    ctl.click("#btnSnap")
    ctl.wait_for_function("Duo.S.photos.length === 2", timeout=30000)
    ph2 = ctl.evaluate("({w: Duo.S.photos[0].w, size: Duo.S.photos[0].blob.size})")
    check("fast snapshot (<= 1920 px) arrives too", ph2["size"] > 2000 and ph2["w"] <= 1920, ph2)
    check("photos are listed in the strip and persisted", ctl.locator("#strip img").count() == 2 and ctl.evaluate("indexedDB.databases().then(d => d.some(x => x.name === 'duo-photos'))"))

    # ---- zoom / torch
    ctl.evaluate("Duo.sendZoom(3)")
    cam.wait_for_function("window.__applied.some(a => a.zoom === 3)", timeout=5000)
    check("zoom command reaches the camera phone and is applied", True)
    ctl.wait_for_function("Math.abs(Duo.S.state.zoom - 3) < 0.01", timeout=5000)
    check("controller reflects the applied zoom", ctl.input_value("#zoom") in ("3", "3.0"), ctl.input_value("#zoom"))
    ctl.click("#btnTorch")
    cam.wait_for_function("window.__applied.some(a => a.torch === true)", timeout=5000)
    check("torch command reaches the camera phone", True)

    # ---- camera controls on the remote (generated from what the camera reports)
    ctl.wait_for_function("!document.getElementById('btnCamSet').hidden", timeout=5000)
    check("remote shows a camera-controls button when the camera has controls", True)
    ctl.click("#btnCamSet")
    check("panel lists exposure, colour temperature, focus distance, focus and white balance",
          all(ctl.locator(f'#camPanel [data-k="{k}"]').count() == 1 for k in ("exposureCompensation", "colorTemperature", "focusDistance", "focusMode", "whiteBalanceMode")))
    ctl.screenshot(path=str(SHOTS / "6-controller-camera-controls.png"))
    ctl.evaluate("(() => { const e = document.querySelector('#camPanel [data-k=exposureCompensation]'); e.value = 1.5; e.dispatchEvent(new Event('change')); })()")
    cam.wait_for_function("window.__cur.exposureCompensation === 1.5", timeout=5000)
    check("exposure slider reaches the camera phone and is applied", True)
    ctl.select_option('#camPanel [data-k="focusMode"]', "manual")
    cam.wait_for_function("window.__cur.focusMode === 'manual'", timeout=5000)
    check("focus mode select reaches the camera phone", True)
    ctl.evaluate("(() => { const e = document.querySelector('#camPanel [data-k=colorTemperature]'); e.value = 3200; e.dispatchEvent(new Event('change')); })()")
    cam.wait_for_function("window.__cur.colorTemperature === 3200 && window.__cur.whiteBalanceMode === 'manual'", timeout=5000)
    check("setting colour temperature also switches white balance to manual", True)
    ctl.wait_for_function("document.querySelector('#camPanel [data-k=whiteBalanceMode]').value === 'manual'", timeout=5000)
    check("the remote's panel follows the camera's real state", True)
    ctl.click("#btnCamSet")

    # ---- disconnect from the remote: the camera phone offers a fresh code by itself
    ctl.once("dialog", lambda d: d.accept())
    ctl.click("#btnDisconnect")
    cam.wait_for_function("Duo.S.screen === 'pair' && Duo.offerUrl().length > 50", timeout=20000)
    check("camera phone shows a fresh code after the remote disconnects", cam.evaluate("Duo.S.role") == "camera")
    cam_offer = cam.evaluate("Duo.offerUrl()")

    # =========== B. the CAMERA shows the code, the remote phone scans it: the roles come from the offer, not from a menu
    ctl.goto(cam_offer)
    ctl.wait_for_function("Duo.S.screen === 'ctrlLive'", timeout=25000)
    cam.wait_for_function("Duo.S.screen === 'camLive'", timeout=25000)
    check("ONE scan, camera shows the code: the scanning phone becomes the remote", ctl.evaluate("Duo.S.role") == "controller" and cam.evaluate("Duo.S.role") == "camera")
    ctl.wait_for_function("(() => { const v = document.getElementById('remoteVideo'); return v.videoWidth > 0 && v.currentTime > 0.3; })()", timeout=15000)
    check("remote shows live video in that direction too", True)
    ctl.wait_for_function("!document.getElementById('zoomRow').hidden", timeout=5000)
    ctl.evaluate("Duo.sendZoom(2)"); cam.wait_for_function("window.__applied.some(a => a.zoom === 2)", timeout=5000)
    ctl.click("#btnSnap"); ctl.wait_for_function("Duo.S.photos.length === 3", timeout=30000)
    check("controls and snapshots work in that direction too", True)

    # =========== C. relay unreachable (no internet): the scanning phone falls back to showing a second code
    ctl.once("dialog", lambda d: d.accept()); ctl.click("#btnDisconnect")
    cam.wait_for_function("Duo.S.screen === 'pair'", timeout=20000)
    relay_fail(True)
    ctl.click("#btnShowRemote"); ctl.wait_for_function("Duo.offerUrl().length > 50", timeout=10000)
    offer_c = ctl.evaluate("Duo.offerUrl()")
    cam.goto(offer_c)
    cam.wait_for_function("!document.getElementById('joinAnswer').hidden", timeout=20000)
    check("with no relay the camera phone reveals its answer QR", "relay" in cam.inner_text("#joinStatus").lower())
    cam.screenshot(path=str(SHOTS / "3-camera-fallback-answer.png"))
    ctl.wait_for_function("document.getElementById('pairStatus').textContent.toLowerCase().includes('relay')", timeout=10000)
    check("the remote tells the user the relay is unreachable and points to offline pairing", True)
    answer = cam.evaluate("Duo.answerCode()")
    scanned = ctl.evaluate(DECODE, qr_png(cam, "#answerQR", "answer-qr.png"))
    check("answer QR (real screenshot) decodes to the exact code", scanned == answer, scanned)
    ctl.evaluate("(t) => Duo.useAny(t)", scanned)
    ctl.wait_for_function("Duo.S.screen === 'ctrlLive'", timeout=20000)
    cam.wait_for_function("Duo.S.screen === 'camLive'", timeout=20000)
    check("offline fallback: scanning the second code connects the phones", True)
    relay_fail(False)
    errors.clear()                                              # the 503s above are expected console noise

    # =========== D. the in-page scanner loop reads the QR from a live video (the camera phone pointing at the remote's screen)
    ctl.once("dialog", lambda d: d.accept()); ctl.click("#btnDisconnect")
    cam.wait_for_function("Duo.S.screen === 'pair'", timeout=20000)
    ctl.click("#btnShowRemote"); ctl.wait_for_function("Duo.offerUrl().length > 50", timeout=10000)
    offer2 = ctl.evaluate("Duo.offerUrl()")
    found = cam.evaluate("""async (src) => {
        const img = new Image(); img.src = src; await img.decode();
        const c = document.createElement('canvas'); c.width = 1280; c.height = 720; const g = c.getContext('2d');
        g.fillStyle = '#444'; g.fillRect(0, 0, 1280, 720); g.drawImage(img, 340, 60, 600, 600);
        const v = document.createElement('video'); v.muted = true; v.playsInline = true; v.srcObject = c.captureStream(15); await v.play();
        const draw = setInterval(() => g.drawImage(img, 340, 60, 600, 600), 100);
        return await new Promise(async (res) => { const s = await DuoPairing.startScanner(v, (t) => { s.stop(); clearInterval(draw); res(t); }); setTimeout(() => res(null), 8000); }); }""",
        qr_png(ctl, "#offerQR", "offer2-qr.png"))
    check("scanner loop reads the QR from a live video frame", found == offer2, found)
    cam.evaluate("(t) => Duo.useAny(t)", found)
    ctl.wait_for_function("Duo.S.screen === 'ctrlLive'", timeout=25000)
    cam.wait_for_function("Duo.S.screen === 'camLive'", timeout=25000)
    check("pairing from the scanner result works (re-pair without reloading either page)", True)

    # ---- bad input is rejected politely
    ctl.evaluate("Duo.goHome()")
    ctl.click("#btnShowRemote"); ctl.wait_for_function("Duo.offerUrl().length > 50")
    ctl.evaluate("Duo.useAnswer('hello world')")
    check("garbage code gives an error message, not an exception", "not a pairing code" in ctl.inner_text("#toast"))
    ctl.evaluate("(t) => Duo.useAnswer(t)", ctl.evaluate("Duo.offerUrl()"))
    check("pasting a first code where an answer belongs is explained", "scan" in ctl.inner_text("#toast").lower())
    ctl.evaluate("""async (k) => { await Duo.R.post(k, 'WD1a.AAAA'); return true; }""", ctl.evaluate("Duo.S.key"))
    time.sleep(1)
    check("a garbage message in the mailbox is ignored", ctl.evaluate("Duo.S.screen") == "pair" and ctl.evaluate("Duo.S.pc.signalingState") == "have-local-offer")
    wrong = ctl.evaluate("""async (k) => { const other = Duo.R.newKey(); const sealed = await Duo.R.seal(other, 'secret'); return [await Duo.R.open(k, sealed), await Duo.R.open(other, sealed)]; }""", ctl.evaluate("Duo.S.key"))
    check("a message sealed with another key does not decrypt", wrong == [None, "secret"], wrong)

    # ---- offline: the service worker serves the page without a network
    off_ctx = b.new_context(viewport=vp); off = off_ctx.new_page(); off.goto(BASE)
    off.wait_for_function("navigator.serviceWorker.controller || false", timeout=15000) if False else None
    off.evaluate("navigator.serviceWorker.ready.then(() => true)"); time.sleep(1.5)
    off.reload(); off.wait_for_function("!!navigator.serviceWorker.controller", timeout=10000)
    off_ctx.set_offline(True); off.reload()
    check("page loads offline from the service worker", off.is_visible("#btnShowRemote") and off.evaluate("typeof DuoPairing") == "object" and off.evaluate("caches.keys()").__len__() >= 1)
    off.close()

    # ---- the main app's service worker and this page's must not delete each other's caches
    both = b.new_context(viewport=vp); bp = both.new_page()
    bp.goto(BASE); bp.evaluate("navigator.serviceWorker.ready.then(() => true)"); time.sleep(1)
    bp.goto(f"http://localhost:{PORT}/"); bp.evaluate("navigator.serviceWorker.ready.then(() => true)"); time.sleep(2)
    names = bp.evaluate("caches.keys()")
    check("main app and /duo/ keep separate caches side by side", any(n.startswith("duo-") for n in names) and any(n.startswith("webcam-") for n in names), names)
    bp.close()

    check("no console or page errors on either phone", not errors, errors[:4])
    b.close()
print("ALL PASSED" if ok else "SOME TESTS FAILED"); sys.exit(0 if ok else 1)
