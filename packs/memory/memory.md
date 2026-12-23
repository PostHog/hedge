# Memory

Shared memory is `~/.agents/memory` on every machine with the Memory pack. A sync shares it through a private repo every five minutes. Read and write it only through that path, and leave your edits uncommitted: the sync commits and pushes them.

## Recall

- A session starts with the main index, `MEMORY.md`, and the index of the repo it works in, `projects/<repo>/INDEX.md`. `<repo>` is the last part of the checkout's `origin` URL. Read an index yourself when your harness did not load it.
- Search before you research a fact about me, my machines, my tools, or a repo: `grep -ril --exclude-dir=.git <term> ~/.agents/memory`.
- A memory is true as of when it was written. Check a file, flag, or command it names before you act on it, and fix the memory when it is wrong.

## Save

Save what recurs and a future agent could not find by looking: a correction or a preference from me, a trap that cost time, a decision and its reason, or where outside information lives. A preference or decision for one pull request, ticket, or task stays in that work, unless I state it as a rule for how I work everywhere. A choice you made is never a rule.

- Update the memory that covers a fact before you add another. Delete a memory that turned out wrong.
- Write one memory per file. Put a memory about one technology in `tech/<technology>/`, a memory about one repo in `projects/<repo>/`, and a general one at the top.
- Start each file with frontmatter, then the fact:

  ```markdown
  ---
  name: <short-kebab-case-slug>
  description: <one line, used to decide relevance>
  metadata:
    type: user | feedback | project | reference
  ---
  ```

  The types: `user` is a fact about me; `feedback` is a correction or preference from me, with its reason; `project` is a fact about ongoing work that the code does not show; `reference` is where outside information lives. Any type can live in any folder.

- Add one line, `- [Title](path) — hook`, to the index of its folder. A repo memory goes in `projects/<repo>/INDEX.md`, with a path relative to that folder. Any other memory goes in `MEMORY.md` under `## General` or `## tech/<technology>`. A new repo index gets its own line in `MEMORY.md` under `## Repositories`.
- After you edit an index, run `hedge dream budget ~/.agents/memory` and fix what it says about your files. An index over its limit loses its last lines at startup, and a `MEMORY.md` that grows past 180 lines stops the sync.
- Name where a secret lives, never its value. A secret in a memory stops the sync until you remove it.

## Sync

When your edits do not reach another machine, `~/.local/state/hedge/jobs/memory-sync.log` names what stopped the sync. After two machines edit the same memory:

- An index keeps both machines' lines. When it holds two versions of one line, keep one.
- In any other file, the machine that syncs last wins. The version it replaced goes to `.conflicts/` in the memory, as a `.lost` file that names the file it came from. Merge what it has into that file, then delete it.
