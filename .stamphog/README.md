# StampHog

A Hedge update can put code on every machine that runs it. A hook can
change which actions an agent can take.

[The policy](policy.yml) adds two rules to StampHog's defaults.

- `hedge_delivery` requires a person to review `get.sh`, `src/update.ts`,
  `packs/base/commands/agent-update.ts`, `packs/base/lib/node.release`,
  release scripts and actions, the guards and security packs, and every
  pack's `hooks/` directory. It also covers every `pack.json` and `.rules`
  file. A pack manifest chooses which rules to install, so a person needs
  to review both the manifest and the rules it selects.
- `ownership_files` requires a person to review any `owners.yaml`, including
  a new file in a subdirectory. The root file disables aliases so that
  a `product.yaml` cannot change ownership.

Helpers outside these paths still follow StampHog's defaults. The defaults
already require a person to review workflows and changes to this directory.

StampHog reads the policy from `main`. The root [owners.yaml](../owners.yaml)
gives StampHog ownership context. It does not request reviews.
