# Hedge engine

The public Hedge engine: the `hedge` CLI, `get.sh`, and the public packs.
`GLOSSARY.md` holds the words to use.

- Use Bun. Do not use npm or Yarn.
- Keep owned code small and typed. Write no comments; let names explain the code.
- Run `bun run test` and `bun run typecheck` after every change. Keep
  `bun run test` under 5 seconds, and never wait on real time. See the
  [verification recipe](proof/README.md) for testing a change.
- After changing a `pack.json`, `src/catalog.json`, or `page/`, build the site
  and inspect each route in a browser as [the page recipe](proof/pages.md) says.
- The hedgehogs and the PostHog logo in `page/art/` are PostHog's own files.
  Never draw, change, or generate one. `page/art/README.md` names the source of
  each file.
- Tests that touch a home directory use a temporary `HOME`. Never run
  `hedge apply` or `get.sh` against a real home directory from an agent.
- A proof that needs a real home runs the real program in a throwaway
  container, such as `oven/bun` with the real T3 Code server, as #439 did. A
  temporary `HOME` makes the T3 adapter skip its writes. Accept no gap before
  you try the container, and name that run in the gap.
- Before you write a reader of another program's answer, run the call once and
  keep the raw answer, with private values replaced, as the test fixture. Ask a
  program for its state through its API, not its files. A check whose first
  test cannot fail checks nothing.
- This repo will be public. Never commit private hostnames, Slack IDs, private
  repo names, email addresses, internal numbers, customer data, or secrets.
  The `privacy` CI job enforces this with gitleaks and a deny-list that lives
  outside this repo.
- Write documentation in simplified technical English.

## Pull requests to main

- Check the [review route](.stamphog/README.md) on the draft and after each
  push. If a person must review, tell the PR owner why and which paths
  matched. Leave the review request to them.
- A clean PostHog Review alone does not count as approval. When authorized
  to merge, use squash and pin the merge to the approved head SHA. Never
  bypass the review requirement or ask the owner to do so.
