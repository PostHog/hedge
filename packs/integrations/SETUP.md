# Setup note: Integrations

Read this when the person picks the Integrations pack in step 6. Ask both
questions together with the questions of the other notes.

1. **GitHub.** Agents reach GitHub through the `gh` CLI already, which setup
   signs in. GitHub's plugin gives agents the same issues and pull requests
   as tools, but it needs a sign-in of its own on each machine: a GitHub
   token in the environment of every app that starts Claude Code, and
   Codex's ChatGPT sign-in.
   - **`gh` already covers GitHub** (recommended): add `github=off` to
     `--workflows` of the setup command in step 7.
   - **The plugin too**: on the Claude and both plans, `hedge doctor` lists
     the token as a `To do:` line on each machine.
2. **Context7.** Agents look up current library docs through Context7
   before they write code. Each machine signs in once: Claude Code with
   `/mcp`, and Codex with `codex mcp login context7` or a
   `CONTEXT7_API_KEY` in the shell profile.
   - **Context7 on** (recommended): `hedge doctor` lists each sign-in as a
     `To do:` line.
   - **Context7 off**: add `context7=off` to `--workflows`.

With the Codex or both plans, Hedge installs Codex's plugins, such as
GitHub's, with `codex plugin add`. Codex fetches them from ChatGPT with its
own sign-in, also when its requests go through the hub's proxy. So while
the `github` or `convex` workflow is on, `hedge doctor` shows
`To do: Sign Codex in to ChatGPT with codex login` on each machine where
Codex is not signed in and the plugin is not installed yet. Say why when
you relay it. With `github=off`, and
Convex off as it starts, Codex has no plugin to install, and the line does
not show.

## What this pack does for you

With `github` on, agents work with GitHub directly. They read your issues
and pull requests, and change them as far as the GitHub sign-in allows. With
Context7 on, they look up current library docs before they write code, so
they use today's API. With both AI plans and `codex-bridge` on, Claude can
hand a task or a review to Codex. Each plugin signs in once on each machine,
and `hedge doctor` says how.
