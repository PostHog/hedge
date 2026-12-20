# Setup note: Slack

Read this when the person picks the Slack pack in step 6.

Their own reaction with their trigger emoji (default `:t3code:`, set by
`slack.emoji`), or their own message that mentions the shared Hedge Slack
app, starts a T3 thread. The shared app passes their marks to their hub
through a router. With the context library of the Memory pack on, their own
`:brain:` reaction (set by `slack.captureEmoji`) saves the message's thread
and the Wispr Flow meeting held with it to their context library, and sends
its context to the open threads that need it.
The **Send to Hedge thread** message shortcut sends a message and its thread
to any open T3 thread they pick. It is off by default. To turn it on, they
set `slack.shortcuts` on the hub to the exact `https://` address of their
router, the same as `slack.router`. Tell them what this trusts: the router's
operator can then read the titles of their open T3 threads and send
instructions to them, full-access threads included. When they change
`slack.router`, the shortcut stays off until they set `slack.shortcuts` again.
With the shortcut on, they can also forward a message to Hedge in a direct
message. To add **Start new thread** beside the picker, they can set
`slack.forwardStarts` to the same router address. This also lets that
router's operator start new T3 threads. Slack cannot confirm the click to
the hub. Leave it off unless they trust the router with that access.

The trigger runs on the hub, so it runs while the Mac sleeps, and the
pairing step below runs on the hub. When a Mac is alone in its profile with
no hub, the trigger runs on that Mac while it is awake; run steps 3 and 4
(and step 5, if used) directly on that Mac instead of over SSH.

1. The workflow starts on with the pack. To leave it off, add
   `--workflows slack-thread=off` to the setup command.
2. Setup asks `slack.userId` as a `--set` line. Tell them where to find it:
   in Slack, open their profile, then **More**, then **Copy member ID**.
3. Set the router's address and the shared app's Slack member ID on the hub
   (or directly on the Mac when there is no hub), with the values the router's
   operator gives:

   ```sh
   ssh coder.<hub> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; hedge set slack.router=<router address> slack.sharedBotId=<member ID>'
   ```

4. Setup then stops at the pairing step. Pair the hub (or the lone Mac) in the
   chat, not in Terminal: the `slack-pair` skill says how. The person signs in
   to Slack with the button of a secret card, copies the pairing code that
   Slack's page shows, and pastes it into that card.

   Without a secret card, run `hedge slack-trigger pair` in a Terminal
   window instead (over `ssh -t coder.<hub>` when you have a hub, or directly
   on a lone Mac). It gives the link and asks for the pairing code itself.

5. Optional: to use `:hedge:` as the trigger emoji (the default is `:t3code:`),
   check whether the workspace already has it. If not, one person downloads
   [`hedge.png`](https://posthog.github.io/hedge/assets/emoji/hedge.png)
   (128 x 128 PNG, upload steps on
   [Hedge in Slack](https://posthog.github.io/hedge/slack/#emoji)) and adds it
   once from Slack desktop's emoji picker (**Add Emoji** -> **Upload Image**,
   name it `hedge`, and click **Save**), or from the workspace name menu
   (**Tools & settings** -> **Customize workspace** -> **Emoji** -> **Add Custom
   Emoji**, upload `hedge.png`, name it `hedge`, and click **Save**). If you do
   not see the option, ask a workspace owner or admin to upload it. Then run
   `hedge set slack.emoji=hedge` on the hub (or directly on the Mac when there
   is no hub), unless the profile already sets it through a team pack.

[Start a thread from Slack](https://github.com/PostHog/hedge/blob/main/docs/slack.md)
explains the rest.

A T3 thread that Slack starts runs in mode auto at most. A repository
grant for mode full counts as mode auto there, and a Slack start never
raises a mode. You can switch to mode full on a mode card. You still approve each merge or enqueue on a T3 merge card in
the thread that merges, including a child thread. A reply in Slack never
approves a merge. This rule also applies when the merge gate is off.
Hedge follows the Slack launch ID and the parent links T3 reports.
Keep follow-up work in this thread or a child with a T3 parent link.
A separate thread without a parent link starts its own work. On another
machine the ID still requires approval. Update T3 and Hedge on the hub and all workers together. Use a T3
version that honors caller-supplied launch IDs. The listener restores saved
local starts. Each message that Slack sends to a thread, a follow-up or Send to Hedge
thread, leaves the card requirement on that thread before delivery. Start fresh for older remote threads without that record.

## What this pack does for you

A teammate reports a bug in a Slack thread. You react with your trigger
emoji. While `slack-thread` is on, a T3 thread starts, with the Slack
thread as its context. The shared Hedge Slack app passes your reaction to
your hub. It runs on your hub, which stays on, so it answers while your
Mac sleeps. Hedge runs it on a Mac only when that Mac is alone in its
profile, with no hub, and then it answers only while the Mac is awake.
