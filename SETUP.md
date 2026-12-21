# Set up Hedge with the person

You are an agent in T3 Code. The person pasted the prompt from the Hedge
README or the Hedge page. Set up Hedge with them. Pick the path first. Only
the Coder path installs or uses the Coder CLI: on every other path, never
download, install, or run `coder`.

- **This Mac**: when the prompt has the line
  `Where Hedge runs: this Mac`, follow
  [Hedge on this Mac](#hedge-on-this-mac) at the end of this guide.
  Ask no question about the path.
- **Coder workspaces**: only when the prompt has the line
  `Where Hedge runs: cloud` or `Where Hedge runs: coder`, when the person
  asks for Coder, or when a team pack they pick needs Coder workspaces.
  Follow steps 1 to 11.
- **Every other prompt**, also a plain "Set up Hedge with me": run
  `uname -s`, then ask one question with your question tool, "Where should
  Hedge run?". When `uname -s` prints `Darwin`, offer **This Mac**
  (recommended) and **A Linux machine over SSH**. When it prints `Linux`,
  offer **This Linux machine** (recommended) and **Another Linux machine
  over SSH**. For This Mac, follow
  [Hedge on this Mac](#hedge-on-this-mac). For a Linux machine,
  follow [Hedge on a Linux machine](#hedge-on-a-linux-machine). Follow
  steps 1 to 11 only when the person asks in their answer to use Coder
  workspaces; an answer that only names Coder, such as "no Coder", does not.

## How you work

- **Guide.** Before each step, say in one or two plain sentences what it does
  and why. Size it to what they know (step 2).
- **Ask with your question tool.** Every choice goes through it. Each option
  says what the person gets and what they give up, and one option is marked
  as recommended. Put independent questions in one call. When your question
  tool takes fewer questions in one call, ask the rest in a second call right
  after the first.
- **Secrets go through the secret prompt.** Ask for every secret, such as an
  API key, a token, or a code to paste, with the host's secret prompt (in T3
  Code, its `request_secret` tool), delivered as a file. Never ask in chat,
  and never send a paste to a Terminal window. Say in one line what the
  secret is for and where to make it. Then give the file to the command as
  the step shows, on its standard input or in a variable, also over SSH.
  Only when the host has no secret prompt, run the command in a Terminal
  window (see "Terminal only for a terminal screen"), where it asks for the
  secret itself. A secret that a Coder template parameter asks for is not
  yours to ask for, type, or pass: step 5 says what to do with it.
- **Say a word before you use it.** The first time you say a Hedge word to the
  person, such as workflow, pack, profile, hub, or node, explain it in one
  plain line.
- **Keep it short.** One or two sentences per explanation.
- **Run every command yourself.** The person answers, approves, and does their
  own sign-ins in their browser. A sign-in on a Linux machine prints a link
  and often a one-time code: give both to the person, and say what the sign-in is for.
- **Show, then tell.** Where a step names a visual, show it as a page in the
  chat when you can (T3 Code shows HTML pages that agents publish). Otherwise
  describe it in three lines of text.
- **One PATH.** Your shell may have started before an install put a command
  on it, and a command over SSH does not read the box's login files.
  Begin every command that runs `hedge`, `gh`, `bun`, `claude`, `codex`, `t3`,
  or `coder`, here or over SSH, with
  `export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH";`.
- **When a step fails.** Explain its last lines and fix what they name. When
  it still fails, or the cause is not clear, offer `hedge triage` on the
  machine where Hedge installs: the hub on the Coder path. It exists after
  the install makes `~/.local/bin/hedge` there. Run
  `hedge triage --print --note "<the failed step and its last line>"` there,
  over SSH when it is another machine, and show the person the report. It opens a **public** issue for the Hedge
  maintainer, with private details taken out, so ask before you run the same
  command with `--send`. When `gh` is not signed in, or Hedge cannot prove
  the report names no private pack source, `--send` saves the report to a
  file, says where, and exits 1. That exit is not a new failure.
- **Terminal only for a terminal screen.** A command that draws its own
  screen in a terminal and reads the person's keys there, such as
  `claude auth login` on a Linux machine, runs in a Terminal window: write it to a
  file in `~/.cache/hedge-setup` that ends in `.command`, with a `#!/bin/sh`
  line and the `PATH` line above, make it executable, and `open` it. Ask them
  to tell you when it ends. Each step that needs this says so. When you do
  not run on a Mac, give the person the command to run in their own
  terminal instead.

## Picks from the page

The prompt can end with a list that starts with `My picks from the Hedge
page:`. The person chose these on the Hedge page, so do not ask for them
again. When a step uses a line, say the pick back in one sentence and go on.
Ask everything else as the steps say. Without the list, ask every question.

| Line | How to use it |
| --- | --- |
| `Packs on the first setup` | The packs for step 6, picked one by one. `none` means no pack. Still ask the AI plan, and read each pack's setup note. |
| `Packs once the hub runs` | The answer to item 2 of step 9. `none` means no pack, so skip item 2. |

The page names packs only. Each pack's setup note still asks which of its
workflows to turn on and which settings it needs. On a rerun of setup (step
1), the packs in their profile win over the page's picks: see step 1.

A prompt from an earlier page can carry more lines. Use them too:

- `Where Hedge runs`: `this Mac`, `cloud`, and `coder` pick a path, as the
  top of this guide says. Any other value, such as `Mac only`, picks no
  path: ask "Where should Hedge run?" as the top says.
- `Workflows on the first setup` and `Workflows once the hub runs`: add the
  list to the command of that step as `--workflows`, without the spaces. Such
  a line wins over a workflow flag from a setup note.
- `Setting`: add `--set <key>=<value>` to the setup command in step 7, once
  for each line.

## While something runs

Steps 5, 7, and 9 start commands that take minutes. At the first wait, in
step 5, show the three-minute lesson "What Hedge is", unless the person
knows all three in step 2. Do not ask first. In T3 Code, download it where
you run and show it in the chat, so it plays there:

```sh
mkdir -p ~/.cache/hedge-setup && curl -fsSL -o ~/.cache/hedge-setup/what-hedge-is.mp4 https://posthog.github.io/hedge/assets/lessons/what-hedge-is.mp4
```

Then read the home folder with `echo "$HOME"`, and show the video in your
reply with its full path, never with `~`, such as
`![What Hedge is](/Users/<login>/.cache/hedge-setup/what-hedge-is.mp4)`,
and under it the lesson page
`https://posthog.github.io/hedge/learn/what-hedge-is/`, which plays it in a
browser when the chat cannot. Send both right after the download, with
T3's `send_to_user` tool. Without that tool, put both in the final message
of your turn. Never put them only in text before another tool call: T3 Code
folds that text into one line, and the person never sees the video. In a
terminal, or when the download fails, give the page link only.

At each later wait, explain one of these, in two or three lines, and do not
repeat one. Skip a topic that does not fit their picks:

- **T3 Code's inbox.** A thread that finishes or waits for them shows up in
  the inbox. They answer it there, on the Mac or the phone.
- **The Slack trigger.** With the Slack pack, their own `:t3code:` reaction
  on a Slack message starts a thread about it.
- **Threads on nodes.** T3 Code starts each new thread on a node. The thread
  keeps working while the Mac sleeps or is closed.
- **What runs each night.** The hub and each node run `hedge update` every
  night, so they take the newest engine and their profile by themselves.
  After the first, each new Claude or Codex session on the machine names
  what changed in Hedge since the one before. The last screen of setup lists the other jobs under "Runs by
  itself".

Say whether the step runs once or again later. The install and each sign-in
run again on every `hedge machine add` of a box, and a sign-in that still
holds passes at once. `hedge update` runs again every night by itself.

## Coder workspaces (only when asked or using a Coder-backed team pack)

Before creating a workspace or signing in, check which team pack the person
will use. If that is unclear, ask first. With the PostHog staff pack, use
`hogli devbox:setup` and `hogli devbox:start` on the local machine.
Hedge skips remote Coder sign-in and refuses token grants for these profiles.
Skip the standalone Coder instructions below, even when both packs are on.

On a PostHog hub, `hedge apply` and `hedge doctor` check whether Coder still
lists a workspace that the old pool recorded. If a workspace remains or Coder
cannot confirm retirement, Hedge warns you and keeps the old cleanup jobs
installed. The jobs cannot manage boxes. Other updates and checks continue.

Save your work, unlink each old box and retire it in Coder. Run `hedge apply`
again. Once Coder confirms that all recorded IDs are gone, a successful apply
clears those records. Later updates no longer need Coder for this check.
Generic grants stay disabled. Existing tokens stay valid until revoked or expired.

Follow steps 1 to 11 only on the Coder path at the top of this guide. Never
start them for a plain setup prompt.

On this path, setup goes from nothing to a passing `hedge doctor` on a
**hub** and one or more **nodes**: Coder workspaces, Linux boxes in the
cloud. Agents run only there. The machine you run on, usually their Mac,
keeps only the T3 Code app and the Coder CLI. Install nothing from Hedge
here: run every `hedge` command, and the Hedge install, on the hub over SSH.

## 1. Check this machine and Coder

Run `uname -s` and `id -u`. Go on when the user ID is not `0`. Hedge needs
nothing else here but the Coder CLI.

**Coder CLI.** When `command -v coder` finds nothing, download
`https://coder.com/install.sh` to `~/.cache/hedge-setup/coder-install.sh`,
read it, and run it. It needs no Homebrew and no password:

```sh
sh ~/.cache/hedge-setup/coder-install.sh --method standalone --prefix "$HOME/.local"
```

When `coder whoami` fails, sign in. Read their Coder address from the `url`
file in Coder's settings folder: `~/Library/Application Support/coderv2` on a
Mac, `~/.config/coderv2` on Linux. Ask for the address only when that file is
missing. Coder needs a session token: it lets this machine act as them in
Coder, and they make one at `<coder address>/cli-auth`. Ask for it with the
secret prompt, delivered as a file, and sign in with it:

```sh
CODER_SESSION_TOKEN="$(cat <file>)" coder login <coder address>
```

Without a secret prompt, run `coder login <coder address>` in a Terminal
window, where it asks for the token itself. Coder is done when `coder whoami`
passes. When they have no Coder deployment, stop the Coder path, and ask
"Where should Hedge run?" as the top of this guide says, without Coder.

**An earlier setup.** Run `coder list`, and ask whether one of the running
workspaces is the hub of an earlier Hedge or Fleet setup. Their boxes can
have any name, so offer each running workspace whose name starts with
`hedge-` or `fleet-` as an option, and "None" too; they can name another one
in their own answer. Check only the workspace they name. Never check every
workspace: an account can have dozens, and each check takes an SSH session:

```sh
ssh coder.<name> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; hedge hub status'
```

Run `coder config-ssh --yes` first when `ssh coder.<name>` finds no host.
When a hub answers, show its packs with `hedge packs` there, and ask:

- **Change only what they name** (recommended): run `hedge packs` on the hub
  with `--add`, `--remove`, and `--workflows` for each change, and follow the
  setup note of each pack they add. Then check the hub as in step 8, and end
  with the `/hedge` overview of step 11. Skip step 9: its command sets first-install defaults, such as
  `mcp-gateway=off`, that would change what they did not name. Everything
  else stays as it is.
- **Run setup again**: setup reuses their profile repo and starts from its
  packs, workflows, and settings. In the step 7 command, leave out the
  packs of step 6, and name only what changes with `--add`, `--remove`, and
  `--workflows`. Everything else stays as it is. Files they changed by hand
  are kept, and step 8 shows them. Skip step 5 for the hub.

  The profile's packs win over the picks from the page. Add each picked
  pack that the profile does not have with `--add`. When the profile has a
  pack that the picks leave out, name it and ask whether to keep it, the
  recommended option, or to remove it with `--remove`.

An earlier Hedge or Fleet that runs on this Mac stays as it is until the hub
works. Then offer to stop an earlier Hedge: stop each of its `dev.hedge.*`
jobs with `launchctl bootout gui/$(id -u)/<label>`, and move its
`~/Library/LaunchAgents/<label>.plist` out of that folder so that it does
not start at the next login. Do not run `launchctl disable` on it: a later
Hedge on this Mac loads its jobs under the same labels. Tell them they can
delete `~/.local/share/hedge` by hand afterwards.

Hedge does not move an earlier Fleet on a Mac yet, so leave it as it is.
Do not run `get.sh` on this Mac: on a Mac without an earlier Fleet, it
installs Hedge.

## 2. Ask everything in one call

Ask these questions now, in one call of your question tool. Then the
creation and the setup do not wait for the person. Setup notes can add
questions later (step 6). Leave out each question that the picks from the
page already answer. On a rerun of setup (step 1), leave out the Packs
question: setup starts from the packs in their profile.

1. **New to you.** A multi-select question: "Which of these are new to you?"
   with T3 Code (the app you are talking in), Hedge (what it sets up),
   Cloud boxes (Linux machines in the cloud, such as Coder workspaces, where
   agents keep working while the Mac sleeps), and "None, I know all three".
2. **Nodes**, with the options of step 4.
3. **Packs**, with the options of step 6.
4. **AI plan**, with the options of step 6.
5. **Usage**, with the options of step 6.

Also find their GitHub login: run `gh api user --jq .login` when `gh` works
here, and otherwise add it as a sixth question. Step 5 needs it.

Each pick in question 1 adds an explainer to a later step:

| New to | Add |
| --- | --- |
| T3 Code | In step 3: a **thread** is one agent conversation with its own task. A **worktree** is a separate checkout of the same repo, so several threads change code at once without touching each other. T3 Code shows every box's threads on the Mac and the phone. |
| Hedge | In step 3: the picture, and one pack from step 6 with one of its workflows as an example. |
| Cloud boxes | In step 4: what a hub and a node are, and why agents run there. |

When the packs are "One by one", ask the multi-select of step 6 right after.

## 3. Show what Hedge is

Fetch the picture from
`https://raw.githubusercontent.com/PostHog/hedge/3eb9856d8dc12fc7968aac5da4f55fb79591c594/docs/hedge.svg`
and show it. Then say: Hedge runs your agents in the cloud, not on your Mac.
It installs agent rules, skills, and workflows on your hub and your nodes. A
**workflow** is one way of working that agents follow, such as a draft pull
request for every fix. A **pack** is a set of workflows that you turn on as
a whole. Your answers go to your **profile**, a private GitHub repo named
`<login>-hedge`, so every box you add gets the same setup. Setup proposes the
name, and you can type another. When a team pack keeps its members' profiles
in the team's GitHub org, setup asks where the profile goes before it makes
one: in the org, as `<login>-hedge`, where teammates and their agents can read
it, or in the person's own account. The org is recommended, but an org member
often cannot delete or move a repo there. A profile from before keeps its
name and its place, such as `hedge-profile` or `hedge-profile-<login>`.

## 4. The hub and the nodes

Hedge sets up one **hub** with a 200 GB disk and one **node** with a 500 GB
disk, both Linux boxes in the cloud that stay on while the Mac sleeps. The
hub links the boxes, watches their disks, and keeps the pack secrets, such
as the Slack, incident.io, and MCP gateway sign-ins. The nodes
are where threads do the work. Step 2 asks how many nodes, with these
options:

- **One node** (recommended): enough for a few threads at once. Add more
  later, when the load grows.
- **Two nodes**: twice as many threads at once. The hub, two nodes, and the
  Mac use 4 machines of T3 Connect, so this needs a paid T3 Chat plan.

They can name more nodes in their own answer. Below, "the nodes" means as
many as they chose.

**T3 Connect's limit.** A free T3 Connect account links up to 3 machines.
The hub, each node, and the Mac each use one, and so does every other
machine already on their account, such as an old hub that they keep until
its replacement works. Before step 5 creates anything, count the machines on
their account, from the T3 Connect page in T3 Code's account menu, plus the
new ones. When the count is over 3, say so and let them choose: fewer nodes,
removing a machine they no longer use from that page, or a paid T3 Chat
plan, which they link in T3 Code's account menu under **T3 Chat** → **Link
T3 Chat** (up to 10 machines with Pro).

## 5. Create the hub and the nodes

Create every workspace now, at once, and go on to step 6 while they start.
Show each command as you start it. Put only values that are not secret on a
command line: every program on the Mac can read the arguments of a running
command. A private value that is not a secret, such as an email address,
shows as `<private>` in a command you show, and you never print it back.
You never ask for, type, or pass a secret, such as a token or a key. Item 4
says what to do with a template parameter that holds one.

1. **Names.** Use `hedge-hub` and `hedge-node-1`, `hedge-node-2`, and so on.
   When `coder list` already has a workspace by that name that they do not
   reuse, add the next free number instead, such as `hedge-hub-2`, so the
   new box and the one it replaces never share a name. Ask for a name only
   when they want another. Below, `<hub>` and `<node>` stand for them, and
   `<name>` for any of them.
2. **Template.** List them with `coder templates list`. When there is one,
   use it; ask only when there are more. Read its parameters with the
   engine's script. It asks the Coder API for the parameters of the
   template's active version, with the session token on `curl`'s standard
   input, so the token never shows. `coder templates pull` needs an
   organization name that a member often cannot pass, so do not use it.
   Download the script once, and read it:

   ```sh
   mkdir -p ~/.cache/hedge-setup && curl -fsSL https://raw.githubusercontent.com/PostHog/hedge/3eb9856d8dc12fc7968aac5da4f55fb79591c594/scripts/template-parameters.sh -o ~/.cache/hedge-setup/template-parameters.sh && cat ~/.cache/hedge-setup/template-parameters.sh
   ```

   Then run it:

   ```sh
   sh ~/.cache/hedge-setup/template-parameters.sh <template>
   ```

   It prints one line per parameter: its name, its type, and whether it
   is `mutable`, `ephemeral`, or a `secret`. It prints a default value only
   for a number, a `bool`, or a parameter with a fixed list of allowed
   values, and then prints that list too. For any other parameter it
   prints only `default hidden` or `no default`, because free text can be
   a credential, also when nothing names it one. It marks a parameter as a
   secret when its name or description names a token, a key, a password,
   or another credential.

   When the script fails, open the template's page in the Coder web app,
   `<coder address>/templates/<template>`, and ask the person to read you
   the parameter names and their allowed values from it, never a value of
   a secret.

   Find the disk size, the region, the dotfiles, the dotfiles branch, the
   secret parameters, and the ephemeral parameters.
   A secret is a parameter that holds a token, a key, a password, or another
   credential: the script marks it `secret`. Never ask about a secret.
   Sort each other parameter by the first row of this table that fits it:

   | Parameter | What you do |
   | --- | --- |
   | The disk size | Pass the size that item 4 gives. |
   | The dotfiles | Pass the profile repo of item 3, as `git@github.com:<profile repo>.git`. |
   | The dotfiles branch, such as `dotfiles_branch` | Pass its default, mostly empty, which is the profile's default branch. Setup saves the answers to the branch the box checks out, so a box on another branch never changes the default branch. |
   | The region | Ask. |
   | Another parameter without a default | Ask. |
   | Another parameter with a `default hidden` | Ask for the value to pass. The person reads the default on the template's page in the Coder web app. When it holds a credential, it is a secret. |
   | Another parameter with a default | Pass its default. |

   Ask every question of the table in one call.
3. **Profile repo.** The dotfiles parameter is their profile repo, so each
   start of a workspace applies their profile. Find it before you create:
   when `gh` works here, run
   `gh repo view <repo> --json nameWithOwner --jq .nameWithOwner` for
   `<login>/<login>-hedge`, then for the older names `<login>/hedge-profile`
   and `<login>/fleet-profile`, and use the first that answers. A profile
   with a name the person typed has the GitHub topic `hedge-for-<login>`:
   `gh repo list <login> --limit 10000 --json nameWithOwner,repositoryTopics`
   shows it.
   Otherwise use `<login>/<login>-hedge`, with the login in lower case:
   `hedge setup` makes it in step 7. Until then,
   the workspace's dotfiles script finds no repo and says so in its start
   log. That is expected. A team pack can keep the profile in its GitHub org
   instead; step 7 checks the repo again. Below, `<profile repo>` is the
   `owner/name` you found.

   Coder clones the dotfiles with the workspace's Git SSH key. The profile
   is private, so give its SSH address, `git@github.com:<profile repo>.git`.
   Its `https://github.com/` address fails with `Write access to repository
   not granted`, because the box has no GitHub sign-in yet.

   A node's dotfiles install fails until `hedge machine add` in step 9 has
   signed it in to GitHub and turned on lingering. Until then, each
   `ssh coder.<node>` prints `A startup script exited with an error` and the
   start log. That is expected: say so once, and go on.
4. **Create.** Give the hub a 200 GB disk and each node a 500 GB disk.
   When the template has an ephemeral parameter, stop and tell the person:
   this guide does not set up such a workspace, because Coder drops or
   repeats ephemeral values on each restart. When the template has a
   secret parameter, with a default or without, never run `coder create`
   for it: the Coder CLI asks for each parameter that a command leaves
   out, also with `--yes`, and prints the default, so a secret would show
   in your output. Ask the person to create each workspace in the Coder
   web UI instead: they open the template's create form; if the form shows
   a preset picker, they pick **None**, so that no preset locks a field.
   They give the workspace the name from item 1, and fill in the values
   you give them. They leave a secret that has a default as it is, and
   type a secret without a default themselves. When a secret is
   `git_name` or `git_email`, tell them that the word "author" in a Git
   author name or email makes the script mark it a secret. When the form
   describes it as only their Git commit name or email, they keep its
   default, or type their own when it has none. When its description
   names a token, a key, or a password, it is a real secret. You never
   ask for it. Tell them first that Coder keeps each value of the form
   with the workspace's build, so anyone who can see the workspace can
   read the secret they type. Coder does this for every workspace made
   from that template, so they decide whether to type it. When they tell
   you the workspace name, go on with item 5.

   When the template has no secret parameter, run `coder create`. Pass each
   parameter with its own `--parameter`, also those where the default is
   right, so Coder asks nothing and you see each value it uses.
   `--preset none` stops the preset question that `--yes` does not skip:

   ```sh
   coder create <name> --template <template> --preset none --parameter <disk parameter>=<200 or 500> --parameter <region parameter>=<region> --parameter <dotfiles parameter>=git@github.com:<profile repo>.git --parameter <other parameter>=<value> --yes
   ```

   Never use `--copy-parameters-from`: Coder then takes the copied
   workspace's values over every `--parameter` you pass.

   Start the hub and the nodes at once, each in the background. They take
   minutes; use the wait (see "While something runs").
5. **Keep them running.** Agents work there while the Mac sleeps:
   `coder schedule stop <name> manual`.
6. **Check them.** When a create ends, check that the workspace runs, that
   no stop time ends it, and that the parameters this guide sets have the
   values you passed: the disk size, the region, the instance type, and the
   dotfiles repo. Never pass a private value to the check. The check never
   takes or prints a private value: it reads the build's parameter list from
   Coder, compares only the parameters you pass, and prints only parameter
   names, never a value or the Coder session token. Download the check once,
   and read it:

   ```sh
   mkdir -p ~/.cache/hedge-setup && curl -fsSL https://raw.githubusercontent.com/PostHog/hedge/3eb9856d8dc12fc7968aac5da4f55fb79591c594/scripts/check-workspace.sh -o ~/.cache/hedge-setup/check-workspace.sh && cat ~/.cache/hedge-setup/check-workspace.sh
   ```

   Then run it for each workspace, with those parameters of its create:

   ```sh
   sh ~/.cache/hedge-setup/check-workspace.sh <name> <parameter>=<value> <parameter>=<value>
   ```

   The step is done when every line starts with `ok`. Do what each `x` line
   says, and run the check again. To change a parameter that the template
   lets change, ask the person to open the workspace in the Coder web app,
   go to **Settings → Parameters**, set the value you give them, and
   submit. Coder then builds the workspace again with that value. Never
   change a parameter with the Coder CLI: its update command changes
   nothing while the workspace uses the template's active version, and its
   restart command can ask for a parameter and print its default, also a
   secret's. A parameter that the template does not let change, such
   as the disk size or the region, needs a new workspace: ask, then
   `coder delete <name>` and create it again, before setup touches it.
7. **SSH.** Run `coder config-ssh --yes`. The step is done when
   `ssh coder.<name> true` passes for each workspace.

## 6. What they want

Step 2 asks these. Skip the packs question when the picks from the page name
the packs:

- **Packs.** "Recommended" and "One by one". Recommended is the Base group
  of the catalog,
  `https://raw.githubusercontent.com/PostHog/hedge/3eb9856d8dc12fc7968aac5da4f55fb79591c594/src/catalog.json`:
  give its `blurb`, and name the parts it turns on: Quality gates,
  Orchestration, Communication, Memory, and Guards. For one by one, ask a
  multi-select question with the packs below whose row says "Always". A pack
  whose row says "Step 9" needs a hub that runs, so step 9 offers it. Base
  is always on.
  [The Hedge page](https://posthog.github.io/hedge/) shows what each pack
  does.
- **AI plan.** Claude, ChatGPT, or both: it decides the sign-ins and the
  model defaults. Recommend the agent they set up in T3 Code.
- **Usage.** "Share anonymous usage with the Hedge team?", with "Share" and
  "Do not share". Recommend neither. Say in one line what sharing sends:
  setup events and one heartbeat a day from the hub, under a random install
  ID, with no names, prompts, code, or machine names. PostHog drops the IP
  address once it adds a country, region, and city. When the prompt has a
  `Visit code` line, also say that sharing links the install to that visit
  of the Hedge site, so the team sees which page led to it.
  [Usage data](https://github.com/PostHog/hedge/blob/main/docs/usage-data.md)
  lists every event.

For each pack they pick whose row names a setup note, read that note from
the engine repo, such as
`https://raw.githubusercontent.com/PostHog/hedge/3eb9856d8dc12fc7968aac5da4f55fb79591c594/packs/slack/SETUP.md`
for the Slack pack, and follow it in step 7. Read only the notes of the
packs they picked. Ask the questions of all the notes together, in one call,
before step 7. A `hedge` command in a note runs on the hub over SSH, with the
`PATH` line, as in step 7. Run the steps that a note puts after the setup
command only once step 7 has named the hub.

| Pack | What it does | Offer it | Setup note |
| --- | --- | --- | --- |
| `pull-requests` | Every change passes proof, a second-model review and a QA swarm before it merges, and a nightly loop you turn on improves one area. | Always | `packs/pull-requests/SETUP.md` |
| `orchestration` | Type /build and say what you want: small work goes straight to a pull request, big work becomes a map whose open scope and architecture follow your mode before building on its own, and side work gets its own thread. | Always | `packs/orchestration/SETUP.md` |
| `communication` | Agents write in your voice, give short updates, and share plans and previews as links. | Always | `packs/communication/SETUP.md` |
| `integrations` | Claude Code and Codex get the official GitHub, Context7, and Convex plugins, and Claude can hand work to Codex. | Always | `packs/integrations/SETUP.md` |
| `memory` | One private repo holds what your agents learn and what you save, and every box reads it. | Always | `packs/memory/SETUP.md` |
| `guards` | Hooks stop an agent's shell commands from running network code, using GitHub outside your owners, or pushing past review. | Always | `packs/guards/SETUP.md` |
| `slack` | Your own reaction or @Hedge mention in Slack starts a T3 thread about it, through the shared Hedge Slack app. Mention @Hedge again in that Slack thread to follow up. | Always | `packs/slack/SETUP.md` |
| `incident-io` | An agent that watches a risky change pages you, and only you, through incident.io when it goes wrong. | Always | `packs/incident-io/SETUP.md` |
| `posthog-self-driving` | Claude Code and Codex reach your PostHog project through PostHog's MCP server, and each signs in to PostHog on its own. | Always | `packs/posthog-self-driving/SETUP.md` |
| `hub` | The hub links your boxes, cleans their disks, and keeps your pack secrets. Turn on recovery, and threads go on after a usage limit. | Step 9 | `packs/hub/SETUP.md` |
| `mcp-gateway` | The hub signs in to your MCP servers once, and agents on every machine reach them through it. | Step 9 | `packs/mcp-gateway/SETUP.md` |
| `coder` | Your devboxes are Coder workspaces, and the hub keeps each one signed in to Coder. | Always | `packs/coder/SETUP.md` |

## 7. Set up Hedge on the hub

Every command in this step runs on the hub over SSH. Wait until
`ssh coder.<hub> true` passes.

1. **Sign the hub in to Coder.** The hub reaches the nodes over SSH through
   Coder, so it needs its own Coder session. A Coder workspace often has one
   already. Check first:

   ```sh
   ssh coder.<hub> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; c="$HOME/.local/bin/coder"; coder whoami && { { [ -f "$c" ] && [ -x "$c" ] && [ ! -L "$c" ]; } || { mkdir -p "$HOME/.local/bin" && n=$(mktemp "$c.XXXXXX") && cp "$(command -v coder)" "$n" && chmod +x "$n" && mv -fT "$n" "$c"; }; } && "$c" config-ssh --yes'
   ```

   `coder config-ssh` writes the path of the `coder` that runs it into each
   SSH entry. In a Coder workspace, the `coder` on the `PATH` can be the
   workspace agent's copy in `/tmp`, which is gone after a restart. So the
   command copies it to `~/.local/bin/coder` first, also over a link there,
   and runs that copy.

   When it passes, the hub is signed in: go on with item 2. Otherwise check
   that the hub has `coder` and reaches Coder over HTTPS, before you make a
   token. `-q` makes `curl` skip the hub's `curl` settings,
   `--proto =https` makes it refuse any other protocol, and only a
   successful `curl` with a `200` answer counts, so a redirect to a
   sign-in page does not:

   ```sh
   ssh coder.<hub> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; command -v coder >/dev/null || { echo "The hub has no coder command." >&2; exit 1; }; s=$(curl -q -sS --proto =https -m 10 -o /dev/null -w "%{http_code}" <coder address>/healthz) && [ "$s" = 200 ] && echo reachable'
   ```

   When the hub prints `The hub has no coder command.`, stop, and tell the
   person to install `coder` on the hub from `<coder address>`.

   When it does not print `reachable`, make no token. Stop, and tell the
   person that the hub does not reach Coder over HTTPS, so this guide
   cannot sign it in. A new token never goes to Coder over plain HTTP.

   When it prints `reachable`, make a token here and send it on standard
   input, so it never shows in the chat:

   ```sh
   coder tokens create | ssh coder.<hub> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; case "<coder address>" in https://*) ;; *) echo "The Coder address does not start with https://." >&2; exit 1 ;; esac; c="$HOME/.local/bin/coder"; { { [ -f "$c" ] && [ -x "$c" ] && [ ! -L "$c" ]; } || { command -v coder >/dev/null || { echo "The hub has no coder command." >&2; exit 1; }; mkdir -p "$HOME/.local/bin" && n=$(mktemp "$c.XXXXXX") && cp "$(command -v coder)" "$n" && chmod +x "$n" && mv -fT "$n" "$c"; }; } && token=$(tr -d "[:space:]") && { [ -n "$token" ] || { echo "No Coder token came in." >&2; exit 1; }; } && CODER_SESSION_TOKEN="$token" "$c" login --use-token-as-session <coder address> && "$c" config-ssh --yes'
   ```

   When `coder tokens create` prints `rbac: forbidden`, the Coder deployment
   forbids its members to make tokens, and the hub prints
   `No Coder token came in.` Then ask the person for a session token from
   `<coder address>/cli-auth` with the secret prompt, delivered as a file,
   and run the same `ssh coder.<hub> '…'` part with `< <file>` instead of the
   pipe. The hub reads the whole file, also when it does not end with a
   new line.

2. **Install.** Download the install script on the hub and read it. Keep it
   in view, because a pipe into `sh` hides what runs:

   ```sh
   ssh coder.<hub> 'mkdir -p ~/.cache/hedge-setup && curl -fsSL https://raw.githubusercontent.com/PostHog/hedge/3eb9856d8dc12fc7968aac5da4f55fb79591c594/get.sh -o ~/.cache/hedge-setup/get.sh && cat ~/.cache/hedge-setup/get.sh'
   ```

   Tell the person in two lines what it adds on the hub when missing: the
   GitHub CLI, Bun, and the `t3` command, the engine in
   `~/.local/share/hedge/engine`, `hedge` in `~/.local/bin`, and one `PATH`
   line in its login file. When the script does more than this, tell them
   what, and ask before you start it. Then start it in the background:

   ```sh
   ssh coder.<hub> 'sh ~/.cache/hedge-setup/get.sh --install-only'
   ```

   It is done when `~/.local/bin/hedge help` on the hub prints the list of
   commands. When it stops with an error, explain its last lines, fix what
   they name, and run it again: it continues from where it stopped.
3. **Setup.** Build the command from the answers, so setup asks nothing
   twice:

   ```sh
   ssh coder.<hub> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; hedge setup --chat --plan <claude|codex|both>'
   ```

   For one by one, add `--remove <pack>` once per recommended pack they did
   not pick, and `--add <pack>` once per other pack they picked.

   Add `--share-usage on` or `--share-usage off` from the **Usage** answer.
   When they skipped it, leave the flag out: Hedge shares nothing and asks
   again at the next `hedge setup`.
   When the prompt has a `Visit code` line, add `--visit <code>` with that
   code, whatever the answer: setup links the visit only when they share.

   Start it in the background and read its output as it comes. It waits for
   each sign-in that ends in the browser. While it runs:

   - **A sign-in starts** (`▶ Sign in to …`). Say what it is for, from the
     table below, and give the person the link and any one-time code the
     output shows. They open the link on the Mac or the phone. Setup goes on
     by itself once they finish in the browser.
   - **`✓ Ready to use.`** The hub is set up. The steps it names go on in the
     background; say what each one does.

   Each time setup exits, with any code, stop each background watcher you
   started on its output before you go on, such as a `Monitor` or a
   `tail -f`: stop it with `TaskStop`, or kill it, and check that it ended.
   A rerun starts a new watcher. No background task stays on the thread
   after setup ends, and none is left when you hand over.

   When it ends with code `2`, it lists what it still needs:

   - **A line `--set <pack.key>=<value>   <question>`.** Ask the question with
     your question tool, then add `--set <pack.key>=<answer>` to the command.
     When the line shows `<a|b>`, the answer is one of those words. When it
     ends with `Optional: --set <pack.key>= skips it.`, offer a skip as an
     option, and add `--set <pack.key>=` when the person takes it.
   - **The line `--set base.profileOwner=<org|own>`.** It asks where the
     profile repo goes. Offer `org` first, as recommended: teammates and their
     agents can read the profile there, but the person may not be allowed to
     delete or move it. `own` keeps it in their own GitHub account.
   - **A line `Needs you: <sign-in>`, then `In a terminal, run: <command>`.**
     Say what it is for. When the pack's setup note says how to give the
     command its secrets, such as the pairing in the Slack note, follow the
     note: ask with the secret prompt and give the files to
     the command over SSH. Only a command that draws its own terminal screen
     runs in a Terminal window (see "Terminal only for a terminal screen").
     Claude's sign-in is one: it prints a link, and the person pastes the
     code from the browser back into the terminal. Run it as:

     ```sh
     ssh -t coder.<hub> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; claude auth login'
     ```

   - **A line `Needs you: <step>` with no command to run.** Do what it
     says. When it names a pack's setup note, such as the incident.io note,
     walk that note now.

   With code `2`, or with code `1` at setup's last step, `Check everything`,
   a line `To do: This machine cannot reach the MCP gateway` or
   `Fix: This machine cannot reach the MCP gateway` means that the profile
   turns on the MCP gateway, and the gateway needs a named hub. Run
   `hedge hub status` on the hub. When it prints `The hub: not named.`,
   run the `hedge hub here` of item 4 now.

   Then run the same setup command again. Every step skips what is done. On
   any other stop, read the last lines, explain them, and fix what they
   name. Use each wait (see "While something runs").

   Setup prints the profile repo it uses, in a line
   `✓ Created the private repo <repo>` or `✓ Reusing your repo <repo>`. When
   that is not `<profile repo>` from step 5, such as a profile in a team's
   GitHub org, change the dotfiles parameter of each workspace to
   `git@github.com:<repo>.git` in the Coder web app, as step 5 says. The new
   build stops the hub for a moment, so wait for it before the next SSH
   command. Then run the check of step 5 again, and wait until
   `ssh coder.<name> true` passes. When the template does not let the
   parameter change, the box still works: its nightly `hedge update` keeps
   it on their profile.

   | Sign-in | What it is for |
   | --- | --- |
   | GitHub | Once, with every permission Hedge needs: it creates their private profile repo, adds the hub's SSH key, and reads their org's packs. A code to type at a GitHub page. |
   | Claude | Claude Code on the hub uses their Claude plan. In a Terminal window, as above. |
   | ChatGPT | Codex on the hub uses their ChatGPT plan. A code to type at a ChatGPT page. Setup checks it with a real request. When the request fails for another reason, such as a spend cap, setup prints the reason and keeps the sign-in. When device code sign-in is off, setup says how to turn it on, or how to sign in in the browser of this machine over an SSH port forward instead. With own-account balancing on, setup does not need it, because Codex goes through the hub's proxy: setup leaves a `To do:` line instead. This sign-in is only for Codex on the box. The MCP gateway's ChatGPT sign-ins only let agents reach apps such as Slack, and the proxy keeps its own subscriptions. |

4. **Name the hub.** Run this right after setup ends, before any step that a
   pack's setup note puts after the setup command. The Slack note runs
   commands that work only on the hub:

   ```sh
   ssh coder.<hub> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; hedge hub here'
   ```

   It saves `coder.<hub>` as the hub in their profile. Then do the steps that
   each note puts after the setup command.

5. **T3 Connect on the hub.** It lets T3 Code on the Mac and the phone reach
   the hub. Start it in the background, and give the person the link it
   prints to sign in to T3 Connect:

   ```sh
   ssh coder.<hub> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; t3 up --connect --yes --headless'
   ```

### Another Hedge keeps the files

When setup stops with a `To do:` line that starts with `Another Hedge setup
keeps`, the files it names belong to another Hedge on the hub, such as an
earlier Fleet. Say how many files that is, and that they are the same kind
of rules and guides Hedge installs. Ask:

- **Take them over** (recommended): run the `hedge apply --adopt-from <name>`
  that the line names on the hub, then the setup command again. Hedge copies
  the other Hedge's state and every file or linked folder it replaces to
  `~/.local/state/hedge/backups/`. A linked folder moves whole, with
  everything in it, so say which ones move. The other Hedge's files that
  this profile does not write stay where they are, except those inside a
  linked folder that moves, and the old Codex rules file
  `~/.codex/rules/fleet.rules`. Hedge removes that file while it is unchanged,
  because the base pack's rules replace it, and keeps it when it changed.
- **Stop here**: nothing changes, and setup cannot finish while the other
  Hedge keeps the files.

## 8. Check the hub

```sh
ssh coder.<name> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; hedge doctor'
```

Run it with the hub's name. The step is done when every line is explained to
the person:

- `Fix:` Hedge can repair it. Run `hedge apply` there, then `hedge doctor`
  again.
- `To do:` the person does it. Say exactly what and where. When it names a
  command that takes a token or a code, ask for it with the secret prompt
  and give the file to the command over SSH, as its pack's setup note shows.
- `Note:` information only.
- `Everything matches your profile.` The box is set up.
- `Everything Hedge sets matches your profile. The To do lines above wait for
  you.` The box is set up. Each `To do:` line above it waits for the person,
  such as adding a subscription to the hub's own-account proxy, and does not
  stop setup. Tell the person what each one asks, and go on.

### When Hedge kept something of theirs

A line that starts with `Kept your` names a file or a setting that was on the
box before Hedge, which Hedge left as it was. Never show the raw key alone.
Say in plain words what it controls, what Hedge's value does instead, and
whether `hedge doctor` passes while it stays. Then ask:

- **Take Hedge's version**: run the `hedge apply --adopt <path>` that the
  line names. A line that says `Removed item changed locally` names a file
  that Hedge no longer installs, so there is nothing to take: keep it, or
  move it away by hand. Hedge keeps the new file up to date, and their old
  file stays in `~/.local/state/hedge/backups/`. When the old file holds their own
  skills or rules, agents stop reading them. Say which ones they lose, and
  offer to move the ones they still want to the "About me" file in their
  profile, which agents read after the packs' rules.
- **Keep theirs**: nothing changes, and the line stays in `hedge doctor`. This
  makes sense when they set the value on purpose, such as a model proxy their
  company needs.

Recommend taking Hedge's version, unless they set the value on purpose.

### Go back to Fleet

On its first run, `get.sh` turns Fleet's jobs off and keeps their files and
launchers. It does this only on a machine with a Fleet engine install in
`~/.local/share/fleet/engine`. When Fleet's `~/.local/bin/fleet` runs an
engine in another folder, `get.sh` stops before it changes anything, so there
is nothing to go back from. To go back on a machine that `get.sh` moved:

1. Stop Hedge's jobs. On Linux, run
   `systemctl --user disable --now` for each unit that
   `systemctl --user list-units --all 'hedge-*'` names, and delete the
   `# hedge:` lines with `crontab -e`. On a Mac, run
   `launchctl bootout gui/$(id -u)/<label>` for each `dev.hedge.*` agent.
   In T3 Code, turn off each `hedge:` scheduled task. For the MCP hub, run
   `docker update --restart=no hedge-mcphub` and `docker stop hedge-mcphub`,
   because both hubs use port 3317.
2. When `~/.local/share/fleet/engine/fleet doctor` prints `Fleet is now Hedge`, check out the
   commit before the rename:
   `git -C ~/.local/share/fleet/engine checkout -q --detach <commit>`.
3. Run `~/.local/share/fleet/engine/fleet packs --workflows nightly-updates=off`. This turns
   off Fleet's nightly updates, so its updater does not check out Hedge
   again. It also turns off the nightly Claude Code, Codex and T3 Code
   updates. It saves the change in the profile, pushes it, and applies, so
   it writes the `# fleet:` crontab lines again. Other machines on this
   profile take the change at their next apply.
4. Turn the stopped units back on. `get.sh` named each one as
   `stopped and turned off the ...`. On Linux, run
   `systemctl --user enable --now <unit>`. On a Mac, run
   `launchctl enable gui/$(id -u)/<label>`, then
   `launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/<label>.plist`.
   Skip `dev.fleet.fleet-update` and `dev.fleet.agent-update`: step 3 turned
   them off. For the MCP hub, run
   `docker update --restart=unless-stopped fleet-mcphub` and
   `docker start fleet-mcphub`.
5. In T3 Code, turn each `fleet:` scheduled task back on.

## 9. Add the hub packs and the nodes

Run each item on the hub over SSH. `hedge machine add` takes minutes; use each
wait (see "While something runs").

When cloud boxes were new to them, explain the hub first: it is the one box that
looks after the others. It keeps an SSH tunnel and a T3 link to every node,
and cleans a node's disk before it fills. The node is where threads do the
work. Each node keeps working when the hub is down.

When step 7 printed that a team pack is ticked, such as `✓ You are in the
<org> org, so the <pack> pack is ticked`, read that pack's setup note on the
hub first, when it has one:

```sh
ssh coder.<hub> 'cat ~/.local/share/hedge/sources/<source>/packs/<pack>/SETUP.md'
```

`<source>` is the folder in `~/.local/share/hedge/sources` on the hub that
holds the pack. Its note can name another template, parameters, or a box the
pack makes itself. Where it differs from the items below, follow the note.
When it names another template than step 5 used, replace the nodes: see
"Clean up what you replace".

Item 2 runs only on a first setup, because its command sets first-install
defaults. On a rerun of setup (step 1), skip item 2, and run items 1, 3, and
4 for each node that step 5 created. A change to an earlier setup that
creates no node goes from step 8 to the `/hedge` overview of step 11 (see
step 1).

1. **The hub.** Item 4 of step 7 named it. Check that this prints
   `The hub: coder.<hub>`:

   ```sh
   ssh coder.<hub> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; hedge hub status'
   ```

2. **Hub packs.** Ask with a multi-select question which of these to turn
   on, unless the picks from the page name the packs for once the hub runs.
   Recommend Hub alone. Read the setup note of each one they pick, now:

   - **Hub**: the hub links the boxes, watches their disks, and with
     provider recovery continues threads after a usage limit.
     `packs/hub/SETUP.md`
   - **MCP gateway**: the hub signs in to their MCP servers once.
     `packs/mcp-gateway/SETUP.md`

   Start from this command, add `--add <pack>` for each other pack they
   picked, and change or add the flags their notes name. When the Coder pack
   is on, also add `--set hub.coderUrl=<coder address>`, with the address
   that `coder whoami` on the hub names, so Hedge on the hub calls the Coder
   its own sign-in from step 7 is for. With picks from the page, leave out
   `--add hub` when the line does not name `hub`:

   ```sh
   ssh coder.<hub> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; hedge packs --add hub --workflows mcp-gateway=off'
   ```

3. **Each node.** Run `hedge machine add` on the hub, for each node, one after
   the other. `hedge devbox add`, `hedge devbox remove`, and
   `hedge devbox address` are the same commands, and the only names on an
   engine from before `hedge machine`. It installs Hedge on the node, signs it in to Coder, GitHub,
   Claude, and ChatGPT, applies their profile, turns on T3 Connect there, and
   links T3 Code on the hub and the node. Its Claude sign-in draws its own
   terminal screen, so run it in a Terminal window:

   ```sh
   ssh -t coder.<hub> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; hedge machine add coder.<node>'
   ```

   Before it opens, explain its sign-ins from the table in step 7, and the T3
   Connect link: the person opens it and signs in, as for the hub. Ask them
   to tell you when it prints that the host is their devbox now.

   It lists the node in their profile and has the hub take it before the
   node applies, so the hub's tunnels, disk watch, and credentials include
   it. It prints two lines that start with `✓ The hub` when both worked.
   When it says the hub did not answer, run `hedge update` on the hub. When
   it says the hub has not linked the node yet, run the command it prints.
   It names the node by the host the add was given, such as `coder.<node>`
   or a plain machine's SSH host.

   When the node applied the profile and `hedge doctor` there finds
   nothing but steps for the person, such as the Git allowlist, earlyoom
   or a key to paste, it goes on with the sign-ins, T3 Connect and the
   link. At the end it lists those steps once, each with its command. It
   runs none of them itself. Ask the person to run each command, then run
   `hedge apply` on the node, so the jobs, steps and settings that wait on
   those steps get installed. When the apply fails, or `hedge doctor`
   finds anything else, it stops at the profile step. Fix what it says,
   then run `hedge machine add` again.

   It signs the node in to Coder only at the hub's own Coder address, the
   one the hub's Coder CLI uses. It sends a new token over SSH to the
   node's own `coder login --use-token-as-session`, as in step 7. When the
   node does not reach that address over HTTPS, it makes no token and
   sends none, and it stops with the sign-in the person does on the node:
   install the Coder CLI there, and run `coder login` with an HTTPS address
   the node reaches. Then run `hedge machine add` again.
   When the node is already signed in to Coder another way, at another
   address as another user, through `CODER_URL` or `CODER_SESSION_TOKEN`,
   or with a `url` or `session` path that is not a plain file, it leaves
   that sign-in alone and makes no token. It installs a missing Coder CLI
   from the hub's Coder address as above, and lists `coder login` with that
   address among the steps for the person at the end. The step first names
   each path to move aside, such as `~/.config/coderv2/session` when it is a
   directory or a link, and each variable to remove from the node's
   environment, because Coder reads these variables before its files. When
   the hub's Coder address is plain HTTP, the step prints no command: the
   person signs the node in over HTTPS. When the Coder CLI could not be
   fetched from the hub's Coder address, the step says so: the person
   installs it from their Coder deployment and signs in at an HTTPS address
   the node reaches. Ask the person to run it only when the node should use
   the hub's Coder deployment.
4. **Check.** Run the `hedge doctor` of step 8 on each node, and on the hub
   again. Explain each line as in step 8.

To add a node later, when the load grows, create it as in step 5 with the
next node name and a 500 GB disk, then run item 3 above for it, and its
`hedge doctor`.

**A plain Linux machine.** A Linux machine outside Coder, such as a server
or a machine at home, can be a node too. Give it an SSH host in the hub's
`~/.ssh/config` that logs in as the person's own user.

Hedge on the machine reaches the hub over SSH under the hub's host in the
profile: `coder.<hub>` for a Coder hub, or the name `hedge hub here` saved,
such as `my-hub`. `hedge hub status` prints it. It uses that host for the
hub's served ports, such as the MCP gateway, for credentials the hub
serves, and for commands that run on the hub. The add does not set that
host up on a plain machine. Give the machine an SSH host with that name in
its own `~/.ssh/config` that reaches the hub in batch mode: for a Coder hub,
with `coder login` and `coder config-ssh` there, and for any other hub, with
a `Host` entry for the hub's address, as Linux 1 shows. Check it on the
machine with `ssh -o BatchMode=yes <hub host> true` before the add. The add
checks that route only when the profile pulls a credential from the hub:
when the machine cannot reach the hub then, applying the profile there
reports that it could not pull a credential from the hub, and says to run
`ssh <hub host> true` on the machine to see why. Otherwise nothing checks
the route before the machine uses the hub.

Then run item 3 with that host:

```sh
ssh -t coder.<hub> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; hedge machine add <ssh host>'
```

It checks the machine over SSH before it installs anything, and again right
before it registers the machine. When the first check fails, it stops,
changes nothing, and says what to fix. When the later check fails, it
registers nothing. It checks:

- The SSH host logs in as the person's own user, not as root.
- The machine runs Linux on x86_64 or arm64.
- It has `curl`, `git`, `tar`, `sha256sum`, and `python3`.
- It runs systemd, and systemd's user manager for that user answers over
  SSH. When lingering is off, it says to run
  `sudo loginctl enable-linger <user>` on the machine.
- Its `~/.local/share/hedge/profile` holds no other Hedge profile. The
  check does not look for a profile in another folder.

It does not sign the machine in to Coder, because its host does not start
with `coder.`. The other steps are the same as for a Coder node. When a
step stops, run the same command again: it starts again from the start.
`hedge machine remove <ssh host>` takes the machine out again.

**Clean up what you replace.** When a new hub or node replaces an old
workspace, clean up only after item 4 passes on the new one, and ask before
you remove anything. A workspace from step 5 that `hedge machine add` never
touched is not a devbox yet. It needs only the `coder delete`, after the
person says yes, and it can go at once.

1. Take the old box out of their profile, on the hub:

   ```sh
   ssh coder.<hub> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; hedge machine remove coder.<old name>'
   ```

   It takes the old host out of their profile and unlinks it in T3 Code on
   the hub. The hub stops its tunnel, disk watch, and link to that host at
   its next `hedge update`. It refuses the hub: moving an existing hub is
   not supported yet. When it stops with an error, fix what it names and
   run it again.
2. Once step 1 removed it, delete the old workspace with
   `coder delete <old name>`, and remove it in T3 Code's Settings →
   Environments on the Mac. Keep the hub's workspace.

## 10. Start threads on the nodes

T3 Code on the Mac and the phone reaches the hub and the nodes through T3
Connect. Ask the person to open T3 Code's **Settings → Environments** and
check that the hub and each node are listed. When one is missing, pair it
through its T3 Connect address, as `hedge machine add` links the boxes. Print
the address on that box:

```sh
ssh <ssh host> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; hedge machine address'
```

`<ssh host>` is the box's SSH host on the Mac: `coder.<name>` for a Coder
workspace. For a plain Linux machine, give the Mac the same SSH host as the
hub has for it in step 9. Pairing a machine that the Mac reaches only through
a jump host is not supported yet. On an engine from before `hedge machine`,
run `hedge devbox address` instead.

It asks the T3 Code server that runs on that box, so it finds the address
also when `t3 connect status` does not print it. When it says that T3
Connect is off, start it on that box as in item 5 of step 7, give the person
its sign-in link, and run it again. When it says that T3 Code gives no
tunnel address, stop, and make no token. Tell the person that this box does
not report its address yet, and pair it later. Make a pairing token
only once you have the address:

```sh
ssh <ssh host> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; t3 pair --ttl 10m --label t3-app'
```

Give the person the address and the token after `Token:`. Never give the
`Pairing URL` it prints: it names the box's own loopback address, which the
Mac and the phone cannot reach. They add the box in **Settings →
Environments** with that address and token.

Then make new threads start on the nodes. This setting lives in the T3 Code
app on each device, so the person sets it: in **Settings → Environments →
Load balancing**, turn it on, and set the hub and this Mac to **Manual
only**. The nodes then take every new thread. Ask them to tell you when it
is done, and to start one test thread to see it open on a node.

## 11. Hand over

Add their profile as a T3 Code project named `hedge-profile` on the hub, so
they can open a thread there. Use the folder that the hub applies, which
setup saves as `profileDir` in `~/.config/hedge/machine.json`: it can be the
checkout of the Coder dotfiles instead of `~/.local/share/hedge/profile`.
Skip it when T3 Code already lists a project at that folder:

```sh
ssh coder.<hub> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; dir=$(sed -n "s/^ *\"profileDir\": \"\(.*\)\",\{0,1\}$/\1/p" ~/.config/hedge/machine.json) && [ -n "$dir" ] && t3 project add --title hedge-profile "$dir"'
```

Then end setup with the `/hedge` overview, the start screen of Hedge.
Check the skill link on the machine where setup ran, on the hub over SSH
for a hub: `~/.claude/skills/hedge/SKILL.md` or
`~/.agents/skills/hedge/SKILL.md` is a readable file there. When neither
is, such as with an older engine on a change to an earlier setup, skip the
overview. Then say that `/hedge` is not on this machine yet. Give the lines
below with two more: open a thread in the project of the profile folder to
customize Hedge, and the lesson library at
`https://posthog.github.io/hedge/learn/`. Otherwise read the `hedge` skill
through that link, and show its overview once, with each of its commands
run on that machine. The project of the profile folder is
`hedge-profile`, or the title T3 Code already lists for that folder. The
overview tells the person that `/hedge` shows it again any time, and that
`/hedge <what you want>` goes straight to any Hedge task. Say that
`/hedge` works in a thread on each machine that has this skill link. It
holds the live setup, how to customize Hedge in the project of the profile
folder, `/learn-hedge`, and the three video lessons. After it, give these lines:

- **The first prompt.** Give it exactly as setup printed it under "Start a
  new thread in T3 Code in a project of yours, and paste this:", when setup
  printed one. A project is a folder with a Git repo that they added in T3
  Code.
- **Side fix.** When an agent finds an unrelated problem, it hands the fix to
  a new thread with its own pull request, and stays on its task.
- **Build.** Type `/build` and say what you want. The agent sizes the work:
  a small change goes to a pull request, and big work becomes a map of
  tickets with one worker thread per ticket.

Give **Side fix** only with the Orchestration pack, and **Build** only when
the first prompt that setup printed starts with `/build`.

End with a short **TL;DR** of what setup did, then the next-action line
that Base `AGENTS.md` picks. When `hedge doctor` names nothing to fix and
nothing is left for the person, that is `➡️ You can **settle** this
thread`. Otherwise, list what is left and end with
`❓ **Read the above** and reply`. Before it, check that no background task
of setup still runs on the thread, as item 3 of step 7 says.

## Hedge on this Mac

Follow this part when the top of this guide routes you here: the prompt has
the line `Where Hedge runs: this Mac`, or the person picked This Mac. Hedge
installs on the Mac you run on, and its
agents run here. This path sets up no hub, no node, no Coder, and no T3
Connect. Tell the person in one line before you start that `hedge triage`
reports what breaks.

"How you work" at the top holds here too. Run every command here, not over
SSH, and begin each one with the `PATH` line of "One PATH".

### Mac 1. Check this Mac

Run `uname -s` and `id -u`. Go on when `uname -s` prints `Darwin` and the
user ID is not `0`. On another system, tell the person that this path is for
a Mac. Then ask "Where should Hedge run?" with the Linux options at the top
of this guide, and follow [Hedge on a Linux machine](#hedge-on-a-linux-machine).

When `~/.config/hedge/machine.json` names a `profileDir`, Hedge is set up
here already. Then skip Mac 4, and in Mac 5 leave out `--plan` and the
packs: setup starts from the packs and
the plan in this Mac's profile, and `--add` and `--remove` name only what
changes.

This path does not cover an earlier Fleet on this Mac yet. Look for an
earlier Fleet with
`{ ls -d ~/.config/fleet ~/.local/state/fleet ~/.local/share/fleet ~/.local/share/fleet-cli-proxy ~/.local/share/fleet-hub-https ~/.local/share/fleet-mcphub ~/.ssh/fleet_ed25519 ~/.ssh/fleet_ed25519.pub ~/.ssh/fleet-allowed-signers ~/.ssh/fleet-coder-git.pub ~/.ssh/fleet-peers.conf ~/.local/bin/fleet; ls ~/Library/LaunchAgents; launchctl list; } 2>/dev/null | grep -E '/fleet|(dev|com)[.]fleet[.]'`.
When Hedge is not set up here and `gh auth status` passes, look for their
profile in their own repos and in each GitHub org they belong to, with
`login=$(gh api user --jq '.login|ascii_downcase'); for repo in $login/$login-hedge $login/hedge-profile $login/fleet-profile $(gh api --paginate user/orgs --jq ".[].login | . + \"/$login-hedge \" + . + \"/hedge-profile-$login \" + . + \"/fleet-profile-$login\""); do gh repo view $repo --json nameWithOwner --jq .nameWithOwner 2>/dev/null; done; gh repo list $login --limit 10000 --json nameWithOwner,repositoryTopics --jq ".[] | select(any(.repositoryTopics[]?; .name == \"hedge-for-$login\")) | .nameWithOwner"`.
Each line it prints is a profile of theirs. Then leave out the same
questions and flags as on a Mac where Hedge is set up: after the GitHub
sign-in, setup looks for their profile again and starts from its packs and
plan. When the lookup finds none, or `gh auth status` does not pass, ask
one **Profile** question on its own, before Mac 2: "Do you have a Hedge
profile already, from a Linux machine or another Mac?", with No (recommended)
and Yes.

When the Fleet check prints anything, or they answer Yes, tell the
person that Hedge on a Mac does not cover it yet, and stop here. Offer
[Hedge on a Linux machine](#hedge-on-a-linux-machine) instead, or steps 1 to
11 when their earlier setup ran on Coder workspaces.

### Mac 2. Ask what they want to learn

Ask one question with your question tool: a multi-select question, "What
parts of Hedge do you want to learn about?" with the options T3 Code,
Hedge, Your profile, and Packs. Recommend all four to a person new to
Hedge. Each pick adds its explainer under "Mac: while something runs". Ask
nothing else now: the install in Mac 3 needs no answer, and the packs come
in Mac 4, after the person learned what they are.

### Mac 3. Install Hedge on this Mac

Start this step right after the answer. Download the install script and
read it. Keep it in view, because a pipe into `sh` hides what runs:

```sh
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; mkdir -p ~/.cache/hedge-setup && curl -fsSL https://raw.githubusercontent.com/PostHog/hedge/3eb9856d8dc12fc7968aac5da4f55fb79591c594/get.sh -o ~/.cache/hedge-setup/get.sh && cat ~/.cache/hedge-setup/get.sh
```

Tell the person in two lines what it adds when missing: Bun, the GitHub
CLI `gh`, the engine in `~/.local/share/hedge/engine`, `hedge` in
`~/.local/bin`, and one `PATH` line in their login file. When the script
does more than this, tell them what, and ask before you start it.

Start it in the background:

```sh
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; sh ~/.cache/hedge-setup/get.sh --install-only
```

On a Mac without Apple's Command Line Tools, macOS asks to install them the
first time `git` runs. Ask the person to choose Install, and run the script
again once it is done. It is done when `~/.local/bin/hedge help` prints the
list of commands. Do not pass on its line "Open a new terminal": you run
each command with the `PATH` line, so the person needs no terminal. When it
stops with an error, explain its last lines, fix what they name, and run it
again. While it runs, teach (see "Mac: while something runs").

### Mac 4. Pick the packs

Ask this once the install is done and the person has read the **Packs**
explainer, when they picked it. Skip the packs question when the picks from
the page name the packs.

Ask a multi-select question with your question tool, "Which packs do you
want on this Mac?", with one option per pack below, each with its summary
from step 6. Say that Base is always on. Recommend the five that Base turns
on: Quality gates, Orchestration, Communication, Memory, and Guards.

- Quality gates (`pull-requests`)
- Orchestration (`orchestration`), which needs Quality gates
- Communication (`communication`)
- Memory (`memory`)
- Guards (`guards`)
- Integrations (`integrations`)

Say in one line that Hub, Slack, Paging (incident.io), and MCP gateway need
an always-on Linux hub, so they come later, when the person adds a Linux
machine. When they pick Orchestration without Quality gates, say that
Orchestration needs it, and add it.

In the same call, ask the **AI plan** question of step 6 only when
`command -v codex` finds Codex here. Otherwise the plan is `claude`. Also
ask the **Usage** question of step 6.

For each pack they pick whose row in step 6 names a setup note, read that
note, and ask its questions in a second call right after this one. Run its
`hedge` commands here, without SSH.

### Mac 5. Set up Hedge

Build the command from the answers, so setup asks nothing twice:

```sh
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; hedge setup --chat --devbox skip --plan <claude|codex|both>
```

Add `--remove <pack>` once per pack of the five that Base turns on that they
did not pick, and `--add <pack>` once per other pack they picked. Add `--share-usage on` or `--share-usage off` from the **Usage**
answer, and leave it out when they skipped it. Add `--visit <code>` as
step 7 says.
Start it in the background and read its output as it comes. It waits for
each sign-in that ends in the browser:

- **GitHub.** Setup prints a link and a one-time code. Give both to the
  person: they type the code at the GitHub page. Hedge needs this sign-in
  once, to make their private profile repo and add this Mac's keys.
- **Claude.** Setup checks for a Claude sign-in with a real request. When it
  finds none, it stops with code `2` and `claude auth login`, which runs in
  a Terminal window (see "Terminal only for a terminal screen").
- **ChatGPT**, only with that plan: a code to type at a ChatGPT page.
- **`✓ Ready to use.`** Hedge works on this Mac. The steps it names go on in
  the background; say what each one does.

When it ends with code `2`, handle the lines it lists as item 3 of step 7
says, with each command here instead of over SSH, then run the same setup
command again. Every step skips what is done. Use each wait for the
explainers that are left (see "Mac: while something runs").

Setup's last step, `Check everything`, runs `hedge doctor`. When it stops
there, explain each line as step 8 says, with each command here.

Each time setup exits, stop each background watcher of its output, such
as a `Monitor` or a `tail -f`, as item 3 of step 7 says. None is left when
Mac 6 starts.

### Mac 6. Hand over

Add their profile as a T3 Code project, with the command of step 11 run
here, without SSH. When `t3` is not found, ask the person to add the folder
that the command reads from `~/.config/hedge/machine.json` as a project in
T3 Code, named `hedge-profile`.

Then end setup as step 11 says, with the `/hedge` overview and its
commands run here, and add one line:

- **More machines.** To add a Linux machine that stays on, type
  `/add-hedge-machine` in any thread. It walks you through it.

### Mac: while something runs

Mac 3 and Mac 5 can take minutes, or a few seconds. When the person picked
any topic in Mac 2, start with the three-minute lesson "What Hedge is" as
soon as the install runs. Do not ask whether to show it: download it, and
right after the download send it with `send_to_user`, at its full path,
with the page link under it, as "While something runs" says. Never leave
them only in text before another tool call. When the download fails, give
the page link only.

Then give the explainers that match their picks, one or two at each wait,
and give none twice. **Hedge** and **T3 Code** come first, while the
install runs: give each as it is written below, under its title. **Packs**
and **Your profile** come from `hedge`, so they wait until the install is
done: **Packs** right after it, before Mac 4, and **Your profile** at the
first wait of Mac 5. When the install ends before you gave Hedge and T3
Code, give them right after it, before Packs. Give each explainer that is
left when setup ends before the hand over. With no pick, show no lesson,
and say only what the step does and whether it runs once.

When they picked Packs, the pack explainers come next in the same queue,
one for each pack the person picks, in the order of the step 6 table. Start
them at the first wait after the pick, in Mac 5 or Linux 6. For a hub pack
picked in Linux 7, give its explainer while its `hedge packs` command runs.

Show each of these with its command, as "Show an explainer" says:

- **Packs**: `hedge explain packs pull-requests orchestration communication memory guards integrations`,
  with the packs of Mac 4.
- **Your profile**: `hedge explain profile --profile <owner>/<repo>`, with
  their profile when you know it, such as from the lookup in Mac 1 or from
  the output of setup. Leave out `--profile` when you do not.
- **A pack**: `hedge explain pack <pack>`, such as
  `hedge explain pack memory`.

#### Show an explainer

Hedge makes each of these explainers in two forms from the same words: a
card for the chat, and plain text for a terminal. In T3 Code, write the
card to a new file, in a new folder, so no other thread writes over it. The
command prints the full path of the file:

```sh
export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; dir="$(mkdir -p ~/.cache && mktemp -d "$HOME/.cache/explainer.XXXXXX")" && hedge explain pack memory --card > "$dir/explainer.html" && echo "$dir/explainer.html"
```

Then call T3's `html_preview` tool with that path. Then call `html_render` with the same path, the headline of the
card as `title`, and the `contentHeight` that `html_preview` returned as
`height`. The card shows in the chat, so do not repeat its words. When you
have no such tools, or a call fails, run the same `hedge explain` command
without `--card`, and send its text in a code block with `send_to_user`,
or in the final message of your turn, as "While something runs" says for
the video. When `hedge explain` fails in both forms, tell the person in
one line which explainer failed, with the last line of its error, show no
more explainers, and go on with setup. An engine older than this guide
fails this way, and so does a bug in the engine.

#### Hedge: the setup around your agents

Hedge is the setup around your agents. It installs their rules, skills and
workflows on this Mac. So every thread starts the same way. With what you
picked. Your agents run here, on this Mac. So they stop while it sleeps.

#### T3 Code: threads, worktrees and the inbox

A thread is one agent conversation with its own task. A worktree is a
separate checkout of the same repo. So several threads change code at once.
And none gets in the way of another. A thread that finishes, or waits for
you, shows up in the inbox. You answer it there.

## Hedge on a Linux machine

Follow this part when the person picked a Linux machine at the top of this
guide. Hedge installs on one Linux machine that stays on, such as an AWS EC2
instance, a Hetzner server, or a box at home. Its agents run there, and keep
working while the Mac sleeps. This path uses no Coder: never download,
install, or run `coder` on it.

"How you work" at the top holds here too. The commands below run on
**another Linux machine over SSH**, as `ssh <ssh host> '…'`. On **this
Linux machine**, skip Linux 1, and run only the part between the single
quotes, here. Begin each command with the `PATH` line of "One PATH".

### Linux 1. Reach the machine

Ask for the machine's SSH host, as `~/.ssh/config` names it here, such as
`my-vm`. Take only a host of lowercase letters, digits, dots, and dashes
that starts with a letter or a digit and not with `box-` or `coder.`. Ask
again for any other answer, and never put it in a command.

When they have no SSH host yet, ask for the `<user>@<address>` they log in
with, the path of their SSH key, such as `~/.ssh/id_ed25519`, and a name
for the host. Take each answer only when it is one line without control
characters: the user of letters, digits, dots, dashes, and underscores, the
address of letters, digits, dots, dashes, and colons, and a key path
without a double quote. Ask again for any other answer, and for a name
that leads somewhere already: `ssh -G <ssh host>` must print
`hostname <ssh host>`, the name itself, which it does only for a name that
no `Host` entry, also one that `~/.ssh/config` includes, routes. Write a new file
that holds this entry first, with the key path in double quotes, and then
every line of `~/.ssh/config`, when it exists. SSH takes the first value it reads, so the
entry must come before a `Host *` block that sets the same options. Its
last line, `Host *`, keeps the lines at the top of the old file for every
host, as they were:

```
Host <ssh host>
  HostName <address>
  User <user>
  IdentityFile "<key path>"
Host *
```

Check that SSH reads that whole file as the person said: the `hostname`
and `user` lines of `ssh -G -F <new file> <ssh host>` name the address and
the user, and for each other host that a `Host` line of the old file names
without `*` or `?`, `ssh -G -F <new file> <host>` prints the same as
`ssh -G -F ~/.ssh/config <host>`. Both read only the file they name, so
the system's own SSH settings do not count. Show the entry, ask before you
change `~/.ssh/config`, then copy `~/.ssh/config`, when it exists, to
`~/.ssh/config.before-hedge`, and move the new file over it with mode
`600`, in `~/.ssh` with mode `700`.

When they have an SSH host already, show where it leads with
`ssh -G <ssh host>`: its `hostname` and `user` lines. Ask them to confirm
that this is the machine for Hedge.

The step is done when this passes:

```sh
ssh -o BatchMode=yes <ssh host> true
```

When it fails on the host key, ask the person to run `ssh <ssh host>` once
in their own terminal and check the key, then run it again.

### Linux 2. Check the machine

Hedge needs Linux on x86_64 or arm64, a login as the person's own user, not
root, `curl`, `git`, `tar`, `sha256sum`, `python3`, and systemd's user
manager with lingering on, so agents keep running after the person logs
out:

```sh
ssh -o BatchMode=yes <ssh host> 'export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"; uname -sm; id -u; for tool in curl git tar sha256sum python3; do command -v "$tool" >/dev/null || echo "missing: $tool"; done; systemctl --user show-environment >/dev/null 2>&1 && echo "user manager: ok"; loginctl show-user "$(id -un)" --property=Linger'
```

Go on when the first line names `Linux` with `x86_64` or `aarch64`, the user
ID is not `0`, no line starts with `missing:`, and the output has
`user manager: ok` and `Linger=yes`. Otherwise tell the person what to fix:
a missing tool with the machine's package manager, and lingering with
`sudo loginctl enable-linger <user>` on the machine. Both need their admin
password, so they run them in their own terminal. Then run the check again.
When it prints `Linger=yes` but no `user manager: ok`, lingering is not the
cause: systemd's user manager for them does not answer there, so T3 Code
cannot run as a service. Tell the person to install their system's systemd
user-session support on the machine, then run the check again.

When `~/.config/hedge/machine.json` on the machine names a `profileDir`,
Hedge is set up there already. Then skip Linux 5, and in Linux 6 leave out
`--plan` and the packs:
setup starts from its profile, and `--add` and `--remove` name only what
changes.

### Linux 3. Ask what they have and want to learn

Ask these questions in one call of your question tool. Ask nothing about
packs yet: the install in Linux 4 needs no answer, and the packs come in
Linux 5, after the person learned what they are.

1. **Profile.** "Do you have a Hedge profile already, from a Mac or another
   machine?", with No (recommended) and Yes. For Yes, skip Linux 5, and
   leave out the flags as Linux 2 says: after the GitHub sign-in, setup
   finds their profile and starts from its packs and plan.
2. **Learn about.** The multi-select question of Mac 2, with the same
   options.

### Linux 4. Install Hedge

Start this step right after the answers. Download the install script on the
machine and read it. Keep it in view, because a pipe into `sh` hides what
runs:

```sh
ssh <ssh host> 'mkdir -p ~/.cache/hedge-setup && curl -fsSL https://raw.githubusercontent.com/PostHog/hedge/3eb9856d8dc12fc7968aac5da4f55fb79591c594/get.sh -o ~/.cache/hedge-setup/get.sh && cat ~/.cache/hedge-setup/get.sh'
```

Tell the person in two lines what it adds when missing: the GitHub CLI, Bun,
and the `t3` command, the engine in `~/.local/share/hedge/engine`, `hedge`
in `~/.local/bin`, and one `PATH` line in its login file. When the script
does more than this, tell them what, and ask before you start it. Then
start it in the background:

```sh
ssh <ssh host> 'sh ~/.cache/hedge-setup/get.sh --install-only'
```

It is done when `~/.local/bin/hedge help` on the machine prints the list of
commands. When it stops with an error, explain its last lines, fix what
they name, and run it again.

While it runs, teach as "Mac: while something runs" says: the lesson
without a question, then the explainers they picked. Say "this machine"
for "this Mac", and say that agents there keep working while the Mac
sleeps.

Show each explainer that comes from `hedge explain` as "Show an explainer"
says. On this Linux machine, run its command as it is written there. On
another Linux machine over SSH, run `hedge explain` there, and write the
file here:

```sh
dir="$(mkdir -p ~/.cache && mktemp -d "$HOME/.cache/explainer.XXXXXX")"
ssh <ssh host> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; hedge explain pack memory --card' > "${dir:?}/explainer.html" && echo "$dir/explainer.html"
```

### Linux 5. Pick the packs

Ask this once the install is done and the person has read the **Packs**
explainer, when they picked it. Skip the packs question when the picks from
the page name the packs.

Ask a multi-select question with your question tool, "Which packs do you
want on this machine?", with the options of Mac 4, each with its summary
from step 6. Say that Base is always on. Recommend the five that Base turns
on: Quality gates, Orchestration, Communication, Memory, and Guards. Say in one line
that Hub, Slack, Paging (incident.io), and MCP gateway need a hub, so
Linux 7 offers them. When they pick Orchestration without Quality gates,
say that Orchestration needs it, and add it.

In the same call, ask the **AI plan** question of step 6. Recommend the
agent they set up in T3 Code. Also ask the **Usage** question of step 6.

For each pack they pick whose row in step 6 names a setup note, read that
note, and ask its questions in a second call right after this one. Run its
`hedge` commands on the machine.

### Linux 6. Set up Hedge

Build the command from the answers, so setup asks nothing twice:

```sh
ssh <ssh host> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; hedge setup --chat --devbox skip --plan <claude|codex|both>'
```

Add the packs as Mac 5 says. Add the usage and visit flags as
Mac 5 says.
Start it in the background, read its output as it comes, and handle each
sign-in, each code `2`, and each line of `Check everything` as item 3 of
step 7 and step 8 say, with `<ssh host>` in place of `coder.<hub>`. When
setup stops with `Another Hedge setup keeps`, follow "Another Hedge keeps
the files". Use each wait for the explainers that are left. Each time
setup exits, stop each background watcher of its output, such as a
`Monitor` or a `tail -f`, as item 3 of step 7 says.

Then turn on T3 Connect, so T3 Code on the Mac and the phone reaches the
machine. Start it in the background, and give the person the link it prints
to sign in:

```sh
ssh <ssh host> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; t3 up --connect --yes --headless'
```

Then pair the machine in T3 Code as step 10 says, with `<ssh host>`. Skip
its load balancing part: with one machine, the person picks it for a new
thread.

### Linux 7. The hub, when they want one

Run `hedge hub status` on the machine first. When it names a hub that is
not this machine, skip this step: the hub packs are set up on the hub. When
it names this machine as the hub already, ask nothing about the hub and
skip `hedge hub here`: go on with the check and the hub packs below, with
that name as `<hub name>`, and turn on only the packs that `hedge packs`
does not mark `✓` yet.

The hub is the one machine that adds the others and keeps the secrets of
the packs that need it. When no hub is named, ask with your question tool
whether to make this machine the hub now. Recommend Yes when the picks from the page name packs
for once the hub runs, and "Not now" otherwise: the add-hedge-machine skill
places the hub when they add a second machine. Say that the hub cannot move
later.

For Yes, ask for the hub's name: the SSH name their other machines reach it
by, with the same rule as the host in Linux 1. Name the hub:

```sh
ssh <ssh host> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; hedge hub here <hub name>'
```

Each machine that uses the hub reaches it under that name, and so does the
hub itself, when `hedge machine add` updates it. Check it on the hub:

```sh
ssh <ssh host> 'ssh -o BatchMode=yes <hub name> true'
```

When it fails, say that the hub needs that SSH host in its own
`~/.ssh/config`, with a key that logs in to itself, before it adds a
machine. Offer to set it up as Linux 1 does, on the machine.

Then ask with a multi-select question which hub packs to turn on: Hub
(recommended), Slack, and Paging (incident.io), each with its summary from
step 6. When the picks from the page have `Packs once the hub runs`, ask
nothing: take Hub, Slack, and Paging from it, and say that the MCP gateway,
when it names it, waits, for the reason below. Read the
setup note of each pack they pick, and ask its questions in one call. Turn
them on in one command, with the `--set` values and the `--workflows`
choices the notes asked for:

```sh
ssh <ssh host> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; hedge packs --add <pack> --set <pack.key>=<value> --workflows <workflow>=on'
```

Repeat `--add` for each pack and `--set` for each value, and put every
workflow choice in one `--workflows`, joined by commas. Leave out
`--workflows` when the notes asked none. Then run the steps
that each note puts after the setup command, with `<ssh host>` in place of
`coder.<hub>`. The MCP gateway waits: on a hub outside Coder,
the gateway's sign-in prints a Coder port forward, which does not work
there.

### Linux 8. Hand over

Add their profile as a T3 Code project, with the command of step 11, and
`<ssh host>` in place of `coder.<hub>`. Then end setup as step 11 says,
with the `/hedge` overview and its commands run on the machine, and add one
line:

- **More machines.** To add another Linux machine later, type
  `/add-hedge-machine` in any thread. The add-hedge-machine skill walks
  you through it.
