#!/usr/bin/env node
// Says which extra jobs this run of the uptime watch should start, besides the uptime check:
//   daily:     the daily website and domain checks (daily.yml), at the outside timer's 07:47 UTC start
//   keepalive: switching both workflows on again (job "keepalive"), at its Monday 08:17 UTC start
// GitHub's own timer often runs late or not at all, so the outside timer's starts do this.
// watch.yml runs this first in the check job and writes the answers as the step outputs "daily"
// and "keepalive". It goes by when GitHub received the start, not by when the job got a machine,
// so a wait for a machine does not make it miss a window. (A run still waiting behind another
// watch run when the next start arrives is cancelled by GitHub: README, "Limits".)
// No dependencies.
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { describeError } from './check.mjs';

// The outside timer starts the watch at minutes 2, 17, 32 and 47 of every hour (UTC). Each window
// runs from 2 minutes before one of its starts to 13 minutes after it, so it holds that start and
// none of the others, even when a start reaches GitHub up to 12 minutes late. (A start that is
// later still can be missed, or counted twice with the next one.)
export const DAILY = { from: 7 * 60 + 45, until: 8 * 60 }; // every day, 07:45 to 07:59 UTC
export const KEEPALIVE = { weekday: 1, from: 8 * 60 + 15, until: 8 * 60 + 30 }; // Mondays, 08:15 to 08:29 UTC

const minuteOfDay = (now) => now.getUTCHours() * 60 + now.getUTCMinutes();

/** True every day from 07:45:00 to 07:59:59 UTC. */
export function dailyDue(now = new Date()) {
  const m = minuteOfDay(now);
  return m >= DAILY.from && m < DAILY.until;
}

/** True on Mondays from 08:15:00 to 08:29:59 UTC. */
export function keepaliveDue(now = new Date()) {
  const m = minuteOfDay(now);
  return now.getUTCDay() === KEEPALIVE.weekday && m >= KEEPALIVE.from && m < KEEPALIVE.until;
}

export const API_TIMEOUT_MS = 10_000;

/**
 * When this run was started: for a first attempt, when GitHub received the start (the run's
 * created_at); for a re-run, now (someone is re-running it now). Falls back to now, with a warning
 * in the run log, if GitHub cannot say or this run's details look odd. The key is only sent to
 * GitHub and never printed.
 */
export async function startedAt({ repo, runId, attempt, token, apiUrl = 'https://api.github.com', now = new Date(), fetchImpl = fetch, log = console.log }) {
  if (attempt !== '1' || !repo || !runId || !token) return now;
  // Only plain values go into the address and the header, so nothing odd is sent or printed.
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^\d+$/.test(runId) || !/^[\w.-]+$/.test(token)) {
    log("::warning::This run's name, number or key looks odd, so the time now is used.");
    return now;
  }
  try {
    const res = await fetchImpl(`${apiUrl}/repos/${repo}/actions/runs/${runId}`, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'x-github-api-version': '2022-11-28',
      },
      redirect: 'error', // only GitHub's own answer counts
      signal: AbortSignal.timeout(API_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`GitHub answered HTTP ${res.status}`);
    const created = Date.parse((await res.json())?.created_at);
    // A start from the future, or from more than a day ago, is not this run's: use now.
    if (!Number.isFinite(created) || created > now.getTime() + 60_000 || created < now.getTime() - 86_400_000) {
      throw new Error('GitHub gave no usable start time');
    }
    return new Date(created);
  } catch (e) {
    log(`::warning::Could not read when this run was started (${describeError(e, API_TIMEOUT_MS)}), so the time now is used.`);
    return now;
  }
}

/**
 * Only a start by the outside timer or by hand (event workflow_dispatch) can start an extra job:
 * in its window, or at any time when started by hand with its box ticked. A start by GitHub's own
 * timer (event schedule) never does; watch.yml runs the keepalive for GitHub's own Monday schedule.
 */
export async function main({
  now = new Date(),
  event = process.env.GITHUB_EVENT_NAME,
  daily = process.env.START_DAILY,
  keepalive = process.env.START_KEEPALIVE,
  repo = process.env.GITHUB_REPOSITORY,
  runId = process.env.GITHUB_RUN_ID,
  attempt = process.env.GITHUB_RUN_ATTEMPT,
  token = process.env.GITHUB_TOKEN,
  apiUrl = process.env.GITHUB_API_URL || undefined, // set by GitHub on its machines
  output = process.env.GITHUB_OUTPUT,
  fetchImpl = fetch,
  log = console.log,
} = {}) {
  const started = event === 'workflow_dispatch';
  const at = started ? await startedAt({ repo, runId, attempt, token, apiUrl, now, fetchImpl, log }) : now;
  if (started) log(`Going by ${at.toISOString().slice(0, 16).replace('T', ' ')} UTC.`);
  const due = {
    daily: started && (daily === 'true' || dailyDue(at)),
    keepalive: started && (keepalive === 'true' || keepaliveDue(at)),
  };
  if (output) appendFileSync(output, `daily=${due.daily}\nkeepalive=${due.keepalive}\n`);
  log(due.daily ? 'Starting the daily checks after the uptime check.' : 'Not the time for the daily checks.');
  log(due.keepalive ? 'Switching both workflows on again after the uptime check.' : 'Not the time for the keepalive.');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main();
}
