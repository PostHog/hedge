# Standing rules and decisions

## Decision ledger

With the `hedge` CLI, every decision about a pull request's proof and process goes to the decision ledger: `hedge decision record`. Run `hedge decision list --pr <owner/repo#n>` before you ask me.

- For a proof gap, record it with `hedge proof gap --kind <kind> --reason <why>` first: it prints the question to ask. A judge gap counts only answers I give after it is recorded.
- Ask me with your question tool, and name each pull request and each gap kind in the question. After I answer, record it with `hedge decision record --mark 👤 --class <class> --pr <owner/repo#n>`, or `--mark 👍` when I chose your recommended option. One answer records one decision, and it covers each pull request its question names.
- To accept a proof gap, my choice starts with "Accept", or it is "Yes" to a question that starts with "Accept the <kind> (<record>) gap?". My acceptance covers only the gap records its question names: a gap recorded again needs my new answer. When I keep a gap owed, record it with `--keep-owed`. It outranks any decision of yours, and you cannot void it: only my acceptance lifts it.
- Decide alone where `hedge decision record --mark 🤖` records it, with your question, answer, rejected option, and reason. It refuses in mode supervised, and on a pull request whose merge-risk callout has no Tier line: grade it with `merge-risk` first. I read your decisions under Decisions in `hedge decision report`.
- `hedge proof gate` prints each 🤖 decision that lapsed on a kind that is still open, and why. Ask me then, or decide again once the reason is gone.
- `hedge decision void <id> --reason <why>` ends a decision whose condition no longer holds. It refuses my keep-owed.
- When I reverse a decision, record my words with `hedge decision reverse <id> --words '<date> "<my words>"' --thread <id>`: only my words in the T3 app count, never a GitHub comment. Quote the date I wrote them; when I wrote the same words twice that day, add `--message <id>`. Only my words after the decision reverse it, and one answer reverses one decision. Then decide or ask again. It refuses my keep-owed and a voided decision.
- When you start a side fix alone, record it as a `scope` decision with `--link <the side fix's thread>`.
- When the lane ends, record your last decisions, then run `hedge proof gate` on each pull request (`--landed` on a merged one), run `hedge proof receipt` on each pull request after its gate, and send the output of `hedge decision report --pr <owner/repo#n>...` as your final message, except in mode full, whose skill describes a shorter one. Post it once on the lane's ticket or its bottom pull request. The report prints only what the gate saved; a decision recorded after the gate sends you back to the gate. Its end table and the receipt's show the same review rounds, production lines and skipped proofs.

## GitHub pull request artifacts

Upgrade every receipt writer before using the new formats. Older clients ignore these choices and can still send the full receipt to the configured pack publisher. Finish any running publication before switching formats. Use one writer at a time.

When the repository uses GitHub's Pull Request Artifacts preview, run `hedge proof receipt --github` after the first gate. Use `--walkthrough` for changes where following a path through the code helps the reviewer. Both publish the Proof ledger on the pull request without a separate host. Keep the proof rows in the body for reviewers without the preview.

The walkthrough reads the title, Problem and Changes from the description. Under a Flow heading, write one bullet per path, such as `- Retry → Find the receipt → Return the first result`. Link the lines to read on GitHub with the full head commit in the URL. Use only material suitable for everyone who can read the pull request.

Run `hedge proof receipt` again after each gate. Use the same proof store, PR checkout and GitHub account. After merge, run `hedge proof gate --landed` and refresh the receipt. Repeat both when you save the post-deploy watch. A merge alone says nothing about the rollout. If GitHub refuses an upload, check the files in the proof store's display directory and retry the receipt. Never use an artifact as input to the gate.

Use `hedge proof receipt --body-only` to keep the guarded summary current without uploading anything. This choice stays with the PR until you select `--github` or `--walkthrough` again.

## Standing rules

A standing rule is a rule I write in the About me part of my profile that decides for me until a date, for example "Accept prod-shape gaps on docs-only pull requests until 2026-11-30."

- Each rule names its date and its proof kinds from `PROOF.md` of `qa-swarm`. Review rounds, judge gaps, and post-deploy-watch gaps take no standing rule: decide them in the decision ledger.
- With the `hedge` CLI, record each rule once per machine: `hedge proof standing --kind <kinds> --until <date> --rule "<the rule, word for word>"`.
- A rule that names repositories covers only their pull requests. Its command then holds `--repositories <owner/name,owner/name>` between `--until` and `--rule`, and the judge reads the rule as the condition of each gap it accepts.
- A rule lapses on its date, or when I remove it. A gap I keep owed takes no standing rule.
- Without a rule or a decision that covers it, ask me.
