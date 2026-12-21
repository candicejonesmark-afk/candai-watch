#!/usr/bin/env node
// CANDAI watch: checks CANDAI's public websites from outside the server (on GitHub's machines)
// and sends a phone alert through ntfy only when a site goes down or comes back.
// .github/workflows/watch.yml runs it every 15 minutes. No dependencies: Node 22's own fetch.
//
// State (which sites were up, since when) lives in .watch-state/state.json, carried between
// runs by the Actions cache. If an alert cannot be sent, the old state is kept and the run
// fails, so the next run tries again.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

export const TIMEOUT_MS = 10_000;
export const RETRY_DELAY_MS = 20_000;
export const HEARTBEAT_DAYS = 7;
export const STATE_FILE = '.watch-state/state.json';
const NTFY_TIMEOUT_MS = 15_000;
const NTFY_MAX_BYTES = 3_500; // ntfy turns messages over 4,096 bytes into an attachment
const UA = 'candai-watch/1 (outside uptime check for CANDAI sites)';

/**
 * Outside text made safe for the run log and the alerts. Control characters become spaces, so it can
 * never start a new line (where "::" is a GitHub command). Invisible format characters (bidi, zero-width)
 * go. "##[", an older GitHub command form that works anywhere in a line, is broken up.
 */
export const oneLine = (s) => String(s)
  .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
  .replace(/\p{Cf}/gu, '')
  .replace(/##\[/g, '## [');

/** Turns a fetch error into a short, plain reason. */
export function describeError(e, timeoutMs = TIMEOUT_MS) {
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return `no answer within ${timeoutMs / 1000} seconds`;
  const code = e?.cause?.code ?? e?.code;
  if (typeof code === 'string') {
    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return `name not found (${code})`;
    if (code === 'ECONNREFUSED') return 'connection refused';
    if (code === 'ECONNRESET') return 'connection reset';
    if (/CERT|TLS|SSL/.test(code)) return `certificate or secure connection problem (${oneLine(code)})`;
    return oneLine(code).slice(0, 60);
  }
  return oneLine(String(e?.message ?? e)).slice(0, 120);
}

/** One attempt at one site. Up = a 2xx answer (after redirects) and, if set, the expected JSON. */
export async function probeOnce(site, { fetchImpl = fetch, timeoutMs = TIMEOUT_MS } = {}) {
  try {
    const res = await fetchImpl(site.url, {
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': UA },
    });
    if (res.status < 200 || res.status >= 300) return { up: false, detail: `HTTP ${res.status}` };
    if (site.expectJson) {
      let body;
      try {
        body = await res.json();
      } catch {
        return { up: false, detail: 'reply is not JSON' };
      }
      for (const [k, v] of Object.entries(site.expectJson)) {
        if (body?.[k] !== v) return { up: false, detail: `"${k}" is not ${JSON.stringify(v)}` };
      }
    }
    return { up: true, detail: `HTTP ${res.status}` };
  } catch (e) {
    return { up: false, detail: describeError(e, timeoutMs) };
  }
}

/** A failed check is tried once more after a short wait, so one blip does not wake anyone. */
export async function probe(site, { fetchImpl = fetch, timeoutMs = TIMEOUT_MS, retryDelayMs = RETRY_DELAY_MS, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const first = await probeOnce(site, { fetchImpl, timeoutMs });
  if (first.up) return first;
  await sleep(retryDelayMs);
  return probeOnce(site, { fetchImpl, timeoutMs });
}

/**
 * Compares this run with the saved state. Returns the new state, the changes to report and
 * whether the weekly "still watching" message is due. A site seen for the first time only
 * alerts if it is down. A missing, unreadable or future date for the last weekly message
 * makes it due now, so a bad state can never switch the weekly message off.
 */
export function decide(prev, results, now) {
  const sites = {};
  const changes = [];
  for (const r of results) {
    const before = prev?.sites?.[r.url];
    const changed = before ? before.up !== r.up : !r.up;
    sites[r.url] = { name: r.name, up: r.up, detail: r.detail, since: changed || !before ? now : before.since };
    if (changed) changes.push({ name: r.name, url: r.url, up: r.up, detail: r.detail, downSince: r.up ? before?.since : undefined });
  }
  const last = Date.parse(prev?.heartbeatAt ?? '');
  const nowMs = Date.parse(now);
  const heartbeat = !Number.isFinite(last) || last > nowMs || nowMs - last >= HEARTBEAT_DAYS * 86_400_000;
  return { state: { version: 1, sites, heartbeatAt: heartbeat ? now : prev.heartbeatAt }, changes, heartbeat };
}

export function ukTime(iso) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit',
  }).format(new Date(iso));
}

export function duration(fromIso, toIso) {
  const mins = Math.max(0, Math.round((Date.parse(toIso) - Date.parse(fromIso)) / 60_000));
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  if (h < 48) return `${h} h ${mins % 60} min`;
  return `${Math.floor(h / 24)} days`;
}

/** Builds the ntfy messages for one run: at most one for sites down, one for sites back, one weekly. */
export function messages({ changes, heartbeat, state }, now) {
  const out = [];
  const down = changes.filter((c) => !c.up);
  const back = changes.filter((c) => c.up);
  if (down.length) {
    out.push({
      title: `DOWN: ${down.map((c) => c.name).join(', ')}`,
      body: down.map((c) => `${c.name}: ${c.detail}\n${c.url}`).join('\n') + `\nChecked from outside at ${ukTime(now)}.`,
      priority: 'high', tags: 'rotating_light',
    });
  }
  if (back.length) {
    out.push({
      title: `Back up: ${back.map((c) => c.name).join(', ')}`,
      body: back.map((c) => `${c.name} answers again${c.downSince ? ` after ${duration(c.downSince, now)}` : ''}.`).join('\n'),
      priority: 'default', tags: 'white_check_mark',
    });
  }
  if (heartbeat) {
    const all = Object.values(state.sites);
    const stillDown = all.filter((s) => !s.up);
    out.push({
      title: 'CANDAI watch: still watching',
      body: `${all.length} sites checked every 15 minutes. ` +
        (stillDown.length ? `Down now: ${stillDown.map((s) => `${s.name} (since ${ukTime(s.since)})`).join(', ')}.` : 'All answering now.') +
        ' This message comes once a week. If it stops, the watch has stopped.',
      priority: 'low', tags: 'eyes',
    });
  }
  return out;
}

/** The title as one line. Plain ASCII goes as it is; anything else as RFC 2047 UTF-8, which ntfy reads. */
export function ntfyTitle(title) {
  const t = oneLine(title).replace(/\s+/g, ' ').trim().slice(0, 200);
  return /^[\x20-\x7e]*$/.test(t) ? t : `=?UTF-8?B?${Buffer.from(t, 'utf8').toString('base64')}?=`;
}

/** Keeps a message under ntfy's size limit, cutting at a whole character. */
export function fitBody(body, maxBytes = NTFY_MAX_BYTES) {
  const bytes = Buffer.from(String(body), 'utf8');
  if (bytes.length <= maxBytes) return String(body);
  return `${bytes.subarray(0, maxBytes - 4).toString('utf8').replace(/\uFFFD+$/, '')}\n…`;
}

/** Sends one alert. Busy (429) or server errors are tried again twice, after 2 and 10 seconds. */
export async function sendNtfy(topic, msg, { fetchImpl = fetch, clickUrl, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), waits = [2_000, 10_000] } = {}) {
  const headers = { Title: ntfyTitle(msg.title), Priority: msg.priority, Tags: msg.tags };
  if (clickUrl) headers.Click = clickUrl;
  for (let attempt = 0; ; attempt++) {
    let res;
    try {
      res = await fetchImpl(`https://ntfy.sh/${encodeURIComponent(topic)}`, {
        method: 'POST', body: fitBody(msg.body), headers, signal: AbortSignal.timeout(NTFY_TIMEOUT_MS),
      });
    } catch (e) {
      if (attempt >= waits.length) throw new Error(`ntfy did not answer: ${describeError(e, NTFY_TIMEOUT_MS)}`);
      await sleep(waits[attempt]);
      continue;
    }
    if (res.ok) return;
    if ((res.status === 429 || res.status >= 500) && attempt < waits.length) {
      await sleep(waits[attempt]);
      continue;
    }
    throw new Error(`ntfy answered HTTP ${res.status}`);
  }
}

/**
 * The alert topic from the NTFY_TOPIC secret, checked without ever printing it.
 * Returns the topic, '' when it is not set (the run still checks and logs, but sends and saves
 * nothing), or null when it is not a valid ntfy topic name (the run should fail).
 */
export function readTopic(raw, log = console.log) {
  const topic = String(raw ?? '').trim();
  if (!topic) {
    log('::warning::NTFY_TOPIC is not set, so no alerts can be sent. State not saved. See README "Setup".');
    return '';
  }
  if (!/^[-_A-Za-z0-9]{1,64}$/.test(topic)) {
    log('::error::NTFY_TOPIC is not a valid ntfy topic name. Use only letters, numbers, - and _, up to 64 of them. Nothing was sent or saved.');
    return null;
  }
  if (topic.length < 20) log('::warning::NTFY_TOPIC is shorter than 20 characters, so it is easier to guess. A longer one is safer.');
  return topic;
}

/**
 * Leaves a marker for the workflow: this check failed but has already said so (or tried to), so the
 * workflow's last-resort alert (failed.mjs) stays quiet. A crash or the time limit leaves no marker.
 */
export function markHandled(name, dir = '.alerted') {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, name), 'handled\n');
}

export function loadState(file = STATE_FILE) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return { version: 1, sites: {} };
  }
}

/** One full run. Returns the exit code. */
export async function run({
  sites = JSON.parse(readFileSync('sites.json', 'utf8')).sites,
  topic = process.env.NTFY_TOPIC ?? '',
  clickUrl = process.env.RUN_URL,
  stateFile = STATE_FILE,
  now = new Date().toISOString(),
  fetchImpl = fetch,
  sleep,
  log = console.log,
} = {}) {
  const results = await Promise.all(
    sites.map(async (s) => ({ name: s.name, url: s.url, ...(await probe(s, { fetchImpl, sleep })) })),
  );
  for (const r of results) log(`${r.up ? 'UP  ' : 'DOWN'} ${r.name} (${r.url}): ${r.detail}`);

  const ntfyTopic = readTopic(topic, log);
  if (ntfyTopic === null) return 1;
  if (!ntfyTopic) return 0;
  const decision = decide(loadState(stateFile), results, now);
  const msgs = messages(decision, now);
  try {
    for (const m of msgs) {
      await sendNtfy(ntfyTopic, m, { fetchImpl, clickUrl, sleep });
      log(`Sent: ${m.title}`);
    }
  } catch (e) {
    log(`::error::Could not send an alert (${oneLine(e.message)}). Keeping the old state so the next run tries again.`);
    return 1;
  }
  mkdirSync(dirname(stateFile), { recursive: true });
  writeFileSync(stateFile, JSON.stringify(decision.state, null, 1) + '\n');
  if (!msgs.length) log('No change, nothing sent.');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await run();
}
