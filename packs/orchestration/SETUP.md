# Setup note: Orchestration

Read this when the person picks the Orchestration pack.

**Maps** and **side threads** work with defaults. A map is one issue that
lists tickets; the thread the person wrote in shapes it with them and starts
one subthread per ticket under its lineage. Maps
live in the issues of their profile repo unless they name another
repo with `--set orchestration.tracker=<owner/name>`.

Three workflows run by themselves on a schedule and start off:
`quality-loop`, `signal-loop`, and `pr-digest`. Each runs on one machine only, on
the first node the profile lists, or on the hub when there is no node.
While that node is stopped, they do not run; take it out
with `hedge machine remove <host>` and they move to the next node. Each needs
answers:

| Setting | What to ask | Used by |
| --- | --- | --- |
| `orchestration.loops` | One entry for each repo the loops improve, as a JSON list. Each entry names the `project`, the folder of a repo they already opened in T3 Code on that machine, and the `qualityArea`, the paths in that repo the loops may change, such as `src/api`. An entry can also name its `criticalPaths`, its `signalSource`, and its `ledger` directory. Each entry needs a ledger of its own: one entry may leave `ledger` out and use `orchestration.loopLedger`. | The two loops |
| `orchestration.digestProject` | The folder of a repo they already opened in T3 Code on that machine, where the digest starts its thread. | The PR digest |
| `orchestration.ledgerRepo` | A private repo for the loops' ledger. It records production numbers, so it stays private. | The two loops |

Each entry gets its own nightly tasks, `hedge:quality-loop:<folder>` and
`hedge:signal-loop:<folder>`, named after the last folder of its project, so
two entries need two folder names. `hedge apply` leaves out an entry that
lacks a field, repeats a folder name or shares a ledger, and says why. Hedge
turns off the tasks of an entry that leaves the list, and turns off the single
task from before entries once the task of the entry in its project is in T3
Code. A profile that still sets `orchestration.loopProject`,
`orchestration.qualityArea`, `orchestration.criticalPaths` and
`orchestration.signalSource` reads them as one entry, and the PR digest runs
in that `loopProject`.

On a first setup, recommend them off: they run at night without a person,
and they need a node and a repo the person works in. Setup leaves them off.
When they want the loops now, ask the answers before step 7, and add
`--workflows quality-loop=on` and the answers as `--set` lines. Once a node
runs, turn one on with its answers:

```sh
hedge packs --workflows quality-loop=on --set orchestration.loops='[{"project":"<folder>","qualityArea":"<paths>"}]' --set orchestration.ledgerRepo=<owner/name>
```

## Question guard

The `question-guard` workflow is on by default. It installs one hook file,
`hooks/ask-guard.ts`, for two events in Claude and Codex:

- **Stop.** A top-level T3 thread that ends its turn with a decision in prose
  is stopped once and told to ask with the question tool. When that check lets
  the stop pass, the wake check below runs.
- **PreToolUse on the question tool.** A card in a thread whose title starts
  with one of your prose titles is turned back. See below.

A message that an agent or `hedge thread send` sends to a thread whose
running turn waits on a question card steers that turn by default on Claude
and Codex, which steer without interrupting. The card stays open, and the
thread's agent reads the message when the person answers. In mode `auto`,
`hedge thread send` sends `queue` to a thread that waits on a card when the
message is a slash command, such as `/goal`, which T3 can run at once and
stop the turn, or when the thread runs on another provider, such as
Antigravity, whose steer can fail a turn that waits on a card.

### Threads that ask in prose

Some threads get messages that a job queues into them, such as one alert
thread for each incident. A pending question card holds those messages until
the person answers it. The setting `orchestration.proseTitles` names the
title starts of such threads, separated by commas, such as `⚠️, 🚨`. It is
empty by default. A thread whose title starts with one of them:

- ends its turn with a decision in prose, and the Stop check lets it pass;
- gets each `AskUserQuestion` or `request_user_input` call denied, with the
  reason to write the questions in its last message.

The match ignores the emoji variation selector, so `⚠️` also matches `⚠`. The
card check lets a card pass on any error, and while
`~/.config/hedge/ask-guard.off` exists.

### Wake check at Stop

A handoff to the user takes priority over a wait. Hedge sends the agent
back once if it ends on ⏳ waiting on the user or if a watch or other work
hides a ❓ reply without a pending card. This also applies in prose threads.
The agent keeps the PR links, pauses watches that keep the thread Working,
finishes outstanding waits and asks for a reply. On reply it checks live
state before resuming. The hook itself only reads thread state.

For external waits, a top-level T3 thread whose last line starts with ⏳ (it waits on someone
else) or 🔕 (it waits on its own scheduled check) is stopped once when nothing
can wake it. A fork counts as top-level. Hedge never snoozes or settles the
thread. A thread that waits
belongs in T3's waiting state, so the reply tells the agent to give the wait
something that wakes it: `watch_pull_request` with `until: "merged"` for a PR,
including one in the merge queue; the lane's `delegate_task` child or
`t3_thread_wait`; or `schedule_task` bound to the thread for a check at a time.

The stop passes when any of these holds:

- the kill switch file exists, or a stop hook already continued this turn;
- the thread waits on a child task, a thread wait, or a command or monitor it
  awaits. A command or monitor the thread does not await, such as a dev
  server, is no wait, as in T3. A subagent thread of the thread that still
  runs, waits on a question, or awaits work of its own counts; a fork of the
  thread does not;
- T3 awaits a PR watch of the thread: the watch runs `until: "merged"`,
  its checks still run or are not read yet after a push, or its PR merged,
  and the PR's stack did not dismiss it. This is T3's own rule for an
  awaited watch task. T3 shows no task while a turn runs, so the check
  reads the watch on the PR itself. A watch whose checks finished, such as
  one on a PR in the merge queue, one that waits on an approval, or one on
  a closed PR, is no wait unless it runs `until: "merged"`;
- on Claude, a subagent, a monitor, a background shell, or a session cron
  runs;
- an enabled scheduled task bound to the thread has a next run time in
  T3's state, a real time in the UTC form T3 writes, also one that is due
  and has not run yet;
- the thread is snoozed, waits on a question card, is a subagent thread, a
  side chat or a workflow agent step, or was delegated from another machine;
- the hook runs in a model session that another one started, such as a review
  a lane runs with `codex exec`. The model sessions that Hedge starts (the
  judge, reviewers, and `hedge context add`) get
  no `T3CODE_THREAD_ID`, so the check never runs in them;
- any read fails, or the check takes longer than 10 seconds. A check that
  answers after the deadline lets the stop pass, and the hook process exits
  once it has answered.

## Loop pause

The `loop-pause` workflow is on by default. It installs `hooks/loop-pause.ts`
for PreToolUse in Claude and Codex so a quality-loop or signal-loop coordinator
cannot launch a subthread while paused. The setting
`orchestration.loopLedger` names the loops' ledger directory, which holds
`limits.md`, `lanes.md` and `signals.md`. With a context library, it defaults
to its `quality-loop` directory. A coordinator that a loop entry's nightly task
starts reads the `ledger` of its entry instead, when the entry has one. Two commands also read it, and `--ledger <dir>`
names another one:

- `hedge loop check-pause [--ledger <dir>]` exits 0 while the loops run, 1
  while they are paused, and 3 when `limits.md` cannot be read, has no
  `Paused:` line, says anything but a plain `yes` or `no` (a note may follow
  after a comma, a semicolon, a spaced dash, or in closed brackets, and any
  markup around the word must match), or has `Paused:` lines that disagree.
- `hedge loop next-id --kind lane|signal [--ledger <dir>]` prints the next
  lane or signal id, one past the highest row in `lanes.md` or `signals.md`,
  follow-up rows such as `L012b` included. A lane id fails closed: while
  `check-pause` would exit 1 or 3, `next-id --kind lane` exits the same way,
  prints why, and reserves no id, so a coordinator settles the lanes that
  ended, keeps its watches and post-deploy checks, records a no-op run, and
  starts no lane. A signal id works while the loops are paused, so triage
  still records what it found.
  It reserves each id with an exclusive file create under
  `~/.local/state/hedge/loop-ids/`, keyed by the ledger directory's real
  path, so two coordinators on one machine that share a checkout never get
  the same id. Two checkouts are like two machines: write the row and push the
  ledger right after.

## What this pack does for you

You type /build and say what you want. The agent sizes the work first. A
small change goes straight to a draft pull request. A feature gets one issue
as its plan. A large change becomes a map: the thread you wrote in shapes it
with you, then builds it with one subthread per ticket. You talk to that one
thread only. A side fix starts in its own thread.
