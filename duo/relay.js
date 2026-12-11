/* One-scan pairing helper: an encrypted "mailbox" on a public pub/sub relay (ntfy.sh by default).
 *
 * The phone that shows the QR code puts a random 128-bit key in the link (#WD1o.<offer>~<key>). The phone that scans
 * it builds its WebRTC answer, encrypts it with that key (AES-GCM) and drops it in a mailbox whose name is a hash of the
 * key; the first phone is listening on that mailbox, decrypts the answer and the two phones connect directly on the LAN.
 * The relay only ever sees an unreadable blob and a random topic name; it carries no video, photos or controls.
 * The key sits in the URL #fragment, which browsers never send to any server.
 *
 * Needs internet on both phones only for those few seconds (a hotspot phone's mobile data is normally enough).
 * Without it the page falls back to the second QR code (see app.js). Override the relay with `window.DUO_RELAY = 'https://…'`
 * (set before this script runs, e.g. by a self-hosting page or a test). */
(function (global) {
  'use strict';
  const DEFAULT_RELAY = 'https://ntfy.sh';
  const base = () => String(global.DUO_RELAY || DEFAULT_RELAY).replace(/\/+$/, '');
  const enc = new TextEncoder(), dec = new TextDecoder();

  const b64u = (u8) => {
    let s = ''; for (let i = 0; i < u8.length; i++) s += String.fromCharCode(u8[i]);
    return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };
  const unb64u = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  const sha = async (text) => new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text)));

  const KEY_RE = /^[A-Za-z0-9_-]{22}$/;
  const newKey = () => b64u(crypto.getRandomValues(new Uint8Array(16)));
  const isKey = (k) => KEY_RE.test(String(k || ''));
  /** Mailbox name: a hash, so the topic does not reveal the key. */
  const topic = async (key) => 'duo-' + b64u(await sha('webcam-duo-topic|' + key)).slice(0, 22);
  const aesKey = async (key) => crypto.subtle.importKey('raw', await sha('webcam-duo-aes|' + key), 'AES-GCM', false, ['encrypt', 'decrypt']);

  async function seal(key, text) {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await aesKey(key), enc.encode(text)));
    const out = new Uint8Array(12 + ct.length); out.set(iv); out.set(ct, 12);
    return b64u(out);
  }
  /** -> the plain text, or null if it was not sealed with this key (garbage or someone else's message). */
  async function open(key, blob) {
    try {
      const u = unb64u(String(blob).trim());
      return dec.decode(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: u.slice(0, 12) }, await aesKey(key), u.slice(12)));
    } catch (e) { return null; }
  }

  /** Drop `text` (sealed) in the mailbox. Sent as text/plain, so the browser needs no CORS preflight. Rejects on any failure. */
  async function post(key, text, timeoutMs = 8000) {
    const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      const r = await fetch(`${base()}/${await topic(key)}`, { method: 'POST', body: await seal(key, text), signal: ctl.signal, cache: 'no-store' });
      if (!r.ok) throw new Error('relay answered ' + r.status);
    } finally { clearTimeout(t); }
  }

  /** Listen on the mailbox; calls onText(plain) for each message that decrypts. Returns {close()}. EventSource reconnects by itself. */
  async function listen(key, onText, onState) {
    const url = `${base()}/${await topic(key)}/sse?since=all`;
    let es = null, closed = false;
    try {
      es = new EventSource(url);
      es.onopen = () => onState && onState('open');
      es.onerror = () => onState && onState('error');
      es.onmessage = async (ev) => {
        try {
          const m = JSON.parse(ev.data);
          if (m.event && m.event !== 'message') return;
          const plain = await open(key, m.message);
          if (plain != null && !closed) onText(plain);
        } catch (e) { /* not for us */ }
      };
    } catch (e) { onState && onState('error'); }
    return { close() { closed = true; try { es && es.close(); } catch (e) { /* ignore */ } } };
  }

  global.DuoRelay = { newKey, isKey, topic, seal, open, post, listen, base };
})(window);
