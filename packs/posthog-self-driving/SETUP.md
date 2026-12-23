# Setup note: PostHog

Hedge adds PostHog's MCP server to Claude Code and Codex. Hedge stores no
PostHog token: each tool signs in to PostHog on its own, on each machine.
After step 7, `hedge doctor` lists each sign-in as a `To do:` line, with
the command to run. The command prints an address. Open it in a browser,
sign in to PostHog, and approve. When the browser runs on another
computer, its last page does not load: copy that page's address and paste
it into the command.

When the hub's MCP gateway is on, agents reach PostHog through the hub
instead, and the hub signs in once with `hedge mcp-gateway sign-in posthog`.

When the profile also has a team pack named `posthog`, that pack keeps its
own PostHog sign-in, and this pack adds no PostHog MCP server.

## Inbox fixes

Ask how often Claude Code should work the Inbox. On demand is the default.
Weekly runs on Monday at 06:00, daily at 06:00, and hourly once an hour.
Scheduled runs need an always-on devbox or hub. They spend Claude usage and
use your GitHub access and CI. Use one machine for all runs.

Set `posthog-self-driving.project` to the ID from the PostHog URL and
`posthog-self-driving.repo` to the folder T3 Code opens. For a daily run,
add these options to `hedge setup`.

```sh
--workflows self-driving-weekly=on --set posthog-self-driving.cadence=daily \
  --set posthog-self-driving.project=12 --set posthog-self-driving.repo=~/code/app
```

All schedules use the same workflow ID, `self-driving-weekly`. Pick on
demand to stop the timer. Turn off any older quality and signal jobs
covering the same paths after a successful trial. Ask Claude Code for a
dry run of `posthog-self-driving` to check the next pick without claiming it.

Use `hedge set` to adjust these settings.

- `posthog-self-driving.priorities` overrides your Inbox threshold with a
  list like `P0,P1,P2`. The loop still works in priority order.
- `posthog-self-driving.scope` restricts fixes to comma-separated paths.
  The default is the whole repository.
- `posthog-self-driving.limit` caps active fixes, including open drafts.
  It starts at one. Raise it to let the next run fill more slots.
  To run fixes in parallel, ask for batch triage in the task prompt.
  For example, “Keep three fixes active. Investigate five reports at a
  time and post an investigation note on each report.” Set the limit to
  three. Notes are visible to others in the Inbox. Each investigation
  needs its own claim. Only confirmed fixes count against the limit.
  Refill on PR closure while monitoring the rollout. More workers use
  more model tokens and CI time.
- `posthog-self-driving.scan` names quality checks and signal sources, for
  example, “check the checkout flow against errors, latency and drop-offs”.
  When set, the first run each week checks those sources and files up to
  three verified new findings in the same Inbox. A matching report wins.
- `posthog-self-driving.delivery` defaults to `draft`. Set it to `repository`
  to use the repo's review and proof rules. Full can merge only where
  those rules allow. A required approval still holds the pull request.
- `posthog-self-driving.dismiss` defaults to off. Even when enabled, a
  disproven report goes to you for review if the Inbox cannot verify the
  claim during dismissal. A failed reproduction alone never dismisses it.

## What this pack does for you

Run on demand, weekly, daily or hourly. Claude Code claims unowned
reports in priority order, checks the evidence and links a tested
draft pull request to each report it fixes. You start with one open fix at a time.
Optional weekly scans feed your quality checks, errors, logs, monitoring
and analytics back into the same Inbox. You can let Full merge reviewed
fixes where your repository allows it.
