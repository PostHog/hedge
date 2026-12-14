# Getting started

This guide sets up Hedge by hand. Start on your Mac, or on one Linux VM.
Then grow: make one always-on Linux VM your **hub**, and add more Linux VMs
as **nodes**. Any Linux VM that you reach over SSH works: AWS EC2, Hetzner,
a box at home, or a Coder workspace. Coder is optional. The setup agent of
the [README](../README.md) runs the Mac steps for you; this guide shows what
it does, and the Linux steps.

You need:

- the T3 Code app on your Mac. Add T3 Code on your phone once your machines
  are linked;
- a GitHub account;
- a Claude plan, a ChatGPT plan, or both;
- for each Linux VM: x86_64 or arm64, an SSH login as your own user, not
  root, the Linux prerequisites in the [README](../README.md#set-it-up-by-hand):
  `curl`, `git`, `tar`, `sha256sum`, `python3`, cron, and systemd's user
  manager, with lingering on so T3 Code keeps running after you log out. An
  administrator turns it on once with `sudo loginctl enable-linger <user>`.

Not built yet: adding a Mac over SSH, a Mac as the hub, moving an existing
hub, and the MCP gateway or hub HTTPS on a Mac whose hub is not a Coder
workspace. When you hit one, run `hedge triage`.

## 1. Start on your Mac

Skip to step 2 to start on a Linux VM instead. Hedge does not move an
earlier Fleet on a Mac yet: on a Mac that ran Fleet, `get.sh` stops and turns
off Fleet's launchd jobs and installs nothing.

Open the T3 Code app once, so it writes its `t3` command to `~/.t3/bin`.
Setup needs that command. Then, on your Mac, run this as yourself, not with
`sudo`:

```sh
export PATH="$HOME/.t3/bin:$PATH"
curl -fsSL https://raw.githubusercontent.com/PostHog/hedge/main/get.sh | sh
```

When Apple's Command Line Tools are missing, `get.sh` asks macOS
to install them and stops: finish the window that opens, then run the same
line again. `get.sh` installs the GitHub CLI and Bun when they are missing,
then starts `hedge setup`. Setup asks the same
questions and sign-ins as on Linux (step 2), makes your profile repo, and
applies your packs to the Mac. Your agents run on the Mac, so they stop
while it sleeps. [The Mac in Hedge](mac-path.md) says what `get.sh` does on
a Mac.

## 2. Install Hedge on a Linux VM

Create a Linux VM that stays on, with your provider: an AWS EC2 instance, a
Hetzner server, a box at home, or a Coder workspace ("On Coder" below). Give
it a 200 GB disk when it will be the hub, and a 500 GB disk for a node. Give
it an SSH host in your Mac's `~/.ssh/config` that logs in as your own user,
and check that SSH works:

```sh
ssh <ssh host> true
```

Open a shell on the VM with `ssh <ssh host>`, and run this as yourself, not
with `sudo`:

```sh
curl -fsSL https://raw.githubusercontent.com/PostHog/hedge/main/get.sh | sh
```

`get.sh` installs the GitHub CLI, Bun, and the `t3` command when they are
missing. Then it starts `hedge setup`. Setup asks plain-language questions.
Where it shows a default, press ↵ to take it.

`get.sh` puts `~/.local/bin` and `~/.bun/bin` on your `PATH` in your login
file, which this shell has already read. Before the next steps, put them on
the `PATH` of this shell too, or open a new shell:

```sh
export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"
```

Setup asks you to sign in. A sign-in prints a link, and often a code. Open
the link on your Mac or your phone:

| Sign-in | What it asks |
| --- | --- |
| GitHub | The code from the terminal on `github.com/login/device`, then your approval. Hedge asks for `repo`, `read:org`, `admin:public_key`, `admin:ssh_signing_key`, and `workflow` once, so it can make your profile repo, add your keys, and push to large repos, where GitHub can ask for `workflow` even when a push changes no workflow file. |
| Claude | Your Claude account in the browser. Paste the code it shows back into the terminal. Only when your plan includes Claude. |
| ChatGPT | The code from the terminal, on the page it prints. Only when your plan includes Codex. Setup checks the sign-in with a real request, because a stale sign-in still looks signed in. When your ChatGPT account or workspace turns device code sign-in off, turn it on in ChatGPT's settings under Security, or ask the workspace admin. Without it, run `ssh -L 1455:localhost:1455 <ssh host>` on your Mac, run `codex login -c 'cli_auth_credentials_store="file"'` in that SSH session, open the link it prints on the Mac, and run setup again. |

Setup creates the private repo `<login>-hedge` in your GitHub account and
saves your answers there. When you started on your Mac, setup finds that
profile and starts from its packs. Setup shows the name before it creates the repo, and
you can type another. It marks the repo with the GitHub topic
`hedge-for-<login>`, so setup on your next machine finds it without the name.
When setup cannot add the topic, it prints the command that adds it. When a team pack you picked names a profile org, setup creates `<login>-hedge`
in that org instead, private to the org, where teammates may read it.
Setup first looks for a profile you already have, also with an older name
such as `hedge-profile`, `hedge-profile-<login>` or `fleet-profile`, and
keeps it with its name. When the Memory pack is on and you have no separate
memory repo yet, setup points `context.repo` at that same profile repo, so
memory (`memory/`), dreams (`dreams/`), and the context library live there too.
If you already have a personal profile, setup keeps it
and prints the two commands that move it to the org. Then it applies your
packs to the hub and checks the result with `hedge doctor`. It ends with a
screen that lists your packs and what runs by itself.

If you stop, or a step fails, run the same line again. Every step skips what is
done.

## 3. Make it your hub

Still on the VM, turn on T3 Connect:

```sh
t3 up --connect
```

It prints a link to sign in to T3 Connect. Open it on your Mac or your phone,
and sign in with the account that the T3 Code app uses. In T3 Code, open
**Settings → Sharing & access**, sign in, and turn on **T3 Connect** too.

Then pick the hub's name: the SSH name your other machines reach it by. The
hub reaches itself under that name too, when `hedge machine add` updates
it. Hedge's SSH calls never ask for a password or a host key, so first check
that this passes on the hub itself. On a Coder hub, sign the hub in to Coder
first, as "On Coder" says:

```sh
ssh -o BatchMode=yes <hub name> true
```

Then make this VM
your hub under that name, and turn on the Hub pack. The MCP gateway starts
off, because it needs Docker on the hub:

```sh
hedge hub here <hub name>
hedge packs --add hub --workflows mcp-gateway=off
```

`hedge hub here` saves the name as the hub in your profile. It names only a
first hub: moving an existing hub is not supported yet, so pick the name
before you run it.

## 4. Add more Linux VMs

Create each VM as in step 2, but do not run `get.sh` there: the hub
installs Hedge on it. Give the VM an SSH host in the hub's `~/.ssh/config`
that logs in as your own user. Then give the machine an SSH host for the
hub, named as in your profile, as `SETUP.md` step 9 says. The machine uses
it for the hub's served ports and credentials, so check on the machine that
`ssh -o BatchMode=yes <hub name> true` passes. Then run
`hedge machine add <ssh host>` on the hub.

Before it installs anything, it checks that the machine runs Linux on x86_64
or arm64, logs in as your own user, not root, has `curl`, `git`, `tar`,
`sha256sum`, and `python3`, and runs systemd with a user manager that
answers over SSH. When a check fails, it says what to fix.
`hedge devbox add` is the same command.

It runs these steps on the machine, in this order. It shows each one as it
starts:

| Step | What it asks |
| --- | --- |
| Install Hedge | Nothing. It runs `get.sh` on the machine at the engine ref your profile pins. |
| Sign in to Coder | Nothing, and only for a Coder workspace, whose host starts with `coder.`. It makes a token on the hub and signs the workspace in with it. |
| Sign in to GitHub | Type the code that the machine prints on `github.com/login/device`. |
| Apply your profile | Nothing. It clones your profile repo on the machine and applies it. |
| Sign in to Claude | Open the link it prints, sign in, and paste the code back into the terminal. |
| Sign in to ChatGPT | Open the link it prints and type the code it shows. |
| Link T3 Connect | Open the link that `t3 up --connect` prints on the machine and sign in. |
| Link T3 Code | Nothing. It pairs T3 Code on the hub and the machine. |

When it ends, it prints that the host is your devbox now, and that the hub
took it. If a step stops, run `hedge machine add <ssh host>` again. It
starts again from the start, and a step that still holds passes at once.

`hedge machine` lists your nodes. When a new node replaces an old one,
`hedge machine remove <ssh host>` on the hub takes the old one out of your
profile and unlinks it in T3 Code.

## 5. Start threads on the nodes

In the T3 Code app, open **Settings → Environments**. The hub and the nodes
show there through T3 Connect. To start new threads on the nodes, open
**Load balancing**, turn it on, and set your Mac to **Manual only**. Set the
hub to **Manual only** too, unless your profile lists it in `devboxes`: a
hub that is a member takes new threads like a node.

## On Coder

A Coder workspace is one more Linux VM. Hedge needs no Coder, but when you
have a Coder deployment, it can create your VMs, and `hedge machine add`
signs a workspace in to Coder by itself.

With the Coder CLI on your Mac, sign in to Coder and create two workspaces: a hub with a 200 GB
disk and a node with a 500 GB disk. When the template has no secret
parameter, give every template parameter with its own `--parameter`, so you
see each value Coder uses. Set the dotfiles
parameter to the SSH address of your profile repo:
`git@github.com:<login>/<login>-hedge.git`, with your login in lower case in
the repo name. When you have a profile from before, use its name, such as
`git@github.com:<login>/hedge-profile.git` or
`git@github.com:<login>/fleet-profile.git`. Coder clones it with the workspace's Git SSH key, so a
private profile works. Its `https://github.com/` address fails on a private
repo, because the box has no GitHub sign-in yet. `hedge setup` makes `<login>-hedge` in step 2 when you
have none. When setup prints another repo in step 2, such as a profile in a
team's org, change the dotfiles parameter of each workspace to
`git@github.com:<repo>.git` in the Coder web app: open the workspace, go to
**Settings → Parameters**, set it, and submit.

When the template has a secret parameter, do not run `coder create` for it:
a value you pass with `--parameter` stays in your shell history, and Coder
can print the default of one you leave out. Create that workspace in the
create form of the Coder web app, with the name that the commands below use:
`hedge-hub` or `hedge-node-1`. Pick the preset None when the form shows a
preset picker, and leave a secret that has a default as it is. Coder keeps
each value of that form with the build, so anyone who can see the workspace
can read it. Then run the other lines of the block below: `coder login`, the
two `coder schedule stop` lines, and `coder config-ssh`.

```sh
coder login <your Coder URL>
coder create hedge-hub --template <template> --preset none --parameter <disk parameter>=200 --parameter <dotfiles parameter>=git@github.com:<login>/<login>-hedge.git --yes
coder create hedge-node-1 --template <template> --preset none --parameter <disk parameter>=500 --parameter <dotfiles parameter>=git@github.com:<login>/<login>-hedge.git --yes
coder schedule stop hedge-hub manual
coder schedule stop hedge-node-1 manual
coder config-ssh --yes
```

Add one `--parameter` for each other parameter of the template. Do not use
`--copy-parameters-from`: Coder then takes the copied workspace's values
over every `--parameter` you pass.

`coder schedule stop <workspace> manual` turns off the stop schedule, but a
build that is already running can keep a stop time from its template.
[`scripts/check-workspace.sh`](../scripts/check-workspace.sh) checks both:
`sh check-workspace.sh hedge-hub <parameter>=<value>...` prints `ok` for each
parameter that has the value you passed, and for a workspace that runs with
no stop time. Pass it only the disk size, the region, the instance type, and
the dotfiles repo, never a private value. It prints no value and no token.
When the disk size or the region is wrong and the template does not let it
change, delete the workspace and create it again.

With the default prefix, the workspace `hedge-hub` is the SSH host
`coder.hedge-hub`. Use it as `<ssh host>` in step 2.

Before the SSH check of step 3, install the Coder CLI on the hub when it is
missing, and sign the hub in to Coder, so the hub reaches itself and each
workspace over SSH. Its hub name is then `coder.hedge-hub`. The CLI comes
from your Coder deployment, so its version matches. Run the first three
lines before step 3, and the last line in step 4:

```sh
command -v coder || { mkdir -p ~/.local/bin && curl -fsSL "<your Coder URL>/bin/coder-linux-$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/')" -o ~/.local/bin/coder && chmod +x ~/.local/bin/coder; }
coder login <your Coder URL>
coder config-ssh --yes
hedge machine add coder.hedge-node-1
```

## Change things later

Run these on the hub, or on a node:

- `hedge packs` lists your packs. `hedge packs --add <pack>` and
  `--remove <pack>` turn one on or off.
- `hedge settings` lists your settings. `hedge set <pack.key>=<value>` changes
  one.
- `hedge doctor` checks a box against your profile without changing it.
- `hedge update` moves the engine and your profile forward. Each box also
  runs it every night.
- `hedge refresh` asks each pack source that follows a branch, such as a
  skills repository, whether it moved. When it moved forward, it updates the
  files your packs place, such as skills, guides, and instructions, and leaves
  steps, settings, and jobs to the nightly update. Each box runs it every
  five minutes. Your skills are links into Hedge's copy of each source, so an
  edit to a skill is an edit in that copy. Hedge keeps it: `hedge refresh`,
  `hedge apply`, and `hedge update` leave that source where it is and name the
  edited files until you commit or undo them. `hedge refresh` also takes no
  rewritten branch; `hedge update` does.

A skill can need other skills. It lists them in `metadata.requires` in its
`SKILL.md`, such as `requires: code-review handoff`. Hedge links each one
from your skill sources, even when no pack names it, and `hedge doctor` names
one that it cannot find. Hedge reads `metadata.requires` only from a
`SKILL.md` that is a plain file, not a link.

## When setup goes wrong

`hedge triage` collects what the Hedge maintainer needs to fix a setup
problem: the versions of Hedge, T3 Code, Claude Code, Codex, gh, Bun and your
OS, the `hedge doctor` output, the step that failed and its error, the setup
timings, and the setup transcript. It removes tokens, keys, email addresses,
hostnames and home paths, and shows you the report. Then you pick: open a
public issue on `PostHog/hedge` with it, save it to a file to send
yourself, or neither.

Hedge offers the public issue only when it can prove that the report names no
private pack source. Your profile, your setup draft and your installed packs
must use only Hedge's default sources and packs, and the profile and the
setup records must name no `--team` value and no repository outside them. A `teams.json` file
in `~/.config/hedge` must hold no team. When Hedge cannot read
one of these files or cannot prove this, it saves the report to a file, and
`--send` saves it too. When your profile lists a pack that ships as
TypeScript, such as Slack, Hedge always saves the report to a file.

The setup transcript may still name these things, because Hedge wrote them or
the report removes them. Your note and the other records get none of them.

- Your profile repo, when Git finds one origin URL for your profile checkout,
  in its own config, and it is the one `hedge setup` clones,
  `https://github.com/<login>/<login>-hedge.git`.
  The report shows it as `<profile repo>`, and its owner as
  `<profile owner>`.
- Hedge's own yes/no prompts, the share-usage question included, when the
  answer is empty, a yes or a no, and the usage docs link that the
  share-usage question prints.
- The Codex token endpoint, in the token refresh error that starts setup's
  own line about the failed Codex test request.

Your profile's `context.repo` setting may also be that same profile repo,
which setup writes when your memory and context live in the profile.

When Hedge saves a report that it cannot prove is safe, do not post it in a
public issue. Send the file in a private message to the person who set up
Hedge for your team. If you set up Hedge alone, or your team lets you share
the names in it, open a
[new issue](https://github.com/PostHog/hedge/issues/new) and ask the Hedge
maintainer for a private channel. Do not attach the file there.

An agent can run `hedge triage --print` to show you the report in the chat,
and `hedge triage --send` once you say yes. `--save <file>` writes it to a
file, and `--note <text>` says what went wrong.

[The Hedge page](https://posthog.github.io/hedge/) shows what each
pack does, and builds the setup prompt with your picks.
