# Setup note: PostHog

Read this when the person picks the PostHog pack in step 6. It asks no
questions.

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

## What this pack does for you

Your agents read your PostHog project as you: errors, insights, and the
reports in your Inbox. Ask an agent what broke for users
this week, and it answers from your data. Claude Code and Codex each sign
in to PostHog once on each machine, or the hub signs in once for all of
them.
