---
name: hedge
description: Show the person's Hedge setup on this machine, or route a Hedge request to the right skill or command. Use when the person types /hedge, asks to show their Hedge setup or status, asks what Hedge can do, or types /hedge with a request.
---

# Hedge

`/hedge` is the start screen of Hedge. Without words after it, show the
person's setup on this machine. With words after it, such as
`/hedge add a machine`, do what they ask with the right skill or command.

## Read the live setup

Read everything from this machine, never from memory. What the machine
shows now is the truth.

- **The engine.** The engine holds this skill at `packs/base/skills/hedge`:
  resolve this skill folder's link and go four folders up. When that fails,
  use `~/.local/share/hedge/engine`.
- **The command.** When `hedge` is not found, run `~/.local/bin/hedge`.
- **What to run.** Run these, and read the machine file:
  - `hedge packs`: the packs, which ones are on (`✓`), and their workflows.
  - `hedge hub status`: this machine's name and role, and the hub.
  - `hedge doctor`: what is not as the profile says.
  - `hedge machine`, only on the hub: the machines the person added.
  - `git -C <engine> log -1 --format="%h %cs"`: the engine version.
  - `~/.config/hedge/machine.json`: the role, the system, and `profileDir`,
    the folder of the profile. Run
    `git -C <profileDir> log -1 --format="%h %cs"` and
    `git -C <profileDir> remote get-url origin` for its version and repo.

Never print a token, a key, a password, or another secret, also when a
command prints one. Name only commands, packs, skills, and workflows that
this machine has. When a command fails, say so in one line, and show the
rest.

## Without words: the overview

Show one short screen, in this order:

1. **The heading.** Start with one line: "This is your Hedge. Type `/hedge`
   to see this screen again, or `/hedge <what you want>` to go straight to
   any Hedge task."
2. **Status and version.** The engine version and date. The profile repo,
   its folder, and its version. The result of `hedge doctor` in plain words:
   "all good", or each problem in one line with what fixes it. Then one
   line on what runs by itself, from the workflows that are on in
   `hedge packs`, such as "Hedge updates itself every night".
3. **Packs.** One line per pack: `✓` and its summary for each pack that is
   on, then the names of the packs that are off. Say that Hub, Slack,
   Paging (incident.io), MCP gateway, and Security need an always-on Linux
   hub.
4. **Machines and hub.** This machine's name and role, the hub or "no hub
   yet", and the other machines that you found.
5. **Customize Hedge.** Say where the person changes Hedge: open a thread
   in the `hedge-profile` project in T3 Code and say what to change. The
   agent there edits the profile's `AGENTS.md` rules, pulls in a new skill,
   turns packs and workflows on or off with `hedge packs`, or changes a
   setting, and every machine takes the change.
6. **Learn Hedge.** Type `/learn-hedge` in any thread for a lesson that
   fits the setup. The three short video lessons:
   - [What Hedge is](https://posthog.github.io/hedge/learn/what-hedge-is/)
   - [Build your first feature](https://posthog.github.io/hedge/learn/build-your-first-feature/)
   - [Ship it](https://posthog.github.io/hedge/learn/ship-it/)
   - The lesson library: [posthog.github.io/hedge/learn/](https://posthog.github.io/hedge/learn/)
7. **What you can run.** One line each:
   - `/build <what you want>`, only when `hedge packs` marks `orchestration`
     with `✓`.
   - `/hedge add a machine`, which runs `/add-hedge-machine`.
   - `/hedge learn <topic>`, which runs `/learn-hedge`.
   - `hedge doctor`, `hedge update`, `hedge packs`, and `hedge triage`.

Keep each line short. Use the person's own pack names and machine names.

## With words: route the request

Pick the first row that fits, and follow it:

| The person asks | Do this |
| --- | --- |
| To learn: a lesson, what a Hedge word means, or how a pack works | Follow the `learn-hedge` skill, at `packs/base/skills/learn-hedge/SKILL.md` in the engine. |
| To add a machine or a node, move to a Linux machine, or place the hub | Follow the `add-hedge-machine` skill, at `packs/base/skills/add-hedge-machine/SKILL.md` in the engine. |
| To change their rules, the profile's `AGENTS.md`, a skill, a setting, or their packs | The change goes to their profile. Offer a new thread in the `hedge-profile` project with `t3_thread_launch` when you have it, and link the thread. Without it, tell the person to open a thread in that project and say what to change. To only list or turn packs on or off, run `hedge packs` here. |
| A health check, the status, an update, or a bug report | Run `hedge doctor`, `hedge update`, or `hedge triage --print`, and explain the result in plain words. Ask before a command that changes the machine, such as `hedge update`, and before `hedge triage --send`, which opens a public issue. |
| Any other question about Hedge | Answer from the engine: `packs/*/pack.json`, `GLOSSARY.md`, `SETUP.md`, `docs/`, and `hedge help`. |

When no row fits, show the overview, and ask what they want.

## Voice

Short sentences, plain words, and one idea in each. Talk to the person as
"you". Use the words of `GLOSSARY.md`, never the words it marks _Avoid_.
Put each command and skill name in code, such as `hedge doctor` or `/build`.
