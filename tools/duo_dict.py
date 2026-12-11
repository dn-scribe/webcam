#!/usr/bin/env python3
"""Regenerate the preset compression dictionary embedded in duo/pairing.js.

Run it after changing slim() in duo/pairing.js (both phones must have the same dictionary, i.e. the same page version):
    python tools/duo_dict.py            (needs: pip install playwright; a Chromium: set CHROMIUM=/path/to/chrome if Playwright's is not installed)
It starts two pages (a camera and a controller, each offering once) in headless Chromium (fake camera), captures their real slimmed SDPs and writes them
between the DICT-BEGIN / DICT-END markers. Prints the resulting code sizes."""
import http.server, json, os, re, socketserver, sys, threading
from pathlib import Path
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[1]
PAIRING = ROOT / "duo" / "pairing.js"
TMP = ROOT / "duo" / "_dictgen.html"
TMP.write_text('<!doctype html><meta charset="utf-8"><script src="vendor/fflate.js"></script><script src="vendor/qrcode.js"></script><script src="pairing.js"></script>')

class Quiet(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *a, **k): super().__init__(*a, directory=str(ROOT), **k)
    def log_message(self, *a): pass
srv = socketserver.TCPServer(("127.0.0.1", 0), Quiet); port = srv.server_address[1]
threading.Thread(target=srv.serve_forever, daemon=True).start()
URL = f"http://localhost:{port}/duo/_dictgen.html"

CANDS = "\n".join(f"a=candidate:1 1 udp {prio} {ip} {p} typ host" for prio, ip, p in [
    (2122260223, "192.168.43.1", 40000), (2122260223, "192.168.0.23", 51234), (2122260223, "192.168.1.101", 36001),
    (2122260223, "10.0.0.5", 45000), (2122194687, "172.20.10.2", 52000), (2122129151, "192.168.10.100", 33000),
    (2122262783, "0a1b2c3d-4e5f-6071-8293-a4b5c6d7e8f9.local", 54321)])

def run():
    launch = dict(args=["--use-fake-ui-for-media-stream", "--use-fake-device-for-media-stream"])
    if os.environ.get("CHROMIUM"): launch["executable_path"] = os.environ["CHROMIUM"]
    out = []
    with sync_playwright() as p:
        b = p.chromium.launch(**launch)
        a = b.new_context(permissions=["camera"]).new_page()                # has camera permission: real LAN addresses
        c = b.new_context().new_page()                                      # no permission: mDNS candidates, like a real remote
        a.goto(URL); c.goto(URL)
        TRACK = "navigator.mediaDevices.getUserMedia({video:true}).then(s => s.getVideoTracks()[0])"
        sdp = lambda pg, code: pg.evaluate("(c) => DuoPairing.unpack(c).sdp", code).replace("\r\n", "\n")
        # both directions: a controller offer answered by the camera, and a camera offer answered by the controller
        o = c.evaluate("DuoPairing.createOffer('controller').then(o => { window.__o = o; return o.code; })")
        an = a.evaluate(f"async (code) => {{ const t = await {TRACK}; return (await DuoPairing.createAnswer(code, t)).code; }}", o)
        out += [sdp(c, o), sdp(a, an)]
        o = a.evaluate(f"async () => {{ const t = await {TRACK}; const o = await DuoPairing.createOffer('camera', t); window.__o = o; return o.code; }}")
        an = c.evaluate("(code) => DuoPairing.createAnswer(code, null).then(a => a.code)", o)
        out += [sdp(a, o), sdp(c, an)]
        b.close()
    return out

try:
    sdps = run()
finally:
    TMP.unlink(missing_ok=True)
dict_text = CANDS + "\n" + "".join(sdps)
src = PAIRING.read_text()
src = re.sub(r"/\*DICT-BEGIN\*/.*?/\*DICT-END\*/", lambda m: "/*DICT-BEGIN*/\n  const DICT = " + json.dumps(dict_text) + ";\n  /*DICT-END*/", src, flags=re.S)
PAIRING.write_text(src)
print(f"dictionary written: {len(dict_text)} bytes")
