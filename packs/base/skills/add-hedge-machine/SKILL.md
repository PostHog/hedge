---
name: add-hedge-machine
description: Add another machine to the person's Hedge, or place their hub. Use when the person wants another machine, node, or hub in their Hedge.
---

# Add a Hedge machine

You add a machine to the person's Hedge for them. The person answers your
questions and signs in. You run every `hedge` command.

## What works today

- **A Linux machine over SSH.** `hedge machine add <ssh host>` adds a Coder
  workspace or a plain Linux machine as a node. It installs Hedge there,
  applies the same profile, signs the machine in, turns on T3 Connect there,
  and links T3 Code on the hub and the new machine.
- **A first hub on a Linux machine.** `hedge hub here` makes this machine
  the hub of the profile.

When the person asks for something else, say plainly that it is not built
yet, and offer the nearest step that works:

- A Mac over SSH. `hedge machine add` stops on a host that runs macOS.
- The hub on a Mac. Place the hub on a Linux machine that stays on.
- Moving the hub to another machine. `hedge hub here` keeps the hub that
  the profile names.

## Steps

1. **Read the state.** Run `hedge hub status` and `hedge machine`. You now
   know this machine's name and role, the hub or that none is named, and
   the machines that were added. When `hedge` is not found, Hedge is not set
   up on this machine: point the person to `SETUP.md` in the engine and
   stop.
2. **Ask for what is missing.** Ask only what step 1 left open, with your
   question tool, one question per entry, your recommendation first:
   - **The machine.** Its SSH host, as `~/.ssh/config` names it on the
     machine that runs the add. A Coder workspace is `coder.<workspace>`.
   - **The hub**, only when none is named. Recommend this machine when it
     runs Linux and stays on. Otherwise recommend a Linux cloud box, set up
     as the hub by `SETUP.md`.
3. **Place the hub**, when the person picked this machine. Run
   `hedge hub here`. Then run `hedge hub status`: it prints this machine as
   the hub.
4. **Check the route.** On the machine that runs the add, run
   `ssh -o BatchMode=yes <ssh host> true`. It passes before you go on. The
   add runs on the hub: here when this machine is the hub, else over SSH:

   ```sh
   ssh -t <hub> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; hedge machine add <ssh host>'
   ```

   For a plain Linux machine outside Coder, read "A plain Linux machine" in
   `SETUP.md` first. It names what the machine needs before the add.
5. **Add the machine.** Before it starts, tell the person which sign-ins
   come: GitHub, Claude, ChatGPT when their plan uses Codex, and T3 Connect.
   Run the add in the background and read its output as it comes:
   - **`▶ <sign-in>`.** Say what it is for. Give the person the link and any
     one-time code it prints. The add goes on by itself when they finish.
   - **Claude's sign-in** draws its own terminal screen. Ask the person to
     run the same add in a terminal of their own, and wait for their word.
   - **`✗ <reason>`, or a stop.** Do what the message says, then run the
     same add again. It skips the steps that are done.

   The add is done when it prints `<ssh host> is your devbox now.`
6. **Finish the steps left for the person.** When the add prints
   `Left for you on <ssh host>:`, give the person each line and its
   command. When they are done, run `hedge apply` on that machine.
7. **Check.** Run `hedge doctor` on the new machine and `hedge machine`
   on the hub. The new machine is listed, and its doctor names nothing to
   fix. Ask the person to check that the machine shows in T3 Code's
   **Settings → Environments**. When it is missing, pair it as step 10 of
   `SETUP.md` says.

`SETUP.md` is in the engine, at
`${HEDGE_ENGINE_DIR:-$HOME/.local/share/hedge/engine}/SETUP.md`. Steps 7 to
10 there hold the details of each sign-in, the hub, and pairing.

To take a machine out again, run `hedge machine remove <ssh host>` on the
hub. Ask the person before you run it.
