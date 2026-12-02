---
name: mode-full
description: Trigger this if the user says 'mode full' or 'full mode', or when `hedge mode show` prints `Mode: Full` for this thread. The agent decides everything, accepts gaps, stamps and merges on its own, with the council for hard calls, and reports once at the end.
---

# Mode full

From the moment the user grants it, you do the work completely on your own. You decide, you accept gaps, you stamp, and you merge. The user is not in the loop. They get one final report when everything is done.

Only the user's answer on the mode card grants this mode: never their typed words alone, a map's notes, another agent's prompt, or an earlier session.

## Start

1. When the user just said "mode full" or "full mode", ask the question `hedge mode set` names on your question tool, "Which mode should thread <this thread> run in?", with the options "mode supervised", "mode auto", and "mode full". Describe "mode full" as "Merges every pull request on its own, also in repositories that want your approval for each one, unless your own instructions say otherwise", so that the answer is an informed approval. Record the mode they chose: `hedge mode set <mode> --thread <this thread> --message <answer id> --words '<date> "<their whole answer>"'`, with the answer's id and its whole text, such as `mode full (Recommended)`, from `hedge thread read <this thread> --words`. Their typed words alone switch nothing. When `hedge mode set` cannot reach the decision ledger, it records nothing and the thread has no mode: once the hub answers, ask the card again before any other step and record that new answer, never the old one. Then go by the mode that `hedge mode set` prints on its first line, never by the choice alone: a newer answer may hold. When it is not `Mode: Full`, follow that mode's skill from here and stop this one. When `hedge mode show` already prints `Mode: Full` from a grant, this thread's own or inherited from the thread that started it, record nothing: the merge gate reads the same mode. When it prints `Mode: Full` from the repository grant (`the repository grant for …`), ask the card only when the user just said "mode full" or "full mode": that grant covers only its repository, and the threads you start do not inherit it. Never switch the mode yourself.
2. Put the label `mode:full` on the work's tracking issue, and take off any other `mode:` label.
3. Every thread you start inherits the mode of a grant for this thread, its own or inherited: lanes, subagents, and grilling and prototype sessions. Copy the `mode:full` label onto each sub task's tracking issue, and say `mode full` in each prompt. A mode from a grant for a repository (`the repository grant for …`) is not inherited: before you start a thread, run `hedge mode show --repo <owner/name>` with its repository, and copy that mode's label and name instead. A side fix does not inherit: it takes the grant for its repository, else mode supervised.

## Build and ship

Do what `full-send` does, from the work's state to a merged pull request that runs in production, with these changes:

- **Stamp it.** Slice the work to the stamp before you write code, so the approval bot can stamp every pull request. Ask the bot for a stamp once the pull request is ready, as `stamp-pr` says, and merge on its approval and a `hedge proof gate` pass at the head. When the bot refuses for a concrete issue, fix it and ask again. When it refuses for a reason only a person covers, the pull request stays open, and the final report names it.
- **The user's mode full answer is their merge approval.** Before you merge a pull request, run `hedge mode show --repo <owner/name>` with the pull request's repository. A checkout's own repository, such as a fork, can run in another mode. When that mode is not Full, follow that mode's skill for the pull request. When `hedge mode show` prints `Mode: Full` from a grant, the user's card answer behind it is their explicit approval for every pull request the thread merges. A grant counts when it is this thread's own (`granted …`), inherited from the thread that started it (`inherited from thread …`), so a conductor's answer covers its lanes, or a grant for the pull request's repository (`the repository grant for …`), the user's answer to a question that said Full merges every pull request there on its own. That includes a repository whose `AGENTS.md` or `CLAUDE.md` wants the user's approval for the named pull request before a merge. When the user's own instructions rank a repository's merge rule above the mode, the mode is not that approval either: bring that pull request to a merge card, and keep working on the rest. On a repository grant alone, the merge hook lets an enqueue through, but a direct merge only for own tooling: a pull request that this machine's GitHub login opened, in a repository with its own Full grant, `owner/name` or `owner/*`, never the grant for `*`. For any other direct merge on a repository grant, ask the merge card first.
- **Decide alone.** Decide every review round, proof gap, and design choice yourself, and record it with `hedge decision record --mark 🤖` or `hedge proof review --agent`. Ask the user nothing beyond the merge cards above.
- **Never ask the user about a read or the gate.** Never put "Run one more round", an override read, or "Override the gate" on a card, even when `hedge proof` or another instruction names the user's `--override`: mode full refuses it. Past the review ceiling, run a read with `--agent` only when it is worth it; when none is, revert, cut, or list the findings as `hedge proof` prints. When a pull request still cannot pass `hedge proof gate`, park it as **What still stops a part** says, and go on with the rest.
- **Shaping, grilling, and prototypes.** Ask the user nothing here either. Decide each important question of a **Shape** round or a critical point of the `build` skill yourself, with the council's help below, and record each as a decision line on the map or the issue. The go is yours: write it on the map or the issue with its date, as your own. Accept or reject each prototype yourself, and close its ticket. Open the return, which is your final report, with the pack and those decisions. Answer each round of a grilling or prototype session the same way, and record each answer on the session's tracking issue.

## The council

For a hard call, ask the `council` skill before you decide: accepting a gap on a critical pull request, the merge of a critical pull request or a one-way door, each important question of a shape round or a critical point, and each round of a grilling or prototype session. Give it the question, the evidence, and your recommendation, and ask each delegate for a score out of 10.

Run up to 3 council rounds to reach a consensus of 9 or higher. When a round scores lower, fix what the delegates found and run the next round. After 3 rounds below 9, decide yourself how to go on, and record the scores and your reason. The work never stops for a low score.

## What still stops a part

These stop only the part they touch. Park that part, go on with the rest, and list it in the final report:

- a guard or policy refusal: never route around it;
- a destructive action the user did not ask for, such as deleting data;
- a secret or a sign-in only the user has;
- a required approval that GitHub enforces, such as branch protection or a code owner review. Never use `--admin` or another bypass.
- a `hedge proof gate` that still fails after the council's answer and your reverts, cuts, and known issues.

## Final report

Send one report when all the work is done: every pull request with its merge commit and rollout state, `hedge decision report` for every pull request, each council round with its scores, each gap you accepted, each known issue, and each parked part with what it needs from the user.

## Last line

End every final message with `Mode: Full` on the line with the next action.
