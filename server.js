import 'dotenv/config';
import express from 'express';
import { google } from 'googleapis';
import * as reminders from './caldav.js';
import * as bridge from './bridge.js';
import * as album from './icloudalbum.js';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync, exec } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// A version id the frontend polls; when it changes (after an auto-update +
// service restart) the kiosk browser reloads itself to pick up new code.
let VERSION;
try { VERSION = execSync('git rev-parse HEAD', { cwd: __dirname }).toString().trim(); }
catch { VERSION = 'dev'; }

const PORT = process.env.PORT || 3000;
const CALENDAR_ID = process.env.CALENDAR_ID || 'primary';
const IDLE_MINUTES = Number(process.env.IDLE_MINUTES || 3);
const PHOTO_SECONDS = Number(process.env.PHOTO_SECONDS || 8);

// ---- General settings (editable from the wall's Settings; override .env) ----
const SETTINGS_PATH = path.join(__dirname, 'settings.json');
let settings = {
  lat: (process.env.WEATHER_LAT || '').trim(),
  lon: (process.env.WEATHER_LON || '').trim(),
  tempUnit: (process.env.TEMP_UNIT || 'fahrenheit').toLowerCase(),
  idleMinutes: IDLE_MINUTES,
  photoSeconds: PHOTO_SECONDS,
  presentDim: 0.4, // screensaver dim (0 bright … 0.9 dark) when idling in the room
};
try {
  if (fs.existsSync(SETTINGS_PATH)) settings = { ...settings, ...JSON.parse(fs.readFileSync(SETTINGS_PATH, 'utf8')) };
} catch {}
function saveSettings() {
  try { fs.writeFileSync(SETTINGS_PATH, JSON.stringify(settings, null, 2)); }
  catch (e) { console.warn('settings save:', e.message); }
}
// If set, the ✅ To-Do tab is backed by this Reminders list (synced via the
// bridge) instead of the Pi-stored todo.json.
const TODO_LIST = (process.env.TODO_LIST || '').trim();
const TOKEN_PATH = path.join(__dirname, 'token.json');
const PHOTOS_DIR = path.join(__dirname, 'photos');
// Demo mode: run the whole UI with fake events + photos, no Google login needed.
// Auto-enabled when no Google credentials are configured (e.g. building the UI).
const DEMO =
  process.env.DEMO === '1' ||
  !process.env.GOOGLE_CLIENT_ID ||
  !process.env.GOOGLE_CLIENT_SECRET;

const SCOPES = ['https://www.googleapis.com/auth/calendar.events'];

// ---- Google OAuth ----------------------------------------------------------
function makeOAuthClient() {
  const { GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, REDIRECT_URI } = process.env;
  if (!GOOGLE_CLIENT_ID || !GOOGLE_CLIENT_SECRET) {
    console.warn('No Google credentials in .env — start with DEMO=1 to work on the UI.');
    return null;
  }
  const client = new google.auth.OAuth2(
    GOOGLE_CLIENT_ID,
    GOOGLE_CLIENT_SECRET,
    REDIRECT_URI || `http://localhost:${PORT}/api/auth/callback`
  );
  if (fs.existsSync(TOKEN_PATH)) {
    client.setCredentials(JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8')));
  }
  // Persist refreshed tokens automatically.
  client.on('tokens', (tokens) => {
    const existing = fs.existsSync(TOKEN_PATH)
      ? JSON.parse(fs.readFileSync(TOKEN_PATH, 'utf8'))
      : {};
    fs.writeFileSync(TOKEN_PATH, JSON.stringify({ ...existing, ...tokens }, null, 2));
  });
  return client;
}

const oauth = DEMO ? null : makeOAuthClient();
const calendar = oauth ? google.calendar({ version: 'v3', auth: oauth }) : null;

function isAuthed() {
  return !!oauth && fs.existsSync(TOKEN_PATH) && !!oauth.credentials.refresh_token;
}

// ---- Demo data -------------------------------------------------------------
// In-memory sample calendar so the UI is fully clickable without Google.
function seedDemoEvents() {
  const at = (dayOffset, h, m) => {
    const d = new Date();
    d.setDate(d.getDate() + dayOffset);
    d.setHours(h, m, 0, 0);
    return d;
  };
  const iso = (d) => d.toISOString();
  const ymd = (dayOffset) => {
    const d = new Date();
    d.setDate(d.getDate() + dayOffset);
    return d.toISOString().slice(0, 10);
  };
  let id = 1;
  const timed = (dayOffset, h, m, dur, summary) => ({
    id: 'demo-' + id++,
    summary,
    start: { dateTime: iso(at(dayOffset, h, m)) },
    end: { dateTime: iso(at(dayOffset, h, m + dur)) },
  });
  const allDay = (dayOffset, summary) => ({
    id: 'demo-' + id++,
    summary,
    start: { date: ymd(dayOffset) },
    end: { date: ymd(dayOffset + 1) },
  });
  return [
    timed(0, 8, 0, 30, 'School drop-off'),
    timed(0, 15, 30, 60, 'Soccer practice ⚽'),
    timed(0, 18, 30, 60, 'Family dinner'),
    allDay(1, 'Library books due'),
    timed(1, 9, 0, 45, 'Dentist — Mia'),
    timed(2, 12, 0, 60, 'Lunch with Grandma'),
    allDay(3, 'No school — teacher day'),
    timed(4, 19, 0, 120, 'Movie night 🍿'),
    timed(6, 10, 0, 180, 'Farmers market'),
  ];
}
let demoEvents = DEMO ? seedDemoEvents() : [];

// ---- App -------------------------------------------------------------------
const app = express();
app.use(express.json());

// Serve index.html with cache-busted asset links (/style.css?v=<commit>) so the
// kiosk browser always picks up new CSS/JS after a git auto-update, instead of
// serving a stale cached copy. Registered before express.static so it wins for '/'.
app.get(['/', '/index.html'], (req, res) => {
  try {
    const html = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8')
      .replace('/style.css', `/style.css?v=${VERSION}`)
      .replace('/app.js', `/app.js?v=${VERSION}`);
    res.type('html').send(html);
  } catch {
    res.sendFile(path.join(__dirname, 'public', 'index.html'));
  }
});

app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/config', (req, res) => {
  res.json({
    authed: DEMO || isAuthed(), demo: DEMO,
    idleMinutes: settings.idleMinutes, photoSeconds: settings.photoSeconds,
    presentDim: settings.presentDim,
    todoList: TODO_LIST,   // '' => To-Do tab uses the Pi-stored list
  });
});

// Frontend polls this and reloads itself when it changes (post auto-update).
app.get('/api/version', (req, res) => res.json({ version: VERSION }));

// ---- Oil tank monitor (reads the ESP32's JSON/CSV API over the LAN) ---------
const OIL_TANK_URL = (process.env.OIL_TANK_URL || 'http://oil-tank.local:8080').replace(/\/+$/, '');
let oilCache = { at: 0, data: null };

function parseOilCsv(text) {
  // date,end_gal,used_gal,added_gal
  const rows = String(text).trim().split('\n');
  rows.shift(); // header
  return rows.map((l) => {
    const [date, end_gal, used_gal, added_gal] = l.split(',');
    return { date, end_gal: +end_gal, used_gal: +used_gal, added_gal: +added_gal };
  }).filter((r) => r.date && !Number.isNaN(r.used_gal));
}

function demoOil() {
  const cap = 275, avg = 3.2;
  const hist = [];
  let end = 120;
  for (let i = 59; i >= 0; i--) {
    const d = new Date(); d.setDate(d.getDate() - i);
    const date = d.toISOString().slice(0, 10);
    let used = Math.max(0, avg + Math.sin(i / 3) * 1.4 + (Math.random() - 0.5));
    let added = 0;
    if (i === 34) { added = 180; end += added; used += 0; } // a delivery
    end = Math.max(20, end - used + (added ? 0 : 0));
    hist.push({ date, end_gal: +end.toFixed(1), used_gal: +used.toFixed(2), added_gal: added });
  }
  const gallons = hist[hist.length - 1].end_gal;
  return {
    host: OIL_TANK_URL, demo: true, status: 'OK', sensor_ok: true, low: false, filling: false,
    percent: +(gallons / cap * 100).toFixed(1), gallons, capacity_gal: cap,
    level_in: 18.4, avg_daily_gal: avg, used_today_gal: 2.1,
    days_to_low: +((gallons - cap * 0.25) / avg).toFixed(1),
    history: hist,
  };
}

app.get('/api/oil', async (req, res) => {
  if (DEMO) return res.json(demoOil());
  if (Date.now() - oilCache.at < 60 * 1000 && oilCache.data) return res.json(oilCache.data);
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const [apiR, csvR] = await Promise.all([
      fetch(OIL_TANK_URL + '/api', { signal: ctrl.signal }),
      fetch(OIL_TANK_URL + '/history.csv', { signal: ctrl.signal }).catch(() => null),
    ]);
    clearTimeout(timer);
    if (!apiR.ok) throw new Error('api HTTP ' + apiR.status);
    const data = await apiR.json();
    data.host = OIL_TANK_URL;
    try { data.history = csvR && csvR.ok ? parseOilCsv(await csvR.text()) : []; }
    catch { data.history = []; }
    oilCache = { at: Date.now(), data };
    res.json(data);
  } catch (e) {
    res.json({ unavailable: true, host: OIL_TANK_URL, error: e.message });
  }
});

// General settings, editable from the wall (persisted to settings.json).
app.get('/api/settings', (req, res) => res.json(settings));
app.post('/api/settings', (req, res) => {
  const b = req.body || {};
  const num = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  if (b.lat !== undefined) settings.lat = String(b.lat).trim();
  if (b.lon !== undefined) settings.lon = String(b.lon).trim();
  if (b.tempUnit !== undefined) settings.tempUnit = b.tempUnit === 'celsius' ? 'celsius' : 'fahrenheit';
  settings.idleMinutes = num(b.idleMinutes, 1, 120, settings.idleMinutes);
  settings.photoSeconds = num(b.photoSeconds, 3, 120, settings.photoSeconds);
  settings.presentDim = num(b.presentDim, 0, 0.9, settings.presentDim);
  saveSettings();
  weatherCache = { at: 0, data: null }; // re-fetch weather (location may have changed)
  res.json(settings);
});

// ZIP -> lat/lon via zippopotam.us (free, no key). US ZIPs.
app.get('/api/geocode', async (req, res) => {
  const zip = String(req.query.zip || '').trim();
  if (!/^\d{5}$/.test(zip)) return res.status(400).json({ error: 'Enter a 5-digit ZIP code' });
  try {
    const r = await fetch(`https://api.zippopotam.us/us/${zip}`);
    if (!r.ok) return res.status(404).json({ error: 'ZIP not found' });
    const j = await r.json();
    const p = (j.places || [])[0];
    if (!p) return res.status(404).json({ error: 'ZIP not found' });
    res.json({ lat: p.latitude, lon: p.longitude, place: `${p['place name']}, ${p['state abbreviation']}` });
  } catch (e) {
    res.status(502).json({ error: e.message });
  }
});

// ---- System control (needs sudoers rules from setup-kiosk.sh) --------------
const SUDO = (typeof process.getuid === 'function' && process.getuid() === 0) ? '' : 'sudo -n ';

// Check GitHub for a new version and apply it (via the separate update service,
// so the app restart can't kill the update mid-flight).
app.post('/api/update', (req, res) => {
  exec('git fetch --quiet origin && echo "$(git rev-parse HEAD) $(git rev-parse @{u})"',
    { cwd: __dirname, timeout: 30000 }, (err, stdout) => {
      if (err) return res.status(500).json({ ok: false, error: 'git fetch failed (no network or no remote?)' });
      const [local, remote] = stdout.trim().split(/\s+/);
      if (!remote) return res.status(500).json({ ok: false, error: 'no GitHub remote configured' });
      if (local === remote) return res.json({ ok: true, updated: false, message: 'Already up to date' });
      exec(SUDO + 'systemctl start familycal-update.service', { timeout: 10000 }, (e2, _o, se2) => {
        if (e2) return res.status(500).json({ ok: false, error: (se2 || e2.message).trim() });
        res.json({ ok: true, updated: true, message: 'Update found — the wall will reload shortly' });
      });
    });
});

app.post('/api/reboot', (req, res) => {
  exec(SUDO + 'systemctl reboot', { timeout: 10000 }, (err, _o, stderr) => {
    if (err) return res.status(500).json({ ok: false, error: (stderr || err.message).trim() });
    res.json({ ok: true });
  });
});

// Restart NetworkManager to recover a dropped Wi-Fi/network connection without
// a full reboot. Only external interfaces bounce; loopback (this request) is
// unaffected, so the response still reaches the kiosk.
app.post('/api/restart-network', (req, res) => {
  exec(SUDO + 'systemctl restart NetworkManager', { timeout: 20000 }, (err, _o, stderr) => {
    if (err) return res.status(500).json({ ok: false, error: (stderr || err.message).trim() });
    res.json({ ok: true });
  });
});

app.get('/api/auth/login', (req, res) => {
  if (!oauth) return res.status(400).send('No Google credentials configured.');
  const url = oauth.generateAuthUrl({ access_type: 'offline', prompt: 'consent', scope: SCOPES });
  res.redirect(url);
});

app.get('/api/auth/callback', async (req, res) => {
  try {
    const { tokens } = await oauth.getToken(req.query.code);
    oauth.setCredentials(tokens);
    fs.writeFileSync(TOKEN_PATH, JSON.stringify(tokens, null, 2));
    res.send('<h1>Connected. You can close this tab.</h1><script>setTimeout(()=>window.close(),1500)</script>');
  } catch (e) {
    console.error(e);
    res.status(500).send('Auth failed: ' + e.message);
  }
});

// List events in a time window.
app.get('/api/events', async (req, res) => {
  if (DEMO) {
    const min = req.query.timeMin ? new Date(req.query.timeMin) : new Date(0);
    const max = req.query.timeMax ? new Date(req.query.timeMax) : new Date(8.64e15);
    const start = (e) => new Date(e.start.dateTime || e.start.date + 'T00:00:00');
    return res.json(
      demoEvents.filter((e) => start(e) >= min && start(e) <= max).sort((a, b) => start(a) - start(b))
    );
  }
  try {
    const timeMin = req.query.timeMin || new Date().toISOString();
    const { data } = await calendar.events.list({
      calendarId: CALENDAR_ID,
      timeMin,
      timeMax: req.query.timeMax,
      singleEvents: true,
      orderBy: 'startTime',
      maxResults: 500,
    });
    res.json(data.items || []);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Create an event. Body: { summary, start, end, allDay }
app.post('/api/events', async (req, res) => {
  const { summary, start, end, allDay } = req.body;
  const event = { summary };
  if (allDay) { event.start = { date: start }; event.end = { date: end || start }; }
  else { event.start = { dateTime: start }; event.end = { dateTime: end }; }
  if (DEMO) {
    event.id = 'demo-' + Date.now();
    demoEvents.push(event);
    return res.json(event);
  }
  try {
    const { data } = await calendar.events.insert({ calendarId: CALENDAR_ID, requestBody: event });
    res.json(data);
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.delete('/api/events/:id', async (req, res) => {
  if (DEMO) {
    demoEvents = demoEvents.filter((e) => e.id !== req.params.id);
    return res.json({ ok: true });
  }
  try {
    await calendar.events.delete({ calendarId: CALENDAR_ID, eventId: req.params.id });
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// Recursively list image files under PHOTOS_DIR, so photos can be organized in
// subfolders (e.g. photos/shared/ managed by the Mac sync, photos/ for ones
// added by hand). Hidden files/dirs are skipped.
function listLocalPhotos(dir, rel = '') {
  const out = [];
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    const r = rel ? rel + '/' + e.name : e.name;
    if (e.isDirectory()) out.push(...listLocalPhotos(path.join(dir, e.name), r));
    else if (/\.(jpe?g|png|webp|gif)$/i.test(e.name)) {
      out.push('/photos/' + r.split('/').map(encodeURIComponent).join('/'));
    }
  }
  return out;
}

// Photo gallery: local files in ./photos (recursively), and/or an iCloud shared album.
app.get('/api/photos', async (req, res) => {
  if (DEMO) return res.json(['/demo/photo1.svg', '/demo/photo2.svg', '/demo/photo3.svg']);
  const out = [];
  if (fs.existsSync(PHOTOS_DIR)) out.push(...listLocalPhotos(PHOTOS_DIR));
  if (album.albumConfigured()) {
    try {
      const guids = await album.listGuids();
      out.push(...guids.map((g) => '/photo/' + encodeURIComponent(g)));
    } catch (e) {
      console.warn('iCloud album fetch failed:', e.message);
    }
  }
  res.json(out);
});
app.use('/photos', express.static(PHOTOS_DIR));

// Redirect a shared-album photo to its current signed iCloud URL (refreshed as
// signed URLs expire), so the screensaver <img> always loads.
app.get('/photo/:guid', async (req, res) => {
  try {
    const url = await album.urlForGuid(req.params.guid);
    if (!url) return res.status(404).end();
    res.redirect(url);
  } catch (e) {
    res.status(502).end();
  }
});

// ---- Shopping / Costco lists (Apple Reminders via iCloud CalDAV) ------------
// Demo store so the UI works without Apple credentials — one array per list.
const demoLists = DEMO
  ? {
      Shopping: [
        { uid: 'd1', title: 'Milk', done: false },
        { uid: 'd2', title: 'Eggs', done: false },
        { uid: 'd3', title: 'Bananas 🍌', done: false },
        { uid: 'd4', title: 'Bread', done: false },
        { uid: 'd5', title: 'Coffee ☕', done: true },
      ],
      Costco: [
        { uid: 'c1', title: 'Rotisserie chicken 🍗', done: false },
        { uid: 'c2', title: 'Paper towels', done: false },
        { uid: 'c3', title: 'Olive oil', done: false },
        { uid: 'c4', title: 'Kirkland coffee', done: true },
      ],
    }
  : {};
const DEMO_LIST_NAMES = ['Shopping', 'Costco'];

// Where list data comes from:
//   demo   – in-memory sample lists (UI building)
//   bridge – iPad Shortcuts bridge (shared Apple Reminders; the working path here)
//   caldav – direct iCloud CalDAV (only works for non-shared lists)
//   none   – not configured
const LIST_MODE =
  process.env.LIST_MODE ||
  (DEMO ? 'demo' : reminders.caldavConfigured() ? 'caldav' : 'none');

// A tiny adapter so demo lists share the same interface as bridge/caldav.
const demoBackend = {
  listNames: () => DEMO_LIST_NAMES,
  getItems: (name) => demoLists[name] || [],
  addItem: (name, title) => {
    const item = { uid: 'x' + Date.now(), title, done: false };
    (demoLists[name] ||= []).push(item);
    return item;
  },
  setDone: (name, uid, done) => {
    const item = (demoLists[name] || []).find((i) => i.uid === uid);
    if (item) item.done = done;
    return { uid, done };
  },
  removeItem: (name, uid) => {
    demoLists[name] = (demoLists[name] || []).filter((i) => i.uid !== uid);
    return { ok: true };
  },
};

// Pick the backend for list operations. bridge + demo are synchronous; caldav is
// async (network) — Promise.resolve() lets us await all three uniformly.
function listBackend() {
  if (LIST_MODE === 'bridge') return bridge;
  if (LIST_MODE === 'caldav') return reminders;
  if (LIST_MODE === 'demo') return demoBackend;
  return null;
}

// If the iPad's Sync Loop dies, the lists silently go stale — surface that.
const BRIDGE_STALE_SEC = Number(process.env.BRIDGE_STALE_MIN || 10) * 60;

app.get('/api/lists', (req, res) => {
  const b = listBackend();
  if (!b) return res.json({ configured: false, names: [] });
  // The To-Do list gets its own tab, so keep it out of the Lists chips.
  const names = b.listNames().filter((n) => n.toLowerCase() !== TODO_LIST.toLowerCase());
  const out = { configured: true, mode: LIST_MODE, names };
  if (LIST_MODE === 'bridge') {
    const { lastPushAgoSec } = bridge.status();
    out.lastPushAgoSec = lastPushAgoSec;
    out.stale = lastPushAgoSec == null || lastPushAgoSec > BRIDGE_STALE_SEC;
  }
  res.json(out);
});

app.get('/api/list/:name', async (req, res) => {
  const b = listBackend();
  const name = req.params.name;
  if (!b) return res.json({ configured: false, name, items: [] });
  try {
    res.json({ configured: true, name, items: await Promise.resolve(b.getItems(name)) });
  } catch (e) {
    res.status(500).json({ configured: true, name, error: e.message, items: [] });
  }
});

app.post('/api/list/:name', async (req, res) => {
  const b = listBackend();
  const title = (req.body.title || '').trim();
  if (!b) return res.status(400).json({ error: 'Lists not configured' });
  if (!title) return res.status(400).json({ error: 'Empty title' });
  try { res.json(await Promise.resolve(b.addItem(req.params.name, title))); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.patch('/api/list/:name/:uid', async (req, res) => {
  const b = listBackend();
  if (!b) return res.status(400).json({ error: 'Lists not configured' });
  try { res.json(await Promise.resolve(b.setDone(req.params.name, req.params.uid, !!req.body.done))); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

app.delete('/api/list/:name/:uid', async (req, res) => {
  const b = listBackend();
  if (!b) return res.status(400).json({ error: 'Lists not configured' });
  try { res.json(await Promise.resolve(b.removeItem(req.params.name, req.params.uid))); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// ---- iPad bridge endpoints (Shortcuts talks to these) ----------------------
// Optional shared secret so only your iPad can push/pull.
const BRIDGE_TOKEN = process.env.BRIDGE_TOKEN || '';
function bridgeAuth(req, res, next) {
  if (BRIDGE_TOKEN && req.get('x-bridge-token') !== BRIDGE_TOKEN) {
    return res.status(401).json({ error: 'bad or missing x-bridge-token' });
  }
  next();
}

// iPad reports the current Reminders state. Body: { lists: { Shopping: [{title,done}], ... } }
app.post('/api/bridge/push', bridgeAuth, (req, res) => {
  bridge.setMirror(req.body.lists || {});
  res.json({ ok: true, ...bridge.status() });
});
// Simplest path for Shortcuts: POST one list as newline-separated names in the
// body (Content-Type doesn't matter). e.g. POST /api/bridge/push-list/Shopping
app.post('/api/bridge/push-list/:name', bridgeAuth, express.text({ type: '*/*' }), (req, res) => {
  const names = String(req.body || '').split('\n').map((s) => s.trim()).filter(Boolean);
  bridge.setListMirror(req.params.name, names);
  res.json({ ok: true, ...bridge.status() });
});
// Simple per-list write-back for Shortcuts: returns {add:[…], remove:[…]} for
// that list and clears them. e.g. GET /api/bridge/apply/Shopping
app.get('/api/bridge/apply/:name', bridgeAuth, (req, res) => res.json(bridge.drainList(req.params.name)));

// Text versions (most Shortcuts-friendly): newline-separated names, drained.
// GET /api/bridge/adds/Shopping and /api/bridge/removes/Shopping
app.get('/api/bridge/adds/:name', bridgeAuth, (req, res) =>
  res.type('text/plain').send(bridge.drainKindText(req.params.name, 'add')));
app.get('/api/bridge/removes/:name', bridgeAuth, (req, res) =>
  res.type('text/plain').send(bridge.drainKindText(req.params.name, 'remove')));

// iPad pulls the wall's pending edits, applies them to Reminders, then acks.
app.get('/api/bridge/pull', bridgeAuth, (req, res) => res.json(bridge.pullOps()));
app.post('/api/bridge/ack', bridgeAuth, (req, res) =>
  res.json(bridge.ackOps(Number(req.body.token) || 0)));
app.get('/api/bridge/status', bridgeAuth, (req, res) => res.json(bridge.status()));

// ---- Wall-hosted To-Do list (stored on the Pi, persists across restarts) ----
const TODO_PATH = path.join(__dirname, 'todo.json');
let todos = [];
try { if (fs.existsSync(TODO_PATH)) todos = JSON.parse(fs.readFileSync(TODO_PATH, 'utf8')); } catch {}
if (DEMO && !todos.length) {
  todos = [
    { uid: 't1', title: 'Water the plants 🌱', done: false },
    { uid: 't2', title: 'Call the plumber', done: false },
    { uid: 't3', title: 'RSVP to the party', done: true },
  ];
}
function saveTodos() {
  if (DEMO) return; // don't write demo data to disk
  try { fs.writeFileSync(TODO_PATH, JSON.stringify(todos, null, 2)); }
  catch (e) { console.warn('todo save failed:', e.message); }
}

app.get('/api/todo', (req, res) => res.json({ items: todos }));
app.post('/api/todo', (req, res) => {
  const title = (req.body.title || '').trim();
  if (!title) return res.status(400).json({ error: 'Empty title' });
  const item = { uid: 't' + Date.now(), title, done: false };
  todos.push(item); saveTodos();
  res.json(item);
});
app.patch('/api/todo/:uid', (req, res) => {
  const done = !!req.body.done;
  const item = todos.find((t) => t.uid === req.params.uid);
  if (item) { item.done = done; saveTodos(); }
  res.json({ uid: req.params.uid, done });
});
app.delete('/api/todo/:uid', (req, res) => {
  todos = todos.filter((t) => t.uid !== req.params.uid); saveTodos();
  res.json({ ok: true });
});

// ---- Presence (mmWave radar; see radar.py) ---------------------------------
// The radar service POSTs state changes here; the wall polls it to decide
// whether to sleep, show the screensaver, or wake to the agenda.
let presence = { state: 'unknown', distanceMm: null, at: 0 };
const PRESENCE_STALE_SEC = 15; // if the radar stops reporting, fall back to the idle timer

app.post('/api/presence', (req, res) => {
  const state = String(req.body.state || '').toLowerCase();
  if (!['empty', 'present', 'engaged'].includes(state)) {
    return res.status(400).json({ error: 'state must be empty|present|engaged' });
  }
  presence = { state, distanceMm: req.body.distanceMm ?? null, at: Date.now() };
  res.json({ ok: true });
});

app.get('/api/presence', (req, res) => {
  const ageSec = presence.at ? (Date.now() - presence.at) / 1000 : null;
  const active = ageSec != null && ageSec < PRESENCE_STALE_SEC; // is the radar alive?
  res.json({
    active,
    state: active ? presence.state : 'unknown',
    distanceMm: presence.distanceMm,
    ageSec,
  });
});

// Radar zone config — set from the wall's Settings, read live by radar.py.
const RADAR_CFG_PATH = path.join(__dirname, 'radar-config.json');
let radarCfg = {
  nearMm: Number(process.env.RADAR_NEAR_MM || 610),
  nearExitMm: Number(process.env.RADAR_NEAR_EXIT_MM || 760),
  dwellS: Number(process.env.RADAR_ENGAGE_DWELL_S || 2),
  emptyAfterS: Number(process.env.RADAR_EMPTY_AFTER_S || 45),
  awayGraceS: Number(process.env.RADAR_AWAY_GRACE_S || 0), // keep Agenda up after stepping away
};
try {
  if (fs.existsSync(RADAR_CFG_PATH)) radarCfg = { ...radarCfg, ...JSON.parse(fs.readFileSync(RADAR_CFG_PATH, 'utf8')) };
} catch {}

// Restart the radar service (re-runs its port autodetect). Needs a sudoers rule
// (installed by setup-radar.sh) so the app can restart it without a password.
app.post('/api/radar/reconnect', (req, res) => {
  const asRoot = typeof process.getuid === 'function' && process.getuid() === 0;
  const cmd = (asRoot ? '' : 'sudo -n ') + 'systemctl restart familycal-radar';
  exec(cmd, { timeout: 10000 }, (err, _out, stderr) => {
    if (err) return res.status(500).json({ ok: false, error: (stderr || err.message).trim() });
    res.json({ ok: true });
  });
});

app.get('/api/radar/config', (req, res) => res.json(radarCfg));
app.post('/api/radar/config', (req, res) => {
  const b = req.body || {};
  const clamp = (v, lo, hi, d) => { const n = Number(v); return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : d; };
  radarCfg = {
    nearMm: clamp(b.nearMm, 150, 6000, radarCfg.nearMm),
    nearExitMm: clamp(b.nearExitMm, 150, 6500, radarCfg.nearExitMm),
    dwellS: clamp(b.dwellS, 0, 10, radarCfg.dwellS),
    emptyAfterS: clamp(b.emptyAfterS, 5, 600, radarCfg.emptyAfterS),
    awayGraceS: clamp(b.awayGraceS, 0, 300, radarCfg.awayGraceS),
  };
  if (radarCfg.nearExitMm < radarCfg.nearMm) radarCfg.nearExitMm = radarCfg.nearMm + 150; // exit >= near
  try { fs.writeFileSync(RADAR_CFG_PATH, JSON.stringify(radarCfg, null, 2)); }
  catch (e) { console.warn('radar cfg save:', e.message); }
  res.json(radarCfg);
});

// ---- Trash / recycling reminder --------------------------------------------
const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const dayIndex = (n) => DAY_NAMES.indexOf(String(n || '').trim().toLowerCase());
const TRASH_DAY = dayIndex(process.env.TRASH_DAY);
const RECYCLING_DAY = dayIndex(process.env.RECYCLING_DAY);
const RECYCLING_BIWEEKLY = /^true$/i.test(process.env.RECYCLING_BIWEEKLY || '');
const RECYCLING_ANCHOR = process.env.RECYCLING_ANCHOR; // a date that WAS a recycling week

function startOfWeek(d) {
  const x = new Date(d); x.setHours(0, 0, 0, 0); x.setDate(x.getDate() - x.getDay());
  return x;
}
// For biweekly recycling: is the given date's week "on"?
function isRecyclingWeek(date) {
  if (!RECYCLING_BIWEEKLY || !RECYCLING_ANCHOR) return true;
  const anchor = new Date(RECYCLING_ANCHOR + 'T00:00:00');
  const weeks = Math.round((startOfWeek(date) - startOfWeek(anchor)) / (7 * 86400000));
  return ((weeks % 2) + 2) % 2 === 0;
}
function collectionsOn(date) {
  const out = [];
  if (TRASH_DAY >= 0 && date.getDay() === TRASH_DAY) out.push('🗑️ Trash');
  if (RECYCLING_DAY >= 0 && date.getDay() === RECYCLING_DAY && isRecyclingWeek(date)) out.push('♻️ Recycling');
  return out;
}

// Shown in the evening before collection, and the morning of.
app.get('/api/bins', (req, res) => {
  if (TRASH_DAY < 0 && RECYCLING_DAY < 0) return res.json({ show: false });
  const now = new Date();
  const today = new Date(now); today.setHours(0, 0, 0, 0);
  const tomorrow = new Date(today); tomorrow.setDate(today.getDate() + 1);
  const hour = now.getHours();

  const tomorrows = collectionsOn(tomorrow);
  if (tomorrows.length && hour >= 15) {
    return res.json({ show: true, text: `${tomorrows.join(' + ')} — put the bins out tonight` });
  }
  const todays = collectionsOn(today);
  if (todays.length && hour < 12) {
    return res.json({ show: true, text: `${todays.join(' + ')} — collection today` });
  }
  res.json({ show: false });
});

// ---- Weather (Open-Meteo, free, no API key) --------------------------------
// Live location/unit from the general settings (editable from the wall).
const LAT = () => settings.lat;
const LON = () => settings.lon;
const TEMP_UNIT = () => settings.tempUnit;
let weatherCache = { at: 0, data: null };

// Map WMO weather codes to an emoji + short label.
function wmo(code) {
  if (code === 0) return ['☀️', 'Clear'];
  if ([1, 2].includes(code)) return ['🌤️', 'Partly cloudy'];
  if (code === 3) return ['☁️', 'Cloudy'];
  if ([45, 48].includes(code)) return ['🌫️', 'Fog'];
  if ([51, 53, 55, 56, 57].includes(code)) return ['🌦️', 'Drizzle'];
  if ([61, 63, 65, 66, 67, 80, 81, 82].includes(code)) return ['🌧️', 'Rain'];
  if ([71, 73, 75, 77, 85, 86].includes(code)) return ['❄️', 'Snow'];
  if ([95, 96, 99].includes(code)) return ['⛈️', 'Storm'];
  return ['🌡️', 'Weather'];
}

// Representative hours for the time-of-day breakdown.
const DAY_PARTS = [
  { key: 'morning', label: 'Morning', hour: 8 },
  { key: 'midday', label: 'Midday', hour: 13 },
  { key: 'evening', label: 'Evening', hour: 18 },
  { key: 'night', label: 'Night', hour: 22 },
];

// US AQI -> category + color.
function aqiInfo(v) {
  if (v == null || Number.isNaN(v)) return null;
  const value = Math.round(v);
  if (value <= 50) return { value, category: 'Good', color: '#35c28b' };
  if (value <= 100) return { value, category: 'Moderate', color: '#e6b800' };
  if (value <= 150) return { value, category: 'Sensitive', color: '#f5a623' };
  if (value <= 200) return { value, category: 'Unhealthy', color: '#e5484d' };
  if (value <= 300) return { value, category: 'Very Unhealthy', color: '#b56cf0' };
  return { value, category: 'Hazardous', color: '#8b2f4a' };
}

// Air quality (separate Open-Meteo endpoint; also free, no key). Best-effort.
async function fetchAqi() {
  try {
    const url = `https://air-quality-api.open-meteo.com/v1/air-quality?latitude=${LAT()}` +
      `&longitude=${LON()}&current=us_aqi&timezone=auto`;
    const r = await fetch(url);
    const j = await r.json();
    return aqiInfo(j.current?.us_aqi);
  } catch { return null; }
}

function demoWeather() {
  // 7-day synthetic forecast with a plausible hourly temperature curve.
  const codes = [0, 1, 2, 61, 3, 80, 1];
  const daily = codes.map((code, i) => {
    const d = new Date(); d.setDate(d.getDate() + i);
    const iso = d.toISOString().slice(0, 10);
    const [emoji] = wmo(code);
    const base = 62 - i, swing = 16;
    // Diurnal curve: coolest ~5am, warmest ~3pm.
    const hourly = Array.from({ length: 24 }, (_, h) => {
      const t = Math.round(base + swing * Math.sin(((h - 9) / 24) * 2 * Math.PI) * 0.5 + swing * 0.5);
      const p = [61, 80].includes(code) ? Math.max(0, Math.round(60 * Math.sin((h / 24) * Math.PI))) : (h % 7) * 4;
      return { h, t, p };
    });
    const temps = hourly.map((x) => x.t);
    const parts = DAY_PARTS.map((pp) => {
      const hr = hourly[pp.hour];
      return { key: pp.key, label: pp.label, temp: hr.t, pop: hr.p, emoji };
    });
    return {
      date: iso, code, emoji,
      hi: Math.max(...temps), lo: Math.min(...temps),
      sunrise: `${iso}T06:${pad2(8 + i)}`, sunset: `${iso}T20:${pad2(20 - i)}`,
      parts, hourly,
    };
  });
  const [emoji, text] = wmo(codes[0]);
  return {
    temp: 72, feels: 74, code: codes[0], hi: daily[0].hi, lo: daily[0].lo, emoji, text, daily,
    sunrise: daily[0].sunrise, sunset: daily[0].sunset,
    aqi: { value: 42, category: 'Good', color: '#35c28b' }, demo: true,
  };
}
const pad2 = (n) => String(n).padStart(2, '0');

app.get('/api/weather', async (req, res) => {
  if (DEMO && (!LAT() || !LON())) return res.json(demoWeather());
  if (!LAT() || !LON()) return res.json({ unavailable: true });
  // Cache for 15 minutes.
  if (Date.now() - weatherCache.at < 15 * 60 * 1000 && weatherCache.data) {
    return res.json(weatherCache.data);
  }
  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${LAT()}&longitude=${LON()}` +
      `&current=temperature_2m,apparent_temperature,weather_code` +
      `&hourly=temperature_2m,weather_code,precipitation_probability` +
      `&daily=weather_code,temperature_2m_max,temperature_2m_min,sunrise,sunset` +
      `&forecast_days=7&temperature_unit=${TEMP_UNIT()}&timezone=auto`;
    const r = await fetch(url);
    const j = await r.json();
    const [emoji, text] = wmo(j.current.weather_code);
    const aqi = await fetchAqi();

    // Index hourly data by date -> hour.
    const byDate = {};
    j.hourly.time.forEach((iso, i) => {
      const [date, hm] = iso.split('T');
      const hour = Number(hm.slice(0, 2));
      (byDate[date] ||= {})[hour] = {
        t: j.hourly.temperature_2m[i],
        p: j.hourly.precipitation_probability?.[i] ?? 0,
        c: j.hourly.weather_code[i],
      };
    });

    const daily = j.daily.time.map((date, i) => {
      const [dEmoji] = wmo(j.daily.weather_code[i]);
      const hrs = byDate[date] || {};
      const hourly = Array.from({ length: 24 }, (_, h) => ({
        h, t: Math.round(hrs[h]?.t ?? j.daily.temperature_2m_min[i]), p: hrs[h]?.p ?? 0,
      }));
      const parts = DAY_PARTS.map((pp) => {
        const hr = hrs[pp.hour];
        const [pEmoji] = wmo(hr ? hr.c : j.daily.weather_code[i]);
        return {
          key: pp.key, label: pp.label,
          temp: Math.round(hr?.t ?? j.daily.temperature_2m_max[i]),
          pop: hr?.p ?? 0, emoji: pEmoji,
        };
      });
      return {
        date, code: j.daily.weather_code[i], emoji: dEmoji,
        hi: Math.round(j.daily.temperature_2m_max[i]),
        lo: Math.round(j.daily.temperature_2m_min[i]),
        sunrise: j.daily.sunrise?.[i], sunset: j.daily.sunset?.[i],
        parts, hourly,
      };
    });

    const data = {
      temp: j.current.temperature_2m,
      feels: j.current.apparent_temperature,
      code: j.current.weather_code,
      hi: daily[0].hi, lo: daily[0].lo, emoji, text, daily,
      sunrise: daily[0].sunrise, sunset: daily[0].sunset, aqi,
    };
    weatherCache = { at: Date.now(), data };
    res.json(data);
  } catch (e) {
    res.json({ unavailable: true, error: e.message });
  }
});

app.listen(PORT, () => {
  console.log(`Family Calendar running at http://localhost:${PORT}${DEMO ? '  [DEMO MODE]' : ''}`);
  if (!DEMO && !isAuthed()) console.log('Not connected to Google yet — open the app and tap "Connect Google".');
});
