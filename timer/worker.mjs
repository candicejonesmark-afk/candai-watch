// CANDAI watch timer: a free Cloudflare Worker that starts the uptime check (watch.yml) every
// 15 minutes (Cron Trigger "2,17,32,47 * * * *"). GitHub's own timer often runs it only a few
// times a day; it stays on as a backup. Paste this whole file into the Worker's code editor in
// the Cloudflare dashboard. Setup steps: README.md, "Outside timer".
//
// It needs one secret, GITHUB_TOKEN: a fine-grained GitHub key for the candai-watch repository
// only, with "Actions: Read and write". With it, someone could start, stop, re-run or delete this
// repo's check runs, wipe their saved state or switch the checks off. They could not change code
// or read the alert topic. This file never prints the key.

const DISPATCH_URL = 'https://api.github.com/repos/candicejonesmark-afk/candai-watch/actions/workflows/watch.yml/dispatches';
const TIMEOUT_MS = 15_000;
const RETRY_WAIT_MS = 10_000;

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function askGitHub(token) {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), TIMEOUT_MS);
  try {
    return await fetch(DISPATCH_URL, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        'user-agent': 'candai-watch-timer',
        'x-github-api-version': '2022-11-28',
      },
      body: JSON.stringify({ ref: 'main' }),
      signal: abort.signal,
    });
  } finally {
    clearTimeout(timer);
  }
}

function why(status) {
  if (status === 401) return ': the GitHub key is wrong or has run out. Make a new one (README, "Outside timer").';
  if (status === 403 || status === 404) return ': the GitHub key cannot start this workflow. It needs "Actions: Read and write" on candai-watch.';
  return '';
}

/** Asks GitHub to run the uptime check now. No answer, busy (429) or a server error is tried once more after 10 seconds. */
async function startCheck(token) {
  if (!token) throw new Error('GITHUB_TOKEN is not set. Add it under Settings, Variables and Secrets, as a Secret.');
  for (let attempt = 1; ; attempt++) {
    let res;
    try {
      res = await askGitHub(token);
    } catch {
      if (attempt === 1) {
        await wait(RETRY_WAIT_MS);
        continue;
      }
      throw new Error('GitHub did not answer, twice.');
    }
    if (res.ok) return;
    if ((res.status === 429 || res.status >= 500) && attempt === 1) {
      await wait(RETRY_WAIT_MS);
      continue;
    }
    throw new Error(`GitHub answered HTTP ${res.status}${why(res.status)}`);
  }
}

export default {
  async scheduled(controller, env) {
    await startCheck(env.GITHUB_TOKEN);
  },
  // The Worker also gets a web address. Nothing is served there.
  async fetch() {
    return new Response('Not found', { status: 404 });
  },
};
