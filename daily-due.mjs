#!/usr/bin/env node
// Says whether this run of the uptime watch should also start the daily checks (daily.yml).
// GitHub's own daily timer often runs late or not at all, so the outside timer's 07:47 UTC start
// of watch.yml starts them too. watch.yml runs this after the uptime check and writes its answer
// as the step output "daily"; the start-daily job runs only when it is "true". No dependencies.
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// The outside timer starts the watch at minutes 2, 17, 32 and 47 of every hour (UTC), and its
// starts reach GitHub within seconds. 07:45 to 07:59 holds its 07:47 start and none of the others
// (07:32 and 08:02), so the daily checks start once a day.
export const FROM_MINUTE = 7 * 60 + 45;
export const UNTIL_MINUTE = 8 * 60;

/** True from 07:45:00 to 07:59:59 UTC. */
export function dailyDue(now = new Date()) {
  const minute = now.getUTCHours() * 60 + now.getUTCMinutes();
  return minute >= FROM_MINUTE && minute < UNTIL_MINUTE;
}

/**
 * Only a start by hand or by the outside timer (event workflow_dispatch) can start the daily
 * checks: at 07:45 to 07:59 UTC, or at any time when started by hand with "daily" ticked.
 * GitHub's own timer (event schedule) never does: daily.yml has its own schedule for that.
 */
export function main({
  now = new Date(),
  event = process.env.GITHUB_EVENT_NAME,
  byHand = process.env.START_DAILY,
  output = process.env.GITHUB_OUTPUT,
  log = console.log,
} = {}) {
  const due = event === 'workflow_dispatch' && (byHand === 'true' || dailyDue(now));
  if (output) appendFileSync(output, `daily=${due}\n`);
  log(due ? 'Starting the daily checks after this run.' : 'Not the time for the daily checks.');
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main();
}
