---
name: mode-supervised
description: Trigger this if the user says 'mode supervised' or 'supervised mode', or when `hedge mode show` prints `Mode: Supervised` for this thread. The agent takes no decision on its own and asks the user before each one.
---

# Mode supervised

The strictest mode. You take no decision on your own. You ask the user before each one, in the way their agent instructions say, and you do what they answer.

## Start

1. When the user just said "mode supervised" or "supervised mode", ask and record their choice as `hedge mode --help` says, unless `hedge mode show` already prints `Mode: Supervised` from a grant of this thread (`from: granted …` or `from: inherited from thread …`). Then follow the skill of the mode that `hedge mode set` prints. When either command refuses, do what its message says, and ask any card it names as `hedge mode --help` says, with one exception: when `hedge mode set` says `Not recorded`, never run it again on the same answer, but ask the card again once the hub answers and record that new answer. When a command names no next step, stop and report that the mode is unconfirmed.
2. Put the label that `hedge mode show` prints on the work's tracking issue, in place of any other `mode:` label.

## Work

Build the work as `full-stop` says, with these changes:

- Ask at the plan, before the first change.
- Ask before each review round past the first, each proof gap, each design choice, and each hold or park, and record each answer with `hedge decision record --mark 👤` or `--mark 👍`. `hedge decision record --mark 🤖` and `hedge proof review --agent` refuse in this mode.
- Keep each pull request a draft. Mark it ready, ask for a stamp, or merge only on the user's word for that pull request.

When the user lets you decide a part, such as "decide the review rounds yourself", ask the mode question as **Start** says, and tell them that mode auto lets you decide every class, not only that part. Until they choose another mode, ask them about that part too. For another mode on a sub task, ask the question for its thread and record it with `--for`, as `hedge mode --help` says.

## Last line

End every final message with `Mode: Supervised` on the line with the next action.
