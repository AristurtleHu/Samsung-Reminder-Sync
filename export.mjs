#!/usr/bin/env node
// Reverse-engineered Samsung Reminder exporter.
//
// Reads the Samsung Cloud reminder table using the credential that Samsung
// Internet for Windows already holds for its signed Calendar extension, then
// writes reminders.raw.json + reminders.json + samsung-reminders.ics.
//
// Why this works: the desktop app "samsung-reminder-desktop" (MIT) found that
// Samsung Internet ships a signed extension (bhbojgnklikmfoopegjhgfbklnpbjboa)
// whose page can call chrome.credentials.getAccessToken({provider:'samsung'}),
// yielding x-sc-access-token / x-sc-uid for api.samsungcloud.com/data/v2/...
//
// Usage:
//   node export.mjs                 # launch hidden Samsung Internet, fetch, export
//   node export.mjs --no-launch     # reuse an already running CDP endpoint
//   node export.mjs --out ./out     # output directory (default: ./out)
//   node export.mjs --self-test     # run offline ICS tests, no browser needed
//
// Requires: Samsung Internet for Windows installed and signed in to the Samsung
// account that owns the reminders. No third-party npm dependencies (Node 22+).

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const args = parseArgs(process.argv.slice(2));

const ENDPOINT = `http://127.0.0.1:${args.port}`;
const BASE_URL = 'https://api.samsungcloud.com';
const APP_ID = '8o8b82h22a';
const TABLE = 'com.samsung.android.app.reminder';
const CALENDAR_EXTENSION_ID = 'bhbojgnklikmfoopegjhgfbklnpbjboa';
const CALENDAR_PAGE = `chrome-extension://${CALENDAR_EXTENSION_ID}/src/index.html`;
const OUT_DIR = resolve(args.out || join(__dirname, 'out'));
const PROFILE_DIR = args.profile || join(process.env.LOCALAPPDATA || '', 'Samsung', 'Internet', 'User Data');
const SAMSUNG_BROWSER = args.browser ||
  'C:\\Program Files\\Samsung\\Internet\\Application\\samsunginternet.exe';

// Evaluated inside Samsung's signed Calendar extension page; credential part is
// protocol-compatible with eliasblume/samsung-reminder-desktop's runtime.
const CREDENTIAL_RUNTIME = String.raw`
async function extensionRuntime() {
  function credential(method, options) {
    return new Promise((resolve, reject) => {
      method(options, (value) => {
        const error = chrome.runtime.lastError?.message;
        if (error || !value) reject(new Error('Credential unavailable'));
        else resolve(value);
      });
    });
  }
  if (!chrome.credentials) throw new Error('Samsung private credentials API is unavailable');
  const accessToken = await credential(
    chrome.credentials.getAccessToken.bind(chrome.credentials),
    { provider: 'samsung' },
  );
  const accountInfo = await credential(
    chrome.credentials.getAccountInfo.bind(chrome.credentials),
    { provider: 'samsung' },
  );
  const stored = await new Promise((resolve) => {
    chrome.storage.local.get('account-storage', resolve);
  });
  const accountState = JSON.parse(stored['account-storage'] || '{}');
  const samsungAccount = accountState.state?.accounts?.find(
    (account) => account.type === 'samsung',
  );
  let deviceId = samsungAccount?.dvcid || stored['reminder-bridge-device-id'];
  if (!deviceId) {
    deviceId = crypto.randomUUID();
    await new Promise((resolve) => {
      chrome.storage.local.set({ 'reminder-bridge-device-id': deviceId }, resolve);
    });
  }
  if (!accountInfo.identifiers?.userId) throw new Error('Credential unavailable');
  return {
    accessToken,
    userId: accountInfo.identifiers.userId,
    deviceId,
    accountEmail: accountInfo.identifiers.loginId || samsungAccount?.email || null,
    identityChecked: true,
  };
}
`;

function parseArgs(argv) {
  const out = { port: 9226, launch: true, debug: false, selfTest: false, strike: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--no-launch') out.launch = false;
    else if (a === '--debug') out.debug = true;
    else if (a === '--self-test') out.selfTest = true;
    else if (a === '--strike') out.strike = true;
    else if (a === '--port') out.port = Number(argv[++i]);
    else if (a === '--out') out.out = argv[++i];
    else if (a === '--profile') out.profile = argv[++i];
    else if (a === '--browser') out.browser = argv[++i];
    else if (a === '--help' || a === '-h') {
      console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(0, 22).join('\n'));
      process.exit(0);
    }
  }
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function cdpAvailable() {
  try {
    const res = await fetch(`${ENDPOINT}/json/version`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

async function listTargets() {
  const res = await fetch(`${ENDPOINT}/json/list`);
  if (!res.ok) throw new Error(`CDP /json/list HTTP ${res.status}`);
  return res.json();
}

async function ensureCalendarTarget() {
  const find = (targets) => targets.find((t) => t.type === 'page' && t.url === CALENDAR_PAGE)?.webSocketDebuggerUrl;
  let ws = find(await listTargets());
  if (ws) return ws;
  await fetch(`${ENDPOINT}/json/new?${encodeURIComponent(CALENDAR_PAGE)}`, { method: 'PUT' });
  for (let i = 0; i < 40; i += 1) {
    await sleep(200);
    ws = find(await listTargets());
    if (ws) return ws;
  }
  throw new Error(`Samsung Calendar extension (${CALENDAR_EXTENSION_ID}) did not become available. Is Samsung Internet signed in?`);
}

function cdpEvaluate(wsUrl, expression) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    const timer = setTimeout(() => {
      try { ws.close(); } catch {}
      reject(new Error('CDP evaluate timed out'));
    }, 20000);
    ws.addEventListener('open', () => {
      ws.send(JSON.stringify({
        id: 1,
        method: 'Runtime.evaluate',
        params: { expression, awaitPromise: true, returnByValue: true, userGesture: true },
      }));
    });
    ws.addEventListener('message', (event) => {
      let msg;
      try { msg = JSON.parse(event.data); } catch { return; }
      if (msg.id !== 1) return;
      clearTimeout(timer);
      ws.close();
      if (msg.error) return reject(new Error(msg.error.message || 'CDP error'));
      const ex = msg.result?.exceptionDetails;
      if (ex) {
        const desc = ex.exception?.description || ex.text || 'evaluate failed';
        return reject(new Error(String(desc).split('\n')[0].replace(/^Error:\s*/, '')));
      }
      resolve(msg.result?.result?.value);
    });
    ws.addEventListener('error', () => {
      clearTimeout(timer);
      reject(new Error('CDP WebSocket error'));
    });
  });
}

async function acquireCredential() {
  const expression = `(${CREDENTIAL_RUNTIME})()`;
  let lastErr;
  for (let i = 0; i < 12; i += 1) {
    try {
      const wsUrl = await ensureCalendarTarget();
      const cred = await cdpEvaluate(wsUrl, expression);
      if (!cred?.accessToken || !cred?.userId) throw new Error('Credential unavailable');
      return cred;
    } catch (err) {
      lastErr = err;
      const m = String(err.message || '').toLowerCase();
      if (m.includes('credential unavailable') || m.includes('initialized')) {
        await sleep(400);
        continue;
      }
      throw err;
    }
  }
  throw new Error(`SAMSUNG_ACCOUNT_NOT_SIGNED_IN: ${lastErr?.message || 'sign in to Samsung account in Samsung Internet'}`);
}

async function launchBrowser() {
  if (!existsSync(SAMSUNG_BROWSER)) {
    throw new Error(`Samsung Internet not found at ${SAMSUNG_BROWSER}. Install it and sign in to your Samsung account.`);
  }
  if (!existsSync(join(PROFILE_DIR, 'Local State'))) {
    throw new Error(`Samsung Internet profile not ready at ${PROFILE_DIR}. Open Samsung Internet once, sign in, close it, retry.`);
  }
  const child = spawn(SAMSUNG_BROWSER, [
    '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${args.port}`,
    `--remote-allow-origins=${ENDPOINT}`,
    `--user-data-dir=${PROFILE_DIR}`,
    '--window-position=-32000,-32000',
    '--window-size=1,1',
    '--disable-session-crashed-bubble',
    '--no-first-run',
    '--no-default-browser-check',
    'about:blank',
  ], { stdio: 'ignore', detached: false });
  child.unref();
  for (let i = 0; i < 80; i += 1) {
    await sleep(250);
    if (await cdpAvailable()) return;
  }
  throw new Error('SAMSUNG_BROWSER_BUSY: Samsung Internet did not open CDP. Close Samsung Internet completely and retry.');
}

async function closeBrowser() {
  try {
    const version = await (await fetch(`${ENDPOINT}/json/version`, { signal: AbortSignal.timeout(1500) })).json();
    const wsUrl = version.webSocketDebuggerUrl;
    if (!wsUrl) return;
    await new Promise((resolveClose) => {
      const ws = new WebSocket(wsUrl);
      const done = () => { try { ws.close(); } catch {} resolveClose(); };
      ws.addEventListener('open', () => {
        ws.send(JSON.stringify({ id: 99, method: 'Browser.close' }));
        setTimeout(done, 800);
      });
      ws.addEventListener('error', done);
      setTimeout(done, 1500);
    });
  } catch { /* best effort */ }
}

async function cloudRequest(cred, path, options = {}) {
  const res = await fetch(`${BASE_URL}${path}`, {
    ...options,
    headers: {
      'x-sc-uid': cred.userId,
      'x-sc-access-token': cred.accessToken,
      'x-sc-app-id': APP_ID,
      'x-sc-dvc-id': cred.deviceId,
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let body = {};
  try { body = text ? JSON.parse(text) : {}; } catch { body = { _raw: text }; }
  if (!res.ok) {
    const code = body.rcode ?? body.code ?? body.errorCode ?? 'unknown';
    const err = new Error(`Samsung Cloud HTTP ${res.status}, code ${code}`);
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

const BASE_LIST_QUERY = {
  table_ver: '1',
  select: 'record_id,mod_timestamp',
  limit: '500',
  meta: 'true',
  include_deleted_items: 'false',
};

function listUrl(extra) {
  const params = new URLSearchParams({ ...BASE_LIST_QUERY, ...(extra || {}) });
  return `/data/v2/${TABLE}?${params}`;
}

async function listAllIds(cred) {
  const seen = new Set();
  const ids = [];
  const add = (records) => {
    let added = 0;
    for (const r of records || []) {
      const id = r?.record_id;
      if (id && !seen.has(id)) { seen.add(id); ids.push(id); added += 1; }
    }
    return added;
  };

  let body = await cloudRequest(cred, listUrl());
  add(body.records);
  let pages = 1;
  if (args.debug) console.error(`[list] page=1 records=${(body.records || []).length} meta=${JSON.stringify(body.meta)}`);

  let next = body.meta?.next_offset ?? body.meta?.nextOffset ?? body.meta?.offset ?? null;
  if (next === null || next === undefined || next === '') return { ids, pages };

  // Samsung Cloud's v2 data API is undocumented. Probe common cursor parameter
  // names on page 2 and keep the one that actually advances.
  const candidates = ['offset', 'next_offset', 'start', 'cursor', 'page_token', 'last_record_id'];
  let chosen = null;
  for (const name of candidates) {
    const probe = await cloudRequest(cred, listUrl({ [name]: String(next) }));
    const added = add(probe.records);
    if (args.debug) console.error(`[list] probe ${name}=${String(next).slice(0, 40)} records=${(probe.records || []).length} added=${added}`);
    if (added > 0) {
      chosen = name;
      body = probe;
      pages += 1;
      next = body.meta?.next_offset ?? body.meta?.nextOffset ?? body.meta?.offset ?? null;
      break;
    }
  }
  if (!chosen) {
    console.error(`[list] WARNING: could not paginate past ${ids.length} records (next_offset=${JSON.stringify(next)}). Trying limit=1000...`);
    const big = await cloudRequest(cred, listUrl({ limit: '1000' }));
    add(big.records);
    return { ids, pages };
  }

  while (next !== null && next !== undefined && next !== '' && pages < 200) {
    pages += 1;
    const res = await cloudRequest(cred, listUrl({ [chosen]: String(next) }));
    const added = add(res.records);
    if (args.debug) console.error(`[list] page=${pages} records=${(res.records || []).length} added=${added} meta=${JSON.stringify(res.meta)}`);
    if (added === 0) break;
    next = res.meta?.next_offset ?? res.meta?.nextOffset ?? res.meta?.offset ?? null;
  }
  return { ids, pages };
}

async function getRecords(cred, ids) {
  const all = [];
  for (let i = 0; i < ids.length; i += 100) {
    const chunk = ids.slice(i, i + 100);
    const body = await cloudRequest(cred, `/data/v2/${TABLE}/get?table_ver=1&meta=false`, {
      method: 'POST',
      body: JSON.stringify({ records: chunk }),
    });
    if (Array.isArray(body.records)) all.push(...body.records);
    process.stderr.write(`\r[fetch] ${Math.min(i + 100, ids.length)}/${ids.length} records`);
  }
  process.stderr.write('\n');
  return all;
}

// ---------- normalization & ICS ----------

export const xmlUnescape = (s) => String(s)
  .replace(/&apos;/g, "'").replace(/&quot;/g, '"').replace(/&gt;/g, '>')
  .replace(/&lt;/g, '<').replace(/&amp;/g, '&');

export function contentText(record) {
  const raw = String(record.text || '');
  const m = raw.match(/<TextItem>([\s\S]*?)<\/TextItem>/);
  if (m) return xmlUnescape(m[1]);
  return String(record.plainText || '').replace(/\n$/, '');
}

export function checklistItems(record) {
  const raw = String(record.text || '');
  const items = [];
  const re = /<CheckItem([^>]*)>([\s\S]*?)<\/CheckItem>/g;
  let m;
  while ((m = re.exec(raw))) items.push({ done: /done="true"/.test(m[1]), text: xmlUnescape(m[2]) });
  return items;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function pad(n) { return String(n).padStart(2, '0'); }
export function utcStamp(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}T${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}
export function dateOnly(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
}

// Combining Long Stroke Overlay: renders a strikethrough in plain-text titles.
export function strike(text) {
  return Array.from(String(text)).map((ch) => (/\s/.test(ch) ? ch : `${ch}\u0336`)).join('');
}

export function escapeIcs(text) {
  return String(text)
    .replace(/\\/g, '\\\\')
    .replace(/;/g, '\\;')
    .replace(/,/g, '\\,')
    .replace(/\r?\n/g, '\\n');
}

// Fold at 75 octets without splitting UTF-8 code points.
export function foldLine(line) {
  if (Buffer.byteLength(line, 'utf8') <= 75) return line;
  const out = [];
  let cur = '';
  let curBytes = 0;
  let limit = 75;
  for (const ch of line) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (curBytes + b > limit && cur) {
      out.push(cur);
      cur = ' ' + ch;
      curBytes = 1 + b;
    } else {
      cur += ch;
      curBytes += b;
    }
  }
  if (cur) out.push(cur);
  return out.join('\r\n');
}

export function normalize(record) {
  const allDay = num(record.all_day) === 1;
  let startMs = 0;
  if (allDay) startMs = num(record.start_time) || num(record.alarm_reminde_time);
  else startMs = num(record.alarm_reminde_time) || num(record.start_time);
  const completed = num(record.item_status) === 2;
  const rrule = record.rrule || record.date_rrule || null;
  return {
    id: record.record_id,
    title: record.title || '(Untitled)',
    notes: contentText(record),
    checklist: checklistItems(record),
    completed,
    itemStatus: num(record.item_status),
    allDay,
    startMs,
    endMs: num(record.end_time),
    createdAt: num(record.time_create),
    modifiedAt: num(record.last_modified_time) || num(record.mod_timestamp) || 0,
    categoryId: record.category_id || null,
    rrule,
    alarmRepeatType: num(record.alarm_repeat_type),
    hasLocation: Boolean(record.location_address) || num(record.location_transition_type) > 0,
    locationAddress: record.location_address || null,
  };
}

export function rruleFromRecord(n) {
  if (n.rrule) return n.rrule;
  const map = { 1: 'DAILY', 2: 'WEEKLY', 3: 'MONTHLY', 4: 'YEARLY', 6: 'MINUTELY', 7: 'HOURLY' };
  const freq = map[n.alarmRepeatType];
  return freq ? `FREQ=${freq};INTERVAL=1` : null;
}

// Todoist-like list: completed reminders get a check mark in front.
export function todoTitle(n) {
  const title = n.title || '(Untitled)';
  return n.completed ? `✓ ${title}` : title;
}

export function toIcs(reminders) {
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//samsung-reminder-export//EN',
    'CALSCALE:GREGORIAN',
    'METHOD:PUBLISH',
    'X-WR-CALNAME:Todo',
    'X-WR-TIMEZONE:Asia/Shanghai',
  ];
  const now = utcStamp(Date.now());
  for (const n of reminders) {
    // Undated reminders: place on creation date so nothing is lost.
    const hasDate = n.startMs > 0;
    const startMs = hasDate ? n.startMs : (n.createdAt || Date.now());
    const isAllDay = n.allDay || !hasDate;
    const title = n.completed && args.strike ? strike(n.title) : todoTitle(n);
    const descParts = [];
    if (n.notes) descParts.push(n.notes);
    if (n.checklist.length) descParts.push(n.checklist.map((c) => `${c.done ? '☑' : '☐'} ${c.text}`).join('\n'));
    if (n.locationAddress) descParts.push(`Location: ${n.locationAddress}`);
    if (!hasDate) descParts.push('(Original reminder had no date; using creation date)');
    if (n.completed) descParts.push('#completed');
    const desc = descParts.join('\n');
    lines.push('BEGIN:VEVENT');
    lines.push(`UID:${n.id}@samsung-reminder`);
    lines.push(`DTSTAMP:${now}`);
    if (isAllDay) {
      const d = dateOnly(startMs);
      const next = new Date(startMs);
      next.setUTCDate(next.getUTCDate() + 1);
      const d2 = `${next.getUTCFullYear()}${pad(next.getUTCMonth() + 1)}${pad(next.getUTCDate())}`;
      lines.push(`DTSTART;VALUE=DATE:${d}`);
      lines.push(`DTEND;VALUE=DATE:${d2}`);
    } else {
      lines.push(`DTSTART:${utcStamp(startMs)}`);
      lines.push(`DTEND:${utcStamp(startMs + 30 * 60 * 1000)}`);
    }
    lines.push(`SUMMARY:${escapeIcs(title)}`);
    if (desc) lines.push(`DESCRIPTION:${escapeIcs(desc)}`);
    if (n.completed) lines.push('CATEGORIES:Completed');
    else lines.push('CATEGORIES:Incomplete');
    if (!n.completed) {
      const rr = rruleFromRecord(n);
      if (rr) lines.push(`RRULE:${rr}`);
    }
    lines.push('END:VEVENT');
  }
  lines.push('END:VCALENDAR');
  return lines.map(foldLine).join('\r\n') + '\r\n';
}

export async function main() {
  mkdirSync(OUT_DIR, { recursive: true });
  let launched = false;
  if (args.launch) {
    console.error('[1/4] Launching hidden Samsung Internet...');
    await launchBrowser();
    launched = true;
  }
  console.error('[2/4] Reading Samsung Cloud credential from signed Calendar extension...');
  const cred = await acquireCredential();
  console.error(`      account: ${cred.accountEmail || '(unknown)'}  uid: ${String(cred.userId).slice(0, 4)}***`);

  console.error('[3/4] Listing/fetching reminders...');
  const { ids, pages } = await listAllIds(cred);
  console.error(`[list] ${ids.length} record ids across ${pages} page(s)`);
  const raw = await getRecords(cred, ids);
  writeFileSync(join(OUT_DIR, 'reminders.raw.json'), JSON.stringify(raw, null, 2));

  const normalized = raw.map(normalize).sort((a, b) => (a.startMs || a.createdAt) - (b.startMs || b.createdAt));
  writeFileSync(join(OUT_DIR, 'reminders.json'), JSON.stringify(normalized, null, 2));

  console.error('[4/4] Writing ICS...');
  const ics = toIcs(normalized);
  writeFileSync(join(OUT_DIR, 'samsung-reminders.ics'), ics, 'utf8');

  const completed = normalized.filter((n) => n.completed).length;
  const active = normalized.length - completed;
  const dated = normalized.filter((n) => n.startMs > 0).length;
  console.log(JSON.stringify({
    ok: true,
    outDir: OUT_DIR,
    records: normalized.length,
    completed,
    active,
    dated,
    undated: normalized.length - dated,
    files: ['reminders.raw.json', 'reminders.json', 'samsung-reminders.ics'],
  }, null, 2));

  if (launched) await closeBrowser();
}

function selfTest() {
  const assert = (cond, msg) => { if (!cond) { console.error('FAIL:', msg); process.exit(1); } };
  const records = [
    { record_id: 'a1', title: 'Sample task, remember; forward to Bob', plainText: 'Notes\n', text: '<?xml version="1.0"?><content><TextItem>Notes</TextItem></content>', item_status: 1, all_day: null, alarm_reminde_time: Date.UTC(2026, 11, 15, 1, 0, 0), rrule: 'FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=15;WKST=SU', alarm_repeat_type: 5, time_create: Date.UTC(2026, 0, 1) },
    { record_id: 'b2', title: 'Buy cat food', plainText: '', item_status: 2, all_day: 1, start_time: Date.UTC(2026, 10, 20, 0, 0, 0), end_time: Date.UTC(2026, 10, 21, 0, 0, 0), time_create: Date.UTC(2026, 10, 1) },
    { record_id: 'c3', title: 'Undated todo', plainText: '', item_status: 1, time_create: Date.UTC(2026, 5, 1) },
    { record_id: 'd4', title: 'Weekly meeting', plainText: '', item_status: 1, all_day: null, alarm_reminde_time: Date.UTC(2026, 11, 16, 2, 0, 0), alarm_repeat_type: 2, time_create: Date.UTC(2026, 0, 1) },
    { record_id: 'e5', title: 'Completed task', plainText: '', item_status: 2, all_day: null, alarm_reminde_time: Date.UTC(2026, 11, 17, 2, 0, 0), time_create: Date.UTC(2026, 0, 1) },
  ];
  const normalized = records.map(normalize);
  const ics = toIcs(normalized);
  const events = ics.match(/BEGIN:VEVENT/g) || [];
  assert(events.length === 5, 'expected 5 events, got ' + events.length);
  assert(ics.includes('SUMMARY:✓ Completed task'), 'completed title should have check prefix');
  assert(ics.includes('SUMMARY:✓ Buy cat food'), 'completed all-day title should have check prefix');
  assert(ics.includes('SUMMARY:Weekly meeting'), 'active recurring title should stay plain');
  assert(!ics.includes('✓ Sample task'), 'active recurring title should not have check prefix');
  assert(ics.includes('SUMMARY:Undated todo'), 'plain active title should stay plain');
  assert(ics.includes('RRULE:FREQ=MONTHLY;INTERVAL=1;BYMONTHDAY=15;WKST=SU'), 'monthly rrule missing');
  assert(ics.includes('RRULE:FREQ=WEEKLY;INTERVAL=1'), 'weekly fallback rrule missing');
  assert(!/SUMMARY:[^\r\n]*\u0336/.test(ics), 'no title should be struck by default');
  assert(ics.includes('DTSTART;VALUE=DATE:20261120'), 'all-day date missing');
  assert(ics.includes('DTSTART:20261215T010000Z'), 'timed start missing');
  assert(ics.includes('\\,') && ics.includes('\\;'), 'comma/semicolon escaping missing');
  assert(ics.includes('CATEGORIES:Completed') && ics.includes('CATEGORIES:Incomplete'), 'categories missing');
  for (const line of ics.split('\r\n')) {
    assert(Buffer.byteLength(line, 'utf8') <= 75, 'line exceeds 75 octets: ' + line);
  }
  console.log('self-test OK:', events.length, 'events,', ics.length, 'chars');
}

const invokedDirectly = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (args.selfTest) {
  selfTest();
} else if (invokedDirectly) {
  main().catch((err) => {
    console.error(`ERROR: ${err.message || err}`);
    if (args.debug && err.body) console.error(JSON.stringify(err.body, null, 2));
    process.exit(1);
  });
}
