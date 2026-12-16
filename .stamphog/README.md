# StampHog

A Hedge update can put code on every machine that runs it. A change to a
hook can also change which actions an agent can take.

[The policy](policy.yml) adds two rules to StampHog's defaults.

- `hedge_delivery` requires a person to review installers, releases, engine
  updates, pack manifests, hooks, guards and the code that runs them.
- `ownership_files` requires a person to review any `owners.yaml`, including
  a new file in a subdirectory.

StampHog reads the policy from `main`. Its defaults already require a person
to review workflows and changes to this directory. The root [owners.yaml](../owners.yaml)
gives StampHog ownership context. It does not request reviews.
