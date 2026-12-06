---
name: coder-devbox
description: Add, check, or fix a Coder devbox in Hedge, the hub or a node made from a Coder template. Use for a new node, a devbox that does not start, a disk or region change, a devbox that lacks your Hedge profile, or a devbox whose Coder token expired.
---

# Coder devbox

A Coder devbox is a Coder workspace. In Hedge, the hub and each node can be
one. Two notes on each box say how to make them. Read both before you change
a devbox:

- The engine's setup: `~/.local/share/hedge/engine/SETUP.md`. Step 5 makes
  the hub and the nodes, and step 9 adds the nodes.
- The Coder note: `~/.local/share/hedge/engine/packs/coder/SETUP.md`. A
  team pack that requires the Coder pack can add its own note, with its own
  template and parameters. Where the two differ, follow the team pack's
  note.

1. **Add a node.** Do as step 9 says under "To add a node later". Create
   the workspace as step 5 says. When the template has a secret parameter,
   the person creates the workspace in the Coder web app with the values
   you give them, and you never ask for the secret. Then run
   `hedge machine add coder.<node>` on the hub, in a terminal.
2. **Disk and region.** A parameter that the template does not let change,
   such as the disk size or the region, is fixed when the devbox is made.
   To change one, make a new devbox, and replace the old one as "Clean up
   what you replace" in step 9 says.
3. **Dotfiles.** The template's dotfiles parameter must be the person's
   profile repo, so a new devbox applies the profile at its first start.
   When it points elsewhere, ask before you change it, as step 5 says.
4. **Coder token.** Each night, while the `devbox-tokens` workflow is on,
   the hub checks each devbox's Coder token, and gives it a fresh one when
   it is missing, Coder no longer knows it, or it expires within a week.
   When a devbox cannot reach Coder, run `hedge box session` on the hub.
   When it prints `setting hub.coderUrl is not declared by an enabled
   pack`, run `hedge packs` on the hub, and report to the person what it
   says about the Coder pack, the team pack that keeps it, `devbox-tokens`,
   and Boxes. Turn a pack or a workflow on only when the person says so:
   `devbox-tokens` gives Coder tokens to every Coder devbox. When the Coder
   pack and `devbox-tokens` or Boxes are on, the Coder address has no
   answer: set it as step 2 of the Coder pack's SETUP.md says. When `hedge
   box session` does not say how long the hub's session lasts, report what
   it prints to the person, and point them to step 3 of the Coder pack's
   SETUP.md. When the hub's session is fine, run
   `curl -fsS --max-time 10 <coder address>/api/v2/buildinfo` on the
   devbox. When it fails, the devbox's network or Coder is at fault, not
   its token: report the error to the person, and give no token. When it
   works, run `hedge box grants` on the hub. Like the nightly job, it
   gives a fresh token only to each `coder.` devbox of the hub whose token
   is missing, rejected by Coder, or expires within a week. `hedge doctor`
   checks only the hub's session.
5. **Check.** The devbox is done when `coder list` shows it running, and
   `hedge doctor` on it ends with `Everything matches your profile.`, or
   with only `To do:` lines that wait for the person. Report each failed
   check with the command that failed and its output.

A stopped devbox keeps its disk. Never delete a devbox unless the person
asked for it to go. Then remove it as "Clean up what you replace" in step 9
of the engine's `SETUP.md` says. The hub goes only by the steps for an old
hub there, after a new hub has its name.
