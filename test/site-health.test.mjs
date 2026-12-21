import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  RULES, bannedHits, crawl, decide, extract, isEnglish, looksLikeAction, messages, parseRobots, parseSitemap, robotsAllows,
  robotsMatch, run, scopeOf, staleOfferDates, ukDate, visibleText,
} from '../site-health.mjs';

const SITE = 'https://www.example.test';
const CONFIG = { start: `${SITE}/`, hosts: ['www.example.test', 'example.test'], delayMs: 500, timeoutMs: 1000, maxPages: 50, maxLinks: 50, maxMinutes: 20 };
const NOW = new Date('2027-01-05T08:00:00Z');
const T0 = '2027-01-05T08:00:00.000Z';
const T1 = '2027-01-06T08:00:00.000Z';
const T2 = '2027-01-07T08:00:00.000Z';

/** A Response-like reply. */
function reply(status, body = '', { type = 'text/html; charset=utf-8', location, retryAfter } = {}) {
  const headers = new Headers({ 'content-type': type });
  if (location) headers.set('location', location);
  if (retryAfter) headers.set('retry-after', retryAfter);
  return { status, headers, text: async () => body, body: null };
}
const redirect = (location, status = 301) => reply(status, '', { location });
const html = (title, { description = 'A plain description.', h1 = 1, body = '' } = {}) =>
  `<!doctype html><html><head><title>${title}</title>${description === null ? '' : `<meta name="description" content="${description}">`}</head>` +
  `<body>${'<h1>Heading</h1>'.repeat(h1)}${body}</body></html>`;
const urlset = (...paths) => `<?xml version="1.0"?><urlset>${paths.map((p) => `<url><loc>${SITE}${p}</loc></url>`).join('')}</urlset>`;
const text = (body) => reply(200, body, { type: 'text/plain' });
const xml = (body) => reply(200, body, { type: 'application/xml' });
const page = (...args) => reply(200, html(...args));

/** A fake website: "METHOD url" or url -> reply (or function). Unknown addresses answer 404. */
function fakeSite(routes) {
  const calls = [];
  const posts = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.startsWith('https://ntfy.sh/')) {
      posts.push({ url: u, title: init.headers.Title, body: init.body, priority: init.headers.Priority });
      return routes.ntfy ? routes.ntfy() : new Response('{}', { status: 200 });
    }
    const method = init.method ?? 'GET';
    calls.push(`${method} ${u}`);
    const r = routes[`${method} ${u}`] ?? routes[u];
    if (!r) return reply(404, 'Not found');
    return typeof r === 'function' ? r(init) : r;
  };
  return { fetchImpl, calls, posts };
}

function recorder() {
  const sleeps = [];
  return { sleeps, sleep: async (ms) => { sleeps.push(ms); } };
}

// A small site with one of each problem.
const ROUTES = {
  [`${SITE}/robots.txt`]: text(`User-agent: *\nDisallow: /private\nAllow: /private/open\nSitemap: ${SITE}/sitemap_index.xml\n`),
  [`${SITE}/sitemap_index.xml`]: xml(`<sitemapindex><sitemap><loc>${SITE}/pages.xml</loc></sitemap><sitemap><loc>${SITE}/posts.xml</loc></sitemap></sitemapindex>`),
  [`${SITE}/pages.xml`]: xml(urlset('/', '/about/', '/old/', '/moved/', '/private/secret/')),
  [`${SITE}/posts.xml`]: xml(urlset('/blog/offer/')),
  [`${SITE}/`]: page('Home', { body: '<a href="/about/">About</a> <a href="/missing">Missing</a> <a href="https://other.example/x">Other</a> <img src="/img/logo.png"> <a href="mailto:hello@example.test">Mail</a> <a href="#top">Top</a>' }),
  [`${SITE}/about/`]: page('About', { description: null, h1: 2, body: '<a href="/missing#part">Again</a> <a href="/head-refused">Old server</a>' }),
  [`${SITE}/old/`]: reply(404, 'Not found'),
  [`${SITE}/moved/`]: redirect('/new/'),
  [`${SITE}/new/`]: page('New'),
  [`${SITE}/blog/offer/`]: page('Offer', { h1: 0, body: '<h2>Offer</h2><p>Our only offer ends 4 January 2027. Book now for £250.</p>' }),
  [`HEAD ${SITE}/img/logo.png`]: reply(200, '', { type: 'image/png' }),
  [`HEAD ${SITE}/head-refused`]: reply(405, ''),
  [`GET ${SITE}/head-refused`]: page('Still here'),
};

describe('robots.txt', () => {
  it('uses the "*" group, or the checker\'s own group when there is one', () => {
    const txt = 'User-agent: *\nDisallow: /a\n\nUser-agent: candai-watch\nDisallow: /b\nCrawl-delay: 3\nSitemap: https://x.test/s.xml';
    const own = parseRobots(txt);
    assert.deepEqual(own.rules, [{ allow: false, path: '/b' }]);
    assert.equal(own.crawlDelaySeconds, 3);
    assert.deepEqual(own.sitemaps, ['https://x.test/s.xml']);
    assert.deepEqual(parseRobots('User-agent: Googlebot\nDisallow: /\n\nUser-agent: *\nDisallow: /tmp # comment\n').rules, [{ allow: false, path: '/tmp' }]);
  });
  it('the longest matching rule wins, a tie allows, and * and $ work', () => {
    const rules = parseRobots('User-agent: *\nDisallow: /private\nAllow: /private/open\nDisallow: /*.pdf$\nDisallow: /x\nAllow: /x').rules;
    assert.equal(robotsAllows(rules, '/private/secret'), false);
    assert.equal(robotsAllows(rules, '/private/open/page'), true);
    assert.equal(robotsAllows(rules, '/files/a.pdf'), false);
    assert.equal(robotsAllows(rules, '/files/a.pdf?download=1'), true);
    assert.equal(robotsAllows(rules, '/x/y'), true);
    assert.equal(robotsAllows(rules, '/public'), true);
    assert.equal(robotsAllows([], '/anything'), true);
  });
});

describe('reading pages', () => {
  it('reads a sitemap and a sitemap index, with CDATA and entities', () => {
    assert.deepEqual(parseSitemap('<urlset><url><loc> https://x.test/a?b=1&amp;c=2 </loc></url><url><loc><![CDATA[https://x.test/b]]></loc></url></urlset>'),
      { index: false, locs: ['https://x.test/a?b=1&c=2', 'https://x.test/b'] });
    assert.equal(parseSitemap('<sitemapindex><sitemap><loc>https://x.test/s1.xml</loc></sitemap></sitemapindex>').index, true);
  });
  it('finds the title, description, main headings, links and files, ignoring scripts and comments', () => {
    const p = extract(`<html><head><title>Fix &amp; Grow</title><meta content="About us" name="Description">
      <link rel="stylesheet" href="/s.css"><link rel="preload" href="/f.woff2"><script src="/app.js"></script>
      <script>var t = "<h1>not a heading</h1> only";</script></head><body><!-- <h1>old</h1> <a href="/gone">x</a> -->
      <h1>Welcome</h1><a href="/about#team">About</a><a href="tel:0123">Call</a><a href="javascript:void(0)">x</a>
      <img src="img/a.png" alt=""><p>Plain &pound;250 text</p></body></html>`, 'https://x.test/dir/page');
    assert.equal(p.title, 'Fix & Grow');
    assert.equal(p.description, 'About us');
    assert.equal(p.h1Count, 1);
    assert.deepEqual(p.links, ['https://x.test/about']);
    assert.deepEqual(p.assets, ['https://x.test/dir/img/a.png', 'https://x.test/s.css', 'https://x.test/app.js']);
    assert.match(p.text, /Plain £250 text/);
    assert.doesNotMatch(p.text, /only|not a heading|old/);
  });
  it('nothing from a page can start a new line in the log or the alert', async () => {
    const web = fakeSite({
      [`${SITE}/robots.txt`]: text('User-agent: *\nDisallow:'),
      [`${SITE}/sitemap.xml`]: xml(urlset('/')),
      [`${SITE}/`]: page('Home', { description: 'Only&#10;::error::fake&#13;x', body: '<p>first&#10;::warning::fake</p>' }),
    });
    const lines = [];
    await run({ config: CONFIG, topic: '', stateFile: join(mkdtempSync(join(tmpdir(), 'site-')), 's.json'), now: NOW, fetchImpl: web.fetchImpl, sleep: async () => {}, log: (l) => lines.push(l) });
    const out = lines.join('\n');
    assert.match(out, /Banned word: \/ \(“first”/);
    for (const l of out.split('\n')) assert.doesNotMatch(l, /^::(error|warning)::fake/);
  });
  it('a start tag longer than 4,000 characters is skipped, so reading a page stays fast', () => {
    const p = extract(`<a href="/huge" data-x="${'x'.repeat(5_000)}">Huge</a> <a href="/small">Small</a>`, 'https://x.test/');
    assert.deepEqual(p.links, ['https://x.test/small']);
  });
  it('text that would be a GitHub command, or hide itself, never reaches the log as such', async () => {
    const web = fakeSite({
      [`${SITE}/robots.txt`]: text('User-agent: *\nDisallow:'),
      [`${SITE}/sitemap.xml`]: xml(urlset('/')),
      [`${SITE}/`]: page('Home', { body: '<p>Our only ##[set-env name=X]y offer, \u202Ereversed\u200B text ##\u200B[error]z</p>' }),
    });
    const lines = [];
    await run({ config: CONFIG, topic: '', stateFile: join(mkdtempSync(join(tmpdir(), 'site-')), 's.json'), now: NOW, fetchImpl: web.fetchImpl, sleep: async () => {}, log: (l) => lines.push(l) });
    const out = lines.join('\n');
    assert.match(out, /Banned word: \/ \(“only”/);
    assert.doesNotMatch(out, /##\[|[\u202E\u200B]/);
  });
  it('excerpts sent to the phone have no clickable web addresses', () => {
    const [hit] = bannedHits('Visit https://evil.example/login for the only deal');
    assert.match(hit.excerpt, /https\[:\]\/\/evil\.example\/login/);
  });
  it('a page full of old dates gives at most 3 offer problems', () => {
    const text = Array.from({ length: 50 }, (_, i) => `Offer ends ${1 + (i % 28)} March 2026.`).join(' ');
    assert.equal(staleOfferDates(text, '2027-01-05').length, 3);
  });
  it('follows <base href> for relative links', () => {
    assert.deepEqual(extract('<base href="https://x.test/en/"><a href="contact">C</a>', 'https://x.test/page').links, ['https://x.test/en/contact']);
  });
});

describe('content rules', () => {
  it('finds banned words and claims as whole words, with the words around them', () => {
    const hits = bannedHits('We are the only firm with a quantum-safe, guaranteed plan. Commonly firstly.');
    assert.deepEqual(hits.map((h) => h.word), ['only', 'guarantee', 'quantum-proof / quantum-safe']);
    assert.match(hits[0].excerpt, /the only firm/);
    assert.deepEqual(bannedHits('Commonly, firstly, uniquely: none of these count.'), []);
    assert.deepEqual(bannedHits('Our post-quantum plan is fully secure.').map((h) => h.word), ['total security claim']);
  });
  it('flags offer text after its end date, and not before or on the day', () => {
    const t = 'Book now: this offer ends 4 January 2027.';
    assert.deepEqual(staleOfferDates(t, '2027-01-05').map((d) => d.date), ['2027-01-04']);
    assert.deepEqual(staleOfferDates(t, '2027-01-04'), []);
    assert.deepEqual(staleOfferDates('Valid until January 31st, 2027 only.', '2027-02-01').map((d) => d.date), ['2027-01-31']);
    assert.deepEqual(staleOfferDates('Offer closes 31/01/2027.', '2027-02-01').map((d) => d.date), ['2027-01-31']);
  });
  it('ignores dates that are not next to offer words, and dates that do not exist', () => {
    assert.deepEqual(staleOfferDates('Posted 3 March 2025 by the team. Prices from £99.', '2027-01-05'), []);
    assert.deepEqual(staleOfferDates('Offer ends 31 February 2026.', '2027-01-05'), []);
  });
  it('uses the UK date', () => {
    assert.equal(ukDate(new Date('2026-06-30T23:30:00Z')), '2026-07-01');
    assert.equal(ukDate(new Date('2026-12-31T23:30:00Z')), '2026-12-31');
  });
});

describe('crawl', () => {
  it('finds each kind of problem, stays on the site and within robots.txt, and pauses before every request', async () => {
    const web = fakeSite(ROUTES);
    const rec = recorder();
    const r = await crawl(CONFIG, { fetchImpl: web.fetchImpl, sleep: rec.sleep, now: NOW });
    assert.deepEqual(Object.keys(r.problems).sort(), [
      `banned|${SITE}/blog/offer/|only`,
      `broken|${SITE}/missing`,
      `description|${SITE}/about/`,
      `h1|${SITE}/about/`,
      `h1|${SITE}/blog/offer/`,
      `offer|${SITE}/blog/offer/|2027-01-04`,
      `page|${SITE}/old/`,
      `redirect|${SITE}/moved/`,
    ]);
    assert.equal(r.problems[`broken|${SITE}/missing`].detail, 'HTTP 404, linked from / and 1 more');
    assert.equal(r.problems[`redirect|${SITE}/moved/`].detail, 'goes to /new/');
    assert.equal(r.problems[`h1|${SITE}/about/`].detail, 'has 2');
    assert.equal(r.problems[`h1|${SITE}/blog/offer/`].detail, 'has none');
    assert.equal(r.problems[`page|${SITE}/old/`].transient, false);
    assert.ok(!web.calls.some((c) => c.includes('/private/')), 'robots.txt says no');
    assert.ok(!web.calls.some((c) => c.includes('other.example')), 'other websites are not checked');
    assert.ok(web.calls.includes(`HEAD ${SITE}/img/logo.png`));
    assert.ok(web.calls.includes(`GET ${SITE}/head-refused`), 'a refused HEAD is confirmed with a GET');
    assert.equal(r.pages, 5);
    assert.equal(r.pagesIncomplete, false, 'a page closed by robots.txt does not make the run incomplete');
    assert.ok(r.unchecked.has(`${SITE}/private/secret/`));
    assert.equal(rec.sleeps.length, r.requests - 1);
    assert.ok(rec.sleeps.every((ms) => ms >= 500));
    assert.ok(r.notes.some((n) => /robots\.txt/.test(n)));
  });

  it('follows the Crawl-delay in robots.txt', async () => {
    const web = fakeSite({ ...ROUTES, [`${SITE}/robots.txt`]: text(`User-agent: *\nCrawl-delay: 2\nSitemap: ${SITE}/posts.xml`) });
    const rec = recorder();
    await crawl(CONFIG, { fetchImpl: web.fetchImpl, sleep: rec.sleep, now: NOW });
    assert.ok(rec.sleeps.length > 0 && rec.sleeps.every((ms) => ms >= 2000));
  });

  it('stops at its page cap', async () => {
    const web = fakeSite(ROUTES);
    const r = await crawl({ ...CONFIG, maxPages: 2 }, { fetchImpl: web.fetchImpl, sleep: recorder().sleep, now: NOW });
    assert.equal(r.pages, 2);
    assert.equal(web.calls.filter((c) => /\/(old|moved|blog)\//.test(c)).length, 0);
    assert.ok(r.notes.some((n) => /checked the first 2 \(page cap\)/.test(n)));
  });

  // Six plain pages. Every page request takes 61 seconds; robots.txt and the sitemap take none.
  const slowSite = () => {
    const paths = ['/p1/', '/p2/', '/p3/', '/p4/', '/p5/', '/p6/'];
    const web = fakeSite({
      [`${SITE}/robots.txt`]: text('User-agent: *\nDisallow:'),
      [`${SITE}/sitemap.xml`]: xml(urlset(...paths)),
      ...Object.fromEntries(paths.map((p) => [`${SITE}${p}`, page(p)])),
    });
    let t = 0;
    const fetchImpl = async (url, init) => {
      if (!/robots\.txt|\.xml$/.test(String(url))) t += 61_000;
      return web.fetchImpl(url, init);
    };
    return { web, fetchImpl, clock: () => t };
  };

  it('stops checking when it runs out of time, and says how much was left', async () => {
    const s = slowSite();
    const r = await crawl({ ...CONFIG, maxMinutes: 2 }, { fetchImpl: s.fetchImpl, sleep: recorder().sleep, now: NOW, clock: s.clock });
    assert.equal(r.pages, 2);
    assert.equal(r.complete, false);
    assert.ok(r.notes.some((n) => /time limit/.test(n)));
    assert.equal(r.short, '4 of 6 addresses were not checked: the run reached its 2-minute limit');
  });

  it('starts at a different page each day, so the same pages are not always missed', async () => {
    const day1 = slowSite();
    await crawl({ ...CONFIG, maxMinutes: 1 }, { fetchImpl: day1.fetchImpl, sleep: recorder().sleep, now: NOW, clock: day1.clock });
    const day2 = slowSite();
    await crawl({ ...CONFIG, maxMinutes: 1 }, { fetchImpl: day2.fetchImpl, sleep: recorder().sleep, now: new Date(T1), clock: day2.clock });
    const firstPage = (web) => web.calls.find((c) => /\/p\d\/$/.test(c));
    assert.notEqual(firstPage(day1.web), firstPage(day2.web));
  });

  it('the time limit also covers the sitemaps and redirects', async () => {
    let t = 0;
    const web = fakeSite({ ...ROUTES, [`${SITE}/pages.xml`]: () => { t += 5 * 60_000; return xml(urlset('/')); } });
    await assert.rejects(
      crawl({ ...CONFIG, maxMinutes: 2 }, { fetchImpl: web.fetchImpl, sleep: recorder().sleep, now: NOW, clock: () => t }),
      /time limit while reading the sitemaps/,
    );
    let v = 0;
    const movedSitemap = fakeSite({
      [`${SITE}/robots.txt`]: text(`User-agent: *\nDisallow:\nSitemap: ${SITE}/old-sitemap.xml`),
      [`${SITE}/old-sitemap.xml`]: () => { v += 3 * 60_000; return redirect('/sitemap.xml'); },
      [`${SITE}/sitemap.xml`]: xml(urlset('/')),
    });
    await assert.rejects(
      crawl({ ...CONFIG, maxMinutes: 2 }, { fetchImpl: movedSitemap.fetchImpl, sleep: recorder().sleep, now: NOW, clock: () => v }),
      /time limit while reading the sitemaps/,
    );
    let w = 0;
    const slowLink = fakeSite({
      [`${SITE}/robots.txt`]: text('User-agent: *\nDisallow:'),
      [`${SITE}/sitemap.xml`]: xml(urlset('/')),
      [`${SITE}/`]: page('Home', { body: '<a href="/old-link">Old</a>' }),
      [`HEAD ${SITE}/old-link`]: () => { w += 3 * 60_000; return redirect('/new-link'); },
    });
    const links = await crawl({ ...CONFIG, maxMinutes: 2 }, { fetchImpl: slowLink.fetchImpl, sleep: recorder().sleep, now: NOW, clock: () => w });
    assert.equal(links.problems[`broken|${SITE}/old-link`], undefined, 'a link the time limit stopped is not broken');
    assert.ok(links.unchecked.has(`${SITE}/old-link`));
    let u = 0;
    const hops = Object.fromEntries([0, 1, 2].map((i) => [`${SITE}/hop${i}`, () => { u += 2 * 60_000; return redirect(`/hop${i + 1}`); }]));
    const slow = fakeSite({
      [`${SITE}/robots.txt`]: text('User-agent: *\nDisallow:'),
      [`${SITE}/sitemap.xml`]: xml(urlset('/hop0')),
      ...hops,
    });
    const r = await crawl({ ...CONFIG, maxMinutes: 3 }, { fetchImpl: slow.fetchImpl, sleep: recorder().sleep, now: NOW, clock: () => u });
    assert.equal(slow.calls.filter((c) => c.includes('/hop')).length, 2, 'stopped following once the time was up');
    assert.equal(r.problems[`page|${SITE}/hop0`], undefined, 'not checked is not a problem');
    assert.ok(r.unchecked.has(`${SITE}/hop0`));
  });

  it('a page that keeps saying "slow down" is skipped, not reported', async () => {
    const web = fakeSite({ ...ROUTES, [`${SITE}/old/`]: reply(429, '') });
    const r = await crawl(CONFIG, { fetchImpl: web.fetchImpl, sleep: recorder().sleep, now: NOW });
    assert.equal(r.problems[`page|${SITE}/old/`], undefined);
    assert.equal(r.complete, false);
    assert.equal(r.checked.has(`${SITE}/old/`), false);
    assert.ok(r.notes.some((n) => /HTTP 429/.test(n)));
  });

  it('if most pages say "slow down", the check stops and says why', async () => {
    const busy = reply(429, '', { retryAfter: '1' });
    const web = fakeSite({ ...ROUTES, [`${SITE}/`]: busy, [`${SITE}/about/`]: busy, [`${SITE}/old/`]: busy });
    await assert.rejects(crawl(CONFIG, { fetchImpl: web.fetchImpl, sleep: recorder().sleep, now: NOW }), /asked us to slow down \(HTTP 429\) on 3 of 5 pages/);
  });

  it('a server error is tried again, then reported as maybe a blip', async () => {
    let n = 0;
    const web = fakeSite({ ...ROUTES, [`${SITE}/old/`]: () => (n++, reply(503, '')) });
    const rec = recorder();
    const r = await crawl(CONFIG, { fetchImpl: web.fetchImpl, sleep: rec.sleep, now: NOW });
    assert.equal(n, 2);
    assert.ok(rec.sleeps.some((ms) => ms >= 5000), 'waits longer before the second try');
    assert.deepEqual(r.problems[`page|${SITE}/old/`], { kind: 'page', url: `${SITE}/old/`, detail: 'HTTP 503', transient: true });
    assert.equal(r.complete, false);
  });

  it('never waits or tries again past the time limit', async () => {
    const oneSlowPage = (seconds, extra = {}) => {
      let t = 0;
      let n = 0;
      const web = fakeSite({
        [`${SITE}/robots.txt`]: text('User-agent: *\nDisallow:'),
        [`${SITE}/sitemap.xml`]: xml(urlset('/a/')),
        [`${SITE}/a/`]: () => { t += seconds * 1000; n++; return reply(503, '', { retryAfter: '60' }); },
        ...extra,
      });
      return { web, clock: () => t, tries: () => n };
    };
    const late = oneSlowPage(61);
    await crawl({ ...CONFIG, maxMinutes: 1 }, { fetchImpl: late.web.fetchImpl, sleep: recorder().sleep, now: NOW, clock: late.clock });
    assert.equal(late.tries(), 1, 'no second try once the time is up');
    const close = oneSlowPage(50);
    const rec = recorder();
    await crawl({ ...CONFIG, maxMinutes: 1 }, { fetchImpl: close.web.fetchImpl, sleep: rec.sleep, now: NOW, clock: close.clock });
    assert.equal(close.tries(), 2);
    assert.ok(rec.sleeps.includes(10_000), `waits only the 10 seconds left, not 60: ${rec.sleeps.join(', ')}`);
    assert.ok(!rec.sleeps.some((ms) => ms > 10_000));
  });

  it('throws, so nothing is saved, when the site looks down', async () => {
    const down = Object.fromEntries(['/a/', '/b/', '/c/', '/d/', '/e/', '/f/'].map((p) => [`${SITE}${p}`, reply(503, '')]));
    const web = fakeSite({
      [`${SITE}/robots.txt`]: text('User-agent: *\nDisallow:'),
      [`${SITE}/sitemap.xml`]: xml(urlset('/a/', '/b/', '/c/', '/d/', '/e/', '/f/')),
      ...down,
    });
    await assert.rejects(crawl(CONFIG, { fetchImpl: web.fetchImpl, sleep: recorder().sleep, now: NOW }), /the site, or a large part of it, looks down/);
  });

  it('throws when robots.txt or the sitemap cannot be read', async () => {
    const noRobots = fakeSite({ [`${SITE}/robots.txt`]: reply(503, '') });
    await assert.rejects(crawl(CONFIG, { fetchImpl: noRobots.fetchImpl, sleep: recorder().sleep, now: NOW }), /Could not read robots\.txt \(HTTP 503\)/);
    const noSitemap = fakeSite({ [`${SITE}/robots.txt`]: reply(404, '') });
    await assert.rejects(crawl(CONFIG, { fetchImpl: noSitemap.fetchImpl, sleep: recorder().sleep, now: NOW }), /Found no pages/);
    assert.ok(noSitemap.calls.includes(`GET ${SITE}/sitemap.xml`), 'falls back to /sitemap.xml');
  });

  it('never reads a sitemap or page on another website', async () => {
    const web = fakeSite({
      [`${SITE}/robots.txt`]: text('Sitemap: https://evil.example/sitemap.xml\nSitemap: https://www.example.test/s.xml'),
      [`${SITE}/s.xml`]: xml(`<urlset><url><loc>https://evil.example/x</loc></url><url><loc>${SITE}/</loc></url></urlset>`),
      [`${SITE}/`]: page('Home'),
    });
    const r = await crawl(CONFIG, { fetchImpl: web.fetchImpl, sleep: recorder().sleep, now: NOW });
    assert.ok(!web.calls.some((c) => c.includes('evil.example')));
    assert.equal(r.pages, 1);
    assert.ok(r.notes.some((n) => /2 sitemap entries point to other websites/.test(n)));
  });
});

describe('staying on the site, politely', () => {
  const base = (extra) => ({
    [`${SITE}/robots.txt`]: text(`User-agent: *\nDisallow: /private\nSitemap: ${SITE}/s.xml`),
    [`${SITE}/s.xml`]: xml(urlset('/', '/two/')),
    [`${SITE}/two/`]: page('Two'),
    ...extra,
  });

  it('never follows a redirect to another website or into a part robots.txt closes', async () => {
    const web = fakeSite(base({
      [`${SITE}/`]: page('Home', { body: '<a href="/out">Out</a> <a href="/in">In</a>' }),
      [`${SITE}/two/`]: redirect('https://elsewhere.example/landing'),
      [`HEAD ${SITE}/out`]: redirect('https://elsewhere.example/x', 302),
      [`HEAD ${SITE}/in`]: redirect('/private/area'),
    }));
    const r = await crawl(CONFIG, { fetchImpl: web.fetchImpl, sleep: recorder().sleep, now: NOW });
    assert.ok(!web.calls.some((c) => c.includes('elsewhere.example')), web.calls.join('\n'));
    assert.ok(!web.calls.some((c) => c.includes('/private/')), web.calls.join('\n'));
    assert.equal(r.problems[`redirect|${SITE}/two/`].detail, 'goes to https://elsewhere.example/landing, another website');
    assert.equal(r.problems[`broken|${SITE}/out`], undefined);
    assert.equal(r.problems[`broken|${SITE}/in`], undefined);
  });

  it('never fetches the site in the clear: http links to it are checked as https', async () => {
    const web = fakeSite(base({
      [`${SITE}/`]: page('Home', { body: '<a href="http://www.example.test/two/">Two</a> <img src="http://www.example.test/i.png">' }),
      [`HEAD ${SITE}/i.png`]: reply(200, '', { type: 'image/png' }),
      [`${SITE}/two/`]: redirect('http://www.example.test/plain/'),
    }));
    const r = await crawl(CONFIG, { fetchImpl: web.fetchImpl, sleep: recorder().sleep, now: NOW });
    assert.deepEqual(web.calls.filter((c) => c.includes('http://')), []);
    assert.ok(web.calls.includes(`HEAD ${SITE}/i.png`));
    assert.equal(r.problems[`redirect|${SITE}/two/`].detail, 'goes to http://www.example.test/plain/, not a secure (https) address');
    assert.ok(r.notes.some((n) => /2 addresses on the site are written as http:\/\/; they were checked as https:\/\//.test(n)), r.notes.join('\n'));
  });

  it('never opens a link that does something, even from the sitemap or a redirect', async () => {
    const web = fakeSite({
      [`${SITE}/robots.txt`]: text('User-agent: *\nDisallow:'),
      [`${SITE}/sitemap.xml`]: xml(urlset('/', '/two/', '/wp-login.php?action=logout')),
      [`${SITE}/`]: page('Home'),
      [`${SITE}/two/`]: redirect('/account/logout/'),
    });
    const r = await crawl(CONFIG, { fetchImpl: web.fetchImpl, sleep: recorder().sleep, now: NOW });
    assert.deepEqual(web.calls.filter((c) => /logout/.test(c)), []);
    assert.equal(r.problems[`redirect|${SITE}/two/`].detail, 'goes to /account/logout/, a link that does something, not followed');
  });

  it('stops after five redirects', async () => {
    const hops = Object.fromEntries([0, 1, 2, 3, 4, 5, 6].map((i) => [`${SITE}/loop${i}`, redirect(`/loop${i + 1}`)]));
    const web = fakeSite(base({ [`${SITE}/`]: redirect('/loop0'), ...hops }));
    const r = await crawl(CONFIG, { fetchImpl: web.fetchImpl, sleep: recorder().sleep, now: NOW });
    assert.equal(r.problems[`page|${SITE}/`].detail, 'more than 5 redirects');
    assert.equal(r.problems[`page|${SITE}/`].transient, false);
    assert.equal(web.calls.filter((c) => c.includes('/loop')).length, 5);
  });

  it('never requests links that can change something, or other ports', async () => {
    const web = fakeSite(base({
      [`${SITE}/`]: page('Home', { body: '<a href="/wp-login.php?action=logout">Log out</a> <a href="/shop/?add-to-cart=12">Buy</a> <a href="/account/logout/">Bye</a> <a href="https://www.example.test:8443/admin">Admin</a>' }),
    }));
    const r = await crawl(CONFIG, { fetchImpl: web.fetchImpl, sleep: recorder().sleep, now: NOW });
    assert.deepEqual(web.calls.filter((c) => /logout|add-to-cart|8443/.test(c)), []);
    assert.ok(r.notes.some((n) => /3 links that can change something/.test(n)));
    assert.equal(looksLikeAction(`${SITE}/blog/logged-out-users/`), false);
  });

  it("reads each host's own robots.txt", async () => {
    const web = fakeSite(base({
      [`${SITE}/`]: page('Home', { body: '<a href="https://example.test/closed/page">Apex</a> <a href="https://example.test/open">Open</a>' }),
      'https://example.test/robots.txt': text('User-agent: *\nDisallow: /closed'),
      'HEAD https://example.test/open': reply(200, '', { type: 'text/html' }),
    }));
    const r = await crawl(CONFIG, { fetchImpl: web.fetchImpl, sleep: recorder().sleep, now: NOW });
    assert.ok(web.calls.includes('GET https://example.test/robots.txt'));
    assert.ok(!web.calls.some((c) => c.includes('example.test/closed')));
    assert.ok(web.calls.includes('HEAD https://example.test/open'));
    assert.ok(r.unchecked.has('https://example.test/closed/page'));
  });

  it('after "slow down" (429) it waits as asked, then keeps a longer pause', async () => {
    let n = 0;
    const web = fakeSite(base({ [`${SITE}/`]: () => (n++ === 0 ? reply(429, '', { retryAfter: '30' }) : page('Home')) }));
    const rec = recorder();
    await crawl(CONFIG, { fetchImpl: web.fetchImpl, sleep: rec.sleep, now: NOW });
    assert.ok(rec.sleeps.includes(30_000), `waits ${rec.sleeps.join(', ')}`);
    const after = rec.sleeps.slice(rec.sleeps.indexOf(30_000) + 1);
    assert.ok(after.length > 0 && after.every((ms) => ms >= 1000), 'the pause stays longer afterwards');
  });

  it('stops, saving nothing, when most pages are refused or closed by robots.txt', async () => {
    const paths = ['/a/', '/b/', '/c/', '/d/', '/e/'];
    const refused = fakeSite({
      [`${SITE}/robots.txt`]: text('User-agent: *\nDisallow:'),
      [`${SITE}/sitemap.xml`]: xml(urlset(...paths)),
      ...Object.fromEntries(paths.map((p) => [`${SITE}${p}`, reply(403, '')])),
    });
    await assert.rejects(crawl(CONFIG, { fetchImpl: refused.fetchImpl, sleep: recorder().sleep, now: NOW }), /refused 5 of 5 pages \(HTTP 401 or 403\)/);
    const closed = fakeSite({ [`${SITE}/robots.txt`]: text('User-agent: *\nDisallow: /'), [`${SITE}/sitemap.xml`]: xml(urlset(...paths)) });
    await assert.rejects(crawl(CONFIG, { fetchImpl: closed.fetchImpl, sleep: recorder().sleep, now: NOW }), /robots\.txt closes 5 of 5 sitemap pages/);
    assert.ok(!closed.calls.some((c) => /\/[a-e]\/$/.test(c)));
  });

  it('robots.txt: an empty User-agent line is ignored, and another crawler\'s group does not apply', () => {
    assert.deepEqual(parseRobots('User-agent:\nDisallow: /a\n\nUser-agent: *\nDisallow: /b').rules, [{ allow: false, path: '/b' }]);
    assert.deepEqual(parseRobots('User-agent: candai\nDisallow: /\n\nUser-agent: *\nDisallow: /b').rules, [{ allow: false, path: '/b' }]);
  });

  it('robots.txt patterns are matched in linear time', () => {
    const t0 = Date.now();
    const evil = `/${'*a'.repeat(20)}*b`;
    assert.equal(robotsMatch(evil, `/${'a'.repeat(5000)}`), false);
    assert.ok(Date.now() - t0 < 200, `${Date.now() - t0} ms`);
    assert.equal(robotsMatch('/*.pdf$', '/x/y.pdf'), true);
    assert.equal(robotsMatch('/*.pdf$', '/x/y.pdf?z'), false);
    assert.equal(robotsMatch('/a*b*c', '/a-x-b-y-c-z'), true);
    assert.equal(robotsMatch('/a*b*c', '/a-c-b'), false);
    assert.equal(robotsMatch('/a*c$', '/ac'), true);
    assert.equal(robotsMatch('/abc*bc$', '/abc'), false);
  });

  it('broken HTML is read in linear time', () => {
    for (const piece of ['<a ', '<!--', '<script>', '<title>', '<svg>', '< ', '<loc>', '<a href="']) {
      const junk = piece.repeat(Math.ceil(1_000_000 / piece.length));
      const t0 = Date.now();
      extract(junk, `${SITE}/`);
      visibleText(junk);
      parseSitemap(junk);
      assert.ok(Date.now() - t0 < 1500, `${JSON.stringify(piece)} took ${Date.now() - t0} ms`);
    }
  });
});

describe('with a real web server on this machine', () => {
  // Two servers: the "site", and another website it redirects to, which must never be asked anything.
  const hits = [];
  const otherHits = [];
  let site;
  let other;
  let origin;
  const listen = (handler) => new Promise((resolve) => {
    const s = http.createServer(handler);
    s.listen(0, '127.0.0.1', () => resolve(s));
  });
  const bigPage = `<html><head><title>Big</title><meta name="description" content="Big page"></head><body><h1>Big</h1>${'<p>filler text</p>'.repeat(200_000)}</body></html>`;
  const routes = () => ({
    '/robots.txt': [200, 'application/octet-stream', 'User-agent: *\nDisallow: /secret\n'],
    '/sitemap.xml': [200, 'text/xml', `<urlset><url><loc>${origin}/</loc></url><url><loc>${origin}/big/</loc></url><url><loc>${origin}/old/</loc></url></urlset>`],
    '/': [200, 'text/html', `<title>Home</title><meta name="description" content="Home"><h1>Home</h1><a href="/secret/x">S</a><a href="/away">A</a><a href="/real-missing">M</a>`],
    '/big/': [200, 'text/html', bigPage],
    '/old/': [301, 'text/html', '', { location: '/new/' }],
    '/new/': [200, 'text/html', '<title>New</title><meta name="description" content="New"><h1>New</h1>'],
  });
  const close = (s) => new Promise((resolve) => (s ? s.close(resolve) : resolve()));

  it('follows its rules with real requests: robots.txt of any type, redirects, the size cap, HEAD', async () => {
    other = await listen((req, res) => {
      otherHits.push(req.url);
      res.end('nope');
    });
    const otherOrigin = `http://127.0.0.1:${other.address().port}`;
    site = await listen((req, res) => {
      hits.push(`${req.method} ${req.url}`);
      if (req.url === '/away') {
        res.writeHead(302, { location: `${otherOrigin}/landing` });
        return res.end();
      }
      const r = routes()[req.url];
      if (!r) {
        res.writeHead(404, { 'content-type': 'text/html' });
        return res.end('missing');
      }
      res.writeHead(r[0], { 'content-type': r[1], ...(r[3] ?? {}) });
      res.end(req.method === 'HEAD' ? undefined : r[2]);
    });
    origin = `http://127.0.0.1:${site.address().port}`;
    try {
      const r = await crawl({ start: `${origin}/`, hosts: [new URL(origin).host], delayMs: 1, timeoutMs: 5000 }, { sleep: async () => {}, now: NOW });
      assert.deepEqual(otherHits, [], 'the other website was never asked');
      assert.ok(!hits.some((h) => h.includes('/secret')), 'robots.txt served as octet-stream is still obeyed');
      assert.equal(r.problems[`redirect|${origin}/old/`].detail, 'goes to /new/');
      assert.equal(r.problems[`broken|${origin}/real-missing`].detail, 'HTTP 404, linked from /');
      assert.ok(hits.includes('HEAD /real-missing') && hits.includes('GET /real-missing'), 'a HEAD 404 is confirmed with a GET');
      assert.ok(r.notes.some((n) => /1 pages are bigger than 2 MB/.test(n)), r.notes.join('\n'));
      assert.equal(r.problems[`title|${origin}/big/`], undefined, 'the start of a big page is still read');
    } finally {
      await close(site);
      await close(other);
    }
  });
});

describe('decide and messages (what to report)', () => {
  const P = (kind, path, extra = {}) => ({ kind, url: `${SITE}${path}`, detail: '', transient: false, ...extra });
  const result = (list, { checked, unchecked = [], pagesIncomplete = false } = {}) => ({
    problems: Object.fromEntries(list.map((p) => [`${p.kind}|${p.url}`, p])),
    checked: new Set(checked ?? [`${SITE}/a/`, `${SITE}/b/`, `${SITE}/c/`]),
    unchecked: new Set(unchecked),
    pagesIncomplete,
  });
  const ctx = { pages: 3, hosts: ['www.example.test'] };

  it('the first run sends one quiet summary, then only new problems', () => {
    const d0 = decide(null, result([P('title', '/a/'), P('banned', '/b/', { detail: '“only”' })]), T0);
    assert.equal(d0.baseline, true);
    const m0 = messages(d0, ctx);
    assert.equal(m0.length, 1);
    assert.equal(m0[0].priority, 'low');
    assert.match(m0[0].body, /3 pages checked\. Found now: No page title: 1; Banned word: 1\./);
    const d1 = decide(d0.state, result([P('title', '/a/'), P('banned', '/b/')]), T1);
    assert.deepEqual(messages(d1, ctx), []);
    const d2 = decide(d1.state, result([P('title', '/a/'), P('description', '/c/')]), T2);
    assert.equal(d2.fixed, 1);
    const m2 = messages(d2, ctx);
    assert.equal(m2[0].title, 'Website check: 1 new problem');
    assert.equal(m2[0].body, 'No description: /c/\n1 fixed since the last check.');
    assert.equal(d2.state.problems[`title|${SITE}/a/`].since, T0);
  });

  it('the first summary leaves out possible blips, which wait a run', () => {
    const d0 = decide(null, result([P('title', '/a/'), P('page', '/b/', { detail: 'HTTP 503', transient: true })]), T0);
    const m0 = messages(d0, ctx);
    assert.match(m0[0].body, /Found now: No page title: 1\./);
    assert.doesNotMatch(m0[0].body, /Page does not load/);
  });

  it('a run that ran out of time is reported once, when it starts', () => {
    const shortRun = (list) => ({ ...result(list), short: '4 of 6 addresses were not checked: the run reached its 20-minute limit' });
    const d0 = decide({ problems: {} }, shortRun([]), T0);
    const m0 = messages(d0, ctx);
    assert.equal(m0.length, 1);
    assert.equal(m0[0].title, 'Website check ran out of time');
    assert.equal(m0[0].priority, 'low');
    assert.match(m0[0].body, /^4 of 6 addresses were not checked/);
    const d1 = decide(d0.state, shortRun([]), T1);
    assert.deepEqual(messages(d1, ctx), [], 'not again the next day');
    const d2 = decide(d1.state, result([]), T2);
    assert.equal(d2.state.short, false);
    assert.equal(messages(decide(d2.state, shortRun([]), T2), ctx).length, 1, 'again if it comes back later');
  });

  it('a possible blip waits one run: it alerts only if it is still there', () => {
    const d0 = decide({ problems: {} }, result([P('page', '/a/', { detail: 'HTTP 503', transient: true })], { checked: [], unchecked: [`${SITE}/a/`] }), T0);
    assert.deepEqual(d0.fresh, []);
    assert.equal(d0.state.problems[`page|${SITE}/a/`].pending, true);
    const gone = decide(d0.state, result([]), T1);
    assert.deepEqual(gone.fresh, []);
    assert.equal(gone.fixed, 0, 'an unconfirmed blip is not counted as fixed');
    const again = decide(d0.state, result([P('page', '/a/', { detail: 'HTTP 503', transient: true })], { checked: [], unchecked: [`${SITE}/a/`] }), T1);
    assert.equal(again.fresh.length, 1);
    assert.equal(again.state.problems[`page|${SITE}/a/`].pending, undefined);
  });

  it('a problem on a page that could not be checked is kept, so it does not come back as new', () => {
    const d0 = decide({ problems: {} }, result([P('description', '/a/')]), T0);
    assert.equal(d0.fresh.length, 1);
    const skipped = decide(d0.state, result([], { checked: [`${SITE}/b/`], unchecked: [`${SITE}/a/`] }), T1);
    assert.equal(skipped.fixed, 0);
    assert.ok(skipped.state.problems[`description|${SITE}/a/`]);
    const back = decide(skipped.state, result([P('description', '/a/')]), T2);
    assert.deepEqual(back.fresh, []);
  });

  it('a broken link is kept while some pages went unchecked, and fixed once every page was checked', () => {
    const d0 = decide({ problems: {} }, result([P('broken', '/gone')]), T0);
    const partial = decide(d0.state, result([], { pagesIncomplete: true }), T1);
    assert.equal(partial.fixed, 0);
    assert.ok(partial.state.problems[`broken|${SITE}/gone`]);
    const full = decide(partial.state, result([]), T2);
    assert.equal(full.fixed, 1);
    assert.deepEqual(full.state.problems, {});
  });

  it('a broken link beyond the link cap is kept, so it does not alert again later (no flapping)', () => {
    const d0 = decide({ problems: {} }, result([P('broken', '/b'), P('broken', '/c')], { checked: [`${SITE}/b`, `${SITE}/c`] }), T0);
    const d1 = decide(d0.state, result([P('broken', '/b')], { checked: [`${SITE}/b`], unchecked: [`${SITE}/c`] }), T1);
    assert.equal(d1.fixed, 0);
    const d2 = decide(d1.state, result([P('broken', '/c')], { checked: [`${SITE}/c`], unchecked: [`${SITE}/b`] }), T2);
    assert.deepEqual(d2.fresh, []);
    assert.equal(d2.fixed, 0);
  });

  it('lists at most five problems, then says how many more', () => {
    const list = ['/a/', '/b/', '/c/', '/d/', '/e/', '/f/', '/g/'].map((p) => P('title', p));
    const d = decide({ problems: {} }, result(list), T0);
    const [m] = messages(d, ctx);
    assert.equal(m.title, 'Website check: 7 new problems');
    assert.equal(m.body.split('\n').length, 6);
    assert.match(m.body, /…and 2 more in the run log\.$/);
  });
});

describe('run', () => {
  const tmpState = () => join(mkdtempSync(join(tmpdir(), 'site-')), 'state.json');
  const small = (extra = {}) => ({
    [`${SITE}/robots.txt`]: text('User-agent: *\nDisallow:'),
    [`${SITE}/sitemap.xml`]: xml(urlset('/', '/a/')),
    [`${SITE}/`]: page('Home', { body: '<a href="/a/">A</a>' }),
    [`${SITE}/a/`]: page('A'),
    ...extra,
  });
  const go = (web, stateFile, now, topic = 'test-topic', log = () => {}) =>
    run({ config: CONFIG, topic, stateFile, now, fetchImpl: web.fetchImpl, sleep: async () => {}, log });

  it('a planted broken link is reported once', async () => {
    const stateFile = tmpState();
    const clean = fakeSite(small());
    assert.equal(await go(clean, stateFile, new Date(T0)), 0);
    assert.equal(clean.posts.length, 1);
    assert.equal(clean.posts[0].title, 'Website check: first full check done');
    assert.match(clean.posts[0].body, /2 pages checked\. No problems found\./);

    const planted = fakeSite(small({ [`${SITE}/a/`]: page('A', { body: '<a href="/gone">Old link</a>' }) }));
    assert.equal(await go(planted, stateFile, new Date(T1)), 0);
    assert.equal(planted.posts.length, 1);
    assert.equal(planted.posts[0].title, 'Website check: 1 new problem');
    assert.equal(planted.posts[0].body, 'Broken link: /gone (HTTP 404, linked from /a/)');
    assert.equal(planted.posts[0].url, 'https://ntfy.sh/test-topic');

    assert.equal(await go(planted, stateFile, new Date(T2)), 0);
    assert.equal(planted.posts.length, 1, 'no second alert for the same broken link');

    const lines = [];
    assert.equal(await go(clean, stateFile, new Date(T2), 'test-topic', (l) => lines.push(l)), 0);
    assert.equal(clean.posts.length, 1, 'a fix sends nothing');
    assert.ok(lines.some((l) => /1 fixed since the last check/.test(l)));
  });

  it('without the topic secret it checks and logs, but sends and saves nothing', async () => {
    const stateFile = tmpState();
    const web = fakeSite(small());
    const lines = [];
    assert.equal(await go(web, stateFile, new Date(T0), '', (l) => lines.push(l)), 0);
    assert.equal(web.posts.length, 0);
    assert.equal(existsSync(stateFile), false);
    assert.ok(lines.some((l) => l.includes('NTFY_TOPIC is not set')));
  });

  it('if the alert cannot be sent, the run fails and keeps the old state to try again', async () => {
    const stateFile = tmpState();
    const before = JSON.stringify({ version: 1, problems: {} });
    writeFileSync(stateFile, before);
    const web = fakeSite(small({ [`${SITE}/a/`]: reply(404, ''), ntfy: () => new Response('', { status: 500 }) }));
    assert.equal(await go(web, stateFile, new Date(T1)), 1);
    assert.equal(readFileSync(stateFile, 'utf8'), before);
  });

  it('if the check cannot run, the run fails, says why on the phone, and saves nothing', async () => {
    const stateFile = tmpState();
    const web = fakeSite({ [`${SITE}/robots.txt`]: reply(503, '') });
    const lines = [];
    assert.equal(await go(web, stateFile, new Date(T1), 'test-topic', (l) => lines.push(l)), 1);
    assert.equal(web.posts.length, 1);
    assert.equal(web.posts[0].title, 'Website check could not run');
    assert.equal(web.posts[0].priority, 'low');
    assert.match(web.posts[0].body, /^Could not read robots\.txt \(HTTP 503\)/);
    assert.equal(existsSync(stateFile), false);
    assert.ok(lines.some((l) => l.startsWith('::error::Could not read robots.txt')));
  });

  it('when most pages fail it says so, because the uptime watch only sees the home page', async () => {
    const paths = ['/a/', '/b/', '/c/', '/d/', '/e/'];
    const web = fakeSite({
      [`${SITE}/robots.txt`]: text('User-agent: *\nDisallow:'),
      [`${SITE}/sitemap.xml`]: xml(urlset(...paths)),
      ...Object.fromEntries(paths.map((p) => [`${SITE}${p}`, reply(502, '')])),
    });
    const stateFile = tmpState();
    assert.equal(await go(web, stateFile, new Date(T1)), 1);
    assert.equal(web.posts.length, 1);
    assert.equal(web.posts[0].title, 'Website check: most pages not loading');
    assert.equal(web.posts[0].priority, 'default');
    assert.match(web.posts[0].body, /5 of 5 pages gave no answer or a server error/);
    assert.equal(existsSync(stateFile), false, 'nothing saved');
  });

  it('never prints the topic', async () => {
    const lines = [];
    await go(fakeSite(small()), tmpState(), new Date(T0), 'secret-topic-123', (l) => lines.push(l));
    assert.ok(lines.length > 0);
    assert.ok(!lines.join('\n').includes('secret-topic-123'));
  });
});

describe('whole site, other languages and fresh starts', () => {
  const tmpState = () => join(mkdtempSync(join(tmpdir(), 'site-')), 'state.json');
  const lang = (code, body) => reply(200, `<!doctype html><html${code === null ? '' : ` lang="${code}"`}><head><title>T</title>` +
    `<meta name="description" content="D"></head><body><h1>H</h1>${body}</body></html>`);

  it('reads the language of a page from <html lang>', () => {
    assert.equal(extract('<!doctype html><html lang="en-GB"><head><title>T</title></head></html>', `${SITE}/`).lang, 'en-gb');
    assert.equal(extract('<html class="x" LANG=fr><title>T</title></html>', `${SITE}/`).lang, 'fr');
    assert.equal(extract('<!-- <html lang="de"> --><html><title>T</title></html>', `${SITE}/`).lang, '');
    for (const code of ['', 'en', 'en-gb', 'EN-US', 'en_GB']) assert.equal(isEnglish(code), true, code);
    for (const code of ['fr', 'de-de', 'es', 'cy', 'eng']) assert.equal(isEnglish(code), false, code);
  });

  it('looks for the banned words on English pages only, and says how many pages it left out', async () => {
    const web = fakeSite({
      [`${SITE}/robots.txt`]: text('User-agent: *\nDisallow:'),
      [`${SITE}/sitemap.xml`]: xml(urlset('/en/', '/plain/', '/fr/', '/de/')),
      [`${SITE}/en/`]: lang('en-GB', '<p>A unique offer.</p>'),
      [`${SITE}/plain/`]: lang(null, '<p>The only way.</p>'),
      [`${SITE}/fr/`]: lang('fr', '<p>Unique niveau, garanti.</p>'),
      [`${SITE}/de/`]: lang('de', '<p>First-Person-Perspektive.</p>'),
    });
    const r = await crawl(CONFIG, { fetchImpl: web.fetchImpl, sleep: recorder().sleep, now: NOW });
    assert.deepEqual(Object.keys(r.problems).sort(), [`banned|${SITE}/en/|unique`, `banned|${SITE}/plain/|only`]);
    assert.ok(r.notes.includes('2 pages are not in English (their <html lang>), so the banned words, which are English, were not looked for there.'));
  });

  it('says when a cap leaves part of the site out, and not otherwise', async () => {
    const full = await crawl(CONFIG, { fetchImpl: fakeSite(ROUTES).fetchImpl, sleep: recorder().sleep, now: NOW });
    assert.equal(full.capped, null);
    const pages = await crawl({ ...CONFIG, maxPages: 2 }, { fetchImpl: fakeSite(ROUTES).fetchImpl, sleep: recorder().sleep, now: NOW });
    assert.equal(pages.capped, 'The sitemap lists 6 pages and the page cap (maxPages) is 2');
    const links = await crawl({ ...CONFIG, maxLinks: 1 }, { fetchImpl: fakeSite(ROUTES).fetchImpl, sleep: recorder().sleep, now: NOW });
    assert.match(links.capped, /^\d+ other addresses on the site are linked and the link cap \(maxLinks\) is 1$/);
    const both = await crawl({ ...CONFIG, maxPages: 2, maxLinks: 0 }, { fetchImpl: fakeSite(ROUTES).fetchImpl, sleep: recorder().sleep, now: NOW });
    assert.match(both.capped, /^The sitemap lists 6 pages .*; \d+ other addresses .* is 0$/);
  });

  it('the scope is the checks and the part of the site, not the pace', () => {
    const base = scopeOf(CONFIG);
    assert.equal(scopeOf({ ...CONFIG, hosts: ['EXAMPLE.test', 'www.example.test'] }), base, 'host order and case do not matter');
    assert.equal(scopeOf({ ...CONFIG, delayMs: 2000, timeoutMs: 5000, maxMinutes: 10 }), base);
    for (const change of [{ maxPages: 51 }, { maxLinks: 49 }, { start: `${SITE}/home/` }, { hosts: ['www.example.test'] }]) {
      assert.notEqual(scopeOf({ ...CONFIG, ...change }), base, JSON.stringify(change));
    }
    assert.equal(JSON.parse(base).rules, RULES);
    assert.equal(scopeOf({ start: `${SITE}/` }), scopeOf({ start: `${SITE}/`, hosts: ['www.example.test'], maxPages: 400, maxLinks: 600 }), 'defaults');
  });

  const P = (kind, path, extra = {}) => ({ kind, url: `${SITE}${path}`, detail: '', transient: false, ...extra });
  const result = (list, extra = {}) => ({
    problems: Object.fromEntries(list.map((p) => [`${p.kind}|${p.url}`, p])),
    checked: new Set([`${SITE}/a/`, `${SITE}/b/`, `${SITE}/c/`]), unchecked: new Set(), pagesIncomplete: false, ...extra,
  });
  const ctx = { pages: 3, hosts: ['www.example.test'] };

  it('after the scope changes, one quiet summary instead of "new problem" alerts', () => {
    const d0 = decide(null, result([P('title', '/a/')]), T0, { scope: 'one' });
    assert.equal(d0.state.scope, 'one');
    assert.equal(d0.rescope, false, 'a first run is a first run, not a fresh start');
    const d1 = decide(d0.state, result([P('title', '/a/'), P('banned', '/b/'), P('h1', '/c/')]), T1, { scope: 'two' });
    assert.equal(d1.rescope, true);
    assert.equal(d1.baseline, false);
    assert.deepEqual(d1.fresh, []);
    const [m] = messages(d1, ctx);
    assert.equal(messages(d1, ctx).length, 1);
    assert.equal(m.title, 'Website check: new starting point');
    assert.equal(m.priority, 'low');
    assert.equal(m.body, 'The check itself changed, so this run is its new starting point. 3 pages checked. ' +
      'Found now: No page title: 1; Needs one main heading (h1): 1; Banned word: 1. From now on you only hear about new problems. The full list is in the run log.');
    assert.equal(d1.state.problems[`title|${SITE}/a/`].since, T0, 'an old problem keeps its date');
    assert.equal(d1.state.scope, 'two');
    const d2 = decide(d1.state, result([P('title', '/a/'), P('banned', '/b/'), P('h1', '/c/'), P('description', '/c/')]), T2, { scope: 'two' });
    assert.equal(d2.rescope, false);
    assert.deepEqual(d2.fresh.map((p) => p.kind), ['description'], 'then new problems alert again');
  });

  it('a state saved before scopes existed starts afresh once; without a scope nothing changes', () => {
    const old = { version: 1, checkedAt: T0, problems: { [`title|${SITE}/a/`]: { kind: 'title', url: `${SITE}/a/`, detail: '', since: T0 } }, short: false };
    const d = decide(old, result([P('title', '/a/'), P('h1', '/b/')]), T1, { scope: scopeOf(CONFIG) });
    assert.equal(d.rescope, true);
    assert.deepEqual(d.fresh, []);
    assert.equal(decide(old, result([P('title', '/a/'), P('h1', '/b/')]), T1).rescope, false);
    assert.equal(decide({ ...old, scope: 'one' }, result([P('title', '/a/')]), T1).rescope, true, 'a scope that went missing counts as a change');
  });

  it('a possible blip seen first in a fresh start still waits a run, then alerts', () => {
    const blip = P('page', '/b/', { detail: 'HTTP 503', transient: true });
    const d0 = decide({ problems: {}, scope: 'one' }, result([blip], { unchecked: new Set([`${SITE}/b/`]) }), T0, { scope: 'two' });
    assert.equal(d0.state.problems[`page|${SITE}/b/`].pending, true);
    assert.doesNotMatch(messages(d0, ctx)[0].body, /Page does not load/);
    const d1 = decide(d0.state, result([blip], { unchecked: new Set([`${SITE}/b/`]) }), T1, { scope: 'two' });
    assert.equal(d1.fresh.length, 1);
  });

  it('a cap that leaves part of the site out is said once, and again if it comes back', () => {
    const capped = (list) => result(list, { capped: 'The sitemap lists 1200 pages and the page cap (maxPages) is 1000' });
    const d0 = decide({ problems: {} }, capped([]), T0);
    const m0 = messages(d0, ctx);
    assert.equal(m0.length, 1);
    assert.equal(m0[0].title, 'Website check skips part of the site');
    assert.equal(m0[0].priority, 'low');
    assert.equal(m0[0].body, 'The sitemap lists 1200 pages and the page cap (maxPages) is 1000, so the rest is never checked. ' +
      'To check everything, raise the cap in site-health.json by pull request. Sent once, not every day.');
    const d1 = decide(d0.state, capped([]), T1);
    assert.deepEqual(messages(d1, ctx), []);
    const d2 = decide(d1.state, result([]), T2);
    assert.equal(d2.state.capped, false);
    assert.equal(messages(decide(d2.state, capped([]), T2), ctx).length, 1);
  });

  it('a first run that is also short and capped sends three quiet messages', () => {
    const r = result([P('title', '/a/')], { short: '4 of 6 addresses were not checked: the run reached its 20-minute limit', capped: 'The sitemap lists 9 pages and the page cap (maxPages) is 3' });
    const titles = messages(decide(null, r, T0), ctx).map((m) => m.title);
    assert.deepEqual(titles, ['Website check: first full check done', 'Website check ran out of time', 'Website check skips part of the site']);
  });

  it('run: raising the page cap starts afresh quietly, instead of alerting about the pages it adds', async () => {
    const stateFile = tmpState();
    const routes = {
      [`${SITE}/robots.txt`]: text('User-agent: *\nDisallow:'),
      [`${SITE}/sitemap.xml`]: xml(urlset('/', '/a/', '/b/')),
      [`${SITE}/`]: page('Home'),
      [`${SITE}/a/`]: page('A'),
      [`${SITE}/b/`]: page('B', { body: '<p>Our only plan.</p>' }),
    };
    const go = (config, now) => {
      const web = fakeSite(routes);
      return run({ config, topic: 'test-topic', stateFile, now, fetchImpl: web.fetchImpl, sleep: async () => {}, log: () => {} }).then((code) => ({ code, web }));
    };
    const first = await go({ ...CONFIG, maxPages: 2 }, new Date(T0));
    assert.equal(first.code, 0);
    assert.deepEqual(first.web.posts.map((m) => m.title), ['Website check: first full check done', 'Website check skips part of the site']);
    const raised = await go({ ...CONFIG, maxPages: 3 }, new Date(T1));
    assert.deepEqual(raised.web.posts.map((m) => m.title), ['Website check: new starting point']);
    assert.match(raised.web.posts[0].body, /Found now: Banned word: 1\./);
    const same = await go({ ...CONFIG, maxPages: 3 }, new Date(T2));
    assert.deepEqual(same.web.posts, []);
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).scope, scopeOf({ ...CONFIG, maxPages: 3 }));
  });
});

describe('settings', () => {
  it('site-health.json is valid and polite', () => {
    const c = JSON.parse(readFileSync('site-health.json', 'utf8'));
    assert.match(c.start, /^https:\/\//);
    assert.ok(c.hosts.includes(new URL(c.start).hostname));
    assert.ok(c.delayMs >= 250, 'at least a quarter of a second between requests');
    assert.ok(c.maxPages >= 1 && c.maxPages <= 1000);
    assert.ok(c.maxLinks >= 0 && c.maxLinks <= 2000);
    assert.ok(c.timeoutMs >= 1000 && c.timeoutMs <= 30_000);
  });
  it('the workflow gives the website check more time than its own time limit', () => {
    const c = JSON.parse(readFileSync('site-health.json', 'utf8'));
    const wf = readFileSync('.github/workflows/daily.yml', 'utf8');
    const job = /\n  website:\n([\s\S]*?)(?=\n  \S|$)/.exec(wf)?.[1] ?? '';
    const timeout = Number(/timeout-minutes:\s*(\d+)/.exec(job)?.[1]);
    assert.ok(timeout >= c.maxMinutes + 5, `timeout-minutes ${timeout} vs maxMinutes ${c.maxMinutes}`);
  });
});
