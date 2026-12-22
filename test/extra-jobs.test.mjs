import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawnSync } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { API_TIMEOUT_MS, DAILY, KEEPALIVE, dailyDue, keepaliveDue, main, startedAt } from '../extra-jobs.mjs';

const at = (iso) => new Date(iso);
const outFile = () => join(mkdtempSync(join(tmpdir(), 'extra-jobs-')), 'out');
const noFetch = async () => { throw new Error('the test must not reach the network'); };
// main() without a key, so it goes by the time given (unless a test gives a key and a fake GitHub).
const decide = (opts) => main({ token: '', repo: '', runId: '', attempt: '', fetchImpl: noFetch, ...opts });

/** A fake GitHub API that answers one run's details. */
function fakeGitHub(answer) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    return typeof answer === 'function' ? answer() : answer;
  };
  return { calls, fetchImpl };
}
const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
// 28 Dec 2026 is a Monday; 22 Dec 2026 a Tuesday.
const MONDAY = '2026-12-28';
const TUESDAY = '2026-12-22';

/** The outside timer's starts in one day (UTC), each reaching GitHub lagSeconds late. */
function timerStarts(day, lagSeconds) {
  const [y, mo, d] = day.split('-').map(Number);
  const starts = [];
  for (let h = 0; h < 24; h++) {
    for (const m of [2, 17, 32, 47]) starts.push(new Date(Date.UTC(y, mo - 1, d, h, m) + lagSeconds * 1000));
  }
  return starts;
}

function withTimeZones(fn) {
  const was = process.env.TZ;
  try {
    for (const tz of ['UTC', 'Europe/London', 'Asia/Kolkata', 'America/New_York', 'Pacific/Honolulu', 'Pacific/Kiritimati']) {
      process.env.TZ = tz;
      fn(tz);
    }
  } finally {
    if (was === undefined) delete process.env.TZ;
    else process.env.TZ = was;
  }
}

describe('which extra jobs a watch run starts (extra-jobs.mjs)', () => {
  it('the daily checks are due every day from 07:45:00 to 07:59:59 UTC, and only then', () => {
    assert.deepEqual(DAILY, { from: 465, until: 480 });
    assert.equal(dailyDue(at(`${TUESDAY}T07:44:59.999Z`)), false);
    assert.equal(dailyDue(at(`${TUESDAY}T07:45:00.000Z`)), true);
    assert.equal(dailyDue(at(`${TUESDAY}T07:47:25Z`)), true);
    assert.equal(dailyDue(at(`${TUESDAY}T07:59:59.999Z`)), true);
    assert.equal(dailyDue(at(`${TUESDAY}T08:00:00.000Z`)), false);
    assert.equal(dailyDue(at(`${TUESDAY}T19:47:00Z`)), false); // same minutes, other half of the day
    assert.equal(dailyDue(at(`${TUESDAY}T06:47:00Z`)), false);
    assert.equal(dailyDue(at(`${MONDAY}T07:47:00Z`)), true);
  });

  it('the keepalive is due on Mondays from 08:15:00 to 08:29:59 UTC, and only then', () => {
    assert.deepEqual(KEEPALIVE, { weekday: 1, from: 495, until: 510 });
    assert.equal(keepaliveDue(at(`${MONDAY}T08:14:59.999Z`)), false);
    assert.equal(keepaliveDue(at(`${MONDAY}T08:15:00.000Z`)), true);
    assert.equal(keepaliveDue(at(`${MONDAY}T08:17:25Z`)), true);
    assert.equal(keepaliveDue(at(`${MONDAY}T08:29:59.999Z`)), true);
    assert.equal(keepaliveDue(at(`${MONDAY}T08:30:00.000Z`)), false);
    assert.equal(keepaliveDue(at(`${MONDAY}T20:17:00Z`)), false);
    assert.equal(keepaliveDue(at(`${TUESDAY}T08:17:00Z`)), false);
    assert.equal(keepaliveDue(at('2026-12-27T08:17:00Z')), false); // Sunday
  });

  it('goes by UTC, so UK summer time or the machine\'s own time zone does not move it', () => {
    withTimeZones((tz) => {
      assert.equal(dailyDue(at('2026-07-01T07:47:00Z')), true, tz); // 08:47 in the UK
      assert.equal(dailyDue(at('2026-07-01T08:47:00+01:00')), true, tz);
      assert.equal(dailyDue(at('2026-07-01T07:47:00+01:00')), false, tz); // 06:47 UTC
      assert.equal(dailyDue(at(`${TUESDAY}T07:59:00Z`)), true, tz);
      assert.equal(dailyDue(at(`${TUESDAY}T08:15:00Z`)), false, tz);
      // Monday 08:17 UTC is Monday evening in Kiritimati (UTC+14), still Sunday evening in Honolulu (UTC-10).
      assert.equal(keepaliveDue(at('2026-07-06T08:17:00Z')), true, tz);
      assert.equal(keepaliveDue(at(`${MONDAY}T08:20:00Z`)), true, tz);
      assert.equal(keepaliveDue(at('2026-12-29T08:20:00+14:00')), false, tz); // Monday 18:20 UTC
      assert.equal(keepaliveDue(at('2026-12-28T03:20:00-05:00')), true, tz); // Monday 08:20 UTC
    });
  });

  it('exactly one timer start a day starts the daily checks, and one a week the keepalive, even up to 12 minutes late', () => {
    for (const lagSeconds of [0, 25, 387, 600, 779]) {
      let keepalives = [];
      for (const day of ['2026-12-28', '2026-12-29', '2026-12-30', '2026-12-31', '2027-01-01', '2027-01-02', '2027-01-03']) {
        const starts = timerStarts(day, lagSeconds);
        assert.equal(starts.length, 96);
        const daily = starts.filter(dailyDue).map((s) => s.toISOString().slice(11, 16));
        assert.equal(daily.length, 1, `${day} lag ${lagSeconds}s: ${daily}`);
        assert.ok(daily[0].startsWith('07:4') || daily[0].startsWith('07:5'), daily[0]);
        keepalives = keepalives.concat(starts.filter(keepaliveDue).map((s) => s.toISOString().slice(0, 16)));
      }
      assert.equal(keepalives.length, 1, `lag ${lagSeconds}s: ${keepalives}`);
      assert.ok(keepalives[0].startsWith('2026-12-28T08:'), keepalives[0]);
    }
  });

  it('a timer start in a window writes true for that job; GitHub\'s own timer never does', async () => {
    const file = outFile();
    const lines = [];
    const log = (l) => lines.push(l);
    await decide({ now: at(`${MONDAY}T07:47:25Z`), event: 'workflow_dispatch', daily: 'false', keepalive: 'false', output: file, log });
    await decide({ now: at(`${MONDAY}T08:17:25Z`), event: 'workflow_dispatch', daily: 'false', keepalive: 'false', output: file, log });
    await decide({ now: at(`${MONDAY}T07:47:25Z`), event: 'schedule', daily: '', keepalive: '', output: file, log });
    await decide({ now: at(`${MONDAY}T08:17:25Z`), event: 'schedule', daily: 'true', keepalive: 'true', output: file, log });
    assert.equal(readFileSync(file, 'utf8'), [
      'daily=true', 'keepalive=false',
      'daily=false', 'keepalive=true',
      'daily=false', 'keepalive=false',
      'daily=false', 'keepalive=false', '',
    ].join('\n'));
    assert.deepEqual(lines, [
      'Going by 2026-12-28 07:47 UTC.', 'Starting the daily checks after the uptime check.', 'Not the time for the keepalive.',
      'Going by 2026-12-28 08:17 UTC.', 'Not the time for the daily checks.', 'Switching both workflows on again after the uptime check.',
      'Not the time for the daily checks.', 'Not the time for the keepalive.',
      'Not the time for the daily checks.', 'Not the time for the keepalive.',
    ]);
  });

  it('no other event starts them, even in their windows with the boxes ticked', async () => {
    const file = outFile();
    for (const event of ['push', 'pull_request', 'pull_request_target', 'workflow_run', 'repository_dispatch', '', undefined]) {
      await decide({ now: at(`${MONDAY}T07:47:25Z`), event, daily: 'true', keepalive: 'true', output: file, log: () => {} });
      await decide({ now: at(`${MONDAY}T08:17:25Z`), event, daily: 'true', keepalive: 'true', output: file, log: () => {} });
    }
    assert.equal(readFileSync(file, 'utf8'), 'daily=false\nkeepalive=false\n'.repeat(14));
  });

  it('a start by hand with a box ticked starts that job at any time; unticked it waits for its window', async () => {
    const file = outFile();
    const noon = at(`${TUESDAY}T12:00:00Z`);
    await decide({ now: noon, event: 'workflow_dispatch', daily: 'true', keepalive: 'false', output: file, log: () => {} });
    await decide({ now: noon, event: 'workflow_dispatch', daily: 'false', keepalive: 'true', output: file, log: () => {} });
    await decide({ now: noon, event: 'workflow_dispatch', daily: 'false', keepalive: 'false', output: file, log: () => {} });
    await decide({ now: noon, event: 'workflow_dispatch', daily: undefined, keepalive: undefined, output: file, log: () => {} });
    await decide({ now: noon, event: 'workflow_dispatch', daily: 'TRUE', keepalive: '1', output: file, log: () => {} });
    assert.equal(readFileSync(file, 'utf8'), [
      'daily=true', 'keepalive=false',
      'daily=false', 'keepalive=true',
      'daily=false', 'keepalive=false',
      'daily=false', 'keepalive=false',
      'daily=false', 'keepalive=false', '',
    ].join('\n'));
  });

  it('keeps what the output file already holds, and writes nothing when there is no output file', async () => {
    const file = outFile();
    writeFileSync(file, 'other=1\n');
    assert.equal(await decide({ now: at(`${TUESDAY}T07:47:00Z`), event: 'workflow_dispatch', output: file, log: () => {} }), 0);
    assert.equal(readFileSync(file, 'utf8'), 'other=1\ndaily=true\nkeepalive=false\n');
    const lines = [];
    assert.equal(await decide({ now: at(`${TUESDAY}T07:47:00Z`), event: 'workflow_dispatch', output: '', log: (l) => lines.push(l) }), 0);
    assert.deepEqual(lines, ['Going by 2026-12-22 07:47 UTC.', 'Starting the daily checks after the uptime check.', 'Not the time for the keepalive.']);
  });

  it('goes by when GitHub received the start (the run\'s created_at), so a long wait for a machine does not miss the window', async () => {
    const gh = fakeGitHub(json({ id: 123, created_at: `${TUESDAY}T07:47:25Z` }));
    const file = outFile();
    const lines = [];
    // The job only got a machine at 08:05, 18 minutes after the timer's 07:47 start reached GitHub.
    await main({ now: at(`${TUESDAY}T08:05:00Z`), event: 'workflow_dispatch', repo: 'o/r', runId: '123', attempt: '1', token: 'tok-secret', output: file, fetchImpl: gh.fetchImpl, log: (l) => lines.push(l) });
    assert.equal(readFileSync(file, 'utf8'), 'daily=true\nkeepalive=false\n');
    assert.equal(gh.calls.length, 1);
    assert.equal(gh.calls[0].url, 'https://api.github.com/repos/o/r/actions/runs/123');
    assert.equal(gh.calls[0].init.headers.authorization, 'Bearer tok-secret');
    assert.equal(gh.calls[0].init.method, undefined); // a plain GET
    assert.ok(gh.calls[0].init.signal, 'with a time limit');
    assert.equal(gh.calls[0].init.redirect, 'error', 'an answer that sends it elsewhere is not followed');
    assert.ok(lines.includes('Going by 2026-12-22 07:47 UTC.'), lines.join('\n'));
    assert.ok(!lines.join('\n').includes('tok-secret'));
    // The same for the Monday keepalive: received at 08:17, a machine only at 08:40.
    const monday = fakeGitHub(json({ created_at: `${MONDAY}T08:17:25Z` }));
    const file2 = outFile();
    await main({ now: at(`${MONDAY}T08:40:00Z`), event: 'workflow_dispatch', repo: 'o/r', runId: '7', attempt: '1', token: 'tok', output: file2, fetchImpl: monday.fetchImpl, log: () => {} });
    assert.equal(readFileSync(file2, 'utf8'), 'daily=false\nkeepalive=true\n');
  });

  it('sends nothing when this run\'s name, number or key looks odd, and never prints the key', async () => {
    const now = at(`${TUESDAY}T07:50:00Z`);
    const odd = [{ token: 'tok\nsecret' }, { token: 'tok secret' }, { token: 'tok\u0000secret' }, { token: 'tok:secret' },
      { repo: 'o/r/../x' }, { repo: 'evil.example' }, { repo: 'o/r?x=1' }, { runId: '12a' }, { runId: '../1' }, { runId: '1 2' }];
    for (const change of odd) {
      const gh = fakeGitHub(json({ created_at: `${TUESDAY}T07:47:25Z` }));
      const lines = [];
      const args = { repo: 'o/r', runId: '123', attempt: '1', token: 'tok', now, fetchImpl: gh.fetchImpl, log: (l) => lines.push(l), ...change };
      assert.equal(await startedAt(args), now, JSON.stringify(change));
      assert.equal(gh.calls.length, 0, JSON.stringify(change));
      assert.deepEqual(lines, ["::warning::This run's name, number or key looks odd, so the time now is used."], JSON.stringify(change));
    }
    // Plain values of the kinds GitHub uses still ask.
    const gh = fakeGitHub(json({ created_at: `${TUESDAY}T07:47:25Z` }));
    await startedAt({ repo: 'my-org.x/repo_name-2', runId: '51019311965', attempt: '1', token: 'ghs_AbC123', now, fetchImpl: gh.fetchImpl, log: () => {} });
    assert.equal(gh.calls.length, 1);
  });

  it('a start by GitHub\'s own timer does not ask GitHub at all', async () => {
    const file = outFile();
    const gh = fakeGitHub(json({ created_at: `${TUESDAY}T07:47:25Z` }));
    const lines = [];
    await main({ now: at(`${TUESDAY}T07:47:00Z`), event: 'schedule', repo: 'o/r', runId: '123', attempt: '1', token: 'tok', output: file, fetchImpl: gh.fetchImpl, log: (l) => lines.push(l) });
    assert.equal(readFileSync(file, 'utf8'), 'daily=false\nkeepalive=false\n');
    assert.equal(gh.calls.length, 0);
    assert.ok(!lines.some((l) => l.startsWith('::warning::')));
  });

  it('a re-run goes by the time now, not by when the first attempt was started', async () => {
    const gh = fakeGitHub(json({ created_at: `${TUESDAY}T07:47:25Z` }));
    const noon = at(`${TUESDAY}T12:00:00Z`);
    assert.equal(await startedAt({ repo: 'o/r', runId: '123', attempt: '2', token: 'tok', now: noon, fetchImpl: gh.fetchImpl }), noon);
    assert.equal(gh.calls.length, 0);
    const file = outFile();
    await main({ now: noon, event: 'workflow_dispatch', repo: 'o/r', runId: '123', attempt: '2', token: 'tok', output: file, fetchImpl: gh.fetchImpl, log: () => {} });
    assert.equal(readFileSync(file, 'utf8'), 'daily=false\nkeepalive=false\n');
  });

  it('without a key, the repo or the run number it goes by the time now and asks nothing', async () => {
    const now = at(`${TUESDAY}T07:50:00Z`);
    for (const missing of [{ token: '' }, { repo: '' }, { runId: '' }, { attempt: '' }, { token: undefined }]) {
      const gh = fakeGitHub(json({ created_at: `${TUESDAY}T07:47:25Z` }));
      const lines = [];
      const args = { repo: 'o/r', runId: '123', attempt: '1', token: 'tok', now, fetchImpl: gh.fetchImpl, log: (l) => lines.push(l), ...missing };
      assert.equal(await startedAt(args), now, JSON.stringify(missing));
      assert.equal(gh.calls.length, 0, JSON.stringify(missing));
      assert.deepEqual(lines, [], JSON.stringify(missing));
    }
  });

  it('if GitHub cannot say, it goes by the time now and warns in the run log, without the key', async () => {
    const now = at(`${TUESDAY}T07:50:00Z`);
    const cases = [
      [() => json({ message: 'Resource not accessible by integration' }, 403), /GitHub answered HTTP 403/],
      [() => json({}, 500), /GitHub answered HTTP 500/],
      [() => { throw Object.assign(new Error('fetch failed'), { cause: { code: 'ECONNRESET' } }); }, /connection reset/],
      [() => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); }, new RegExp(`no answer within ${API_TIMEOUT_MS / 1000} seconds`)],
      [() => new Response('not json', { status: 200 }), /\(/],
      [() => json({ id: 1 }), /no usable start time/],
      [() => json({ created_at: 'yesterday' }), /no usable start time/],
      [() => json({ created_at: `${TUESDAY}T07:52:00Z` }), /no usable start time/], // 2 minutes in the future
      [() => json({ created_at: '2026-12-20T07:47:00Z' }), /no usable start time/], // 2 days ago
      [() => json(null), /no usable start time/],
    ];
    for (const [answer, why] of cases) {
      const lines = [];
      const gh = fakeGitHub(answer);
      const got = await startedAt({ repo: 'o/r', runId: '123', attempt: '1', token: 'tok-secret', now, fetchImpl: gh.fetchImpl, log: (l) => lines.push(l) });
      assert.equal(got, now, String(why));
      assert.equal(lines.length, 1, String(why));
      assert.match(lines[0], /^::warning::Could not read when this run was started \(/);
      assert.match(lines[0], why);
      assert.match(lines[0], /, so the time now is used\.$/);
      assert.ok(!lines[0].includes('tok-secret'));
    }
  });

  it('a start time up to a minute ahead of this machine\'s clock still counts (clocks differ a little)', async () => {
    const now = at(`${TUESDAY}T07:47:00Z`);
    const gh = fakeGitHub(json({ created_at: `${TUESDAY}T07:47:50Z` }));
    assert.equal((await startedAt({ repo: 'o/r', runId: '1', attempt: '1', token: 'tok', now, fetchImpl: gh.fetchImpl, log: () => {} })).toISOString(), `${TUESDAY}T07:47:50.000Z`);
    const old = fakeGitHub(json({ created_at: `${TUESDAY}T00:00:00Z` }));
    assert.equal((await startedAt({ repo: 'o/r', runId: '1', attempt: '1', token: 'tok', now, fetchImpl: old.fetchImpl, log: () => {} })).toISOString(), `${TUESDAY}T00:00:00.000Z`);
  });

  it('as the workflow runs it: asks GitHub (GITHUB_API_URL) with GITHUB_TOKEN for this run (GITHUB_REPOSITORY, GITHUB_RUN_ID), first attempts only', async () => {
    // The most recent 07:47:25 UTC: always within the last day, and always inside the daily window.
    const now = Date.now();
    let start = new Date(now);
    start.setUTCHours(7, 47, 25, 0);
    if (start.getTime() > now) start = new Date(start.getTime() - 86_400_000);
    const seen = [];
    const server = createServer((req, res) => {
      seen.push({ url: req.url, auth: req.headers.authorization, method: req.method });
      if (req.url === '/repos/o/r/actions/runs/43') {
        res.writeHead(302, { location: '/repos/o/r/actions/runs/42' });
        res.end();
        return;
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ id: 42, created_at: start.toISOString() }));
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const api = `http://127.0.0.1:${server.address().port}`;
    const run = (env) => new Promise((done) => {
      const file = outFile();
      execFile(process.execPath, [resolve('extra-jobs.mjs')], {
        env: { PATH: process.env.PATH, GITHUB_OUTPUT: file, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_API_URL: api, GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '42', GITHUB_TOKEN: 'tok-secret', ...env },
        timeout: 30_000,
      }, (err, stdout, stderr) => done({ code: err ? err.code : 0, out: `${stdout}${stderr}`, written: existsSync(file) ? readFileSync(file, 'utf8') : null }));
    });
    try {
      const first = await run({ GITHUB_RUN_ATTEMPT: '1' });
      assert.equal(first.code, 0, first.out);
      assert.equal(first.written, 'daily=true\nkeepalive=false\n', first.out);
      assert.deepEqual(seen, [{ url: '/repos/o/r/actions/runs/42', auth: 'Bearer tok-secret', method: 'GET' }]);
      assert.ok(!first.out.includes('tok-secret'));
      // A re-run goes by the time now and asks nothing.
      const again = await run({ GITHUB_RUN_ATTEMPT: '2' });
      assert.equal(again.code, 0, again.out);
      assert.equal(seen.length, 1);
      // An answer that sends it elsewhere is not followed: the time now is used, with a warning.
      const moved = await run({ GITHUB_RUN_ATTEMPT: '1', GITHUB_RUN_ID: '43' });
      assert.equal(moved.code, 0, moved.out);
      assert.deepEqual(seen.map((s) => s.url), ['/repos/o/r/actions/runs/42', '/repos/o/r/actions/runs/43']);
      assert.match(moved.out, /::warning::Could not read when this run was started/);
      assert.match(moved.written, /^daily=(true|false)\nkeepalive=(true|false)\n$/);
      assert.ok(!moved.out.includes('tok-secret'));
    } finally {
      server.close();
    }
  });

  it('as the workflow runs it: reads the event, both boxes and the output file from its environment', () => {
    const run = (env) => {
      const file = outFile();
      const r = spawnSync(process.execPath, [resolve('extra-jobs.mjs')], {
        env: { PATH: process.env.PATH, GITHUB_OUTPUT: file, ...env },
        encoding: 'utf8',
        timeout: 30_000,
      });
      return { status: r.status, out: `${r.stdout}${r.stderr}`, written: existsSync(file) ? readFileSync(file, 'utf8') : null };
    };
    const both = run({ GITHUB_EVENT_NAME: 'workflow_dispatch', START_DAILY: 'true', START_KEEPALIVE: 'true' });
    assert.equal(both.status, 0, both.out);
    assert.equal(both.written, 'daily=true\nkeepalive=true\n');
    // Each box goes to its own job. Only the ticked job is checked, so the time the test runs at does not matter.
    const daily = run({ GITHUB_EVENT_NAME: 'workflow_dispatch', START_DAILY: 'true', START_KEEPALIVE: 'false' });
    assert.match(daily.written, /^daily=true\n/);
    const keepalive = run({ GITHUB_EVENT_NAME: 'workflow_dispatch', START_DAILY: 'false', START_KEEPALIVE: 'true' });
    assert.match(keepalive.written, /\nkeepalive=true\n$/);
    const github = run({ GITHUB_EVENT_NAME: 'schedule', START_DAILY: '', START_KEEPALIVE: '' });
    assert.equal(github.status, 0, github.out);
    assert.equal(github.written, 'daily=false\nkeepalive=false\n');
    const nothing = run({});
    assert.equal(nothing.status, 0, nothing.out);
    assert.equal(nothing.written, 'daily=false\nkeepalive=false\n');
  });
});
