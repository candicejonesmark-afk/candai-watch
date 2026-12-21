#!/usr/bin/env node
// Last-resort alert for the daily checks. daily.yml runs it only when a check step failed without
// saying so itself: a crash, or the step's time limit. (A check that fails in a way it handles sends
// its own message and leaves a marker in .alerted/, and then this does not run.)
// It only ever sends one of the fixed messages below, never text from outside. No dependencies.
import { pathToFileURL } from 'node:url';
import { oneLine, readTopic, sendNtfy } from './check.mjs';

export const MESSAGES = {
  website: {
    title: 'Website check stopped',
    body: 'The daily website check stopped before it finished (it crashed or hit its time limit), so nothing was checked today. It runs again tomorrow. If this comes again, open the run log.',
  },
  domains: {
    title: 'Domain check stopped',
    body: 'The daily domain check stopped before it finished (it crashed or hit its time limit), so nothing was checked today. It runs again tomorrow. If this comes again, open the run log.',
  },
};

/** Sends the fixed message for one check. Returns the exit code: 0, or 1 for a name it does not know. */
export async function main(name, {
  topic = process.env.NTFY_TOPIC ?? '',
  clickUrl = process.env.RUN_URL,
  fetchImpl = fetch,
  sleep,
  log = console.log,
} = {}) {
  const msg = Object.hasOwn(MESSAGES, name) ? MESSAGES[name] : null;
  if (!msg) {
    log(`::error::Unknown check name "${oneLine(name).slice(0, 40)}". Use one of: ${Object.keys(MESSAGES).join(', ')}.`);
    return 1;
  }
  const ntfyTopic = readTopic(topic, log);
  if (!ntfyTopic) return 0;
  try {
    await sendNtfy(ntfyTopic, { ...msg, priority: 'low', tags: 'warning' }, { fetchImpl, clickUrl, sleep });
    log(`Sent: ${msg.title}`);
  } catch (e) {
    log(`::error::Could not send the alert either (${oneLine(e.message)}).`);
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv[2]);
}
