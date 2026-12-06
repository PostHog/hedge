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
another machine, run each command below on the hub with `ssh -T <hub>`.

Start it in the background, in its own process group, with its output in a
new private folder. The command prints the folder: write it in place of
`<dir>` below. When it says that `hedge` is not found, as over `ssh`, use
`~/.local/bin/hedge` in its place.

```sh
dir="$(mktemp -d)"; echo "$dir"; bash -c 'set -m; hedge slack-trigger pair --agent > "$1/out" 2> "$1/err" < /dev/null & echo $! > "$1/pid"' _ "$dir"
```

Each line of `<dir>/out` is one JSON object with a `step`. Wait for the next
line, with `<read>` the number of lines you have read so far (0 at first).
The wait ends after 60 seconds, or when the pairing has stopped:

```sh
sh -c 'i=0; until [ "$(wc -l < "$1/out")" -gt "$2" ] || ! kill -0 "$(cat "$1/pid")" 2>/dev/null || [ "$i" -ge 60 ]; do sleep 1; i=$((i + 1)); done; tail -n +$(($2 + 1)) "$1/out"' _ '<dir>' <read>
```

Handle each new line as the section of its `step` says. When no line came
and the pairing still runs, as while Hedge checks the token with Slack, wait
again. When the pairing stopped without a line, read `<dir>/err`, tell the
person what it says, and remove the folder.

To stop the pairing, run `kill -TERM "-$(cat '<dir>/pid')"`, then read
lines until it ends, and report the last one as step 5 says. A stop before
the save saves nothing and ends with `failed`. A stop during the save lets
the save finish and ends with `paired`.

## 2. `sign-in`: ask for the six words

The line has `signInUrl`, `expiresAt`, `hub` and `codeFile`. Use `codeFile`
only when it starts with `/`, its folder's name starts with `pair-`, and it
holds none of `'`, `"`, `` ` ``, `$`, `\` or a line break. Every later
`codeFile` must sit in the same folder as this first one. Otherwise stop
the pairing, and tell the person. Open a T3 secret card with
`request_secret`:

- `label`: `The six words from Slack's page`
- `reason`: `Sign in to Slack with the button. The page then shows <hub> and six words: paste them here.`
- `url`: the line's `signInUrl`
- `delivery`: `file`
- `timeoutMs`: the time left until `expiresAt`. When less than 10 seconds
  are left, open no card: stop the pairing instead.

Put neither the link nor the words in the chat.

## 3. Hand the words over

When the card gives you its file, move it into place in one rename. Delete
the card's file only after the move worked. Hedge reads `codeFile` and
deletes it.

```sh
cat "<card file>" > "<codeFile>.part" && mv "<codeFile>.part" "<codeFile>" && rm -f "<card file>"
```

On another machine, send the file to the hub the same way:

```sh
ssh -T <hub> "cat > '<codeFile>.part' && mv '<codeFile>.part' '<codeFile>'" < "<card file>" && rm -f "<card file>"
```

Then wait for the next line, as step 1 says. When the command fails, first
read any new lines the same way: the words may have arrived before the
connection broke. When a line came, act on it and delete the card's file.
When none came, run the command once more. When it fails again, delete the
card's file and stop the pairing.

When the person dismisses the card, or it times out, first read any new
lines, as step 1 says: the pairing may have ended while the card was open,
such as when the router refused the Slack account. Report a `failed` line as
step 5 says. Otherwise stop the pairing and tell the person.

## 4. `retry`: ask again

The words did not pair. The line has `reason`, a new `codeFile`, and
`triesLeft` when the router counted a try. Open a new card as in step 2,
with `reason` from the line. Give it `url` only when the line has
`signInUrl`: the person has not finished the sign-in yet. Otherwise the page
with the words stays open. Then hand the words over as in step 3, to the new
`codeFile`.

When the line has `handOver`, the words were not at fault: Hedge refused the
file it found, for the rule that `handOver` names. Hand the next words over
exactly as step 3 says.

## 5. `paired` or `failed`: report

- `paired`: tell the person that their hub is paired with Slack as `user`
  in `team`.
- `failed`: tell the person `reason` and `next` in your own words. When
  `next` is to pair again, or to wait and pair again, ask them whether to
  start again.

Then remove the folder with `rm -rf '<dir>'`.
