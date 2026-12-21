// The scripts as the workflow runs them: a failure the script handled itself leaves a marker in
// .alerted/, so the workflow's last-resort alert (failed.mjs) stays quiet.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const runIn = (script, files) => {
  const dir = mkdtempSync(join(tmpdir(), 'entry-'));
  for (const [name, value] of Object.entries(files)) writeFileSync(join(dir, name), JSON.stringify(value));
  const r = spawnSync(process.execPath, [resolve(script)], { cwd: dir, env: { ...process.env, NTFY_TOPIC: '' }, encoding: 'utf8', timeout: 60_000 });
  return { dir, status: r.status, out: `${r.stdout}${r.stderr}` };
};

describe('as the workflow runs them', () => {
  it('the website check leaves a marker when it fails in a way it handles', () => {
    // Nothing listens on port 9 here, so robots.txt cannot be read: a handled failure.
    const r = runIn('site-health.mjs', {
      'site-health.json': { start: 'http://127.0.0.1:9/', hosts: ['127.0.0.1:9'], delayMs: 0, timeoutMs: 1000, maxMinutes: 0.01 },
    });
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /Could not read robots\.txt/);
    assert.ok(existsSync(join(r.dir, '.alerted', 'website')));
  });
  it('the domain check leaves a marker when it fails in a way it handles', () => {
    // A DNS server that refuses every question: every lookup fails, a handled failure.
    const r = runIn('domains.mjs', {
      'domains.json': { certificates: [], warnDays: 14, dns: [{ name: 'example.test', types: ['A'] }], resolvers: ['127.0.0.1:9'], maxSeconds: 20 },
    });
    assert.equal(r.status, 1, r.out);
    assert.match(r.out, /Every DNS lookup failed/);
    assert.ok(existsSync(join(r.dir, '.alerted', 'domains')));
  });
});
