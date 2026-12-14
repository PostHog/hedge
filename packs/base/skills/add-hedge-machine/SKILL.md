---
name: add-hedge-machine
description: Add another machine to the person's Hedge, or place their hub. Use when the person wants another machine, node, or hub in their Hedge.
---

# Add a Hedge machine

You add a machine to the person's Hedge for them. The person answers your
questions and signs in. You run every `hedge` command. When `hedge` is not
found, run `~/.local/bin/hedge`. The engine holds this skill at
`packs/base/skills/add-hedge-machine`: resolve this skill folder's link and
go four folders up to find the engine and its `SETUP.md`.

## What works today

- **A Linux machine over SSH.** `hedge machine add <ssh host>` adds any
  Linux machine that it reaches over SSH as a node, such as an AWS EC2
  instance, a Hetzner server, or a box at home. It installs Hedge there,
  applies the same profile, signs the machine in, turns on T3 Connect there,
  and links T3 Code on the hub and the new machine.
- **A first hub on a Linux machine.** `hedge hub here` makes this machine
  the hub of the profile. The hub stays where it is placed. When an add
  leaves the profile without a hub, it says so, and
  `hedge explain hub` says what a hub is.

When the person asks for something else, say plainly that it is not built
yet, and offer the nearest step that works:

- A Mac over SSH. `hedge machine add` stops on a host that runs macOS.
- The hub on a Mac. `hedge hub here` takes a Mac, but Hedge does not
  support a Mac hub yet, and the hub cannot move later.
- Moving the hub to another machine. `hedge hub here` keeps the hub that
  the profile names.

## Steps

1. **Read the state.** Run `hedge hub status` and `hedge packs`. You now
   know this machine's name and role, the hub or that none is named, and
   the packs that are on. The machines already added are the `devboxes`
   list in the profile's `hedge.json`, plus the ones `hedge machine` lists
   on the hub.

   The profile uses Coder only when one of these holds: `hedge packs` lists
   a team pack that is on, with any mark but `·`, whose summary or setup
   note says its machines are Coder workspaces, or the hub or a machine already added has
   an SSH host that starts with `coder.`. Otherwise never name, install, or run Coder, unless
   the person asks for it and `coder whoami` passes on the machine that runs
   the add.
2. **Ask for what is missing.** Ask only what step 1 left open, with your
   question tool, one question per entry, your recommendation first:
   - **The machine.** Its SSH host, as `~/.ssh/config` names it on the
     machine that runs the add, such as `my-vm` or `hetzner-1`. Offer this
     first, and "I have no SSH host yet" second. For the second, ask for the
     `<user>@<address>` they log in with and the path of their SSH key, and
     add a host to `~/.ssh/config` there, as "Linux 1" in `SETUP.md` shows.
     Only when the profile uses Coder, also offer a Coder workspace,
     `coder.<workspace>`.
     Take only a host of lowercase letters, digits, dots, and dashes that
     starts with a letter or a digit and not with `box-`, the names
     `hedge machine add` takes. Ask again for any other answer, and never
     put it in a command.
   - **The hub**, only when none is named and the person wants one. Say
     that the hub cannot move later. Recommend this machine when
     `uname -s` prints `Linux` and it stays on. Otherwise recommend a Linux
     machine that stays on, set up as "Hedge on a Linux machine" in
     `SETUP.md` says. For this machine, also ask the SSH name that the other
     machines reach it by, such as `my-hub`, with the same rule as the host.
3. **Place the hub**, when the person picked this machine. Check that
   `uname -s` prints `Linux`. On any other system, stop: tell the person
   that a Mac hub is not supported yet, and that `hedge hub here` does not
   refuse it yet. Run
   `hedge hub here <ssh name>`, then `hedge hub status`: it prints this
   machine as the hub.
4. **Check the route.** The add runs on the hub: here when this machine is
   the hub or when no hub is named, else over SSH:

   ```sh
   ssh -t <hub> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; hedge machine add <ssh host>'
   ```

   On the machine that runs the add, `ssh -o BatchMode=yes <ssh host> true`
   passes before you go on. Read "A plain Linux machine" in `SETUP.md`
   first. It names what the machine needs before the add. When
   `hedge hub status` names a hub, the new machine reaches the hub under
   the hub's host, as that section says: on the new machine
   `ssh -o BatchMode=yes <hub host> true` passes too before you go on.
   Skip this check only when both the new machine's host and the hub's
   host start with `coder.`: then the add signs the new machine in to
   Coder itself.
5. **Add the machine.** Before it starts, tell the person which sign-ins
   come: GitHub, Claude when their plan uses Claude, ChatGPT when it uses
   Codex, and T3 Connect. Run the add in the background and read its output
   as it comes:
   - **`▶ <sign-in>`.** Say what it is for. Give the person the link and any
     one-time code it prints. The add goes on by itself when they finish.
   - **`$ ssh -t <ssh host> claude auth login`.** Claude's sign-in needs
     the person's keyboard. Stop the add. Ask the person to run this in a
     terminal of their own on the machine that runs the add, and to tell
     you when it is done:

     ```sh
     ssh -t <ssh host> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"; claude auth login'
     ```

   - **`✗ <reason>`, or a stop.** Do what the message says.

   After a stop, run the same add again. It starts again from the start, and
   passes each sign-in that is done.

   The add is done when it prints `<ssh host> is your devbox now.` When a
   line before it says `<ssh host> does not link back to this machine`, the
   machine is added but not linked both ways: do what that line says, then
   run the same add again. A line that starts with `· No hub is named yet`
   is for step 7. Other lines that start with `·` name steps that step 6
   covers.
6. **Finish the steps left for the person.** When the add prints
   `Left for you on <ssh host>:`, give the person each line and its
   command. When they are done, run `hedge apply` on that machine.
7. **Explain the hub**, only when the add printed a line that starts with
   `· No hub is named yet`. A Hedge with one machine needs no hub, so the
   person may not know the word.
   - **Show the explainer.** Run `hedge explain hub --card` and save its
     output to `~/.cache/hedge-setup/hub-explainer.html`. Show the file with
     T3's `html_preview` tool, then with `html_render`. When those tools are
     missing, run `hedge explain hub` and send its text as it is.
   - **Ask** which machine becomes the hub, with your question tool. Say
     that the hub stays where it is placed. Offer the new machine, this
     machine only when `uname -s` prints `Linux`, and "Not now". Recommend
     this machine when the line says that the profile does not list it,
     else the new machine.
   - **This machine.** Follow step 3.
   - **The new machine.** First check that both machines' profiles track
     the same branch. The add cloned this machine's profile repository
     there, so compare only the branch each one tracks, whatever its remote
     is called. Run
     `git -C <dir> config --get "branch.$(git -C <dir> branch --show-current).merge"`
     here, with the `profileDir` of `~/.config/hedge/machine.json` as
     `<dir>`, and
     `ssh -a <ssh host> 'p="$HOME/.local/share/hedge/profile"; git -C "$p" config --get "branch.$(git -C "$p" branch --show-current).merge"'`.
     Each prints a ref such as `refs/heads/main`. When the two differ, place nothing: tell the person that the new
     machine's profile tracks another branch, so a hub placed there does
     not reach this machine. Otherwise ask the person to run this in a terminal
     of their own on the machine that ran the add, and to tell you when it
     is done:

     ```sh
     ssh -a -t <ssh host> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"; hedge hub here <ssh host>'
     ```

     Then run `hedge update` here, then `hedge hub status`: it prints
     `<ssh host>` as the hub. When it does not, tell the person that the
     hub did not reach this machine's profile.
   - **Not now.** Place nothing. Tell the person that
     `hedge hub here <its SSH name>`, run on the machine that should be the
     hub, names it later, and that `hedge update` on each other machine
     then takes it.
8. **Check.** Run `hedge doctor` on the new machine. It names nothing to
   fix. Ask the person to check that the machine shows in T3 Code's
   **Settings → Environments**. When it is missing, pair it as step 10 of
   `SETUP.md` says.

Steps 7 to 10 of the engine's `SETUP.md` hold the details of each sign-in,
the hub, and pairing.

To take a machine out again, run `hedge machine remove <ssh host>` on the
hub. Ask the person before you run it.
