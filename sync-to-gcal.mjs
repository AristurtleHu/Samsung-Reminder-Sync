#!/usr/bin/env node
// Sync Samsung Reminder JSON (out/reminders.json) -> Google Calendar.
//
// Auth: uses a dedicated Chrome profile (separate from your everyday Chrome) that
// is signed in to Google once. Cookies are read over CDP and requests are signed
// with SAPISIDHASH; a Google Calendar API key is read from GOOGLE_API_KEY or
// --api-key (no OAuth client is needed).
//
// First time:
//   node sync-to-gcal.mjs --login      # opens a Chrome window, sign in to Google, auto-closes
// Then:
//   node sync-to-gcal.mjs --data ./fake-reminders.json --dry-run
//   node sync-to-gcal.mjs --data ./fake-reminders.json
//
// Options:
//   --api-key <key>     Google Calendar API key (default: $GOOGLE_API_KEY)
//   --data <file>       reminders.json from export.mjs (default ./out/reminders.json)
//   --calendar <name>   Google Calendar name to create/use (default "Todo")
//   --state <file>      sync state (default ./out/gcal-state.json)
//   --profile <dir>     dedicated Chrome profile dir (default ./.gcal-chrome-profile)
//   --port <n>          CDP port (default 9333)
//   --login             open Chrome window for Google sign-in, wait, then exit
//   --dry-run           read-only: verify auth + plan actions, no writes
//   --no-delete         do not delete Google events whose reminder disappeared
//   --no-launch         require Chrome already listening on CDP port
//   --self-test         offline mapping test, no browser/network
//   --debug             verbose logs

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const args = parseArgs(process.argv.slice(2));

const ENDPOINT = `http://127.0.0.1:${args.port}`;
const API_BASE = 'https://clients6.google.com/calendar/v3';
const CHROME_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.error(...a);
const debug = (...a) => { if (args.debug) console.error(...a); };

function parseArgs(argv) {
  const out = {
    apiKey: process.env.GOOGLE_API_KEY || '',
    data: join(__dirname, 'out', 'reminders.json'),
    calendar: 'Todo',
    state: join(__dirname, 'out', 'gcal-state.json'),
    profile: join(__dirname, '.gcal-chrome-profile'),
    port: 9333,
    login: false,
    dryRun: false,
    delete: true,
    launch: true,
    selfTest: false,
    debug: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--api-key') out.apiKey = argv[++i];
    else if (a === '--data') out.data = argv[++i];
    else if (a === '--calendar') out.calendar = argv[++i];
    else if (a === '--state') out.state = argv[++i];
    else if (a === '--profile') out.profile = argv[++i];
    else if (a === '--port') out.port = Number(argv[++i]);
    else if (a === '--login') out.login = true;
    else if (a === '--dry-run') out.dryRun = true;
    else if (a === '--no-delete') out.delete = false;
    else if (a === '--no-launch') out.launch = false;
    else if (a === '--self-test') out.selfTest = true;
    else if (a === '--debug') out.debug = true;
    else if (a === '--help' || a === '-h') {
      console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(0, 31).join('\n'));
      process.exit(0);
    }
  }
  return out;
}

// ---------- CDP ----------

async function cdpAvailable() {
  try {
    const res = await fetch(`${ENDPOINT}/json/version`, { signal: AbortSignal.timeout(1200) });
    return res.ok;
  } catch { return false; }
}

function launchChrome(headless) {
  const exe = CHROME_CANDIDATES.find((p) => existsSync(p));
  if (!exe) throw new Error('Chrome not found. Install Google Chrome or pass --no-launch.');
  mkdirSync(args.profile, { recursive: true });
  const chromeArgs = [
    `--remote-debugging-port=${args.port}`,
    `--user-data-dir=${args.profile}`,
    '--profile-directory=Default',
    '--no-first-run',
    '--no-default-browser-check',
  ];
  if (headless) chromeArgs.push('--headless=new', '--disable-gpu');
  else chromeArgs.push('--window-size=1000,760');
  chromeArgs.push('about:blank');
  const child = spawn(exe, chromeArgs, { stdio: 'ignore', detached: true });
  child.unref();
  return child;
}

async function waitForCdp(timeoutMs = 30000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await cdpAvailable()) return true;
    await sleep(300);
  }
  return false;
}

function cdpClient(wsUrl) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    let id = 0;
    const pending = new Map();
    ws.addEventListener('open', () => {
      resolve({
        send(method, params = {}) {
          const mid = ++id;
          return new Promise((res, rej) => {
            pending.set(mid, { res, rej });
            ws.send(JSON.stringify({ id: mid, method, params }));
          });
        },
        close() { try { ws.close(); } catch {} },
      });
    });
    ws.addEventListener('error', () => reject(new Error('CDP WebSocket error')));
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const { res, rej } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) rej(new Error(msg.error.message || 'CDP error'));
        else res(msg.result);
      }
    });
  });
}

async function pageClient() {
  const list = await (await fetch(`${ENDPOINT}/json/list`)).json();
  let target = list.find((t) => t.type === 'page' && t.webSocketDebuggerUrl);
  if (!target) {
    target = await (await fetch(`${ENDPOINT}/json/new?about:blank`, { method: 'PUT' })).json();
  }
  return cdpClient(target.webSocketDebuggerUrl);
}

async function getChromeCookies(client) {
  let result;
  try { result = await client.send('Network.getAllCookies'); }
  catch { result = await client.send('Storage.getCookies'); }
  return result?.cookies || [];
}

function findGoogleAuth(cookies) {
  const get = (name) => cookies.find((c) => c.name === name && c.domain.includes('google.com'))?.value || '';
  return {
    sapisid: get('SAPISID') || get('__Secure-3PAPISID') || get('__Secure-1PAPISID'),
    sid: get('SID'),
    hsid: get('HSID'),
    ssid: get('SSID'),
    apisid: get('APISID'),
  };
}

// ---------- login flow ----------

async function loginFlow() {
  log('[login] launching Chrome window with dedicated profile...');
  if (!(await cdpAvailable())) launchChrome(false);
  if (!(await waitForCdp())) throw new Error('Chrome did not open CDP');
  const client = await pageClient();
  await client.send('Page.enable');
  await client.send('Page.navigate', { url: 'https://accounts.google.com/' });
  log('[login] sign in to your Google account in the Chrome window that just opened.');
  log('[login] waiting for Google session cookies...');
  const start = Date.now();
  let ok = false;
  while (Date.now() - start < 30 * 60 * 1000) {
    await sleep(2000);
    const cookies = await getChromeCookies(client);
    const auth = findGoogleAuth(cookies);
    if (!auth.sapisid || !auth.sid) continue;
    // Let Google's login redirects settle, then verify the session really works
    // (an early SID can still be an in-progress login and get rotated).
    await sleep(2500);
    const cookies2 = await getChromeCookies(client);
    try {
      const auth2 = makeAuth(cookies2);
      await gapi(auth2, 'GET', '/users/me/calendarList?minAccessRole=owner&maxResults=5');
      ok = true;
      log('[login] signed in. Google session cookies captured and verified.');
      break;
    } catch (e) {
      debug('[login] cookies not valid yet:', e.message);
    }
  }
  client.close();
  if (!ok) {
    log('[login] timed out waiting for sign-in.');
    process.exit(1);
  }
  // Close the login Chrome window (only the one on our dedicated port/profile).
  try {
    const client2 = await pageClient();
    await client2.send('Browser.close');
    client2.close();
  } catch {}
  await sleep(500);
  process.exit(0);
}

// ---------- Google Calendar API (cookie + SAPISIDHASH) ----------

function makeAuth(cookies) {
  const auth = findGoogleAuth(cookies);
  if (!auth.sapisid) {
    throw new Error('SAPISID cookie not found. Run: node sync-to-gcal.mjs --login');
  }
  const origin = 'https://calendar.google.com';
  const ts = Math.floor(Date.now() / 1000);
  const hash = createHash('sha1').update(`${ts} ${auth.sapisid} ${origin}`).digest('hex');
  const pairs = new Map();
  for (const c of cookies) {
    if (!c.domain.includes('google.com')) continue;
    if (!pairs.has(c.name)) pairs.set(c.name, c.value);
  }
  return {
    cookie: [...pairs].map(([k, v]) => `${k}=${v}`).join('; '),
    authorization: `SAPISIDHASH ${ts}_${hash}`,
    origin,
  };
}

async function gapi(auth, method, path, body) {
  if (!args.apiKey) {
    throw new Error('GOOGLE_API_KEY is not set. Create a Google Calendar API key and export GOOGLE_API_KEY (or pass --api-key <key>).');
  }
  const url = `${API_BASE}${path}${path.includes('?') ? '&' : '?'}key=${encodeURIComponent(args.apiKey)}`;
  const res = await fetch(url, {
    method,
    headers: {
      Authorization: auth.authorization,
      Cookie: auth.cookie,
      Origin: auth.origin,
      Referer: `${auth.origin}/`,
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json;
  try { json = text ? JSON.parse(text) : {}; } catch { json = { _raw: text }; }
  if (!res.ok) {
    const msg = json?.error?.message || json?.message || text.slice(0, 200);
    const err = new Error(`Google Calendar ${method} ${path} -> HTTP ${res.status}: ${msg}`);
    err.status = res.status;
    throw err;
  }
  return json;
}

// ---------- mapping ----------

function pad(n) { return String(n).padStart(2, '0'); }
function utcDate(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}
function nextUtcDate(ms) {
  const d = new Date(ms);
  d.setUTCDate(d.getUTCDate() + 1);
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

const RRULE_FREQ = { 1: 'DAILY', 2: 'WEEKLY', 3: 'MONTHLY', 4: 'YEARLY', 6: 'MINUTELY', 7: 'HOURLY' };

function rruleOf(n) {
  if (n.rrule) return n.rrule;
  const freq = RRULE_FREQ[n.alarmRepeatType];
  return freq ? `FREQ=${freq};INTERVAL=1` : null;
}

// Todoist-like list: completed reminders get a check mark in front.
function eventTitle(n) {
  const title = n.title || '(Untitled)';
  return n.completed ? `✓ ${title}` : title;
}

function toEvent(n) {
  const hasDate = n.startMs > 0;
  const startMs = hasDate ? n.startMs : (n.createdAt || Date.now());
  const isAllDay = n.allDay || !hasDate;
  const descParts = [];
  if (n.notes) descParts.push(n.notes);
  if (Array.isArray(n.checklist) && n.checklist.length) {
    descParts.push(n.checklist.map((c) => `${c.done ? '☑' : '☐'} ${c.text}`).join('\n'));
  }
  if (n.locationAddress) descParts.push(`Location: ${n.locationAddress}`);
  if (!hasDate) descParts.push('(Original reminder had no date; using creation date)');
  if (n.completed) descParts.push('#completed');
  const event = {
    summary: eventTitle(n),
    description: descParts.join('\n'),
    start: isAllDay ? { date: utcDate(startMs) } : { dateTime: new Date(startMs).toISOString(), timeZone: 'UTC' },
    end: isAllDay ? { date: nextUtcDate(startMs) } : { dateTime: new Date(startMs + 30 * 60 * 1000).toISOString(), timeZone: 'UTC' },
    extendedProperties: { private: { samsungReminderId: n.id } },
  };
  if (n.completed) event.colorId = '8'; // Graphite gray
  const rrule = rruleOf(n);
  if (!n.completed && rrule) event.recurrence = [`RRULE:${rrule}`];
  return event;
}

function hashEvent(ev) {
  return createHash('sha1').update(JSON.stringify(ev)).digest('hex');
}

function loadState(file) {
  if (!existsSync(file)) return { calendarId: null, events: {} };
  try {
    const s = JSON.parse(readFileSync(file, 'utf8'));
    return { calendarId: s.calendarId || null, events: s.events || {} };
  } catch { return { calendarId: null, events: {} }; }
}

function saveState(file, state) {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(state, null, 2));
}

// ---------- main ----------

async function main() {
  if (!existsSync(args.data)) throw new Error(`Reminder data not found: ${args.data}`);
  const reminders = JSON.parse(readFileSync(args.data, 'utf8'));
  if (!Array.isArray(reminders)) throw new Error('Reminder data must be a JSON array');

  if (!(await cdpAvailable())) {
    if (!args.launch) throw new Error(`Chrome CDP not reachable at ${ENDPOINT}. Start Chrome with --remote-debugging-port=${args.port}`);
    if (!existsSync(join(args.profile, 'Local State'))) {
      throw new Error(`Dedicated profile not signed in yet. Run: node sync-to-gcal.mjs --login`);
    }
    debug('[chrome] launching headless Chrome with dedicated profile...');
    launchChrome(true);
    if (!(await waitForCdp(30000))) throw new Error('Chrome did not open CDP');
    debug('[chrome] CDP ready');
  }
  const client = await pageClient();
  let cookies;
  try { cookies = await getChromeCookies(client); } finally { client.close(); }
  const auth = makeAuth(cookies);
  debug(`[auth] google cookies: ${cookies.filter((c) => c.domain.includes('google')).length}, SAPISIDHASH ok`);

  // 1) locate or create target calendar
  const state = loadState(args.state);
  let calendarId = state.calendarId;
  if (!calendarId) {
    const list = await gapi(auth, 'GET', '/users/me/calendarList?minAccessRole=owner&maxResults=250');
    const found = (list.items || []).find((c) => c.summary === args.calendar);
    if (found) {
      calendarId = found.id;
      debug(`[cal] using existing calendar ${calendarId} (${found.summary})`);
    } else if (args.dryRun) {
      log(`[cal] would create calendar "${args.calendar}"`);
      calendarId = 'dry-run-calendar';
    } else {
      const created = await gapi(auth, 'POST', '/calendars', { summary: args.calendar, timeZone: 'Asia/Shanghai' });
      calendarId = created.id;
      log(`[cal] created calendar "${args.calendar}" -> ${calendarId}`);
    }
  }

  // 2) sync
  const events = state.events;
  const seen = new Set();
  let created = 0; let updated = 0; let unchanged = 0;
  for (const n of reminders) {
    seen.add(n.id);
    const ev = toEvent(n);
    const hash = hashEvent(ev);
    const prev = events[n.id];
    const encodedCal = encodeURIComponent(calendarId);
    if (!prev) {
      if (args.dryRun) { debug(`[dry] create ${n.id} ${ev.summary}`); }
      else {
        const res = await gapi(auth, 'POST', `/calendars/${encodedCal}/events`, ev);
        events[n.id] = { eventId: res.id, hash };
      }
      created += 1;
    } else if (prev.hash !== hash) {
      if (args.dryRun) { debug(`[dry] update ${n.id} ${ev.summary}`); }
      else {
        await gapi(auth, 'PATCH', `/calendars/${encodedCal}/events/${encodeURIComponent(prev.eventId)}`, ev);
        events[n.id] = { eventId: prev.eventId, hash };
      }
      updated += 1;
    } else {
      unchanged += 1;
    }
  }
  // 3) delete events for reminders that disappeared from Samsung
  let deleted = 0;
  if (args.delete) {
    for (const [id, prev] of Object.entries(events)) {
      if (seen.has(id)) continue;
      if (!args.dryRun) {
        try {
          await gapi(auth, 'DELETE', `/calendars/${encodeURIComponent(calendarId)}/events/${encodeURIComponent(prev.eventId)}`);
        } catch (e) {
          if (e.status !== 404 && e.status !== 410) throw e;
        }
      }
      delete events[id];
      deleted += 1;
    }
  }
  if (!args.dryRun) saveState(args.state, { calendarId, events });

  console.log(JSON.stringify({
    ok: true,
    dryRun: args.dryRun,
    calendarId,
    data: args.data,
    reminders: reminders.length,
    created, updated, unchanged, deleted,
    state: args.state,
  }, null, 2));
}

function selfTest() {
  const assert = (cond, msg) => { if (!cond) { console.error('FAIL:', msg); process.exit(1); } };
  const base = { notes: '', checklist: [], allDay: false, startMs: Date.UTC(2026, 11, 15, 1, 0, 0), createdAt: Date.UTC(2026, 0, 1), rrule: null, alarmRepeatType: 0 };
  const done = toEvent({ ...base, id: 't1', title: 'Completed', completed: true });
  assert(done.summary === '✓ Completed', 'completed title should have check prefix: ' + done.summary);
  assert(done.colorId === '8', 'completed event should be gray');
  const monthly = toEvent({ ...base, id: 't2', title: 'Monthly', completed: false, rrule: 'FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=15;WKST=SU' });
  assert(monthly.summary === 'Monthly', 'active recurring title should stay plain: ' + monthly.summary);
  assert(monthly.recurrence?.[0] === 'RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=15;WKST=SU', 'monthly rrule missing');
  const weekly = toEvent({ ...base, id: 't3', title: 'Weekly meeting', completed: false, alarmRepeatType: 2 });
  assert(weekly.summary === 'Weekly meeting', 'active recurring title should stay plain: ' + weekly.summary);
  assert(weekly.recurrence?.[0] === 'RRULE:FREQ=WEEKLY;INTERVAL=1', 'weekly fallback rrule missing');
  const once = toEvent({ ...base, id: 't4', title: 'One-time', completed: false });
  assert(once.summary === 'One-time', 'plain active title should be unchanged: ' + once.summary);
  assert(!once.recurrence, 'plain active event should not recur');
  console.log('self-test OK');
}

if (args.selfTest) {
  selfTest();
} else if (args.login) {
  loginFlow().catch((err) => { console.error(`ERROR: ${err.message || err}`); process.exit(1); });
} else {
  main().catch((err) => {
    console.error(`ERROR: ${err.message || err}`);
    process.exit(1);
  });
}
