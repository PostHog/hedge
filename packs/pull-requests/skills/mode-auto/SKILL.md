---
name: mode-auto
description: Trigger this if the user says 'mode auto' or 'auto mode', or when `hedge mode show` prints `Mode: Auto` for this thread. The agent works on its own until each pull request is ready to merge, then brings the user one merge card with an explainer.
---

# Mode auto

You run the work on your own until each pull request is ready to merge. Then you stop and bring the user one merge card. You decide every routine question yourself and record it. The user sees your decisions once, on the merge card and in the explainer.

## Start

1. When the user just said "mode auto" or "auto mode", ask and record their choice as `hedge mode --help` says, unless `hedge mode show` already prints `Mode: Auto` from a grant of this thread (`from: granted …` or `from: inherited from thread …`). Then follow the skill of the mode that `hedge mode set` prints. When either command refuses, do what its message says, and ask any card it names as `hedge mode --help` says, with one exception: when `hedge mode set` says `Not recorded`, never run it again on the same answer, but ask the card again once the hub answers and record that new answer. When a command names no next step, stop and report that the mode is unconfirmed.
2. Put the label that `hedge mode show` prints on the work's tracking issue, in place of any other `mode:` label.

## Build

Build the work as `draft-pr` says (`full-stop` on an agent-skills pin from before the rename), with **Ready on green** on: mark each pull request ready once it passes the ready gate, and, when the repo has an approval bot, ask it for its verdict, which goes on the merge card. Never merge on the stamp alone. The user's word for one pull request changes its stop: "draft PR" holds it at Draft with Ready on green off, "ready PR" keeps this mode's Ready stop and brings that pull request's merge card on its own, apart from its stack, and "ship it" merges it once approved. These parts change:

- **No plan question.** Decide the plan yourself and write it on the tracking issue, with each decision and its reason. Ask only for what the next section keeps for the user, and for a **Shape** round of the `build` skill, which is no plan question.
- **Review level.** Where step 3 of the PR workflow sets another level, set it yourself with `hedge proof level set <level> --reason '<why>'`. When `hedge proof` refuses a read, follow `hedge proof review --help` and what the refusal prints: past the base budget (3 at low, 4 at medium, 5 at high), run up to 2 narrow `--scope final` reads with `--agent` when it is worth it (for post-stage fixes from bots, StampHog, the judge, or a proof failure), never another full or fixes panel. Three failing final reads in a row trigger the scope-cut brake. Past the agent ceiling (5, 6, or 7), list non-blocking majors under `## Known issues`, or ask the user's `--override` card only when an open blocker cannot ship under Known issues; never close and recreate a PR to reset a spent budget.
- **Proof.** Decide which proof gaps you accept, and record each with `hedge decision record --mark 🤖`.

## What you bring to the user at once

Ask with the question tool, in one card, only for:

- a **big gap**: a proof that cannot run on a critical pull request, or a proof the user named;
- a **blocker**: no part of the work can move without the user, such as a secret only they hold;
- a **critical issue**: an open security finding, a guard or policy refusal, a destructive action the user did not ask for, a new public contract, or a one-way door.

Keep working on every other part while the card waits.

## Shaping, grilling, and prototypes

A **Shape** round of the `build` skill, a grilling session, and a prototype session always have the user in the loop: ask each round on the question tool, and wait for the answer. The mode never answers for them.

## Merge card

When every pull request of a stack is ready, bring them together: one merge card for the stack, or for every stack of the work once all of them are ready. Each row is the merge card line of `hedge proof gate`. For each pull request, the card also says:

- the stamp verdict, or the forecast when no stamp ran;
- your recommendation on a team review: **Team review** when it makes a decision the team should know, **Heads-up** when it changes a core path, or **No team review**;
- each gap you accepted, and each known issue.

Before the card, build an explainer of the whole work across its stacks with `explain-diff`, unasked. It names every decision you made, every gap you accepted, and every known issue, so the user reviews the work through it. Link it in the reply above the card, never in a question: each pull request's question is exactly the one the merge gate's refusal names, `Merge [<owner/repo>#<n>](<pull request URL>) at <full head SHA>?`, and the record refuses any other text.

A pull request with a gap you accepted gets its own question on the card, as the merge gate's refusal names it. The user's "Merge" is the merge word for that pull request at that head. Record the answer, "Merge" or "Keep it open", with `hedge decision record --mark 👤 --class merge`; on "Merge" only, merge in the same turn and roll out with `rollout`. A push after the answer needs a new card. When you learn that the user merged a pull request outside the card, watch its deploy with `rollout` from its Deploy step, and change no flag.

## Last line

End every final message with `Mode: Auto` on the line with the next action.
