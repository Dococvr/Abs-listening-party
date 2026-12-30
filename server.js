#!/usr/bin/env node
/*
 * Audiobookshelf Listening Party
 * Zero-dependency Node server: proxies Audiobookshelf (no CORS issues),
 * keeps ABS tokens server-side in memory, syncs rooms over SSE + POST.
 */
'use strict';
const http = require('http');
const https = require('https');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

const PORT = parseInt(process.env.PORT || '8080', 10);
const DEFAULT_ABS_URL = (process.env.ABS_URL || '').replace(/\/+$/, '');
const PUBLIC_URL = (process.env.PUBLIC_URL || '').trim().replace(/\/+$/, '');
const PUBLIC_DIR = path.join(__dirname, 'public');
// Persistent book-club rooms live in a JSON file beside server.js
// (override with ROOMS_FILE). It holds room/book/member/checkpoint
// data only — never passwords or Audiobookshelf tokens.
const ROOMS_FILE = process.env.ROOMS_FILE || path.join(__dirname, 'rooms.json');

// Audiobook-themed profile pictures: a fixed emoji whitelist, chosen at
// login (and changeable in-room). Anything not on this list is ignored,
// so a client can never inject arbitrary text/markup as an "avatar".
// null means "no avatar" — the client falls back to the initial letter.
const AVATARS = ['🎧','📚','🔖','🦉','🐉','🚀','🏰','🔮','🗡️','🐙','🦊','🐺','🦁','🐸','🌙','⭐','🍄','🕯️','🗝️','🧭'];
function validAvatar(v) { return AVATARS.includes(v) ? v : null; }

const sessions = new Map(); // sid -> { sid, absUrl, token, refreshToken, username, avatar, createdAt, refreshPromise }
const rooms = new Map();    // code -> room (persistent book clubs, see below)
/* ---------- Persistent book-club rooms ---------- */
// A room is a book club, like a group chat: it stays open on disk until
// the host closes it fully or the last member leaves. Members are keyed
// by their Audiobookshelf identity (server URL + username), so signing
// in again — even after a server restart — rejoins the same membership
// with checkpoint intact. Presence (online/session) is runtime-only and
// is never persisted; playback always restores paused.
let persistTimer = null;
function memberKey(absUrl, username) { return String(absUrl || '') + '|' + String(username || ''); }
function serializeRooms() {
  return {
    version: 1,
    rooms: [...rooms.values()].map(room => ({
      code: room.code,
      name: room.name || '',
      hostId: room.hostId,
      mode: room.mode === 'catchup' ? 'catchup' : 'live',
      createdAt: room.createdAt,
      lastActivity: room.lastActivity,
      members: [...room.participants.values()].map(part => ({
        id: part.id, name: part.name, username: part.username || '',
        absUrl: part.absUrl || '', avatar: part.avatar || null,
        checkpoint: part.checkpoint || null, catchUp: part.catchUp || null,
        joinedAt: part.joinedAt || room.createdAt, lastSeenAt: part.lastSeenAt || null,
      })),
      state: {
        book: room.state.book, position: currentPosition(room),
        playing: false, speed: room.state.speed, updatedAt: room.state.updatedAt,
      },
    })),
  };
}
function persistRooms() {
  if (persistTimer) { clearTimeout(persistTimer); persistTimer = null; }
  try {
    fs.mkdirSync(path.dirname(ROOMS_FILE), { recursive: true });
    const tmp = ROOMS_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(serializeRooms(), null, 2));
    fs.renameSync(tmp, ROOMS_FILE); // atomic replace
  } catch (e) { console.error('Could not save rooms to', ROOMS_FILE, '-', e.message); }
}
function schedulePersist() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => { persistTimer = null; persistRooms(); }, 500);
  if (persistTimer.unref) persistTimer.unref();
}
function loadRooms() {
  let raw;
  try { raw = fs.readFileSync(ROOMS_FILE, 'utf8'); }
  catch { return; } // no file yet: first run
  let data;
  try { data = JSON.parse(raw); }
  catch (e) {
    const backup = ROOMS_FILE + '.corrupt-' + Date.now();
    try { fs.renameSync(ROOMS_FILE, backup); } catch {}
    console.error('rooms file was unreadable; moved to', backup, '-', e.message);
    return;
  }
  const list = Array.isArray(data) ? data : (data && data.rooms);
  if (!Array.isArray(list)) return;
  for (const r of list) {
    if (!r || !r.code || !Array.isArray(r.members) || !r.members.length) continue;
    const participants = new Map();
    for (const m of r.members) {
      if (!m || !m.id || !m.username) continue;
      participants.set(m.id, {
        id: m.id, name: m.name || m.username, username: m.username,
        absUrl: m.absUrl || '', avatar: validAvatar(m.avatar),
        sessionId: null, status: 'ready', online: false, offlineSince: null,
        catchUp: m.catchUp || null, checkpoint: m.checkpoint || null,
        joinedAt: m.joinedAt || r.createdAt || Date.now(), lastSeenAt: m.lastSeenAt || null,
      });
    }
    if (!participants.size) continue;
    const st = r.state || {};
    rooms.set(String(r.code).toUpperCase(), {
      code: String(r.code).toUpperCase(), name: r.name || '',
      hostId: participants.has(r.hostId) ? r.hostId : [...participants.keys()][0],
      mode: r.mode === 'catchup' ? 'catchup' : 'live',
      createdAt: r.createdAt || Date.now(), lastActivity: r.lastActivity || r.createdAt || Date.now(),
      participants, sseClients: new Set(), lastCatchUpAt: 0, catchUpPromise: null,
      state: { book: st.book || null, position: Number(st.position) || 0, playing: false,
        speed: Number(st.speed) || 1, updatedAt: st.updatedAt || Date.now() },
    });
  }
  if (rooms.size) console.log('Restored', rooms.size, 'book club(s) from', ROOMS_FILE);
}
const loginFails = new Map(); // ip -> { count, firstAt } — brute-force brake
const LOGIN_MAX_FAILS = 10;
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
function clientIp(req) {
  // Behind a Cloudflare Tunnel the real visitor IP arrives in these headers.
  return String(req.headers['cf-connecting-ip'] || req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown').split(',')[0].trim();
}
function loginBlocked(ip) {
  const f = loginFails.get(ip);
  if (!f) return false;
  if (Date.now() - f.firstAt > LOGIN_WINDOW_MS) { loginFails.delete(ip); return false; }
  return f.count >= LOGIN_MAX_FAILS;
}
function noteLoginFail(ip) {
  const f = loginFails.get(ip);
  if (!f || Date.now() - f.firstAt > LOGIN_WINDOW_MS) loginFails.set(ip, { count: 1, firstAt: Date.now() });
  else f.count++;
}

const rand = (n) => crypto.randomBytes(n).toString('hex');
function roomCode() {
  const chars = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
  let c;
  do { c = Array.from(crypto.randomBytes(6), b => chars[b % chars.length]).join(''); }
  while (rooms.has(c));
  return c;
}
function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}
function getSession(req) {
  const sid = parseCookies(req).lp_session;
  // Return the stored object itself so refreshed tokens persist.
  return sid && sessions.has(sid) ? sessions.get(sid) : null;
}
/* ---------- Share-link origin ---------- */
// The host usually views the party at localhost while friends need the
// public tunnel address, so invite links should not blindly use the
// browser's origin. PUBLIC_URL wins if set; otherwise look for a running
// cloudflared Quick Tunnel via its loopback metrics server, which serves
// {"hostname":"words.trycloudflare.com"} at /quicktunnel (default port
// 20241, incrementing if taken). Loopback only, short timeouts, cached.
let shareUrlCache = null; // { at, value: { shareOrigin, source } }
let shareUrlPromise = null;
function probeQuickTunnel(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port, path: '/quicktunnel', timeout: 300 }, (resp) => {
      let size = 0; const chunks = [];
      resp.on('data', c => { size += c.length; if (size <= 8192) chunks.push(c); });
      resp.on('end', () => {
        if (resp.statusCode !== 200) return resolve(null);
        try {
          const hostname = String(JSON.parse(Buffer.concat(chunks).toString('utf8')).hostname || '').toLowerCase();
          resolve(/^[a-z0-9-]+\.trycloudflare\.com$/.test(hostname) ? hostname : null);
        } catch { resolve(null); }
      });
    });
    req.on('timeout', () => req.destroy());
    req.on('error', () => resolve(null));
  });
}
function getShareUrl() {
  if (/^https?:\/\//i.test(PUBLIC_URL)) {
    return Promise.resolve({ shareOrigin: PUBLIC_URL, source: 'env' });
  }
  if (shareUrlCache && Date.now() - shareUrlCache.at < 30000) {
    return Promise.resolve(shareUrlCache.value);
  }
  if (!shareUrlPromise) {
    shareUrlPromise = Promise.all([20241, 20242, 20243, 20244, 20245].map(probeQuickTunnel))
      .then((hostnames) => {
        const hostname = hostnames.find(Boolean);
        const value = hostname
          ? { shareOrigin: 'https://' + hostname, source: 'cloudflared' }
          : { shareOrigin: null, source: null };
        shareUrlCache = { at: Date.now(), value };
        return value;
      })
      .finally(() => { shareUrlPromise = null; });
  }
  return shareUrlPromise;
}
function sendJson(res, status, obj, extraHeaders) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body), ...(extraHeaders || {}) });
  res.end(body);
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', c => { size += c.length; if (size > 1024 * 1024) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); }
      catch { reject(new Error('invalid JSON')); }
    });
    req.on('error', reject);
  });
}

/* ---------- Audiobookshelf proxy helpers ---------- */
// ABS auth shapes: v2 legacy login returns user.token. Since v2.26 (and
// required in v3, which removed legacy tokens) login returns a short-lived
// JWT access token plus a refresh token, in user.accessToken /
// user.refreshToken or at the top level depending on version. Parse all.
function extractTokens(json) {
  if (!json || typeof json !== 'object') return {};
  const u = (json.user && typeof json.user === 'object') ? json.user : {};
  return {
    accessToken: u.accessToken || json.accessToken || u.token || json.token || null,
    refreshToken: u.refreshToken || json.refreshToken || null,
  };
}
function rawAbsRequest(session, method, absPath, body, extraHeaders) {
  return new Promise((resolve, reject) => {
    let url;
    try { url = new URL(session.absUrl + absPath); } catch { return reject(new Error('bad ABS url')); }
    const lib = url.protocol === 'https:' ? https : http;
    const payload = body != null ? JSON.stringify(body) : null;
    const req = lib.request(url, {
      method,
      headers: {
        ...(session.token ? { Authorization: 'Bearer ' + session.token } : {}),
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        ...(extraHeaders || {}),
      },
      timeout: 30000,
    }, (resp) => {
      const chunks = [];
      resp.on('data', c => chunks.push(c));
      resp.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* non-JSON */ }
        resolve({ status: resp.statusCode, json, text, headers: resp.headers });
      });
    });
    req.on('timeout', () => req.destroy(new Error('ABS request timed out')));
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}
// Refresh the access token once; concurrent callers share the in-flight
// promise so rotation doesn't stampede. Returns true on success.
function refreshSession(session) {
  if (!session.refreshToken) return Promise.resolve(false);
  if (session.refreshPromise) return session.refreshPromise;
  session.refreshPromise = (async () => {
    try {
      const r = await rawAbsRequest({ absUrl: session.absUrl, token: null }, 'POST', '/auth/refresh', null, {
        'x-refresh-token': session.refreshToken,
        'x-return-tokens': 'true',
      });
      if (r.status !== 200) return false;
      const t = extractTokens(r.json);
      if (!t.accessToken) return false;
      session.token = t.accessToken;
      if (t.refreshToken) session.refreshToken = t.refreshToken; // rotation
      return true;
    } catch { return false; }
    finally { session.refreshPromise = null; }
  })();
  return session.refreshPromise;
}
async function absRequest(session, method, absPath, body, extraHeaders) {
  const r = await rawAbsRequest(session, method, absPath, body, extraHeaders);
  if (r.status === 401 && session.refreshToken && await refreshSession(session)) {
    return rawAbsRequest(session, method, absPath, body, extraHeaders);
  }
  return r;
}
// Stream a binary ABS response (audio file / cover) through, forwarding Range.
// absPath must not carry a token; the current token is appended per attempt
// so a refresh-and-retry uses the new one.
function absStream(session, absPath, req, res, retried) {
  let url;
  try { url = new URL(session.absUrl + absPath); } catch { return sendJson(res, 400, { error: 'bad ABS url' }); }
  url.searchParams.set('token', session.token || '');
  const lib = url.protocol === 'https:' ? https : http;
  const headers = { Authorization: 'Bearer ' + session.token };
  if (req.headers.range) headers.Range = req.headers.range;
  const upstream = lib.request(url, { method: 'GET', headers, timeout: 60000 }, (resp) => {
    if (resp.statusCode === 401 && !retried && session.refreshToken) {
      resp.resume(); // drain before retry; nothing sent to client yet
      resp.on('end', async () => {
        if (await refreshSession(session)) absStream(session, absPath, req, res, true);
        else if (!res.headersSent) sendJson(res, 502, { error: 'Audiobookshelf session expired — sign in again' });
      });
      return;
    }
    const out = {};
    for (const h of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'cache-control']) {
      if (resp.headers[h]) out[h] = resp.headers[h];
    }
    if (!out['accept-ranges']) out['accept-ranges'] = 'bytes';
    res.writeHead(resp.statusCode, out);
    resp.pipe(res);
  });
  upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
  upstream.on('error', () => { if (!res.headersSent) sendJson(res, 502, { error: 'could not reach Audiobookshelf' }); else res.end(); });
  req.on('close', () => upstream.destroy());
  upstream.end();
}
// Cover proxy. Ask ABS for an explicit JPEG at a bounded width: with no
// format, ABS negotiates from Accept headers and may attempt a WebP
// conversion that fails on some servers (seen on v3), leaving broken images.
// If the converted image fails (non-200 or non-image), retry once with
// raw=1 to get the original cover file untouched.
function absCover(session, itemId, width, req, res, state) {
  state = state || { attempt: 0, refreshed: false };
  const params = state.attempt === 0
    ? new URLSearchParams({ format: 'jpeg', width: String(width) })
    : new URLSearchParams({ raw: '1' });
  let url;
  try { url = new URL(session.absUrl + `/api/items/${encodeURIComponent(itemId)}/cover?${params}`); }
  catch { return sendJson(res, 400, { error: 'bad ABS url' }); }
  url.searchParams.set('token', session.token || '');
  const lib = url.protocol === 'https:' ? https : http;
  const headers = { Authorization: 'Bearer ' + session.token, Accept: 'image/jpeg,image/png,image/*' };
  const upstream = lib.request(url, { method: 'GET', headers, timeout: 30000 }, (resp) => {
    const type = String(resp.headers['content-type'] || '');
    if (resp.statusCode === 401 && !state.refreshed && session.refreshToken) {
      resp.resume();
      resp.on('end', async () => {
        if (await refreshSession(session)) absCover(session, itemId, width, req, res, { attempt: state.attempt, refreshed: true });
        else if (!res.headersSent) sendJson(res, 502, { error: 'Audiobookshelf session expired — sign in again' });
      });
      return;
    }
    if (resp.statusCode !== 200 || !type.startsWith('image/')) {
      resp.resume(); // drain; nothing sent to client yet
      resp.on('end', () => {
        if (state.attempt === 0) return absCover(session, itemId, width, req, res, { attempt: 1, refreshed: state.refreshed });
        if (!res.headersSent) sendJson(res, 404, { error: 'no cover available' });
      });
      return;
    }
    const out = { 'content-type': type, 'cache-control': 'private, max-age=3600' };
    if (resp.headers['content-length']) out['content-length'] = resp.headers['content-length'];
    res.writeHead(200, out);
    resp.pipe(res);
  });
  upstream.on('timeout', () => upstream.destroy(new Error('timeout')));
  upstream.on('error', () => {
    if (state.attempt === 0 && !res.headersSent) return absCover(session, itemId, width, req, res, { attempt: 1, refreshed: state.refreshed });
    if (!res.headersSent) sendJson(res, 502, { error: 'could not reach Audiobookshelf' }); else res.end();
  });
  req.on('close', () => upstream.destroy());
  upstream.end();
}
/* ---------- Book metadata details (series / narrator / year) ---------- */
// ABS gives series in two shapes depending on the endpoint:
//   expanded item:  metadata.series = [{ id, name, sequence }, ...]
//   minified item:  metadata.seriesName = "Expeditionary Force #3"
// (seriesName can also be a bare name with no "#n", and a book can be in
// more than one series.) Normalise both to [{ name, sequence }] where
// sequence is a display string ("3", "2.5") or null when unknown.
function cleanSequence(v) {
  if (v == null) return null;
  const s = String(v).trim().replace(/^#\s*/, '');
  if (!s) return null;
  const n = Number(s);
  // "3.0" -> "3", "2.50" -> "2.5"; leave ranges like "1-3" as-is.
  return Number.isFinite(n) ? String(n) : s;
}
function parseSeriesNameString(str) {
  // "Name #3" / "Name #2.5" / "Name" — also tolerate a trailing
  // "(Book 3)" style suffix some libraries carry in seriesName.
  const s = String(str || '').trim();
  if (!s) return null;
  let m = s.match(/^(.+?)\s*#\s*([0-9][0-9A-Za-z.\-]*)\s*$/);
  if (m) return { name: m[1].trim(), sequence: cleanSequence(m[2]) };
  m = s.match(/^(.+?)\s*\(\s*(?:book\s*)?#?\s*([0-9][0-9A-Za-z.\-]*)\s*\)\s*$/i);
  if (m) return { name: m[1].trim(), sequence: cleanSequence(m[2]) };
  return { name: s, sequence: null };
}
function extractSeries(meta) {
  const out = [];
  const push = (name, sequence) => {
    name = String(name || '').trim();
    if (!name) return;
    if (out.some(s => s.name.toLowerCase() === name.toLowerCase())) return;
    out.push({ name, sequence: cleanSequence(sequence) });
  };
  const raw = meta ? meta.series : null;
  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!entry) continue;
      if (typeof entry === 'string') { const p = parseSeriesNameString(entry); if (p) push(p.name, p.sequence); }
      else if (typeof entry === 'object') {
        // Expanded entries carry name+sequence; if the name itself has a
        // "#n" baked in and no sequence field, split it out.
        if (entry.sequence == null && entry.name && /#/.test(entry.name)) {
          const p = parseSeriesNameString(entry.name); if (p) { push(p.name, p.sequence); continue; }
        }
        push(entry.name, entry.sequence);
      }
    }
  } else if (raw && typeof raw === 'object') {
    push(raw.name, raw.sequence);
  } else if (typeof raw === 'string' && raw.trim()) {
    const p = parseSeriesNameString(raw); if (p) push(p.name, p.sequence);
  }
  if (!out.length && meta && meta.seriesName) {
    const p = parseSeriesNameString(meta.seriesName);
    if (p) push(p.name, p.sequence);
  }
  return out;
}
function nameList(v) {
  // ABS expanded metadata: authors/narrators are [{id,name}]; minified
  // uses authorName/narratorName strings. Accept either.
  if (Array.isArray(v)) return v.map(e => (typeof e === 'string' ? e : (e && e.name) || '')).map(s => s.trim()).filter(Boolean).join(', ');
  return typeof v === 'string' ? v.trim() : '';
}
function bookDetails(meta) {
  meta = meta || {};
  const series = extractSeries(meta);
  let year = meta.publishedYear != null ? String(meta.publishedYear).trim() : '';
  if (!/^\d{4}$/.test(year)) {
    const m = String(meta.publishedDate || '').match(/(\d{4})/);
    year = m ? m[1] : '';
  }
  return {
    author: meta.authorName || meta.author || nameList(meta.authors),
    narrator: meta.narratorName || meta.narrator || nameList(meta.narrators),
    series,
    seriesName: series.length ? series[0].name : '',
    seriesSequence: series.length ? series[0].sequence : null,
    publishedYear: year || null,
  };
}
// Picker order: series books grouped by series name, in sequence order
// (so #1, #2, #2.5, #3 …), then standalones by title. Sequence-less
// series entries sort after numbered ones within their series.
function seriesSortKey(it) {
  const s = (it.series && it.series[0]) || null;
  const seq = s && s.sequence != null ? parseFloat(s.sequence) : NaN;
  return {
    series: s ? s.name.toLowerCase() : null,
    seq: Number.isFinite(seq) ? seq : null,
    title: String(it.title || '').toLowerCase(),
  };
}
function sortPickerItems(items) {
  return items.sort((a, b) => {
    const ka = seriesSortKey(a), kb = seriesSortKey(b);
    if (ka.series && kb.series) {
      if (ka.series !== kb.series) return ka.series < kb.series ? -1 : 1;
      if (ka.seq != null && kb.seq != null && ka.seq !== kb.seq) return ka.seq - kb.seq;
      if (ka.seq != null && kb.seq == null) return -1;
      if (ka.seq == null && kb.seq != null) return 1;
    } else if (ka.series) return -1;
    else if (kb.series) return 1;
    return ka.title < kb.title ? -1 : ka.title > kb.title ? 1 : 0;
  });
}
function normalizeBook(item) {
  const media = (item && item.media) || {};
  const meta = media.metadata || {};
  const details = bookDetails(meta);
  const tracks = (media.tracks || []).map((t, i) => ({
    index: t.index != null ? t.index : i + 1,
    title: t.title || ('Track ' + (i + 1)),
    duration: Number(t.duration) || 0,
    ino: String(t.ino != null ? t.ino : ''),
    startOffset: Number(t.startOffset) || 0,
  })).sort((a, b) => a.index - b.index);
  // Compute start offsets if ABS didn't give usable ones
  let acc = 0;
  for (const t of tracks) { if (!t.startOffset && acc) t.startOffset = acc; acc = t.startOffset + t.duration; }
  // Anchor the timeline to the audio itself: position 0 is the start of
  // the first track and the book's duration is the end of the last track.
  // ABS's media.duration can disagree with the sum of its tracks, which
  // left the progress bar unable to reach 0 or 100%.
  const base = tracks.length ? tracks[0].startOffset : 0;
  if (base) for (const t of tracks) t.startOffset = Math.max(0, t.startOffset - base);
  const trackEnd = tracks.length
    ? Math.max(...tracks.map(t => t.startOffset + t.duration))
    : 0;
  const duration = trackEnd || Number(media.duration) || 0;
  const clampTime = v => Math.min(duration || v, Math.max(0, v - base));
  return {
    itemId: item.id,
    title: meta.title || 'Untitled',
    author: details.author,
    narrator: details.narrator,
    series: details.series,
    seriesName: details.seriesName,
    seriesSequence: details.seriesSequence,
    publishedYear: details.publishedYear,
    duration,
    tracks,
    chapters: (media.chapters || []).map(c => ({
      id: c.id,
      start: clampTime(Number(c.start) || 0),
      end: clampTime(Number(c.end) || 0),
      title: c.title || '',
    })),
  };
}

/* ---------- Server listening dashboard ---------- */
// Who on this Audiobookshelf server is listening to what, and how far
// through they are. With an admin ABS account, GET /api/users returns
// every user with their mediaProgress; a non-admin account gets a 403
// there, so we fall back to GET /api/me and show just that person.
// Only usernames and progress leave this server — never tokens, emails
// or passwords — and covers go through the existing cover proxy.
const itemSummaryCache = new Map(); // absUrl|itemId -> { at, value|null }
const ITEM_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_BOOKS_PER_USER = 25; // most recently listened first
function parseTimestamp(v) {
  if (v == null) return null;
  const n = typeof v === 'number' ? v : Date.parse(String(v));
  if (!Number.isFinite(n) || n <= 0) return null;
  return n < 1e12 ? n * 1000 : n; // seconds -> ms if needed
}
function normalizeProgressEntry(pr) {
  if (!pr || typeof pr !== 'object') return null;
  const itemId = pr.libraryItemId || pr.itemId || (pr.libraryItem && pr.libraryItem.id) || null;
  if (!itemId) return null;
  const currentTime = Math.max(0, Number(pr.currentTime) || 0);
  const duration = Math.max(0, Number(pr.duration) || 0);
  let percent = null;
  const rawProgress = Number(pr.progress);
  if (Number.isFinite(rawProgress) && rawProgress > 0) {
    percent = rawProgress <= 1 ? rawProgress * 100 : rawProgress;
  } else if (duration > 0 && currentTime > 0) {
    percent = (currentTime / duration) * 100;
  }
  percent = percent == null ? 0 : Math.min(100, Math.max(0, percent));
  return {
    itemId: String(itemId),
    episodeId: pr.episodeId || null,
    currentTime,
    duration,
    percent: Math.round(percent * 10) / 10,
    isFinished: !!pr.isFinished,
    lastUpdate: parseTimestamp(pr.lastUpdate || pr.updatedAt || pr.lastListenedAt || pr.finishedAt || pr.startedAt),
  };
}
function inProgressEntries(mediaProgress) {
  if (!Array.isArray(mediaProgress)) return [];
  return mediaProgress.map(normalizeProgressEntry).filter(e =>
    e && !e.isFinished && e.percent > 0 && e.percent < 100 && e.currentTime > 0)
    .sort((a, b) => (b.lastUpdate || 0) - (a.lastUpdate || 0));
}
// Small concurrency pool so a server with many listeners/books doesn't
// fire hundreds of item lookups at Audiobookshelf at once.
async function mapPool(items, limit, fn) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i], i);
    }
  }));
  return out;
}
async function fetchItemSummary(session, itemId) {
  const key = session.absUrl + '|' + itemId;
  const cached = itemSummaryCache.get(key);
  if (cached && Date.now() - cached.at < (cached.value ? ITEM_CACHE_TTL_MS : 60 * 1000)) return cached.value;
  let value = null;
  try {
    const r = await absRequest(session, 'GET', `/api/items/${encodeURIComponent(itemId)}`);
    if (r.status === 200 && r.json) {
      const item = r.json.libraryItem || r.json;
      const media = (item && item.media) || {};
      const meta = media.metadata || {};
      const details = bookDetails(meta);
      value = {
        title: meta.title || 'Untitled',
        author: details.author,
        narrator: details.narrator,
        series: details.series,
        seriesName: details.seriesName,
        seriesSequence: details.seriesSequence,
        publishedYear: details.publishedYear,
        duration: Number(media.duration) || 0,
      };
    }
  } catch { /* unavailable item: show progress without details */ }
  if (itemSummaryCache.size > 1000) itemSummaryCache.delete(itemSummaryCache.keys().next().value);
  itemSummaryCache.set(key, { at: Date.now(), value });
  return value;
}
function partyAvatarFor(session, username) {
  // ABS users have no party avatar; borrow the one they picked if they
  // are currently signed in to the party from this server.
  for (const s of sessions.values()) {
    if (s.absUrl === session.absUrl && s.username === username && s.avatar) return s.avatar;
  }
  return null;
}
async function buildServerListening(session) {
  let adminView = false;
  let message = null;
  let rawUsers = null;
  const usersRes = await absRequest(session, 'GET', '/api/users');
  if (usersRes.status === 200 && usersRes.json) {
    const list = Array.isArray(usersRes.json) ? usersRes.json : usersRes.json.users;
    if (Array.isArray(list)) { adminView = true; rawUsers = list; }
  }
  if (!rawUsers) {
    if (usersRes.status !== 401 && usersRes.status !== 403 && usersRes.status !== 404) {
      // Unexpected failure (not just "not an admin"): still try the
      // fallback below, but don't pretend everyone is shown.
      message = 'Could not load everyone from Audiobookshelf — showing just you.';
    } else {
      message = 'Needs an admin Audiobookshelf account to see everyone — showing just you.';
    }
    const meRes = await absRequest(session, 'GET', '/api/me');
    if (meRes.status !== 200 || !meRes.json) {
      const err = new Error('could not load listening progress from Audiobookshelf');
      err.status = 502;
      throw err;
    }
    const meUser = (meRes.json.user && typeof meRes.json.user === 'object') ? meRes.json.user : meRes.json;
    let mediaProgress = meUser.mediaProgress;
    if (!Array.isArray(mediaProgress)) {
      // Older/odd ABS shapes: derive latest position per book from
      // listening sessions instead.
      mediaProgress = [];
      try {
        const sessRes = await absRequest(session, 'GET', '/api/me/listening-sessions?itemsPerPage=100');
        const sessList = sessRes.json && (Array.isArray(sessRes.json) ? sessRes.json : sessRes.json.sessions);
        if (sessRes.status === 200 && Array.isArray(sessList)) {
          const latest = new Map();
          for (const s of sessList) {
            const entry = normalizeProgressEntry(s);
            if (!entry) continue;
            const prev = latest.get(entry.itemId);
            if (!prev || (entry.lastUpdate || 0) > (prev.lastUpdate || 0)) latest.set(entry.itemId, entry);
          }
          mediaProgress = [...latest.values()].map(e => ({
            libraryItemId: e.itemId, currentTime: e.currentTime, duration: e.duration,
            progress: e.percent / 100, isFinished: false, lastUpdate: e.lastUpdate,
          }));
        }
      } catch { /* no sessions either: empty list is honest */ }
    }
    rawUsers = [{ id: meUser.id || null, username: meUser.username || session.username, type: meUser.type || null, mediaProgress }];
  }
  // Some ABS versions list users without mediaProgress; fill those in
  // per-user (admin only — this branch only runs on the admin view).
  if (adminView && rawUsers.some(u => u && u.id && !Array.isArray(u.mediaProgress))) {
    await mapPool(rawUsers, 6, async (u) => {
      if (!u || !u.id || Array.isArray(u.mediaProgress)) return;
      try {
        const r = await absRequest(session, 'GET', `/api/users/${encodeURIComponent(u.id)}`);
        const full = r.json && ((r.json.user && typeof r.json.user === 'object') ? r.json.user : r.json);
        if (r.status === 200 && full && Array.isArray(full.mediaProgress)) u.mediaProgress = full.mediaProgress;
      } catch { /* leave empty for that user */ }
    });
  }
  const perUser = rawUsers.filter(u => u && u.username).map(u => {
    const entries = inProgressEntries(u.mediaProgress);
    return { raw: u, entries, shown: entries.slice(0, MAX_BOOKS_PER_USER) };
  });
  const itemIds = [...new Set(perUser.flatMap(p => p.shown.map(e => e.itemId)))];
  const summaries = new Map();
  await mapPool(itemIds, 6, async (itemId) => { summaries.set(itemId, await fetchItemSummary(session, itemId)); });
  const users = perUser.map(({ raw, entries, shown }) => {
    const books = shown.map(e => {
      const s = summaries.get(e.itemId);
      const duration = e.duration || (s && s.duration) || 0;
      const currentTime = duration ? Math.min(e.currentTime, duration) : e.currentTime;
      return {
        itemId: e.itemId,
        title: s ? s.title : 'Unknown book',
        author: s ? s.author : '',
        narrator: s ? s.narrator : '',
        series: s ? s.series : [],
        seriesName: s ? s.seriesName : '',
        seriesSequence: s ? s.seriesSequence : null,
        publishedYear: s ? s.publishedYear : null,
        duration,
        currentTime,
        percent: e.percent,
        timeLeft: duration ? Math.max(0, duration - currentTime) : null,
        lastUpdate: e.lastUpdate,
      };
    });
    return {
      id: raw.id || null,
      username: String(raw.username),
      type: raw.type || null,
      isYou: String(raw.username) === session.username,
      avatar: partyAvatarFor(session, String(raw.username)),
      totalInProgress: entries.length,
      truncated: entries.length > shown.length,
      lastListenedAt: books.length ? books[0].lastUpdate : null,
      books,
    };
  }).sort((a, b) =>
    (b.lastListenedAt || 0) - (a.lastListenedAt || 0) ||
    a.username.toLowerCase().localeCompare(b.username.toLowerCase()));
  return { adminView, message, generatedAt: Date.now(), users };
}

/* ---------- Rooms / sync state ---------- */
function currentPosition(room) {
  const s = room.state;
  let pos = s.position;
  if (s.playing) pos += ((Date.now() - s.updatedAt) / 1000) * s.speed;
  const dur = s.book ? s.book.duration : 0;
  if (dur) pos = Math.min(pos, dur);
  return Math.max(0, pos);
}
function roomSnapshot(room) {
  return {
    code: room.code,
    name: room.name || '',
    mode: room.mode === 'catchup' ? 'catchup' : 'live',
    createdAt: room.createdAt,
    lastActivity: room.lastActivity,
    hostId: room.hostId,
    // Each participant carries their own Catch Up position and their own
    // personal checkpoint (see setCheckpoint below) — there is no single
    // room-wide checkpoint.
    participants: [...room.participants.values()].map(p => ({ id: p.id, name: p.name, username: p.username || '', avatar: p.avatar || null, status: p.status, online: !!p.online, joinedAt: p.joinedAt || null, lastSeenAt: p.lastSeenAt || null, catchUp: p.catchUp || null, checkpoint: p.checkpoint || null })),
    state: {
      book: room.state.book,
      position: currentPosition(room),
      playing: room.state.playing,
      speed: room.state.speed,
      updatedAt: room.state.updatedAt,
      serverTime: Date.now(),
    },
  };
}
function broadcast(room) {
  const data = 'event: state\ndata: ' + JSON.stringify(roomSnapshot(room)) + '\n\n';
  for (const client of room.sseClients) { try { client.write(data); } catch { /* gone */ } }
}
function setState(room, patch) {
  // Freeze current position before applying changes so timing stays exact.
  room.state.position = currentPosition(room);
  Object.assign(room.state, patch);
  room.state.updatedAt = Date.now();
  room.lastActivity = Date.now();
  broadcast(room);
  schedulePersist();
}
/* ---------- Catch Up (async book-club) ---------- */
// Read each member's own saved position for the room's book, using their
// own session/token server-side. Only the position (time/%) is shared
// with the room — never credentials. Members are on the same ABS server
// in the normal locked setup, so the item id matches for everyone; if a
// member's server has no progress for that id they show as "no saved
// position" rather than erroring the whole list.
function refreshCatchUp(room, force) {
  const book = room.state.book;
  if (!book) return Promise.resolve(false);
  if (room.catchUpPromise) return room.catchUpPromise;
  if (!force && room.lastCatchUpAt && Date.now() - room.lastCatchUpAt < 10000) return Promise.resolve(false);
  room.lastCatchUpAt = Date.now();
  room.catchUpPromise = (async () => {
    await Promise.all([...room.participants.values()].map(async (part) => {
      const sess = sessions.get(part.sessionId);
      // Away member (no live session): keep their last known position
      // rather than blanking it — membership persists between visits.
      if (!sess) return;
      try {
        const r = await absRequest(sess, 'GET', `/api/me/progress/${encodeURIComponent(book.itemId)}`);
        if (r.status === 200 && r.json && r.json.currentTime != null) {
          const dur = book.duration || Number(r.json.duration) || 0;
          const pos = Math.max(0, dur ? Math.min(Number(r.json.currentTime) || 0, dur) : Number(r.json.currentTime) || 0);
          part.catchUp = {
            position: pos,
            percent: dur ? Math.round((pos / dur) * 1000) / 10 : null,
            isFinished: !!r.json.isFinished,
            updatedAt: Date.now(),
          };
        } else {
          part.catchUp = { position: null, percent: null, isFinished: false, updatedAt: Date.now() };
        }
      } catch {
        part.catchUp = { position: null, percent: null, isFinished: false, updatedAt: Date.now() };
      }
    }));
    room.catchUpPromise = null;
    broadcast(room);
    schedulePersist();
    return true;
  })();
  return room.catchUpPromise;
}
function makeRoom(session, name, avatar, roomName, mode) {
  const code = roomCode();
  const pid = rand(8);
  const now = Date.now();
  const room = {
    code, name: String(roomName || '').slice(0, 80), hostId: pid,
    mode: mode === 'catchup' ? 'catchup' : 'live',
    createdAt: now, lastActivity: now,
    participants: new Map([[pid, { id: pid, name: name || session.username, username: session.username, absUrl: session.absUrl, avatar: validAvatar(avatar) || session.avatar || null, sessionId: session.sid, status: 'ready', online: true, catchUp: null, checkpoint: null, joinedAt: now, lastSeenAt: now }]]),
    sseClients: new Set(), lastCatchUpAt: 0, catchUpPromise: null,
    state: { book: null, position: 0, playing: false, speed: 1, updatedAt: now },
  };
  rooms.set(code, room);
  return { room, pid };
}
function findMember(room, session) {
  for (const part of room.participants.values()) {
    if (part.username === session.username && (part.absUrl || '') === session.absUrl) return part;
  }
  return null;
}
function roomSummary(room, session) {
  const mine = findMember(room, session);
  const b = room.state.book;
  return {
    code: room.code, name: room.name || '', mode: room.mode === 'catchup' ? 'catchup' : 'live',
    createdAt: room.createdAt, lastActivity: room.lastActivity,
    isHost: !!mine && room.hostId === mine.id, yourPid: mine ? mine.id : null,
    yourCheckpoint: mine ? (mine.checkpoint || null) : null,
    yourCatchUp: mine ? (mine.catchUp || null) : null,
    onlineCount: [...room.participants.values()].filter(p => p.online).length,
    members: [...room.participants.values()].map(p => ({
      id: p.id, name: p.name, username: p.username || '', avatar: p.avatar || null,
      online: !!p.online, isHost: room.hostId === p.id,
      isYou: !!mine && p.id === mine.id, lastSeenAt: p.lastSeenAt || null,
    })),
    book: b ? { itemId: b.itemId, title: b.title, author: b.author, narrator: b.narrator,
      series: b.series, seriesName: b.seriesName, seriesSequence: b.seriesSequence,
      publishedYear: b.publishedYear, duration: b.duration } : null,
  };
}
function requireParticipant(req, res, code, pid) {
  const session = getSession(req);
  if (!session) { sendJson(res, 401, { error: 'not logged in' }); return null; }
  const room = rooms.get((code || '').toUpperCase());
  if (!room) { sendJson(res, 404, { error: 'room not found' }); return null; }
  let participant = pid ? room.participants.get(pid) : null;
  if (!participant) participant = findMember(room, session);
  const sameIdentity = participant && participant.username === session.username &&
    (participant.absUrl || '') === session.absUrl;
  if (!participant || (participant.sessionId !== session.sid && !sameIdentity)) {
    sendJson(res, 403, { error: 'not in this room' }); return null;
  }
  // Rebind membership to this sign-in (e.g. after a restart or on a
  // new device) — same member, same checkpoint, same host role.
  if (participant.sessionId !== session.sid) participant.sessionId = session.sid;
  participant.lastSeenAt = Date.now();
  room.lastActivity = Date.now();
  return { session, room, participant };
}
// Sessions expire; book clubs do not. An expired session only takes
// that member's presence offline — membership stays until they leave
// or the host closes the club.
setInterval(() => {
  const now = Date.now();
  for (const [sid, s] of sessions) {
    if (now - s.createdAt > 7 * 24 * 60 * 60 * 1000) {
      sessions.delete(sid);
      for (const room of rooms.values()) {
        let changed = false;
        for (const part of room.participants.values()) {
          if (part.sessionId === sid) { part.sessionId = null; part.online = false; changed = true; }
        }
        if (changed) broadcast(room);
      }
    }
  }
}, 10 * 60 * 1000).unref();

/* ---------- HTTP server ---------- */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    if (p === '/' || p === '/index.html' || p === '/listen' || p === '/server') {
      const file = path.join(PUBLIC_DIR, 'index.html');
      fs.readFile(file, (err, data) => {
        if (err) { res.writeHead(500); return res.end('index.html missing'); }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.end(data);
      });
      return;
    }
    // When ABS_URL is set by the host, the server is locked to that one
    // Audiobookshelf: visitors never see it and cannot point the party
    // server at some other address (which would let anyone with the link
    // probe the host's home network through this server).
    const STATIC = {'/manifest.webmanifest':'application/manifest+json','/icon-192.png':'image/png','/icon-512.png':'image/png','/apple-touch-icon.png':'image/png','/icon.svg':'image/svg+xml'};
    if (STATIC[p]) {
      fs.readFile(path.join(PUBLIC_DIR, p.slice(1)), (err, data) => {
        if (err) { res.writeHead(404); return res.end(); }
        res.writeHead(200, {'Content-Type': STATIC[p], 'Cache-Control':'public, max-age=86400'});
        res.end(data);
      });
      return;
    }
    if (p === '/api/config') return sendJson(res, 200, DEFAULT_ABS_URL ? { locked: true } : { defaultAbsUrl: '' });

    if (p === '/api/login' && req.method === 'POST') {
      const ip = clientIp(req);
      if (loginBlocked(ip)) return sendJson(res, 429, { error: 'too many failed sign-ins — wait 15 minutes and try again' });
      const { absUrl, username, password, avatar } = await readBody(req);
      const base = DEFAULT_ABS_URL || String(absUrl || '').trim().replace(/\/+$/, '');
      if (!base || !username || !password) return sendJson(res, 400, { error: DEFAULT_ABS_URL ? 'username and password required' : 'server URL, username and password required' });
      if (!/^https?:\/\//i.test(base)) return sendJson(res, 400, { error: 'server URL must start with http:// or https://' });
      let r;
      try {
        // x-return-tokens asks ABS (v2.26+/v3) to return the refresh token
        // in the JSON body instead of only as a cookie.
        r = await rawAbsRequest({ absUrl: base, token: null }, 'POST', '/login', { username, password }, { 'x-return-tokens': 'true' });
      } catch { return sendJson(res, 502, { error: 'could not reach that Audiobookshelf server' }); }
      console.log('ABS login attempt for', username, '->', base, 'status', r.status);
      if (r.status === 401 || r.status === 403) { noteLoginFail(ip); return sendJson(res, 401, { error: 'login failed — check your username and password' }); }
      const tokens = extractTokens(r.json);
      if (r.status !== 200 || !tokens.accessToken) {
        return sendJson(res, 502, { error: 'that Audiobookshelf server replied in an unexpected way — it may be a version this app does not support yet' });
      }
      loginFails.delete(ip);
      const sid = rand(24);
      sessions.set(sid, { sid, absUrl: base, token: tokens.accessToken, refreshToken: tokens.refreshToken, username: (r.json.user && r.json.user.username) || username, avatar: validAvatar(avatar), createdAt: Date.now(), refreshPromise: null });
      const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
      return sendJson(res, 200, { username: sessions.get(sid).username, avatar: sessions.get(sid).avatar, ...(DEFAULT_ABS_URL ? {} : { absUrl: base }) },
        { 'Set-Cookie': `lp_session=${sid}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${7 * 24 * 3600}${secure}` });
    }
    if (p === '/api/logout' && req.method === 'POST') {
      const sid = parseCookies(req).lp_session;
      if (sid) sessions.delete(sid);
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': 'lp_session=; HttpOnly; Path=/; Max-Age=0' });
    }
    if (p === '/api/me') {
      const s = getSession(req);
      return s ? sendJson(res, 200, { username: s.username, avatar: s.avatar || null, ...(DEFAULT_ABS_URL ? {} : { absUrl: s.absUrl }) }) : sendJson(res, 401, { error: 'not logged in' });
    }

    // Everything below needs a session
    const session = getSession(req);
    const needAuth = () => { if (!session) sendJson(res, 401, { error: 'not logged in' }); return !!session; };

    if (p === '/api/share-url' && req.method === 'GET') {
      if (!needAuth()) return;
      return sendJson(res, 200, await getShareUrl());
    }
    if (p === '/api/server-listening' && req.method === 'GET') {
      if (!needAuth()) return;
      try {
        return sendJson(res, 200, await buildServerListening(session));
      } catch (e) {
        return sendJson(res, e.status || 502, { error: e.message || 'could not load listening progress from Audiobookshelf' });
      }
    }
    if (p === '/api/libraries' && req.method === 'GET') {
      if (!needAuth()) return;
      const r = await absRequest(session, 'GET', '/api/libraries');
      const libs = (r.json && (r.json.libraries || r.json.results)) || [];
      return sendJson(res, r.status === 200 ? 200 : 502, { libraries: libs.map(l => ({ id: l.id, name: l.name, mediaType: l.mediaType })) });
    }
    let m = p.match(/^\/api\/libraries\/([^/]+)\/items$/);
    if (m && req.method === 'GET') {
      if (!needAuth()) return;
      const limit = url.searchParams.get('limit') || '50';
      const normalizeItem = it => {
        const meta = (it.media && it.media.metadata) || {};
        const details = bookDetails(meta);
        return {
          id: it.id,
          title: meta.title || 'Untitled',
          author: details.author,
          narrator: details.narrator,
          series: details.series,
          seriesName: details.seriesName,
          seriesSequence: details.seriesSequence,
          publishedYear: details.publishedYear,
          duration: (it.media && it.media.duration) || 0,
        };
      };
      const search = (url.searchParams.get('search') || '').trim();
      if (search) {
        // Audiobookshelf search is a separate endpoint; the items endpoint
        // ignores a `search` param. Response: { book: [{ libraryItem }], ... }
        const sqs = new URLSearchParams({ q: search, limit });
        const sr = await absRequest(session, 'GET', `/api/libraries/${encodeURIComponent(m[1])}/search?${sqs}`);
        if (sr.status === 200 && sr.json) {
          const raw = sr.json.book || sr.json.books || sr.json.results || sr.json.items || [];
          const items = (Array.isArray(raw) ? raw : [])
            .map(entry => (entry && (entry.libraryItem || entry.item)) || entry)
            .filter(it => it && it.id)
            .map(normalizeItem);
          return sendJson(res, 200, { total: items.length, items: sortPickerItems(items) });
        }
        // Search endpoint failed: fall through to the plain items list and
        // filter it here, so search still does something sensible.
        const qs = new URLSearchParams({ limit, page: '0', minified: '1' });
        const r = await absRequest(session, 'GET', `/api/libraries/${encodeURIComponent(m[1])}/items?${qs}`);
        const results = (r.json && (r.json.results || r.json.items)) || [];
        const q = search.toLowerCase();
        const items = results.map(normalizeItem)
          .filter(it => it.title.toLowerCase().includes(q) || it.author.toLowerCase().includes(q) ||
            (it.seriesName || '').toLowerCase().includes(q) || (it.narrator || '').toLowerCase().includes(q));
        return sendJson(res, r.status === 200 ? 200 : 502, { total: items.length, items: sortPickerItems(items) });
      }
      const qs = new URLSearchParams({
        limit,
        page: url.searchParams.get('page') || '0',
        minified: '1',
      });
      const r = await absRequest(session, 'GET', `/api/libraries/${encodeURIComponent(m[1])}/items?${qs}`);
      const results = (r.json && (r.json.results || r.json.items)) || [];
      return sendJson(res, r.status === 200 ? 200 : 502, {
        total: (r.json && r.json.total) || results.length,
        items: sortPickerItems(results.map(normalizeItem)),
      });
    }
    m = p.match(/^\/api\/items\/([^/]+)$/);
    if (m && req.method === 'GET') {
      if (!needAuth()) return;
      const r = await absRequest(session, 'GET', `/api/items/${encodeURIComponent(m[1])}?expanded=1`);
      if (r.status !== 200 || !r.json) return sendJson(res, 502, { error: 'could not load that book' });
      return sendJson(res, 200, { book: normalizeBook(r.json) });
    }
    // Personal ("solo") player, separate from party rooms: one book plus
    // YOUR OWN saved position in it. Playback streams through the same
    // /api/stream proxy and progress saves through /api/progress, both
    // with your session token kept server-side. No room is created,
    // joined or touched.
    m = p.match(/^\/api\/listen\/([^/]+)$/);
    if (m && req.method === 'GET') {
      if (!needAuth()) return;
      const r = await absRequest(session, 'GET', `/api/items/${encodeURIComponent(m[1])}?expanded=1`);
      if (r.status !== 200 || !r.json) return sendJson(res, 502, { error: 'could not load that book' });
      const book = normalizeBook(r.json.libraryItem || r.json);
      if (!book.tracks.length) return sendJson(res, 400, { error: 'that item has no audio tracks' });
      let progress = { currentTime: 0, percent: 0, isFinished: false };
      try {
        const pr = await absRequest(session, 'GET', `/api/me/progress/${encodeURIComponent(m[1])}`);
        if (pr.status === 200 && pr.json && pr.json.currentTime != null) {
          const dur = book.duration || Number(pr.json.duration) || 0;
          const pos = Math.max(0, dur ? Math.min(Number(pr.json.currentTime) || 0, dur) : Number(pr.json.currentTime) || 0);
          progress = {
            currentTime: pos,
            percent: dur ? Math.round((pos / dur) * 1000) / 10 : 0,
            isFinished: !!pr.json.isFinished,
          };
        }
      } catch { /* no saved progress: start from the beginning */ }
      return sendJson(res, 200, { book, progress });
    }
    m = p.match(/^\/api\/items\/([^/]+)\/cover$/);
    if (m && req.method === 'GET') {
      if (!needAuth()) return;
      const w = Math.min(1000, Math.max(100, parseInt(url.searchParams.get('w'), 10) || 600));
      return absCover(session, m[1], w, req, res);
    }
    m = p.match(/^\/api\/stream\/([^/]+)\/([^/]+)$/);
    if (m && req.method === 'GET') {
      if (!needAuth()) return;
      return absStream(session, `/api/items/${encodeURIComponent(m[1])}/file/${encodeURIComponent(m[2])}`, req, res);
    }
    if (p === '/api/progress' && req.method === 'POST') {
      if (!needAuth()) return;
      const { itemId, currentTime, duration } = await readBody(req);
      if (!itemId || currentTime == null) return sendJson(res, 400, { error: 'itemId and currentTime required' });
      const dur = Number(duration) || 0;
      const r = await absRequest(session, 'PATCH', `/api/me/progress/${encodeURIComponent(itemId)}`, {
        currentTime: Number(currentTime), duration: dur, progress: dur ? Number(currentTime) / dur : 0,
      });
      if (r.status < 300) {
        for (const room of rooms.values()) {
          if (!room.state.book || room.state.book.itemId !== itemId) continue;
          for (const part of room.participants.values()) {
            if (part.sessionId !== session.sid) continue;
            const d = room.state.book.duration || dur;
            const pos = Math.max(0, d ? Math.min(Number(currentTime) || 0, d) : Number(currentTime) || 0);
            part.catchUp = { position: pos, percent: d ? Math.round((pos / d) * 1000) / 10 : null, isFinished: !!(d && pos >= d), updatedAt: Date.now() };
            room.lastActivity = Date.now();
            broadcast(room);
            schedulePersist();
          }
        }
      }
      return sendJson(res, r.status < 300 ? 200 : 502, { ok: r.status < 300 });
    }

    if (p === '/api/my-rooms' && req.method === 'GET') {
      if (!needAuth()) return;
      const mine = [...rooms.values()].filter(room => findMember(room, session))
        .sort((a, b) => (b.lastActivity || 0) - (a.lastActivity || 0))
        .map(room => roomSummary(room, session));
      return sendJson(res, 200, { rooms: mine });
    }
    if (p === '/api/rooms' && req.method === 'POST') {
      if (!needAuth()) return;
      const { name, avatar, itemId, mode, checkpoint, roomName } = await readBody(req);
      if (validAvatar(avatar)) session.avatar = validAvatar(avatar);
      // Launching from the Server listening list: create the room with
      // the book already locked in (host = creator, as usual). In
      // Catch Up mode an optional checkpoint target — a person on the
      // server who may not be in the room — locks that person's saved
      // position as the creator's personal checkpoint, as long as they
      // are actually ahead. Load the book before creating anything so
      // a bad item doesn't leave an orphan room behind.
      let book = null, myPosition = 0;
      if (itemId) {
        const r = await absRequest(session, 'GET', `/api/items/${encodeURIComponent(itemId)}?expanded=1`);
        if (r.status !== 200 || !r.json) return sendJson(res, 502, { error: 'could not load that book from Audiobookshelf' });
        book = normalizeBook(r.json.libraryItem || r.json);
        if (!book.tracks.length) return sendJson(res, 400, { error: 'that item has no audio tracks' });
        try {
          const pr = await absRequest(session, 'GET', `/api/me/progress/${encodeURIComponent(itemId)}`);
          if (pr.status === 200 && pr.json && pr.json.currentTime != null) myPosition = Number(pr.json.currentTime) || 0;
        } catch { /* no saved progress: start from the beginning */ }
        myPosition = Math.max(0, book.duration ? Math.min(myPosition, book.duration) : myPosition);
      }
      const { room, pid } = makeRoom(session, String(name || '').slice(0, 40), avatar, roomName || (book ? book.title + ' book club' : ''), mode);
      let checkpointSet = false, checkpointNote = null;
      if (book) {
        room.state.book = book;
        room.state.position = myPosition;
        room.state.playing = false;
        room.state.updatedAt = Date.now();
        if (mode === 'catchup') {
          const targetPos = checkpoint && Number(checkpoint.position);
          const targetName = checkpoint && checkpoint.targetName
            ? String(checkpoint.targetName).slice(0, 40) : null;
          if (targetName && Number.isFinite(targetPos) && targetPos > myPosition) {
            room.participants.get(pid).checkpoint = {
              position: Math.max(0, book.duration ? Math.min(targetPos, book.duration) : targetPos),
              targetId: null, // person on the server list, not in the room
              targetName,
              setAt: Date.now(),
              itemId: book.itemId,
            };
            checkpointSet = true;
            checkpointNote = 'Checkpoint locked to ' + targetName + "'s saved position. It stays fixed until you clear it or lock a different point.";
          } else if (targetName) {
            checkpointNote = targetName + " isn't ahead of you in this book, so no checkpoint was set — you're already caught up.";
          } else {
            checkpointNote = 'Catch Up room created with no checkpoint — tap Catch up beside a listener ahead of you to lock one.';
          }
        }
        refreshCatchUp(room, true).catch(() => {});
      }
      persistRooms();
      return sendJson(res, 200, {
        code: room.code, pid, room: roomSnapshot(room),
        mode: mode === 'catchup' ? 'catchup' : 'live',
        checkpointSet, checkpointNote,
      });
    }
    m = p.match(/^\/api\/rooms\/([^/]+)\/join$/);
    if (m && req.method === 'POST') {
      if (!needAuth()) return;
      const room = rooms.get(m[1].toUpperCase());
      if (!room) return sendJson(res, 404, { error: 'room not found — check the code' });
      const { name, avatar } = await readBody(req);
      if (validAvatar(avatar)) session.avatar = validAvatar(avatar);
      // Membership is by Audiobookshelf identity: rejoining (reload,
      // new device, after a restart) rebinds the same member record,
      // keeping checkpoint, avatar and host role. Only a genuinely new
      // person adds a member.
      let participant = findMember(room, session);
      if (!participant) {
        // Legacy in-memory participant from this same session.
        for (const part of room.participants.values()) if (part.sessionId === session.sid) participant = part;
      }
      if (participant) {
        participant.sessionId = session.sid;
        participant.username = session.username;
        participant.absUrl = session.absUrl;
        if (name) participant.name = String(name).slice(0, 40);
        participant.avatar = validAvatar(avatar) || participant.avatar || session.avatar || null;
        if (participant.checkpoint && (!room.state.book || participant.checkpoint.itemId !== room.state.book.itemId)) participant.checkpoint = null;
      } else {
        const newPid = rand(8);
        participant = { id: newPid, name: String(name || session.username).slice(0, 40), username: session.username, absUrl: session.absUrl, avatar: validAvatar(avatar) || session.avatar || null, sessionId: session.sid, status: 'ready', online: true, catchUp: null, checkpoint: null, joinedAt: Date.now(), lastSeenAt: Date.now() };
        room.participants.set(newPid, participant);
      }
      if (!room.participants.has(room.hostId)) room.hostId = participant.id;
      participant.online = true;
      participant.lastSeenAt = Date.now();
      room.lastActivity = Date.now();
      const pid = participant.id;
      broadcast(room);
      persistRooms();
      refreshCatchUp(room, true).catch(() => {});
      return sendJson(res, 200, { code: room.code, pid, room: roomSnapshot(room) });
    }
    // Polling fallback for proxies that don't support SSE (e.g. Cloudflare Quick Tunnels).
    m = p.match(/^\/api\/rooms\/([^/]+)\/state$/);
    if (m && req.method === 'GET') {
      const ctx = requireParticipant(req, res, m[1], url.searchParams.get('pid'));
      if (!ctx) return;
      ctx.participant.online = true; ctx.participant.offlineSince = null; ctx.participant.lastSeenAt = Date.now();
      return sendJson(res, 200, roomSnapshot(ctx.room));
    }
    m = p.match(/^\/api\/rooms\/([^/]+)\/events$/);
    if (m && req.method === 'GET') {
      const ctx = requireParticipant(req, res, m[1], url.searchParams.get('pid'));
      if (!ctx) return;
      const { room, participant } = ctx;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write('event: state\ndata: ' + JSON.stringify(roomSnapshot(room)) + '\n\n');
      participant.online = true; participant.offlineSince = null; participant.lastSeenAt = Date.now();
      participant.sseCount = (participant.sseCount || 0) + 1;
      room.sseClients.add(res);
      broadcast(room);
      const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* gone */ } }, 25000);
      req.on('close', () => {
        clearInterval(ping);
        room.sseClients.delete(res);
        participant.sseCount = Math.max(0, (participant.sseCount || 1) - 1);
        if (participant.sseCount > 0) return; // another tab still in
        participant.online = false;
        participant.offlineSince = Date.now();
        participant.lastSeenAt = Date.now();
        room.lastActivity = Date.now();
        broadcast(room);
        schedulePersist();
      });
      return;
    }
    m = p.match(/^\/api\/rooms\/([^/]+)\/control$/);
    if (m && req.method === 'POST') {
      const body = await readBody(req);
      const ctx = requireParticipant(req, res, m[1], body.pid);
      if (!ctx) return;
      const { room, participant } = ctx;
      const isHost = room.hostId === participant.id;
      const dur = room.state.book ? room.state.book.duration : 0;
      const clamp = (v) => Math.max(0, dur ? Math.min(Number(v) || 0, dur) : Number(v) || 0);
      switch (body.action) {
        case 'play': // anyone
          setState(room, { playing: true, ...(body.position != null ? { position: clamp(body.position) } : {}) });
          break;
        case 'pause': // anyone
          setState(room, { playing: false, ...(body.position != null ? { position: clamp(body.position) } : {}) });
          break;
        case 'seek':
          if (!isHost) return sendJson(res, 403, { error: 'only the host can seek' });
          setState(room, { position: clamp(body.position) });
          break;
        case 'speed': {
          if (!isHost) return sendJson(res, 403, { error: 'only the host can change speed' });
          const speed = Math.min(3, Math.max(0.5, Number(body.speed) || 1));
          setState(room, { speed });
          break;
        }
        case 'setBook': {
          if (!isHost) return sendJson(res, 403, { error: 'only the host can pick the book' });
          if (!body.itemId) return sendJson(res, 400, { error: 'itemId required' });
          const r = await absRequest(ctx.session, 'GET', `/api/items/${encodeURIComponent(body.itemId)}?expanded=1`);
          if (r.status !== 200 || !r.json) return sendJson(res, 502, { error: 'could not load that book from Audiobookshelf' });
          const book = normalizeBook(r.json);
          if (!book.tracks.length) return sendJson(res, 400, { error: 'that item has no audio tracks' });
          let startAt = body.position;
          if (startAt == null) {
            try {
              const pr = await absRequest(ctx.session, 'GET', `/api/me/progress/${encodeURIComponent(body.itemId)}`);
              if (pr.status === 200 && pr.json && pr.json.currentTime != null) startAt = pr.json.currentTime;
            } catch { /* no saved progress */ }
          }
          const sameBook = room.state.book && room.state.book.itemId === book.itemId;
          if (!sameBook) {
            // Personal checkpoints and positions were for the old book.
            for (const part of room.participants.values()) { part.checkpoint = null; part.catchUp = null; }
          }
          if (!room.name) room.name = book.title + ' book club';
          setState(room, { book, position: clamp(startAt || 0), playing: false });
          persistRooms();
          refreshCatchUp(room, true).catch(() => {});
          break;
        }
        case 'setMode': // room's default mode for next time someone opens it
          room.mode = body.mode === 'catchup' ? 'catchup' : 'live';
          room.lastActivity = Date.now();
          broadcast(room);
          schedulePersist();
          break;
        case 'catchUpRefresh': // anyone: re-read everyone's saved position
          await refreshCatchUp(room, !!body.force);
          break;
        case 'setCheckpoint': {
          // Personal checkpoint: lock a listener-ahead's current saved
          // position as YOUR OWN catch-up target. It is stored on your
          // participant record, broadcast with the room state, and stays
          // fixed — it does not drift as that listener keeps listening —
          // until you clear it or lock a different point. Anyone can set
          // their own; the host has no special checkpoint power.
          if (!room.state.book) return sendJson(res, 400, { error: 'pick a book first' });
          const target = body.targetId ? room.participants.get(String(body.targetId)) : null;
          if (!target) return sendJson(res, 400, { error: 'choose a listener to catch up to' });
          if (target.id === participant.id) return sendJson(res, 400, { error: 'you cannot set a checkpoint on yourself' });
          // Lock their current saved position, not a stale one.
          await refreshCatchUp(room, true).catch(() => {});
          if (!target.catchUp || target.catchUp.position == null) {
            return sendJson(res, 400, { error: target.name + ' has no saved position for this book yet' });
          }
          const mine = participant.catchUp && participant.catchUp.position != null ? participant.catchUp.position : 0;
          if (target.catchUp.position <= mine) {
            return sendJson(res, 400, { error: target.name + ' is not ahead of you' });
          }
          participant.checkpoint = {
            position: clamp(target.catchUp.position),
            targetId: target.id,
            targetName: target.name,
            setAt: Date.now(),
            itemId: room.state.book.itemId,
          };
          room.lastActivity = Date.now();
          broadcast(room);
          persistRooms();
          break;
        }
        case 'clearCheckpoint': // clears only your own checkpoint
          participant.checkpoint = null;
          broadcast(room);
          persistRooms();
          break;
        case 'closeRoom': { // host only: notify everyone, then delete the room
          if (!isHost) return sendJson(res, 403, { error: 'only the host can close the room' });
          const data = 'event: closed\ndata: ' + JSON.stringify({ code: room.code, by: participant.name }) + '\n\n';
          for (const client of room.sseClients) { try { client.write(data); client.end(); } catch { /* gone */ } }
          room.sseClients.clear();
          rooms.delete(room.code);
          persistRooms(); // closing fully removes the persisted club
          return sendJson(res, 200, { ok: true, closed: true });
        }
        case 'setAvatar': { // anyone: change your own profile picture
          // null/'' clears back to the initial letter; anything else must
          // be on the whitelist.
          if (body.avatar != null && body.avatar !== '' && !validAvatar(body.avatar)) {
            return sendJson(res, 400, { error: 'choose an avatar from the list' });
          }
          participant.avatar = validAvatar(body.avatar);
          ctx.session.avatar = participant.avatar;
          broadcast(room);
          schedulePersist();
          break;
        }
        case 'status':
          participant.status = ['ready', 'buffering', 'paused'].includes(body.status) ? body.status : 'ready';
          broadcast(room);
          break;
        default:
          return sendJson(res, 400, { error: 'unknown action' });
      }
      return sendJson(res, 200, { ok: true, room: roomSnapshot(room) });
    }
    // Stepping out (closing the tab / back to the list) is presence
    // only — membership, checkpoint and host role stay put.
    m = p.match(/^\/api\/rooms\/([^/]+)\/away$/);
    if (m && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const ctx = requireParticipant(req, res, m[1], body.pid);
      if (!ctx) return;
      ctx.participant.online = false;
      ctx.participant.offlineSince = Date.now();
      ctx.participant.lastSeenAt = Date.now();
      ctx.room.lastActivity = Date.now();
      broadcast(ctx.room);
      schedulePersist();
      return sendJson(res, 200, { ok: true, away: true });
    }
    // Leaving removes your membership (like leaving a group chat). The
    // club carries on without you; if the host leaves, the longest-
    // standing remaining member becomes host; if the last member
    // leaves, the club is deleted.
    m = p.match(/^\/api\/rooms\/([^/]+)\/leave$/);
    if (m && req.method === 'POST') {
      const body = await readBody(req).catch(() => ({}));
      const ctx = requireParticipant(req, res, m[1], body.pid);
      if (!ctx) return;
      const { room, participant } = ctx;
      const wasHost = room.hostId === participant.id;
      room.participants.delete(participant.id);
      let deleted = false;
      if (room.participants.size === 0) { rooms.delete(room.code); deleted = true; }
      else {
        if (wasHost) {
          room.hostId = [...room.participants.values()]
            .sort((a, b) => (a.joinedAt || 0) - (b.joinedAt || 0))[0].id;
        }
        room.lastActivity = Date.now();
        broadcast(room);
      }
      persistRooms();
      return sendJson(res, 200, { ok: true, left: true, deleted });
    }

    return sendJson(res, 404, { error: 'not found' });
  } catch (err) {
    if (!res.headersSent) sendJson(res, 500, { error: 'server error' });
    else res.end();
  }
});
// Presence tidy-up only: members who vanished without a clean
// disconnect are marked away. Membership is never pruned — a book
// club with nobody currently in it stays open for its members.
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    let changed = false;
    for (const part of room.participants.values()) {
      if (part.online && !part.sseCount && part.lastSeenAt && now - part.lastSeenAt > 90000) {
        part.online = false; changed = true;
      }
    }
    if (changed) broadcast(room);
  }
}, 15000);
loadRooms();
server.listen(PORT, () => console.log(`Audiobookshelf Listening Party on http://localhost:${PORT}` + (DEFAULT_ABS_URL ? ` (default ABS: ${DEFAULT_ABS_URL})` : '')));
