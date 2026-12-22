#!/usr/bin/env node
// Says which extra jobs this run of the uptime watch should start, besides the uptime check:
//   daily:     the daily website and domain checks (daily.yml), at the outside timer's 07:47 UTC start
//   keepalive: switching both workflows on again (job "keepalive"), at its Monday 08:17 UTC start
// GitHub's own timer often runs late or not at all, so the outside timer's starts do this.
// watch.yml runs this first in the check job and writes the answers as the step outputs "daily"
// and "keepalive". No dependencies.
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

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

/**
 * Only a start by the outside timer or by hand (event workflow_dispatch) can start an extra job:
 * in its window, or at any time when started by hand with its box ticked. A start by GitHub's own
 * timer (event schedule) never does; watch.yml runs the keepalive for GitHub's own Monday schedule.
 */
export function main({
  now = new Date(),
  event = process.env.GITHUB_EVENT_NAME,
  daily = process.env.START_DAILY,
  keepalive = process.env.START_KEEPALIVE,
  output = process.env.GITHUB_OUTPUT,
  log = console.log,
} = {}) {
  const started = event === 'workflow_dispatch';
  const due = {
    daily: started && (daily === 'true' || dailyDue(now)),
    keepalive: started && (keepalive === 'true' || keepaliveDue(now)),
  };
  if (output) appendFileSync(output, `daily=${due.daily}\nkeepalive=${due.keepalive}\n`);
  log(due.daily ? 'Starting the daily checks after the uptime check.' : 'Not the time for the daily checks.');
  log(due.keepalive ? 'Switching both workflows on again after the uptime check.' : 'Not the time for the keepalive.');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
