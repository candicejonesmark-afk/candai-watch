import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MESSAGES, main } from '../failed.mjs';

function ntfy(status = 200) {
  const posts = [];
  const fetchImpl = async (url, init) => {
    posts.push({ url: String(url), title: init.headers.Title, body: init.body, priority: init.headers.Priority });
    return new Response('{}', { status });
  };
  return { posts, fetchImpl };
}

describe('last-resort alert (failed.mjs)', () => {
  it('sends the fixed, quiet message for that check, and never prints the topic', async () => {
    const web = ntfy();
    const lines = [];
    assert.equal(await main('website', { topic: 'secret-topic-123', fetchImpl: web.fetchImpl, sleep: async () => {}, log: (l) => lines.push(l) }), 0);
    assert.equal(web.posts.length, 1);
    assert.equal(web.posts[0].url, 'https://ntfy.sh/secret-topic-123');
    assert.equal(web.posts[0].title, MESSAGES.website.title);
    assert.equal(web.posts[0].body, MESSAGES.website.body);
    assert.equal(web.posts[0].priority, 'low');
    assert.ok(!lines.join('\n').includes('secret-topic-123'));
  });
  it('without the topic secret it sends nothing', async () => {
    const web = ntfy();
    assert.equal(await main('domains', { topic: '', fetchImpl: web.fetchImpl, log: () => {} }), 0);
    assert.equal(web.posts.length, 0);
  });
  it('an unknown check name sends nothing and fails, without echoing odd text', async () => {
    const web = ntfy();
    const lines = [];
    assert.equal(await main('x\n::error::fake', { topic: 'secret-topic-123', fetchImpl: web.fetchImpl, log: (l) => lines.push(l) }), 1);
    assert.equal(await main('__proto__', { topic: 'secret-topic-123', fetchImpl: web.fetchImpl, log: (l) => lines.push(l) }), 1);
    assert.equal(web.posts.length, 0);
    for (const l of lines.join('\n').split('\n')) assert.doesNotMatch(l, /^::error::fake/);
  });
  it('if ntfy cannot be reached it says so in the log and does not fail the run again', async () => {
    const lines = [];
    assert.equal(await main('website', { topic: 'secret-topic-123', fetchImpl: async () => new Response('', { status: 500 }), sleep: async () => {}, log: (l) => lines.push(l) }), 0);
    assert.ok(lines.some((l) => l.startsWith('::error::Could not send the alert either (ntfy answered HTTP 500)')));
  });
});
