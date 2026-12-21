# CANDAI watch

Three checks of CANDAI's public websites, run **from outside the server** on GitHub's machines.
Each sends a phone alert through [ntfy](https://ntfy.sh) **only when something changes**.

| Check | How often | What it alerts on |
|---|---|---|
| Uptime ([`check.mjs`](check.mjs)) | every 15 minutes | a site goes down or comes back |
| Website ([`site-health.mjs`](site-health.mjs)) | daily | new broken pages or links, missing search basics, banned words, offer dates that have passed |
| Domains ([`domains.mjs`](domains.mjs)) | daily | a certificate about to run out, or a DNS or email record that changed |

## Uptime check

| Site | Checked address | "Up" means |
|---|---|---|
| candai.co.uk | https://candai.co.uk/ | answers with a 2xx page (after redirects) |
| www.candai.co.uk | https://www.candai.co.uk/ | same |
| CRM | https://crm.candai.co.uk/ | same |
| Agent OS | https://agent.candai.co.uk/healthz | answers `{"ok": true}` |
| nrg.candai.co.uk | https://nrg.candai.co.uk/ | answers with a 2xx page |
| CANDAI OS | https://os.candai.co.uk/healthz | answers `{"ok": true}` |

The list lives in [`sites.json`](sites.json). Change it by pull request.

What you get on your phone:

- **DOWN: CRM, Agent OS**: one message per run, listing the sites that just went down and why
  (for example "connection refused" or "HTTP 502").
- **Back up: CRM**: when a site answers again, with how long it was down.
- **CANDAI watch: still watching**: once a week. **If this stops arriving, the watch has stopped.**

A site that stays down does not alert again every 15 minutes. A second site going down still
alerts. A failed check is tried again after 20 seconds before it counts, so one blip does not wake you.

## Website check (daily)

Reads the sitemap of www.candai.co.uk and checks every page it lists (up to 1,000), then every
other address on the site that those pages link to: pages, images, styles and scripts. It looks for:

- pages that do not load, and broken links on the site itself (links to other websites are not checked)
- sitemap addresses that redirect somewhere else
- a missing page title or description, and pages without exactly one main heading (h1)
- CANDAI's banned marketing words and claims, on pages in English (the words are English: in French,
  "unique" just means "single")
- dates that have passed, written next to offer words such as "ends" or "until"

The **first run** sends one summary ("Website check: first full check done") and lists everything in
the run log. After that you only hear about **new** problems, one message per run. A page that does
not answer, or answers with a server error, is only reported if it happens two days in a row.

After a change to the check itself (its address, hosts or caps in `site-health.json`, or the
`RULES` number in `site-health.mjs`), the next run sends one summary again, "Website check: new
starting point", instead of an alert about everything it can now see. Raise `RULES` with any change
to what it looks for.

It is slow on purpose: one request at a time, half a second apart (longer if robots.txt asks or the
site says it is busy), and it skips anything robots.txt asks it to skip. It never follows a redirect
to another website or into a part robots.txt closes, it never opens links that do something,
such as log in, log out or add to basket, and it only uses https (a link written as http:// is
checked as https://). Settings are in [`site-health.json`](site-health.json).

Other messages it can send:

- **Website check: most pages not loading**: most pages gave no answer or a server error. The uptime
  watch only checks the home page, which can keep working while the rest of the site is broken.
- **Website check could not run** (low priority): for example robots.txt could not be read, or most
  pages were refused.
- **Website check ran out of time** (low priority): it reached its 20-minute limit with more than a
  quarter of the site unchecked. It starts at a different page each day, so the same pages are not
  always missed. Sent once when it starts happening, not every day.
- **Website check skips part of the site** (low priority): the sitemap lists more pages than the
  page cap in `site-health.json`, or the pages link to more addresses than the link cap. The rest
  is never checked until the cap is raised. Sent once when it starts happening.
- **Website check stopped** (low priority): it crashed or hit the workflow's time limit.

## Domain check (daily)

- **Certificates** for candai.co.uk, www, crm, agent, nrg and os: alerts when one has fewer than
  14 days left, again at 7 and at 2 days left, when it has run out or does not match its address,
  and again when it is fixed. Certificates normally renew by themselves about a month before they
  run out, so 14 days left means renewal is not working.
- **DNS and email records**: addresses, mail servers, name servers, SPF, DKIM and DMARC. The first run
  saves them and sends one low-priority message: "Domain check: starting point saved". After that,
  any change alerts, with the old and new value. **If you made the change, ignore it. If you didn't,
  check the DNS for candai.co.uk in IONOS straight away.**

A change only counts when a second DNS server gives the same new answer. A record that cannot be
looked up keeps its saved value, so a lookup failure never looks like a change. If a record cannot
be checked two days running (the servers disagree, or do not answer), you get **DNS check stuck**
once, because a change could be hiding there. If every lookup fails, you get one low-priority
message: "Domain check could not run". If the check crashes, you get "Domain check stopped".
Settings are in [`domains.json`](domains.json).

## Setup (one time)

1. **Make an alert topic.** In the ntfy app, subscribe to a new topic with a long made-up name:
   at least 20 letters and numbers. Anyone who knows the name can read or send alerts, so
   don't share it.
2. **Give it to the watch.** In this repo, go to **Settings → Secrets and variables → Actions →
   New repository secret**. Name: `NTFY_TOPIC`. Secret: paste the topic name.
3. **Test it.** Go to **Actions → watch → Run workflow**. You should get
   "CANDAI watch: still watching" on your phone within a minute.

Until the secret is set, the checks still run and show their results in the run log,
but send nothing and save nothing.

**If "still watching" stops arriving:** open the **Actions** tab. If a workflow says it is disabled,
click **Enable workflow**. If the runs are red, open the newest one to see why.

**To pause a check:** Actions → pick the workflow → **⋯ → Disable workflow**. This only lasts until
the next Monday, because the `keepalive` job switches it back on. To stop a check for good, remove
it by pull request.

## How it works

- Plain Node 22 scripts, no other software. Each compares what it finds with the state it saved last
  time, sends alerts for what is new, then saves the new state.
- The state is carried between runs in the Actions cache.
- If an alert cannot be sent, the run turns red and keeps the old state, so the next run tries again.
- If a daily check stops without sending its own message (a crash or its time limit),
  [`failed.mjs`](failed.mjs) sends a fixed one, so a daily check cannot fail quietly.
- Text from web pages and DNS is cleaned before it reaches the run log or your phone, so it can
  never act as a GitHub command, and web addresses in alerts are not clickable.
- The `keepalive` job in `watch.yml` switches both schedules back on every Monday. GitHub turns
  schedules off in public repos after 60 days with no activity.
- Every action is pinned to a full commit. The token can only read the repo; only `keepalive`
  can switch the workflows on. Tests: `node --test`.

## Limits

- GitHub can start scheduled runs late, or skip them when it is busy. Alerts can be slower than
  15 minutes, so this is a backstop, not instant monitoring.
- It checks from outside only. It cannot see inside the server.
- The website check reads the HTML the server sends. Text added later by scripts in the browser is
  not checked. The banned-word and offer-date checks are a safety net, not a full proofread.
- This repo is public, because GitHub's machines are free for public repos. That keeps these checks
  off the 2,000 free minutes a month that candai-os needs. Run logs are public too. They show
  what anyone can see from outside: whether each address answers, problems on public pages,
  certificate dates and public DNS records. No secrets are stored in the repo or the logs.
- The saved state lives in the Actions cache, which GitHub deletes after 7 days without use. If a
  check is paused for longer, its next run starts again from scratch (the domain check then sends
  "starting point saved" again).
