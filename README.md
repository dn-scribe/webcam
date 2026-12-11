# IP Webcam — phone camera on your LAN, driven from Python

Turn an Android phone into a LAN camera and control it from a Python app, a browser, `curl` or the command line: live view, camera settings, snapshots, recording, and downloading what the phone has saved. One Python **hub**, two interchangeable phone clients:

* **Web app (PWA)**: just a web page, nothing to build, installable and fully offline after the first load. Open it on the phone: https://dn-scribe.github.io/webcam/
* **Android app** (native Java, `android/`): a real background webcam that keeps running with the screen locked. See [Which phone client should I use?](#which-phone-client-should-i-use)
* **Two phones, no PC:** [phone ⇄ phone camera](#-two-phones-no-pc-phone--phone-camera): one phone is the camera, the other the remote (live view, snapshots, zoom). Just a web page: https://dn-scribe.github.io/webcam/duo/
* **Protocol & design details:** [docs/SPEC.md](docs/SPEC.md) · **Android app:** [docs/ANDROID.md](docs/ANDROID.md)

## 📱⇄📷 Two phones, no PC (phone ⇄ phone camera)

<img src="docs/duo-qr.svg" alt="QR code for https://dn-scribe.github.io/webcam/duo/" width="190" align="right">

Use a second phone as a **remote-controlled camera**: one phone is the camera, the other is the remote with live view, **snapshots** and **zoom** (when the camera supports it). It is a single web page — no PC, no hub, no server, no account, no app to install. Scan the QR code (or open **https://dn-scribe.github.io/webcam/duo/**) on **both** phones.

1. Put both phones on the same network — easiest: switch on the **hotspot** on one phone and join it with the other (any shared Wi-Fi works too).
2. On the first phone open the page and press **📷 This phone is the camera** (or **📱 …the remote**). A QR code appears.
3. On the second phone scan it with **any QR scanner or its camera app**. The page opens and **connects by itself** — one scan, nothing to scan back. (The phone that scans automatically takes the other role.)
4. Connected: live video, 📷 snapshots (saved on the remote, full sensor size or a fast ≤1920 px copy), 🔍 zoom slider + pinch, torch, switch camera.

How it works: the QR carries the WebRTC connection details (~280 characters) plus a random key. The scanning phone sends its half back **once, AES-encrypted with that key, through a public relay mailbox ([ntfy.sh](https://ntfy.sh))**, so both phones need internet for those few seconds (a hotspot phone's mobile data is enough). The relay only sees an unreadable blob; the key never leaves the QR code. After that, video and photos flow **directly phone-to-phone** over the LAN, encrypted (DTLS), and nobody on the network can join without having seen the code. **No internet at all?** The page falls back to a second QR code that you scan back (**Pair offline**). Install the page (**Install**, or *Add to Home screen*) once and it also works with no internet at all, e.g. on a hotspot with no data.

**Limits:** the camera phone must keep the page open with the screen on (a web page cannot run with the screen locked: use the **Dim** button, and plug it in; for a real always-on camera use the [Android app](#which-phone-client-should-i-use)). Both phones must be on the same network without "client/AP isolation" and without a VPN. Zoom/torch appear only if the camera exposes them. To reconnect after a drop, pair again (both phones show a fresh code; scan either). Design, protocol and troubleshooting: [docs/DUO.md](docs/DUO.md).

## How it works

```
 Python hub  (listens on a port, has a name)  <──── wss:// (or ws://) ────  Phone: web app (PWA) or Android app
      │  Python API · CLI · HTTP API · browser viewer                      (camera, connects out)
```

A web page can't listen on a port (and the Android app follows the same design), so the roles are inverted: the **hub** (`python/webcam_hub.py`) listens, and each phone connects *out* to it and becomes a named **camera**. For the web app TLS can't be dropped: the browser only allows camera access over HTTPS, and a page served over HTTPS may only open `wss://` sockets (the Android app has no such limit). Everything else is optional — **no token and no pairing by default**.

## Which phone client should I use?

The hub is the same for both; pick the client per phone. The Android app and the web app can even be mixed on one hub.

| | **Web app (PWA)** | **Android app** (native Java) |
|---|---|---|
| **Use it when** | You want to try it now, or the phone is just a temporary camera, or it isn't Android | The phone is a permanent / unattended webcam |
| **Install** | Open https://dn-scribe.github.io/webcam/ → *Install app*. Nothing to build | Build an APK with `make` (JDK 17 + Android SDK downloaded by `make sdk`) and install over `adb` |
| **Keeps running with the screen off / in the background** | **No**: the browser suspends the page (it holds a screen wake lock, so keep it open and awake) | **Yes**: foreground service, wake + Wi-Fi locks, notification with *Stop* |
| **Connecting to the hub** | Needs the hub's CA installed, or accept the certificate warning once, or the `--no-tls` plus Chrome-flag route | Accepts the hub certificate on the LAN; plain `ws://` also works; nothing to install on the phone |
| **Finding the hub** | LAN scan, only with the CA trusted; otherwise type the address | LAN scan always works (re-finds the hub if its IP changes) |
| **Updates** | Automatic from GitHub Pages (service worker); works offline after the first load | Rebuild and `make install`; version number shared with the web app |
| **Photos** | `ImageCapture` / video frame, cropped to the chosen aspect | Camera2 JPEG at full sensor size, cropped to the chosen aspect; while recording, from stream frames |
| **Clips** | H.264 mp4 or VP9 webm, bitrate 1–10 Mbps; cropped to the aspect in software | H.264 (or H.265); uses the nearest aspect the camera encodes natively (no software crop); `codec: vp9` ignored |
| **Camera controls** | Whatever the browser exposes (zoom, torch, exposure, focus, white balance…) | Zoom, torch, exposure compensation, plus orientation; fewer than the browser-exposed set |
| **Needs** | Chrome (or a Chromium browser) on the phone; the camera needs HTTPS or `localhost` | Android 8.0+ |
| **Maturity** | Used on a Samsung Galaxy A14 against the hub: snapshot, live stream and recording verified | Compiles; protocol code tested against the hub; **not yet run on a phone** |

Details: [web app features](#the-web-app-pwa) · [Android app](docs/ANDROID.md) · [protocol](docs/SPEC.md).

## Quick start: Android app (background webcam)

A native app with the same protocol, so the hub, CLI, HTTP API and viewer work unchanged. It keeps streaming with the screen locked and other apps in front, and needs no Chrome, no CA install and no Chrome flag. Builds with plain `make` (JDK 17+, python3, internet for the first build); requires Android 8.0+ (API 26).

```bash
pip install -r python/requirements.txt
python python/webcam_hub.py --open       # 1. start the hub (terminal 1)

make sdk                                 # 2. once: Android command-line tools + platform 34 + build-tools
make dev                                 #    build + install + provision (permissions, battery whitelist, background appops) + start   [ADB_FLAGS="-s SERIAL"]
make watch                               #    optional babysitter: restarts the app from the PC if the camera service goes away
make phone-info logs shot lock wake kill #    debugging helpers (see `make help`)
make check                               #    compile-check against the Android API (no SDK needed)
make test-protocol                       #    the app's real protocol code vs the real hub (no SDK/phone needed)
```
The phone finds the hub on the LAN by itself and accepts the hub's certificate there (plain `ws://` works too). For unattended use: plug it in, run `make provision`, allow “unrestricted battery use” in the phone's settings, and optionally leave `make watch` running.

**Status:** the app compiles and its protocol code is tested against the hub, but it has **not been run on a phone yet**; the web app below is the one verified on a device. The first on-device session, the known risks and the roadmap are in [docs/TODO.md](docs/TODO.md); details in [docs/ANDROID.md](docs/ANDROID.md).

## Quick start: web app (PWA)

```bash
pip install -r python/requirements.txt
python python/webcam_hub.py
```

1. **Once per phone, make it trust the hub** (pick one):
   * **Install the hub's CA (recommended).** Download `https://<hub-ip>:8765/ca.crt` on the phone and install it (Android: *Settings → Security → Encryption & credentials → Install a certificate → CA certificate*). No certificate warnings ever, and the app can find the hub by itself. The CA is name-constrained to private IP ranges, and the hub re-issues its certificate automatically if its IP changes.
   * **Or accept the warning:** open `https://<hub-ip>:8765/` once and proceed. (No auto-discovery with this option: type the hub address.)
2. **Open the app** on the phone and install it (*Install app* in the App panel). It looks for the hub on the LAN by itself. Optionally name the phone (**Camera name**, e.g. `kitchen`).
3. **Use it** — browser viewer (`python python/webcam_hub.py --open`), CLI prompt, Python, or `curl` (below).

Without a CA the phone can still connect to a known address (type it, or use the link/QR the hub prints); only *scanning* needs the trusted certificate.

## Plain HTTP mode (no certificates, no CA, no red icon)

Can the LAN just use `http://`? Not out of the box: Chrome only allows the camera (and service workers) on a *secure context*, and `http://192.168.x.x` isn't one; a GitHub Pages (HTTPS) page also can't open a plain `ws://` socket. The way round is to serve the app from the hub over HTTP and tell Chrome on each phone, once, to treat that origin as secure:

```bash
python python/webcam_hub.py --no-tls            # implies --serve-app
```
1. On the phone open `chrome://flags/#unsafely-treat-insecure-origin-as-secure`, add `http://<hub-ip>:8765` (the hub prints it), set **Enabled**, tap **Relaunch**.
2. Open `http://<hub-ip>:8765/` (not the GitHub page). The app connects with plain `ws://`, no certificates anywhere; scanning, naming, viewer, library and downloads all work as before.

Trade-offs: traffic on your LAN is unencrypted (use a token on shared networks); the flag must match the hub's address, so give the PC a fixed/reserved IP; the app is served by the hub, so it isn't the GitHub Pages copy (no auto-update from Pages, and offline use depends on the hub being reachable the first time). Prefer the default HTTPS mode unless certificates are the thing you want to avoid.

## Naming: each side selects the other by name

| Name of | Set in | Used for |
|---|---|---|
| **Hub** | `--name office` (default: host name), `Hub(name=…)` | The phone's **Hub name** field picks the hub among several on the LAN (exact / substring / glob, e.g. `lab*`) and re-finds it if its IP changes. Shown in the app status bar and viewer header; carried in the connect link (`&hubname=`) |
| **Camera** (phone) | **Camera name** in the app (default `cam-xxxx`) | Python/CLI/HTTP/viewer pick a camera by name (exact, case-insensitive, substring or glob). Duplicate names get `-2`, `-3`… |

## The web app (PWA)

* **Camera screen (default):** the live view takes all the space that is left and the immediate controls are docked around it — status and ⚙ along the top; **Flip · Snap · Record · Download** in a row below the view (a column on the right in landscape); a one-line strip with zoom / torch / exposure / focus next to them. **Pinch the view to zoom.** ⛶ toggles browser full screen. Everything else (connection, camera settings, library, app) is in the ⚙ settings sheet, which opens by itself on first run.
* **Floating layout (optional):** *⚙ → App → Controls → Floating* lets you drag the toolbar and quick panel anywhere over the video and rotate them; positions are remembered (*Reset floating layout*).
* **WYSIWYG aspect ratio:** *Camera settings → Aspect ratio* (Camera default, 16:9, 4:3, 3:2, 1:1, 21:9). The preview is a frame with exactly the output aspect, and **photos, clips and the live stream are all cropped to that same frame** (the status bar shows the output size, plus the camera's size when it differs). The resolution you pick is the long edge, so `1920×1080` + 4:3 gives 1920×1440. The camera is asked for that exact mode first; if it can't deliver it, the app crops in software (preview, photos and — via a canvas pipeline — recordings), so what you see is always what you get. Photos are also cropped to the preview's aspect even when the sensor's native photo shape differs.
* **Camera settings:** camera device, video resolution (up to *Maximum available*; the app asks strictly first and warns if the camera delivers less), **photo size** (default *Maximum*: full-sensor stills via `ImageCapture`, falling back to a video frame; or ≈12/8/2 MP, or video-frame size), frame rate, microphone, plus every control the device reports (zoom, torch, exposure, focus, white balance, ISO, brightness, contrast, saturation, sharpness).
* **Recording:** quality 1–10 Mbps and codec (H.264 mp4 or smaller VP9 webm). Chunks are written to the phone's IndexedDB while recording (crash-safe, not held in RAM; interrupted recordings are recovered on the next launch).
* **Library:** snapshots and clips are stored on the phone and managed together: thumbnails, filter (All / Clips / Photos), tap to preview, rename, download, share, delete, **Select** for bulk actions, and **→ PC** to push files to the hub.
* **Live stream:** optional JPEG preview stream to the hub (fps / width / quality).
* **Connection panel:** hub address & port, hub name, camera name, optional token, scan range, **Find hub on LAN**, **Test connection** (explains why a connection fails), auto-reconnect.
* **App panel:** version, install, *Update / clear cache*.

## The hub

### CLI
```
python python/webcam_hub.py [options]
```
| Option | Meaning |
|---|---|
| `--port N` | Listening port (default 8765) |
| `--name NAME` | Hub name shown to phones (default host name) |
| `--token T` / `--token auto` | Require a shared secret (default: none — open) |
| `--allow-public` | Also accept clients outside private/LAN ranges (default: LAN only) |
| `--open` | Open the browser viewer on this machine |
| `--out DIR` | Folder for downloaded/pushed files (default `webcam-media`) |
| `--camera NAME` | Camera to act on |
| `--list` / `--pull` | Non-interactive: print / download the phone's library, then exit (`--kind photo\|video`, `--delete-after`, `--wait SEC`, `--all-cameras --expect N` for every camera into its own sub-folder) |
| `--cert F --key F` | Use your own certificate instead of the generated CA (e.g. from `mkcert`) |
| `--serve-app [DIR]` | Also serve the PWA from the hub (camera works; no offline install because of the certificate) |
| `--no-tls` | Plain HTTP / `ws://`, no certificates at all (implies `--serve-app`; needs a Chrome flag on each phone — see *Plain HTTP mode*) |
| `--quiet` | No banner/QR (scripts) |

Interactive prompt: `cams`, `use <camera>`, `state`, `snap [quality]`, `rec start|stop`, `stream on|off [fps]`, `set key=value …` (e.g. `res=1920x1080 fps=30 facing=user zoom=2 torch=true bitrate=low codec=vp9`), `frame`, `ls [photo|video]`, `get <#|name|latest|all>`, `pull`, `rm <#|name>`, `quit`.

### Python API
```python
from webcam_hub import Hub
hub = Hub(port=8765, name="office").start()
hub.wait_for_phone()                       # or wait_for_phone(camera="kitchen")

hub.cameras()                              # [{'name': 'kitchen', 'ip': ..., 'video': ..., 'recording': False}]
cam = hub.camera("kitchen")                # a view: every call below also works as cam.snapshot() etc.
hub.use("kitchen")                         # or set a default; or pass camera="gar*" to any call

hub.set(res="1920x1080", torch=True)       # any setting the app shows
jpeg = hub.snapshot()                      # bytes
hub.stream(True, fps=10); frame = hub.latest_frame(wait=2)       # preview JPEG
hub.rec_start(); ...; data, name = hub.rec_stop_and_fetch()

hub.library(kind=None)                     # photos/clips stored on the phone, newest first
hub.download("latest", "out_dir"); hub.download_all("out_dir", kind="video", delete_after=False)
hub.delete(items)                          # no confirmation!
hub.on_frame = lambda jpeg, camera: ...    # callbacks: on_frame, on_file(path, meta), on_camera(name, connected)
```
With several cameras connected, a call without `camera=`/`use()` raises `LookupError` listing the names.

### HTTP API (curl or any language)
```bash
curl -k "https://IP:8765/cameras"                              # connected cameras
curl -k "https://IP:8765/files?camera=kitchen"                 # JSON library listing
curl -k "https://IP:8765/files/photo/<id>" -o a.jpg            # one file (add &download=1 for save-as)
curl -k "https://IP:8765/files/latest?kind=video" -o clip.mp4
curl -k "https://IP:8765/files.zip?kind=photo" -o photos.zip   # or ?items=photo:ID,video:ID
curl -k "https://IP:8765/snapshot?quality=0.9" -o now.jpg      # fresh photo (also saved on the phone)
```
`?camera=NAME` selects a camera (default: the only one, or `use()`). With `--token`, add `?token=T` or `Authorization: Bearer T`. Downloads are size-verified and written via a `.part` file; `download_all` skips files already present and never overwrites a different file with the same name. (`-k` is only needed until the OS trusts the hub CA.)

## Browser viewer (mirror on the PC)

`python python/webcam_hub.py --open`, or open `https://localhost:8765/view` (`?token=T` if you use a token). It mirrors the phone: live view, Snap, Record, *Get last recording*, every camera/recording/stream setting (kept in sync both ways with the phone), a **Library** tab (thumbnails, per-file download, select → ZIP, *All as ZIP*, preview, delete) and a camera picker when several are connected (`/view?camera=kitchen` preselects). Keys: Space = snap, R = record. The phone's preview stream is switched on automatically while someone watches. From Python: `hub.open_viewer()`.

## Getting photos and clips to the PC

| Way | How |
|---|---|
| Browser viewer | Library tab |
| Phone app | Library → item or **Select** → **→ PC** (saved in the hub's `--out` folder) |
| CLI | `--pull --out photos --kind photo [--delete-after]`, or `ls` / `get` / `pull` / `rm` at the prompt |
| Python | `hub.library()`, `hub.download(...)`, `hub.download_all(...)` |
| HTTP | `/files`, `/files/<kind>/<id>`, `/files/latest`, `/files.zip` |

## Security

* The hub is **open by default**: anyone on your LAN can view the camera and fetch its files. On shared networks use `--token auto` (phones then need the token: the field in the app, or the link/QR the hub prints).
* Clients outside private ranges (RFC 1918, link-local, 100.64/10, loopback) are rejected unless `--allow-public`.
* The generated CA lives in `~/.webcam-hub/` (`ca.key` is private; keep it there). It can only vouch for private IPs and `localhost`.
* Don't expose the hub port to the internet.

## Versioning, offline, deploy

* The version lives in `version.js`; `python tools/bump.py patch|minor|major`, then push to `main`.
* CI (`.github/workflows/pages.yml`) deploys to GitHub Pages and stamps a build id, so every deploy refreshes installed apps (new service-worker cache, old caches deleted, page reloads). *App → Update / clear cache* forces it. Pages setup: *Settings → Pages → Source: GitHub Actions*.
* After the first load the app works with no internet.

## Troubleshooting

| Symptom | Likely cause / fix |
|---|---|
| Status flashes *connecting → offline*, "code 1006" in a few ms | The phone doesn't trust the hub certificate (or wrong IP/port). Use **Test connection**: it says whether the host is unreachable (firewall / other network) or refused. Install the CA or open `https://<hub-ip>:8765/` and accept once. The hub prints each request and TLS failure in its console |
| Want plain `http://` | See *Plain HTTP mode* (`--no-tls` + a Chrome flag) |
| Red “Not secure” icon next to the address in Chrome / the installed app (the hub still works) | Chrome flags any page that used a connection whose certificate was accepted by hand (the *accept the warning* route). Install the hub's CA as a **CA certificate** (not “VPN and app user certificate”), verify it under *Settings → Security → Encryption & credentials → Trusted credentials → User*, fully close and reopen Chrome/the app |
| *Find hub on LAN* finds nothing | The phone must trust the hub cert (CA install); same Wi-Fi (no guest/AP isolation); the hub's firewall must allow the port; type a **Scan range** if the app can't work out the network |
| Several hubs, wrong one chosen | Set the app's **Hub name** (or start hubs with distinct `--name`s) |
| `LookupError: several cameras connected` | Pass `camera="name"` or call `hub.use("name")` |
| Preview looked wider/narrower than the saved picture | Fixed in v0.7.3: the preview now shows exactly the output frame. Pick the *Aspect ratio* you want in *Camera settings*; the old "Fill" preview option was removed because it cropped the preview but not the photo |
| Photos are small (e.g. 480×640) | Snapshots are saved at whatever the camera delivers: check *Camera settings → Resolution* / *Photo size* (set *Maximum*); the app toasts "Camera delivers … below the … requested" when Android ignores the request, and the library caption shows each photo's pixel size. Browsers without `ImageCapture` fall back to a video frame, which is limited by the video resolution. Live-view frames (`latest_frame`, CLI `frame`) are deliberately small (stream width) — use `snapshot()` for full size |
| Web app: live view or recordings stay empty, screen dimmed with “Accidental touch protection” (Samsung) | The phone thinks it is in a pocket (proximity sensor covered, e.g. lying face-down or against a wall), so the page gets no camera frames. Uncover the sensor, or turn the setting off (*Settings → Display → Accidental touch protection*; over adb: `settings put system screen_off_pocket 0`). The recorder's state, track status and errors are in the camera's `recording.diag` (`state` in the hub) |
| Update not showing on the phone | *App → Update / clear cache* (needs the page reachable once) |
| Certificate rejected after the hub's IP changed | Restart the hub: it issues a new leaf certificate for the new IP; the installed CA stays valid |

## Limits

* The phone can't be the server, and for the web app TLS can't be removed (browser camera access requires HTTPS or `localhost`).
* A clip opened in the viewer, a ZIP, or an HTTP download is first fetched from the phone into the hub's memory; very large clips use that much RAM there (the Python API and `--pull` write straight to disk).
* Video is JPEG-per-frame for live view (simple, robust, bandwidth-heavy at high fps); recordings use the phone's H.264/VP9 encoder.
* Android may throttle the page when the screen is off; the app holds a screen wake lock while open.
* Camera controls depend on what the browser/device exposes. Not tested on iOS.

## Repository layout

```
android/  Makefile                  native Android app (foreground-service webcam) + its build and tests
index.html style.css app.js          PWA: UI, camera, library, hub client, LAN scan
sw.js manifest.webmanifest icons/    offline + install
version.js                           single source of the app version (+ CI build id)
duo/                                 phone ⇄ phone camera page (WebRTC, QR pairing), served at /duo/
python/webcam_hub.py                 hub: WSS server, CA, Python API, CLI, HTTP API
python/viewer.html                   browser viewer served by the hub
python/requirements.txt              websockets, cryptography, (qrcode)
tools/bump.py  tools/make_icons.py   version bump, icon generator
.github/workflows/pages.yml          deploy to GitHub Pages
docs/SPEC.md                         protocol and design
docs/ANDROID.md  docs/TODO.md        Android app: build, provisioning, debugging; TODO, risks, first device session
```
