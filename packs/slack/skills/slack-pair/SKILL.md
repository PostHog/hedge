---
name: slack-pair
description: Pair the person's hub with the shared Hedge Slack app for them. Use when the person asks to pair, connect, or set up the shared Slack app, or when Hedge says to pair the hub again.
---

# Pair with the shared Slack app

The person runs no command. You run the pairing on the hub. They sign in to
Slack and paste the six words that Slack's page shows into a secret card.
The words tie their sign-in to this hub, so they never go into a command
line, a log, or the chat.

## 1. Start the pairing

Run it on the hub: `hedge hub status` names this machine and the hub. On
another machine, run each command below on the hub with `ssh <hub>`.

Start it in the background, with its output in a new private folder. The
command prints the folder: write it in place of `<dir>` below.

```sh
dir="$(mktemp -d)"; echo "$dir"; (setsid hedge slack-trigger pair --agent > "$dir/out" 2> "$dir/err" < /dev/null & echo $! > "$dir/pid")
```

Each line of `<dir>/out` is one JSON object with a `step`. Wait for the next
line in one call of at most 60 seconds, with `<read>` the number of lines you
have read so far (0 at first):

```sh
until [ "$(wc -l < '<dir>/out')" -gt <read> ]; do sleep 1; done; tail -n +$((<read> + 1)) '<dir>/out'
```

Handle each line as the section of its `step` says. When no line comes, read
`<dir>/err`, stop the pairing as step 3 says, and tell the person what it
says.

## 2. `sign-in`: ask for the six words

The line has `signInUrl`, `expiresAt`, `hub` and `codeFile`. Open a T3
secret card with `request_secret`:

- `label`: `The six words from Slack's page`
- `reason`: `Sign in to Slack with the button. The page then shows <hub> and six words: paste them here.`
- `url`: the line's `signInUrl`
- `delivery`: `file`
- `timeoutMs`: the time left until `expiresAt`

Put neither the link nor the words in the chat.

## 3. Hand the words over

When the card gives you its file, move it into place in one rename, then
delete the card's file. Hedge reads `codeFile` and deletes it.

```sh
cat "<card file>" > "<codeFile>.part" && mv "<codeFile>.part" "<codeFile>"; rm -f "<card file>"
```

On another machine, send the file to the hub the same way:

```sh
ssh <hub> "cat > '<codeFile>.part' && mv '<codeFile>.part' '<codeFile>'" < "<card file>"; rm -f "<card file>"
```

Then wait for the next line, as step 1 says.

When the person dismisses the card, or it times out, stop the pairing with
`kill -TERM -- "-$(cat '<dir>/pid')"`, delete the card's file, and tell
them. A stopped pairing writes a `failed` line and saves nothing.

## 4. `retry`: ask again

The words did not pair. The line has `reason`, a new `codeFile`, and
`triesLeft` when the router counted a try. Open a new card as in step 2,
with `reason` from the line, and without `url`: the person already signed
in, and the page with the words stays open. Then hand the words over as in
step 3, to the new `codeFile`.

## 5. `paired` or `failed`: report

- `paired`: tell the person that their hub is paired with Slack as `user`
  in `team`.
- `failed`: tell the person `reason` and `next` in your own words. When
  `next` is to pair again, or to wait and pair again, ask them whether to
  start again.

Then remove the folder with `rm -rf '<dir>'`.
