#!/usr/bin/env python3
"""End-to-end test of the phone-to-phone page: two browser contexts play the two phones (fake camera).
    python duo/test/e2e.py            (pip install playwright; CHROMIUM=/path/to/chrome if Playwright's own browser is not installed)
Checks: QR round trip through a real rendered image, deep-link pairing, answer QR, live video, full-size and fast snapshots,
zoom/torch commands, ping, re-pairing after a disconnect, the camera-side scanner loop, offline start. Screenshots -> build/duo-shots/."""
import base64, http.server, os, socketserver, sys, threading, time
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

# The fake Chromium camera has no zoom/torch: pretend it does and record what the page applies.
SPY = """(() => {
  const proto = MediaStreamTrack.prototype, cap = proto.getCapabilities, set = proto.getSettings, apply = proto.applyConstraints;
  window.__applied = []; window.__zoom = 1; window.__torch = false;
  proto.getCapabilities = function () { const c = cap.call(this); if (this.kind === 'video') { c.zoom = { min: 1, max: 5, step: 0.1 }; c.torch = true; } return c; };
  proto.getSettings = function () { const s = set.call(this); if (this.kind === 'video') { s.zoom = window.__zoom; s.torch = window.__torch; } return s; };
  proto.applyConstraints = function (c) { const adv = (c && c.advanced && c.advanced[0]) || {};
    if ('zoom' in adv || 'torch' in adv) { window.__applied.push(adv); if ('zoom' in adv) window.__zoom = adv.zoom; if ('torch' in adv) window.__torch = adv.torch; return Promise.resolve(); }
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
    ctl, cam = ctl_ctx.new_page(), cam_ctx.new_page()
    errors = []
    for name, pg in (("controller", ctl), ("camera", cam)):
        pg.on("pageerror", lambda e, n=name: errors.append(f"{n}: {e}"))
        pg.on("console", lambda m, n=name: errors.append(f"{n}: {m.text}") if m.type == "error" else None)
    ctl.goto(BASE); cam.goto(BASE)
    check("home screen renders on both phones", ctl.is_visible("#btnController") and cam.is_visible("#btnCamera"))
    ctl.screenshot(path=str(SHOTS / "1-home.png"))

    # ---- controller: offer QR, optically round-tripped
    ctl.click("#btnController")
    ctl.wait_for_function("Duo.offerUrl().length > 50", timeout=10000)
    offer_url = ctl.evaluate("Duo.offerUrl()")
    modules = ctl.evaluate("(document.getElementById('offerQR').width / Math.max(1, Math.round(document.getElementById('offerQR').width / 1)))")  # sanity: canvas drawn
    check("offer link is short enough for a comfortable QR", len(offer_url) < 330, len(offer_url))
    ctl.screenshot(path=str(SHOTS / "2-controller-offer.png"))
    img = qr_png(ctl, "#offerQR", "offer-qr.png")
    decoded = cam.evaluate(DECODE, img)
    check("offer QR (real screenshot) decodes to the exact link", decoded == offer_url, decoded)

    # ---- camera: opens the link (what the phone's camera app does) -> becomes the camera, shows the answer QR
    cam.goto(decoded)
    cam.wait_for_function("Duo.answerCode().length > 50", timeout=15000)
    check("camera phone shows its answer QR after opening the link", cam.is_visible("#camAnswer") and not cam.is_visible("#camScan"))
    check("deep link was removed from the address bar", "#" not in cam.url)
    cam.screenshot(path=str(SHOTS / "3-camera-answer.png"))
    answer = cam.evaluate("Duo.answerCode()")
    img = qr_png(cam, "#answerQR", "answer-qr.png")
    scanned = ctl.evaluate(DECODE, img)
    check("answer QR (real screenshot) decodes to the exact code", scanned == answer, scanned)

    # ---- controller applies the scanned answer -> connected
    ctl.evaluate("(t) => Duo.useAnswer(t)", scanned)
    ctl.wait_for_function("Duo.S.screen === 'ctrlLive'", timeout=20000)
    cam.wait_for_function("Duo.S.screen === 'camLive'", timeout=20000)
    check("both phones reach the live screens", True)
    ctl.wait_for_function("(() => { const v = document.getElementById('remoteVideo'); return v.videoWidth > 0 && v.currentTime > 0.3; })()", timeout=15000)
    vw = ctl.evaluate("document.getElementById('remoteVideo').videoWidth")
    check("controller shows the camera phone's live video", vw > 0, vw)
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

    # ---- disconnect from the controller: the camera goes back to waiting; both can pair again
    ctl.once("dialog", lambda d: d.accept())
    ctl.click("#btnDisconnect")
    cam.wait_for_function("Duo.S.screen === 'camPair' && !document.getElementById('camScan').hidden", timeout=20000)
    check("camera phone returns to 'waiting for a code' after the remote disconnects", True)
    ctl.click("#btnController")
    ctl.wait_for_function("Duo.offerUrl().length > 50", timeout=10000)
    offer2 = ctl.evaluate("Duo.offerUrl()")
    check("a fresh pairing code is produced for the second session", offer2 != offer_url)

    # ---- the camera-side scanner loop on a live video of the controller's QR (the real camera would see the screen)
    found = cam.evaluate("""async (src) => {
        const img = new Image(); img.src = src; await img.decode();
        const c = document.createElement('canvas'); c.width = 1280; c.height = 720; const g = c.getContext('2d');
        g.fillStyle = '#444'; g.fillRect(0, 0, 1280, 720); g.drawImage(img, 340, 60, 600, 600);
        const v = document.createElement('video'); v.muted = true; v.playsInline = true; v.srcObject = c.captureStream(15); await v.play();
        const draw = setInterval(() => g.drawImage(img, 340, 60, 600, 600), 100);
        return await new Promise(async (res) => { const s = await DuoPairing.startScanner(v, (t) => { s.stop(); clearInterval(draw); res(t); }); setTimeout(() => res(null), 8000); }); }""",
        qr_png(ctl, "#offerQR", "offer2-qr.png"))
    check("scanner loop reads the QR from a live video frame", found == offer2, found)
    cam.evaluate("(t) => Duo.useOffer(t)", found)
    cam.wait_for_function("Duo.answerCode().length > 50 && !document.getElementById('camAnswer').hidden", timeout=15000)
    ctl.evaluate("(t) => Duo.useAnswer(t)", cam.evaluate("Duo.answerCode()"))
    ctl.wait_for_function("Duo.S.screen === 'ctrlLive'", timeout=20000)
    cam.wait_for_function("Duo.S.screen === 'camLive'", timeout=20000)
    check("second pairing works (re-pair without reloading either page)", True)

    # ---- bad input is rejected politely
    ctl.evaluate("Duo.goHome()")
    ctl.click("#btnController"); ctl.wait_for_function("Duo.offerUrl().length > 50")
    ctl.evaluate("Duo.useAnswer('hello world')")
    check("garbage code gives an error message, not an exception", "not a pairing code" in ctl.inner_text("#toast"))
    ctl.evaluate("(t) => Duo.useAnswer(t)", ctl.evaluate("Duo.offerUrl()"))
    check("pasting the offer where the answer belongs is explained", "remote" in ctl.inner_text("#toast"))

    # ---- offline: the service worker serves the page without a network
    off_ctx = b.new_context(viewport=vp); off = off_ctx.new_page(); off.goto(BASE)
    off.wait_for_function("navigator.serviceWorker.controller || false", timeout=15000) if False else None
    off.evaluate("navigator.serviceWorker.ready.then(() => true)"); time.sleep(1.5)
    off.reload(); off.wait_for_function("!!navigator.serviceWorker.controller", timeout=10000)
    off_ctx.set_offline(True); off.reload()
    check("page loads offline from the service worker", off.is_visible("#btnController") and off.evaluate("typeof DuoPairing") == "object" and off.evaluate("caches.keys()").__len__() >= 1)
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
