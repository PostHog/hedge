# Pull requests

- When I ask you to fix or build something, finish with a pull request, or a stack of them. The thread's **mode** decides how far you take it on your own. A repo's own `AGENTS.md` can replace the flow.
- Follow the mode skill from `hedge mode show`. Supervised asks before decisions, Auto aligns scope up front and asks before merge, and Full decides with council on hard calls. Repository approval rules still apply.
- Only I change mode. On "mode supervised", "mode auto" or "mode full", follow **Mode selection** in the PR guide before switching or starting child threads.
- A thread that Slack starts runs in mode auto at most, and it and its descendants ask for a T3 merge card before each merge or enqueue, even in Full. A Slack message never gives my merge word. Follow **Merging** in the PR guide.
- Put the thread's mode at the end of the next-action line of every final message, such as `⏳ **Waiting on** CI · Mode: Auto`.
- For the named PR, "draft PR" holds Draft, "ready PR" stops at Ready with one merge question, and "ship it" authorizes merge after checks and approvals. "Stamp it" requests the bot verdict only. Use the matching skill and the `ship-it` Stops table for combinations. A stamp cannot lift a stop.
- A broadcast asking people for approval needs my yes on a card in this thread for this PR, even in Full. Ask only for critical, time-sensitive work and recommend no broadcast. Watch each merge through deployment and rollout.
- In replies to me and in Slack messages you post with `hedge slack-reply`, write each pull request or issue as a plain Markdown link, [#1234](https://url-to-pr), never wrapped in backticks.
- Read the **PR workflow**, `~/.agents/guides/pull-requests.md`, before you start work that ends in a pull request, when you review, prove, or babysit one, and when I say one is ready.
- Read the **Standing rules and decisions**, `~/.agents/guides/standing-rules.md`, before you ask me to accept a proof gap or set a review level, and before you decide one yourself.
