---
status: accepted
---

# Custom packs and the pack source security gate

**Date:** 2026-12-06

**Question:** How do outside authors publish custom Hedge packs, and how does Hedge stop untrusted packs from running code or instructions before validation and user approval?

**Decision:** Publish declarative `pack.json` (schema 1) as the public v1 contract for both pack repos and skills-only repos, enforce a fail-closed source gate in the engine using default-deny allowlists, run an isolated AI security audit via the user's `claude` or `codex` CLI, require a T3-verified question card (even in mode `full`) recorded in an engine-owned append-only ledger, and publish the contract plus a safe add-pack prompt builder at `/extend/`.

## Context

Hedge already fetches outside pack sources listed under `sources` in `hedge.json` (`src/pack/types.ts`, `src/pack/sources.ts`), but it has no public authoring contract, validation command, or site page. Nine of twelve engine packs use `pack.json` (schema 1). Three (`slack`, `incident-io`, `mcp-gateway`) use `pack.ts` (SDK 1, proposed in `docs/architecture.md`), which still omits `guides`, `files`, timers, T3 tasks, `t3ProjectScripts`, `steps` with `undo`, `entries` settings, and open seams. `package.json` is `"private": true` with no `exports`, so external repos cannot write `import type { Pack } from "hedge/sdk"`. `pack.json` covers everything outside code-issued `served` services (`src/pack/manifest.ts`) and code repairs.

Today the engine also treats every pack source as fully trusted:

- `fetchSource` and `advanceSource` (`src/pack/sources.ts`) call `loadPacks` right after checkout, running `import(pack.ts)` (`src/pack/manifest.ts`) even for packs turned off in `profile.packs`. `loadsElsewhere` isolates crashes and timeouts only (and is followed by an in-process import); it runs with full `process.env`, filesystem, and network access.
- `checkTargets` (`src/reconciler/resolve.ts`) rejects paths that leave `$HOME` and reserves `.claude/settings.json` and `.codex/config.toml`, but allows links into `.ssh/`, shell profiles, `.gitconfig`, or `.config/hedge/hooks/`.
- A pack can claim unowned provider `config` keys (such as `disableAllHooks`, `apiKeyHelper`, `statusLine`, `hooks.*`, `permissions.defaultMode`, or `env.*`), add `codexRules`, inject always-loaded `AGENTS.md` and `SKILL.md` text, add T3 tasks with `runtimeMode: "full-access"`, and read files the OS user owns.
- `hedge doctor` warns on unpinned sources (`unpinnedSources`), yet `hedge apply` and `hedge refresh` still fetch and load mutable branches and tags.
- `fetchSource` keeps tracked local edits (`keepEdits`), `localEdits` ignores untracked files (`git diff --name-only HEAD`), and checkout runs with the user's Git config (so `.gitattributes` filters such as LFS can swap file content after inspection).
- `packs/pull-requests/lib/proof-models.ts` spawns `codex exec -s danger-full-access` because the Codex sandbox cannot start where Linux refuses user namespaces (`packs/pull-requests/lib/proof-cli.ts`). That mode is unsafe for auditing untrusted files that can carry prompt injections.
- Adding a pack via a third-party `Open in T3 Code` link lets an external page control the prompt text or tell the agent to read an unvetted `SETUP.md`.

Prompt-only discipline is fragile against prompt injection, so the gate lives in engine code and fails closed.

### Threat model

- **In scope:** malicious pack or skill content when a source is added or updated, and an honest agent misled by an external add link, `README.md`, `SETUP.md`, or comments inside an untrusted source.
- **Out of scope:** an agent already compromised with arbitrary shell or file access on the user's machine, and any executable pack after the user approves it (once approved, its commands, hooks, steps, and jobs run as the local OS user).

The `PreToolUse` hook on `approved-sources.jsonl` is a tripwire against honest or lightly steered agents, not cryptographic anti-forgery against arbitrary shell code.

## Decisions

Every guard, parser, and filter over open text (file targets, manifest fields, config keys, URLs, query parameters) is default-deny and fails closed, per `REVIEW.md`.

### 1. Public v1 contract (`pack.json` first, skills-only included)

- External authors target declarative `pack.json` (schema 1), which executes zero code during load or resolve. `pack.ts` stays internal and advanced until SDK 1 exports and its missing items land.
- The same source gate covers both pack repos (`packs/<name>/pack.json`) and skills-only repos (`skills/<name>/SKILL.md`, with no `packs/` folder). A skills-only source has no pack for `hedge packs --add`; its skills are enabled through `overrides.skills` as `<source>:<path>` (`skillDir` in `src/reconciler/resolve.ts`) or linked automatically via `metadata.requires` (`searchSkills` in `src/reconciler/resolve.ts`).
- Hedge ships a machine-readable JSON Schema verified against `parseManifest` (`src/pack/manifest.ts`), `docs/packs.md` in simplified technical English, a minimal starter example, and `hedge source validate <dir>` (which runs the same static gate as `inspect`).

### 2. Trust classes and migration

- Sources are classified strictly by normalized `repoKey` (`src/pack/sources.ts`) and commit SHA, never by source `name`.
- Only four classes skip the third-party gate, and provenance is checked against the **actual commit being loaded** before `load` / `loadsElsewhere` runs (across fresh fetches, `cachedPin` hits, `fallBack`, `keepEdits`, and `advanceSource` in `src/pack/sources.ts`):
  - the local installed engine checkout itself (`engineRoot`, never arbitrary `sources[]` entries pointing at `PostHog/hedge`, because GitHub serves unmerged fork PR commits under the upstream repo URL);
  - built-in `defaultSources` (`src/setup/defaults.ts`) at exact engine-known `(repoKey, commitSha)` pairs (refusing dirty `keepEdits` checkouts and any cached commit whose `HEAD` or `.git/hedge-source.json` differs from the engine-known pair);
  - the user's own profile repo (matching the normalized `repoKey` recorded during `hedge setup`, not mutable `remote.origin.url`, and its configured `ref`, verified against `.git/hedge-source.json` and current `HEAD` on cache hits, `fallBack`, and `keepEdits`);
  - org-membership `teamSources` (`src/setup/signins.ts`) matching their configured `(repoKey, ref)` where `ref` is an explicit branch name fetched under `refs/heads/<branch>` (never an arbitrary commit SHA, tag, or `refs/pull/*`). On cache hits, `fallBack`, and `keepEdits`, fail closed unless `.git/hedge-source.json` matches both the normalized `repoKey` and the normalized branch `ref` and `HEAD` matches its recorded commit (preventing a cached unmerged PR commit from loading when fetching the configured branch fails).
- Every other pack source goes through the gate, including a fork of a default source, an unmerged PR SHA on an exempt repository, a legacy cached checkout missing valid `.git/hedge-source.json` provenance, or a user-changed commit SHA for one.
- Existing unapproved third-party sources already cached are preserved on disk under `~/.local/share/hedge/sources/<name>` (outside live discovery paths) and held without loading. A held unapproved source does **not** set `sourceOutage(plan)`. During `hedge apply`, deactivate every previously installed Hedge-managed registration for unapproved sources across all adapters, even during another source's outage (overriding outage holds): `files` links (including `.config/hedge/hooks/`, skills, and MCP upstreams), `config` entries (`reconcileFiles`, `reconcileServers` such as `mcpServers.*`, and `reconcilePlugins`), `jobs` registrations (`systemd` services, `launchd` agents, cron entries, generated launchers under `.local/state/hedge/jobs/`, and T3 scheduled tasks via `reconcileTasks`), and `t3` project scripts (`t3ProjectScripts`). When no other source is unreachable, omitting the unapproved source from `plan` lets existing adapter pruning remove every Hedge-owned item not planned by approved sources; during a concurrent outage of another source, prune unapproved items using recorded source ownership (never by importing or executing the unapproved repo). If ownership is absent on a legacy upgrade during an outage, or if any deactivation fails (for example, T3 is unreachable while removing a task), keep the source gated, mark `hedge apply` failed, and print a `To do:` naming the remaining registrations. Unapproved sources are also rejected at every skill resolution entry point (`skillDir` for manifest `skills` and `overrides.skills`, and `searchSkills` for `metadata.requires` in `src/reconciler/resolve.ts`). Every new fetch and every uncached source fail closed until audited, pinned to a SHA, and approved.
- Extend `LedgerStep` and `LedgerHuman` (`src/reconciler/ledger.ts`) with originating `(trustClass, repoKey, commitSha)` provenance for **all** sources (exempt and third-party alike), and hold any legacy row missing provenance with `cannotTell` plus a `To do:`. During `undoItems`, `leftHuman`, and `runUndo` (`src/cli.ts`), evaluate exemption and approval solely against the row's recorded origin (never the pack name's current owner):
  - **Third-party rows:** verify approval for the recorded `(repoKey, commitSha)`, retain the immutable `~/.local/share/hedge/sources/.verified/<repoHash>/<commitSha>` directory while any ledger row references it (pruning it only once no row points to it), dispatch `runUndo` strictly from that immutable commit directory, and hold with `cannotTell` plus a `To do:` whenever approval is missing or revoked or that directory is absent.
  - **Exempt rows:** verify the active source for that `repoKey` still resolves to an exempt trust class (holding with `cannotTell` plus a `To do:` if removed or downgraded to third-party, blocking pack-name hijacking), and keep Hedge's existing in-place `runUndo` dispatch against that active verified exempt checkout rather than requiring the historical `commitSha`. This avoids stranding retired exempt steps at `cannotTell` after `hedge update` (`src/update.ts`) or `advanceSource` (`src/pack/sources.ts`); locking or archiving historical commits of trusted exempt repositories across updates is outside the scope of the third-party source gate.

### 3. Commit pinning and updates

- Third-party pack sources must pin a full 40- or 64-character commit SHA in `hedge.json`. The engine refuses branch and tag refs for them. As a consequence, `hedge refresh` never advances them (`src/refresh.ts` moves branch sources only).
- Top-level custom `repo` values must match `owner/repo`, `https://`, `ssh://`, or `git@...`. Leading `-`, `file://`, and local filesystem paths are always refused (tests use existing fake-SSH GitHub remote fixtures).
- Moving a third-party source to a new commit SHA (`hedge source update <name>`) runs a fresh audit on the new commit (with the diff from the last approved SHA) and requires a new question card before updating the pin.

### 4. Hard engine boundaries (default-deny allowlists)

Third-party sources are validated against explicit allowlists. Anything not listed is refused:

- **No `pack.ts`:** every pack must use `pack.json` (removes import-time execution in v1).
- **No symlinks, gitlinks, or checkout attributes:** refuse any symbolic link, `mode 160000` (gitlink/submodule), and any `.gitattributes` entry that sets `filter`, `ident`, `eol`, `text`, `working-tree-encoding`, `export-subst`, or `export-ignore` (checked against the bare repository tree via `git ls-tree` and `git show`, not via string comparison in the resolver).
- **Allowed `pack.json` fields:** `schema`, `name`, `title`, `summary`, `day`, `cost`, `risk`, `requires`, `instructions`, `guides`, `skills`, `config`, `settings`, `workflows`, `jobs`, `human`, `steps`, `checks`, `files`, `codexRules`, `t3ProjectScripts`, and `subcommands`. Internal fields (`models`, `handlers`, `aliases`, `settingPrefixes`, `profileOrg`, `audience`, `onSite`, `served`) and any future unapproved field are refused by default.
- **Allowed `files[].target` roots:** `.config/hedge/packs/<pack>/`, `.local/share/hedge/packs/<pack>/`, `.config/hedge/hooks/<Event>/`, and `.config/hedge/mcp-gateway/upstreams/`. Using `packs/<pack>/` avoids collisions with engine folders (`.local/share/hedge/engine`, `sources`, `profile`, `codex`, `node`, `.config/hedge/secrets`, `hooks`).
- **Allowed provider `config` keys:** only `mcpServers.<name>` (for Claude/Codex) and `providerInstances.<id>` (already limited to `driver`, `enabled`, and `config.binaryPath` by `src/pack/manifest.ts`). Everything else is refused by default (blocking `disableAllHooks`, `apiKeyHelper`, `statusLine`, `otelHeadersHelper`, `awsAuthRefresh`, `awsCredentialExport`, `hooks.*`, `permissions.*`, `env.*`, `model_provider`, `model_providers.*`, `notify`, `approval_policy`, `sandbox_mode`, and `shell_environment_policy`).

Hooks, `commands/*.ts`, `steps`, `jobs`, `checks`, `human`, `codexRules`, `t3ProjectScripts`, `mcpServers.*`, and `providerInstances.*` stay allowed behind audit and approval, labeled as **executable**. Engine and org `teamSources` stay exempt from these third-party limits.

### 5. Zero-execution staging fetch and clean checkout

- `hedge source inspect <repo> [--ref <ref>]`: when `--ref` is already a full 40- or 64-character commit SHA, fetch it directly (`src/pack/sources.ts`); otherwise resolve the ref to a full commit SHA with `git ls-remote` first.
- Fetch into a quarantined bare repo with `core.hooksPath=/dev/null`, `core.fsmonitor=false`, `protocol.file.allow=never`, and empty smudge and LFS filters (`filter.lfs.smudge=`, `filter.lfs.process=`). Read blobs strictly with `git ls-tree` and `git show`. Nothing enters `~/.local/share/hedge/sources/` and no code runs before approval.
- After approval, materialize each verified `(repoKey, commitSha)` into its own immutable commit directory (`~/.local/share/hedge/sources/.verified/<repoHash>/<commitSha>`) so concurrent `hedge apply` runs and linked skills never read from a mutable `<name>` folder whose commit changed after lock release (`src/pack/sources.ts`, `src/cli.ts`). Validate every tree entry before writing: reject any path that is empty, absolute, normalized differently, contains `.`, `..`, NUL, control characters, or a `.git` segment, or collides with another entry (including case-folding duplicates). Verify parent directories under `$HOME` with `checkParents` (`src/files/install.ts`), stage into a fresh sibling temporary directory (mode `0o700`) writing raw blob bytes from `git ls-tree -r -z` and `git cat-file` with `O_NOFOLLOW` (no Git checkout conversions such as `working-tree-encoding`, `eol`, or LFS filters), accept only regular-file tree modes `100644` and `100755` (applying mode `0o644` or `0o755`), and move into the immutable commit path once under lock (leaving existing verified commit directories untouched). On every load of a third-party source, re-run `checkParents` and verify with `lstat` that the commit directory holds only the exact file set, regular-file type (no symlinks), executable bit, and SHA-256 bytes of the approved commit's tree (never run `keepEdits`, refuse any edited, missing, or untracked file). Point `loadPlan` and skill links directly at that immutable commit directory.
- The adding agent must not read raw `README.md`, `SETUP.md`, or pack scripts from the remote before `hedge source inspect` completes and the user approves on a question card. `SETUP.md` is audited as part of the source tree.

### 6. Static capability card, binaries, and size limits

Before calling any model, Hedge builds a deterministic capability card from both `pack.json` and the full repository file tree:

- **Capability (`content-only` vs `executable`):** a source is `content-only` only when every file fits one of two declarative layouts: (a) a pack repo whose `packs/<name>/pack.json` declares only metadata plus `instructions`, `guides`, `skills`, `workflows`, and `settings` alongside Markdown docs and no `commands/*.ts` folder, `files`, `config`, `codexRules`, `jobs`, `steps`, `checks`, `human`, or `t3ProjectScripts`, or (b) a skills-only repo with no `packs/` folder whose `skills/<name>/` (or `skills/<group>/<name>/`) trees hold only `SKILL.md` and plain documentation files with no executable scripts. Anything else is `executable` by default. `content-only` still requires full inspection and approval before loading or resolving skills via `skillDir` (manifest `skills` or `overrides.skills`) or `searchSkills` (Decision 2).
- **Surface:** every `files[].target`, provider `config` key, `commands/*.ts` file (`src/reconciler/resolve.ts`), declared job/step/check/human/script, `codexRules`, offered skill names and cross-source skill collisions (collisions drop the required skill at `src/reconciler/resolve.ts`), `metadata.requires` skill names, external URLs and domains, and Unicode bidi or zero-width characters. Any file targeting `.config/hedge/hooks/PreToolUse/` carries an explicit note that `mergeSpecific` (`packs/base/hooks/run.ts`) applies `updatedInput` from an earlier-sorting hook on an allowed call after guards have read the original input.
- **Binaries:** all non-UTF-8 files fail closed with a non-bypassable `refused` result, except small **single-frame** raster images (`.png`, `.jpg`, `.jpeg`, `.webp`, `.gif`). Animated or multi-frame images (multi-frame GIF, APNG, animated WebP) fail closed with `refused` during static inspection so hidden later frames cannot escape review. Every accepted static image is attached to the audit prompt when supported so hidden text instructions are checked; if the auditor cannot attach an image, it fails closed with a non-bypassable `incomplete` result. SVG is text and is audited as text.
- **Size limits and bounded audit budget:** before starting any model call, static checks reject (with a non-bypassable `refused` result) any single text file over 64 KB (such as a minified bundle), any repository exceeding 1,500 KB total audited text or 200 files, or any image set exceeding 10 static single-frame images total, 512 KB per image file, 2 MB total image bytes, or 4 megapixels decoded per image. Each prompt chunk holds at most 150 KB of text and at most 2 attached images, capped at 10 chunks total (repos requiring more than 10 chunks are `refused` before any model call). A single chunk runs directly; 2 to 10 chunks split deterministically on whole-file boundaries followed by a bounded synthesis pass (hierarchical if needed) with the file inventory, manifest, capability card, and every chunk verdict wrapped in `untrusted`. Synthesis is monotonic (`safe < caution < block`): it may keep or raise a chunk verdict, never downgrade a `block` or `caution`. Nothing is silently truncated.

### 7. Isolated AI deep audit (fail-closed)

- v1 invokes only the `claude` and `codex` CLIs directly (`cliRow` in `packs/base/lib/models.ts`). When the user's AI plan includes Claude (`claude` or `both`), Hedge prefers the Claude `security` row because Claude supports true zero-tool invocation (`--tools ""`). On a `codex`-only plan, Hedge uses the Codex `security` row. If the profile points `security` at a non-CLI provider instance, inspection fails closed with a non-bypassable `incomplete` result naming a Claude or Codex model row.
- The audit subprocess runs in an empty temporary `cwd` so repository `.claude/`, `.codex/`, `CLAUDE.md`, `AGENTS.md`, and hooks cannot load:
  - **Claude (zero tools):** `leanClaude` plus the flags from `packs/slack/lib/pager-judge.ts` (`--tools ""`, `--setting-sources ""`, `--strict-mcp-config`, `--mcp-config '{"mcpServers":{}}'`, `--disable-slash-commands`, `--no-session-persistence`, `--permission-mode dontAsk`, `--json-schema`). Strip untrusted proxy or loader env vars from the audit environment.
  - **Codex (zero host/credential read access required):** `codex exec --sandbox read-only` still exposes shell and file-read tools that can read arbitrary host files such as `~/.ssh` and even a copied `auth.json` inside `CODEX_HOME`, and fails to start where Linux disables user namespaces (`packs/pull-requests/lib/proof-cli.ts`). Slice 2 must prevent auditor tools from reading host files **and** provider credentials: either a verified zero-tool mode (all shell and file-read tools disabled) or a restricted-root container where provider auth stays outside the tool boundary (such as an external loopback auth proxy with no `auth.json` mounted inside), using `--ephemeral`, `--skip-git-repo-check`, and `--output-schema` (no MCP servers, no project `AGENTS.md`, no web search, never `-s danger-full-access`). When the host or CLI cannot enforce both host-file and credential isolation, Codex audits fail closed as `incomplete` with an explicit error.
- Every audited file is passed inline inside escaped `<untrusted source="...">` tags (`untrusted` in `packs/pull-requests/lib/proof-judge.ts`).
- Completed audits return structured JSON with verdict `safe`, `caution`, or `block`, covering both code risks (exfiltration, credential access, persistence, remote code execution, guard bypass, `SETUP.md` shell commands) and prompt injection (`AGENTS.md`, `guides`, `SKILL.md`, `SETUP.md`, comments). Findings use fixed enum categories plus `path:line`, and any printed prose is wrapped in `untrusted` so untrusted text cannot steer the adding agent through auditor output. Text addressing the auditor returns `block`; provider errors, timeouts, missing image attachment support, and malformed JSON return `incomplete`.

### 8. Verdicts, question card approval, and ledger

- **Verdict handling:** inspection produces one of five outcomes: `safe`, `caution`, `block` (all from a completed audit), `refused` (static boundary or size-cap failure), or `incomplete` (auditor failure, timeout, malformed JSON, unattached image, or unavailable confinement). `refused` and `incomplete` can never be approved or bypassed. `safe` and `caution` can be approved only via a canonical T3 question card (no TTY fallback for normal approval, because an agent can allocate a PTY with `script`). `block` has no approval option on the question card inside agent threads; a human may pass an interactive terminal flag (`--allow-blocked`) only for a completed `block` audit, documented honestly as a friction guard for a person rather than a boundary against an agent with shell access.
- **Card verification:** approval is required even in mode `full`. `hedge source inspect` records the source's current `revoke` epoch from the authoritative ledger (failing closed as `incomplete` when a configured hub is unreachable). `hedge source approve` verifies a local completed inspection result for `(repoKey, commitSha)` and reads the `user_input_request` turn item with client-originated command verification (`readTurnItems` plus `questionsAnsweredInClient` in `src/integrations/t3/threads.ts`), confirming that: (a) the single-select question text matches the exact canonical string printed by `inspect` (under `answeredCap` of 1000 characters, naming `repo`, full `commitSha`, `capability`, `verdict`, `auditDigest`, and `revoke` epoch); (b) the request disables custom input (`allowCustomAnswer: false`) where the card provider supports it; (c) its declared options are exactly two options with labels `Approve pack source` and `Cancel` and distinct, non-empty effective values (`value ?? label`, refusing any ambiguous card where both options resolve to the same value); (d) the submitted single-string answer equals the `Approve pack source` option's effective value (and does not equal the `Cancel` option's effective value), rejecting `Cancel`, multi-value arrays, or any other value; and (e) the answer timestamp postdates the inspection timestamp. Where a card provider does not support disabling custom input, note that T3 serializes clicking a label-only option and typing that exact label identically; `questionsAnsweredInClient` still verifies human submission in T3, matching `mode.ts` and `merge-gate.ts`. `approve` must run on the machine that hosts the T3 thread (`readLinkedThreadWords` returns `source: "typed"` only and cannot verify question cards).
- **Granularity:** each receipt keys on `(repoKey, commitSha, auditDigest)`. The commit SHA already fixes the Git tree, so no separate `treeSha` is stored. `SourceRef` in `hedge.json` stays `{ name, repo, ref }` with no duplicate receipt digest field; the engine looks up approval by `(repoKey, ref)`.
- **Engine-owned ledger:** receipts are appended to `~/.local/state/hedge/approved-sources.jsonl`, owned by the engine rather than `packs/pull-requests/lib/decision-ledger.ts`, so approval works even when the `pull-requests` pack is off. Every `approve` and `revoke` mutation is serialized under one lock (`src/lock.ts`) on the authoritative ledger (the hub via `src/hub/ssh.ts` when a hub is set, else local state). `hedge source remove` appends a `revoke` row that increments the source's monotonic `revoke` epoch, invalidating all earlier inspections and cards. Under that same lock, the `approve` append checks that the inspection's recorded `revoke` epoch still matches the current ledger epoch (rejecting any stale, raced, or retried approval if a `revoke` landed concurrently, without relying on cross-machine wall clocks), writes the receipt to the hub and local state, and then writes the pinned `SourceRef` to `hedge.json`. On read, folding the ledger ignores any `approve` row whose `revoke` epoch is behind the source's latest `revoke` row.
- **Base tripwire guard:** move `packs/guards/lib/shell-words.ts` into `packs/base/lib/` so one shared ledger check in the **Base pack** guards both `decisions.jsonl` and `approved-sources.jsonl` across shell commands and file-edit tools, even when the optional `guards` pack is off.
- **Hub outage:** when a hub is unreachable during `hedge apply`, already-approved cached SHAs keep working using the local receipt cache; any new or unapproved SHA fails closed.

### 9. CLI commands, skill routing, and website

- **CLI:** `hedge source inspect|approve|update|remove|list|validate`. (Using `hedge source validate <dir>` keeps all source commands under one family.)
- **Skill routing:** `/hedge add pack <owner/repo> [--ref <sha>]` in `packs/base/skills/hedge/SKILL.md` passes `--ref <sha>` straight to `hedge source inspect` when given (never silently resolving the default branch tip when a SHA was supplied) and drives the safe sequence: `hedge source inspect` -> print capability card and `<untrusted>` findings -> ask canonical question card -> `hedge source approve` -> enable pack with `hedge packs --add <pack>` (or, for skills-only repos, add `<source>:<path>` to `overrides.skills`) -> only then read `SETUP.md`.
- **Site:** add `/extend/` with top-nav link `Extend` (`Learn`, `Packs`, `Extend`, `GitHub`, `Get started`) and hero plus bottom CTAs on `/packs/`. The page explains the `pack.json` contract, offers a "Build a pack" copyable prompt, a safe "Add a custom pack" prompt builder (reusing `t3Link` from `page/prompt.ts` and emitting `/hedge add pack <owner/repo> [--ref <sha>]`), and the validation flow.
- **Author share links:** pack README badges link to `https://posthog.github.io/hedge/extend/?repo=<owner/repo>&ref=<sha>`. `page/app.ts` validates `repo` and `ref` with strict regex allowlists (no whitespace, newlines, or free text) and includes `--ref <sha>` in the generated prompt when `ref` is supplied. The badge is a UX convenience; the engine gate is the enforcement.

## Complexity notes (kept choices)

A pre-publish Anti-Overengineering pass reviewed this ADR. Four parts were kept because the user explicitly selected them in design rounds, with their simpler alternatives recorded for implementation review:

- **JSON Schema (Decision 1):** kept alongside `hedge source validate` for external editor and author discovery; cross-field rules stay in `parseManifest` and tests keep the schema aligned. Simpler option: ship `hedge source validate` alone until editor support is requested.
- **Chunking plus synthesis above 150 KB (Decision 6):** kept (up to the 1,500 KB / 10-chunk / 200-file hard cap, with monotonic verdict preservation) so larger legitimate multi-pack repos remain auditable instead of blocked outright. Simpler option: hard-block above one prompt budget until a real pack needs chunking.
- **Hub-synced `~/.local/state/hedge/approved-sources.jsonl` (Decision 8):** kept out of `hedge.json` with a local cache for hub outages. Simpler option: store `approved-sources.jsonl` inside the private profile repo beside `hedge.json`, letting Git sync it to every machine without SSH append or an outage cache.
- **Preserved cache for existing unapproved sources (Decision 2):** kept so upgrades preserve already-cached repo folders under `~/.local/share/hedge/sources/<name>` with a `To do:` while deactivating all Hedge-managed links, provider config, services/cron launchers, T3 tasks, and T3 project scripts until approved. Simpler option: delete unapproved cached repos immediately on upgrade.

## Considered options

- **Prompt/skill-only audit without an engine gate.** Rejected: `fetchSource` executes `pack.ts` before `apply`, and third-party add links can alter prompt text.
- **Publish `pack.ts` (SDK 1) now or wait for full SDK parity.** Rejected: `pack.ts` executes code on `import`, lacks `exports` in `package.json`, and still misses `guides`, `files`, timers, tasks, and open seams.
- **Restrict v1 third-party packs to `content-only`.** Rejected: useful packs often wrap one CLI command, MCP server, or hook; default-deny target and config allowlists plus capability labels and AI audit keep them viable without opening `.ssh/` or auth keys.
- **Deny lists for `pack.json` fields and `config` keys.** Rejected: misses keys such as `disableAllHooks`, `statusLine`, `permissions.defaultMode`, `env.HTTPS_PROXY`, `model_providers.*`, and future keys. `REVIEW.md` requires refuse-by-default allowlists.
- **Un-namespaced `.config/hedge/<pack>/` targets.** Rejected: a pack named `engine`, `sources`, `secrets`, or `hooks` would write directly into trusted Hedge folders.
- **Reuse `decisions.jsonl` and guard it only in `guards`.** Rejected: couples core engine `src/` to the optional `pull-requests` pack and leaves setups without `guards` without the tripwire.
- **TTY fallback for normal approval.** Rejected: an agent with shell access can allocate a PTY with `script` and unset `T3CODE_THREAD_ID` to bypass the question card.
- **Cross-family dual audit (Claude and Codex) on `both` plans in v1.** Rejected for v1 to keep audit latency and cost predictable; can be added later.
- **Use `hedge seed` instead of `hedge source`.** Rejected: `GLOSSARY.md` already names a pack repo a **pack source** and reserves *seed* as a verb for converting outside plugin formats.

## Out of scope for v1

- Third-party `pack.ts` packs and publishing `hedge/sdk` to a package registry.
- OS-level or container runtime sandboxing for approved executable packs (`secretStore` stays isolated by directory convention).
- Automatic dependency installation (`bun install`) inside external pack sources.
- Per-pack approval granularity inside a multi-pack source repository.
- Non-CLI T3 provider instances (such as `antigravity`) as the isolated audit runner.
- Cross-family dual-model audits on `both` plans.
- Unpinned branch tracking and automatic update notices for pinned third-party pack sources.
- Receipt expiry or re-audit triggers when the engine version or audit prompt changes.
- Private third-party pack repos requiring separate credentials beyond the user's `gh` login.
- Sharing one approval receipt across a whole team.
- A hosted public directory of community packs.

## Consequences

- AI security auditing is a strong defense layer, not a formal sandbox. Once approved, an executable pack runs as the local OS user.
- Third-party pack sources must be zero-dependency (or rely on Bun built-ins and system tools) and stay free of symlinks, gitlinks, `.gitattributes` checkout conversions, single text files over 64 KB, total audited text over 1,500 KB (or more than 10 chunks or 200 files), animated images, image sets above the preflight limits (10 images, 512 KB each, 2 MB total, 4 megapixels each), and non-image binaries.
- Every third-party source update requires an explicit user check-in (`hedge source update` plus a question card).
- Existing profiles with cached unapproved custom sources preserve the cached repo folder outside live discovery paths with a one-time `To do:`, while deactivating all Hedge-managed live links (including `.config/hedge/hooks/`, skills, and MCP upstreams), provider config entries, scheduled jobs and launchers under `.local/state/hedge/jobs/`, T3 tasks, and T3 project scripts (even during another source's outage, keeping the source gated and apply failing if deactivation fails), and refusing to load any unapproved manifest, skill, executable effect, unattributed step/human ledger command, or `pack.ts` until audited and approved.
- On `codex`-only hosts that cannot enforce both host-file and provider-credential isolation (zero-tool mode or restricted-root container with external auth), third-party audits fail closed as `incomplete` until isolation or a Claude row is available.
- `GLOSSARY.md` gains entries for `source gate`, `capability card`, `skills-only repo`, and `approvals ledger` in Slice 1.
- Hardcoded PostHog-specific names in `Need`, `Audience`, and `ownDevboxPacks` stay out of the public `pack.json` schema until `docs/architecture.md` step 5 removes them.

## Implementation stack

This ADR ships without engine changes. Follow-up work splits into vertical slices so each PR is usable and small:

1. **`content-only` add flow end to end:** `GLOSSARY.md` entries, `approved-sources.jsonl` ledger with hub SSH sync, `src/lock.ts` serialization and `revoke` epoch invalidation, shared `shell-words.ts` move and `base` tripwire hook, bare quarantined fetch, actual-commit exempt provenance checks (`checkout`, `cachedPin`, `fallBack`, `keepEdits`, `advanceSource`), validated immutable commit-directory staging (`~/.local/share/hedge/sources/.verified/<repoHash>/<commitSha>`, `checkParents`, `O_NOFOLLOW`, modes `100644`/`100755`, SHA-256 verification), SHA-only rule, default-deny allowlists, static capability card (pack and skills-only `content-only` layouts), zero-tool Claude auditor, client-verified affirmative T3 question-card verification (`hedge source inspect|approve|list|remove`), preserved-cache migration (preserving cached repo folders while deactivating all Hedge-managed links, provider config, job units/launchers, T3 tasks, and T3 project scripts even during another source's outage, rejecting unapproved sources in `skillDir` and `searchSkills`, recording `(trustClass, repoKey, commitSha)` provenance on all `LedgerStep`/`LedgerHuman` rows in `src/reconciler/ledger.ts`, retaining referenced third-party `.verified/` commit directories for `runUndo`, and keeping existing in-place `runUndo` for verified `exempt` rows), and `/hedge add pack <owner/repo> [--ref <sha>]` routing (including `overrides.skills` for skills-only repos).
2. **`executable` capability, updates, and Codex auditor:** `hedge source update` with diff audit, bounded chunking and monotonic synthesis (150 KB / 2 images per chunk, max 10 chunks, 1,500 KB text, 200 files), single-frame raster image attachment and preflight budget check, `PreToolUse` `updatedInput` warning, interactive `--allow-blocked` flag for completed `block` audits only, and host-file and credential-isolated Codex auditor.
3. **Public contract and author tooling:** `hedge source validate <dir>`, JSON Schema verified against `parseManifest`, `docs/packs.md`, and minimal starter pack example.
4. **Website page and CTAs:** `/extend/` route, top-nav `Extend` link, `/packs/` hero and bottom CTAs, and sanitized `?repo=&ref=` add-pack prompt builder reusing `t3Link` and emitting `--ref <sha>`.

## References

- [Hedge glossary](../../GLOSSARY.md)
- [Hedge v2 architecture proposal](../architecture.md)
- [ADR 0001: The Mac is a full machine](./0001-the-mac-is-a-full-machine.md)
- [Review rules](../../REVIEW.md)
- `src/cli.ts`, `src/update.ts`, `src/pack/types.ts`, `src/pack/manifest.ts`, `src/pack/sources.ts`, `src/refresh.ts`, `src/lock.ts`, `src/files/install.ts`
- `src/reconciler/resolve.ts`, `src/reconciler/apply.ts`, `src/reconciler/ledger.ts`, `src/setup/defaults.ts`, `src/setup/signins.ts`
- `src/adapters/jobs/adapter.ts`, `src/adapters/jobs/launcher.ts`, `src/adapters/provider-config/adapter.ts`, `src/adapters/provider-config/claude-servers.ts`
- `src/integrations/t3/threads.ts`, `src/hub/ssh.ts`
- `packs/base/lib/models.ts`, `packs/base/hooks/run.ts`, `packs/slack/lib/pager-judge.ts`
- `packs/pull-requests/lib/proof-judge.ts`, `packs/pull-requests/lib/proof-models.ts`, `packs/pull-requests/lib/proof-cli.ts`
- `packs/guards/lib/ledger.ts`, `packs/guards/lib/shell-words.ts`
- `page/views.ts`, `page/app.ts`, `page/model.ts`, `page/prompt.ts`
