---
status: accepted
---

# The Mac is a full machine

Hedge installs on a Mac, and agents and T3 threads run there. Any machine, a Mac or a Linux machine, can join a Hedge. A person starts on their MacBook: they install Hedge, get their own private profile repo, and start a build in T3 Code. Later they add more machines, in the cloud or not, and every machine reads the same profile. Coder is one way to get a cloud machine, not a requirement.

This replaces the decision of 2026-11-19 that Hedge is cloud only, made in [#284](https://github.com/PostHog/hedge/pull/284). Under that decision only Linux cloud boxes ran Hedge, and the Mac and the phone ran only the T3 Code app. So a person without a cloud deployment, such as Coder, could not start a first build.

## Considered options

- **Cloud only.** Rejected: the first build waits on a cloud deployment that the person may not have.
- **The Mac is only a door to a Linux machine.** The Mac runs T3 Code, and Hedge sets up a Linux machine the person brings. Rejected: the first build still waits on a second machine.

## Consequences

- A Mac sleeps, such as when its lid closes, and its agents stop while it sleeps. Work that must go on while the person is away runs on a machine that stays on.
- Hedge on a Mac uses the T3 Code desktop app and the `t3` command that comes with it. It installs no second T3 Code.
- Apple silicon is the chip Hedge supports and tests. Intel Macs may work, but nobody tests them.
- Windows is out of scope.
- Which machine is the hub is a separate decision. This decision does not change what the hub is.
- Until a full install has run on a real Mac, `get.sh` keeps its stop on macOS.
