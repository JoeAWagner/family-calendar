// ---- Small helpers ---------------------------------------------------------
const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const pad = (n) => String(n).padStart(2, '0');
const api = (url, opts) => fetch(url, opts).then((r) => r.json());

let config = { authed: false, idleMinutes: 3 };
let events = [];
let monthCursor = new Date();
let weekOffset = 0; // weeks away from the current week
let weatherFull = null; // last full /api/weather response (declared early: the clock reads it)

// ---- Clock + auto day/night theme ------------------------------------------
function tickClock() {
  const now = new Date();
  $('#time').textContent = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true });
  $('#date').textContent = now.toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric' });
  const ss = $('#ssClock');
  if (ss) ss.textContent = now.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true });
  updateTheme();
  updateDimmer();
}

// Scheduled brightness: bright by day, gradually dimmed late evening/overnight.
// This is a software dimmer (an overlay); for true backlight control on the Pi
// see rpi-backlight in the README.
const MAX_DIM = 0.55;
function computeDim() {
  const now = new Date();
  const h = now.getHours() + now.getMinutes() / 60;
  if (h >= 7 && h < 20) return 0;             // daytime: full brightness
  if (h >= 20 && h < 23) return MAX_DIM * (h - 20) / 3; // dusk ramp down
  if (h >= 6 && h < 7) return MAX_DIM * (7 - h);        // dawn ramp up
  return MAX_DIM;                              // 23:00–06:00: dimmest
}
// Presence sets a dim *floor* (never brighter than the time schedule):
//   engaged  -> 0    (at the wall: full time-based brightness)
//   present  -> presentDim (idling in the room: dimmer)
//   empty    -> 1    (black; radar also cuts the backlight)
let dimOverride = null;
function setDimOverride(v) { dimOverride = v; updateDimmer(); }
function updateDimmer() {
  const el = $('#dimmer');
  if (!el) return;
  const base = computeDim();
  const v = dimOverride != null ? Math.max(base, dimOverride) : base;
  el.style.opacity = v.toFixed(3);
}
// Theme: auto (dark in evening), or manually forced light/dark via the toggle.
let themeMode = localStorage.getItem('themeMode') || 'auto'; // auto | light | dark
// Night = before today's sunrise or after today's sunset (from the weather feed);
// falls back to fixed hours until the forecast loads.
const isNightNow = () => {
  const sr = weatherFull && weatherFull.sunrise && new Date(weatherFull.sunrise);
  const ss = weatherFull && weatherFull.sunset && new Date(weatherFull.sunset);
  if (sr && ss && !isNaN(sr) && !isNaN(ss)) { const now = new Date(); return now < sr || now >= ss; }
  const h = new Date().getHours(); return h >= 20 || h < 7;
};
function updateTheme() {
  const night = themeMode === 'dark' || (themeMode === 'auto' && isNightNow());
  document.body.classList.toggle('night', night);
  const btn = $('#themeToggle');
  if (btn) btn.textContent = themeMode === 'auto' ? '🌗' : themeMode === 'dark' ? '🌙' : '☀️';
}
function cycleTheme() {
  themeMode = themeMode === 'auto' ? 'light' : themeMode === 'light' ? 'dark' : 'auto';
  localStorage.setItem('themeMode', themeMode);
  updateTheme();
}
$('#themeToggle')?.addEventListener('click', cycleTheme);
setInterval(tickClock, 1000);
tickClock();

// ---- Settings (radar zones + live connection) ------------------------------
const MM_PER_FT = 305;
const ft = (mm) => (mm / MM_PER_FT).toFixed(1);
let settingsTimer = null;
let radarSettings = { awayGraceS: 0 }; // radar/zone config the app reacts to

async function loadRadarSettings() {
  try { radarSettings = await api('/api/radar/config'); } catch {}
}

async function openSettings() {
  const [cfg, gen] = await Promise.all([
    api('/api/radar/config').catch(() => null),
    api('/api/settings').catch(() => null),
  ]);
  if (cfg) {
    radarSettings = cfg;
    $('#setNear').value = (cfg.nearMm / MM_PER_FT).toFixed(1);
    $('#setDwell').value = cfg.dwellS;
    $('#setEmpty').value = Math.round(cfg.emptyAfterS);
    $('#setAway').value = Math.round(cfg.awayGraceS || 0);
  }
  if (gen) {
    $('#setDim').value = Math.round((1 - (gen.presentDim ?? 0.4)) * 100); // brightness %
    $('#setIdle').value = Math.round(gen.idleMinutes || 3);
    $('#setPhoto').value = Math.round(gen.photoSeconds || 8);
    $('#setLat').value = gen.lat || '';
    $('#setLon').value = gen.lon || '';
  }
  syncSettingLabels();
  $('#zipResult').textContent = '';
  $('#sysMsg').textContent = '';
  api('/api/version').then((v) => { $('#sysVersion').textContent = 'Version ' + (v.version || '').slice(0, 7); }).catch(() => {});
  $('#settingsModal').classList.remove('hidden');
  pollRadarStatus();
  settingsTimer = setInterval(pollRadarStatus, 1000); // live distance readout
}
function closeSettings() {
  $('#settingsModal').classList.add('hidden');
  clearInterval(settingsTimer);
}
function syncSettingLabels() {
  $('#setNearVal').textContent = `${(+$('#setNear').value).toFixed(1)} ft`;
  $('#setDwellVal').textContent = `${(+$('#setDwell').value).toFixed(1)} s`;
  $('#setEmptyVal').textContent = `${$('#setEmpty').value} s`;
  $('#setAwayVal').textContent = +$('#setAway').value === 0 ? 'Off' : `${$('#setAway').value} s`;
  $('#setDimVal').textContent = `${$('#setDim').value}%`;
  $('#setIdleVal').textContent = `${$('#setIdle').value} min`;
  $('#setPhotoVal').textContent = `${$('#setPhoto').value} s`;
}
async function pollRadarStatus() {
  let p;
  try { p = await api('/api/presence'); } catch { return; }
  const st = $('#radarStatus'), live = $('#radarLive');
  if (!p.active) {
    st.textContent = '🔴 Sensor not detected';
    st.className = 'radar-status off';
    live.textContent = 'No data from the radar service. Check the sensor and its USB adapter.';
    return;
  }
  st.textContent = '🟢 Sensor connected';
  st.className = 'radar-status on';
  if (p.distanceMm != null) {
    live.innerHTML = `📍 Detecting someone at <b>${ft(p.distanceMm)} ft</b> (${Math.round(p.distanceMm)} mm) — state: <b>${p.state}</b>`;
  } else {
    live.innerHTML = `👻 No one detected right now — state: <b>${p.state}</b>. Walk in front of the sensor to see the distance.`;
  }
}
async function saveSettings() {
  const nearMm = Math.round((+$('#setNear').value) * MM_PER_FT);
  const body = {
    nearMm,
    nearExitMm: nearMm + 150,        // keep-awake margin (auto)
    dwellS: +$('#setDwell').value,
    emptyAfterS: +$('#setEmpty').value,
    awayGraceS: +$('#setAway').value,
  };
  const genBody = {
    presentDim: 1 - (+$('#setDim').value) / 100, // brightness % -> dim
    idleMinutes: +$('#setIdle').value,
    photoSeconds: +$('#setPhoto').value,
    lat: $('#setLat').value.trim(),
    lon: $('#setLon').value.trim(),
  };
  const post = (url, b) => fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(b) }).then((r) => r.json()).catch(() => null);
  const [radar, gen] = await Promise.all([post('/api/radar/config', body), post('/api/settings', genBody)]);
  if (radar) radarSettings = radar;
  if (gen) { config.idleMinutes = gen.idleMinutes; config.photoSeconds = gen.photoSeconds; config.presentDim = gen.presentDim; }
  loadWeather(); // pick up a new location right away
  const btn = $('#setSave');
  btn.textContent = 'Saved ✓';
  setTimeout(() => { btn.textContent = 'Save'; }, 1500);
}
async function reconnectRadar() {
  const btn = $('#radarReconnect');
  btn.disabled = true; btn.textContent = 'Reconnecting…';
  const r = await fetch('/api/radar/reconnect', { method: 'POST' }).then((x) => x.json()).catch(() => ({ ok: false, error: 'no response' }));
  if (!r.ok) {
    $('#radarLive').textContent = 'Reconnect failed: ' + (r.error || 'unknown') +
      ' — run: sudo systemctl restart familycal-radar';
  }
  // The service takes a few seconds to reopen the port; the 1s status poll shows the result.
  setTimeout(() => { btn.disabled = false; btn.textContent = 'Reconnect sensor'; }, 6000);
}
async function lookupZip() {
  const zip = $('#setZip').value.trim();
  const out = $('#zipResult');
  out.textContent = 'Looking up…';
  const r = await fetch('/api/geocode?zip=' + encodeURIComponent(zip)).then((x) => x.json()).catch(() => ({ error: 'no response' }));
  if (r.error) { out.textContent = '⚠️ ' + r.error; return; }
  $('#setLat').value = r.lat;
  $('#setLon').value = r.lon;
  out.textContent = `📍 ${r.place} (${(+r.lat).toFixed(3)}, ${(+r.lon).toFixed(3)}) — Save to apply`;
}
async function checkUpdate() {
  const btn = $('#checkUpdate'), msg = $('#sysMsg');
  btn.disabled = true; msg.textContent = 'Checking GitHub…';
  const r = await fetch('/api/update', { method: 'POST' }).then((x) => x.json()).catch(() => ({ ok: false, error: 'no response' }));
  msg.textContent = r.ok ? (r.updated ? '⬇️ ' + r.message : '✓ ' + r.message) : '⚠️ ' + (r.error || 'update failed');
  setTimeout(() => { btn.disabled = false; }, 4000);
}
async function rebootPi() {
  const msg = $('#sysMsg');
  if ($('#rebootBtn').dataset.armed !== '1') {
    $('#rebootBtn').dataset.armed = '1';
    $('#rebootBtn').textContent = 'Tap again to confirm';
    setTimeout(() => { $('#rebootBtn').dataset.armed = '0'; $('#rebootBtn').textContent = 'Reboot'; }, 4000);
    return;
  }
  msg.textContent = 'Rebooting… the wall will come back in ~30s.';
  await fetch('/api/reboot', { method: 'POST' }).catch(() => {});
}
async function restartNetwork() {
  const btn = $('#restartNet'), msg = $('#sysMsg');
  btn.disabled = true; msg.textContent = 'Reconnecting Wi‑Fi… this takes a few seconds.';
  const r = await fetch('/api/restart-network', { method: 'POST' })
    .then((x) => x.json()).catch(() => ({ ok: false, error: 'no response' }));
  msg.textContent = r.ok ? '✓ Wi‑Fi restarted' : '⚠️ ' + (r.error || 'restart failed');
  setTimeout(() => { btn.disabled = false; }, 5000);
}
$('#settingsBtn')?.addEventListener('click', openSettings);
$('#setClose')?.addEventListener('click', closeSettings);
$('#setSave')?.addEventListener('click', saveSettings);
$('#radarReconnect')?.addEventListener('click', reconnectRadar);
$('#zipLookup')?.addEventListener('click', lookupZip);
$('#checkUpdate')?.addEventListener('click', checkUpdate);
$('#rebootBtn')?.addEventListener('click', rebootPi);
$('#restartNet')?.addEventListener('click', restartNetwork);
['#setNear', '#setDwell', '#setEmpty', '#setAway', '#setDim', '#setIdle', '#setPhoto']
  .forEach((s) => $(s)?.addEventListener('input', syncSettingLabels));

// ---- View switching --------------------------------------------------------
$$('nav button[data-view]').forEach((b) =>
  b.addEventListener('click', () => switchView(b.dataset.view))
);
function switchView(name) {
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === name));
  $$('nav button[data-view]').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  if (name === 'month') renderMonth();
  if (name === 'week') renderWeek();
  if (name === 'list') renderList();
  if (name === 'todo') renderTodo();
  if (name === 'oil') renderOil();
  if (name === 'doodle') fitCanvas();
}

// Week / month navigation arrows.
$('#weekPrev')?.addEventListener('click', () => { weekOffset -= 1; renderWeek(); });
$('#weekNext')?.addEventListener('click', () => { weekOffset += 1; renderWeek(); });
$('#weekToday')?.addEventListener('click', () => { weekOffset = 0; renderWeek(); });
$('#monthPrev')?.addEventListener('click', () => { monthCursor.setMonth(monthCursor.getMonth() - 1); renderMonth(); });
$('#monthNext')?.addEventListener('click', () => { monthCursor.setMonth(monthCursor.getMonth() + 1); renderMonth(); });
$('#monthToday')?.addEventListener('click', () => { monthCursor = new Date(); renderMonth(); });

// ---- Load events -----------------------------------------------------------
async function loadEvents() {
  if (!config.authed) return;
  // Wide window so week/month navigation has events: ~1 month back, ~6 ahead.
  const timeMin = new Date();
  timeMin.setHours(0, 0, 0, 0);
  timeMin.setDate(timeMin.getDate() - 31);
  const timeMax = new Date();
  timeMax.setHours(0, 0, 0, 0);
  timeMax.setDate(timeMax.getDate() + 183);
  try {
    events = await api(`/api/events?timeMin=${timeMin.toISOString()}&timeMax=${timeMax.toISOString()}`);
    if (!Array.isArray(events)) events = [];
  } catch { events = []; }
  renderAgenda();
  renderWeek();
  if ($('#month').classList.contains('active')) renderMonth();
}

function evStart(e) { return new Date(e.start.dateTime || e.start.date + 'T00:00:00'); }
function evIsAllDay(e) { return !e.start.dateTime; }

// Stable color per event title, so recurring items keep their color.
const PALETTE = ['var(--p0)', 'var(--p1)', 'var(--p2)', 'var(--p3)', 'var(--p4)', 'var(--p5)', 'var(--p6)'];
function evColor(e) {
  const s = e.summary || '';
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return PALETTE[h % PALETTE.length];
}

// ---- Weather rendering helpers --------------------------------------------
const PART_SHORT = { morning: 'AM', midday: 'Noon', evening: 'PM', night: 'Night' };

// Condition category from a WMO code (number) or the server's emoji (string).
function wxCat(x) {
  if (typeof x === 'number') {
    if (x === 0) return 'clear';
    if (x === 1 || x === 2) return 'partly';
    if (x === 3) return 'cloudy';
    if ([45, 48].includes(x)) return 'fog';
    if ([51, 53, 55, 56, 57].includes(x)) return 'drizzle';
    if ([61, 63, 65, 66, 67, 80, 81, 82].includes(x)) return 'rain';
    if ([71, 73, 75, 77, 85, 86].includes(x)) return 'snow';
    if ([95, 96, 99].includes(x)) return 'storm';
    return 'cloudy';
  }
  const k = (x || '').replace(/️/g, '');
  return { '☀': 'clear', '🌤': 'partly', '⛅': 'partly', '☁': 'cloudy', '🌫': 'fog',
    '🌦': 'drizzle', '🌧': 'rain', '❄': 'snow', '⛈': 'storm' }[k] || 'cloudy';
}

// SF-Symbols-style multicolor weather glyphs (scale to the parent's font-size).
const WX_CLOUD = '<path d="M7.3 18.4h9.1a3.8 3.8 0 0 0 .5-7.56A5.3 5.3 0 0 0 6.5 9.7 3.75 3.75 0 0 0 7.3 18.4Z" fill="#c3ccd9"/>';
const WX_SUN_RAYS = '<g fill="none" stroke="#ff9f0a" stroke-width="2" stroke-linecap="round">' +
  '<line x1="12" y1="2" x2="12" y2="4.4"/><line x1="12" y1="19.6" x2="12" y2="22"/>' +
  '<line x1="2" y1="12" x2="4.4" y2="12"/><line x1="19.6" y1="12" x2="22" y2="12"/>' +
  '<line x1="4.9" y1="4.9" x2="6.6" y2="6.6"/><line x1="17.4" y1="17.4" x2="19.1" y2="19.1"/>' +
  '<line x1="19.1" y1="4.9" x2="17.4" y2="6.6"/><line x1="6.6" y1="17.4" x2="4.9" y2="19.1"/></g>';
const WX_ICONS = {
  clear: WX_SUN_RAYS + '<circle cx="12" cy="12" r="4.8" fill="#ffb21a"/>',
  partly: '<g fill="none" stroke="#ff9f0a" stroke-width="1.7" stroke-linecap="round">' +
    '<line x1="7.5" y1="1.6" x2="7.5" y2="3.2"/><line x1="1.7" y1="7.5" x2="3.3" y2="7.5"/>' +
    '<line x1="3.4" y1="3.4" x2="4.6" y2="4.6"/><line x1="11.6" y1="3.4" x2="10.4" y2="4.6"/></g>' +
    '<circle cx="7.5" cy="7.5" r="3.1" fill="#ffb21a"/>' + WX_CLOUD,
  cloudy: '<path d="M5 15.5h7.5a3.2 3.2 0 0 0 .4-6.36A4.5 4.5 0 0 0 4.3 8 3.2 3.2 0 0 0 5 15.5Z" fill="#dfe5ee"/>' + WX_CLOUD,
  fog: WX_CLOUD + '<g stroke="#aeb7c2" stroke-width="1.8" stroke-linecap="round">' +
    '<line x1="6" y1="20.6" x2="15" y2="20.6"/><line x1="8.5" y1="22.4" x2="17" y2="22.4"/></g>',
  drizzle: WX_CLOUD + '<g stroke="#0a84ff" stroke-width="2" stroke-linecap="round">' +
    '<line x1="10" y1="19.8" x2="9.2" y2="21.8"/><line x1="14.5" y1="19.8" x2="13.7" y2="21.8"/></g>',
  rain: WX_CLOUD + '<g stroke="#0a84ff" stroke-width="2" stroke-linecap="round">' +
    '<line x1="9" y1="19.6" x2="8" y2="22"/><line x1="12.5" y1="19.6" x2="11.5" y2="22"/>' +
    '<line x1="16" y1="19.6" x2="15" y2="22"/></g>',
  snow: WX_CLOUD + '<g fill="#8fd3ff"><circle cx="9" cy="20.6" r="1.1"/>' +
    '<circle cx="12.5" cy="21.6" r="1.1"/><circle cx="16" cy="20.6" r="1.1"/></g>',
  storm: WX_CLOUD + '<path d="M12.6 18.6l-3.2 4.2h2.4l-1.2 3 4.1-4.5h-2.4l1.5-2.7z" fill="#ffcc00"/>',
};
function wxIcon(x, cls = '') {
  const cat = typeof x === 'string' && WX_ICONS[x] ? x : wxCat(x);
  return `<svg class="wxi ${cls}" viewBox="0 0 24 24" aria-hidden="true">${WX_ICONS[cat] || WX_ICONS.cloudy}</svg>`;
}

// Color for a normalized temperature (0 = coldest, 1 = hottest in the window),
// interpolated across a cool->warm scale for the Apple-style range bars.
const WX_SCALE = [[48, 176, 199], [52, 199, 89], [255, 214, 10], [255, 159, 10], [255, 69, 58]];
function wxTempColor(f) {
  f = Math.min(1, Math.max(0, f));
  const seg = f * (WX_SCALE.length - 1);
  const i = Math.min(WX_SCALE.length - 2, Math.floor(seg));
  const t = seg - i, a = WX_SCALE[i], b = WX_SCALE[i + 1];
  const c = (k) => Math.round(a[k] + (b[k] - a[k]) * t);
  return `rgb(${c(0)},${c(1)},${c(2)})`;
}

// Catmull-Rom -> cubic Bézier for an Apple-smooth temperature curve.
function wxSmooth(pts) {
  if (pts.length < 2) return '';
  let d = `M${pts[0].x.toFixed(1)},${pts[0].y.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i - 1] || pts[i], p1 = pts[i], p2 = pts[i + 1], p3 = pts[i + 2] || p2;
    const c1x = p1.x + (p2.x - p0.x) / 6, c1y = p1.y + (p2.y - p0.y) / 6;
    const c2x = p2.x - (p3.x - p1.x) / 6, c2y = p2.y - (p3.y - p1.y) / 6;
    d += ` C${c1x.toFixed(1)},${c1y.toFixed(1)} ${c2x.toFixed(1)},${c2y.toFixed(1)} ${p2.x.toFixed(1)},${p2.y.toFixed(1)}`;
  }
  return d;
}

// Hourly temperature sparkline (area + line + rain bars + "now" marker).
// preserveAspectRatio=none lets it stretch to fill its container width.
function wxSparkline(day, W, H) {
  const hrs = day.hourly || [];
  if (hrs.length < 2) return '';
  const temps = hrs.map((x) => x.t);
  const tmin = Math.min(...temps), tmax = Math.max(...temps);
  const range = Math.max(1, tmax - tmin);
  const padX = 4, padTop = 8, padBot = 6;
  const X = (h) => padX + (h / 23) * (W - 2 * padX);
  const Y = (t) => padTop + (1 - (t - tmin) / range) * (H - padTop - padBot);
  const pts = hrs.map((x) => ({ x: X(x.h), y: Y(x.t) }));
  const line = wxSmooth(pts);
  const area = `${line} L${X(23).toFixed(1)},${(H - padBot).toFixed(1)} L${X(0).toFixed(1)},${(H - padBot).toFixed(1)} Z`;
  const bars = hrs.filter((x) => x.p > 5).map((x) => {
    const bh = (x.p / 100) * (H - padTop - padBot);
    return `<rect class="wx-rain" x="${(X(x.h) - 2.4).toFixed(1)}" y="${(H - padBot - bh).toFixed(1)}" width="4.8" height="${bh.toFixed(1)}" rx="2"/>`;
  }).join('');
  let now = '';
  if (day.date === wxKey(new Date())) {
    const nx = X(new Date().getHours()).toFixed(1);
    now = `<line class="wx-now" x1="${nx}" y1="0" x2="${nx}" y2="${H}"/>`;
  }
  return `<svg class="wx-spark" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
    ${bars}<path class="wx-area" d="${area}"/><path class="wx-line" d="${line}"/>${now}
  </svg>`;
}

// Apple-style vertical tile: label · icon · temp · precip.
function wxPartChip(p) {
  const rain = p.pop >= 20 ? `<span class="wx-pp">💧${p.pop}%</span>` : '';
  return `<div class="wx-part"><span class="wx-pl">${p.label}</span>` +
    `<span class="wx-pe">${wxIcon(p.emoji)}</span><span class="wx-pt">${p.temp}°</span>${rain}</div>`;
}

// Full-width weather panel for the Agenda day headers.
const wxTime = (iso) => iso ? new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', hour12: true }) : '';
const wxSunLine = (day) => (day && (day.sunrise || day.sunset)) ? `🌅 ${wxTime(day.sunrise)}   🌇 ${wxTime(day.sunset)}` : '';

function wxAgendaPanel(day) {
  if (!day) return '';
  const parts = (day.parts || []).map(wxPartChip).join('');
  return `<div class="wx-detail">
    <div class="wx-top">
      <span class="wx-big">${wxIcon(day.code != null ? day.code : day.emoji)}</span>
      <span class="wx-hilo"><b>${Math.round(day.hi)}°</b><i>${Math.round(day.lo)}°</i></span>
      <div class="wx-spark-wrap">${wxSparkline(day, 360, 46)}</div>
      <span class="wx-sun">${wxSunLine(day)}</span>
    </div>
    <div class="wx-parts">${parts}</div>
  </div>`;
}

// Compact weather block for the narrow Week columns.
function wxWeekPanel(day) {
  if (!day) return '';
  const rows = (day.parts || []).map((p) => {
    const rain = p.pop >= 25 ? `<em>${p.pop}%</em>` : '';
    return `<div class="wx-wp"><span class="k">${PART_SHORT[p.key]}</span>` +
      `<span class="e">${p.emoji}</span><span class="t">${p.temp}°</span>${rain}</div>`;
  }).join('');
  return `<div class="wx-wk">
    <div class="wx-wk-hilo">${wxIcon(day.code != null ? day.code : day.emoji)} <b>${Math.round(day.hi)}°</b> ${Math.round(day.lo)}°</div>
    <div class="wx-wk-spark">${wxSparkline(day, 150, 30)}</div>
    <div class="wx-wk-parts">${rows}</div>
    <div class="wx-wk-sun">${wxSunLine(day)}</div>
  </div>`;
}

// ---- Agenda view -----------------------------------------------------------
function renderAgenda() {
  const el = $('#agenda');
  if (!config.authed) { el.innerHTML = ''; return; }
  // Agenda is upcoming-only (the fetch window also includes past events for the
  // week/month views).
  const startOfToday = new Date(); startOfToday.setHours(0, 0, 0, 0);
  const upcoming = events.filter((e) => {
    const d = evStart(e); const day = new Date(d); day.setHours(0, 0, 0, 0);
    return day >= startOfToday;
  });
  if (!upcoming.length) { el.innerHTML = '<div class="empty">No upcoming events 🎉</div>'; return; }

  const groups = {};
  for (const e of upcoming) {
    const d = evStart(e);
    const key = d.toDateString();
    (groups[key] ||= []).push(e);
  }
  el.innerHTML = Object.entries(groups).map(([key, evs]) => {
    const d = new Date(key);
    const header = d.toLocaleDateString([], { weekday: 'long' });
    const sub = d.toLocaleDateString([], { month: 'short', day: 'numeric' });
    const wx = weatherByDate[wxKey(d)];
    const rows = evs.map((e) => {
      const time = evIsAllDay(e) ? 'All day'
        : evStart(e).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: true });
      return `<div class="event" data-id="${e.id}" style="--evc:${evColor(e)}">
        <span class="dot"></span>
        <span class="time">${time}</span>
        <span class="title">${escapeHtml(e.summary || '(no title)')}</span>
      </div>`;
    }).join('');
    return `<div class="day-group"><div class="day-header">${header} <small>${sub}</small></div>${wxAgendaPanel(wx)}${rows}</div>`;
  }).join('');

  $$('#agenda .event').forEach((row) =>
    row.addEventListener('click', () => openEvent(events.find((e) => e.id === row.dataset.id)))
  );
}

// ---- Week view (7 day columns) --------------------------------------------
function renderWeek() {
  const el = $('#weekGrid');
  if (!config.authed) { el.innerHTML = ''; return; }
  const start = new Date();
  start.setHours(0, 0, 0, 0);
  start.setDate(start.getDate() - start.getDay() + weekOffset * 7); // Sunday of the shown week
  const today = new Date(); today.setHours(0, 0, 0, 0);
  const end = new Date(start); end.setDate(start.getDate() + 6);
  const fmt = (d) => d.toLocaleDateString([], { month: 'short', day: 'numeric' });
  $('#weekLabel').textContent = `${fmt(start)} – ${fmt(end)}`;

  let html = '';
  for (let i = 0; i < 7; i++) {
    const day = new Date(start); day.setDate(start.getDate() + i);
    const isToday = day.getTime() === today.getTime();
    const dayEvents = events
      .filter((e) => { const d = evStart(e); d.setHours(0,0,0,0); return d.getTime() === day.getTime(); })
      .sort((a, b) => evStart(a) - evStart(b));
    const items = dayEvents.map((e) => {
      const t = evIsAllDay(e) ? 'All day'
        : evStart(e).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', hour12: true });
      return `<div class="wk-ev" data-id="${e.id}" style="--evc:${evColor(e)}">
        <span class="t">${t}</span>${escapeHtml(e.summary || '')}</div>`;
    }).join('');
    const wx = weatherByDate[wxKey(day)];
    html += `<div class="weekcol ${isToday ? 'today' : ''}">
      <h3><span class="dow">${day.toLocaleDateString([], { weekday: 'short' })}</span>
      <span class="dnum">${day.getDate()}</span></h3>
      ${wxWeekPanel(wx)}
      <div class="col-scroll">${items}</div>
    </div>`;
  }
  el.innerHTML = html;
  $$('#weekGrid .wk-ev').forEach((row) =>
    row.addEventListener('click', () => openEvent(events.find((e) => e.id === row.dataset.id)))
  );
}

// ---- Month view ------------------------------------------------------------
function renderMonth() {
  const y = monthCursor.getFullYear(), m = monthCursor.getMonth();
  $('#monthLabel').textContent =
    monthCursor.toLocaleDateString([], { month: 'long', year: 'numeric' });
  const first = new Date(y, m, 1);
  const startDay = first.getDay();
  const daysInMonth = new Date(y, m + 1, 0).getDate();
  const today = new Date();

  $('#monthDow').innerHTML = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
    .map((d) => `<div class="dow">${d}</div>`).join('');

  let cells = '';
  for (let i = 0; i < startDay; i++) cells += '<div class="cell empty-cell"></div>';
  for (let day = 1; day <= daysInMonth; day++) {
    const dayEvents = events
      .filter((e) => { const d = evStart(e); return d.getFullYear() === y && d.getMonth() === m && d.getDate() === day; })
      .sort((a, b) => evStart(a) - evStart(b));
    const isToday = today.getFullYear() === y && today.getMonth() === m && today.getDate() === day;
    const shown = dayEvents.slice(0, 3);
    const pills = shown.map((e) => {
      const t = evIsAllDay(e) ? '' : `<span class="pt">${evStart(e).toLocaleTimeString([], { hour: 'numeric', hour12: true }).replace(' ', '')}</span> `;
      return `<div class="pill" data-id="${e.id}" style="--evc:${evColor(e)}">${t}${escapeHtml(e.summary || '')}</div>`;
    }).join('');
    const more = dayEvents.length > 3 ? `<div class="more">+${dayEvents.length - 3} more</div>` : '';
    cells += `<div class="cell ${isToday ? 'today' : ''}"><div class="num">${day}</div>${pills}${more}</div>`;
  }
  $('#monthGrid').innerHTML = cells;
  $$('#monthGrid .pill[data-id]').forEach((p) =>
    p.addEventListener('click', () => openEvent(events.find((e) => e.id === p.dataset.id))));
}

// ---- Event modal -----------------------------------------------------------
let editingId = null;
$('#addBtn').addEventListener('click', () => openEvent(null));
$('#evCancel').addEventListener('click', closeEvent);
$('#evAllDay').addEventListener('change', () =>
  $('#timeRow').classList.toggle('hidden', $('#evAllDay').checked));

function openEvent(e) {
  editingId = e ? e.id : null;
  $('#eventModalTitle').textContent = e ? 'Event' : 'New event';
  $('#evDelete').classList.toggle('hidden', !e);
  const d = e ? evStart(e) : new Date();
  $('#evTitle').value = e ? (e.summary || '') : '';
  $('#evAllDay').checked = e ? evIsAllDay(e) : false;
  $('#timeRow').classList.toggle('hidden', $('#evAllDay').checked);
  $('#evDate').value = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  $('#evStart').value = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  const endD = new Date(d.getTime() + 60 * 60 * 1000);
  $('#evEnd').value = e && e.end?.dateTime
    ? new Date(e.end.dateTime).toTimeString().slice(0, 5)
    : `${pad(endD.getHours())}:${pad(endD.getMinutes())}`;
  $('#eventModal').classList.remove('hidden');
}
function closeEvent() { $('#eventModal').classList.add('hidden'); }

$('#evSave').addEventListener('click', async () => {
  const title = $('#evTitle').value.trim();
  if (!title) return;
  const date = $('#evDate').value;
  const allDay = $('#evAllDay').checked;
  let body;
  if (allDay) {
    const next = new Date(date + 'T00:00:00');
    next.setDate(next.getDate() + 1);
    body = { summary: title, allDay: true, start: date,
             end: `${next.getFullYear()}-${pad(next.getMonth()+1)}-${pad(next.getDate())}` };
  } else {
    body = { summary: title, allDay: false,
             start: new Date(`${date}T${$('#evStart').value}`).toISOString(),
             end: new Date(`${date}T${$('#evEnd').value}`).toISOString() };
  }
  // If editing, delete + recreate (simple + reliable for a kiosk).
  if (editingId) await fetch('/api/events/' + editingId, { method: 'DELETE' });
  await fetch('/api/events', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  closeEvent();
  loadEvents();
});

$('#evDelete').addEventListener('click', async () => {
  if (!editingId) return;
  await fetch('/api/events/' + editingId, { method: 'DELETE' });
  closeEvent();
  loadEvents();
});

// ---- Doodle board ----------------------------------------------------------
const canvas = $('#doodleCanvas');
const ctx = canvas.getContext('2d');
let drawing = false, color = '#111', erasing = false;

function fitCanvas() {
  // Preserve drawing across resize.
  const prev = canvas.width ? ctx.getImageData(0, 0, canvas.width, canvas.height) : null;
  const r = canvas.getBoundingClientRect();
  canvas.width = r.width; canvas.height = r.height;
  ctx.lineCap = 'round'; ctx.lineJoin = 'round';
  if (prev) ctx.putImageData(prev, 0, 0);
}
window.addEventListener('resize', () => { if ($('#doodle').classList.contains('active')) fitCanvas(); });

function pos(ev) {
  const r = canvas.getBoundingClientRect();
  const p = ev.touches ? ev.touches[0] : ev;
  return { x: p.clientX - r.left, y: p.clientY - r.top };
}
function startDraw(ev) { drawing = true; const { x, y } = pos(ev); ctx.beginPath(); ctx.moveTo(x, y); }
function moveDraw(ev) {
  if (!drawing) return;
  ev.preventDefault();
  const { x, y } = pos(ev);
  ctx.strokeStyle = erasing ? '#fff' : color;
  ctx.lineWidth = erasing ? 40 : 5;
  ctx.lineTo(x, y); ctx.stroke();
}
function endDraw() { drawing = false; }
['mousedown', 'touchstart'].forEach((e) => canvas.addEventListener(e, startDraw));
['mousemove', 'touchmove'].forEach((e) => canvas.addEventListener(e, moveDraw, { passive: false }));
['mouseup', 'touchend', 'mouseleave'].forEach((e) => canvas.addEventListener(e, endDraw));

$$('#doodleTools button[data-color]').forEach((b) =>
  b.addEventListener('click', () => { color = b.dataset.color; erasing = false; }));
$('#eraser').addEventListener('click', () => { erasing = true; });
$('#clearDoodle').addEventListener('click', () => ctx.clearRect(0, 0, canvas.width, canvas.height));

// ---- Oil tank view ---------------------------------------------------------
function oilChart(history) {
  const h = (history || []).slice(-60);
  if (h.length < 2) return '<div class="empty">No history yet</div>';
  const W = 800, H = 150, padB = 3;
  const max = Math.max(1, ...h.map((r) => r.used_gal || 0));
  const bw = W / h.length;
  const bars = h.map((r, i) => {
    const bh = ((r.used_gal || 0) / max) * (H - padB);
    const x = i * bw;
    const deliv = (r.added_gal || 0) > 0;
    return `<rect class="oil-bar${deliv ? ' deliv' : ''}" x="${(x + bw * 0.14).toFixed(1)}" y="${(H - padB - bh).toFixed(1)}" width="${(bw * 0.72).toFixed(1)}" height="${Math.max(0.6, bh).toFixed(1)}" rx="1.5"/>`;
  }).join('');
  return `<svg class="oil-chart" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">${bars}</svg>`;
}

function oilMarkup(d) {
  const cap = d.capacity_gal || 275;
  const pct = Math.max(0, Math.min(100, d.percent ?? (d.gallons / cap * 100)));
  const toEmpty = Object.prototype.hasOwnProperty.call(d, 'days_to_empty');
  const days = toEmpty ? d.days_to_empty : d.days_to_low;
  const runwayLabel = toEmpty ? 'Days to empty' : 'Days to low';
  const daysStr = (days == null || isNaN(days) || days < 0) ? '—' : Math.round(days);

  let chip = '<span class="oil-chip ok">OK</span>';
  if (!d.sensor_ok) chip = '<span class="oil-chip bad">Sensor fault</span>';
  else if (d.filling) chip = '<span class="oil-chip fill">Delivery in progress</span>';
  else if (d.low) chip = '<span class="oil-chip bad">Low</span>';

  const tile = (label, value, sub) =>
    `<div class="oil-tile"><div class="oil-tile-v">${value}</div><div class="oil-tile-l">${label}</div>${sub ? `<div class="oil-tile-s">${sub}</div>` : ''}</div>`;

  const deliveries = (d.history || []).filter((r) => (r.added_gal || 0) > 0).slice(-3).reverse();
  const delivHtml = deliveries.length
    ? `<div class="oil-deliv">${deliveries.map((r) =>
        `<span class="oil-deliv-item">🚚 ${r.date} · +${Math.round(r.added_gal)} gal</span>`).join('')}</div>`
    : '';

  return `
    <div class="oil-top">
      <div class="oil-gauge">
        <div class="oil-tank${d.low ? ' low' : ''}">
          <div class="oil-fill" style="height:${pct.toFixed(1)}%"></div>
          <div class="oil-pct">${Math.round(pct)}<small>%</small></div>
        </div>
        <div class="oil-gal">${Math.round(d.gallons)} <small>/ ${Math.round(cap)} gal</small></div>
        <div class="oil-status">${chip}</div>
      </div>
      <div class="oil-tiles">
        ${tile("Today's use", `${(d.used_today_gal ?? 0).toFixed(1)}<small> gal</small>`)}
        ${tile('Avg / day', `${(d.avg_daily_gal ?? 0).toFixed(1)}<small> gal</small>`, 'last 7 days')}
        ${tile(runwayLabel, `${daysStr}<small> days</small>`)}
        ${tile('Level', `${(d.level_in ?? 0).toFixed(1)}<small> in</small>`)}
      </div>
    </div>
    <div class="oil-card">
      <div class="oil-card-h">Daily use · last 60 days <span class="oil-legend"><i class="amber"></i>use <i class="green"></i>delivery</span></div>
      ${oilChart(d.history)}
      ${delivHtml}
    </div>`;
}

let oilErrShown = false;
function renderOil() {
  const el = $('#oilBody');
  if (!el.innerHTML) el.innerHTML = '<div class="empty">Loading tank…</div>';
  api('/api/oil').then((d) => {
    if (!d || d.unavailable) {
      el.innerHTML = `<div class="oil-unavail">🛢️<div>Tank monitor unreachable</div>` +
        `<small>${escapeHtml(d && d.host || 'oil-tank.local:8080')} — check the device is powered and on Wi-Fi</small></div>`;
      return;
    }
    el.innerHTML = oilMarkup(d);
  }).catch(() => {
    el.innerHTML = '<div class="oil-unavail">🛢️<div>Tank monitor unreachable</div></div>';
  });
}

// ---- Photo screensaver -----------------------------------------------------
let idleTimer = null, ssTimer = null, photos = [], photoIdx = 0;
let ssTop = 0, ssFails = 0; // which photo layer is visible; consecutive load failures

function shufflePhotos() { // Fisher–Yates, in place
  for (let k = photos.length - 1; k > 0; k--) {
    const j = Math.floor(Math.random() * (k + 1));
    [photos[k], photos[j]] = [photos[j], photos[k]];
  }
}
async function loadPhotos() {
  // Only adopt a new list when the fetch actually returns photos. A transient
  // iCloud/network hiccup makes /api/photos return [] (or throw); discarding the
  // working list on that would black out the screensaver until the next refresh.
  try {
    const next = await api('/api/photos');
    if (Array.isArray(next) && next.length) { photos = next; shufflePhotos(); }
  } catch { /* keep the photos we already have */ }
}

function resetIdle() {
  lastTouchAt = Date.now();
  clearTimeout(idleTimer);
  if ($('#screensaver').classList.contains('hidden') === false) stopScreensaver();
  setDimOverride(null); // a touch always brings the screen back
  // When the radar is reporting, presence drives the screensaver — not a timer.
  if (presenceActive) return;
  idleTimer = setTimeout(startScreensaver, config.idleMinutes * 60 * 1000);
}
const photoMs = () => Math.max(2, config.photoSeconds || 8) * 1000;

function startScreensaver() {
  $('#screensaver').classList.remove('hidden');
  updateScreensaverInfo();
  // Cycle photos if any exist; otherwise it's a calm black standby with the
  // clock, weather, and next event.
  if (photos.length) showPhoto(photoIdx % photos.length);
}
// Two stacked <img> layers crossfade between photos, so a transition never
// passes through black and a slow/broken image can be skipped invisibly: we
// decode the next photo off-screen first, then fade it in over the old one.
function showPhoto(i) {
  if (!photos.length) return;
  const imgs = [$('#ssImg'), $('#ssImg2')];
  // Completed a full pass — reshuffle for a fresh order (avoid repeating the seam).
  if (photos.length > 2 && i > 0 && i % photos.length === 0) {
    const lastSrc = imgs[ssTop].getAttribute('src');
    shufflePhotos();
    if (photos[0] === lastSrc) [photos[0], photos[1]] = [photos[1], photos[0]];
  }
  photoIdx = i % photos.length;
  const src = photos[photoIdx];
  const scheduleNext = (delay) => {
    if (photos.length > 1) { clearTimeout(ssTimer); ssTimer = setTimeout(() => showPhoto(i + 1), delay); }
  };
  const pre = new Image();
  pre.onload = () => {
    ssFails = 0;
    const cur = imgs[ssTop], nxt = imgs[ssTop ^ 1];
    nxt.src = src;
    // next frame so the browser registers the src before the opacity transition
    requestAnimationFrame(() => { nxt.style.opacity = 1; cur.style.opacity = 0; });
    ssTop ^= 1;
    if (photos.length > 1) new Image().src = photos[(i + 1) % photos.length]; // warm the next
    updateScreensaverInfo();
    scheduleNext(photoMs());
  };
  pre.onerror = () => {
    // Skip a bad image. If the whole list is failing (e.g. iCloud is down), back
    // off to the normal interval instead of hammering through black.
    ssFails++;
    scheduleNext(ssFails > photos.length ? photoMs() : 500);
  };
  pre.src = src;
}
// The next few time-of-day forecast slots (today, rolling into tomorrow).
function upcomingParts(max) {
  const now = new Date();
  const todayKey = wxKey(now);
  const out = [];
  for (const d of (weatherFull?.daily || [])) {
    for (const p of (d.parts || [])) {
      const dt = new Date(d.date + 'T00:00:00'); dt.setHours(PART_HOUR[p.key] || 12);
      if (dt >= now) { out.push({ ...p, today: d.date === todayKey }); if (out.length >= max) return out; }
    }
  }
  return out;
}

// Glanceable info shown over the photos: temp, next event, and a mini forecast.
function updateScreensaverInfo() {
  if (weatherFull) {
    $('#ssWeather').textContent = `${weatherFull.emoji} ${Math.round(weatherFull.temp)}°`;
    const condEl = $('#ssCond');
    if (condEl) condEl.textContent = weatherFull.text || '';
    const hiloEl = $('#ssHilo');
    if (hiloEl) {
      const feels = weatherFull.feels != null ? ` · Feels ${Math.round(weatherFull.feels)}°` : '';
      hiloEl.textContent = `H ${Math.round(weatherFull.hi)}°  L ${Math.round(weatherFull.lo)}°${feels}`;
    }
  }
  const now = new Date();
  const upcoming = (events || []).find((e) => {
    const s = evStart(e);
    if (evIsAllDay(e)) { const d = new Date(s); d.setHours(23, 59, 59); return d >= now; }
    return s >= now;
  });
  if (upcoming) {
    const s = evStart(upcoming);
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const day = new Date(s); day.setHours(0, 0, 0, 0);
    const time = s.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', hour12: true });
    let when;
    if (day.getTime() === today.getTime()) {
      when = evIsAllDay(upcoming) ? 'Today' : time;        // today: just the time
    } else {
      const dateStr = s.toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' });
      when = evIsAllDay(upcoming) ? dateStr : `${dateStr} · ${time}`; // future: add the date
    }
    $('#ssNext').textContent = `Next · ${upcoming.summary} · ${when}`;
  } else {
    $('#ssNext').textContent = '';
  }
  const soon = upcomingParts(4);
  $('#ssForecast').innerHTML = soon.map((p) =>
    `<span class="ss-fc"><b>${p.today ? p.label : 'Tmrw ' + p.label}</b> ${p.emoji} ${p.temp}°` +
    `${p.pop >= 25 ? ` <i>💧${p.pop}%</i>` : ''}</span>`).join('');
  // Today's temperature curve (rendered large + bright for across-the-room legibility).
  const today = weatherFull?.daily?.[0];
  $('#ssCurve').innerHTML = today ? wxSparkline(today, 800, 96) : '';
  $('#ssSun').textContent = wxSunLine(today);
}
function stopScreensaver() {
  $('#screensaver').classList.add('hidden');
  clearTimeout(ssTimer);
}

// ---- Presence (mmWave radar) ------------------------------------------------
// empty   -> black out (radar service also cuts the backlight)
// present -> screensaver (someone in the room, but not at the wall)
// engaged -> awake on the agenda (someone lingering within ~2ft)
let presenceActive = false;         // is the radar reporting at all?
let presenceState = 'unknown';
let lastTouchAt = 0;
const TOUCH_GRACE_MS = 60 * 1000;   // don't let the radar fight someone using the wall

async function pollPresence() {
  let p;
  try { p = await api('/api/presence'); } catch { return; }
  const wasActive = presenceActive;
  presenceActive = !!p.active;

  // Radar died -> fall back to the plain idle timer.
  if (!presenceActive) {
    if (wasActive) { setDimOverride(null); resetIdle(); }
    return;
  }
  const prev = presenceState;
  presenceState = p.state;
  if (presenceState !== prev) applyPresence(prev, presenceState);
}

let awayTimer = null;
function applyPresence(prev, state) {
  const recentTouch = Date.now() - lastTouchAt < TOUCH_GRACE_MS;
  clearTimeout(awayTimer); // any state change cancels a pending "step-away" hold
  // A recent touch means someone's actively using the wall — keep it awake and
  // bright regardless of what the radar reports (except a true wall approach).
  if (recentTouch && state !== 'engaged') { setDimOverride(0); return; }

  if (state === 'engaged') {
    setDimOverride(0);   // at the wall: full brightness (time schedule still applies)
    stopScreensaver();
    if (!recentTouch && prev !== 'engaged') switchView('agenda'); // don't override manual nav
  } else if (state === 'present') {
    setDimOverride(config.presentDim ?? 0.4); // idling in the room: dimmer
    const graceMs = (radarSettings.awayGraceS || 0) * 1000;
    // Stepping back from the wall keeps the Agenda up for the grace period.
    if (prev === 'engaged' && graceMs > 0) awayTimer = setTimeout(startScreensaver, graceMs);
    else startScreensaver();
  } else if (state === 'empty') {
    startScreensaver(); setDimOverride(1);
  }
}
['mousedown', 'touchstart', 'keydown'].forEach((e) =>
  document.addEventListener(e, resetIdle, { passive: true }));

// Manual "sleep" button. clearTimeout stops resetIdle (fired by this same tap)
// from immediately dismissing it; the next touch anywhere wakes it as usual.
$('#sleepBtn')?.addEventListener('click', () => {
  clearTimeout(idleTimer);
  startScreensaver();
});

// ---- Utils -----------------------------------------------------------------
function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// ---- Reminders lists (Shopping / Costco / …) -------------------------------
let listData = { items: [] };
let listNames = [];
let currentList = null;

// Build the list selector once we know the available lists.
async function initLists() {
  try {
    const info = await api('/api/lists');
    listNames = info.names || [];
    listsInfo = info;
  } catch { listNames = []; }
  renderListWarn(); // surface a dead iPad Sync Loop
  if (!currentList && listNames.length) currentList = listNames[0];
  const sel = $('#listSelector');
  sel.innerHTML = listNames.map((n) =>
    `<button class="list-chip ${n === currentList ? 'active' : ''}" data-name="${escapeHtml(n)}">${escapeHtml(n)}</button>`
  ).join('');
  $$('#listSelector .list-chip').forEach((chip) =>
    chip.addEventListener('click', () => { currentList = chip.dataset.name; renderList(); })
  );
}

const listPath = () => '/api/list/' + encodeURIComponent(currentList);

// Fetch the current list from the server, then paint.
async function renderList() {
  await initLists();
  if (!currentList) {
    $('#listItems').innerHTML = '<div class="empty">Add your Apple ID + app password in .env to connect your Reminders lists.</div>';
    $('#listCount').textContent = ''; $('#listTitle').textContent = 'Lists';
    return;
  }
  try { listData = await api(listPath()); } catch { listData = { items: [] }; }
  $('#listTitle').textContent = listData.name || currentList;
  if (listData.error) { $('#listItems').innerHTML = `<div class="empty">${escapeHtml(listData.error)}</div>`; return; }
  paintList();
}

// Paint from the current in-memory listData (used for optimistic updates too).
function paintList() {
  const items = (listData.items || []).slice().sort((a, b) => Number(a.done) - Number(b.done));
  listData.items = items;
  const wrap = $('#listItems');
  const remaining = items.filter((i) => !i.done).length;
  $('#listCount').textContent = items.length ? `${remaining} to get` : '';
  if (!items.length) { wrap.innerHTML = '<div class="empty">List is empty 🛒</div>'; return; }
  wrap.innerHTML = items.map((i) => `
    <div class="item ${i.done ? 'done' : ''}" data-uid="${i.uid}">
      <div class="check">${i.done ? '✓' : ''}</div>
      <div class="label">${escapeHtml(i.title)}</div>
      <button class="del" title="Remove">✕</button>
    </div>`).join('');
  $$('#listItems .item').forEach((row) => {
    const uid = row.dataset.uid;
    row.querySelector('.check').addEventListener('click', () => toggleItem(uid));
    row.querySelector('.label').addEventListener('click', () => toggleItem(uid));
    row.querySelector('.del').addEventListener('click', (e) => { e.stopPropagation(); deleteItem(uid); });
  });
}

async function toggleItem(uid) {
  const item = (listData.items || []).find((i) => i.uid === uid);
  if (!item) return;
  const done = !item.done;
  item.done = done; // optimistic
  paintList();
  await fetch(listPath() + '/' + uid, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ done }),
  }).catch(() => {});
}
async function deleteItem(uid) {
  listData.items = (listData.items || []).filter((i) => i.uid !== uid);
  paintList();
  await fetch(listPath() + '/' + uid, { method: 'DELETE' }).catch(() => {});
}
async function addItem() {
  const input = $('#newItem');
  const title = input.value.trim();
  if (!title) return;
  input.value = '';
  const item = await fetch(listPath(), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title }),
  }).then((r) => r.json()).catch(() => null);
  if (item && item.uid) (listData.items ||= []).push(item);
  paintList();
}

$('#addItemBtn').addEventListener('click', addItem);
$('#newItem').addEventListener('keydown', (e) => { if (e.key === 'Enter') addItem(); });

// ---- Trash / recycling banner ----------------------------------------------
let binText = '';
async function loadBins() {
  try {
    const b = await api('/api/bins');
    binText = b && b.show ? b.text : '';
  } catch { binText = ''; }
  const el = $('#binBanner');
  if (binText) { el.textContent = binText; el.classList.remove('hidden'); }
  else el.classList.add('hidden');
  const ss = $('#ssBin');
  if (ss) ss.textContent = binText; // also glanceable on the screensaver
}

// ---- Bridge health (is the iPad's Sync Loop still alive?) -------------------
let listsInfo = {};
function fmtAgo(sec) {
  if (sec == null) return 'never';
  if (sec < 90) return `${Math.round(sec)}s`;
  if (sec < 5400) return `${Math.round(sec / 60)}m`;
  if (sec < 172800) return `${Math.round(sec / 3600)}h`;
  return `${Math.round(sec / 86400)}d`;
}
function renderListWarn() {
  const el = $('#listWarn');
  if (!el) return;
  if (listsInfo.mode === 'bridge' && listsInfo.stale) {
    const when = listsInfo.lastPushAgoSec == null
      ? 'the iPad has never synced'
      : `last synced ${fmtAgo(listsInfo.lastPushAgoSec)} ago`;
    el.textContent = `⚠️ Lists may be out of date — ${when}. Check the iPad's Sync Loop.`;
    el.classList.remove('hidden');
  } else {
    el.classList.add('hidden');
  }
}
async function checkBridgeHealth() {
  try { listsInfo = await api('/api/lists'); } catch { return; }
  const btn = document.querySelector('nav button[data-view="list"]');
  if (btn) btn.classList.toggle('warn', !!(listsInfo.mode === 'bridge' && listsInfo.stale));
  if ($('#list').classList.contains('active')) renderListWarn();
}

// ---- To-Do (wall-hosted, stored on the Pi) ---------------------------------
let todoData = { items: [] };

// Backed by a synced Reminders list when TODO_LIST is set, else the Pi-stored one.
const todoPath = () => (config.todoList
  ? '/api/list/' + encodeURIComponent(config.todoList)
  : '/api/todo');

async function renderTodo() {
  try { todoData = await api(todoPath()); } catch { todoData = { items: [] }; }
  const h = document.querySelector('#todoHeader h2');
  if (h) h.textContent = config.todoList || 'To-Do';
  const warn = $('#todoWarn');
  if (warn) { // same stale-bridge warning the Lists tab gets
    const stale = !!(config.todoList && listsInfo.mode === 'bridge' && listsInfo.stale);
    warn.textContent = stale ? '⚠️ May be out of date — check the iPad\'s Sync Loop.' : '';
    warn.classList.toggle('hidden', !stale);
  }
  paintTodo();
}
function paintTodo() {
  const items = (todoData.items || []).slice().sort((a, b) => Number(a.done) - Number(b.done));
  todoData.items = items;
  const remaining = items.filter((i) => !i.done).length;
  $('#todoCount').textContent = items.length ? `${remaining} to do` : '';
  const wrap = $('#todoItems');
  if (!items.length) { wrap.innerHTML = '<div class="empty">Nothing to do ✨</div>'; return; }
  wrap.innerHTML = items.map((i) => `
    <div class="item ${i.done ? 'done' : ''}" data-uid="${i.uid}">
      <div class="check">${i.done ? '✓' : ''}</div>
      <div class="label">${escapeHtml(i.title)}</div>
      <button class="del" title="Remove">✕</button>
    </div>`).join('');
  $$('#todoItems .item').forEach((row) => {
    const uid = row.dataset.uid;
    row.querySelector('.check').addEventListener('click', () => toggleTodo(uid));
    row.querySelector('.label').addEventListener('click', () => toggleTodo(uid));
    row.querySelector('.del').addEventListener('click', (e) => { e.stopPropagation(); deleteTodo(uid); });
  });
}
async function toggleTodo(uid) {
  const item = (todoData.items || []).find((i) => i.uid === uid);
  if (!item) return;
  item.done = !item.done; paintTodo();
  await fetch(todoPath() + '/' + uid, {
    method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ done: item.done }),
  }).catch(() => {});
}
async function deleteTodo(uid) {
  todoData.items = (todoData.items || []).filter((i) => i.uid !== uid); paintTodo();
  await fetch(todoPath() + '/' + uid, { method: 'DELETE' }).catch(() => {});
}
async function addTodo() {
  const input = $('#newTodo');
  const title = input.value.trim();
  if (!title) return;
  input.value = '';
  const item = await fetch(todoPath(), {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title }),
  }).then((r) => r.json()).catch(() => null);
  if (item && item.uid) (todoData.items ||= []).push(item);
  paintTodo();
}
$('#addTodoBtn').addEventListener('click', addTodo);
$('#newTodo').addEventListener('keydown', (e) => { if (e.key === 'Enter') addTodo(); });

// ---- Weather ---------------------------------------------------------------
let weatherByDate = {}; // 'YYYY-MM-DD' -> full day object

function wxKey(d) {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

// Subtle header tint driven by current conditions.
const PART_HOUR = { morning: 8, midday: 13, evening: 18, night: 22 };
const SKY = { clear: '#ffefcf', cloud: '#e9eff6', fog: '#e9ecef', rain: '#dde9f6', snow: '#e7f1fa', storm: '#e6e1f2' };
function skyCategory(code) {
  if (code === 0 || code === 1) return 'clear';
  if (code === 2 || code === 3) return 'cloud';
  if ([45, 48].includes(code)) return 'fog';
  if ([51, 53, 55, 56, 57, 61, 63, 65, 66, 67, 80, 81, 82].includes(code)) return 'rain';
  if ([71, 73, 75, 77, 85, 86].includes(code)) return 'snow';
  if ([95, 96, 99].includes(code)) return 'storm';
  return 'cloud';
}
function applySky(code) {
  document.body.style.setProperty('--sky', SKY[skyCategory(code)] || 'transparent');
}

async function loadWeather() {
  try {
    const w = await api('/api/weather');
    if (!w || w.unavailable) return;
    weatherFull = w;
    if (w.code != null) applySky(w.code);
    $('#wIcon').innerHTML = wxIcon(w.code != null ? w.code : w.emoji);
    $('#wTemp').textContent = Math.round(w.temp) + '°';
    const feels = w.feels != null ? ` · feels ${Math.round(w.feels)}°` : '';
    $('#wHiLo').textContent = `H ${Math.round(w.hi)}° L ${Math.round(w.lo)}°${feels}`;
    $('#weather').classList.remove('hidden');
    weatherByDate = {};
    (w.daily || []).forEach((d) => { weatherByDate[d.date] = d; }); // full day incl. parts/hourly
    // Forecast may arrive after events render — repaint the day-based views.
    renderAgenda();
    renderWeek();
    if (!$('#weatherScreen').classList.contains('hidden')) renderWeatherScreen();
  } catch {}
}

// ---- Full-screen weather (tap the header weather) --------------------------
function renderWeatherScreen() {
  const body = $('#weatherScreenBody');
  if (!weatherFull || !weatherFull.daily) {
    body.innerHTML = '<div class="empty">Weather unavailable</div>';
    return;
  }
  const w = weatherFull;
  const today = w.daily[0];
  const fmtTime = (iso) => iso ? new Date(iso).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit', hour12: true }) : '';
  const sunLine = (d) => (d.sunrise || d.sunset) ? `🌅 ${fmtTime(d.sunrise)}   🌇 ${fmtTime(d.sunset)}` : '';
  const aqiChip = w.aqi
    ? `<div class="ws-aqi"><span class="aqi-dot" style="background:${w.aqi.color}"></span>AQI ${w.aqi.value} · ${w.aqi.category}</div>`
    : '';
  const now = `<div class="ws-now">
    <div class="ws-now-emoji">${wxIcon(w.code != null ? w.code : w.emoji, 'wxi-xl')}</div>
    <div class="ws-now-main">
      <div class="ws-now-temp">${Math.round(w.temp)}°</div>
      <div class="ws-now-cond">${w.text}</div>
    </div>
    <div class="ws-now-meta">
      ${w.feels != null ? `<div>Feels like <b>${Math.round(w.feels)}°</b></div>` : ''}
      <div>High <b>${Math.round(today.hi)}°</b> · Low <b>${Math.round(today.lo)}°</b></div>
      <div class="ws-sun">${sunLine(today)}</div>
      ${aqiChip}
    </div>
  </div>`;

  // Today's hourly graph + the four time-of-day tiles.
  const hourly = `<div class="ws-card ws-hourly">
    <div class="ws-card-h">Today</div>
    <div class="ws-spark">${wxSparkline(today, 760, 86)}</div>
    <div class="ws-parts">${(today.parts || []).map(wxPartChip).join('')}</div>
  </div>`;

  // 7-day list with Apple-style temperature range bars (lo -> hi within the
  // whole week's span), plus a marker for where "now" sits on today's bar.
  const lows = w.daily.map((d) => d.lo), highs = w.daily.map((d) => d.hi);
  const wkMin = Math.min(...lows), wkMax = Math.max(...highs);
  const span = Math.max(1, wkMax - wkMin);
  const frac = (t) => Math.min(1, Math.max(0, (t - wkMin) / span));
  const pct = (t) => frac(t) * 100;
  const rows = w.daily.map((d, i) => {
    const dd = new Date(d.date + 'T00:00:00');
    const name = i === 0 ? 'Today' : dd.toLocaleDateString([], { weekday: 'short' });
    const L = pct(d.lo), R = pct(d.hi);
    const nowDot = i === 0 && w.temp != null
      ? `<span class="ws-range-now" style="left:${pct(w.temp).toFixed(1)}%"></span>` : '';
    const pop = Math.max(...(d.parts || []).map((p) => p.pop || 0), 0);
    const rain = pop >= 20 ? `<span class="ws-row-pop">💧${pop}%</span>` : '';
    return `<div class="ws-row">
      <span class="ws-row-day">${name}</span>
      <span class="ws-row-ico">${wxIcon(d.code != null ? d.code : d.emoji)}</span>
      ${rain}
      <span class="ws-row-lo">${Math.round(d.lo)}°</span>
      <span class="ws-range"><span class="ws-range-fill" style="left:${L.toFixed(1)}%;right:${(100 - R).toFixed(1)}%;--c1:${wxTempColor(frac(d.lo))};--c2:${wxTempColor(frac(d.hi))}"></span>${nowDot}</span>
      <span class="ws-row-hi">${Math.round(d.hi)}°</span>
    </div>`;
  }).join('');
  const list = `<div class="ws-card ws-forecast">
    <div class="ws-card-h">7-Day Forecast</div>${rows}
  </div>`;

  body.innerHTML = now + hourly + list;
}

function openWeatherScreen() {
  if (!weatherFull) return;
  renderWeatherScreen();
  $('#weatherScreen').classList.remove('hidden');
}
function closeWeatherScreen() { $('#weatherScreen').classList.add('hidden'); }

$('#weather').addEventListener('click', openWeatherScreen);
$('#wsClose').addEventListener('click', closeWeatherScreen);

// ---- On-screen keyboard ----------------------------------------------------
// Kiosk Chromium has no native touch keyboard, so we build our own. It attaches
// to text inputs marked inputmode="none".
let activeInput = null;
let oskShift = false;

function buildKeyboard() {
  const rows = [
    ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0'],
    ['q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p'],
    ['a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l'],
    ['⇧', 'z', 'x', 'c', 'v', 'b', 'n', 'm', '⌫'],
    ['-', '.', 'space', '@', 'done'],
  ];
  const osk = document.createElement('div');
  osk.id = 'osk';
  const letterKeys = [];

  for (const row of rows) {
    const rowEl = document.createElement('div');
    rowEl.className = 'osk-row';
    for (const key of row) {
      const b = document.createElement('button');
      b.className = 'osk-key';
      if (key === 'space') { b.classList.add('space'); b.textContent = 'space'; b.dataset.act = 'space'; }
      else if (key === 'done') { b.classList.add('wide', 'accent'); b.textContent = 'Done'; b.dataset.act = 'done'; }
      else if (key === '⌫') { b.classList.add('wide', 'util'); b.textContent = '⌫'; b.dataset.act = 'back'; }
      else if (key === '⇧') { b.classList.add('wide', 'util'); b.textContent = '⇧'; b.dataset.act = 'shift'; }
      else { b.textContent = key; b.dataset.char = key; if (/[a-z]/.test(key)) letterKeys.push(b); }
      rowEl.appendChild(b);
    }
    osk.appendChild(rowEl);
  }
  document.body.appendChild(osk);

  const refreshCase = () => {
    letterKeys.forEach((b) => { b.textContent = oskShift ? b.dataset.char.toUpperCase() : b.dataset.char; });
    osk.querySelector('[data-act="shift"]').classList.toggle('active', oskShift);
  };

  // preventDefault on press keeps the text input focused (no blur / caret loss).
  // Handle taps on 'pointerdown' (fires for mouse AND touch). Calling
  // preventDefault here keeps the text input focused AND avoids the
  // touch-to-click suppression that stopped typing on the touchscreen.
  osk.addEventListener('pointerdown', (e) => {
    const b = e.target.closest('.osk-key');
    if (!b) return;
    e.preventDefault(); // keep the input focused; don't blur it
    if (!activeInput) return;
    const act = b.dataset.act;
    if (b.dataset.char != null) {
      oskType(oskShift ? b.dataset.char.toUpperCase() : b.dataset.char);
      if (oskShift) { oskShift = false; refreshCase(); }
    } else if (act === 'space') oskType(' ');
    else if (act === 'back') oskBackspace();
    else if (act === 'shift') { oskShift = !oskShift; refreshCase(); }
    else if (act === 'done') {
      if (activeInput && activeInput.id === 'newItem') addItem();
      hideKeyboard();
    }
  });

  // Attach to inputs that opt out of the native keyboard. Listen for focus AND
  // click/pointer so it opens reliably on a touchscreen tap.
  const openFor = (inp) => { activeInput = inp; showKeyboard(); };
  $$('input[inputmode="none"]').forEach((inp) => {
    inp.addEventListener('focus', () => openFor(inp));
    inp.addEventListener('pointerdown', () => openFor(inp));
    inp.addEventListener('click', () => openFor(inp));
    inp.addEventListener('blur', () => setTimeout(() => { if (document.activeElement?.tagName !== 'INPUT') hideKeyboard(); }, 120));
  });
}

function oskType(ch) {
  const el = activeInput; if (!el) return;
  const s = el.selectionStart ?? el.value.length;
  const e = el.selectionEnd ?? el.value.length;
  el.value = el.value.slice(0, s) + ch + el.value.slice(e);
  const p = s + ch.length;
  try { el.setSelectionRange(p, p); } catch {}
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
function oskBackspace() {
  const el = activeInput; if (!el) return;
  let s = el.selectionStart ?? el.value.length;
  const e = el.selectionEnd ?? el.value.length;
  if (s === e) { if (s === 0) return; s -= 1; }
  el.value = el.value.slice(0, s) + el.value.slice(e);
  try { el.setSelectionRange(s, s); } catch {}
  el.dispatchEvent(new Event('input', { bubbles: true }));
}
function showKeyboard() { $('#osk')?.classList.add('show'); }
function hideKeyboard() { $('#osk')?.classList.remove('show'); oskShift = false; }

// ---- Auto-reload after an update -------------------------------------------
// When the server's version changes (git pull + restart), reload to get new code.
let appVersion = null;
async function checkVersion() {
  try {
    const { version } = await api('/api/version');
    if (appVersion && version && version !== appVersion) location.reload();
    if (version) appVersion = version;
  } catch {}
}

// ---- Boot ------------------------------------------------------------------
async function boot() {
  try { config = await api('/api/config'); } catch {}
  if (!config.authed) $('#connect').classList.remove('hidden');
  else $('#connect').classList.add('hidden');
  buildKeyboard();
  await loadPhotos();
  await loadEvents();
  loadWeather();
  loadBins();
  checkBridgeHealth();
  checkVersion();
  resetIdle();
  // Re-sync with Google every 2 minutes; weather every 15.
  setInterval(loadEvents, 2 * 60 * 1000);
  setInterval(loadWeather, 15 * 60 * 1000);
  setInterval(loadPhotos, 30 * 60 * 1000);  // pick up newly-added album photos
  setInterval(checkVersion, 3 * 60 * 1000); // reload after an auto-update
  setInterval(loadBins, 20 * 60 * 1000);    // bin reminder appears/clears with the clock
  setInterval(() => { if ($('#oil').classList.contains('active')) renderOil(); }, 60 * 1000);
  setInterval(checkBridgeHealth, 5 * 60 * 1000);
  loadRadarSettings();
  setInterval(loadRadarSettings, 5 * 60 * 1000); // pick up zone changes from other tabs
  pollPresence();
  setInterval(pollPresence, 1000);          // snappy wake when someone walks up
}
boot();
