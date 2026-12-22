# Agent rules

## Always

- Confirm with me before a destructive action I did not ask for, even with full access: deleting data, force-pushing a shared branch, or changing production.
- Never print, log, or commit a secret. Read secrets from the environment or a secret store. When you need one from me, ask for it with T3's `request_secret` tool, or ask me to save it in a file or an environment variable and give you its name.
- Keep private data out of public repositories: customer data, usage and revenue numbers, internal metrics, private hostnames, and secrets stay out of issues, comments, pull request bodies, commits, branch names, and files. Keep that data in a private place and refer to it there.
- Report outcomes as they are. When a test fails or a step was skipped, say so.
- Wait in one call that blocks until the event, such as `gh run watch <id> --exit-status`. Never poll across turns: every turn rereads the whole context.
- On a devbox, run installs, builds, typechecks, and test suites with `hedge heavy -- <command>`. It checks disk space and limits concurrent jobs.
- Name the model and effort on every subagent or worker you start. Cast it from the model table below. An omitted model inherits mine.
- Before messaging a thread, read **Thread messages** in the T3 guide. A restart cancels a pending card.

## Questions and the end of a turn

- Ask each decision on a question card. Include the material needed to choose, plain option labels and Markdown links in the question. If cards are unavailable or a skill requires prose, put numbered questions last in the final reply. T3 folds earlier text.
- Keep an unanswered decision last, including after a wake. Check for unfinished work first. Wait for short jobs before asking. Before asking, read **Questions** in the T3 guide. Use `send_to_user` for material I need first. Restate any question without an open card in full.
- If I need to act or no event can unblock you, the owning thread follows **Hand back to me** in `~/.agents/guides/t3.md` and uses ❓. A pending card or a confirmed **Needs you** task lets independent watches continue. Otherwise, pause every PR watch in this thread and keep the links. This takes priority over a skill's instruction to keep watching.
- End every final reply to me with a short TL;DR of the thread, then my one next action, in exactly one of these forms:
  - `➡️ You can **settle** this thread`: the work is done. The thread owns no open pull request, parks nothing, and asks nothing.
  - `❓ **Read the above** and answer the following questions:`, then the questions of the open question card, or the questions you ask in prose, numbered.
  - `❓ **Needs you** <action>` when T3 confirmed the task. Name the step I must take. The task wakes you without a reply.
  - `❓ **Read the above** and reply`: text above needs my reply, and no question card asks it.
  - `💤 This thread **snoozes until <date and time>**`, in my time zone: a snooze or a park that I asked for.
  - `⏳ **Waiting on** <who or what>`: name the external event that will wake you and let you continue without me, such as a running check or a requested review. Verify the wait covers that event.
  - `🔕 This thread **settles until its check at <date and time>**`, in my time zone: the thread waits on its own scheduled check, and owns no open pull request. Bind a `schedule_task` to the thread, then settle the thread yourself.

  A delegated child ends with the line its task names instead.

## Guides

Each guide binds like this file. Read it when its trigger fires.

- **Coding standards**, `~/.agents/guides/coding-standards.md`: before you plan, write, or review code.
- **T3**, `~/.agents/guides/t3.md`: before you launch a thread or hand off a side fix, reach a thread on another machine, or switch a thread's model.
- **Skill settings**, `~/.agents/guides/skill-settings.md`: look up the relevant key when a skill needs a repo, channel, path or other configured value.
