# Setup note: Coder

Read this when the person picks the Coder pack: in step 6 or step 9 of the
engine's `SETUP.md`, or when you add the pack to a hub that runs. The pack
needs a Coder deployment of their own. Follow the Coder path of the engine's
`SETUP.md` as it is: steps 1 to 11 make the hub and the nodes from a Coder
template. This note says only what the Coder pack adds.

The pack tells Hedge that the devboxes are Coder workspaces. Workflows of
other packs that need Coder turn on with it, such as Previews in the
Communication pack and Boxes in the Hub pack. A team pack can require the
Coder pack; setup then turns both on.

1. Turn it on with `--add coder`. On a machine without the Hub pack, it
   asks nothing and adds no job.
2. **Coder address.** With the Hub pack on, setup asks for
   `hub.coderUrl`: the address of their Coder deployment, such as
   `https://coder.example.com`. Use the address that `coder whoami` on the
   hub names, so Hedge on the hub calls the Coder its own sign-in is for,
   and pass it with `--set hub.coderUrl=<coder address>`. When
   `coder whoami` fails, because the hub has no Coder session or its
   session expired, take the address from `hub.coderUrl` in
   `hedge settings` on the hub, or ask the person for it. Then run
   `coder login <coder address>` there, and check that `coder whoami`
   names that address.
3. **Devbox Coder tokens.** This workflow starts on, and runs only on the
   hub. Each night the hub checks its own Coder session, and gives each
   Coder devbox a fresh Coder token when the devbox's token expires within
   a week, is missing, or Coder no longer knows it. The hub signs in to
   Coder once, in step 7. On a hub that runs already, run
   `hedge box session` on it: when it says the hub has no Coder session,
   run `coder login <coder address>` there, and run `hedge box session`
   once more. When it does not say how long the session lasts, report
   what it prints to the person. When `hedge doctor` on the hub names the
   Coder session later, do the fix it prints. To turn it off, add
   `--workflows devbox-tokens=off`.
4. **Box template.** Boxes in the Hub pack starts off. When the person
   turns it on, setup asks for `hub.boxTemplate`: the Coder template that a
   new box starts from. Use the template that step 5 used. A team pack can
   give it a default; a value in the profile wins over that default.

The engine's scripts for Coder work on any template: step 5 reads a
template's parameters with `scripts/template-parameters.sh`, and checks
each new workspace with `scripts/check-workspace.sh`. On a Coder devbox,
Git signs commits with the Coder account's Git key through
`scripts/coder-git-key.sh`.

## What this pack does for you

Your devboxes are Coder workspaces, and Hedge treats them as such. Each
night the hub gives each Coder devbox a fresh Coder token for Hedge when
its token expires within a week, is missing, or Coder no longer knows it,
so Hedge on a devbox you set up a month ago still reaches Coder. The
`coder` command on the devbox keeps its own sign-in, and a node that is
not a Coder workspace gets no token. Other packs turn on what needs Coder,
such as previews and boxes.
