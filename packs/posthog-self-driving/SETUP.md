# Setup note: PostHog

Read this when the person picks the PostHog pack in step 6. It asks no
questions unless the person wants Inbox fixes.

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

The `posthog-self-driving` skill turns one actionable report from the
person's PostHog Inbox into a draft pull request in one repo. It needs
Claude Code. When the person asks an agent for a fix, the agent asks for the
PostHog project ID and works in the repo the person is in.

The Weekly Inbox fix workflow, `self-driving-weekly`, is off by default. It
needs an always-on devbox and two settings: `posthog-self-driving.project`,
the PostHog project ID, and `posthog-self-driving.repo`, the folder of the
repo as the person opened it in T3 Code. When the person wants it, ask for
both values, do not guess them, and set them with `hedge set <key>=<value>`.
Then turn it on with `hedge packs --workflows self-driving-weekly=on`. A T3
thread then runs the skill each Monday and stops at the draft pull request.

## What this pack does for you

Your agents read your PostHog project as you: errors, insights, and the
reports in your Inbox. Ask an agent what broke for users
this week, and it answers from your data. Ask it to fix a report from your
Inbox, or turn on the weekly run, and it opens a draft pull request that you
review, and links it to the report. Claude Code and Codex each sign in to
PostHog once on each machine, or the hub signs in once for all of them.
