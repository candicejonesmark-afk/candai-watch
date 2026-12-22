import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decide, describeError, duration, expectEvery, fitBody, markHandled, messages, ntfyTitle, oneLine, probe, probeOnce, readTopic, run, sendNtfy, timerCheck } from '../check.mjs';

const T0 = '2026-12-21T10:00:00.000Z';
const T1 = '2026-12-21T10:15:00.000Z';
const T2 = '2026-12-21T10:30:00.000Z';
const A = { name: 'Site A', url: 'https://a.example/' };
const B = { name: 'Site B', url: 'https://b.example/healthz', expectJson: { ok: true } };

const res = (status, body = '') => new Response(body, { status });
const noSleep = async () => {};

/** A fake web: url -> function returning a Response or throwing. Records ntfy posts. */
function fakeWeb(routes) {
  const posts = [];
  const fetchImpl = async (url, init = {}) => {
    if (String(url).startsWith('https://ntfy.sh/')) {
      posts.push({ url: String(url), title: init.headers.Title, body: init.body, priority: init.headers.Priority });
      return routes.ntfy ? routes.ntfy() : res(200, '{}');
    }
    const r = routes[url];
    if (!r) throw new Error(`unexpected fetch ${url}`);
    return r();
  };
  return { fetchImpl, posts };
}

describe('probe', () => {
  it('2xx is up; 5xx is down with the status', async () => {
    assert.deepEqual(await probeOnce(A, { fetchImpl: async () => res(200) }), { up: true, detail: 'HTTP 200' });
    assert.deepEqual(await probeOnce(A, { fetchImpl: async () => res(502) }), { up: false, detail: 'HTTP 502' });
  });
  it('checks the expected JSON', async () => {
    assert.equal((await probeOnce(B, { fetchImpl: async () => res(200, '{"ok":true}') })).up, true);
    assert.deepEqual(await probeOnce(B, { fetchImpl: async () => res(200, '{"ok":false}') }), { up: false, detail: '"ok" is not true' });
    assert.deepEqual(await probeOnce(B, { fetchImpl: async () => res(200, '<html>') }), { up: false, detail: 'reply is not JSON' });
  });
  it('a timeout or network error is down, in plain words', async () => {
    const timeout = Object.assign(new Error('t'), { name: 'TimeoutError' });
    assert.match((await probeOnce(A, { fetchImpl: async () => { throw timeout; } })).detail, /no answer within 10 seconds/);
    const tls = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ERR_TLS_CERT_ALTNAME_INVALID' } });
    assert.match(describeError(tls), /certificate or secure connection problem/);
    assert.equal(describeError(Object.assign(new TypeError('x'), { cause: { code: 'ECONNREFUSED' } })), 'connection refused');
  });
  it('one blip is retried, so it does not count as down', async () => {
    let n = 0;
    const r = await probe(A, { fetchImpl: async () => (n++ === 0 ? res(503) : res(200)), sleep: noSleep });
    assert.equal(r.up, true);
    assert.equal(n, 2);
  });
  it('a check that fails twice is down', async () => {
    let n = 0;
    const r = await probe(A, { fetchImpl: async () => { n++; return res(500); }, sleep: noSleep });
    assert.deepEqual(r, { up: false, detail: 'HTTP 500' });
    assert.equal(n, 2);
  });
});

describe('decide (what to report)', () => {
  const up = (s) => ({ ...s, up: true, detail: 'HTTP 200' });
  const down = (s, d = 'HTTP 500') => ({ ...s, up: false, detail: d });

  it('first run with everything up: no alerts, weekly message due', () => {
    const d = decide({ sites: {} }, [up(A), up(B)], T0);
    assert.deepEqual(d.changes, []);
    assert.equal(d.heartbeat, true);
  });
  it('a site going down alerts once, not once per run', () => {
    const d1 = decide({ sites: {}, heartbeatAt: T0 }, [up(A)], T0);
    const d2 = decide(d1.state, [down(A)], T1);
    assert.equal(d2.changes.length, 1);
    assert.equal(d2.changes[0].up, false);
    const d3 = decide(d2.state, [down(A)], T2);
    assert.deepEqual(d3.changes, []);
    assert.equal(d3.state.sites[A.url].since, T1);
  });
  it('a second site going down still alerts while the first is down', () => {
    const s1 = decide({ sites: {}, heartbeatAt: T0 }, [down(A), up(B)], T0).state;
    const d = decide(s1, [down(A), down(B)], T1);
    assert.deepEqual(d.changes.map((c) => c.name), ['Site B']);
  });
  it('recovery sends one "back up" with how long it was down', () => {
    const s1 = decide({ sites: {}, heartbeatAt: T0 }, [down(A)], T0).state;
    const d = decide(s1, [up(A)], T2);
    assert.equal(d.changes.length, 1);
    assert.equal(d.changes[0].up, true);
    assert.equal(d.changes[0].downSince, T0);
    const m = messages(d, T2);
    assert.equal(m[0].title, 'Back up: Site A');
    assert.match(m[0].body, /after 30 min/);
    assert.deepEqual(decide(d.state, [up(A)], T2).changes, []);
  });
  it('the weekly message comes after 7 days, not before', () => {
    const base = { sites: {}, heartbeatAt: '2026-12-14T10:00:00.000Z' };
    assert.equal(decide(base, [up(A)], '2026-12-21T09:59:00.000Z').heartbeat, false);
    assert.equal(decide(base, [up(A)], '2026-12-21T10:00:00.000Z').heartbeat, true);
  });
  it('a site removed from the list is forgotten', () => {
    const s1 = decide({ sites: {}, heartbeatAt: T0 }, [up(A), down(B)], T0).state;
    const d = decide(s1, [up(A)], T1);
    assert.deepEqual(Object.keys(d.state.sites), [A.url]);
  });
  it('one message for all sites that went down in the same run', () => {
    const s1 = decide({ sites: {}, heartbeatAt: T0 }, [up(A), up(B)], T0).state;
    const d = decide(s1, [down(A, 'connection refused'), down(B, 'HTTP 502')], T1);
    const m = messages(d, T1);
    assert.equal(m.length, 1);
    assert.equal(m[0].title, 'DOWN: Site A, Site B');
    assert.equal(m[0].priority, 'high');
    assert.match(m[0].body, /Site A: connection refused/);
    assert.match(m[0].body, /Site B: HTTP 502/);
  });
  it('a missing, broken or future weekly date makes the weekly message due, so it cannot stop for good', () => {
    for (const heartbeatAt of [undefined, 'not a date', '2030-01-01T00:00:00.000Z']) {
      assert.equal(decide({ sites: {}, heartbeatAt }, [up(A)], T0).heartbeat, true, String(heartbeatAt));
    }
  });
  it('durations read naturally', () => {
    assert.equal(duration(T0, T1), '15 min');
    assert.equal(duration(T0, '2026-12-21T12:05:00.000Z'), '2 h 5 min');
    assert.equal(duration(T0, '2026-12-24T10:00:00.000Z'), '3 days');
  });
});

describe('weekly count of checks', () => {
  const up = (s) => ({ ...s, up: true, detail: 'HTTP 200' });
  const at = (start, minutes) => new Date(Date.parse(start) + minutes * 60_000).toISOString();

  it('the first run starts the count and says no number yet', () => {
    const d = decide({ sites: {} }, [up(A)], T0, { every: 15 });
    assert.equal(d.heartbeat, true);
    assert.equal(d.count, null);
    assert.equal(d.state.countingSince, T0);
    assert.equal(d.state.checks, 0);
    assert.equal(d.state.checkedAt, T0);
    const body = messages(d, T0).at(-1).body;
    assert.doesNotMatch(body, /checks since/);
    assert.doesNotMatch(body, /checked every 15 minutes/, 'no promise the timer may not keep');
  });

  it('the weekly message says how many checks really ran, and how many it should have been', () => {
    let state = decide({ sites: {} }, [up(A)], T0, { every: 15 }).state;
    for (let i = 1; i <= 30; i++) state = decide(state, [up(A)], at(T0, i * 300), { every: 15 }).state; // every 5 hours
    assert.equal(state.checks, 30);
    const d = decide(state, [up(A)], at(T0, 7 * 24 * 60), { every: 15 });
    assert.equal(d.heartbeat, true);
    assert.deepEqual(d.count, { checks: 31, since: T0, expected: 672, every: 15 });
    const m = messages(d, at(T0, 7 * 24 * 60)).at(-1);
    assert.equal(m.title, 'CANDAI watch: still watching');
    assert.match(m.body, /^1 site\. 31 checks since Mon 21 Dec, 10:00 \(every 15 minutes would be 672\)\. All answering now\./);
    assert.equal(d.state.checks, 0, 'the count starts again');
    assert.equal(d.state.countingSince, at(T0, 7 * 24 * 60));
    const late = decide(state, [up(A)], at(T0, 7 * 24 * 60 + 10), { every: 15 });
    assert.equal(late.count.expected, 672, 'only whole 15-minute slots count');
  });

  it('without a timer setting it gives the count alone', () => {
    let state = decide({ sites: {} }, [up(A)], T0).state;
    state = decide(state, [up(A)], at(T0, 60)).state;
    const d = decide(state, [up(A)], at(T0, 7 * 24 * 60));
    assert.deepEqual(d.count, { checks: 2, since: T0, expected: null, every: null });
    assert.match(messages(d, at(T0, 7 * 24 * 60)).at(-1).body, /2 checks since Mon 21 Dec, 10:00\. All/);
  });

  it('a broken or future count is started again, never shown', () => {
    const later = at(T0, 7 * 24 * 60);
    for (const bad of [{ countingSince: 'nope', checks: 4 }, { countingSince: '2030-01-01T00:00:00.000Z', checks: 4 }, { countingSince: T0, checks: -1 }, { countingSince: T0, checks: 2.5 }, { countingSince: T0 }]) {
      const d = decide({ sites: {}, heartbeatAt: T0, ...bad }, [up(A)], later, { every: 15 });
      assert.equal(d.count, null, JSON.stringify(bad));
      assert.equal(d.state.countingSince, later);
      assert.equal(d.state.checks, 0);
    }
  });

  it('expectEveryMinutes must be a whole number of minutes from 1 to 1440', () => {
    assert.equal(expectEvery(15), 15);
    for (const bad of [0, -15, 1.5, '15', null, undefined, 1441, NaN]) assert.equal(expectEvery(bad), null, String(bad));
    assert.equal(expectEvery(JSON.parse(readFileSync('sites.json', 'utf8')).expectEveryMinutes), 15, 'sites.json sets 15');
  });
});

describe('timer stopped alert', () => {
  const at = (minutes) => new Date(Date.parse(T0) + minutes * 60_000).toISOString();
  /** Runs timerCheck over run times (minutes after T0); returns what each run decided. */
  function runs(times, every = 15) {
    let prev = {};
    return times.map((t) => {
      const r = timerCheck(prev, at(t), every);
      prev = { checkedAt: at(t), timer: r.timer };
      return r;
    });
  }
  const flags = (rs) => rs.map((r) => (r.late ? 'L' : r.back ? 'B' : '.')).join('');

  it('stays quiet when only GitHub\'s own timer runs the check (no outside timer yet)', () => {
    assert.equal(flags(runs([0, 200, 500, 515, 900, 1300])), '......');
  });
  it('alerts once when a working timer stops, not again while it stays stopped', () => {
    const rs = runs([0, 15, 30, 45, 60, 300, 600, 900]);
    assert.equal(flags(rs), '.....L..');
    assert.equal(rs[5].lastAt, at(60));
  });
  it('needs three on-time runs before it can alert', () => {
    assert.equal(flags(runs([0, 15, 30, 300])), '....', 'two on-time runs are not enough');
    assert.equal(flags(runs([0, 15, 30, 45, 300])), '....L');
  });
  it('a gap of up to 90 minutes is not an alert, even with a 15-minute timer', () => {
    assert.equal(flags(runs([0, 15, 30, 45, 134])), '.....');
    assert.equal(flags(runs([0, 15, 30, 45, 136])), '....L');
  });
  it('one missed or late start does not count as stopped, and does not reset the count', () => {
    assert.equal(flags(runs([0, 15, 30, 45, 85, 300])), '.....L');
  });
  it('on time means at most twice the timer setting: 30 minutes counts, 40 does not', () => {
    assert.equal(flags(runs([0, 30, 60, 90, 300])), '....L');
    assert.equal(flags(runs([0, 15, 30, 45, 300, 340, 380, 420])), '....L...', '40-minute gaps are not the timer back');
  });
  it('an alert already sent is not sent again, even if the saved state is odd', () => {
    assert.equal(timerCheck({ checkedAt: at(0), timer: { streak: 5, lateSince: at(-100) } }, at(300), 15).late, false);
  });
  it('says "working again" after three on-time runs, not after two backup runs that came close together', () => {
    assert.equal(flags(runs([0, 15, 30, 45, 300, 310, 600])), '....L..', 'no "working again" from two close runs');
    assert.equal(flags(runs([0, 15, 30, 45, 300, 315, 330, 345])), '....L..B');
    assert.equal(flags(runs([0, 15, 30, 45, 300, 315, 330, 345, 360, 600])), '....L..B.L', 'and can alert again later');
  });
  it('"working again" needs on-time runs in a row: hour-long gaps in between start the count again', () => {
    assert.equal(flags(runs([0, 15, 30, 45, 300, 315, 375, 390, 450, 465])), '....L.....');
    assert.equal(flags(runs([0, 15, 30, 45, 300, 315, 375, 390, 405, 420])), '....L....B');
  });
  it('a long timer setting gets a longer limit (4 times the setting)', () => {
    assert.equal(flags(runs([0, 60, 120, 180, 410], 60)), '.....');
    assert.equal(flags(runs([0, 60, 120, 180, 421], 60)), '....L');
  });
  it('does nothing without a timer setting, or with a missing or future last run', () => {
    assert.equal(flags(runs([0, 15, 30, 45, 300], null)), '.....');
    assert.equal(timerCheck({ checkedAt: 'nope', timer: { streak: 9 } }, at(500), 15).late, false);
    const future = timerCheck({ checkedAt: at(900), timer: { streak: 2, lateSince: at(0) } }, at(500), 15);
    assert.deepEqual([future.late, future.back, future.timer.streak], [false, false, 0], 'a run "in the future" is not an on-time run');
  });
  it('a broken saved timer state cannot make it alert', () => {
    for (const timer of [{ streak: 'x' }, { streak: '9' }, { streak: 3.5 }, { streak: Infinity }, { streak: -4 }, { streak: 2.5 }, null, 'x']) {
      assert.equal(timerCheck({ checkedAt: at(0), timer }, at(300), 15).late, false, JSON.stringify(timer));
    }
  });
  it('the alert explains what it means and where to look; "working again" is low priority', () => {
    const late = messages({ changes: [], heartbeat: false, state: { sites: {} }, timer: { late: true, lastAt: at(60), every: 15 } }, at(300));
    assert.equal(late.length, 1);
    assert.equal(late[0].title, 'Watch timer may have stopped');
    assert.equal(late[0].priority, 'default');
    assert.match(late[0].body, /last ran 4 h 0 min before this one \(Mon 21 Dec, 11:00\)\. It should run every 15 minutes\./);
    assert.match(late[0].body, /Trigger Events/);
    const back = messages({ changes: [], heartbeat: false, state: { sites: {} }, timer: { back: true, every: 15 } }, at(400));
    assert.deepEqual(back.map((m) => [m.title, m.priority]), [['Watch timer working again', 'low']]);
  });
});

describe('sending alerts', () => {
  it('a title is one line; a title that is not plain ASCII is sent in a form ntfy decodes', () => {
    assert.equal(ntfyTitle('DOWN: CRM'), 'DOWN: CRM');
    assert.equal(ntfyTitle('a\r\nb'), 'a b');
    const t = ntfyTitle('Website check — 2 new');
    assert.match(t, /^=\?UTF-8\?B\?[A-Za-z0-9+/=]+\?=$/);
    assert.equal(Buffer.from(t.slice(10, -2), 'base64').toString('utf8'), 'Website check — 2 new');
    assert.doesNotThrow(() => new Headers({ Title: t }));
  });
  it('a long message is cut to fit ntfy, at a whole character', () => {
    assert.equal(fitBody('short'), 'short');
    const cut = fitBody('é'.repeat(5000));
    assert.ok(Buffer.byteLength(cut) <= 3500);
    assert.match(cut, /^é+\n…$/);
  });
  it('busy or failing ntfy is tried three times in all, then the error is clear', async () => {
    let n = 0;
    const waits = [];
    await sendNtfy('t', { title: 'x', body: 'y', priority: 'low', tags: 'eyes' }, { fetchImpl: async () => (++n < 3 ? res(429) : res(200)), sleep: async (ms) => waits.push(ms) });
    assert.equal(n, 3);
    assert.deepEqual(waits, [2000, 10000]);
    n = 0;
    await assert.rejects(sendNtfy('t', { title: 'x', body: 'y' }, { fetchImpl: async () => { n++; return res(503); }, sleep: noSleep }), /ntfy answered HTTP 503/);
    assert.equal(n, 3);
    n = 0;
    await assert.rejects(sendNtfy('t', { title: 'x', body: 'y' }, { fetchImpl: async () => { n++; return res(400); }, sleep: noSleep }), /HTTP 400/);
    assert.equal(n, 1, 'a refused message is not tried again');
  });
  it('a network error on the way to ntfy is tried again too', async () => {
    const reset = () => Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } });
    let n = 0;
    await sendNtfy('t', { title: 'x', body: 'y' }, { fetchImpl: async () => { if (++n < 3) throw reset(); return res(200); }, sleep: noSleep });
    assert.equal(n, 3);
    n = 0;
    await assert.rejects(sendNtfy('t', { title: 'x', body: 'y' }, { fetchImpl: async () => { n++; throw reset(); }, sleep: noSleep }), /ntfy did not answer: connection reset/);
    assert.equal(n, 3);
  });
  it('outside text cannot hold a GitHub command, even mid-line, or hide itself', () => {
    assert.equal(oneLine('a\n::error::x ##[set-env name=A]b \u202Eevil\u200B ##\u200B[warning]c'), 'a ::error::x ## [set-env name=A]b evil ## [warning]c');
  });
  it('a check that already said why it failed leaves a marker for the workflow', () => {
    const dir = join(mkdtempSync(join(tmpdir(), 'alerted-')), '.alerted');
    markHandled('website', dir);
    assert.equal(readFileSync(join(dir, 'website'), 'utf8'), 'handled\n');
  });
  it('errors never carry a line break into the log', () => {
    assert.equal(describeError(new Error('bad\n::error::fake')), 'bad ::error::fake');
  });
  it('the topic is trimmed and checked, and never printed', () => {
    const lines = [];
    assert.equal(readTopic('  abcdefghijklmnopqrstu  ', (l) => lines.push(l)), 'abcdefghijklmnopqrstu');
    assert.equal(readTopic('has space or/slash', (l) => lines.push(l)), null);
    assert.equal(readTopic('short', (l) => lines.push(l)), 'short');
    assert.equal(readTopic(undefined, (l) => lines.push(l)), '');
    assert.ok(lines.some((l) => /not a valid ntfy topic name/.test(l)));
    assert.ok(lines.some((l) => /shorter than 20/.test(l)));
    assert.ok(!lines.join('\n').includes('has space') && !lines.join('\n').includes('abcdefghijklmnopqrstu'));
  });
});

describe('run', () => {
  const tmpState = () => join(mkdtempSync(join(tmpdir(), 'watch-')), 'state.json');

  it('sends one alert, saves state, and stays quiet on the next run', async () => {
    const stateFile = tmpState();
    writeFileSync(stateFile, JSON.stringify({ version: 1, sites: { [A.url]: { name: 'Site A', up: true, since: T0 } }, heartbeatAt: T0 }));
    const web = fakeWeb({ [A.url]: () => res(500) });
    assert.equal(await run({ sites: [A], topic: 'test-topic', stateFile, now: T1, fetchImpl: web.fetchImpl, sleep: noSleep, log: () => {} }), 0);
    assert.equal(web.posts.length, 1);
    assert.equal(web.posts[0].title, 'DOWN: Site A');
    assert.equal(web.posts[0].url, 'https://ntfy.sh/test-topic');
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).sites[A.url].up, false);
    assert.equal(await run({ sites: [A], topic: 'test-topic', stateFile, now: T2, fetchImpl: web.fetchImpl, sleep: noSleep, log: () => {} }), 0);
    assert.equal(web.posts.length, 1, 'no second alert while still down');
  });

  it('if the alert cannot be sent, the run fails and keeps the old state to try again', async () => {
    const stateFile = tmpState();
    const before = JSON.stringify({ version: 1, sites: { [A.url]: { name: 'Site A', up: true, since: T0 } }, heartbeatAt: T0 });
    writeFileSync(stateFile, before);
    const web = fakeWeb({ [A.url]: () => res(500), ntfy: () => res(429) });
    assert.equal(await run({ sites: [A], topic: 'test-topic', stateFile, now: T1, fetchImpl: web.fetchImpl, sleep: noSleep, log: () => {} }), 1);
    assert.equal(readFileSync(stateFile, 'utf8'), before);
  });

  it('without the topic secret it checks and logs, but sends and saves nothing', async () => {
    const stateFile = tmpState();
    const lines = [];
    const web = fakeWeb({ [A.url]: () => res(500) });
    assert.equal(await run({ sites: [A], topic: '', stateFile, now: T1, fetchImpl: web.fetchImpl, sleep: noSleep, log: (l) => lines.push(l) }), 0);
    assert.equal(web.posts.length, 0);
    assert.equal(existsSync(stateFile), false);
    assert.ok(lines.some((l) => l.includes('NTFY_TOPIC is not set')));
  });

  it('an invalid topic fails the run, and sends and saves nothing', async () => {
    const stateFile = tmpState();
    const web = fakeWeb({ [A.url]: () => res(500) });
    assert.equal(await run({ sites: [A], topic: 'not/valid', stateFile, now: T1, fetchImpl: web.fetchImpl, sleep: noSleep, log: () => {} }), 1);
    assert.equal(web.posts.length, 0);
    assert.equal(existsSync(stateFile), false);
  });

  it('reads the timer setting from the config file and alerts once when the timer stops', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'watch-'));
    const configFile = join(dir, 'sites.json');
    writeFileSync(configFile, JSON.stringify({ expectEveryMinutes: 15, sites: [A] }));
    const stateFile = join(dir, 'state.json');
    const web = fakeWeb({ [A.url]: () => res(200) });
    const at = (minutes) => new Date(Date.parse(T0) + minutes * 60_000).toISOString();
    for (const t of [0, 15, 30, 45, 300, 600]) {
      assert.equal(await run({ configFile, topic: 'test-topic', stateFile, now: at(t), fetchImpl: web.fetchImpl, sleep: noSleep, log: () => {} }), 0);
    }
    assert.deepEqual(web.posts.map((p) => p.title), ['CANDAI watch: still watching', 'Watch timer may have stopped']);
    assert.equal(JSON.parse(readFileSync(stateFile, 'utf8')).checks, 5);
  });

  it('never prints the topic', async () => {
    const lines = [];
    const web = fakeWeb({ [A.url]: () => res(500) });
    await run({ sites: [A], topic: 'secret-topic-123', stateFile: tmpState(), now: T1, fetchImpl: web.fetchImpl, sleep: noSleep, log: (l) => lines.push(l) });
    assert.ok(!lines.join('\n').includes('secret-topic-123'));
  });
});

describe('repo hygiene', () => {
  const workflows = readdirSync('.github/workflows').filter((f) => /\.ya?ml$/.test(f));

  it('no alert topic is written in any workflow; it only comes from the secret', () => {
    for (const f of workflows) {
      const text = readFileSync(join('.github/workflows', f), 'utf8');
      assert.doesNotMatch(text, /ntfy\.sh\/[A-Za-z0-9_-]/, f);
      for (const m of text.matchAll(/NTFY_TOPIC:\s*(.+)/g)) assert.equal(m[1].trim(), '${{ secrets.NTFY_TOPIC }}', f);
    }
  });

  it('every action is pinned to a full commit, with its version in a comment', () => {
    let count = 0;
    for (const f of workflows) {
      for (const line of readFileSync(join('.github/workflows', f), 'utf8').split('\n')) {
        const m = /^\s*-?\s*uses:\s*([^\s#]+)/.exec(line);
        if (!m) continue;
        count++;
        assert.match(m[1], /^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/, `${f}: ${m[1]}`);
        assert.match(line, /#\s*v\d/, `${f}: needs a "# vX" comment`);
      }
    }
    assert.ok(count > 0);
  });

  it('every workflow sets its token permissions', () => {
    for (const f of workflows) assert.match(readFileSync(join('.github/workflows', f), 'utf8'), /^permissions:/m, f);
  });

  // A job's lines, from "  name:" at two spaces up to the next one, without whole-line comments.
  const jobOf = (text, name) => {
    const block = text.split(/\n(?=  [\w-]+:\n)/).find((b) => b.startsWith(`  ${name}:\n`));
    return block?.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n').trimEnd();
  };
  // The keys under "on:" (the events that start a workflow).
  const triggersOf = (text) => {
    const on = /^on:\n((?:(?: .*)?\n)*)/m.exec(text)?.[1] ?? '';
    return [...on.matchAll(/^  ([\w-]+):/gm)].map((m) => m[1]);
  };

  it('only the keepalive and start-daily jobs can write anything, and only to Actions', () => {
    const writes = [];
    for (const f of workflows) {
      const text = readFileSync(join('.github/workflows', f), 'utf8');
      for (const block of text.split(/\n(?=  [\w-]+:\n)/)) {
        const job = /^  ([\w-]+):\n/.exec(block)?.[1] ?? '(top)';
        for (const line of block.split('\n')) {
          const code = line.replace(/^\s*#.*$/, '').replace(/\s#.*$/, '');
          // Any way of writing it: quoted, with a comment, { ... }, write-all.
          if (/write/i.test(code)) writes.push(`${f} ${job} ${code.trim()}`);
        }
      }
    }
    assert.deepEqual(writes.sort(), ['watch.yml keepalive actions: write', 'watch.yml start-daily actions: write']);
  });

  it('only a start by GitHub\'s own timer or by hand (or the outside timer) runs the watch; the daily checks have no schedule', () => {
    assert.deepEqual(triggersOf(readFileSync('.github/workflows/watch.yml', 'utf8')), ['schedule', 'workflow_dispatch']);
    // No schedule: a second run on the same day would count as another day for "two days running".
    assert.deepEqual(triggersOf(readFileSync('.github/workflows/daily.yml', 'utf8')), ['workflow_dispatch']);
    assert.deepEqual(triggersOf(readFileSync('.github/workflows/test.yml', 'utf8')), ['push', 'pull_request']);
  });

  it('no workflow puts a ${{ }} expression inside a shell script; values come in through env', () => {
    for (const f of workflows) {
      const lines = readFileSync(join('.github/workflows', f), 'utf8').split('\n');
      for (let i = 0; i < lines.length; i++) {
        const m = /^(\s*)(?:- )?run:\s*(.*)$/.exec(lines[i]);
        if (!m) continue;
        const script = [m[2]];
        if (/^[|>]/.test(m[2])) {
          for (let j = i + 1; j < lines.length && (lines[j].trim() === '' || lines[j].search(/\S/) > m[1].length); j++) script.push(lines[j]);
        }
        assert.doesNotMatch(script.join('\n'), /\$\{\{/, `${f}:${i + 1}`);
      }
    }
  });

  it('the start-daily job only asks GitHub to run daily.yml from main, and only when a start by the timer or by hand says it is time', () => {
    const watch = readFileSync('.github/workflows/watch.yml', 'utf8');
    assert.equal(jobOf(watch, 'start-daily'), [
      '  start-daily:',
      '    needs: check',
      "    if: ${{ !cancelled() && github.event_name == 'workflow_dispatch' && needs.check.outputs.daily == 'true' }}",
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 2',
      '    permissions:',
      '      actions: write',
      '    steps:',
      '      - name: Start the daily checks',
      '        env:',
      '          GH_TOKEN: ${{ github.token }}',
      '          REPO: ${{ github.repository }}',
      '        run: |',
      '          if [ "$(gh api "repos/$REPO/actions/workflows/daily.yml" --jq .state)" = disabled_manually ]; then',
      '            echo "The daily checks are paused (switched off by hand), so they are not started."',
      '            exit 0',
      '          fi',
      '          gh api -X POST "repos/$REPO/actions/workflows/daily.yml/dispatches" -f ref=main ||',
      '            { sleep 15; gh api -X POST "repos/$REPO/actions/workflows/daily.yml/dispatches" -f ref=main; }',
    ].join('\n'));
    assert.match(readFileSync('.github/workflows/daily.yml', 'utf8'), /^  workflow_dispatch:\s*$/m, 'daily.yml must keep workflow_dispatch');
  });

  it('the keepalive job only switches the two workflows on: Mondays (timer or GitHub\'s own schedule), or by hand', () => {
    const watch = readFileSync('.github/workflows/watch.yml', 'utf8');
    assert.equal(jobOf(watch, 'keepalive'), [
      '  keepalive:',
      '    needs: check',
      "    if: ${{ !cancelled() && (github.event.schedule == '17 8 * * 1' || (github.event_name == 'workflow_dispatch' && needs.check.outputs.keepalive == 'true')) }}",
      '    runs-on: ubuntu-24.04',
      '    timeout-minutes: 2',
      '    permissions:',
      '      actions: write',
      '    steps:',
      '      - name: Keep the schedule switched on',
      '        env:',
      '          GH_TOKEN: ${{ github.token }}',
      '          REPO: ${{ github.repository }}',
      '        run: |',
      '          gh api -X PUT "repos/$REPO/actions/workflows/watch.yml/enable"',
      '          gh api -X PUT "repos/$REPO/actions/workflows/daily.yml/enable"',
    ].join('\n'));
  });

  it('the check job asks extra-jobs.mjs first, without letting it stop the uptime check, and hands its answers on', () => {
    const watch = readFileSync('.github/workflows/watch.yml', 'utf8');
    const check = jobOf(watch, 'check');
    assert.ok(check, 'check job');
    // Read only: the code, and this repo's workflow runs (to see when its own run was started).
    assert.match(check, /^    permissions:\n      contents: read\n      actions: read( #[^\n]*)?\n    outputs:\n      daily: \$\{\{ steps\.extra\.outputs\.daily \}\}\n      keepalive: \$\{\{ steps\.extra\.outputs\.keepalive \}\}\n    steps:\n/m);
    const steps = check.split(/\n(?=      - )/).slice(1);
    assert.match(steps[0], /uses: actions\/checkout@/);
    assert.match(steps[1], /uses: actions\/setup-node@/);
    assert.equal(steps[2], [
      '      - name: Which extra jobs to start',
      '        id: extra',
      '        continue-on-error: true',
      '        env:',
      '          START_DAILY: ${{ inputs.daily }}',
      '          START_KEEPALIVE: ${{ inputs.keepalive }}',
      '          GITHUB_TOKEN: ${{ github.token }}',
      '        run: node extra-jobs.mjs',
    ].join('\n'));
    const uptime = steps.findIndex((s) => s.includes('run: node check.mjs'));
    assert.ok(uptime > 2, 'the uptime check comes after it');
    // The uptime check gets the alert topic and a link to its run, never the workflow token.
    assert.equal(steps[uptime], [
      '      - name: Check the sites',
      '        env:',
      '          NTFY_TOPIC: ${{ secrets.NTFY_TOPIC }}',
      '          RUN_URL: ${{ github.server_url }}/${{ github.repository }}/actions/runs/${{ github.run_id }}',
      '        run: node check.mjs',
    ].join('\n'));
    // The token, however it is written, goes only to extra-jobs.mjs, start-daily and keepalive.
    const tokenRefs = [...watch.matchAll(/github\s*\.\s*token|github\s*\[|secrets\s*\.\s*github_token|secrets\s*\[|tojson\s*\(\s*(?:secrets|github)\b/gi)];
    assert.deepEqual(tokenRefs.map((m) => m[0]), ['github.token', 'github.token', 'github.token']);
    assert.ok(!readFileSync('extra-jobs.mjs', 'utf8').includes('GITHUB_ENV'), 'extra-jobs.mjs passes nothing on to later steps but its two answers');
    // The timer starts the watch with no inputs, so both boxes must be unticked unless someone ticks them.
    for (const box of ['keepalive', 'daily']) {
      assert.match(watch, new RegExp(`\\n      ${box}:\\n        description: [^\\n]+\\n        type: boolean\\n        default: false\\n`), box);
    }
  });

  it('the keepalive job runs on the Monday schedule it names', () => {
    const watch = readFileSync('.github/workflows/watch.yml', 'utf8');
    const crons = [...watch.matchAll(/- cron:\s*'([^']+)'/g)].map((m) => m[1]);
    const named = /github\.event\.schedule == '([^']+)'/.exec(watch)?.[1];
    assert.ok(named && crons.includes(named), `keepalive names '${named}', schedules are ${crons.join(', ')}`);
  });

  it('each daily check has a time limit below its job\'s, and a last-resort alert only when it did not alert itself', () => {
    const daily = readFileSync('.github/workflows/daily.yml', 'utf8');
    for (const [job, script, name] of [['website', 'site-health.mjs', 'website'], ['domains', 'domains.mjs', 'domains']]) {
      const block = daily.split(/\n  (?=[\w-]+:\n)/).find((b) => b.startsWith(`${job}:`));
      assert.ok(block, `job ${job}`);
      const jobLimit = Number(/^    timeout-minutes: (\d+)/m.exec(block)?.[1]);
      const check = /- name: [^\n]+\n        id: check\n        timeout-minutes: (\d+)\n[\s\S]*?run: node (\S+)/.exec(block);
      assert.ok(check, `${job}: the check step has id: check and its own timeout-minutes`);
      assert.equal(check[2], script);
      assert.ok(Number(check[1]) + 2 < jobLimit, `${job}: the check stops early enough for the last-resort step to run`);
      assert.ok(block.includes(`if: failure() && steps.check.outcome != 'success' && hashFiles('.alerted/${name}') == ''`), `${job}: last-resort condition`);
      assert.ok(block.includes(`run: node failed.mjs ${name}`), `${job}: last-resort step`);
    }
  });

  it('the outside timer starts a workflow that exists and can be started from outside', () => {
    const worker = readFileSync('timer/worker.mjs', 'utf8');
    const m = /https:\/\/api\.github\.com\/repos\/([\w.-]+\/[\w.-]+)\/actions\/workflows\/([\w.-]+)\/dispatches/.exec(worker);
    assert.ok(m, 'dispatch address');
    assert.equal(m[1], 'candicejonesmark-afk/candai-watch');
    assert.match(readFileSync(join('.github/workflows', m[2]), 'utf8'), /^  workflow_dispatch:\s*$/m, `${m[2]} must keep workflow_dispatch`);
    assert.match(worker, /ref: 'main'/);
    assert.doesNotMatch(worker, /console\.|github_pat_|ghp_/, 'no logging, no key in the file');
  });

  it('the test workflow, which runs for pull requests, gets no secrets', () => {
    assert.doesNotMatch(readFileSync('.github/workflows/test.yml', 'utf8'), /secrets\./);
  });

  it('the site list is valid', () => {
    const { sites } = JSON.parse(readFileSync('sites.json', 'utf8'));
    assert.ok(sites.length >= 1);
    const urls = new Set();
    for (const s of sites) {
      assert.ok(s.name && /^https:\/\//.test(s.url), JSON.stringify(s));
      assert.ok(!urls.has(s.url), `duplicate ${s.url}`);
      urls.add(s.url);
    }
  });
});
