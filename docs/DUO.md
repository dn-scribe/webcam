# Phone ⇄ phone camera (`duo/`)

A single static web page, served at **https://dn-scribe.github.io/webcam/duo/**, that turns two phones into a camera and a remote.
No hub, no server, no account. Everything after the pairing runs directly between the two phones.

```
   phone 1 (shows the QR)                                    phone 2 (scans it with ANY QR app)
   offer = camera OR remote, + random key k      ─── QR / link #WD1o.<offer>~<k> ──▶  page opens, takes the OTHER role
          │                                                                            │ answer = AES-GCM(k, SDP)
          │  ◀──────────────── relay mailbox (ntfy.sh topic = hash(k)) ──────────────  │ POST text/plain
          ╞═════════ WebRTC (DTLS-encrypted, host candidates on the LAN) ═════════╡
          │   video track (camera → remote)       data channel "ctl" (JSON + photo chunks)
```

## Why this shape
* A web page cannot listen on a port, so two *pages* need a rendezvous, and WebRTC needs a two-way exchange (each side needs the other's DTLS fingerprint and ICE credentials).
* **One scan = a relay mailbox.** The first half rides in the QR (the human is the rendezvous for that direction). The way back goes through a public pub/sub relay used as an encrypted mailbox ([`duo/relay.js`](../duo/relay.js)): topic `duo-` + hash(key), body = AES-GCM(key, answer SDP) as `text/plain` (no CORS preflight), read via Server-Sent Events (`/<topic>/sse?since=all`, so it does not matter which phone is faster). The key is in the URL `#fragment`, which no browser sends to a server. The relay sees an opaque blob and a random-looking topic; it carries no media. Messages that do not decrypt are ignored.
* **Offline fallback = the old two-QR flow.** If the relay is unreachable (no internet) or nothing connects within ~12 s, the scanning phone reveals its answer as a QR code and the first phone scans it (*Pair offline* › *Scan the other phone's code*, or paste). Everything works with no internet at all once the page is installed.
* **Roles come from the offer.** Whoever shows the QR chooses its own role. A camera offer is `sendonly` video, a remote offer is `recvonly`; the scanning phone reads that (`offerRole()`) and becomes the opposite. So "camera shows the code" and "remote shows the code" both work, with no menu on the second phone.
* On a hotspot / shared Wi-Fi both phones are on one subnet, so ICE needs no STUN/TURN (`iceServers: []`); host candidates are enough. Nothing but the pairing mailbox leaves the LAN.
* Both SDPs carry the other side's DTLS fingerprint, so the connection is authenticated by "I saw the code on the right phone": nobody else on the network can join, and nobody who merely sees the relay topic can read or forge an answer without the key.
* After a drop both phones show a fresh code in their own role; scan either one.

## Making the codes small enough to scan
A raw Chromium offer is ~5.8 KB (2 KB compressed). That is far too dense to scan between two phones. `duo/pairing.js` shrinks it to **~220 characters**:

| step | what |
|---|---|
| restrict codecs | VP8 + one constrained-baseline H.264 (drops rtx/red/fec and ~30 codec lines) |
| `slim()` | drops optional SDP lines (most RTP header extensions, `rtcp-fb` except nack/pli/transport-cc, `rtcp-xr`, `ice-options`, TCP and, normally, IPv6 candidates); keeps video-orientation, transport-cc and mid |
| normalise | constant `o=` id, candidate foundations, msid/cname → they carry no information |
| deflate with a **preset dictionary** | both phones share the dictionary (representative slimmed offers + answers in both directions, embedded in `pairing.js`) so the boilerplate costs almost nothing; only the ICE credentials, fingerprint and addresses remain |
| base64url | `WD1o.<…>` (offer) / `WD1a.<…>` (answer); the offer is also shown as `https://…/duo/#WD1o.<…>~<22-char relay key>` |

Measured (Chromium): offer code 217 chars, answer 207 chars; as QR codes about 61–65×61–65 (offer link incl. key) and 57×57 modules (the offline answer) (error correction M). A real rendered QR screenshot decodes to the exact text (tested).

If you change `slim()` run `python tools/duo_dict.py` to regenerate the dictionary, and bump the wire prefix (`WD1` → `WD2`) so old and new pages refuse each other with a clear message instead of failing in `inflate`. Both phones must load the same page version (the service worker updates it automatically).

## The page
Screens: **home** (camera / remote / scan / Photos), **pair** (this phone shows the QR + *Pair offline* scan/paste), **join** (this phone scanned a code: status, and the fallback answer QR only if the relay fails), **controller live** (video, shutter, zoom slider + pinch, torch, flip, full/fast photo size, photo strip, gallery), **camera live** (small preview, Dim, Stop).

QR scanning uses the browser's `BarcodeDetector` when present (Chrome on Android) and the vendored `jsQR` otherwise. QR drawing uses the vendored `qrcode-generator`. `fflate` does the deflate. All three are copied into `duo/vendor/` (licences alongside) so the page works offline.

### Data channel `ctl` (ordered, reliable)
| direction | message |
|---|---|
| controller → camera | `hello`, `ping {ts}`, `snap {id, q: 'max'\|'fast'}`, `set {zoom}` / `{torch}` / `{facing}` |
| camera → controller | `caps {zoom:{min,max,step,value}\|null, torch, flip, facing, w, h}`, `state {zoom, torch, facing}`, `photo {id,w,h,size,mime,chunks}` followed by `chunks` binary messages of ≤16 KiB (with back-pressure), `error {msg}`, `pong {ts}` |

* **Snapshot:** `max` uses `ImageCapture.takePhoto()` (full sensor size); `fast`, or browsers without `ImageCapture`, grab a frame from the live video (≤1920 px). The controller reassembles the chunks, checks the size and stores the photo in IndexedDB (`duo-photos`); the gallery offers Save (download), Share (Web Share, to put it in the phone's gallery) and Delete.
* **Zoom:** only offered when the camera track reports a `zoom` capability; the slider and pinch send `set {zoom}` (throttled) and the camera applies it with `applyConstraints({advanced:[{zoom}]})`. The controller shows what the camera actually applied.
* **Keep-alive:** the controller pings every 2 s; the UI shows the round-trip time, warns at 6 s of silence and gives up (back to pairing) at 15 s. A dropped link on either side returns both pages to the pairing screen.
* Both live screens hold a screen **wake lock**; the camera phone also has a **Dim** overlay (black, tap to wake) that saves power on OLED while the page stays visible.

## Limits and known gaps
* **The camera phone must keep the page open and the screen on.** Browsers mute camera tracks when a page is hidden or the screen locks. For an always-on camera use the Android app (`docs/ANDROID.md`).
* **Same network required**, without "AP/client isolation" and without a VPN on either phone (a VPN hides the LAN host candidates). The camera phone may be the hotspot or the client.
* The controller's own candidates are usually mDNS names (`xxxx.local`) because it never gets camera permission before creating the offer; that is fine, ICE learns its real address from the connectivity checks it sends to the camera phone's real address.
* The one-scan path needs **internet on both phones for a few seconds** and trusts a third-party relay for availability (not for secrecy). The default is ntfy.sh (anonymous rate limits apply; messages are cached ~12 h); point `window.DUO_RELAY` at a self-hosted ntfy to change it. Not tested against the live ntfy.sh from the build environment (only against a local mock with the same behaviour).
* Re-pairing is needed after a drop (both phones show a fresh code; scan either). A smarter "ICE restart over the still-open channel" is possible but not built.
* Video only (no audio), one controller per camera, one camera per controller, no recording yet.
* Safari/iOS and Firefox are untested (the SDP trimming is validated against Chromium; Chrome on Android is the target).
* Needs internet once to load the page; **Install** it to use it offline afterwards (its own service worker and cache, separate from the main app's).

## Troubleshooting
| symptom | cause / fix |
|---|---|
| "Not connected yet…" after the scan | phones on different networks, client isolation on the hotspot/router, or a VPN. Put both on the same hotspot/Wi-Fi and pair again |
| camera app opens the link but the page says the code is damaged | the page versions differ (old cached copy on one phone): reload both pages / reinstall the app |
| "Cannot reach the relay" / the scanning phone shows a second QR | no internet on one phone (hotspot data off?) or ntfy.sh blocked: scan the second QR from the first phone (*Pair offline*) |
| the second code is hard to scan | raise the camera phone's brightness, hold ~20–30 cm away, fill the frame; or press **Copy code** and paste it on the other phone (*Pair offline* › paste) |
| camera phone's preview freezes or goes black | the screen locked or another app took the camera; wake it, pair again |
| no zoom slider | the camera does not report zoom (common for front cameras and desktops) |
| photo takes a few seconds | full sensor size over Wi-Fi; switch **Full** to **Fast** in the bar |

## Tests
`make test-duo` (or `python duo/test/e2e.py`; `CHROMIUM=/path/to/chrome` if Playwright's browser is not installed) runs two Chromium "phones" with a fake camera and a **local mock of ntfy.sh**: the offer QR is rendered, screenshotted and decoded back to the exact link; the other phone opens it and both reach the live screens **with no second code**, in both directions (remote shows / camera shows); the relay saw exactly one `text/plain` message and nothing readable (no SDP, key or address); live video, full and fast snapshots, zoom and torch work; with the relay switched off the scanning phone reveals its answer QR, which decodes back and connects; the in-page scanner loop reads a QR from a live video frame; bad, forged and wrongly-keyed messages are ignored; the page loads offline and its caches coexist with the main app's. Screenshots go to `build/duo-shots/`.

**Not yet tried on real phones / a real hotspot.** What the test cannot show: how dense the QR codes feel on real screens and cameras, real hotspot connectivity (AP isolation, VPNs), Android Chrome's behaviour with `ImageCapture`, zoom and torch on real hardware, and what happens when the OS suspends the camera page.

## Ideas / TODO
- [ ] Try it on two real phones over a hotspot; tune QR size (error-correction level, dictionary) if scanning is fiddly.
- [ ] Reconnect without re-scanning (ICE restart over the open channel; camera keeps its offer).
- [ ] Audio, recording on the controller (`MediaRecorder` on the received stream) or on the camera, more camera controls (exposure, focus, resolution) from `caps`.
- [ ] Offline one-scan: the native Android app could serve the pairing on the hotspot IP (`http://<hotspot-ip>:8765/…`), removing the need for any relay/internet.
- [ ] Verify against the live ntfy.sh on real phones.
- [ ] Hand-off to the hub: let a camera phone join a Python hub later (same page, `wss://`).
