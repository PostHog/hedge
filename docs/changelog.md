# The changelog page

The site has a `/changelog/` page. It shows the biggest changes to Hedge, one
card for each highlight, with the pull requests behind it.

## Three places that say what changed

| Place | Who reads it | What it holds |
| --- | --- | --- |
| `/changelog/` | People who visit the site | A few curated highlights and notable fixes for each release |
| `CHANGELOG.md` | People who want every change | Every notable change, written when it merges |
| `src/whats-new.ts` | Agents on a machine | The headings that `CHANGELOG.md` gained since the person last heard, named once at the start of a new session |

The page links the full `CHANGELOG.md` on GitHub. It does not replace it.

## The format of CHANGELOG.md

`CHANGELOG.md` follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
newest first:

- `## [Unreleased]` is at the top. Add each new entry there as a `### `
  heading, the first under it.
- Each release below it has a `## [YYYY-MM-DD]` heading, the date of its
  `changelog/YYYY-MM-DD.json`. A release with a real tag has
  `## [vX.Y.Z] - YYYY-MM-DD`. Never make a `v*` tag only for the changelog,
  because `hedge update` follows `vX.Y.Z` tags.
- Under each `### ` heading of a release, one line names the date, the pull
  request, and the commit that merged it on `main`:
  `_YYYY-MM-DD · [#N](<pull request URL>) · [<short SHA>](<commit URL>)_`.
  `## [v0.1.0]` keeps its first text and has no such lines.
- The reference links at the bottom compare each release with the one before
  it. A window uses the `throughCommit` of its file. `[Unreleased]` compares
  the newest release with `HEAD`. `[v0.1.0]` links to the `v0.1.0-engine-core`
  tree.
- Never change the text of a `### ` heading. `src/whats-new.ts` reads the
  headings, and a changed heading counts as a new entry on every machine.

`scripts/changelog-md.test.ts` checks this format.

## One file for each release

Each release is one file, `changelog/YYYY-MM-DD.json`. The file name owns the
date: the build refuses a file whose name is not a calendar date, and it
refuses a `date` key inside the file. The build also refuses a symlinked release
file, and a symlinked `changelog/`, `page/`, or `page/art/` folder. The build reads every file, checks it,
and shows the releases newest first.

```json
{
  "throughCommit": "<40-character commit SHA on main>",
  "title": "Slack, Mac setup, and tighter review loops",
  "summary": "Eight highlights from Nov 24 to Dec 8, 2026, plus four notable fixes.",
  "hog": "desk-hog.png",
  "highlights": [
    {
      "slug": "slack",
      "tag": "Slack",
      "title": "Tag @Hedge in Slack",
      "summary": "Your hub starts a T3 Code thread and can post *live updates* back.",
      "bullets": ["Tag `@Hedge` again in the same Slack thread."],
      "hog": "phone-pair-hogs.png",
      "prs": [545, 596],
      "link": { "label": "Pair your hub", "to": "slack/" },
      "command": "/slack-pair"
    }
  ],
  "fixes": [{ "text": "Slack replies render Markdown cleanly.", "prs": [646] }]
}
```

- `version` is optional. Set it only when a release tag such as `v1.2.3`
  exists for this release, because `hedge update` reads `v*` tags. The cover
  shows it before the date.
- `throughCommit` is the last commit on `main` that the release covers. It is
  inclusive: the release covers that commit and every commit before it that
  the earlier release did not cover.
- `slug` is kebab-case and unique in its release. The card's anchor is
  `#<date>-<slug>`, so two releases can use the same slug.
- `hog` names a PNG file in `page/art/`. Use only the files that are there.
  Never draw, change, or generate a hedgehog.
- `prs` holds pull request numbers of the engine repository.
- `link.to` is a folder route of the site that ends in `/`, with an
  optional `#anchor`, such as `slack/` or `start/#how-it-works`. A link to a
  page the build does not make, or to an anchor that page does not have,
  stops the build.
- `link.fallbackTo` is a second route for builds without that page. A build
  without `--lesson-media` has no `learn/` pages, so a link to `learn/` needs
  a fallback. The site tests check both builds.
- `command` shows as plain code that a person can select. It has no copy
  button.
- In `summary`, `bullets`, and `fixes`, `` `code` `` shows as code and
  `*words*` shows as emphasis. The page escapes all other HTML.
- `scene` is optional. It adds a small picture to the right of the card
  text. See [Scenes](#scenes).
- The build refuses an unknown key at any level.

## Scenes

A highlight can have one `scene`. The page draws it next to the card text on
a wide screen, and under the text on a narrow screen. A card without a scene
keeps the plain layout.

Each scene is data. It holds no HTML: the page escapes all text, and
`` `code` `` and `*words*` work as in `summary`. The controls in a scene are
native radio buttons and `<details>` elements. They work without JavaScript,
with the keyboard and with touch, and they send no analytics events. They
change nothing outside the page.

There are six kinds. Pick one with `scene.kind`:

| `kind` | Shows | Keys |
| --- | --- | --- |
| `chat` | A chat thread, such as a Slack channel. With two views, radio buttons switch between them. | `channel`, `views` (1 to 2): `label`, `note?`, `messages` (1 to 6): `sender`, `avatar`, `text`, `badge?`, `tone?` (`user` or `bot`), `status?`, `reply?` (`true` indents the message as a thread reply) |
| `nodes` | One machine in the middle, joined by dashed lines to 2 to 4 others. Each other machine opens to show its `detail`. | `center`: `title`, `sub`; `targets` (2 to 4): `title`, `sub`, `detail` |
| `stops` with `mode: "sliders"` | 1 to 3 sliders. Each stop shows its `detail` under the slider. | `tracks`: `label`, `hint`, `defaultIndex`, `stops` (2 to 5): `label`, `detail` |
| `stops` with `mode: "cap"` | A row of steps with a stop wall. The chosen level moves the wall to after step `cap`, and strikes out the steps after it. | `steps` (2 to 8), `levels` (2 to 5): `label`, `cap`, `detail`; `defaultIndex`, `doneLabel`, `checks?` |
| `list` with `rows` | Rows with a status pill each. `modes` adds radio buttons that change every row's pill. | `rows` (1 to 5): `title`, `sub?`; `prompt?`: `prefix`, `text`; `modes?` (2 to 5): `label`, `note`, `states` (one for each row); `defaultIndex?`; `panelLabel?` (the label over the radio buttons, only with `modes`) |
| `list` with `tiles` | Tiles over a panel of checks, with an optional badge. | `tiles` (1 to 4): `label`, `accent?`; `checks`; `panelLabel?`; `badge?` |
| `bars` | Bars of different lengths, with no numbers. | `heading`, `caption`, `rows` (1 to 6): `label`, `width` (5 to 100), `tone?` (`yellow`, `orange`, `blue`, or `ok`); `badge?` |
| `preview` | A small browser window with a headline, a button, and up to three cards. | `url`, `headline`, `cta?`, `cards?` (1 to 3): `eyebrow`, `title`, `link?`: `to`, `fallbackTo?` |

- A `status` or `badge` with a tone is `{ "tone": "ok", "text": "merged" }`.
  The tone is `ok`, `warn`, `info`, or `muted`.
- `checks` holds 1 to 4 short lines, each with a check mark.
- `defaultIndex` counts from 0 and names the option that shows first.
- A `list` has either `rows` or `tiles`, never both. The build refuses
  `checks` or `badge` next to `rows`, and `panelLabel` next to `rows`
  without `modes`.
- `cta` in a `preview` is a link like `link`. A card `link` has no `label`,
  because the card shows its `title`. Both get the same route check, the same
  `fallbackTo`, and the same `#anchor` check as `link`.
- In a browser without `:has()`, a scene shows only its default state, and its
  radio buttons are hidden.
- `bars` shows a shape, never real spend. Use made-up rows, and say so in
  `caption`.

## Add a release

A recurring job, or a person, adds a release this way:

1. Pin the head of `origin/main`. The release covers the range
   `(last throughCommit, pinned head]`.
2. Check that the last `throughCommit` is an ancestor of the pinned head.
   When it is not, stop and ask a person.
3. Leave out commits that change only `changelog/` or `CHANGELOG.md`.
4. When an open changelog pull request already exists, continue it. Do not
   open a second one.
5. When nothing notable landed, do nothing: make no branch and no pull
   request, and keep the cursor where it is.
6. Otherwise, write one new `changelog/YYYY-MM-DD.json`.
7. In `CHANGELOG.md`, move the entries of the range from `## [Unreleased]`
   to a new `## [YYYY-MM-DD]` section, give each its date, pull request, and
   commit line, and update the reference links. Then open a pull request.

A release pull request changes data only. It adds files under `changelog/`,
edits `CHANGELOG.md`, and never edits `page/`, `scripts/`, or the styles. For a scene, reuse one of
the six `scene.kind` values, or leave `scene` out. Never add a new
`scene.kind` in a release pull request. A change to the page goes in its own
pull request.

## Check each release before you open the pull request

- Every pull request number exists and merged in the range.
- Every `hedge <command>` and `/<skill>` exists at the pinned commit.
- Every term matches `GLOSSARY.md`.
- The text is in simplified technical English.
- The text is safe for a public repository. Say "your hub", and never name a
  private hostname or a private repository. Leave out customer data, internal
  numbers, real spend, and secrets.
- `bun run test` passes, and the built `/changelog/` page looks right in a
  browser.
