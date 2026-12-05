# Setup note: Slack

Read this when the person picks the Slack pack in step 6.

Their own Slack message or reaction with their trigger emoji (default
`:t3code:`, set by `slack.emoji`), or a mention of their Slack app, starts a
T3 thread. It needs their own Slack app. With the context library of the Memory pack on,
their own `:brain:` reaction (set by `slack.captureEmoji`) saves the message's
thread, its canvases, and the Wispr Flow meeting held with it to their context
library, and sends its context to the open threads that need it.
The trigger runs on the hub, so it runs while the Mac sleeps, and the Slack
app step below runs on the hub.

1. The workflow starts on with the pack. To leave it off, add
   `--workflows slack-thread=off` to the setup command.
2. Setup asks `slack.userId` as a `--set` line. Tell them where to find it:
   in Slack, open their profile, then **More**, then **Copy member ID**.
3. Setup then stops at the Slack app step, which needs the app's two
   tokens. Make the app and take the tokens in the chat, not in Terminal:

   1. Get the link that creates the app in their workspace. It is on the
      first line that this command prints:

      ```sh
      ssh coder.<hub> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; hedge slack-trigger manifest'
      ```

      Give them the link, and ask them to pick their workspace and create
      the app.
   2. Ask them to generate an app-level token with the `connections:write`
      scope, under **Basic Information**, then **App-Level Tokens**. Ask for
      it with the secret prompt, delivered as a file.
   3. Ask them to install the app under **Install App**, and to copy the
      **User OAuth Token** from the same page. Ask for it with the secret
      prompt, delivered as a file.
   4. Give both tokens to setup on its standard input, the app-level token
      first:

      ```sh
      printf '%s\n%s\n' "$(cat <app token file>)" "$(cat <user token file>)" | ssh coder.<hub> 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"; hedge slack-trigger setup'
      ```

   It checks each token with Slack, and keeps them where only they can
   read them. When a token is wrong, it says which one and why, and ends
   with code 130 without saving either. Ask for that token again, and give
   both to setup again.

   Without a secret prompt, run `hedge slack-trigger setup` in a Terminal
   window instead, as `ssh -t coder.<hub>`. It gives the link and asks for
   both tokens itself.

[Start a thread from Slack](https://github.com/PostHog/hedge/blob/main/docs/slack.md)
explains the rest.

## What this pack does for you

A teammate reports a bug in a Slack thread. You react with your trigger
emoji. While `slack-thread` is on, a T3 thread starts, with the Slack
thread as its context. It needs your own Slack app. It runs on your hub, or
on your Mac when Hedge runs only there, and it answers while that machine is
awake.
