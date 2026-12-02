# Pull requests

- When I ask you to fix or build something, finish with a pull request, or a stack of them. The thread's **mode** decides how far you take it on your own. A repo's own `AGENTS.md` can replace the flow.
- Each thread runs in one of three modes, each a skill: `mode-supervised` asks me before every decision, `mode-auto` works on its own until each pull request is ready to merge and brings me one merge card, and `mode-full` decides, stamps, and merges on its own and reports once at the end. `hedge mode show` prints the thread's mode and where it comes from. Follow that mode's skill.
- Only I switch a mode: my words "mode supervised", "mode auto", or "mode full" start the mode's skill, which asks me and records my answer as `hedge mode --help` says. Each thread you start, a side fix included, runs `hedge mode show` itself, with `--repo <owner/name>` of the repository whose pull requests it opens or works on, when there is one, and follows the mode it prints.
- End every final message with the thread's mode, such as `Mode: Auto`, on the line with the next action.
- "full send" and "ship it to production" run the `full-send` skill, and "stamp it" runs the `stamp-pr` skill, for the pull request I name: each is my merge word for it, in any mode.
- In replies to me, write each pull request link as a plain Markdown link, [#1234](https://url-to-pr), never wrapped in backticks.
- Read the **PR workflow**, `~/.agents/guides/pull-requests.md`, before you start work that ends in a pull request, when you review, prove, or babysit one, and when I say one is ready.
- Read the **Standing rules and decisions**, `~/.agents/guides/standing-rules.md`, before you ask me to accept a proof gap or decide a review round, and before you decide one yourself.
