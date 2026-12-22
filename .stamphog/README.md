# StampHog

A Hedge update can put code on every machine that runs it. A hook can
change which actions an agent can take.

[The policy](policy.yml) adds two rules to StampHog's defaults.

- `hedge_delivery` requires a person to review `get.sh`, `src/update.ts`, `src/release.ts`,
  `packs/base/commands/agent-update.ts`, `packs/base/lib/node.release`,
  release scripts and actions, the guards and security packs, and every
  pack's `hooks/` directory. It also covers every `pack.json`, every
  `packs/*/pack.ts` and every `.rules` file. A pack manifest can run code
  or choose which rules to install.
- `ownership_files` requires a person to review any `owners.yaml`, including
  a new file in a subdirectory. The root file disables aliases so that
  a `product.yaml` cannot change ownership.

Helpers outside these paths still follow StampHog's defaults. The defaults
already require a person to review workflows and changes to this directory.

## Review routes

StampHog reads the policy from `main`. The root [owners.yaml](../owners.yaml)
gives it ownership context. It does not request reviews.

On the draft and after each push, run
`hedge pr forecast --repo PostHog/hedge --pr <number>` without `--request`.
Read the result. The command can exit successfully even when it predicts
a refusal. If the forecast is unavailable, check the paths above and
report the failure to the PR owner. Leave review requests to the owner.

- **Human review.** Report the PR link, rule and matching paths to the PR
  owner as soon as you know them. For example, `hedge_delivery` covers
  `packs/slack/pack.ts`. Let the owner request a review manually from
  someone else with write access. Do not assign reviewers or broadcast.
- **Eligible for StampHog.** A clean PostHog Review can start StampHog
  automatically. Check GitHub reviews and StampHog runs for this head.
  Wait for an active run. If the PR is ready, PostHog Review has finished
  and there is no approval or run, check whether your mode or the user
  allows you to request a stamp. Only then run
  `hedge pr stamp --repo PostHog/hedge --pr <number>` once. Add the
  `stamphog` label only if the command asks you to and it is absent.
  Fix findings before trying again. For a policy refusal, follow the
  human review route.

Once a review is pending, watch the PR. When approval arrives, verify the
independent GitHub approval on the current head, required checks, resolved
threads and Hedge gates. If authorized, squash with that SHA as the expected
head. If the head moves, check the new head again.

## Release gate

A person approves each stable release on a card in Slack.

- [release.yml](release.yml) sets who can approve and the Slack channel.
  `self_approve` lets any approver approve, also the person who started the
  release.
- The approvers are the owners of `.github/workflows/release.yml` in
  [owners.yaml](../owners.yaml).
