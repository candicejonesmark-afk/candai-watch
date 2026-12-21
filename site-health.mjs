#!/usr/bin/env node
// CANDAI website check (automation 13). Once a day it reads the sitemap of CANDAI's website and checks
// every page it lists, slowly and within robots.txt, for:
//   - pages that do not load, and broken links, images, styles and scripts on the site itself
//   - sitemap addresses that redirect somewhere else
//   - missing search basics: a title, a description and one main heading (h1)
//   - banned marketing words (on pages in English), and offer dates that have already passed
// It sends a phone alert (ntfy) only about problems that are new since the last run; the first run
// sends one summary instead, and so does the first run after its settings or checks change.
// .github/workflows/daily.yml runs it with the settings in site-health.json.
// Read-only: GET and HEAD requests only, one at a time, with a pause before each. It follows redirects
// itself and never leaves the site or enters a part robots.txt closes. No dependencies.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describeError, markHandled, oneLine, readTopic, sendNtfy } from './check.mjs';

export const STATE_FILE = '.site-state/state.json';
export const AGENT = 'candai-watch';
const UA = `${AGENT}/1 (daily read-only check of CANDAI's own website)`;
const MAX_BYTES = 2_000_000; // of one page or sitemap; the rest is not read
const MAX_SITEMAPS = 20;
const MAX_HOPS = 5; // redirects followed for one address
const MAX_DELAY_MS = 10_000;
const MAX_TAG = 4_000; // a start tag longer than this is ignored
const DEFAULT_MAX_PAGES = 400;
const DEFAULT_MAX_LINKS = 600;
const MAX_OFFERS = 3; // old offer dates reported for one page

// Banned words and claims from CANDAI's marketing rules: the same patterns as the CANDAI OS
// marketing checker (scripts/marketing/check-content.mjs).
export const BANNED = [
  [/\bfirst\b/i, 'first'],
  [/\bonly\b/i, 'only'],
  [/\bunique\b/i, 'unique'],
  [/\bguarantee(s|d)?\b/i, 'guarantee'],
  [/\bquantum[\s-]?(proof|safe)\b/i, 'quantum-proof / quantum-safe'],
  [/\bpen(etration)?[\s-]?test(s|ing|er|ers)?\b/i, 'penetration testing'],
  [/\bcertifi(ed|cation|cations)\b/i, 'certified / certification'],
  [/\bAGI\b/i, 'AGI'],
  [/\b(100% secure|unhackable|hack[\s-]?proof|bullet[\s-]?proof|fully secure|completely secure|totally secure)\b/i, 'total security claim'],
];

const LABEL = {
  page: 'Page does not load',
  broken: 'Broken link',
  redirect: 'Sitemap address redirects',
  title: 'No page title',
  description: 'No description',
  h1: 'Needs one main heading (h1)',
  banned: 'Banned word',
  offer: 'Offer date has passed?',
};
const ORDER = Object.keys(LABEL);

/** A failure that means nothing useful was checked. siteDown = the uptime watch already reports it. */
export class CrawlError extends Error {
  constructor(message, { siteDown = false } = {}) {
    super(message);
    this.siteDown = siteDown;
  }
}

const NAMED = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', pound: '£', rsquo: '’', lsquo: '‘',
  ldquo: '“', rdquo: '”', ndash: '–', mdash: '—', hellip: '…', copy: '©',
};

export function decodeEntities(s) {
  return String(s).replace(/&(#x[0-9a-f]{1,8}|#\d{1,9}|[a-z]{1,32});/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isInteger(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : m;
    }
    return NAMED[e.toLowerCase()] ?? m;
  });
}

// The HTML helpers below take time in proportion to the page size, even on broken HTML
// (an unclosed comment, script or tag), so one bad page cannot stall the run.

/** Removes every <!-- ... -->. An unclosed one runs to the end, as in a browser. */
function stripComments(html) {
  let out = '';
  let pos = 0;
  for (;;) {
    const start = html.indexOf('<!--', pos);
    if (start < 0) return out + html.slice(pos);
    out += `${html.slice(pos, start)} `;
    const end = html.indexOf('-->', start + 4);
    if (end < 0) return out;
    pos = end + 3;
  }
}

/** Removes <name ...> ... </name> blocks for the given tag names. An unclosed one runs to the end. */
function stripBlocks(html, names) {
  const open = new RegExp(`<(${names.join('|')})\\b`, 'gi');
  let out = '';
  let pos = 0;
  for (;;) {
    open.lastIndex = pos;
    const m = open.exec(html);
    if (!m) return out + html.slice(pos);
    out += `${html.slice(pos, m.index)} `;
    const close = new RegExp(`</${m[1]}\\s*>`, 'gi');
    close.lastIndex = m.index + m[0].length;
    const c = close.exec(html);
    if (!c) return out;
    pos = c.index + c[0].length;
  }
}

const ATTR = /([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;

/** Attributes of every <name ...> start tag, as lower-case keys. */
export function tags(html, name) {
  const out = [];
  const open = new RegExp(`<${name}\\b`, 'gi');
  for (let m = open.exec(html); m; m = open.exec(html)) {
    const from = m.index + m[0].length;
    const end = html.indexOf('>', from);
    if (end < 0) break;
    open.lastIndex = end + 1;
    if (end - from > MAX_TAG) continue;
    const a = {};
    for (const am of html.slice(from, end).matchAll(ATTR)) a[am[1].toLowerCase()] = decodeEntities(am[2] ?? am[3] ?? am[4] ?? '');
    out.push(a);
  }
  return out;
}

/** The raw content of the first <name>...</name>, or null. */
function firstInner(html, name) {
  const m = new RegExp(`<${name}\\b`, 'i').exec(html);
  if (!m) return null;
  const end = html.indexOf('>', m.index + m[0].length);
  if (end < 0) return null;
  const close = new RegExp(`</${name}\\s*>`, 'gi');
  close.lastIndex = end + 1;
  const c = close.exec(html);
  return c ? html.slice(end + 1, c.index) : null;
}

/** Text with tags taken out. A "<" with no ">" after it stays as text. */
function dropTags(html) {
  let out = '';
  let pos = 0;
  for (;;) {
    const lt = html.indexOf('<', pos);
    const gt = lt < 0 ? -1 : html.indexOf('>', lt + 1);
    if (gt < 0) return out + html.slice(pos);
    out += `${html.slice(pos, lt)} `;
    pos = gt + 1;
  }
}

const squash = (s) => decodeEntities(s).replace(/\s+/g, ' ').trim();

/** The words a visitor reads: no tags, scripts, styles, drawings or comments. */
export function visibleText(html) {
  return squash(dropTags(stripBlocks(stripComments(html), ['script', 'style', 'noscript', 'template', 'svg'])));
}

function resolveAll(list, base) {
  const out = [];
  for (const raw of list) {
    const v = String(raw ?? '').trim();
    if (!v || /^(mailto:|tel:|javascript:|data:|#)/i.test(v)) continue;
    try {
      const u = new URL(v, base);
      u.hash = '';
      if (u.protocol === 'https:' || u.protocol === 'http:') out.push(u.href);
    } catch { /* not an address */ }
  }
  return out;
}

/** What one HTML page says about itself, and where it links. */
export function extract(html, pageUrl) {
  const clean = stripComments(html);
  const scripts = tags(clean, 'script').map((a) => a.src);
  const body = stripBlocks(clean, ['script', 'style', 'noscript', 'template']);
  let base = pageUrl;
  const baseHref = tags(body, 'base').find((a) => a.href)?.href;
  if (baseHref) {
    try {
      base = new URL(baseHref, pageUrl).href;
    } catch { /* keep the page address */ }
  }
  const title = firstInner(body, 'title');
  const meta = tags(body, 'meta').find((a) => (a.name ?? '').toLowerCase() === 'description');
  return {
    lang: (tags(clean, 'html')[0]?.lang ?? '').trim().toLowerCase(),
    title: title === null ? '' : squash(dropTags(title)),
    description: (meta?.content ?? '').replace(/\s+/g, ' ').trim(),
    h1Count: (body.match(/<h1\b/gi) ?? []).length,
    links: resolveAll(tags(body, 'a').map((a) => a.href), base),
    assets: resolveAll([
      ...tags(body, 'img').map((a) => a.src),
      ...tags(body, 'link').filter((a) => /\b(stylesheet|icon)\b/i.test(a.rel ?? '')).map((a) => a.href),
      ...scripts,
    ], base),
    text: squash(dropTags(stripBlocks(body, ['svg']))),
  };
}

// Excerpts go to the phone, so a web address in one is made unclickable ("https[:]//").
const around = (text, index, length, pad = 45) =>
  `…${text.slice(Math.max(0, index - pad), index + length + pad).trim()}…`.replace(/\b(https?|ftp):\/\//gi, '$1[:]//');

/** Banned words in public text: one hit per word, with a few words around it. */
export function bannedHits(text) {
  const hits = [];
  for (const [re, word] of BANNED) {
    const m = re.exec(text);
    if (m) hits.push({ word, excerpt: around(text, m.index, m[0].length) });
  }
  return hits;
}

const MON = '(Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)';
const DAY_MONTH_YEAR = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MON}\\.?,?\\s+(20\\d\\d)\\b`, 'gi');
const MONTH_DAY_YEAR = new RegExp(`\\b${MON}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(20\\d\\d)\\b`, 'gi');
const NUMERIC = /\b(\d{1,2})\/(\d{1,2})\/(20\d\d)\b/g;
// Words that say a date is the end of an offer. Kept strict, so a blog post's date is not flagged.
const OFFER_WORDS = /\b(offers?|until|till|ends?|ending|ended|deadline|expir(?:es|ed|y|ing)|closes?|closing|last chance|limited[\s-]time|valid (?:until|to|till)|book by|order by|sign up by)\b/i;
const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

function isoDate(y, m, d) {
  const dt = new Date(Date.UTC(y, m, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m && dt.getUTCDate() === d ? dt.toISOString().slice(0, 10) : null;
}

/** UK calendar date (YYYY-MM-DD) of a moment. */
export const ukDate = (when) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London' }).format(when);

/**
 * Dates before `today` (YYYY-MM-DD) that sit next to offer words ("ends", "until"...): a likely stale
 * offer. At most MAX_OFFERS a page, so a page full of dates cannot flood the results.
 */
export function staleOfferDates(text, today) {
  const found = new Map();
  const consider = (iso, m) => {
    if (!iso || iso >= today || found.has(iso) || found.size >= MAX_OFFERS) return;
    const window = text.slice(Math.max(0, m.index - 60), m.index + m[0].length + 60);
    if (OFFER_WORDS.test(window)) found.set(iso, { date: iso, excerpt: around(text, m.index, m[0].length) });
  };
  for (const m of text.matchAll(DAY_MONTH_YEAR)) consider(isoDate(+m[3], MONTHS.indexOf(m[2].slice(0, 3).toLowerCase()), +m[1]), m);
  for (const m of text.matchAll(MONTH_DAY_YEAR)) consider(isoDate(+m[3], MONTHS.indexOf(m[1].slice(0, 3).toLowerCase()), +m[2]), m);
  for (const m of text.matchAll(NUMERIC)) consider(isoDate(+m[3], +m[2] - 1, +m[1]), m);
  return [...found.values()];
}

/** The robots.txt rules for this checker: its own group if there is one, else the "*" group. */
export function parseRobots(text, agent = AGENT) {
  const groups = [];
  const sitemaps = [];
  let current = null;
  let lastWasAgent = false;
  for (const raw of String(text).split(/\r?\n|\r/)) {
    const line = raw.replace(/#.*$/, '').trim();
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const value = m[2].trim();
    if (key === 'sitemap') {
      if (value) sitemaps.push(value);
      continue;
    }
    if (key === 'user-agent') {
      if (!current || !lastWasAgent) groups.push((current = { agents: [], rules: [], delay: 0 }));
      if (value) current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) continue;
    if ((key === 'allow' || key === 'disallow') && value) current.rules.push({ allow: key === 'allow', path: value });
    if (key === 'crawl-delay' && Number.isFinite(Number(value))) current.delay = Number(value);
  }
  const own = groups.filter((g) => g.agents.includes(agent.toLowerCase()));
  const chosen = own.length ? own : groups.filter((g) => g.agents.includes('*'));
  return { rules: chosen.flatMap((g) => g.rules), crawlDelaySeconds: Math.max(0, ...chosen.map((g) => g.delay)), sitemaps };
}

/** Whether a robots.txt path pattern (with * and an optional $ at the end) matches. Linear time. */
export function robotsMatch(pattern, path) {
  const anchored = pattern.endsWith('$');
  const parts = (anchored ? pattern.slice(0, -1) : pattern).split('*');
  if (!path.startsWith(parts[0])) return false;
  let pos = parts[0].length;
  if (parts.length === 1) return !anchored || path.length === pos;
  for (let i = 1; i < parts.length - 1; i++) {
    const at = path.indexOf(parts[i], pos);
    if (at < 0) return false;
    pos = at + parts[i].length;
  }
  const last = parts[parts.length - 1];
  return anchored ? path.length - last.length >= pos && path.endsWith(last) : path.indexOf(last, pos) >= 0;
}

/** Whether robots rules allow a path (plus query). The longest matching rule wins; a tie allows. */
export function robotsAllows(rules, path) {
  let best = null;
  for (const r of rules) {
    if (!robotsMatch(r.path, path)) continue;
    if (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow)) best = r;
  }
  return !best || best.allow;
}

export function parseSitemap(xml) {
  const s = String(xml);
  const locs = [];
  for (let pos = 0; ;) {
    const a = s.indexOf('<loc>', pos);
    if (a < 0) break;
    const b = s.indexOf('</loc>', a + 5);
    if (b < 0) break;
    const v = decodeEntities(s.slice(a + 5, b).trim().replace(/^<!\[CDATA\[([\s\S]*)\]\]>$/, '$1').trim());
    if (v) locs.push(v);
    pos = b + 6;
  }
  return { index: /<sitemapindex\b/i.test(s), locs };
}

// Links that can change something on some websites (log out, add to basket...). Never requested.
const ACTION_PATH = /\/(wp-login\.php|log-?out|sign-?out)(\/|$)/i;
const ACTION_QUERY = /(^|[?&])(action|add-to-cart|add_to_cart|remove_item|delete|logout|_wpnonce|nonce)=/i;
export function looksLikeAction(url) {
  const u = new URL(url);
  return ACTION_PATH.test(u.pathname) || ACTION_QUERY.test(u.search);
}

/** Reads a body up to maxBytes, then stops downloading. */
async function readCapped(res, maxBytes) {
  if (!res.body?.getReader) {
    const text = await res.text();
    return { text: text.slice(0, maxBytes), truncated: text.length > maxBytes };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { text: text + decoder.decode(), truncated: false };
    if (bytes + value.byteLength > maxBytes) {
      text += decoder.decode(value.subarray(0, maxBytes - bytes));
      await reader.cancel().catch(() => {});
      return { text, truncated: true };
    }
    bytes += value.byteLength;
    text += decoder.decode(value, { stream: true });
  }
}

function timeoutReason(e, timeoutMs) {
  if (e?.name === 'TimeoutError' || e?.name === 'AbortError') return `no answer within ${Math.round(timeoutMs / 1000)} seconds`;
  return describeError(e);
}

/** Seconds a 429 or 503 asks us to wait (Retry-After), or 0. */
function retryAfterSeconds(value) {
  if (!value) return 0;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number(v);
  const when = Date.parse(v);
  return Number.isFinite(when) ? Math.max(0, Math.round((when - Date.now()) / 1000)) : 0;
}

/**
 * One request, without following redirects. Reads the body only for a 2xx answer to a GET, and only
 * for HTML, XML or text unless readAny is set, up to a size cap. Never throws.
 */
export async function request(url, { fetchImpl = fetch, method = 'GET', timeoutMs = 15_000, readAny = false } = {}) {
  try {
    const res = await fetchImpl(url, {
      method,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { 'user-agent': UA, accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8' },
    });
    const type = res.headers.get('content-type') ?? '';
    const location = res.status >= 300 && res.status < 400 ? res.headers.get('location') ?? '' : '';
    const retryAfter = retryAfterSeconds(res.headers.get('retry-after'));
    let body = '';
    let truncated = false;
    if (method === 'GET' && res.status >= 200 && res.status < 300 && (readAny || /html|xml|text\/plain/i.test(type))) {
      ({ text: body, truncated } = await readCapped(res, MAX_BYTES));
    } else {
      await res.body?.cancel?.();
    }
    return { status: res.status, type, body, truncated, location, retryAfter };
  } catch (e) {
    return { status: 0, type: '', body: '', error: timeoutReason(e, timeoutMs) };
  }
}

/** An address on the site as its path; anything else (another website, or http:// on an https site) in full. */
const shortUrl = (url, hosts, scheme = 'https:') => {
  try {
    const u = new URL(url);
    return hosts.includes(u.host) && u.protocol === scheme ? `${u.pathname}${u.search}` : url;
  } catch {
    return url;
  }
};
const norm = (url) => {
  try {
    return new URL(url).href;
  } catch {
    return url;
  }
};
const statusText = (r) => (r.status ? `HTTP ${r.status}` : r.error ?? 'no answer');
const failed = (r) => r.status === 0 || r.status >= 400;
const serverSide = (r) => !r.loop && (r.status === 0 || r.status >= 500);
const noClearAnswer = (r) => r.status === 429 || serverSide(r);

/**
 * Reads the sitemap, then checks every page it lists and every other address on the site that those
 * pages link to. Returns { pages, requests, problems, checked, unchecked, pagesIncomplete, short, notes }:
 *   problems   "kind|key" -> { kind, url, detail, transient }. transient = no answer or a server error,
 *              which may be a blip, so decide() waits for a second sighting before alerting.
 *   checked    addresses that gave a clear answer this run.
 *   unchecked  addresses known this run but not checked (page or link cap, robots.txt, asked to slow
 *              down, no clear answer, out of time). decide() keeps their old problems as they were.
 *   pagesIncomplete  some sitemap pages were not checked for a reason other than robots.txt, so a
 *              link that was not seen this time may still be there.
 *   short      why a large part was not checked for lack of time, or null.
 * Throws a CrawlError when robots.txt or the sitemap cannot be read, or when most pages fail, are
 * refused or are closed by robots.txt. Nothing is saved then.
 */
export async function crawl(config, { fetchImpl = fetch, sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = new Date(), clock = Date.now } = {}) {
  const start = new URL(config.start);
  const hosts = config.hosts ?? [start.host];
  // The site is its hosts with the start address's scheme, so an https site is never fetched in the clear.
  const scheme = start.protocol;
  const onSite = (url) => {
    try {
      const u = new URL(url);
      return u.protocol === scheme && hosts.includes(u.host);
    } catch {
      return false;
    }
  };
  const plainSite = (url) => {
    try {
      const u = new URL(url);
      return scheme === 'https:' && u.protocol === 'http:' && hosts.includes(u.host);
    } catch {
      return false;
    }
  };
  // On an https site, a link or sitemap entry written as http:// for the site itself is checked as https://.
  const upgraded = new Set();
  const upgrade = (url) => {
    try {
      const u = new URL(url);
      if (!plainSite(u.href)) return u.href;
      upgraded.add(u.href);
      u.protocol = 'https:';
      return u.href;
    } catch {
      return url;
    }
  };
  const timeoutMs = config.timeoutMs ?? 15_000;
  const maxPages = config.maxPages ?? DEFAULT_MAX_PAGES;
  const maxLinks = config.maxLinks ?? DEFAULT_MAX_LINKS;
  const deadline = clock() + (config.maxMinutes ?? 20) * 60_000;
  const notes = [];
  const problems = {};
  const add = (kind, url, key, detail, transient = false) => {
    problems[`${kind}|${key}`] = { kind, url, detail, transient };
  };
  const checked = new Set();
  const unchecked = new Set();
  const capped = []; // parts of the site left out by a cap in site-health.json, said once on the phone
  let requests = 0;
  let delayMs = config.delayMs ?? 500;
  const startDelayMs = delayMs;

  // One request at a time, with a pause before each. A HEAD the server refuses is confirmed with a
  // GET before anything counts as broken. No answer, 429 or 5xx is tried once more after a longer
  // pause (as long as Retry-After asks, up to a minute); a 429 also doubles the pause from then on.
  const send = async (url, method, readAny) => {
    if (requests++ > 0) await sleep(delayMs);
    return request(url, { fetchImpl, method, timeoutMs, readAny });
  };
  const polite = async (url, method, readAny) => {
    let m = method;
    let r = await send(url, m, readAny);
    if (m === 'HEAD' && r.status >= 400 && r.status !== 429) r = await send(url, (m = 'GET'), readAny);
    if (noClearAnswer(r) && clock() < deadline) {
      if (r.status === 429) delayMs = Math.min(Math.max(delayMs * 2, 1_000), MAX_DELAY_MS);
      const wait = Math.max(delayMs, 5_000, Math.min(r.retryAfter ?? 0, 60) * 1_000);
      await sleep(Math.min(wait, Math.max(0, deadline - clock())));
      r = await send(url, m, readAny);
    }
    return r;
  };

  // robots.txt, read once per host. A server error or no answer means "closed for now" (RFC 9309).
  const robotsByHost = new Map();
  const robotsFor = async (url) => {
    const u = new URL(url);
    if (!robotsByHost.has(u.host)) {
      const r = await follow(new URL('/robots.txt', u).href, 'GET', { obeyRobots: false, readAny: true });
      let entry = { rules: [], crawlDelaySeconds: 0, sitemaps: [] };
      if (noClearAnswer(r)) entry = { unreachable: statusText(r) };
      else if (r.status >= 200 && r.status < 300 && !r.offSite) entry = parseRobots(r.body);
      if (entry.crawlDelaySeconds) delayMs = Math.max(delayMs, Math.min(entry.crawlDelaySeconds, 10) * 1_000);
      robotsByHost.set(u.host, entry);
    }
    return robotsByHost.get(u.host);
  };
  /** true, false, or null when that host's robots.txt could not be read. */
  const allowed = async (url) => {
    const robots = await robotsFor(url);
    if (robots.unreachable) return null;
    const u = new URL(url);
    return robotsAllows(robots.rules, `${u.pathname}${u.search}`);
  };

  // Follows up to MAX_HOPS redirects, never to another website, into a part robots.txt closes, or to a
  // link that does something. Stops when the run's time is up (timeUp: the address was not checked).
  async function follow(url, method, { obeyRobots = true, readAny = false } = {}) {
    let current = url;
    for (let hop = 0; ; hop++) {
      if (hop > 0 && clock() > deadline) return { status: 0, error: 'time limit reached', timeUp: true, finalUrl: current };
      const r = await polite(current, method, readAny);
      if (!(r.status >= 300 && r.status < 400 && r.location)) return { ...r, finalUrl: current };
      let next;
      try {
        const u = new URL(r.location, current);
        u.hash = '';
        next = u.href;
      } catch {
        return { status: 0, error: 'redirects to an address that is not valid', loop: true, finalUrl: current };
      }
      if (hop + 1 > MAX_HOPS) return { status: 0, error: `more than ${MAX_HOPS} redirects`, loop: true, finalUrl: next };
      if (!onSite(next)) return { ...r, finalUrl: next, offSite: true };
      if (looksLikeAction(next)) return { ...r, finalUrl: next, blocked: true, why: 'action' };
      if (obeyRobots && (await allowed(next)) !== true) return { ...r, finalUrl: next, blocked: true, why: 'robots' };
      current = next;
    }
  }

  const startRobots = await robotsFor(start.href);
  if (startRobots.unreachable) throw new CrawlError(`Could not read robots.txt (${startRobots.unreachable}). Nothing was checked or saved.`);

  // 1. The page list, from the sitemap (or a sitemap index). Only addresses on the site itself.
  const queue = [...(config.sitemaps?.length ? config.sitemaps : startRobots.sitemaps.length ? startRobots.sitemaps : [new URL('/sitemap.xml', start).href])].map(upgrade);
  const sitemapsSeen = new Set();
  const listed = new Set();
  let offSite = 0;
  while (queue.length && sitemapsSeen.size < MAX_SITEMAPS) {
    if (clock() > deadline) throw new CrawlError('The run reached its time limit while reading the sitemaps. Nothing was checked or saved.');
    const url = norm(queue.shift());
    if (sitemapsSeen.has(url)) continue;
    if (!onSite(url)) {
      offSite++;
      continue;
    }
    sitemapsSeen.add(url);
    const r = await follow(url, 'GET', { obeyRobots: false, readAny: true });
    if (r.timeUp) throw new CrawlError('The run reached its time limit while reading the sitemaps. Nothing was checked or saved.');
    if (noClearAnswer(r)) throw new CrawlError(`Could not read the sitemap ${url} (${statusText(r)}). Nothing was checked or saved.`);
    checked.add(url);
    if (r.offSite) {
      add('page', url, url, `the sitemap redirects to another website: ${r.finalUrl}`);
      continue;
    }
    if (r.status !== 200 || !/<(urlset|sitemapindex)\b/i.test(r.body)) {
      add('page', url, url, r.status === 200 ? 'not a sitemap' : statusText(r));
      continue;
    }
    const { index, locs: raw } = parseSitemap(r.body);
    for (const loc of raw.map(upgrade)) {
      if (!onSite(loc)) offSite++;
      else if (index) queue.push(loc);
      else listed.add(norm(loc));
    }
  }
  if (queue.length) notes.push(`The sitemap index lists more than ${MAX_SITEMAPS} sitemaps; ${queue.length} were not read.`);
  if (offSite) notes.push(`${offSite} sitemap entries point to other websites; they were not checked.`);
  const pages = [...listed];
  if (!pages.length) throw new CrawlError('Found no pages in the sitemap. Nothing was checked or saved.');
  let pagesIncomplete = false;
  if (pages.length > maxPages) {
    notes.push(`The sitemap lists ${pages.length} pages; checked the first ${maxPages} (page cap).`);
    capped.push(`The sitemap lists ${pages.length} pages and the page cap (maxPages) is ${maxPages}`);
    for (const url of pages.slice(maxPages)) unchecked.add(url);
    pagesIncomplete = true;
  }
  const toCheck = pages.slice(0, maxPages);
  const inSitemap = new Set(toCheck);

  // robots.txt first, for every page: if it closes most of them, this check cannot do its job.
  const verdict = new Map();
  for (const url of toCheck) verdict.set(url, await allowed(url));
  const closed = toCheck.filter((url) => verdict.get(url) !== true).length;
  if (closed && closed / toCheck.length >= 0.5) {
    throw new CrawlError(`robots.txt closes ${closed} of ${toCheck.length} sitemap pages to this check (or could not be read), so it cannot do its job. Nothing was saved.`);
  }

  const linkedFrom = new Map(); // address on the site that is not in the sitemap -> pages linking to it
  const actions = new Set();
  const today = ukDate(now);
  let requested = 0;
  let downish = 0;
  let refused = 0;
  let rateLimited = 0;
  let skippedByRobots = closed;
  let outOfTime = 0;
  let linksRequested = 0;
  let external = 0;
  let truncated = 0;
  let otherLanguage = 0;

  // 2. Every page in the sitemap, starting at a different page each day, so a run that reaches its time
  // limit does not always miss the same pages.
  const offset = Math.floor(now.getTime() / 86_400_000) % toCheck.length;
  for (const url of [...toCheck.slice(offset), ...toCheck.slice(0, offset)]) {
    if (verdict.get(url) !== true) {
      unchecked.add(url);
      continue;
    }
    if (looksLikeAction(url)) {
      actions.add(url);
      unchecked.add(url);
      continue;
    }
    if (clock() > deadline) {
      outOfTime++;
      unchecked.add(url);
      pagesIncomplete = true;
      continue;
    }
    const r = await follow(url, 'GET');
    if (r.timeUp) {
      outOfTime++;
      unchecked.add(url);
      pagesIncomplete = true;
      continue;
    }
    requested++;
    if (r.status === 429) rateLimited++;
    else if (serverSide(r)) downish++;
    else if (r.status === 401 || r.status === 403) refused++;
    if (noClearAnswer(r)) {
      unchecked.add(url);
      pagesIncomplete = true;
      if (r.status !== 429) add('page', url, url, statusText(r), true);
      continue;
    }
    checked.add(url);
    if (r.offSite || r.blocked) {
      const why = r.offSite
        ? (plainSite(r.finalUrl) ? 'not a secure (https) address' : 'another website')
        : r.why === 'action' ? 'a link that does something, not followed' : 'closed by robots.txt';
      add('redirect', url, url, `goes to ${shortUrl(r.finalUrl, hosts, scheme)}, ${why}`);
      continue;
    }
    if (failed(r)) {
      add('page', url, url, statusText(r));
      continue;
    }
    if (r.finalUrl !== url) add('redirect', url, url, `goes to ${shortUrl(r.finalUrl, hosts, scheme)}`);
    if (!/html/i.test(r.type)) continue;
    if (r.truncated) truncated++;
    const page = extract(r.body, r.finalUrl);
    if (!page.title) add('title', url, url, '');
    if (!page.description) add('description', url, url, '');
    if (page.h1Count !== 1) add('h1', url, url, page.h1Count ? `has ${page.h1Count}` : 'has none');
    // The banned words are English words: in French, "unique" just means "single".
    if (isEnglish(page.lang)) {
      for (const hit of bannedHits(`${page.title} ${page.description} ${page.text}`)) add('banned', url, `${url}|${hit.word}`, `“${hit.word}”: ${hit.excerpt}`);
    } else otherLanguage++;
    for (const d of staleOfferDates(page.text, today)) add('offer', url, `${url}|${d.date}`, d.excerpt);
    for (const target of [...page.links, ...page.assets].map(upgrade)) {
      if (!onSite(target)) {
        external++;
        continue;
      }
      if (inSitemap.has(target)) continue;
      if (looksLikeAction(target)) {
        actions.add(target);
        continue;
      }
      if (!linkedFrom.has(target)) linkedFrom.set(target, []);
      const from = linkedFrom.get(target);
      if (!from.includes(url)) from.push(url);
    }
  }
  if (requested >= 5 && downish / requested >= 0.5) {
    throw new CrawlError(`${downish} of ${requested} pages gave no answer or a server error: the site, or a large part of it, looks down. Nothing was saved.`, { siteDown: true });
  }
  if (requested >= 5 && rateLimited / requested >= 0.5) {
    throw new CrawlError(`The site asked us to slow down (HTTP 429) on ${rateLimited} of ${requested} pages. Nothing was saved. Raise delayMs in site-health.json.`);
  }
  if (requested >= 5 && refused / requested >= 0.5) {
    throw new CrawlError(`The site refused ${refused} of ${requested} pages (HTTP 401 or 403). A firewall or bot rule may be blocking GitHub's machines. Nothing was saved.`);
  }

  // 3. Links, images, styles and scripts on the site that the sitemap does not list.
  const targets = [...linkedFrom.keys()];
  if (targets.length > maxLinks) {
    notes.push(`${targets.length} other addresses on the site are linked; checked the first ${maxLinks} (link cap).`);
    capped.push(`${targets.length} other addresses on the site are linked and the link cap (maxLinks) is ${maxLinks}`);
    for (const target of targets.slice(maxLinks)) unchecked.add(target);
  }
  for (const target of targets.slice(0, maxLinks)) {
    if ((await allowed(target)) !== true) {
      skippedByRobots++;
      unchecked.add(target);
      continue;
    }
    if (clock() > deadline) {
      outOfTime++;
      unchecked.add(target);
      continue;
    }
    const r = await follow(target, 'HEAD');
    if (r.timeUp) {
      outOfTime++;
      unchecked.add(target);
      continue;
    }
    linksRequested++;
    if (r.status === 429) rateLimited++;
    if (noClearAnswer(r)) {
      unchecked.add(target);
      if (r.status !== 429) add('broken', target, target, `${statusText(r)}, linked from ${shortUrl(linkedFrom.get(target)[0], hosts, scheme)}`, true);
      continue;
    }
    checked.add(target);
    if (r.offSite) external++;
    if (r.offSite || r.blocked || !failed(r)) continue;
    const from = linkedFrom.get(target);
    add('broken', target, target, `${statusText(r)}, linked from ${shortUrl(from[0], hosts, scheme)}${from.length > 1 ? ` and ${from.length - 1} more` : ''}`);
  }

  if (rateLimited) notes.push(`${rateLimited} addresses not checked: the site asked us to slow down (HTTP 429).`);
  if (delayMs > startDelayMs) notes.push(`The pause between requests went up to ${delayMs / 1000} seconds (robots.txt or HTTP 429).`);
  if (outOfTime) notes.push(`${outOfTime} addresses not checked: the run reached its time limit.`);
  if (upgraded.size) notes.push(`${upgraded.size} addresses on the site are written as http://; they were checked as https://.`);
  if (skippedByRobots) notes.push(`${skippedByRobots} addresses skipped because robots.txt asks for that, or could not be read.`);
  if (actions.size) notes.push(`${actions.size} links that can change something (log out, add to basket...) were not requested.`);
  if (truncated) notes.push(`${truncated} pages are bigger than ${MAX_BYTES / 1_000_000} MB; only the first ${MAX_BYTES / 1_000_000} MB of each was read.`);
  if (external) notes.push(`${external} links to other websites were not checked.`);
  if (otherLanguage) notes.push(`${otherLanguage} pages are not in English (their <html lang>), so the banned words, which are English, were not looked for there.`);
  // More than a quarter left unchecked for lack of time means the check is not doing its job.
  const asked = requested + linksRequested + outOfTime;
  const short = outOfTime && (requested === 0 || outOfTime / asked > 0.25)
    ? `${outOfTime} of ${asked} addresses were not checked: the run reached its ${config.maxMinutes ?? 20}-minute limit`
    : null;
  return {
    pages: requested, requests, problems, checked, unchecked, pagesIncomplete, complete: unchecked.size === 0, short,
    capped: capped.length ? capped.join('; ') : null, notes,
  };
}

/** A page counts as English when its <html lang> says so, or says nothing. */
export const isEnglish = (lang) => !lang || /^en(?:[-_]|$)/i.test(lang);

// Raise RULES whenever a change to the checks below would show problems that were there all along
// as new (a new check, a wider rule) or hide old ones. The next run then quietly starts afresh
// instead of alerting about everything at once.
export const RULES = 2;

/**
 * What the saved problems were measured against: the checks and the part of the site in scope.
 * The pause and the time limit are left out: they change how much one run gets through, and pages
 * a run misses keep their last result.
 */
export function scopeOf(config) {
  return JSON.stringify({
    rules: RULES,
    start: config.start,
    hosts: [...(config.hosts ?? [new URL(config.start).host])].map((h) => h.toLowerCase()).sort(),
    maxPages: config.maxPages ?? DEFAULT_MAX_PAGES,
    maxLinks: config.maxLinks ?? DEFAULT_MAX_LINKS,
  });
}

/**
 * Compares this run's problems with the saved ones. No saved copy = first run (baseline).
 * - A problem seen for the first time alerts, unless it may be a blip (no answer or a server
 *   error): that waits ("pending") and alerts only if it is still there on the next run.
 * - A saved problem that is gone counts as fixed, unless its address was not checked this time
 *   (or, for a broken link, some pages were not checked, so the link may still be there): then it
 *   is kept as it was, so it cannot "come back" as new on a later run.
 * - A run that left a large part unchecked for lack of time is reported once, when it starts; so is
 *   a cap in site-health.json that leaves part of the site out.
 * - If the scope changed (see scopeOf), this run is a new starting point: one summary, no "new" alerts.
 *   Possible blips still wait a run, as on the first run.
 */
export function decide(prev, result, now, { scope = null } = {}) {
  const had = prev?.problems ?? null;
  const rescope = Boolean(had) && (prev.scope ?? null) !== scope;
  const next = {};
  const fresh = [];
  for (const [key, p] of Object.entries(result.problems)) {
    const before = had?.[key];
    const entry = { kind: p.kind, url: p.url, detail: p.detail, since: before?.since ?? now };
    if (p.transient && !before) entry.pending = true;
    else if (had && !rescope && (!before || before.pending)) fresh.push(entry);
    next[key] = entry;
  }
  let fixed = 0;
  for (const [key, p] of Object.entries(had ?? {})) {
    if (next[key]) continue;
    const notLookedAt = result.unchecked.has(p.url) || (p.kind === 'broken' && result.pagesIncomplete && !result.checked.has(p.url));
    if (notLookedAt) next[key] = p;
    else if (!p.pending) fixed++;
  }
  const short = result.short ?? null;
  const capped = result.capped ?? null;
  return {
    state: { version: 1, checkedAt: now, scope, problems: next, short: Boolean(short), capped: Boolean(capped) },
    fresh, fixed, baseline: !had, rescope, short, shortNew: Boolean(short) && !prev?.short,
    capped, cappedNew: Boolean(capped) && !prev?.capped,
  };
}

const sortProblems = (list) => [...list].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind) || a.url.localeCompare(b.url));
// Page text can hold any character. oneLine() turns control characters into spaces, so nothing from
// a page can start a new line in the run log (where a line starting with "::" is a GitHub command).
const line = (p, hosts) => oneLine(`${LABEL[p.kind]}: ${shortUrl(p.url, hosts)}${p.detail ? ` (${p.detail})` : ''}`);

export function counts(problems) {
  const by = {};
  for (const p of problems) by[p.kind] = (by[p.kind] ?? 0) + 1;
  return ORDER.filter((k) => by[k]).map((k) => `${LABEL[k]}: ${by[k]}`).join('; ');
}

/**
 * At most three messages a run: a summary the first time (and after a change to the check), then only
 * new problems; a quiet note when the run starts reaching its time limit before checking most of the
 * site; and a quiet note when a cap in site-health.json starts leaving part of the site out.
 */
export function messages(decision, { pages, hosts }) {
  const out = [];
  if (decision.baseline || decision.rescope) {
    const all = Object.values(decision.state.problems).filter((p) => !p.pending);
    out.push({
      title: decision.baseline ? 'Website check: first full check done' : 'Website check: new starting point',
      body: (decision.baseline ? '' : 'The check itself changed, so this run is its new starting point. ') +
        `${pages} pages checked. ` + (all.length ? `Found now: ${counts(all)}.` : 'No problems found.') +
        ' From now on you only hear about new problems. The full list is in the run log.',
      priority: 'low', tags: 'mag',
    });
  } else if (decision.fresh.length) {
    const list = sortProblems(decision.fresh);
    const n = list.length;
    out.push({
      title: `Website check: ${n} new problem${n === 1 ? '' : 's'}`,
      body: list.slice(0, 5).map((p) => line(p, hosts)).join('\n') +
        (n > 5 ? `\n…and ${n - 5} more in the run log.` : '') +
        (decision.fixed ? `\n${decision.fixed} fixed since the last check.` : ''),
      priority: 'default', tags: 'warning',
    });
  }
  if (decision.shortNew) {
    out.push({
      title: 'Website check ran out of time',
      body: `${decision.short}. It starts at a different page each day, and pages it misses keep their last result. ` +
        'If this keeps happening, the site may be slow, or the limits in site-health.json need raising.',
      priority: 'low', tags: 'hourglass',
    });
  }
  if (decision.cappedNew) {
    out.push({
      title: 'Website check skips part of the site',
      body: `${decision.capped}, so the rest is never checked. To check everything, raise the cap in ` +
        'site-health.json by pull request. Sent once, not every day.',
      priority: 'low', tags: 'scissors',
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
  config = JSON.parse(readFileSync('site-health.json', 'utf8')),
  topic = process.env.NTFY_TOPIC ?? '',
  clickUrl = process.env.RUN_URL,
  stateFile = STATE_FILE,
  now = new Date(),
  fetchImpl = fetch,
  sleep,
  clock,
  log = console.log,
} = {}) {
  const hosts = config.hosts ?? [new URL(config.start).host];
  let result;
  try {
    result = await crawl(config, { fetchImpl, sleep, now, clock });
  } catch (e) {
    log(`::error::${oneLine(e.message)}`);
    // A daily check that cannot run would otherwise fail quietly every day. "Most pages fail" is said
    // too: the uptime watch only sees the home page, which a cache can keep up while the rest is down.
    const msg = e.siteDown
      ? {
        title: 'Website check: most pages not loading',
        body: `${oneLine(e.message)}\nIf the uptime watch also says DOWN, it is the same problem. If not, the home page works but most other pages do not.`,
        priority: 'default', tags: 'warning',
      }
      : {
        title: 'Website check could not run',
        body: `${oneLine(e.message)}\nIt runs again tomorrow. If this keeps happening, open the run log.`,
        priority: 'low', tags: 'warning',
      };
    const ntfyTopic = readTopic(topic, log);
    if (ntfyTopic) {
      try {
        await sendNtfy(ntfyTopic, msg, { fetchImpl, clickUrl, sleep });
        log(`Sent: ${msg.title}`);
      } catch (err) {
        log(`::error::Could not send an alert either (${oneLine(err.message)}).`);
      }
    }
    return 1;
  }
  const all = sortProblems(Object.values(result.problems));
  log(`Checked ${result.pages} pages with ${result.requests} requests. Problems now: ${all.length ? counts(all) : 'none'}.`);
  for (const p of all) log(`- ${line(p, hosts)}${p.transient ? ' [may be a blip: checked again next run]' : ''}`);
  for (const n of result.notes) log(`Note: ${n}`);

  const ntfyTopic = readTopic(topic, log);
  if (ntfyTopic === null) return 1;
  if (!ntfyTopic) return 0;
  const decision = decide(loadState(stateFile), result, now.toISOString(), { scope: scopeOf(config) });
  const msgs = messages(decision, { pages: result.pages, hosts });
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
  if (!msgs.length) log(`No new problems, nothing sent.${decision.fixed ? ` ${decision.fixed} fixed since the last check.` : ''}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await run();
  if (process.exitCode) markHandled('website');
}
