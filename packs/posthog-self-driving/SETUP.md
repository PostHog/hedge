# Setup note: PostHog

Read this when the person picks the PostHog pack in step 6. It asks one
question: whether Inbox fixes run weekly or on demand (see Inbox fixes).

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

Ask the person: weekly or on demand? Tell them plainly that the loop opens
draft pull requests only, runs with their own agent and GitHub credentials,
and that their repo's CI runs on its pushes.

- **On demand** is the default. The person asks Claude Code to run the
  `posthog-self-driving` skill when they want a fix.
- **Weekly** turns on the Weekly Inbox fix workflow, `self-driving-weekly`.
  It needs an always-on devbox or hub. When the person has none, do not
  offer weekly: say why, and that they can pick weekly after they add a
  devbox. Weekly also needs two settings: `posthog-self-driving.project`, the
  PostHog project ID, and `posthog-self-driving.repo`, the folder of the repo
  as the person opened it in T3 Code. Ask for both values, and do not guess
  them. Pass them to setup with
  `--workflows self-driving-weekly=on --set <key>=<value>`. A T3 thread then
  runs the skill each Monday and stops at the draft pull request.

## What this pack does for you

Your agents read your PostHog project as you: errors, insights, and the
reports in your Inbox. Ask an agent what broke for users
this week, and it answers from your data. Ask it to fix a report from your
Inbox, or turn on the weekly run, and it opens a draft pull request that you
review, and links it to the report. Claude Code and Codex each sign in to
PostHog once on each machine, or the hub signs in once for all of them.
