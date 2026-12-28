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

const sessions = new Map(); // sid -> { sid, absUrl, token, refreshToken, username, createdAt, refreshPromise }
const rooms = new Map();    // code -> room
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
function normalizeBook(item) {
  const media = (item && item.media) || {};
  const meta = media.metadata || {};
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
    author: meta.authorName || meta.author || '',
    narrator: meta.narratorName || '',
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
    hostId: room.hostId,
    participants: [...room.participants.values()].map(p => ({ id: p.id, name: p.name, status: p.status, online: p.online })),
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
  broadcast(room);
}
function makeRoom(session, name) {
  const code = roomCode();
  const pid = rand(8);
  const room = {
    code, hostId: pid, createdAt: Date.now(), lastActivity: Date.now(),
    participants: new Map([[pid, { id: pid, name: name || session.username, sessionId: session.sid, status: 'ready', online: true }]]),
    sseClients: new Set(),
    state: { book: null, position: 0, playing: false, speed: 1, updatedAt: Date.now() },
  };
  rooms.set(code, room);
  return { room, pid };
}
function requireParticipant(req, res, code, pid) {
  const session = getSession(req);
  if (!session) { sendJson(res, 401, { error: 'not logged in' }); return null; }
  const room = rooms.get((code || '').toUpperCase());
  if (!room) { sendJson(res, 404, { error: 'room not found' }); return null; }
  const participant = pid ? room.participants.get(pid) : null;
  if (!participant || participant.sessionId !== session.sid) { sendJson(res, 403, { error: 'not in this room' }); return null; }
  room.lastActivity = Date.now();
  return { session, room, participant };
}
// Clean up abandoned rooms/sessions hourly-ish
setInterval(() => {
  const now = Date.now();
  for (const [code, room] of rooms) {
    if (room.sseClients.size === 0 && now - room.lastActivity > 2 * 60 * 60 * 1000) rooms.delete(code);
  }
  for (const [sid, s] of sessions) if (now - s.createdAt > 7 * 24 * 60 * 60 * 1000) sessions.delete(sid);
}, 10 * 60 * 1000).unref();

/* ---------- HTTP server ---------- */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    if (p === '/' || p === '/index.html') {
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
      const { absUrl, username, password } = await readBody(req);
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
      sessions.set(sid, { sid, absUrl: base, token: tokens.accessToken, refreshToken: tokens.refreshToken, username: (r.json.user && r.json.user.username) || username, createdAt: Date.now(), refreshPromise: null });
      const secure = req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : '';
      return sendJson(res, 200, { username: sessions.get(sid).username, ...(DEFAULT_ABS_URL ? {} : { absUrl: base }) },
        { 'Set-Cookie': `lp_session=${sid}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${7 * 24 * 3600}${secure}` });
    }
    if (p === '/api/logout' && req.method === 'POST') {
      const sid = parseCookies(req).lp_session;
      if (sid) sessions.delete(sid);
      return sendJson(res, 200, { ok: true }, { 'Set-Cookie': 'lp_session=; HttpOnly; Path=/; Max-Age=0' });
    }
    if (p === '/api/me') {
      const s = getSession(req);
      return s ? sendJson(res, 200, { username: s.username, ...(DEFAULT_ABS_URL ? {} : { absUrl: s.absUrl }) }) : sendJson(res, 401, { error: 'not logged in' });
    }

    // Everything below needs a session
    const session = getSession(req);
    const needAuth = () => { if (!session) sendJson(res, 401, { error: 'not logged in' }); return !!session; };

    if (p === '/api/share-url' && req.method === 'GET') {
      if (!needAuth()) return;
      return sendJson(res, 200, await getShareUrl());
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
        return { id: it.id, title: meta.title || 'Untitled', author: meta.authorName || meta.author || '', duration: (it.media && it.media.duration) || 0 };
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
          return sendJson(res, 200, { total: items.length, items });
        }
        // Search endpoint failed: fall through to the plain items list and
        // filter it here, so search still does something sensible.
        const qs = new URLSearchParams({ limit, page: '0', minified: '1' });
        const r = await absRequest(session, 'GET', `/api/libraries/${encodeURIComponent(m[1])}/items?${qs}`);
        const results = (r.json && (r.json.results || r.json.items)) || [];
        const q = search.toLowerCase();
        const items = results.map(normalizeItem)
          .filter(it => it.title.toLowerCase().includes(q) || it.author.toLowerCase().includes(q));
        return sendJson(res, r.status === 200 ? 200 : 502, { total: items.length, items });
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
        items: results.map(normalizeItem),
      });
    }
    m = p.match(/^\/api\/items\/([^/]+)$/);
    if (m && req.method === 'GET') {
      if (!needAuth()) return;
      const r = await absRequest(session, 'GET', `/api/items/${encodeURIComponent(m[1])}?expanded=1`);
      if (r.status !== 200 || !r.json) return sendJson(res, 502, { error: 'could not load that book' });
      return sendJson(res, 200, { book: normalizeBook(r.json) });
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
      return sendJson(res, r.status < 300 ? 200 : 502, { ok: r.status < 300 });
    }

    if (p === '/api/rooms' && req.method === 'POST') {
      if (!needAuth()) return;
      const { name } = await readBody(req);
      const { room, pid } = makeRoom(session, String(name || '').slice(0, 40));
      return sendJson(res, 200, { code: room.code, pid, room: roomSnapshot(room) });
    }
    m = p.match(/^\/api\/rooms\/([^/]+)\/join$/);
    if (m && req.method === 'POST') {
      if (!needAuth()) return;
      const room = rooms.get(m[1].toUpperCase());
      if (!room) return sendJson(res, 404, { error: 'room not found — check the code' });
      const { name } = await readBody(req);
      for (const [oldId, old] of room.participants) {
        if (old.sessionId === session.sid) {
          room.participants.delete(oldId);
          if (room.hostId === oldId) room.hostId = null;
        }
      }
      const pid = rand(8);
      room.participants.set(pid, { id: pid, name: String(name || session.username).slice(0, 40), sessionId: session.sid, status: 'ready', online: true });
      if (!room.hostId) room.hostId = pid;
      room.lastActivity = Date.now();
      broadcast(room);
      return sendJson(res, 200, { code: room.code, pid, room: roomSnapshot(room) });
    }
    // Polling fallback for proxies that don't support SSE (e.g. Cloudflare Quick Tunnels).
    m = p.match(/^\/api\/rooms\/([^/]+)\/state$/);
    if (m && req.method === 'GET') {
      const ctx = requireParticipant(req, res, m[1], url.searchParams.get('pid'));
      if (!ctx) return;
      ctx.participant.online = true; ctx.participant.offlineSince = null;
      return sendJson(res, 200, roomSnapshot(ctx.room));
    }
    m = p.match(/^\/api\/rooms\/([^/]+)\/events$/);
    if (m && req.method === 'GET') {
      const ctx = requireParticipant(req, res, m[1], url.searchParams.get('pid'));
      if (!ctx) return;
      const { room, participant } = ctx;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write('event: state\ndata: ' + JSON.stringify(roomSnapshot(room)) + '\n\n');
      participant.online = true; participant.offlineSince = null;
      room.sseClients.add(res);
      broadcast(room);
      const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch { /* gone */ } }, 25000);
      req.on('close', () => {
        clearInterval(ping);
        room.sseClients.delete(res);
        participant.online = false;
        participant.offlineSince = Date.now();
        room.lastActivity = Date.now();
        broadcast(room);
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
          setState(room, { book, position: clamp(startAt || 0), playing: false });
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
    m = p.match(/^\/api\/rooms\/([^/]+)\/leave$/);
    if (m && req.method === 'POST') {
      const body = await readBody(req);
      const ctx = requireParticipant(req, res, m[1], body.pid);
      if (!ctx) return;
      const { room, participant } = ctx;
      room.participants.delete(participant.id);
      if (room.participants.size === 0) { rooms.delete(room.code); }
      else {
        if (room.hostId === participant.id) room.hostId = [...room.participants.values()][0].id;
        broadcast(room);
      }
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 404, { error: 'not found' });
  } catch (err) {
    if (!res.headersSent) sendJson(res, 500, { error: 'server error' });
    else res.end();
  }
});
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    let changed = false;
    for (const [id, part] of room.participants) {
      if (!part.online && part.offlineSince && now - part.offlineSince > 60000) {
        room.participants.delete(id); changed = true;
        if (room.hostId === id) room.hostId = room.participants.size ? [...room.participants.values()][0].id : null;
      }
    }
    if (room.participants.size === 0) rooms.delete(room.code);
    else if (changed) broadcast(room);
  }
}, 15000);
server.listen(PORT, () => console.log(`Audiobookshelf Listening Party on http://localhost:${PORT}` + (DEFAULT_ABS_URL ? ` (default ABS: ${DEFAULT_ABS_URL})` : '')));
