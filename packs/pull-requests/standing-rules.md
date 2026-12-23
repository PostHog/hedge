# Standing rules and decisions

## Decision ledger

With the `hedge` CLI, every decision about a pull request's proof and process goes to the decision ledger: `hedge decision record`. Run `hedge decision list --pr <owner/repo#n>` before you ask me.

- For a proof gap, record it with `hedge proof gap --kind <kind> --reason <why>` first: it prints the question to ask. A judge gap counts only answers I give after it is recorded.
- Ask me with your question tool, and name each pull request and each gap kind in the question. After I answer, record it with `hedge decision record --mark 👤 --class <class> --pr <owner/repo#n>`, or `--mark 👍` when I chose your recommended option. One answer records one decision, and it covers each pull request its question names.
- To accept a proof gap, my choice starts with "Accept", or it is "Yes" to a question that starts with "Accept the <kind> gap?". When I keep a gap owed, record it with `--keep-owed`. It outranks any decision of yours, and you cannot void it: only my acceptance lifts it.
- Decide alone where `hedge decision record --mark 🤖` records it, with your question, answer, rejected option, and reason. It refuses in mode supervised, and on a pull request whose merge-risk callout has no Tier line: grade it with `merge-risk` first. I read your decisions under Decisions in `hedge decision report`.
- `hedge proof gate` prints each 🤖 decision that lapsed on a kind that is still open, and why. Ask me then, or decide again once the reason is gone.
- `hedge decision void <id> --reason <why>` ends a decision whose condition no longer holds.
- When I reverse a decision, record my words from the T3 app with `hedge decision reverse <id> --words '<date> "<my words>"' --thread <id>`, then decide or ask again. A GitHub comment never counts: agents post there as me.
- When you start a side fix alone, record it as a `scope` decision with `--link <the side fix's thread>`.
- When the lane ends, record your last decisions, then run `hedge proof gate` (`--landed` on a merged pull request) and `hedge proof receipt` on each pull request. A decision recorded after the gate sends you back to the gate. Send the output of `hedge decision report --pr <owner/repo#n>...` as your final message, except in mode full, whose skill describes a shorter one. Keep that report private. The receipt is the part to share on the pull request.

## GitHub pull request artifacts

When the repository uses GitHub's Pull Request Artifacts preview, run `hedge proof receipt --github` after the first gate. Use `--walkthrough` instead where following a path through the code helps the reviewer, and `--body-only` to stop uploading. The choice stays with the pull request. Keep the proof rows in the body for reviewers without the preview.

- Before the first use, upgrade every machine that writes receipts, and run one writer at a time: an older client ignores the choice and can still send the full receipt to the pack's publisher.
- The walkthrough reads the title, Problem and Changes from the description. Under a Flow heading, write one bullet per path, such as `- Retry → Find the receipt → Return the first result`, with links to the lines at the full head commit. Use only material suitable for everyone who can read the pull request.
- Run `hedge proof receipt` again after each gate, from the same proof store, checkout and GitHub account. After the merge, and again when you save the post-deploy watch, run `hedge proof gate --landed` first. A merge alone says nothing about the rollout.
- If GitHub refuses an upload, check the files in the proof store's display directory and retry. Never use an artifact as input to the gate.

## Standing rules

A standing rule is a rule I write in the About me part of my profile that decides for me until a date, for example "Accept prod-shape gaps on docs-only pull requests until 2026-11-30."

- Each rule names its date and its proof kinds from `PROOF.md` of `qa-swarm`. Review rounds, judge gaps, and post-deploy-watch gaps take no standing rule: decide them in the decision ledger.
- Record each rule once per machine with the command my rule holds: `hedge proof standing --kind <kinds> --until <date> --rule "<the rule, word for word>"`. A rule that names repositories covers only their pull requests, with `--repositories <owner/name,owner/name>` between `--until` and `--rule`.
- A rule lapses on its date, or when I remove it. A gap I keep owed takes no standing rule. Without a rule or a decision that covers a gap, ask me.
