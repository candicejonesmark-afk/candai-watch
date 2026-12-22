import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { DAILY, KEEPALIVE, dailyDue, keepaliveDue, main } from '../extra-jobs.mjs';

const at = (iso) => new Date(iso);
const outFile = () => join(mkdtempSync(join(tmpdir(), 'extra-jobs-')), 'out');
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

  it('a timer start in a window writes true for that job; GitHub\'s own timer never does', () => {
    const file = outFile();
    const lines = [];
    const log = (l) => lines.push(l);
    main({ now: at(`${MONDAY}T07:47:25Z`), event: 'workflow_dispatch', daily: 'false', keepalive: 'false', output: file, log });
    main({ now: at(`${MONDAY}T08:17:25Z`), event: 'workflow_dispatch', daily: 'false', keepalive: 'false', output: file, log });
    main({ now: at(`${MONDAY}T07:47:25Z`), event: 'schedule', daily: '', keepalive: '', output: file, log });
    main({ now: at(`${MONDAY}T08:17:25Z`), event: 'schedule', daily: 'true', keepalive: 'true', output: file, log });
    assert.equal(readFileSync(file, 'utf8'), [
      'daily=true', 'keepalive=false',
      'daily=false', 'keepalive=true',
      'daily=false', 'keepalive=false',
      'daily=false', 'keepalive=false', '',
    ].join('\n'));
    assert.deepEqual(lines, [
      'Starting the daily checks after the uptime check.', 'Not the time for the keepalive.',
      'Not the time for the daily checks.', 'Switching both workflows on again after the uptime check.',
      'Not the time for the daily checks.', 'Not the time for the keepalive.',
      'Not the time for the daily checks.', 'Not the time for the keepalive.',
    ]);
  });

  it('no other event starts them, even in their windows with the boxes ticked', () => {
    const file = outFile();
    for (const event of ['push', 'pull_request', 'pull_request_target', 'workflow_run', 'repository_dispatch', '', undefined]) {
      main({ now: at(`${MONDAY}T07:47:25Z`), event, daily: 'true', keepalive: 'true', output: file, log: () => {} });
      main({ now: at(`${MONDAY}T08:17:25Z`), event, daily: 'true', keepalive: 'true', output: file, log: () => {} });
    }
    assert.equal(readFileSync(file, 'utf8'), 'daily=false\nkeepalive=false\n'.repeat(14));
  });

  it('a start by hand with a box ticked starts that job at any time; unticked it waits for its window', () => {
    const file = outFile();
    const noon = at(`${TUESDAY}T12:00:00Z`);
    main({ now: noon, event: 'workflow_dispatch', daily: 'true', keepalive: 'false', output: file, log: () => {} });
    main({ now: noon, event: 'workflow_dispatch', daily: 'false', keepalive: 'true', output: file, log: () => {} });
    main({ now: noon, event: 'workflow_dispatch', daily: 'false', keepalive: 'false', output: file, log: () => {} });
    main({ now: noon, event: 'workflow_dispatch', daily: undefined, keepalive: undefined, output: file, log: () => {} });
    main({ now: noon, event: 'workflow_dispatch', daily: 'TRUE', keepalive: '1', output: file, log: () => {} });
    assert.equal(readFileSync(file, 'utf8'), [
      'daily=true', 'keepalive=false',
      'daily=false', 'keepalive=true',
      'daily=false', 'keepalive=false',
      'daily=false', 'keepalive=false',
      'daily=false', 'keepalive=false', '',
    ].join('\n'));
  });

  it('keeps what the output file already holds, and writes nothing when there is no output file', () => {
    const file = outFile();
    writeFileSync(file, 'other=1\n');
    assert.equal(main({ now: at(`${TUESDAY}T07:47:00Z`), event: 'workflow_dispatch', output: file, log: () => {} }), 0);
    assert.equal(readFileSync(file, 'utf8'), 'other=1\ndaily=true\nkeepalive=false\n');
    const lines = [];
    assert.equal(main({ now: at(`${TUESDAY}T07:47:00Z`), event: 'workflow_dispatch', output: '', log: (l) => lines.push(l) }), 0);
    assert.deepEqual(lines, ['Starting the daily checks after the uptime check.', 'Not the time for the keepalive.']);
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
