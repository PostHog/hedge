# Waits

How a T3 thread waits, and what Hedge checks before a turn ends.

## Questions

Read **Questions** in `~/.agents/guides/t3.md` before asking.

- Ask each round of questions for me, such as the unsettled questions of a **Brief** or **Shape** round in `build` or a round of the `grilling` skill, with your harness's question tool when it has one. Give each question its own entry: a short form of its title as the header, its body as the question, your recommendation as the first option marked "(Recommended)", and the other choices after it. I type any other answer in the tool's free-text field. When a round has more questions than one call takes, ask the rest in more calls in the same turn. Make the round's other tool calls first, such as a park comment or a notice. Without a question tool, and in a thread that asks in prose as **Waiting on me** below says, the round is your final message.

## Thread states

- **Working**: a turn runs, or the thread waits on something that wakes it without me, such as a pull request watch, a child task, a thread wait, or a background command.
- **My move**: a card needs my answer, T3 shows **Needs you** for a task, or the turn ended with no active wait. It is in my inbox.
- **Settled**: the thread owns no open pull request and asks nothing. It may wait on its own scheduled check.
- **Snoozed**: hidden until a date. Snooze a thread only when I ask for it. A snooze hides the thread's pull requests and questions behind a timer.

## Waiting on an event

Keep the thread Working only when the event you await can wake you and let you continue without me. If you need me now or no such event exists, follow **Waiting on me**. An unrelated watch can hide even a reply marked ❓.

Before an owning thread waits, read every page of `list_thread_pull_requests`. Check each open PR you own within this turn's scope, starting at the bottom of each stack. Respect explicit holds. A scheduled check for one PR covers only that PR.

1. Do the work you can now on each independent PR. Check GitHub approval at the current head, the PR's review budget and the proof judge's verdict separately.
2. For each blocked PR, name the next step and the event that lets you take that step. Verify that it wakes this thread. If another PR must land first, check how its merge will reach you. Watching the dependent PR alone misses that merge.
3. Before waiting for review, verify a running review or a review request on the current head. Follow the repository's review route for missing requests. Check any team follow-up separately from GitHub. Confirm who owns it and whether it already went out. Report a missing handoff to the owner instead of repeating the request.

If one PR needs me or no event can unblock it, follow **Waiting on me** even when another PR has a working watch. A refused card leaves no pending question for that action. Report the refusal and keep that action blocked.

- **A pull request**: call `watch_pull_request`.
  - With `until: "merged"`, T3 wakes the thread on failed checks, passed required checks, new comments or reviews, conflicts, and once on the merge or close. It does not wake the thread for a merge or close that the thread made itself through the CLI. Use it when you act on the pull request yourself, such as a merge after approval.
  - Use `until: "checks"` for a handoff after checks only when this is the last wait. With other waits, use `until: "merged"` and follow **Waiting on me** on the check result if I need to act.
  - If a watch ends after many comment-only wakes, renew it only if you still need that event.
  - T3 announces passed checks once per commit. A rerun at the same commit, such as after a description edit, passes in silence, and a new watch does not change that. Wait for that rerun as for **A command**, below.
- **A child task**: its completion wakes you. Do not poll it.
- **Another thread**: call `t3_thread_wait`. When it returns a finished run, act on it in the same turn. When it times out with `next`, end the turn. When it times out without `next`, read its status. While it runs, call it again. When it needs input, answer it or follow **Waiting on me**.
- **A command** that needs me follows **Waiting on me**. For a deploy or CI run that can finish without me, wait in one call that blocks until it ends. When it outlasts the shell's foreground limit and your tools include `t3_background_wait`, run it in the background and pass its task id to `t3_background_wait`. Without that tool, as on Codex, keep the command in one shell session and wait on it in blocking calls that each end within the limit.

## Nothing to wake it

When T3 cannot detect the event, such as a reply by email, follow **Waiting on me**. For a timed check with no open PR and nothing I need to do now, follow the next section. Never snooze a thread to hide a wait.

## Waiting on its own schedule

For a post-deploy check or a timed re-check in a thread that owns no open pull request, bind a `schedule_task` to the thread and check that it has a next run. Then settle the thread with `t3_thread_organize`. The task wakes the thread. A clean check settles it again; a problem or a question keeps it in my inbox. After a merge, the `rollout` skill's **Settle between checks** says what each check reads.

## On each wake

Read the live state first: a wake can name an old head. Then do what you can alone, such as fixing CI, answering review-bot threads, or running the gate. When the next move is mine, end the turn with the status and my next action, or ask.

## Waiting on me

Follow **Hand back to me** in `~/.agents/guides/t3.md` in the same turn, including for a blocker without a question. Keep one pending question card per thread. A new card reaches me even if I snoozed the thread. A card already open when I snoozed it stays hidden until the snooze ends. To message a thread that waits on a card, follow **Thread messages** in the T3 guide.

A thread whose title starts with a mark in `orchestration.proseTitles` asks in prose: write the questions, numbered, in your last message.

## Owning thread

Each pull request you open for me, including each stack layer, has one **owning thread**. It keeps the link until merge, close or transfer. It handles comments, CI and conflicts as `babysit-pr` says and starts the merge once it is ready and I gave the merge word.

- In a map or loop whose lanes run as `delegate_task` subthreads, the conductor or coordinator owns the pull requests, as `~/.agents/guides/t3.md` says.
- Ask Hedge's question as it prints it, with the PR as `owner/repo#n`, a Markdown link or its URL, and put context before it, never in it. Record my answer with the command the card names, and never ask me again.
- My "Merge" answer on a merge card is my merge word in the thread that asked it, for that pull request at that head. That thread merges or enqueues it in the same turn, as soon as the merge gate lets that head through: a `hedge proof gate` pass at that head, except in a repository that skips the gate. It never hands the word to another thread, and never asks me to repeat it in another thread. A new head voids it.
- Keep watches for real external waits and through transfer to another thread. A park that needs my action follows **Waiting on me**. Respect any snooze I requested.
- Hand each open pull request over before the thread settles, archives, or moves, to a thread on the same machine: `hedge pr handover` finds the new thread only in this machine's T3.
  1. Ask the thread that takes it over to link it with `link_pull_request` and watch it with `watch_pull_request`.
  2. Check with `list_thread_pull_requests` that the new thread links and watches it.
  3. Run `hedge pr handover --pr <url> --to <thread id>`, then settle the old thread.

## What Hedge checks

With the `question-guard` workflow on, the `orchestration` pack checks the first three when a turn ends, and the last when you call the question tool. A turn-end check sends a turn back once; when you end the turn again, it ends. Threads whose title starts with a mark in `orchestration.proseTitles` skip the prose check, and so do most child threads. The checks are a safety net, not the rule: follow this guide whether or not a check fires.

- **A decision in prose in a hidden thread.** When your last message asks me a decision in prose, and the thread stays out of my inbox after the turn because it is snoozed, waits on a task or a thread, or watches checks or an approval, Hedge sends the turn back. Ask with the question tool. When you cannot, because a skill asks in prose or I turned the card down, end the turn with your complete reply again: T3 shows only the last message.
- **A background command left running.** When a Claude background shell that this turn started still runs and no `t3_background_wait` waits on it, Hedge sends the turn back. Follow **Waiting on an event** or **Waiting on me** for that command, or end the turn again when it is a server meant to outlive the turn.
- **A wait that nothing wakes.** When your last line starts with ⏳ or 🔕 and the thread waits on nothing that wakes it: no pull request watch until it merges or whose checks still run, no running child task or background task, no thread wait, and no scheduled check bound to it, Hedge sends the turn back. Child threads skip this check. Give the wait something that wakes it, as **Waiting on an event** says, or end the turn on my move. Hedge also sends the turn back when that line waits on CI and T3 already announced the pass at this commit, because T3 stays silent about a rerun.
- **A card in a prose thread.** Hedge denies the question tool in a thread whose title starts with a mark in `orchestration.proseTitles`.

With the `pr-owners` workflow on, the `pull-requests` pack refuses to settle or archive a thread with `t3_thread_organize` while it owns an open pull request that no other open thread links. Hand it over first, or close or merge it. It also refuses to settle or snooze a thread I pinned.

The file `~/.config/hedge/ask-guard.off` turns off the background, wake, and card checks on a machine. The prose check stays on.
