import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, existsSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { decide, describeError, duration, fitBody, markHandled, messages, ntfyTitle, oneLine, probe, probeOnce, readTopic, run, sendNtfy } from '../check.mjs';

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

  it('only the keepalive job can write anything, and only to Actions', () => {
    const writes = [];
    for (const f of workflows) {
      for (const m of readFileSync(join('.github/workflows', f), 'utf8').matchAll(/^\s*([\w-]+):\s*write\s*$/gm)) writes.push(`${f} ${m[1]}`);
    }
    assert.deepEqual(writes, ['watch.yml actions']);
    const watch = readFileSync('.github/workflows/watch.yml', 'utf8');
    assert.ok(watch.indexOf('actions: write') > watch.indexOf('\n  keepalive:'), 'the write permission sits in the keepalive job');
    assert.doesNotMatch(watch, /write-all/);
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
