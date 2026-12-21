#!/usr/bin/env node
// CANDAI domain check (automation 39). Once a day it:
//   - reads the certificate of each CANDAI web address, and alerts when one is about to run out
//     (under 14 days), has run out, or does not match the address;
//   - looks up CANDAI's DNS and email records (SPF, DKIM, DMARC) and alerts when any of them changes.
// The first run saves the records and sends one quiet message. Alerts go to the phone through ntfy.
// .github/workflows/daily.yml runs it with the settings in domains.json. Public lookups only:
// it never changes anything. No dependencies: Node 22 only.
import { Resolver } from 'node:dns/promises';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import tls from 'node:tls';
import { pathToFileURL } from 'node:url';
import { describeError, markHandled, oneLine, readTopic, sendNtfy } from './check.mjs';

export const STATE_FILE = '.domain-state/state.json';
const DAY = 86_400_000;

/** Connects to host:443 and reads its certificate without trusting it, so a bad one can be described. Never throws. */
export function inspectCertificate(host, { port = 443, timeoutMs = 10_000, connect = tls.connect } = {}) {
  return new Promise((resolve) => {
    let done = false;
    let socket;
    const finish = (r) => {
      if (done) return;
      done = true;
      socket?.destroy();
      resolve(r);
    };
    const date = (s) => (s && Number.isFinite(Date.parse(s)) ? new Date(s).toISOString() : null);
    try {
      socket = connect({ host, port, servername: host, rejectUnauthorized: false });
    } catch (e) {
      finish({ reachable: false, error: describeError(e) });
      return;
    }
    socket.setTimeout(timeoutMs, () => finish({ reachable: false, error: `no answer within ${timeoutMs / 1000} seconds` }));
    socket.once('error', (e) => finish({ reachable: false, error: describeError(e) }));
    socket.once('secureConnect', () => {
      const c = socket.getPeerCertificate();
      finish({
        reachable: true,
        error: socket.authorized ? '' : oneLine(socket.authorizationError ?? 'not trusted').slice(0, 80),
        validFrom: date(c?.valid_from),
        validTo: date(c?.valid_to),
        issuer: oneLine(c?.issuer?.O ?? c?.issuer?.CN ?? '').slice(0, 80),
      });
    });
  });
}

const PLAIN = {
  ERR_TLS_CERT_ALTNAME_INVALID: 'the certificate is for a different address',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'self-signed certificate: browsers do not trust it',
  SELF_SIGNED_CERT_IN_CHAIN: 'self-signed certificate: browsers do not trust it',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'certificate chain is incomplete or not trusted',
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'certificate chain is incomplete or not trusted',
  CERT_NOT_YET_VALID: 'the certificate is not valid yet',
  CERT_REVOKED: 'the certificate was revoked',
};

const DAY_FORMAT = new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/London', weekday: 'short', day: 'numeric', month: 'short', year: 'numeric' });
/** "Fri 15 Jan 2027", UK time. Built from parts, so it reads the same on every Node version. */
export function ukDay(iso) {
  const p = Object.fromEntries(DAY_FORMAT.formatToParts(new Date(iso)).map(({ type, value }) => [type, value]));
  return `${p.weekday} ${p.day} ${p.month} ${p.year}`;
}

/**
 * ok, expiring, expiring-7, expiring-2, expired, invalid or unreachable. "expiring" = fewer than warnDays
 * left, or fewer than a quarter of the certificate's lifetime for short-lived certificates (they renew
 * later, by design). "expiring-7" and "expiring-2" = under half and under a seventh of that (7 and 2 days
 * for a normal certificate), so a renewal that keeps failing alerts again before it runs out.
 */
export function certStatus(info, now, warnDays = 14) {
  if (!info.reachable) return { status: 'unreachable', detail: info.error };
  const end = Date.parse(info.validTo);
  if (!Number.isFinite(end)) return { status: 'invalid', detail: 'could not read the certificate dates' };
  const left = (end - now.getTime()) / DAY;
  if (left <= 0) return { status: 'expired', detail: `ran out on ${ukDay(info.validTo)}` };
  if (info.error) return { status: 'invalid', detail: PLAIN[info.error] ?? info.error };
  const lifetime = (end - Date.parse(info.validFrom)) / DAY;
  const warnAt = Number.isFinite(lifetime) && lifetime > 0 ? Math.min(warnDays, lifetime / 4) : warnDays;
  const days = Math.floor(left);
  const when = `${days} day${days === 1 ? '' : 's'}, ${ukDay(info.validTo)}`;
  if (left < warnAt / 7) return { status: 'expiring-2', detail: `runs out in ${when}` };
  if (left < warnAt / 2) return { status: 'expiring-7', detail: `runs out in ${when}` };
  if (left < warnAt) return { status: 'expiring', detail: `runs out in ${when}` };
  return { status: 'ok', detail: `valid for ${when}` };
}

const lower = (s) => String(s).toLowerCase().replace(/\.$/, '');
// DNS text can hold any byte. Control and invisible format characters are written as \u escapes, so a
// record can never start a new line in the run log (where a line starting with "::" is a GitHub command)
// or hide a change, and "##[" (an older GitHub command form that works anywhere in a line) becomes "##\u005b".
const escape = (c) => {
  const n = c.codePointAt(0);
  return n > 0xffff ? `\\u{${n.toString(16)}}` : `\\u${n.toString(16).padStart(4, '0')}`;
};
export const printable = (s) => String(s)
  .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]|\p{Cf}/gu, escape)
  .replace(/##\[/g, '##\\u005b');
const READ = {
  A: (r, n) => r.resolve4(n),
  AAAA: (r, n) => r.resolve6(n),
  CNAME: async (r, n) => (await r.resolveCname(n)).map(lower),
  MX: async (r, n) => (await r.resolveMx(n)).map((m) => `${m.priority} ${lower(m.exchange)}`),
  NS: async (r, n) => (await r.resolveNs(n)).map(lower),
  TXT: async (r, n) => (await r.resolveTxt(n)).map((parts) => parts.join('')),
  CAA: async (r, n) => (await r.resolveCaa(n)).map(({ critical, ...rest }) => {
    const [tag, value] = Object.entries(rest)[0] ?? ['?', ''];
    return `${critical} ${tag} "${value}"`;
  }),
};
export const RECORD_TYPES = Object.keys(READ);
// "No such name" and "no records of this type" are real answers: the record is not there.
const NONE = new Set(['ENODATA', 'ENOTFOUND']);
const TIME_UP = { ok: false, error: 'time limit reached' };

/**
 * One DNS lookup, tried twice. { ok: true, values } (sorted) or { ok: false, error }.
 * Nothing new is started after `deadline` (a time from `clock`).
 */
export async function lookup(resolver, name, type, { sleep = (ms) => new Promise((r) => setTimeout(r, ms)), clock = Date.now, deadline = Infinity } = {}) {
  for (let attempt = 1; ; attempt++) {
    if (clock() > deadline) return TIME_UP;
    try {
      return { ok: true, values: [...new Set((await READ[type](resolver, name)).map(printable))].sort() };
    } catch (e) {
      if (NONE.has(e?.code)) return { ok: true, values: [] };
      if (attempt >= 2) return { ok: false, error: oneLine(e?.code ?? describeError(e)).slice(0, 60) };
      await sleep(2_000);
    }
  }
}

/** A resolver that asks these public DNS servers, in this order. A server that never answers costs about 5 seconds. */
export function makeResolver(servers = ['1.1.1.1', '8.8.8.8']) {
  const r = new Resolver({ timeout: 2_000, tries: 1 });
  r.setServers(servers);
  return r;
}

/**
 * Reads every record in the settings. A name with a CNAME points somewhere else: only the CNAME is
 * compared, not the addresses behind it, which belong to the other service and can change any time.
 */
export async function readRecords(dnsList, resolver, opts = {}) {
  const records = {};
  for (const { name, types } of dnsList) {
    if (types.includes('CNAME')) {
      const c = await lookup(resolver, name, 'CNAME', opts);
      records[`${name} CNAME`] = c;
      if (c.ok && c.values.length) continue;
    }
    for (const type of types) if (type !== 'CNAME') records[`${name} ${type}`] = await lookup(resolver, name, type, opts);
  }
  return records;
}

const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

/**
 * A record that differs from the saved copy is asked again, through the other DNS server first.
 * Only a change both answers agree on counts; otherwise the saved value stays until the next run.
 */
export async function confirmChanges(records, saved, resolver, opts = {}) {
  for (const [key, r] of Object.entries(records)) {
    const before = saved?.[key];
    if (!r.ok || !before || same(before, r.values)) continue;
    const [name, type] = key.split(' ');
    const again = await lookup(resolver, name, type, opts);
    if (!again.ok || !same(again.values, r.values)) records[key] = { ok: false, error: 'the two DNS servers disagree, checking again next run' };
  }
  return records;
}

/**
 * Compares this run with the saved copy. No saved copy = first run (baseline).
 * - DNS: a record whose value differs from the saved one is a change. A record that could not be
 *   read (or that the two DNS servers disagree on) keeps its saved value; if that happens two runs
 *   in a row it alerts once ("stuck"), until the record reads normally again. A record new to the
 *   settings is saved quietly.
 * - Certificates: an alert when the status changes; a certificate seen for the first time alerts
 *   only if it is not ok. An address that cannot be reached keeps its saved status (outages are
 *   the uptime watch's job).
 */
export function decide(prev, { records, certs }, now) {
  const changes = [];
  const nextRecords = {};
  const failing = {};
  const stuck = [];
  for (const [key, r] of Object.entries(records)) {
    const before = prev?.records?.[key];
    if (!r.ok) {
      if (before) nextRecords[key] = before;
      const was = prev?.failing?.[key];
      failing[key] = { since: was?.since ?? now, error: r.error, alerted: Boolean(was) };
      if (was && !was.alerted) stuck.push({ key, error: r.error, since: was.since });
      continue;
    }
    nextRecords[key] = r.values;
    if (before && !same(before, r.values)) changes.push({ key, before, after: r.values });
  }
  const certChanges = [];
  const nextCerts = {};
  for (const [host, c] of Object.entries(certs)) {
    const before = prev?.certs?.[host];
    if (c.status === 'unreachable') {
      if (before) nextCerts[host] = before;
      continue;
    }
    nextCerts[host] = { status: c.status, validTo: c.validTo ?? null };
    const was = before?.status ?? 'ok';
    if (c.status !== was) certChanges.push({ host, status: c.status, detail: c.detail, was });
  }
  return { state: { version: 1, checkedAt: now, records: nextRecords, certs: nextCerts, failing }, changes, stuck, certChanges, baseline: !prev };
}

const show = (values) => (values.length ? values.join(' | ') : '(none)');

/** At most five messages a run: first-run note, DNS changes, records stuck, certificate problems, certificates fixed. */
export function messages({ changes, stuck = [], certChanges, baseline, state }) {
  const out = [];
  if (baseline) {
    const records = Object.keys(state.records).length;
    const certs = Object.keys(state.certs).length;
    out.push({
      title: 'Domain check: starting point saved',
      body: `${records} DNS records and ${certs} certificates saved. From now on you get an alert when a record changes or a certificate is close to running out. ` +
        'If this message comes again later, the saved copy was lost and a new one was started.',
      priority: 'low', tags: 'mag',
    });
  }
  if (changes.length) {
    const n = changes.length;
    out.push({
      title: n === 1 ? `DNS changed: ${changes[0].key}` : `DNS changed: ${n} records`,
      body: changes.slice(0, 6).map((c) => `${c.key}\nwas: ${show(c.before)}\nnow: ${show(c.after)}`).join('\n\n') +
        (n > 6 ? `\n\n…and ${n - 6} more in the run log.` : '') +
        '\n\nIf you made this change, you can ignore this. If not, check the DNS for candai.co.uk in IONOS now.',
      priority: 'high', tags: 'warning',
    });
  }
  if (stuck.length) {
    const n = stuck.length;
    out.push({
      title: n === 1 ? `DNS check stuck: ${stuck[0].key}` : `DNS check stuck: ${n} records`,
      body: stuck.slice(0, 6).map((s) => `${s.key}: ${s.error} (since ${ukDay(s.since)})`).join('\n') +
        (n > 6 ? `\n…and ${n - 6} more in the run log.` : '') +
        '\n\nThese could not be checked two days running, so a change could be hiding. "The two DNS servers ' +
        'disagree" can mean a change is still spreading, or that DNS was changed in one place only. ' +
        'If you did not change DNS, check the DNS for candai.co.uk in IONOS.',
      priority: 'default', tags: 'warning',
    });
  }
  const bad = certChanges.filter((c) => c.status !== 'ok');
  if (bad.length) {
    out.push({
      title: `Certificate problem: ${bad.map((c) => c.host).join(', ')}`,
      body: bad.map((c) => `${c.host}: ${c.detail}.`).join('\n') +
        '\nCertificates should renew by themselves. If this does not clear within a day or two, the renewal on the server needs checking.',
      priority: bad.some((c) => c.status !== 'expiring') ? 'high' : 'default', tags: 'lock',
    });
  }
  const fixed = certChanges.filter((c) => c.status === 'ok');
  if (fixed.length) {
    out.push({
      title: `Certificate OK again: ${fixed.map((c) => c.host).join(', ')}`,
      body: fixed.map((c) => `${c.host}: ${c.detail}.`).join('\n'),
      priority: 'low', tags: 'white_check_mark',
    });
  }
  return out;
}

function loadState(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/** One full run. Returns the exit code. */
export async function run({
  config = JSON.parse(readFileSync('domains.json', 'utf8')),
  topic = process.env.NTFY_TOPIC ?? '',
  clickUrl = process.env.RUN_URL,
  stateFile = STATE_FILE,
  now = new Date(),
  resolver = makeResolver(config.resolvers),
  confirmResolver = makeResolver([...(config.resolvers ?? ['1.1.1.1', '8.8.8.8'])].reverse()),
  inspect = inspectCertificate,
  fetchImpl = fetch,
  sleep,
  clock = Date.now,
  log = console.log,
} = {}) {
  const deadline = clock() + (config.maxSeconds ?? 120) * 1_000;
  const infos = await Promise.all(config.certificates.map((host) => inspect(host)));
  const certs = {};
  config.certificates.forEach((host, i) => {
    certs[host] = { ...certStatus(infos[i], now, config.warnDays), validTo: infos[i].validTo ?? null };
    log(`Certificate ${host}: ${certs[host].status} (${certs[host].detail})`);
  });
  const prev = loadState(stateFile);
  const records = await readRecords(config.dns, resolver, { sleep, clock, deadline });
  await confirmChanges(records, prev?.records, confirmResolver, { sleep, clock, deadline });
  for (const [key, r] of Object.entries(records)) {
    log(r.ok ? `DNS ${key}: ${show(r.values)}` : `::warning::DNS ${key}: not read (${r.error}). Keeping the saved value.`);
  }
  const unreachable = Object.values(certs).filter((c) => c.status === 'unreachable').length;
  if (unreachable) log(`::warning::${unreachable} address(es) could not be reached for a certificate check. The uptime watch reports outages.`);

  if (Object.values(records).every((r) => !r.ok)) {
    const why = 'Every DNS lookup failed, so nothing could be compared. Nothing was saved.';
    log(`::error::${why}`);
    const ntfyTopic = readTopic(topic, log);
    if (ntfyTopic) {
      try {
        await sendNtfy(ntfyTopic, { title: 'Domain check could not run', body: `${why}\nIt runs again tomorrow. If this keeps happening, open the run log.`, priority: 'low', tags: 'warning' }, { fetchImpl, clickUrl, sleep });
        log('Sent: Domain check could not run');
      } catch (e) {
        log(`::error::Could not send an alert either (${oneLine(e.message)}).`);
      }
    }
    return 1;
  }

  const ntfyTopic = readTopic(topic, log);
  if (ntfyTopic === null) return 1;
  if (!ntfyTopic) return 0;
  const decision = decide(prev, { records, certs }, now.toISOString());
  for (const c of decision.changes) log(`Changed: ${c.key}: was ${show(c.before)}; now ${show(c.after)}`);
  const msgs = messages(decision);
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
  if (process.exitCode) markHandled('domains');
}
