# Write a Hedge pack

This guide is for people who write a **pack** for other people's Hedge.
A pack adds one way of working: instructions, guides, skills, settings,
and, when it needs them, MCP servers, hooks, jobs, and steps.

You publish packs in a Git repository, a **pack source**. A person adds it
with `/hedge add pack <owner/repo>`. Before Hedge loads anything from it,
the **source gate** fetches one commit without running it, builds its
**capability card**, has an AI audit read every file, and asks the person
on a **question card**. Hedge uses the source only at the commit the person
approved.

To start, copy [`examples/starter-pack/`](../examples/starter-pack/).

## Two kinds of pack source

| Kind | Layout | How a person turns it on |
| --- | --- | --- |
| Pack repo | `packs/<name>/pack.json` and the files it names | `hedge packs --add <name>` |
| **Skills-only repo** | `skills/<name>/SKILL.md` or `skills/<group>/<name>/SKILL.md`, and no `packs/` folder | Add `<source>:<path>` to `overrides.skills` in the profile's `hedge.json`, or name the skill in another skill's `metadata.requires` |

For a skills-only repo, the source gate checks, audits, and writes only
the `skills/` folder and a top-level `SETUP.md`. It ignores every other
file, such as a README, a changelog, or a link at the top of the repo, and
the hard limits below count only the files it keeps. Git still lists and
downloads the whole commit within its transfer limits, and
`hedge source validate` still checks the whole folder. Keep every file
that a skill or the setup guide reads under `skills/`. A repo that has a
`packs/` folder is a pack repo, and the gate checks all of its files.

An approval that this version of Hedge records holds a digest of the files
it audited. Hedge loads a verified copy of that commit only when the copy
holds exactly those files. A copy of a skills-only repo that an older
version wrote can hold files outside the audit. Hedge then holds the
source on that machine and leaves the copy as it is, and
`hedge source approve` approves nothing there. Pin a newer commit to
approve the source on such a machine. Hedge also holds
the source when a fetch of the commit gives other files. An approval that
an older version recorded has no digest and loads as before. The hub must
run this version first: an older hub refuses an approval with a digest and
writes nothing.

A pack repo can hold more than one pack. Each pack lives in its own folder,
and its `name` equals the folder name. A pack name can not be one that
another source of the person already ships.

When Hedge searches a source for a skill, such as a skill that another
skill names in `metadata.requires`, it skips every `deprecated` and
`in-progress` folder. An explicit skill link, in a pack's `skills` or in
`overrides.skills`, follows the path it names.

## The pack.json contract

A third-party pack uses `pack.json`, schema 1. It runs no code when Hedge
reads it. Third-party packs can not use `pack.ts`: the source gate refuses
any `pack.ts` under `packs/`.

The machine-readable contract is
[`docs/pack.schema.json`](pack.schema.json), a JSON Schema (draft 2020-12).
Its stable address is
`https://raw.githubusercontent.com/PostHog/hedge/main/docs/pack.schema.json`.

The source gate allows these 22 fields and refuses every other field:

| Field | What it holds | Capability |
| --- | --- | --- |
| `schema` | Always `1`. | content-only |
| `name` | The pack name, lowercase words joined by dashes. `profile` is reserved. | content-only |
| `title` | The name people read. | content-only |
| `summary` | One plain sentence. Required. | content-only |
| `day` | What a day with the pack looks like. | content-only |
| `cost` | What the pack costs the person. | content-only |
| `risk` | What can go wrong when the pack is on. | content-only |
| `requires` | Other packs that must be on. | content-only |
| `instructions` | A Markdown file in the pack that agents always read, such as `AGENTS.md`. | content-only |
| `guides` | Markdown files that go into a shared guide in `~/.agents/guides/`. | content-only |
| `skills` | Skill folders in the pack, such as `skills/standup-notes`, or `<source>:<path>` for a skill of another source. | content-only |
| `settings` | Questions the pack asks the person. Each key starts with the pack name and a dot. | content-only |
| `workflows` | The ways of working the pack offers, each on or off. | content-only |
| `config` | One MCP server or one T3 provider instance per entry. | executable |
| `jobs` | Commands or T3 tasks that run on a schedule or all the time. | executable |
| `human` | Steps only a person can do, such as a sign-in, with a probe. | executable |
| `steps` | Commands that `hedge apply` runs, with a check and an undo. | executable |
| `checks` | Commands that `hedge doctor` runs. | executable |
| `files` | Files of the pack that Hedge links into the home folder. | executable |
| `codexRules` | Codex rules files. | executable |
| `t3ProjectScripts` | Scripts T3 Code runs when it makes a worktree. | executable |
| `subcommands` | The first words each command of the pack takes. | executable |

The engine's own packs also use internal fields: `models`, `handlers`,
`aliases`, `settingPrefixes`, `profileOrg`, `audience`, `onSite`, and
`served`. The source gate refuses them in a third-party pack.

The source gate also refuses a `$schema` field, because it is not in the
list. To get checks and completion in your editor, tell the editor which
schema to use instead. In VS Code, add this to `.vscode/settings.json`:

```json
{
  "json.schemas": [
    {
      "fileMatch": ["packs/*/pack.json"],
      "url": "https://raw.githubusercontent.com/PostHog/hedge/main/docs/pack.schema.json"
    }
  ]
}
```

Keep `.vscode/` out of the repository you publish: a `.json` file other
than `pack.json` makes the source `executable`.

The schema checks the shape of each field. `hedge source validate` checks
the rest:

- Rules that compare two fields: a setting key that starts with the pack
  name, a file target under the pack's own folder, a workflow id that
  exists, and every path that names a real file of the pack.
- Each MCP server URL, parsed with the URL standard. The schema accepts a
  host name whose last label starts with a letter, an IPv4 address in four
  parts, and a port from 0 to 65535. The gate also accepts some forms
  that the schema refuses, such as a Unicode host name, a dotted IPv4
  address with a trailing dot, an IPv6 address in brackets, a punycode
  (`xn--`) host name, a port with leading zeros, or another URL-standard
  host form. When you use one of these, trust `hedge source validate`, not
  your editor.

`oncePerFleet` is the older name of `oncePerHedge`. Hedge reads both the
same way. Use `oncePerHedge` in a new pack.

The schema is stricter than the engine in a few places on purpose. It
refuses these forms, which the source gate still lets through:

- An empty job `id`.
- A setting key that is only the pack name and a dot, such as `starter.`.
- The workflow need `posthog-org`. Only PostHog's own packs use it.
- A `subcommands` key that is not letters, digits, `_`, and `-`. The key
  is the `<name>` of a `commands/<name>.ts` file, such as `show_notes`.

## content-only and executable

The capability card labels each source `content-only` or `executable`.

A source is `content-only` only when both of these hold:

- Every `pack.json` uses only `schema`, `name`, `title`, `summary`, `day`,
  `cost`, `risk`, `requires`, `instructions`, `guides`, `skills`,
  `workflows`, and `settings`.
- Every file is a plain file without the executable bit, and is a
  Markdown or text file (`.md`, `.markdown`, `.txt`), an image (`.png`,
  `.gif`, `.webp`, `.jpg`, `.jpeg`), `LICENSE`, `NOTICE`, `COPYING`,
  `.gitignore`, `.gitattributes`, or a `packs/<name>/pack.json`.

Everything else is `executable`, such as a `.ts` or `.sh` file, a file
with the executable bit, or any `config`, `files`, `jobs`, `steps`, `checks`,
`human`, `codexRules`, `t3ProjectScripts`, or `subcommands` field. An
executable source can run code on every machine of the person once they
approve it. The question card says which capability the source has.

A `commands/` folder does not make a source executable on its own. A
`commands/` folder that holds only Markdown files keeps the source
`content-only`. A `commands/<name>.ts` file makes it `executable`.

## Hard limits

The source gate refuses a source that breaks any of these limits. No
question card can approve a refused source.

### Where files can go

A `files[].target` is a path under the person's home folder. It must be
under one of these folders:

- `.config/hedge/packs/<pack>/`
- `.local/share/hedge/packs/<pack>/`
- `.config/hedge/hooks/<Event>/`, such as `.config/hedge/hooks/PreToolUse/`
- `.config/hedge/mcp-gateway/upstreams/`

`<pack>` is the name of the pack that declares the file. `<Event>` is one
word that starts with a letter, then holds letters and digits. A target
can not be the folder itself. It is at most 255 characters and 16 folders
deep, counted from the home folder.

### Which provider settings a pack can write

A `config` entry sets one key:

| `provider` | Allowed key | Value |
| --- | --- | --- |
| `claude` | `mcpServers.<name>` | A Claude Code MCP server: `command`, `args`, `env`, `cwd`, and `type` `stdio`, or `type` `http` or `sse` with `url` and `headers`. |
| `codex` | `mcp_servers.<name>` | A Codex MCP server: `command`, `args`, `env`, `env_vars`, `cwd`, or `url`, `bearer_token_env_var`, `http_headers`, `env_http_headers`, and the shared `enabled`, `required`, `startup_timeout_sec`, `tool_timeout_sec`, `enabled_tools`, `disabled_tools`. |
| `t3` | `providerInstances.<id>` | A T3 provider instance: `driver`, `enabled`, and `config.binaryPath` only. |

Note the spelling: Claude uses `mcpServers`, and Codex uses `mcp_servers`.
`<name>` and `<id>` start with a letter, then hold letters, digits, `-`,
or `_`, at most 64 characters. A T3 instance can not use the ids
`claudeAgent`, `claude`, or `codex`, or the driver `claudeAgent`.

Every other key is refused, such as `disableAllHooks`, `apiKeyHelper`,
`statusLine`, `hooks.*`, `permissions.*`, `env.*`, `model_provider`,
`model_providers.*`, and `sandbox_mode`.

### Files in the repository

- Only plain files. No symbolic links and no submodules.
- Paths use letters, digits, `. _ @ + , = ~ ( ) -`, and single spaces.
  No `.` or `..` segment, no `.git` segment, at most 255 characters and
  16 folders deep. No two paths that differ only in case.
- `packs`, `skills`, `commands`, `pack.json`, and `SKILL.md` are spelled
  exactly so.
- A `.gitattributes` file may set only `linguist-*` and `whitespace`, and
  `diff` and `merge` without a value. It can not set `filter`, `text`,
  `eol`, `ident`, `working-tree-encoding`, `export-subst`, or
  `export-ignore`, and it can not define attribute macros.
- Text files are UTF-8 without NUL bytes. The only other files are
  single-frame images: `.png`, `.gif`, `.webp`, `.jpg`, or `.jpeg`.
  Animated images are refused.
- No dependencies. Hedge never runs `bun install` in a pack source. Use
  Bun's built-in modules and the tools the machine already has.

### Size

| Limit | Value |
| --- | --- |
| Files in the repository | 200 |
| One text file | 64 KB |
| All text files | 1,500 KB |
| Images | 10 |
| One image | 512 KB |
| All images | 2 MB |
| Pixels in one image | 4 megapixels (4,000,000) |
| One audit chunk | 150 KB of text and 2 images |
| Audit chunks | 10 |

The capability card also lists hidden characters, such as bidi and
zero-width characters, and every outside URL and domain the files name.

## Write and check a pack on your machine

1. Copy [`examples/starter-pack/`](../examples/starter-pack/) into a new
   repository.
2. Rename `packs/starter/` and its `name`. Then rename the setting
   `starter.team-name` to start with the new name and a dot, in all three
   places: the `settings` entry in `pack.json`, the workflow's `settings`
   list in `pack.json`, and `skills/standup-notes/SKILL.md`.
3. Edit the instructions, skills, and summary.
4. Run the same static checks the source gate runs:

   ```sh
   hedge source validate path/to/your-pack
   hedge source validate --json path/to/your-pack
   ```

   It prints the capability, the layout, and the capability card, and
   exits 0. When the gate would refuse the source, it prints the reasons
   and exits 1. It does not run the AI audit.
5. Commit, push, and note the full commit SHA with `git rev-parse HEAD`.

## How a person adds your pack

In a T3 Code thread, the person asks their agent:

```
/hedge add pack <owner/repo> [--ref <sha>]
```

The agent follows these steps, and stops when one fails:

1. **Inspect.** `hedge source inspect <owner/repo> [--ref <ref>]` fetches
   one commit into a quarantined bare repository. Git hooks, filters, and
   LFS stay off, and no file of the source runs. When `--ref` is not a full
   commit SHA, Hedge resolves it to one first. Hedge then runs the static
   checks and builds the capability card.
2. **Audit.** An AI model reads every file. It runs in an empty folder,
   so the source's `CLAUDE.md`, `AGENTS.md`, settings, and hooks never
   load, and each file reaches it as untrusted data. With Claude, the
   model has no tools at all. A Codex audit needs a Codex runner that keeps
   both the person's files and the provider sign-in out of the model's
   reach, and the `hedge` CLI has no such runner today. So the audit needs
   an AI plan of `claude` or `both`. On those plans, Hedge uses the
   `security` row when it names a Claude model, and uses the engine's
   default Claude security model when there is no `security` row or when
   the `security` row names a Codex model. A `security` row that names
   another provider fails model selection, and a `codex` plan ends
   `incomplete`.
   The audit looks for code risks, such as stolen credentials, persistence,
   and remote code, and for text that tries to steer an agent.
3. **Ask.** The agent shows the capability card and the findings, then
   asks the exact question that `inspect` printed on a question card with
   two options, `Approve pack source` and `Cancel`. The question names the
   repository, the full commit SHA, the capability, the verdict, the audit
   digest, and the revoke epoch. The agent never answers the card itself.
4. **Approve.** `hedge source approve <owner/repo> --ref <sha> --name <name> --thread <id>`
   checks in T3 that the person chose `Approve pack source` on that exact
   card, after the inspection. It then writes the approval to the
   **approvals ledger** and pins the source in the profile's `hedge.json`
   as `{ "name": "<name>", "repo": "<owner/repo>", "ref": "<sha>" }`.
   Approval only records the approved commit. It turns nothing on and
   runs nothing.
5. **Ask again.** Turning the pack on also applies it, and that can run
   its steps and set up its jobs, hooks, and MCP servers on this machine.
   So the agent asks the person a second time, and goes on only when the
   person says yes.
6. **Turn it on.** For a pack, `hedge packs --add <pack>`, which also
   applies it. For a skills-only repo, the person adds the
   `<source>:<path>` that approve printed to `overrides.skills`, and the
   agent runs `hedge apply`.
7. **Set it up.** Only now does the agent read the source's `SETUP.md`.

Approval is needed in every mode, mode `full` included. Before step 4,
the agent reads no `README.md`, `SETUP.md`, or script of the source.

### The approvals ledger

Without a hub, the ledger is
`~/.local/state/hedge/approved-sources.jsonl` on the machine.

With a hub, the hub holds the ledger, and the hub's copy decides. Each
machine keeps a copy of the hub's ledger. When a machine can not reach
the hub, it uses that copy, and `hedge apply` there can load a source
from an approval that the hub has since revoked. So a local
`hedge apply` while the hub is out of reach does not prove that the
machine has seen a revoke. The machine reads the revoke once it reaches
the hub again.

### Verdicts

| Outcome | Meaning | Can the person approve it? |
| --- | --- | --- |
| `safe` | The audit found nothing of concern. | Yes, on the question card. |
| `caution` | The audit found something to read first. | Yes, on the question card. |
| `block` | The audit found a serious risk. | Never. Fix the source and pin a commit that passes the audit. |
| `refused` | The source broke a hard limit. | Never. |
| `incomplete` | The audit did not finish, such as a timeout, bad output, an image it could not attach, or no isolated auditor. | Never. Inspect again once the cause is fixed. |

Hedge approves no blocked commit. A prompt at a terminal cannot tell a
person from an agent that runs one, so a blocked commit has no way past
the audit. An older terminal approval of a blocked commit no longer counts.
When a later audit blocks a commit you approved on a card, that approval
still counts: run `hedge source remove <name> --revoke-only` to stop it.

### Pins, updates, and removal

- A third-party source is always pinned to a full commit SHA, 40 or 64
  hex characters. Hedge refuses branches and tags for it, and
  `hedge refresh` never moves it.
- `hedge source update <name> [--ref <ref>]` audits a new commit together
  with its diff from the pinned commit. The question card names both
  commits. The pin moves only after a new approval.
- `hedge source list [--json]` shows each source with its trust class,
  its pin, and its state: `exempt`, `approved`, `revoked`, or `held`.
  When Hedge can not read the ledger, the state is `unknown`, followed by
  the reason.
- `hedge source remove <name> [--reason <text>]` revokes every approval of
  the source and unpins it. It refuses while the profile still uses the
  source, and lists what to turn off first.
- `hedge source remove <name> --revoke-only` revokes every approval but
  keeps the pin, such as when the repository is gone. Each machine removes
  what the source set up on its next `hedge apply` after it receives the
  removal.

A revoke raises the source's revoke epoch. Every earlier inspection and
question card of the source then stops counting.

The repository can be `owner/repo` on GitHub, an `https://` or `ssh://`
URL, or `user@host:path`. Hedge refuses `file://` and local paths.

Only the installed engine, its default sources at the commits it knows,
the person's own profile repository, and their team's sources skip the
source gate. Every other source is `third-party`, a fork of the engine
included.

## Share your pack

Give people the prompt with your repository and the commit you want them
to add, such as in your README:

```
/hedge add pack <owner/repo> --ref <sha>
```

Or share a link to the `/extend/` page so people can copy the prompt or
open it directly in T3 Code:

```
https://posthog.github.io/hedge/extend/?repo=<owner/repo>&ref=<sha>
```

The person pastes the prompt or opens the link in a T3 Code thread. For
`<sha>`, use the full commit SHA that `git rev-parse HEAD` prints. The
source gate in the engine is what protects the person: it audits the
commit and asks them, wherever the prompt came from.

## What the source gate protects against

It protects a person against:

- A pack or skill that runs code, or tells an agent what to do, before the
  person approves it.
- A link, README, `SETUP.md`, or comment that tries to steer an honest
  agent into adding or approving a source.
- A source that changes after approval: Hedge loads only the approved
  commit, from its own verified copy.
- Packs that reach outside their lane: other provider settings, `.ssh/`,
  shell profiles, or engine folders.

It does not protect against:

- An executable pack after approval. Its commands, hooks, steps, and jobs
  run as the person's own user, with their files and sign-ins. The AI
  audit is a strong check, not a sandbox.
- An agent that already runs arbitrary shell commands on the machine. The
  guard on the approvals ledger stops an honest or lightly steered agent,
  not a hostile one.

One note for hooks: a file under `.config/hedge/hooks/PreToolUse/` can
change a tool call. The base hook applies the `updatedInput` of an
earlier-sorting hook on an allowed call after the guards have read the
original input. The capability card warns about every such file.
