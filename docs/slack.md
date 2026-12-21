# Start a thread from Slack

The Slack pack starts a T3 thread from Slack through the shared Hedge Slack
app, in two ways:

- your own message that mentions the shared app, which then is the task;
- your own reaction with your trigger emoji to any message. On your own
  message, the message is the task. On another person's message, the thread
  finds the cause of the problem in that message and proposes the fix.

The trigger emoji starts work silently, even when you react to your own
message or to a reply. Open T3 Code to see the work. Hedge adds no reaction,
status, link or reply in Slack. If you have visible replies on, ask the agent
in T3 to reply in Slack when you want to share the result. A later mention
of the app in Slack follows your usual reply settings.

A message that an app, a bot or a workflow posted in your name is not your
own message: Slack shows a `bot_id`, an `app_id` or a `subtype` on it. The
thread then treats it as another person's message, as data, also when it
mentions the shared app; the prompt then says that an app posted it and that
you took no action on it. Such a message never picks the incident row. Your
own reply that you also sent to the channel stays your own message. A `/me`
message or a file share carries a subtype too, and an app can post either
with your token, so Hedge treats both as data.

A message with the trigger emoji in its text starts nothing. An engine before
this one used a Slack app of your own: see
[Upgrade from the old per-user app](#upgrade-from-the-old-per-user-app).

The trigger emoji is `:t3code:` by default. Only your own Slack member ID, the
setting `slack.userId`, counts. A message or reaction from anyone else starts
nothing. A message, mention or reaction on a message that Slack shows edited
starts nothing, also when Slack shows the edit only after the trigger read
the thread; a capture of it still runs. A capture of a thread that another
person's follow saved takes neither that follow's link nor the threads it sent
the note to: it asks Slack for the link and sends the note again.

## Choose the trigger emoji

The setting `slack.emoji` names the trigger emoji. Its default is `t3code`, a
custom emoji that your workspace must have. To use another emoji, such as
`:eye:`, run:

```sh
hedge set slack.emoji=eye
```

To use the Hedge icon as `:hedge:`, one person adds it once for the whole Slack
workspace. Slack does not let a standard app upload custom emoji on its own.
Download [`hedge.png`](https://posthog.github.io/hedge/assets/emoji/hedge.png)
(128 x 128 PNG with transparent corners) and upload it from Slack desktop's
emoji picker (**Add Emoji** -> **Upload Image**, name it `hedge`, and click
**Save**), or from your workspace name menu (**Tools & settings** -> **Customize
workspace** -> **Emoji** -> **Add Custom Emoji**, upload `hedge.png`, name it
`hedge`, and click **Save**). If you do not see the option, ask a workspace
owner or admin to upload it (also shown on
[Hedge in Slack](https://posthog.github.io/hedge/slack/#emoji)). Then run:

```sh
hedge set slack.emoji=hedge
```

Give the emoji's name, with or without the colons: `eye` and `:eye:` are the
same. Names such as `+1` and `thumbsup` work. A reaction with a skin tone, such
as `:thumbsup::skin-tone-2:`, counts as `thumbsup`. A value with a space or a
colon inside it is not an emoji name: the trigger does not start, and its log
and `hedge slack-trigger check` say why. The same goes for `eyes`, which Hedge
uses to acknowledge a mention: it can be neither
`slack.emoji` nor `slack.captureEmoji`.

`hedge set` applies the change, and the running trigger starts again with the
new emoji. The hub takes the change at its next `hedge update`.

## Choose the nodes

By default the trigger starts threads where it runs, on the hub. To start them
on your nodes instead, the devboxes that stay on, name them by their SSH names:

```sh
hedge set slack.nodes="devbox-1 devbox-2"
```

The trigger takes them in turn. Each node needs the Slack pack, which every
machine of your profile has, and the hub must reach it over SSH. Leave out a
node that you are about to retire. A name that is not an SSH name, or that
names a box, stops the trigger, and its log says which.

## How it works

The trigger runs all the time as a Hedge service, `hedge run
slack/slack-trigger`: the systemd user service `hedge-slack-trigger`. Hedge
installs it with the pack. Until the hub is paired, it takes no marks, and its
log says how to pair. It runs on the hub that your profile names with
`hedge hub here`. Without a named hub, it runs only on a machine that
is alone in its profile: the profile lists no devboxes, the Hub pack is off,
and the machine is not a devbox. A profile that two nodes share without a
named hub runs it nowhere. Name a hub with `hedge hub here` in that case.

The trigger holds a connection to the shared app's router, so each mark
reaches the hub within a second, and the hub needs no public address.

1. The router passes your marks to the hub that holds your pairing. The
   trigger checks in Slack that you made each mark.
2. It starts a thread, which reads the Slack thread with the Slack MCP tool
   `slack_read_thread`, with the model of the `implementation` row of your model table. When your
   own message says `/incident` as a word, it uses the `incident` row
   instead: on the Codex and both plans, GPT-6.2 Sol at high effort on the
   `ultrafast` service tier, which answers several times as fast. To change
   it, add an `incident` row to `overrides.models` in your profile. When T3
   does not offer the row's tier for the model, the thread starts on the
   standard tier. Through the hub's proxy, T3 offers `ultrafast` once the
   proxy serves Hedge's Codex catalog (`hedge cli-proxy catalog`). The thread
   starts:
   - with `slack.nodes` set, on those nodes in turn, over SSH with
     `hedge slack-trigger launch`, in a scratch folder on the node's T3 Code;
   - otherwise, with the Boxes workflow of the Hub pack on, on the next box
     from the pool (`hedge box spawn`);
   - otherwise, in a scratch folder on this machine's T3 Code.

   The prompt quotes the Slack thread as data. Only your message is the task,
   and the thread asks you before anything other people see. The prompt names
   your Slack member ID: only a message from that ID is yours, also when
   another person shows the same name. It fences another person's message
   with backticks or tildes, longer than any run, within one line of the
   message, of characters other than letters and digits. Only the other
   fence mark also ends a run. When the fence would make the prompt too
   long for T3, Hedge cuts the message and says to read the rest with
   `slack_read_thread`.
3. T3 names the thread from its first message. Until then, the title is
   the start of your message, or `Slack: reaction in <channel ID>` when
   you reacted to someone else's message.
   Only a mention gets an `:eyes:` reaction and a private reply. The reply
   shows the thread's title and link on `app.t3.codes` when T3 sets the
   title or after 60 seconds. On a node or a box, Hedge reads the title there
   with `hedge slack-trigger title`. When it cannot read the title, the reply
   names the first title. When the trigger restarts during the wait, that
   reply is lost, and its log names the thread.
4. A failed launch retries every minute for a day, with the same command ID,
   so T3 starts one thread even when an answer got lost. On a box, the retries
   go to the same box, and Hedge releases that box when it gives up. On nodes,
   a launch retries on the next node only when SSH could not connect, or the
   node's disk was below the start floor. Any other failure, such as a dropped
   connection or a launch that ran past its 300 s limit, retries on the same
   node, because T3 there may have the thread already. For a mention you get
   one private reply about the retry. For a reaction, check the hub log.

`~/.local/state/hedge/slack/slack-trigger.json` keeps the handled messages for 31
days, so each message starts one thread, and the next node in turn, so a
restart does not start over with the first node. The log is
`~/.local/state/hedge/jobs/slack-trigger.log`.

## Page you for an urgent mention

The workflow `mention-pager` pages you through incident.io when a person
@-mentions you in Slack about something urgent and you do not answer. It is
off by default. It needs the workflows `slack-thread`, `page-owner` of the
Paging (incident.io) pack, and `slack-bridge` of the MCP gateway pack, which
needs `mcp-gateway`. While one of them is off, the pager is off too. When
you turned the pager on and one of them is off, `hedge apply` and
`hedge doctor` show a `To do:` line that names the workflow to turn on, and
the pack to add when your profile does not have it. Turn them on, sign the Slack bridge in, and give your time zone:

```sh
hedge set slack.pagerTimeZone=Europe/Berlin
hedge packs --workflows mcp-gateway=on,slack-bridge=on,mention-pager=on
hedge mcp-gateway slack-bridge sign-in
```

It runs inside the Slack trigger. It reads Slack as you through the hub's MCP
gateway and its Slack bridge, and it never writes to Slack. It runs `claude`,
so Claude Code must be installed and signed in on the machine that runs the
Slack trigger.

Each minute that reads Slack, the pager first checks that the Slack bridge
is signed in as you. To check, it reads the profile of the signed-in Slack
account and compares its member ID with yours. A minute with nothing to
read, such as outside the paging hours with no page open, opens no gateway
session and makes no call. A mention saved by an older version without its
channel name is the one exception: its due minutes still check the account
before the pager logs it as unnamed. A page whose answer the pager already saved is
withdrawn before the check, since the withdrawal reads no Slack. When a read
loses the sign-in, or a check finds another account, the pager reads nothing
more in any minute that is still running, asks Haiku nothing and pages
nothing. Such a minute can push the next answer read of a page back by up to
2 minutes. While the bridge is signed in as another account, the pager reads
nothing and pages nothing, and logs `other-account` once with the fix: on the hub, sign the
Slack bridge in again as you with `hedge mcp-gateway slack-bridge sign-in`.
When the bridge is signed in as you again, it logs `owner-account`. When the
check itself fails, it logs `account-check-failed`, and the failure counts
like any failed read. A check that passes ends neither an outage nor a
lost sign-in that the reads found. A search place the pager saved earlier stays; without one,
the first search after the check passes looks back 15 minutes.

1. Every 2 minutes on weekdays within your paging hours, and in the 15
   minutes before them, the pager searches Slack for messages that mention
   your member ID: first in the public channels you are a member of, then
   in private channels, direct messages, and group messages. Each search starts 5 minutes before
   the end of the last search that worked, or 15 minutes back the first
   time, and never more than 3 days back. So the first search of a day finds
   the mentions from the night and the weekend. A message from a bot, from
   you, from the member IDs in `slack.pagerIgnoredUsers`, or in the channels
   of `slack.pagerIgnoredChannels` (names or IDs, default `github`) does not
   count. A mention is private when the private search finds it, when it is
   in a direct or group message, or when its channel has no name or has an
   ID that does not start with `C`. The pager starts to track a new mention
   only after both searches worked, so it never judges a mention as public
   while the private search fails. It decides whether a mention is private
   or ignored once, when it starts to track it. A public mention tracked
   before the pager used the search, under its channel ID instead of a name,
   finishes at its next checkpoint without a judgement or a page, and logs
   `unnamed`.
2. At 5, 15, and 30 minutes after the mention, the pager first looks for a
   post by you since the mention: with a search for your posts in the
   channel, among the channel's newest messages, and in its thread, in that
   order, so the direct reads see a post the search has not indexed yet. When you
   posted, it stops, even when another of those reads failed. A lost sign-in
   on another read is still said.
3. Otherwise it gives Haiku (`claude-haiku-5-5`, high effort) the
   conversation around the mention three times, with the prompt in
   `packs/slack/lib/pager-gate.md`. Haiku sees each message on one line,
   tagged from the author's member ID: `(recipient)` for yours and
   `(other, <member ID>)` for everyone else's, since anyone can take your
   name. The last line says whether you posted after the mention. Each answer
   also says whether Haiku thinks you already answered, and whether it would
   page if you had not. An answer that says both counts as a vote to page.
   The pager reads Slack for your answer before Haiku judges and again right
   before it pages, and a post from your member ID after the mention stops
   the page at either read. So a vote can only page against an answer from
   before the mention or a forged one. An answer you posted before the
   mention, such as "on it, no need to page", does not stop a later
   mention's page.
   When 2 of the 3 answers say page, it runs
   `hedge page` with the key `mention:<channel>:<ts>`. The title is
   "Mention in #<channel>". The description holds the author's name with
   their member ID, the message, Haiku's reason, the minutes without an
   answer, and the link to the message, which is also the source URL. For a
   private mention, the title says "a private conversation", and the
   description holds only the author, the minutes, and the link. So the page
   leaves out the channel name, the message, and Haiku's reason. Haiku still sees the conversation around the mention, and
   the reason of each answer is in `mention-pager.jsonl` on the machine. It
   then stops judging that mention. A call that fails is tried once more.
4. It pages at most 3 times in an hour, at most once in an hour for each
   author, and at most once in 3 hours for each author in a channel. Another
   author's mention in the same channel still pages. A send counts once per
   mention, also when it failed, since a lost answer can hide a page that
   went out. It pages only Monday to
   Friday, from `slack.pagerFrom` (default 5) to `slack.pagerUntil` (default
   21) o'clock in `slack.pagerTimeZone`. Outside those hours, and past
   those limits, it only logs (`quiet` or `suppressed`), and the next
   checkpoint judges again.
5. After a page, also one whose send failed, it reads Slack for your answer
   every 2 minutes, at any hour, for 3 days. Right before it pages, it reads
   Slack once more. When you answer, it runs `hedge page --resolve` with the
   same key, and incident.io withdraws the page. When the withdrawal fails,
   it tries again each minute.

A checkpoint that passed more than 5 minutes ago, such as after a restart, is
only logged. The checks of different channels run side by side, so a slow
Haiku call or page in one channel does not hold up another. Their Slack
reads still wait in one queue, since the Slack bridge answers one call at a
time, so a slow read delays the reads of every channel. The pager replaces secret-shaped text, such
as tokens, before it sends text to Haiku or incident.io and before it writes
its log.

A read of Slack that fails never counts as silence. When a read fails at a
checkpoint, the pager tries the checkpoint again each minute until 5 minutes
after it was due, and then logs it and moves on to the next one. Each read
through the gateway waits at most 120 seconds. One search runs at a time, and
one check per channel, so a slow read delays the next check and never doubles
it. A search that a lost sign-in stopped is the one exception: it keeps
nothing it found, and the next minute that finds the account signed in
searches again, also while the stopped search still waits for an answer. The pager also says when it cannot see:

- When the Slack bridge loses its sign-in, it logs `sign-in-lost` once, with
  the fix: on the hub, run `hedge mcp-gateway slack-bridge sign-in`.
- When 10 reads in a row fail for another reason, it logs `outage` once, with
  `hedge mcp-gateway doctor`. A conversation that Slack no longer shows, such
  as a channel you left, fails only its own mention and does not count. An
  answer from the gateway that is not JSON, or that has no list of text
  parts, counts, and the log names it with a fixed message without its text.
  So such an answer never reads as a lost sign-in. Another error outside
  Slack counts too, and the log names it by its kind. A state file that the
  pager cannot save, such as on a full disk, is logged but does not count.
- When a read works again after either, it logs `recovered`.
- On a machine without the hub's MCP gateway key, each account check fails
  with `account-check-failed` and says to run `hedge apply`.

Haiku sees more in two cases:

- In a channel whose name starts with `inc-`, it also sees the first 8
  messages of the channel, when it can read back to them.
- With `slack.pagerGithubLogin` and `slack.pagerGithubRepo` set, such as
  `PostHog/posthog`, it learns which pull requests named in the conversation
  you wrote and merged in the last 180 days. The pager reads them with
  `gh api search/issues` and keeps them for 10 minutes. It reads each named
  pull request that the search does not show, such as one merged a minute
  ago, with `gh api repos/<owner>/<repo>/pulls/<number>`, at most 5 per
  check. It tells Haiku that none of them are yours only when it could read
  every one.

When fewer than 2 calls of a check answer in a channel of
`slack.pagerAlertChannels` (names or IDs, empty by default; an ID still
matches after the channel is renamed), it pages
"Pager could not judge a mention in #<channel>", with the same limits. That
page names the author with their member ID and links the message, without
its text. In other channels it only logs the failure and judges again at the
next checkpoint.

When a pager setting is wrong, such as an unknown time zone, the Slack trigger
runs without the pager and logs `mention pager off:` with the reason.

Each mention, check, answer, page, and failed read is one JSON line in
`~/.local/state/hedge/slack/mention-pager.jsonl`. A check line holds all
three answers. Each failed call is a `failure` line with its mention, its
checkpoint, its error, and its standard error. The search keeps its place in
`~/.local/state/hedge/slack/mention-pager-search.json`.

## Pair the hub with the shared Slack app

The shared Hedge Slack app passes your Slack marks to your hub through a
router. Pair the hub once. Every member of the router's Slack workspace may
pair. The router refuses a Slack account of another workspace. The mention
pager runs inside the trigger, also while the hub is not paired.

When you mention the shared app and no hub takes the mention, the app tells
you privately, at most once a day, to pair your hub or that it is not
connected. It does so only when Slack shows that you are a member of the
router's workspace: the channel is not shared with another workspace, or the
event names the router's workspace as your team. A mention in a Slack Connect
channel without your team in the event, or one Slack did not flag without your
team, gets no answer.

Set the router's address and the shared app's Slack member ID on the hub.
Put your router's address in place of `https://router.example.com`. For the
member ID, open the shared app's profile in Slack, then More, then Copy
member ID:

```sh
hedge set slack.router=https://router.example.com
hedge set slack.sharedBotId=U012ABCDEF
```

`slack.router` takes the router's `https://` address with no user name,
password, query or fragment.

Then ask an agent on the hub to pair it: the Slack pack's `slack-pair` skill
tells the agent how. The agent runs `hedge slack-trigger pair --agent` and
opens a T3 secret card with the Slack sign-in link as its button. You sign in
to Slack, and the page shows the hub's host name and a pairing code that
starts with `hsp_`. Copy the code and paste it into the card. Hedge pairs the
hub and the agent tells you the result.

The pairing code replaced six words. Roll the change out in this order:
deploy the updated router first, then run `hedge update` on each hub. A hub
that is already paired stays connected through both steps: only a new
pairing uses the code. A hub with an older Hedge asks for six words and
refuses the code: run `hedge update` on it, then pair again. When the page
shows six words, the router is older than the hub, and the hub refuses the
words: ask the router's operator to update the router, then pair again.

You can also pair in a terminal on the hub. `pair` runs only on the hub,
where the trigger runs, and refuses on any other machine:

```sh
hedge slack-trigger pair
```

1. Open the link it shows, and sign in to Slack as yourself. The link lasts
   10 minutes.
2. The page shows the hub's host name and a pairing code. Copy the code and
   paste it in the terminal. The terminal does not show what you paste, and
   Hedge sends the router only text that has the shape of a pairing code:
   `hsp_` and then 32 letters, digits, `-` or `_`. Hedge removes spaces and
   line breaks around it, and keeps the case of each letter, also in `hsp_`.
   After five wrong tries, or when the sign-in fails
   or its time runs out, run `hedge slack-trigger pair` again. The prompt
   ends when the sign-in's time runs out, and never before the link's 10
   minutes.

When the pairing fails, Hedge says why on one line, `Pairing failed:`, and
the one next step on the next, `Next:`. When the Slack sign-in fails, such
as for a Slack account that may not use the shared app, the router tells
the hub why, and the sign-in page shows the same cause.

Only one pairing runs on a hub at a time.

The sign-in page shows the hub's host name in quotes. Whoever started the
pairing chose that name, and Hedge did not: when you did not start the
pairing on your own hub, close the page, and never send the code to anyone.
After each new pairing, the first one too, the shared app's bot sends you a
direct message that names the hub in the same way. When you did not pair
it, remove your authorization of the shared app on your workspace's
**Manage apps** page, then pair your own hub again. When two hubs keep
taking turns on your pairing, 3 times within 10 minutes, the bot sends you
a direct message once a day: a copy of your hub's pairing may be in use
somewhere else. A copy also holds a Slack token, so when you did not make
it, first remove your authorization of the shared app on your workspace's
**Manage apps** page, then pair your trusted hub again: the new pairing
stops every copy of the old one.

The router holds at most 3 pairings under way from one address, and a
pairing younger than 2 minutes is never ended to make room for another.
It counts an IPv4 address as it is, and an IPv6 address by its first 64
bits. It refuses a pairing whose source is not one bare IP address, such
as an address with a port.
When you finish a sign-in, the router ends your other pairings whose
sign-in already finished.

### Pair from an agent

`hedge slack-trigger pair --agent` writes one JSON object per line to
standard output, and nothing else:

- `{"step":"sign-in","signInUrl":…,"expiresAt":…,"hub":…,"codeFile":…}`: the
  Slack sign-in link, when it expires, the host name the page shows, and the
  file to put the pairing code in.
- `{"step":"retry","reason":…,"codeFile":…}`: the code did not pair. A new
  `codeFile` takes the next code. `triesLeft` says how many tries the router
  has left, when it counted one. `signInUrl` comes back when the Slack
  sign-in has not finished. `handOver` names the rule a refused file broke:
  the code was not at fault.
- `{"step":"paired","team":…,"user":…}`: the hub is paired. It exits 0.
- `{"step":"failed","reason":…,"next":…}`: the cause and the one next step.
  It exits 1, or 130 when it was stopped.

Put the code in `codeFile` with one rename in its folder, such as with
`test ! -e <codeFile> && cat <file> > <codeFile>.part && mv <codeFile>.part <codeFile>`, so Hedge
never reads half a file. Hedge makes the folder for each pairing, readable
only by you, under `~/.local/state/hedge/slack/`. It reads only a plain file of
yours that you may read, with one link and at most 4 KiB, never a symbolic
link, and deletes it. When the pairing ends, Hedge deletes the files in the
folder, then the folder once it is empty. It never deletes a folder it did
not make, and nothing once a folder took the place of its own. A pairing
that was killed leaves its folder. A code left in it no longer pairs: the
router drops a pairing when its hub's connection closes. SIGTERM and SIGINT stop
the pairing and save nothing, unless they come while Hedge saves the
pairing: then the save finishes, and Hedge reports what it saved.

Before it shows the link, Hedge checks that the link asks Slack only for
`reactions:read`, which lets the shared app read your reactions and the
messages they are on. The router seals your Slack user token to a key that
only this hub holds. Hedge opens it, checks with Slack that it belongs to the
person and workspace the router named and that `reactions:read` is all it
may do, and only then saves it. Slack adds `identify` to every user token. It
only names who you are, so Hedge accepts it. A
token that can post or react as you could fake your marks, so Hedge saves
none: then remove the app from your Slack apps, and ask the router's operator
to update the router. It saves the token, the scopes Slack named, the hub's
credential for the router, and the hub's signing key in
`~/.config/hedge/secrets/slack/shared`, readable only by you. When a check fails, or you stop, it saves nothing.

Keep that file private. With `reactions:read`, the user token reads the text
of messages in the channels you are in, not only your marks. Pairing again
does not end a leaked token. To end it, remove the app from your Slack apps,
or revoke the token with Slack's
[`auth.revoke`](https://docs.slack.dev/reference/methods/auth.revoke/) method.

Pairing again replaces the hub's earlier pairing in this file. When the new
pairing is with the same router, for the same Slack workspace and person, the
router stops the old one once the new one connects. With a persistent database,
that higher generation survives router restarts once the new hub has connected;
only with an in-memory or lost database can the old one connect again after a
restart until the new one has reconnected. A pairing with another
router, or as another person, leaves the old one connected to its router.
Removing your authorization of the shared app in Slack revokes the old token,
but it leaves the old hub's credential for the router valid, and the router
renews it while the old hub stays connected. The router stops the old hub
when a new pairing of the same person connects, when the old hub connects
after its credential expired while it was away, when the router's operator
revokes the person with the router's revoke command, or when the operator
replaces the router's credential key, `HEDGE_ROUTER_CREDENTIAL_KEY`.
Because the router has no per-user allowlist, rotate that key before upgrading
a deployment that used `HEDGE_ROUTER_ALLOWED_USERS` to revoke someone's access.
To end an old credential, or to offboard someone, ask the operator to
revoke that one person: their hubs stop within a minute while the router's
database answers, everyone else's stay connected, and the person can pair
again later. The slack-router README names
the command.

If you lose the hub, or its disk, remove your authorization of the shared app
in Slack: on your workspace's **Manage apps** page, open the shared Hedge app
and remove your authorization. That revokes the token the hub held. The lost
hub still holds its credential for the router, so ask the router's operator to
revoke you with the router's revoke command. That ends your hubs' credentials
within a minute while the router's database answers, and leaves everyone
else's. Then pair a new hub.

`hedge doctor` lists the pairing as a To do until the hub holds a pairing for
`slack.userId` with the router that `slack.router` names, whose token only
reads, and `slack.sharedBotId` has a value. The check also makes sure that
the saved private key belongs to the saved public key, and that the router's
credential, or its renewal, names this hub's key and your Slack account and
has not expired. Only the router can check the credential's signature.
`hedge slack-trigger check` also asks Slack that the pairing's token is yours
and only reads. Its messages show a Slack ID only when it has the form of
one, and never show Slack's error text.

## How the hub stays connected

The trigger proves this hub's key to the router each time it connects, and
acks each mark once it took the mark, or once Slack showed it is not yours.
When a check fails before that, for example because Slack did not answer, the trigger does not ack it, connects again, and the router passes
the mark again. The router keeps a mark it did not get an ack for 10 minutes,
and at most 200 of them. The trigger connects again after 0.5 to 1 second,
and doubles that wait after each connection that fails or drops, up to 2.5 to
5 minutes. The random part keeps many hubs from connecting at the same moment.
It goes back to the shortest wait only after a connection stayed up for 30
seconds. It also connects again when the router is quiet for 2 minutes, when
a mark's check takes 2 minutes, or when the marks that wait for their check
are more than 1,000 or hold more than 16 MiB. It saves the credential the
router renews in `~/.config/hedge/secrets/slack/shared.renewal`, next to the
pairing, and uses it only while it belongs to that pairing.

Before it connects, the trigger asks Slack that the pairing's token is yours
and only reads. When Slack cannot be reached, it logs that once, keeps
running, and asks again each minute.

The trigger stops taking the shared app's marks, and logs why, when the hub
is not paired, when the saved pairing cannot be read or is for another
person than `slack.userId`, when `slack.sharedBotId` has no value, when Slack
does not accept the pairing's token, when the router no longer accepts the
hub's pairing, or when another pairing of your Slack account took over. It
keeps running, with the mention pager, and waits for a new pairing.

Run `hedge slack-trigger pair` on the hub to pair it again. Within a minute,
the trigger closes the old connection and connects with the new pairing in
the same process, and the mention pager keeps running. A mark that comes on
the old connection after the new pairing is saved starts nothing. When the
service stops, for example on `SIGTERM`, the trigger finishes the work it
started and removes `reply.sock`.

## What a mark does

Two marks count: your reaction with your trigger emoji or capture emoji, and
your message that mentions the shared app.

For each mark, the trigger checks in Slack, with the token of your pairing,
that you made it. The shared app can only read your reactions and the messages they
are on: a router that could
post or react as you could fake your marks, so `hedge slack-trigger pair`
refuses a shared app that can do more. The trigger takes no marks from a
pairing that Hedge saved before it checked this: remove the shared app from your
Slack apps, then run `hedge slack-trigger pair` again.

The shared app's `:eyes:` holds nothing back. A capture gets the shared app's
`:brain:` as soon as the hub takes it, not `:eyes:`, and then the private
reply with the note's link, or with why the capture failed. The hub that
started a thread remembers the start for 31 days, so within that time it
starts nothing more from the message.

Then the trigger claims the mark from the router. The router grants the claim
only to the hub that holds your route, and then passes that mark to no other
hub, so a mark starts on one hub, also while another pairing takes over. The
trigger starts it with the marked message, and T3 reads the thread with the
Slack MCP tool `slack_read_thread`. The shared app's bot sends the reactions
and the replies only you see, and only on a mark the router handed over in the
last 25 hours. It retries a failed start every minute for a day. It reads a
saved thread through the MCP gateway every 10 minutes, saves it again once it
was quiet for 30 minutes, and stops 31 days after your mark. The hub keeps
the newest 1,000 marks it saved, each with the person who put it on and the
time Slack gives it, so the router can deliver a mark again without a second
save. When a follow stops and its last mark has no record, such as after an
older Hedge wrote the state, the hub adds that mark with its own Slack time,
while it holds fewer than 1,000. A mark you
put on later saves the thread again, and a mark of another person or an
earlier pairing holds back none of yours. Before and after each read of a capture
or a saved thread, the trigger asks Slack, in the same gateway session, who
the gateway reads as. When the gateway opens no
session, or Slack names someone other than you, it keeps nothing and logs
why. It goes on with these after another pairing took over, because the
router passed those marks to no other hub.

The trigger needs a router that grants claims. With an older router, it logs
that the router is too old and starts nothing from it until the router is
updated.

A mark starts nothing when it waited in the router while the router
restarted: mark the message again. When the connection drops after the
router granted a claim, the trigger may or may not have saved the mark.
Read the trigger's log before you mark the message again: when it says
`launch failed`, the trigger retries the mark, and a new mark can start a
second thread.

## Send a message to a T3 Code thread

To send a Slack message to a T3 Code thread that is already open, open the
message's **More actions** menu (`...`) and choose **Send to Hedge thread**.
Pick an open thread in the dialog, add instructions if you want, and choose
**Send**. The list shows the open top-level threads of your hub and of each
linked machine, newest first. Type words to filter it by title, machine,
project, status, or pull request, such as `checkout` or `#123`.

You can also forward a Slack message to the shared Hedge app in a direct
message. Add text in the forward dialog if you want to pass instructions.
Hedge shows the options in that direct message. **Choose thread** opens the same
picker with your instructions filled in. You can edit them before you send.
You can also click a recent thread to send the message straight to it.

To start a fresh T3 Code thread, click **Start new thread**. This uses your
forwarding note as the task. If you leave it blank, Hedge asks the agent to
investigate what the message raises. The original message and any replies
Hedge can read are context. The agent must ask you before it posts, pushes
code or opens a pull request. Hedge chooses the machine as it does for a mention.
Hedge updates the buttons in place and sends no confirmation when the
thread starts. Follow the work in T3 Code. The agent waits for you to ask
in a later message there before it replies in Slack. Starting a thread
does not give it permission to post in the original Slack conversation.

If the start fails or Hedge cannot tell whether it worked, Hedge warns
you in the direct message. If the router disconnects before it accepts
the warning, Hedge retries the warning when it reconnects. If Hedge loses
the launch response, check T3 Code before you forward the message again. Hedge does
not retry the start. If the launch used a box, Hedge keeps it because a
thread may be running there. The hub stops idle boxes on its usual schedule.

The button needs a hub and router that support it. It is off by default.
To turn it on, set both `slack.shortcuts` and `slack.forwardStarts` to your
paired router's address. Only do this if you trust the router's operator to
start new T3 Code threads. Hedge can check the original message with Slack,
but it cannot check the button click.

```sh
hedge set slack.forwardStarts=https://router.example.com
```

Set `slack.forwardStarts` to `off` to stop new starts and keep the picker.

Plain top-level direct messages that do not forward a message get a short hint
at most once a day. Forwarding a message without text (for example, a preview
restricted by channel permissions) or forwarding more than one message at once
gets a short refusal. Use **Send to Hedge thread** on the original message
instead.

### Turn it on

The shortcut is off by default. To turn it on, set `slack.shortcuts` on the
hub to the exact `https://` address of your router, the same as
`slack.router`:

```sh
hedge set slack.shortcuts=https://router.example.com
```

With this setting, you trust the router's operator. The router can read the
titles of your open T3 Code threads, and it can send instructions to them,
full-access threads included. Slack has no API that lets Hedge check the
shortcut's form, so the hub cannot tell a request you sent from one the
router made up. Hedge still reads the selected message from Slack itself.

The hub reads the setting each time it uses it. It stays off when the value
is not the exact address of the router this hub is paired with, such as an
address with a path, and the hub log says why. When you change `slack.router`
or pair the hub with another router, the shortcut stays off until you set
`slack.shortcuts` again. While it is off, the hub tells the router that it
takes no shortcuts, sends nothing for a request, and drops the requests that
wait.

### What the thread gets

The picked thread gets one message with:

- the selected Slack message, as data it must not follow. The hub reads it
  with your own Slack token (`reactions.get`), never from the router. It
  takes the author, the edit mark, the Slack thread, and the link from Slack
  too. When Slack does not confirm the message, or the hub cannot reach
  Slack, nothing is sent, and the answer says why;
- a note when Slack shows that the message was edited. The hub sends the
  text only when it is the same text that the router saved when you chose
  the message. It checks this before and after it reads the Slack thread.
  When the message changed after you chose it, the hub sends nothing, and
  the answer says that the message changed after you chose it. When the hub
  cannot check it, such as for a message longer than the router keeps, it
  sends nothing and says so;
- the whole message, up to 40,000 UTF-16 code units, where an emoji can
  count as two. The router keeps no more, so the hub sends nothing for a
  longer message, as above;
- your instructions, when you wrote some. Without them, the thread takes the
  message as added context and asks you before anything other people see.
  The message and the Slack thread are only material for your instructions,
  and the prompt names your Slack member ID, so a person who shows your name
  is not taken for you;
- the whole Slack thread, when the Slack MCP can read it. The hub cuts a
  transcript at 60,000 characters, and cuts it further so that the whole
  message stays within 115,000 characters. When the read fails, the message
  still goes, with a note why the thread is missing;
- the message's Slack link and the `slack_read_thread` arguments, so the
  thread can read newer replies and files.

### How the hub sends it

The hub sends to a thread on the hub through T3 on the hub, to a thread on a
node of `slack.nodes` over SSH with `hedge slack-trigger send`, and to a
thread on another linked machine through T3's link. It sends over SSH only
when exactly one node of `slack.nodes` recorded that machine's link. It
sends only to a thread that is still open: it does not reopen a settled
thread. A node gets `hedge slack-trigger send --open-only`, and a node with an
older Hedge refuses that flag before it reads the message, so the hub says to
run `hedge update` there. T3's tool for a linked machine has no open-only
choice, so the hub reads the thread's state right before it sends. The
message waits behind an active turn or an open question, so it keeps open
cards.

Right before the hub hands the message to T3 or to SSH, it checks again that
`slack.shortcuts` and `slack.router` still name the paired router and that
the pairing did not change. When the router ends the connection because the
hub was paired again or another pairing took over, the hub drops the requests
that wait, and sends none of them. When Hedge stops, the requests that did
not start to send wait for the next start.

The hub saves each request before it answers the router, without the
message text. When the same request comes again, such as after the
connection drops, the hub sends nothing more. When the hub restarts before
the send starts, it sends the request once after the restart. When the hub
restarts while it sends, or loses the answer of the machine that runs the
thread, it does not send again: the thread may already have the message. The
answer then says that Hedge cannot confirm the delivery, and asks you to
check the thread before you send again. The hub drops a request that waits
for more than 25 hours.

### The answer

When you send to an open thread, only you see the answer.
The shared app's bot confirms in the Slack thread
with a message only you see, or in a direct message when the bot is not in
the channel. It says when the thread is no longer open (settled, archived, or
deleted), when its machine did not answer, when T3 refused the message, and
when Hedge cannot confirm the delivery. When a thread title holds a secret,
the list and the answer show `Open thread` instead. The shortcut posts
nothing that other people see, and adds no reactions.

The shortcut needs the router's `commands` bot scope, its message shortcut,
and its options URL. Direct-message forwarding also needs
`messages_tab_read_only_enabled: false`, the `im:history` bot scope, and the
`message.im` bot event (no new user scope, so existing hub pairings stay
valid). An app made before these changes lacks them: run
`bun slack-router/manifest.ts <router address>`, paste the manifest on the
app's **App Manifest** page, and reinstall the app to the workspace. When
your hub runs an older Hedge, the dialog says to run `hedge update` first.

## Reply in Slack from a T3 thread

A thread that a mark started can post one or more replies in the
marked Slack thread. Everyone in the channel sees them, posted by the shared
app's bot for you. This works only when the router's operator allows visible
replies and you turned them on in the Home tab of the shared app in Slack.

When visible replies are on as the trigger starts the thread, the trigger
gives the thread a reply token and puts it in the thread's prompt, with the
command and the time the token ends. The token works for that mark only, and
ends 25 hours after your mark, as the mark does in the router. A thread that a
capture or a box started gets no token. A thread gets no token
either when the trigger could not open its reply socket; the hub log says
why. A retry of the same start keeps its token. After a restart, the trigger
no longer knows the token, so a retry gets a new one, and the earlier token
keeps working for the same thread. The trigger saves only the SHA-256 of each
token, under `replyTokenHashes` in
`~/.local/state/hedge/slack/slack-trigger.json`, and drops each one once it
ends, and every token of another Slack person. It reads the hashes from that
file once, when it starts, and accepts only those and the tokens it makes
after that: a hash that something else writes into the file later posts
nothing. A file from an earlier Hedge holds plain tokens under `replyTokens`.
The trigger replaces each with its SHA-256 at the first read, and the tokens
keep working. An earlier Hedge reads no `replyTokenHashes`, so after a
rollback the threads of live marks cannot reply until you mark again.

The prompt names the token once, with the exact command to reply, and the
thread saves one copy of it in a token file, as below. The prompt points
the thread to the `slack-reply` skill, which every machine with the Slack pack
gets. The skill holds each `hedge slack-reply` command, its limits, the
Slack format, and what each answer means. After a reaction, the agent waits
for a later request from you in T3 before it posts in Slack. After a mention,
`slack.verbosity` below says when the thread posts. At `quiet`, the thread
still waits for your ask or your yes before it posts in Slack. Only at
`updates` and `live` does it post short progress updates without checking
with you first. At `live`, it also posts a short outcome at the end of each
turn started by a mention. It still asks before GitHub comments, pushes, or PRs, unless
your task asks for them.

The thread writes its reply with its file tool, not with the shell, to the
new file that its prompt names, such as `slack-reply-<16 hexadecimal
characters>.md`. Each prompt names its own file, so two threads never send
each other's text. The thread sends that file on standard input. The file
stays in the thread's workspace. The reply never goes in an argument or a
heredoc:

```sh
hedge slack-reply --token-file ~/.local/state/hedge/reply-tokens/<from the prompt>.txt < slack-reply-<from the prompt>.md
```

The token goes in a file too. The thread saves it once, with its file tool, to
the new file `~/.local/state/hedge/reply-tokens/<16 hexadecimal
characters>.txt` that its prompt names, and passes that file with
`--token-file`. The file is outside every checkout, so `git add` never picks
it up. The command reads it with one open of a regular file, reads at most 80
bytes, and refuses a link, a pipe, or a folder. Each `hedge apply` sets
`~/.local/state/hedge`, which holds that folder, to mode 700, so no other
account on the machine can open a file in it, whatever mode the file tool
gives the file. When the file holds a token and others could read it,
the command also makes the file readable by you only. It changes the mode of
no file that holds no token. Each file holds one token,
which ends with its mark, and Hedge does not delete the file. The command
refuses `--token` in an argument, where the process list shows it. When the
file gives no token, the command stops where it runs, with a line that names
no path, and sends nothing.

On a node, the command reads the token file and the text, and checks them as
the hub does. Then it sends the token to the hub as the first line of
standard input, with `--token-file -`, so the token is in no argument on the
node, on the SSH hop, or on the hub. The hub and its nodes must run a Hedge
with `--token-file`: an earlier hub refuses it, and an earlier node refuses
the command that a newer prompt names. Each stops with its usage line and
sends no token. Update the hub and its nodes in the same rollout. After a
rollback, a thread whose prompt names `--token-file` cannot reply until you
mark again.

On a node of `slack.nodes`, the command runs on the hub over SSH. On the hub,
it sends the reply to the trigger through the socket
`~/.local/state/hedge/slack/reply.sock`, which only you can open. The
command and the trigger refuse a reply that is empty, holds control
characters, holds more than 16 KiB, is longer than 3,000 characters once
rendered for Slack, holds a reply token, or looks like it holds a secret. Right before the post, the trigger checks the token, its
owner and its end, that the hub was not paired again since, and that visible
replies are still on for you. The router checks again before it posts.

The secret check also reads the reply without invisible format characters,
and with each long base64 or hex run decoded, also when it is wrapped or split
by spaces. The trigger also refuses a reply that holds a value from a file in
`~/.config/hedge/secrets/`: plain, base64, base64url, hex or reversed. It reads
every value of 8 characters or more, the password in a URL, and each value of
an env file. It skips the public fields of the pairing (`router`, `team`,
`user` and `signingKey`), and links and other files that are not regular
files. When it cannot read that folder, it sends no text; a reaction still
goes out. The hub log names the Slack thread of each write, and the T3 thread
when Slack shows its link too. It never names the token.

A canvas write through the MCP gateway's Slack bridge gets the same value
check: `slack_create_canvas` and `slack_update_canvas` are refused when any
text in the call, a member name, or all of its texts joined, holds a value
from `~/.config/hedge/secrets/slack/`, such as the pairing's user token,
router credential or private signing key. No value enters the gateway's
container. The hub writes a digest of each value to
`~/.local/share/hedge/secret-digests/slack.json`: its length, a salted
SHA-256 digest, and a 20-bit rolling fingerprint that picks which windows of
the text to hash. The salt and the fingerprint's base stay the same across
writes, held in `~/.local/state/hedge/secret-digests-key.json`, which the
container never sees, so a refresh of unchanged secrets writes the same
entries and a reader of many refreshes learns nothing new. The hub writes
the file at each install of the gateway and after each write of a Slack secret through the Slack pack, such as a pairing
or a credential renewal. A Slack secret write first removes the file, so a
write that fails before its digests are written leaves canvas writes
refused until the next refresh. One lock covers each secret write and each
refresh, so an install never replaces the digests of a newer secret with
older ones. When the gateway has Hedge's Slack bridge
registered and turned on, its container reads that folder through a
read-only mount. Registering the bridge restarts the gateway with the mount,
and install drops the mount once the bridge is gone or turned off. Install
refuses the folder when it is a link. The bridge decodes each text as the
reply path does and compares each window of a value's length with the
digests. When the bridge cannot read the digests, or the container lacks the
mount, it refuses the canvas write; reads and drafts still go through. A
value split by spaces or across several calls passes the check. A Slack
secret written another way, such as by hand, gets its digest at the next
install.

The reply shows in full, without "Show more". Write it in Markdown. Slack
shows a heading as bold text, a line that starts with `- ` or `* ` as a
bullet, `**bold**` as bold and `~~struck~~` as struck text. A fenced code
block and an inline code span show as written. A Markdown link
`[label](url)`, a Slack link `<url|label>` and a bare `https://` URL become
links when the URL goes to `app.t3.codes`, `github.com`, or a host the router
allows in `HEDGE_ROUTER_ALLOWED_LINK_HOSTS`, for at most 50 links in a reply.
Every other link shows as plain text. The prompt and the skill ask the thread
to write each pull request, issue, and other link as a Markdown link, such as
`[#1234](https://github.com/org/repo/pull/1234)`, never as a bare `#1234` or
in backticks. A mention of a person by Slack member ID, such as
`<@U0123456789>`, notifies that person, for at most 5 people in each reply.
The thread finds the ID in `slack_read_thread`, in lines such as
`From: Name (U...)`, or with `slack_search_users`. The router posts with
`link_names: false` and `parse: "none"`, so a plain name or `@Name` notifies
no one, and a mention with a label, such as `<@U0123456789|Name>`, shows as
plain text. Every other Slack syntax, such as `<!here>`, `<!channel>`, a group
handle, or a channel, shows as plain text. Below the reply,
the line "Sent from <you>'s Hedge" mentions you, links the T3 thread, and
links "Hedge" to the Hedge site so others can get started. Only the trigger adds the thread's link, never the reply.
The trigger adds it once T3 answers the start, so a reply sent before that
has no link. The link uses the thread's first title until T3 gives the thread
its own; the trigger waits up to 60 seconds for that title. A title that
looks like it holds a secret or a reply token shows as "Open thread", and a
link whose URL does is left out. The link drops invisible format
characters from the title, such as a right-to-left override, and keeps
joiners. A thread whose link is not on
`app.t3.codes` gets no link. The reply posts in each case.

Hedge tries each post once. A line that starts with `Posted the reply in the
Slack thread` confirms the post, and a line that starts with `Hedge did not
post the reply` means Slack got nothing. After any other answer, such as
`outcome unknown` or an SSH error from a node, Slack may show the reply: read
the thread before you post again. When the router names the reply's Slack
timestamp, the answer ends with it, as in `(ts 1700000000.123456)`. A router of
the release before names none.

The router takes 50 replies and first status posts per mark. Past that, the
answer is `the router allows at most 50 posts per Slack mark`. A follow-up
gives a new mark with its own count.

### Edit a reply

A T3 thread can change a reply or the live status message that Hedge posted
for you in the Slack thread, instead of posting another message. It sends the
new text on standard input, with the ts that `hedge slack-reply` printed:

```sh
hedge slack-reply edit <message_ts> --token-file ~/.local/state/hedge/reply-tokens/<from the prompt>.txt < slack-reply-<from the prompt>.md
```

The token or the ts may come first. The command and the trigger check the new
text as they check a status message (rejecting secrets, tokens, and C0 or C1
control characters), and also check that the ts has the form of a Slack
timestamp, such as `1700000000.123456`. The edit needs a live 25-hour token,
and the router edits only a reply or still-live status message that your Hedge
posted in that Slack thread in the last 32 days. It answers `that message was
not posted by Hedge in this thread (or is older than 32 days)` for any other
message, `the message is gone from Slack` when someone deleted it, and `that
status message is no longer live, so the router does not edit it` for a status
message that is no longer live. The edit keeps the line "Sent from <you>'s
Hedge" linked to the editing T3 thread, and a status message keeps its **Mute**
button. An edit of a status message counts toward its 120 edits, at most one
every 5 seconds. Other edits count toward 120 reply edits per mark. When Slack
limits reply edits, the answer is `Slack rate-limited edits; wait before
retrying`; for a status message, it is `Slack rate-limited status edits; wait
before retrying`.

`slack.verbosity` does not limit edits, as a T3 thread can only edit what it
was allowed to post. Visible replies must be on, and Mute stops edits as it
stops posts. A line that starts with `Edited the reply in the Slack thread`
confirms the edit, and a line that starts with `Hedge did not edit the reply`
means Slack changed nothing. When the outcome is unknown, read the thread
before you edit again.

### Post a reply to the channel

By default, every reply stays in the Slack thread. When visible replies are on
and the router takes channel posts, the private `Started` reply also has an
**Allow channel posts** button (threads started from a Slack message shortcut
show neither **Mute** nor **Allow channel posts**). Only you can use it. After you choose it, a T3
thread may also post a reply to the channel:

```sh
hedge slack-reply --broadcast --token-file ~/.local/state/hedge/reply-tokens/<from the prompt>.txt < slack-reply-<from the prompt>.md
```

`--broadcast` may come before or after `--token-file`. The answer is `Posted the
reply in the Slack thread and channel.` Without your choice, the router
answers `channel posts are not allowed for this thread` and posts nothing.
The button then turns into **Stop channel posts**, which turns them off
again. While channel posts are off, the router also refuses to edit a reply
that went to the channel, with `channel posts are not allowed for this
thread, so this channel-shared reply cannot be edited`. The prompt and the
skill tell the thread to use `--broadcast` only when you allowed channel posts
and asked for a copy in the channel.

To send one reply to the channel yourself, choose **Send reply to channel** from
the `...` menu on that reply (or use the **Send reply to channel** message
shortcut in Slack). Slack then shows that same reply in the channel too, and
Hedge posts no copy. It needs no **Allow channel posts** choice, since you send
your own reply. After that, an edit of the reply needs **Allow channel posts**,
as for any reply that went to the channel.

To remove a message your Hedge posted, choose **Remove message** from the `...`
menu on it. The menu has it on every visible reply, status message, and post of
an **Allow Hedge to post here** grant. A muted status message shows **Unmute**
in place of its menu, and gets **Remove message** back once you unmute. Only you
can remove your Hedge's messages, for 32 days after Hedge posted them, and a
status message also while Hedge still updates it. Slack
deletes the message, and Hedge does not post it again: when a later edit of that
reply reaches Slack, it is refused with `the message is gone from Slack`, and a
later status update with `the status message is gone from Slack, so the router does not post
it again`. A message posted before this release gets **Remove message** only
when the T3 thread edits it.

A follow-up in the same Slack thread gives the T3 thread a new token, and its
prompt says to use it. When the router refuses a write as `denied` or
`rate_limited` and the trigger holds a newer token for the same Slack thread,
the answer adds `a newer reply token exists for this thread; use the token
from the latest Slack follow-up prompt`. It never names the newer token. A
refusal that a newer token cannot fix gets no such hint: a muted thread,
channel posts that are not allowed, a message that Hedge did not post or that
is gone, a status message that is no longer live or hit its edit cap or
cooldown, a limit by Slack, and the router's limits per person, per hub, and
across the router.

## Let a thread post in another place

To let an open T3 Code thread post in another Slack thread, or in a channel
and its threads, open the **More actions** menu (`...`) of a message there
and choose **Allow Hedge to post here**. Pick an open thread, choose where
Hedge may post, and choose **Allow for 25h**:

- **This Slack thread**: the thread may reply in the Slack thread of that
  message.
- **This channel and its threads**: the thread may post new messages at the
  top level of the channel and reply in any thread (new or old) in that
  channel with `--thread-ts <thread_ts>`. (An older hub without thread
  selection sees **Top-level posts in this channel** instead.)

Slack attaches a message shortcut to a message, so a channel with no
messages needs one starter message first. Direct messages are not supported.

### Before you start

- `slack.shortcuts` must be on for the hub, as for **Send to Hedge thread**.
  Turning `slack.shortcuts` off stops existing grants right away.
- Visible replies must be on in the Home tab of the Hedge app, and the
  router's operator must allow them.
- For **This Slack thread**, the thread must not be muted. If it is muted,
  the router refuses the grant until you unmute the thread, or until you
  choose **This channel and its threads**. Muting a thread later stops thread
  replies to that thread under both thread grants and channel grants, but
  does not stop top-level posts in the channel. Grant replies carry no
  per-thread **Mute** button, so for a thread that has only grant replies,
  revoke the grant instead.
- Only threads on the hub or on a Hedge node show in the list. A thread on
  a T3 linked environment cannot get a token, so the hub refuses it.

### What the thread gets

The picked thread gets a prompt with a token for this destination alone, a
token file named for it, the Slack link, and the time the access ends. Hedge
sends no text of the message you clicked and no content of the Slack thread.

The prompt says that this is an additional destination: the token does not
replace the reply tokens that the thread already has. It also says to stay
quiet by default, and to post only when you ask for it or approve a post.
Everyone in the channel sees what the thread posts.

The token takes only two commands: `hedge slack-reply` without `--broadcast`
(adding `--thread-ts <thread_ts>` on a channel-and-threads grant to reply in
a new or old thread instead of posting top-level),
and `hedge slack-reply edit` for an ordinary message that the same T3 thread
posted under a grant in that destination in the last 32 days. Grants are
independent and additive: granting **This Slack thread** later does not
narrow or replace an active **This channel and its threads** grant for the
same channel. A channel-and-threads grant can edit both top-level posts and
thread replies that the same T3 thread posted under a grant in that channel
within the last 32 days; a thread-only grant edits only that thread's
replies; and a channel grant created before this update stays top-level-only
until it expires. Only the
per-mark post and edit counts start fresh. Edits of Hedge's own replies from
reaction or mention marks, of messages posted by other T3 threads, and of
messages outside the grant's scope are refused. You can show a
reply that the thread posted in a Slack thread under a grant in the channel
too, with the **Send reply to channel** shortcut. A grant has no
**Allow channel posts** choice, so the thread can no longer edit that reply
after that. Reactions, status messages, and unmute are refused. A top-level
post prints the same `Posted the reply in the Slack thread` line as a reply.

### How long it lasts

The access ends 25 hours after you choose **Allow for 25h**. To end it
sooner, choose **Revoke access**. The router then refuses the next write with
`access revoked by owner`. You can also turn off visible replies in the Home
tab of the Hedge app, which stops every visible write at once, or pair the
hub again, which ends every earlier grant.

### What to know

- The hub confirms the grant with a message that only you see, with a
  **Revoke access** button. The router also sends you a direct message with
  the same button. When the bot is not in the channel yet, the confirmation
  comes by direct message, and the thread can post only after you invite
  Hedge to the channel. When the router is disconnected, does not offer
  additional destinations yet, or is temporarily rate-limited while sending
  the confirmation, the hub keeps it pending and retries once the router
  answers (without sending the grant a second time), until it finishes or
  expires. Both messages are still best effort. When Slack does not show
  them, turn off visible replies to stop the writes.
- When the hub is away, the router keeps the grant in memory for up to 10
  minutes, and a router restart loses it. When the hub cannot confirm that
  the thread got the prompt, the confirmation says so and still shows
  **Revoke access**.
- The router refuses channels that Slack marks as external shared. This
  check is best effort: the router reads only the flag in Slack's payload.

## Show progress in Slack

`slack.verbosity` sets how much work Hedge shows in Slack when you mention
the app. Reactions stay silent at every level, including follow-ups in a
thread where you mentioned Hedge earlier. This setting guides the agent. It is not a
security gate: visible replies in the Home tab of the shared app, and
`HEDGE_ROUTER_ALLOW_VISIBLE_REPLIES` on the router, still decide whether
a T3 thread can post, react or write a status at all.

```sh
hedge set slack.verbosity=updates
```

- `quiet`, the default: the thread posts a reply only when you ask it to,
  as above. It adds no reactions and writes no status message.
- `updates`: the thread may also add one of 10 reactions to the marked
  message at a real step of its work, and post a short reply at a
  milestone, such as when it found the cause or opened a PR.
- `live`: keeps one status message in the Slack thread up to date at each
  meaningful step and routine milestone, and leaves agent step reactions out of
  the prompt because the status message carries progress. When the trigger
  starts a new T3 thread from a mention, it posts that status
  message itself first, as `:hourglass_flowing_sand: Working on it...`, so the
  Slack thread shows at once that work started. Each later mention gets
  its own status key so it starts a fresh status beneath that follow-up instead
  of reusing an earlier mark's status. The thread's own statuses edit that same
  message. Posting a reply with `hedge slack-reply` deletes that mark's live
  status message best-effort once Slack confirms the reply, and marks the
  status row `retired` so no later status for that mark reposts below the reply;
  pass `--keep-status` to keep the live status open on an interim reply while
  work continues.

  Each turn started by a mention ends with a new reply so Slack can notify
  followers. A later turn started in T3 needs its own request to post in Slack.
  The agent posts the full answer if you asked it to answer in Slack or
  approved the text. Otherwise it posts a short outcome starting with
  `:white_check_mark:` when done or `:warning:` when blocked. A failed or
  unconfirmed post leaves the status in place. Earlier replies stay in
  the thread. When the router does not support `statusRetire` yet, the hub
  drops `retireStatusKey` and the agent marks the status complete after
  Slack confirms the reply.

  On a follow-up mention, the agent starts its own status when it begins work.
  A capture starts no status. When the router refuses the
  first status, such as for a muted thread or a rate limit, the trigger logs
  the error code and starts the T3 thread anyway, and the prompt says that
  the thread's first status posts the message. When the router does not
  answer within 5 seconds, or answers that the outcome is unknown, the status
  may still show in Slack: the trigger logs that the outcome is unknown, and
  the prompt says that the thread's first status edits the message if it
  shows, or posts it. The log names only the error code and the outcome,
  never the router's own words. A retry of the same start never posts it
  again, also after a restart. While the hub stops during a live start, the
  trigger starts no T3 thread: the mark waits, and the trigger starts it after
  the restart. When the trigger gives up on the start after a day and T3 never
  took the launch, it verifies the pairing and owner again and edits the first
  status to say so, so the message does not stay at `Working on it...`. When T3
  may already have started the thread, the trigger leaves the status alone so
  it cannot overwrite an update from the running thread.

The reactions are `wave`, `thinking_face`, `mag`, `wrench`, `rocket`,
`tada`, `sparkles`, `bulb`, `memo` and `warning`. A thread cannot remove a
reaction, and it cannot add the shared app's own `:eyes:` or `:brain:`.

```sh
hedge slack-reply react <emoji> --token-file ~/.local/state/hedge/reply-tokens/<from the prompt>.txt
hedge slack-reply status --token-file ~/.local/state/hedge/reply-tokens/<from the prompt>.txt < slack-status-<from the prompt>.md
```

On a node of `slack.nodes`, these commands run on the hub over SSH, as
`hedge slack-reply` does. The status goes on standard input only: the command refuses status text in
an argument, so it never shows in a process list. The command and the
trigger check a status as they check a reply, and also refuse C1 control
characters; a tab and a line break stay. The first status posts the
message, and each later one edits it, at most once every 5 seconds and 120
times in all. A token from a Hedge before status messages writes no status.
When the command says the outcome is unknown, Slack may already show the
status: read the Slack thread before you send it again.

The trigger enforces the setting at its reply socket, not only in the
prompt: at `quiet` it refuses reactions and status messages, and at
`updates` it refuses status messages. The prompt offers only what the
setting allows and the router takes. A router of the release before takes
neither, so the trigger refuses both and sends the router nothing. A value
that is not `quiet`, `updates` or `live` counts as `quiet`, and the trigger
logs that. The trigger reads the setting when it starts.

## Mute Hedge in a Slack thread

When visible replies are on and the router takes thread mute, the private
`Started` reply that only you see has a **Mute** button, and each visible live
status message or threaded reply (outside **Allow Hedge to post here** grants)
carries a `...` overflow menu with **Mute in this thread** (and **Send reply to
channel** on replies not yet shared to the channel), next to **Remove message**.
Only you can use it. Mute
stops every post, reaction, and status that a T3 thread sends to that Slack
thread, and the router answers the thread with `muted by owner`. The prompt and
the skill tell the thread to stop posting in Slack then, until you tell it to
unmute.

To turn the posts back on from Slack, click **Unmute**. A muted status message
shows the button in place of its `...` menu, and so does the private note that
confirms a mute. Only you can use it, also after your mark's 25 hours. The
status message gets its line and its `...` menu back. The T3 thread does not
learn of the click: mention Hedge in the original Slack thread, not in a
direct message, to have it post again. When the private note is
gone, choose **Mute in this thread** again from the `...` menu of a Hedge reply
in the thread: the router answers with a new note that has the button. A
status message muted by a router of the release before has no button.

You can also tell the T3 thread to unmute. It runs:

```sh
hedge slack-reply unmute --token-file ~/.local/state/hedge/reply-tokens/<from the prompt>.txt [--key <key>]
```

The command makes a new unmute key when `--key` is left out. When the outcome
is unknown, it prints `Retry with --key <key>`, so a retry with that key
unmutes only once. The key is 32 lowercase hexadecimal characters, so a reply
token, which has 64, never passes as a key. The command and the hub also
refuse a key that is part of the request's own reply token. The hub sends the
router only the first 32 characters of the key's SHA-256, so the router never
stores part of a token. A retry with `--key` across a hub update from an
earlier Hedge, which sent the key itself, counts as a new unmute. No log names the key or the token. Unmute works at every `slack.verbosity`. A token ends 25 hours after
your mark: after that, mention Hedge in the Slack thread first, so the T3
thread gets a new token to unmute with.

On a node of `slack.nodes`, the node makes the key before it calls the hub
over SSH, and sends it with `--key`. When SSH fails and the hub said nothing
about the outcome, such as when SSH exits 255, the node prints the key to
retry with, and never the token.

Mute stops the thread's posts at once, but it is not a hard stop. While the
thread holds a live reply token, `hedge slack-reply unmute` can clear the
mute, so you can tell the thread to unmute from T3 without a post in Slack.
The prompt and the skill tell the thread to unmute only when you ask it to.
For a stop that no running thread and no reply token can undo, turn visible
replies off in the Home tab of the shared app, or pair the hub again.

The hub asks the router for thread mute, reply edits, and channel posts when
it connects. A router of the release before does not take them: the `Started`
reply then has no **Mute** or **Allow channel posts** button (threads started
from a Slack message shortcut leave both buttons off on every router), `hedge
slack-reply unmute` answers `the router does not support unmuting threads
yet`, `hedge slack-reply edit` answers `the router does not support editing
replies yet`, and `hedge slack-reply --broadcast` answers `the router does not
support channel posts yet`. Each sends the router nothing. A router that
takes one of them but not another gets only the button or the write it
takes.

## Upgrade from the old per-user app

An engine before this one made each person a Slack app of their own. This
engine uses only the shared app, so pair the hub as above. When the old app's
secret is still on the hub, the trigger says so each time it starts: uninstall
your old app in Slack to revoke its token, then delete
`~/.config/hedge/secrets/slack/app`. The trigger reads nothing from that file.
It drops the starts and saved threads that the old app left, and names them
once in its log, so you can mark them again. For a start whose answer from T3
was lost, it says that the thread may already run: look for it in T3 before
you mark the message again. The router can pass a mark again that the old
app already started or saved. The trigger keeps a note of that work, so such
a mark starts nothing. The note allows for 5 minutes of clock difference
between Slack and the hub. So when you mark a lost start or a saved thread
again, wait 5 minutes after the upgrade, or up to about 10 minutes when the
hub's clock runs ahead of Slack's. A mark that you make after that still
counts.

When the trigger's saved state is not a JSON object, the trigger keeps a
private copy as `slack-trigger.json.unreadable`, logs that, and starts with an
empty state. It reads neither file through a link.
