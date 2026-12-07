# Starter pack source

A minimal Hedge pack source to copy. It holds one `content-only` pack,
`starter`, with short agent instructions, one skill, one workflow, and one
setting. It runs no code on your machines.

```
packs/starter/pack.json                        the pack's manifest
packs/starter/AGENTS.md                        instructions agents read
packs/starter/skills/standup-notes/SKILL.md    a skill
```

## Make it yours

1. Copy this folder into a new Git repository, such as
   `your-org/your-pack`.
2. Rename `packs/starter/` and the `name` in `pack.json` to your pack name,
   in lowercase words joined by dashes. Start each setting key with that
   name and a dot.
3. Edit the instructions, the skill, and the summary.
4. Check it with the engine, from a Hedge checkout or an installed `hedge`:

   ```sh
   hedge source validate path/to/your-pack
   ```

   It prints the capability, `content-only` or `executable`, and the
   capability card. It exits 1 and prints the reasons when the source gate
   would refuse the source.

5. Commit and push. Note the full commit SHA:

   ```sh
   git rev-parse HEAD
   ```

The full contract is in the
[pack author guide](https://github.com/PostHog/hedge/blob/main/docs/packs.md)
and the
[JSON Schema](https://raw.githubusercontent.com/PostHog/hedge/main/docs/pack.schema.json).
Do not add a `$schema` field to `pack.json`: the source gate refuses every
field it does not allow. Point your editor at the schema instead.

## Add it to Hedge

In a T3 Code thread, ask your agent:

```
/hedge add pack your-org/your-pack --ref <full commit SHA>
```

Hedge fetches that commit without running it, audits it, and asks you on a
question card before it loads anything.

## Share it

Link people to the add page with your repository and commit:

```
https://posthog.github.io/hedge/extend/?repo=your-org/your-pack&ref=<full commit SHA>
```

The link only fills in the prompt. Hedge's source gate still audits the
source and asks each person before it loads anything.
