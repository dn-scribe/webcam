#!/usr/bin/env python3
"""Regenerate the preset compression dictionary embedded in duo/pairing.js.

Run it after changing slim() in duo/pairing.js (both phones must have the same dictionary, i.e. the same page version):
    python tools/duo_dict.py            (needs: pip install playwright; a Chromium: set CHROMIUM=/path/to/chrome if Playwright's is not installed)
It starts a controller and a camera page in headless Chromium (fake camera), captures their real slimmed SDPs and writes them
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
    with sync_playwright() as p:
        b = p.chromium.launch(**launch)
        ctl = b.new_context().new_page()                                   # no camera permission: mDNS candidates, like a real controller
        cam = b.new_context(permissions=["camera"]).new_page()
        ctl.goto(URL); cam.goto(URL)
        offer = ctl.evaluate("DuoPairing.createOffer().then(o => { window.__o = o; return o.code; })")
        answer = cam.evaluate("""async (code) => { const s = await navigator.mediaDevices.getUserMedia({video:true});
            const a = await DuoPairing.createAnswer(code, s.getVideoTracks()[0]); return a.code; }""", offer)
        o_sdp = ctl.evaluate("(c) => DuoPairing.unpack(c).sdp", offer).replace("\r\n", "\n")
        a_sdp = cam.evaluate("(c) => DuoPairing.unpack(c).sdp", answer).replace("\r\n", "\n")
        b.close()
        return o_sdp, a_sdp

try:
    o_sdp, a_sdp = run()
finally:
    TMP.unlink(missing_ok=True)
dict_text = CANDS + "\n" + o_sdp + a_sdp
src = PAIRING.read_text()
src = re.sub(r"/\*DICT-BEGIN\*/.*?/\*DICT-END\*/", lambda m: "/*DICT-BEGIN*/\n  const DICT = " + json.dumps(dict_text) + ";\n  /*DICT-END*/", src, flags=re.S)
PAIRING.write_text(src)
print(f"dictionary written: {len(dict_text)} bytes")
