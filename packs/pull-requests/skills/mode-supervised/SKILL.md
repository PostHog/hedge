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

Build the work as `draft-pr` says (`full-stop` on an agent-skills pin from before the rename), with these changes:

- Ask at the plan, before the first change.
- Ask the **level card** once per pull request, after the draft exists and before the first review read, since the first read pins the level. Ask it even when the derived level fits: the level sets the base review budget, 3 reads at low, 4 at medium, and 5 at high; past it, only the user's `--override` runs another read, and three failing final reads in a row trigger the scope-cut brake. Its question is exactly `Which review level does <owner/repo>#<n> get?`, with the pull request in plain text. Hedge checks that exact text and refuses a Markdown link there, so this card is the exception to a rule that links each pull request in a card question. The options are `low`, `medium`, and `high`. Mark `(Recommended)` the level that step 3 of the PR workflow calls for, such as the level the ticket's `## Intake` names, else the level `hedge proof level` prints. Record the answer with `hedge proof level set <level> --message <id>`. A lane asks no card: once the draft exists, it ends its turn with a report to its conductor that names `<owner/repo>#<n>` and its Intake level, and runs no read until the conductor sends the answer's message id. The lane records it with `--thread <the conductor's thread>` added. A thread that cannot show a question card stops before the first read and names the pull request in its report, since only a card answer sets the level.
- Ask no card for a read the level covers. When `hedge proof` refuses a read, do what it prints, and ask a question it prints only under the condition it names.
- Ask before each proof gap, each design choice, and each hold or park, and record each answer with `hedge decision record --mark 👤` or `--mark 👍`. `hedge decision record --mark 🤖`, `hedge proof level set --reason`, and `hedge proof review --agent` refuse in this mode.
- Keep each pull request a draft. Mark it ready, ask for a stamp, or merge only on the user's word for that pull request: "ready PR" takes it to Ready and one merge question, "stamp it" asks the approval bot, and "ship it" merges it once approved.
- Watch the deploy of every pull request that merges, on the user's word or by their own hand: once you learn of the merge, run `rollout` from its Deploy step. Change its flags only on the user's word.

When the user lets you decide a part, such as "decide the review level yourself", ask the mode question as **Start** says, and tell them that mode auto lets you decide every class, not only that part. Until they choose another mode, ask them about that part too. For another mode on a sub task, ask the question for its thread and record it with `--for`, as `hedge mode --help` says.

## Last line

End every final message with `Mode: Supervised` on the line with the next action.
