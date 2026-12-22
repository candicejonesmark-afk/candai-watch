import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { FROM_MINUTE, UNTIL_MINUTE, dailyDue, main } from '../daily-due.mjs';

const at = (iso) => new Date(iso);
const outFile = () => join(mkdtempSync(join(tmpdir(), 'daily-due-')), 'out');

describe('when the daily checks start (daily-due.mjs)', () => {
  it('is due from 07:45:00 to 07:59:59 UTC, and only then', () => {
    assert.equal(FROM_MINUTE, 465);
    assert.equal(UNTIL_MINUTE, 480);
    assert.equal(dailyDue(at('2026-12-22T07:44:59.999Z')), false);
    assert.equal(dailyDue(at('2026-12-22T07:45:00.000Z')), true);
    assert.equal(dailyDue(at('2026-12-22T07:47:25Z')), true);
    assert.equal(dailyDue(at('2026-12-22T07:59:59.999Z')), true);
    assert.equal(dailyDue(at('2026-12-22T08:00:00.000Z')), false);
    assert.equal(dailyDue(at('2026-12-22T19:47:00Z')), false); // same minutes, other half of the day
    assert.equal(dailyDue(at('2026-12-22T06:47:00Z')), false);
    assert.equal(dailyDue(at('2026-12-22T00:00:00Z')), false);
  });

  it('goes by UTC, so UK summer time or the machine\'s own time zone does not move it', () => {
    const was = process.env.TZ;
    try {
      for (const tz of ['UTC', 'Europe/London', 'Asia/Kolkata', 'America/New_York']) {
        process.env.TZ = tz;
        assert.equal(dailyDue(at('2026-07-01T07:47:00Z')), true, tz); // 08:47 in the UK
        assert.equal(dailyDue(at('2026-07-01T08:47:00+01:00')), true, tz);
        assert.equal(dailyDue(at('2026-07-01T07:47:00+01:00')), false, tz); // 06:47 UTC
        assert.equal(dailyDue(at('2026-12-22T07:59:00Z')), true, tz);
        assert.equal(dailyDue(at('2026-12-22T08:15:00Z')), false, tz);
      }
    } finally {
      if (was === undefined) delete process.env.TZ;
      else process.env.TZ = was;
    }
  });

  it('exactly one of the timer\'s 96 starts a day is due, even when a start reaches GitHub up to 12 minutes late', () => {
    for (const lagSeconds of [0, 25, 387, 600, 779]) {
      const due = [];
      for (let h = 0; h < 24; h++) {
        for (const m of [2, 17, 32, 47]) {
          const start = new Date(Date.UTC(2026, 11, 22, h, m) + lagSeconds * 1000);
          if (dailyDue(start)) due.push(`${h}:${m}`);
        }
      }
      assert.deepEqual(due, ['7:47'], `lag ${lagSeconds}s`);
    }
  });

  it('a start by the timer or by hand at 07:47 writes daily=true; GitHub\'s own timer never does', () => {
    const file = outFile();
    const lines = [];
    main({ now: at('2026-12-22T07:47:25Z'), event: 'workflow_dispatch', byHand: 'false', output: file, log: (l) => lines.push(l) });
    main({ now: at('2026-12-22T07:47:25Z'), event: 'schedule', byHand: '', output: file, log: (l) => lines.push(l) });
    main({ now: at('2026-12-22T07:52:00Z'), event: 'schedule', byHand: 'true', output: file, log: (l) => lines.push(l) });
    assert.equal(readFileSync(file, 'utf8'), 'daily=true\ndaily=false\ndaily=false\n');
    assert.deepEqual(lines, ['Starting the daily checks after this run.', 'Not the time for the daily checks.', 'Not the time for the daily checks.']);
  });

  it('no other event starts them, even at 07:47 with "daily" ticked', () => {
    const file = outFile();
    for (const event of ['push', 'pull_request', 'workflow_run', '', undefined]) {
      main({ now: at('2026-12-22T07:47:25Z'), event, byHand: 'true', output: file, log: () => {} });
    }
    assert.equal(readFileSync(file, 'utf8'), 'daily=false\n'.repeat(5));
  });

  it('a start by hand with "daily" ticked writes daily=true at any time; unticked it waits for 07:45', () => {
    const file = outFile();
    main({ now: at('2026-12-22T12:00:00Z'), event: 'workflow_dispatch', byHand: 'true', output: file, log: () => {} });
    main({ now: at('2026-12-22T12:00:00Z'), event: 'workflow_dispatch', byHand: 'false', output: file, log: () => {} });
    main({ now: at('2026-12-22T12:00:00Z'), event: 'workflow_dispatch', byHand: undefined, output: file, log: () => {} });
    main({ now: at('2026-12-22T12:00:00Z'), event: 'workflow_dispatch', byHand: 'TRUE', output: file, log: () => {} });
    assert.equal(readFileSync(file, 'utf8'), 'daily=true\ndaily=false\ndaily=false\ndaily=false\n');
  });

  it('keeps what the output file already holds, and writes nothing when there is no output file', () => {
    const file = outFile();
    writeFileSync(file, 'other=1\n');
    assert.equal(main({ now: at('2026-12-22T07:47:00Z'), event: 'workflow_dispatch', output: file, log: () => {} }), 0);
    assert.equal(readFileSync(file, 'utf8'), 'other=1\ndaily=true\n');
    const lines = [];
    assert.equal(main({ now: at('2026-12-22T07:47:00Z'), event: 'workflow_dispatch', output: '', log: (l) => lines.push(l) }), 0);
    assert.deepEqual(lines, ['Starting the daily checks after this run.']);
  });

  it('as the workflow runs it: reads the event, the "daily" box and the output file from its environment', () => {
    const run = (env) => {
      const file = outFile();
      const r = spawnSync(process.execPath, [resolve('daily-due.mjs')], {
        env: { PATH: process.env.PATH, GITHUB_OUTPUT: file, ...env },
        encoding: 'utf8',
        timeout: 30_000,
      });
      return { status: r.status, out: `${r.stdout}${r.stderr}`, written: existsSync(file) ? readFileSync(file, 'utf8') : null };
    };
    const ticked = run({ GITHUB_EVENT_NAME: 'workflow_dispatch', START_DAILY: 'true' });
    assert.equal(ticked.status, 0, ticked.out);
    assert.equal(ticked.written, 'daily=true\n');
    const github = run({ GITHUB_EVENT_NAME: 'schedule', START_DAILY: '' });
    assert.equal(github.status, 0, github.out);
    assert.equal(github.written, 'daily=false\n');
    const nothing = run({});
    assert.equal(nothing.status, 0, nothing.out);
    assert.equal(nothing.written, 'daily=false\n');
  });
});
