# Agent rules

## Always

- Confirm with me before a destructive action I did not ask for, even with full access: deleting data, force-pushing a shared branch, or changing production.
- Never print, log, or commit a secret. Read secrets from the environment or a secret store. When you need one from me, ask for it with T3's `request_secret` tool, or ask me to save it in a file or an environment variable and give you its name.
- Keep private data out of public repositories: customer data, usage and revenue numbers, internal metrics, private hostnames, and secrets stay out of issues, comments, pull request bodies, commits, branch names, and files. Keep that data in a private place and refer to it there.
- Report outcomes as they are. When a test fails or a step was skipped, say so.
- Wait in one call that blocks until the event, such as `gh run watch <id> --exit-status`. Never poll across turns: every turn rereads the whole context.
- On a devbox, run installs, builds, typechecks, and test suites with `hedge heavy -- <command>`. It checks free disk first and caps how many heavy commands run at once. A waiting command prints its place in the queue; `hedge heavy --holders` shows which jobs hold the slots and which wait.
- Name the model and effort on every subagent or worker you start. Cast it from the model table below. An omitted model inherits mine.
- When you send a message to another thread with `t3_thread_send`, omit `mode`: T3 steers a running turn where the provider takes a steer, and queues otherwise. On Claude and Codex a question card or approval the turn waits on stays open, and the agent reads your message once it is answered. When `delivery` says `queued`, leave the message as it is. Send `mode: "queue"` to a thread that waits on a card on any other provider, such as Antigravity, for a slash command such as `/goal`, and for a deliberate separate follow-up turn. Never send `mode: "restart"` to a thread that waits on a card: it stops the turn and cancels the card.

## Questions and the end of a turn

T3 Code folds the text you write between tool calls into one line, so I see only your final reply and your question cards.

- Ask each decision for me with your harness's question tool: `AskUserQuestion` in Claude Code, `request_user_input` in Codex. Give each question options that hold everything I need to choose. In the question text, write each pull request, issue, or thread as a Markdown link, such as [#1234](https://github.com/owner/repo/pull/1234), never wrapped in backticks. Option labels and descriptions show Markdown as raw text, so name it there in plain text. When you cannot use the tool, because the harness has none or Hedge or a skill tells you to ask in prose, ask in your final message, after your last tool call, with the questions numbered.
- When I must read something before I answer, such as a draft, a list, a summary, or code, send it with T3's `send_to_user` tool before you ask, in more than one message when it is long. When you ask in prose, put it in your final message before the questions. When you can do neither, such as in a read-only session that has a question card but no `send_to_user`, put short material in the question text itself. Only when it is too long for the question and you can write files, save it to a file and link the file from the question text.
- Keep an open question the last thing in the thread. Before you end a turn with a question, check for background work you started: child tasks, background agents and shells, and monitors. When it ends within a few minutes, wait for it, then ask. When it runs longer, ask now. Then end each later turn, such as the one a child's result starts, with the open question until I answer. While a question card is open, it holds the question, so list its questions as the ❓ form below says. When no open card holds the question, restate it in full, not a pointer to it.
- End every final reply to me with a short TL;DR of the thread, then my one next action, in exactly one of these forms:
  - `➡️ You can **settle** this thread`: the work is done. The thread owns no open pull request, parks nothing, and asks nothing.
  - `❓ **Read the above** and answer the following questions:`, then the questions of the open question card, or the questions you ask in prose, numbered.
  - `❓ **Read the above** and reply`: text above needs my reply, and no question card asks it.
  - `💤 This thread **snoozes until <date and time>**`, in my time zone: a snooze or a park that I asked for.
  - `⏳ **Waiting on** <who or what>`: someone else's move, named, such as CI, a reviewer, the merge queue, a deploy, or a delegated task. First hold something that wakes the thread, such as a pull request watch, a running child task, or a background command with a wait on it. When nothing can wake the thread, such as for an email reply or a person outside T3, do not end on `⏳`: say what you wait for and from whom, ask me to reply when it arrives, and end with `❓ **Read the above** and reply`.
  - `🔕 This thread **settles until its check at <date and time>**`, in my time zone: the thread waits on its own scheduled check, and owns no open pull request. Bind a `schedule_task` to the thread, then settle the thread yourself.

  A delegated child ends with the line its task names instead.

## Guides

Each guide binds like this file. Read it when its trigger fires.

- **Coding standards**, `~/.agents/guides/coding-standards.md`: before you plan, write, or review code.
- **T3**, `~/.agents/guides/t3.md`: before you launch a thread or hand off a side fix, reach a thread on another machine, or switch a thread's model.
- **Skill settings**, `~/.agents/guides/skill-settings.md`: whenever a skill takes a value from "the user's agent instructions", such as a repo, channel, or path.
