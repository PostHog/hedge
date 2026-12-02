---
name: mode-auto
description: Trigger this if the user says 'mode auto' or 'auto mode', or when `hedge mode show` prints `Mode: Auto` for this thread. The agent works on its own until each pull request is ready to merge, then brings the user one merge card with an explainer.
---

# Mode auto

The default mode. You run the work on your own until each pull request is ready to merge. Then you stop and bring the user one merge card. You decide every routine question yourself and record it. The user sees your decisions once, on the merge card and in the explainer.

## Start

1. When the user said "mode auto" or "auto mode" and `hedge mode show` prints another mode, ask the question `hedge mode set` names on your question tool, "Which mode should thread <this thread> run in?", with the options "mode supervised", "mode auto", and "mode full". Describe "mode full" as "Merges every pull request on its own, also in repositories that want your approval for each one, unless your own instructions say otherwise", so that the answer is an informed approval. Record the mode they chose: `hedge mode set <mode> --thread <this thread> --message <answer id> --words '<date> "<their whole answer>"'`, with the answer's id and its whole text, such as `mode full (Recommended)`, from `hedge thread read <this thread> --words`. Their typed words alone switch nothing. When `hedge mode set` cannot reach the decision ledger, it records nothing and the thread has no mode: once the hub answers, ask the card again before any other step and record that new answer, never the old one. Then go by the mode that `hedge mode set` prints on its first line, never by the choice alone: a newer answer may hold. When it is not `Mode: Auto`, follow that mode's skill from here and stop this one. Never switch the mode yourself.
2. Put the label `mode:auto` on the work's tracking issue, and take off any other `mode:` label.
3. Run `hedge mode show` when you are unsure which mode a thread runs in.

## Build

Build the work as `full-stop` says: slice it, build it test-first, prove it, and review it. `full-stop` turns on **Ready on green** in this mode: mark each pull request ready once it passes the ready gate. These parts of `full-stop` change:

- **No plan question.** Decide the plan yourself and write it on the tracking issue, with each decision and its reason. Ask only for what the next section keeps for the user, and for a **Shape** round of the `build` skill, which is no plan question.
- **Review and proof.** Decide how many review rounds and final reads run, which proof gaps you accept, and when the review stops, as `hedge proof` prints. Record each decision with `hedge decision record --mark 🤖` or `hedge proof review --agent`.
- **Stamp.** When the repo has an approval bot, slice the work to the stamp before you write code, and ask the bot for a stamp once the pull request is ready, as `full-stop` **Ready on green** says. Its verdict goes on the merge card. Never merge on the stamp alone.

## What you bring to the user at once

Ask with the question tool, in one card, only for:

- a **big gap**: a proof that cannot run on a critical pull request, or a proof the user named;
- a **blocker**: no part of the work can move without the user, such as a secret only they hold;
- a **critical issue**: an open security finding, a guard or policy refusal, a destructive action the user did not ask for, a new public contract, or a one-way door.

Keep working on every other part while the card waits.

## Shaping, grilling, and prototypes

A **Shape** round of the `build` skill, a grilling session, and a prototype session always have the user in the loop: ask each round on the question tool, and wait for the answer. The mode never answers for them.

## Merge card

When every pull request of a stack is ready, bring them together: one merge card for the stack, or for every stack of the work once all of them are ready. Show the rows to the user in full before the card: each row is the merge card line of `hedge proof gate`. For each pull request, they also say:

- the stamp verdict, or the forecast when no stamp ran;
- your recommendation on a team review: **Team review** when it makes a decision the team should know, **Heads-up** when it changes a core path, or **No team review**;
- each gap you accepted, and each known issue.

Before the card, build an explainer of the whole work across its stacks with `explain-diff`, unasked. It names every decision you made, every gap you accepted, and every known issue, so the user reviews the work through it. Link it with the rows, never in a question: a merge question holds only its exact text. Where the harness folds text written between tool calls into a one-line summary, as T3 does, send the rows and the link with `send_to_user` before you ask, so the user reads them before the card.

Each pull request that merges directly, by any merge but a `/trunk merge` comment, gets its own single-select question on the card, and so does each pull request with a gap you accepted. The question is exactly `Merge [<owner/repo>#<n>](https://github.com/<owner/repo>/pull/<n>) at <full head sha>?`; for a gap you accepted, add ` An agent accepted <each held decision as the merge gate names it, joined by ", ">.` The options are "Merge" and "Keep it open". The user's "Merge" is the merge word for that pull request at that head. Record each answer, "Merge" or "Keep it open", with `hedge decision record --mark 👤 --class merge --pr <owner/repo#n> --condition '<full head sha>: merge card'`; a "Keep it open" holds the pull request until a newer "Merge" card. On "Merge", merge in the same turn, and roll out with `rollout`. A push after the answer needs a new card.

## Last line

End every final message with `Mode: Auto` on the line with the next action.
