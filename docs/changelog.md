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
- The build refuses an unknown key at any level.

## Add a release

A recurring job, or a person, adds a release this way:

1. Pin the head of `origin/main`. The release covers the range
   `(last throughCommit, pinned head]`.
2. Check that the last `throughCommit` is an ancestor of the pinned head.
   When it is not, stop and ask a person.
3. Leave out commits that change only `changelog/`.
4. When an open changelog pull request already exists, continue it. Do not
   open a second one.
5. When nothing notable landed, do nothing: make no branch and no pull
   request, and keep the cursor where it is.
6. Otherwise, write one new `changelog/YYYY-MM-DD.json` and open a pull
   request.

A release pull request changes data only. It adds files under `changelog/`
and never edits `page/`, `scripts/`, or the styles. A change to the page
goes in its own pull request.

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
