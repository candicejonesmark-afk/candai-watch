# CANDAI watch

Checks CANDAI's public websites **from outside the server** every 15 minutes. It sends a
phone alert through [ntfy](https://ntfy.sh) **only when a site goes down or comes back**.

| Site | Checked address | "Up" means |
|---|---|---|
| candai.co.uk | https://candai.co.uk/ | answers with a 2xx page (after redirects) |
| CRM | https://crm.candai.co.uk/ | same |
| Agent OS | https://agent.candai.co.uk/healthz | answers `{"ok": true}` |
| nrg.candai.co.uk | https://nrg.candai.co.uk/ | answers with a 2xx page |
| CANDAI OS | https://os.candai.co.uk/healthz | answers `{"ok": true}` |

The list lives in [`sites.json`](sites.json). Change it by pull request.

## What you get on your phone

- **DOWN: CRM, Agent OS**: one message per run, listing the sites that just went down and why
  (for example "connection refused" or "HTTP 502").
- **Back up: CRM**: when a site answers again, with how long it was down.
- **CANDAI watch: still watching**: once a week. **If this stops arriving, the watch has stopped.**

A site that stays down does not alert again every 15 minutes. A second site going down still
alerts. A failed check is tried again after 20 seconds before it counts, so one blip does not wake you.

## Setup (one time)

1. **Make an alert topic.** In the ntfy app, subscribe to a new topic with a long made-up name:
   at least 20 letters and numbers. Anyone who knows the name can read or send alerts, so
   don't share it.
2. **Give it to the watch.** In this repo, go to **Settings → Secrets and variables → Actions →
   New repository secret**. Name: `NTFY_TOPIC`. Secret: paste the topic name.
3. **Test it.** Go to **Actions → watch → Run workflow**. You should get
   "CANDAI watch: still watching" on your phone within a minute.

Until the secret is set, the watch still checks the sites and shows the results in the run log,
but sends nothing and saves nothing.

**If "still watching" stops arriving:** open the **Actions** tab. If the workflow says it is disabled,
click **Enable workflow**. If the runs are red, open the newest one to see why.

**To pause the watch:** Actions → watch → **⋯ → Disable workflow**. This only lasts until the next
Monday, because the `keepalive` job switches it back on. To stop it for good, remove it by pull request.

## How it works

- [`check.mjs`](check.mjs) checks each site with a 10-second limit, compares the result with the
  last saved state, sends alerts for changes, then saves the new state. It uses Node 22 and nothing else.
- The state (which sites were up, and since when) is carried between runs in the Actions cache.
- If an alert cannot be sent, the run turns red and keeps the old state, so the next run tries again.
- The `keepalive` job switches the schedule back on every Monday. GitHub turns schedules off in
  public repos after 60 days with no activity.
- Every action is pinned to a full commit. The token can only read the repo; only `keepalive`
  can switch the workflow on. Tests: `node --test`.

## Limits

- GitHub can start scheduled runs late, or skip them when it is busy. Alerts can be slower than
  15 minutes, so this is a backstop, not instant monitoring.
- It checks from outside only. It cannot see inside the server.
- This repo is public, because GitHub's machines are free for public repos. That keeps the watch
  off the 2,000 free minutes a month that candai-os needs. Run logs are public too, and they
  show only up or down for each address. No secrets are stored in the repo or the logs.
- The saved state lives in the Actions cache, which GitHub deletes after 7 days without use. If the
  watch is paused for longer, its next run starts again from scratch.
