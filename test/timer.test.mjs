import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import worker from '../timer/worker.mjs';

const URL_ = 'https://api.github.com/repos/candicejonesmark-afk/candai-watch/actions/workflows/watch.yml/dispatches';
const TOKEN = 'github_pat_TESTONLY1234567890';
const real = { fetch: globalThis.fetch, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };

let calls;
let waits;
let cleared;

/** answers: list of numbers (HTTP status) or Error (network failure), used in order. */
function github(...answers) {
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    const a = answers.shift();
    if (a === undefined) throw new Error('more requests than expected');
    if (a instanceof Error) throw a;
    return new Response(a === 204 ? null : '{}', { status: a });
  };
}

beforeEach(() => {
  calls = [];
  waits = [];
  cleared = 0;
  // The 10-second wait before a second try runs at once; the 15-second request time limit never fires.
  globalThis.setTimeout = (fn, ms) => {
    waits.push(ms);
    if (ms !== 15_000) queueMicrotask(fn);
    return { ms };
  };
  globalThis.clearTimeout = () => { cleared++; };
});
afterEach(() => Object.assign(globalThis, real));

const tick = (env = { GITHUB_TOKEN: TOKEN }) => worker.scheduled({}, env, {});

describe('outside timer (Cloudflare Worker)', () => {
  it('asks GitHub to run watch.yml on main, with the key, once', async () => {
    github(204);
    await tick();
    assert.equal(calls.length, 1);
    const { url, init } = calls[0];
    assert.equal(url, URL_);
    assert.equal(init.method, 'POST');
    assert.deepEqual(JSON.parse(init.body), { ref: 'main' });
    assert.equal(init.headers.authorization, `Bearer ${TOKEN}`);
    assert.equal(init.headers.accept, 'application/vnd.github+json');
    assert.equal(init.headers['x-github-api-version'], '2022-11-28');
    assert.ok(init.headers['user-agent']);
    assert.ok(init.signal instanceof AbortSignal);
    assert.deepEqual(waits, [15_000]);
    assert.equal(cleared, 1);
  });
  it('a 200 answer with run details also counts as started', async () => {
    github(200);
    await tick();
    assert.equal(calls.length, 1);
  });
  it('fails clearly, without asking GitHub, when the key is not set', async () => {
    github();
    for (const env of [{}, { GITHUB_TOKEN: '' }]) {
      await assert.rejects(tick(env), /GITHUB_TOKEN is not set/);
    }
    assert.equal(calls.length, 0);
  });
  it('a wrong or expired key fails at once, saying what to do', async () => {
    github(401);
    await assert.rejects(tick(), /HTTP 401: the GitHub key is wrong or has run out/);
    assert.equal(calls.length, 1);
  });
  it('a key without the right access fails at once', async () => {
    for (const status of [403, 404]) {
      calls = [];
      github(status);
      await assert.rejects(tick(), /cannot start this workflow/);
      assert.equal(calls.length, 1);
    }
  });
  it('busy or a server error is tried once more after 10 seconds', async () => {
    for (const first of [429, 500, 503]) {
      calls = [];
      waits = [];
      github(first, 204);
      await tick();
      assert.equal(calls.length, 2, String(first));
      assert.deepEqual(waits, [15_000, 10_000, 15_000]);
    }
  });
  it('two server errors in a row fail the run (Cloudflare shows it under Trigger Events)', async () => {
    github(502, 500);
    await assert.rejects(tick(), /HTTP 500/);
    assert.equal(calls.length, 2);
  });
  it('no answer is tried once more; twice is a failure', async () => {
    github(new TypeError('fetch failed'), 204);
    await tick();
    assert.equal(calls.length, 2);
    calls = [];
    github(new TypeError('fetch failed'), new TypeError('fetch failed'));
    await assert.rejects(tick(), /GitHub did not answer, twice/);
    assert.equal(calls.length, 2);
  });
  it('never puts the key in an error message', async () => {
    for (const answers of [[401], [403], [500, 500], [new TypeError(`bad ${TOKEN}`), new TypeError(`bad ${TOKEN}`)]]) {
      calls = [];
      github(...answers);
      await assert.rejects(tick(), (e) => !String(e.message).includes(TOKEN) && !String(e.stack).includes(TOKEN));
    }
  });
  it('its web address serves nothing and asks GitHub for nothing', async () => {
    github();
    const res = await worker.fetch(new Request('https://candai-watch-timer.example.workers.dev/'), {}, {});
    assert.equal(res.status, 404);
    assert.equal(calls.length, 0);
  });
});
