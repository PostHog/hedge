# Edits, reactions and live status

Edit a reply or a live status message instead of posting a new one to fix a
mistake or update a progress reply (Slack notifies no one about an edit, so
post a new reply for a final answer or a question someone must see):

```sh
hedge slack-reply edit <message_ts> --token-file ~/.local/state/hedge/reply-tokens/<from the prompt>.txt < slack-reply-<from the prompt>.md
```

`<message_ts>` is the ts that `hedge slack-reply` printed. The edit needs a
live token from the last 25 hours and works on any reply or still-live status
message that Hedge posted for the owner in this Slack thread in the last 32
days. Hedge sets the T3 thread link under it to the editing thread, and keeps
the **Mute** button of a status message. The new text replaces the whole
message, so write all of it again. Prefer one edited progress reply to a row
of short follow-up replies.

Post a reply to the channel as well as the thread:

```sh
hedge slack-reply --broadcast --token-file ~/.local/state/hedge/reply-tokens/<from the prompt>.txt < slack-reply-<from the prompt>.md
```

Channel posts are off by default. Use `--broadcast` only when the owner chose
**Allow channel posts** on the private `Started` reply in Slack and asked for
a copy in the channel. Otherwise the router answers `channel posts are not
allowed for this thread`. To edit a reply that went to the channel, channel
posts must still be allowed. The owner can also show any Hedge reply in the
channel from the `...` menu on the reply (or the **Send reply to channel**
message shortcut in Slack), without you. Slack then shows that same reply in
the channel, with no copy.

Add a reaction to the marked message, at `updates` (leave reactions off at
`live`, where the status message carries progress):

```sh
hedge slack-reply react <emoji> --token-file ~/.local/state/hedge/reply-tokens/<from the prompt>.txt
```

The emoji is one of `wave`, `thinking_face`, `mag`, `wrench`, `rocket`,
`tada`, `sparkles`, `bulb`, `memo`, or `warning`. Hedge cannot remove a
reaction, so add each one only once it is true.

Create or edit the one live status message, at `live`:

```sh
hedge slack-reply status --token-file ~/.local/state/hedge/reply-tokens/<from the prompt>.txt < slack-status-<from the prompt>.md
```

When the prompt says that Hedge already posted the status message, each
status edits it. When the prompt says that Hedge started a status message
that may already show, the first status edits it if it shows, or posts it.
Otherwise the first status posts it. The router takes one
edit every 5 seconds and 120 edits per status message, so update it at
meaningful steps only. On a follow-up, start a fresh status with the new
token and use that token for the rest of the turn. Leave earlier replies
alone. If the prompt says the router keeps the status, mark it complete
after Slack confirms the reply.
