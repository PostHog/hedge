import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../src/testing/git.ts";
import { closePages, parsePage } from "../src/testing/page-dom.ts";
import { fmtEmphasis, formatChangelogDate, isCalendarDate, parseChangelogEntry, type ChangelogEntry } from "../page/changelog.ts";
import { changelogArtFiles, loadChangelog } from "./changelog.ts";

const engineRoot = join(import.meta.dir, "..");
const temp = tempDirs();
afterEach(() => temp.cleanup());
afterAll(closePages);

const commit = "0123456789abcdef0123456789abcdef01234567";

const highlight = (overrides: Record<string, unknown> = {}) => ({ slug: "slack", tag: "Slack", title: "Tag @Hedge in Slack", summary: "Your hub starts a thread.", hog: "slack-hog.png", prs: [12], ...overrides });

const entry = (overrides: Record<string, unknown> = {}) => ({ throughCommit: commit, title: "A release", summary: "Two highlights.", hog: "cover-hog.png", highlights: [highlight()], ...overrides });

function engineWith(files: Record<string, unknown>, art = ["cover-hog.png", "slack-hog.png"]) {
  const root = temp.make();
  mkdirSync(join(root, "changelog"));
  mkdirSync(join(root, "page/art"), { recursive: true });
  for (const file of art) writeFileSync(join(root, "page/art", file), "png");
  for (const [name, body] of Object.entries(files)) writeFileSync(join(root, "changelog", name), typeof body === "string" ? body : JSON.stringify(body));
  return root;
}

const problemOf = (raw: unknown, date = "2026-12-08") => {
  try {
    parseChangelogEntry(date, raw);
    return "parsed";
  } catch (error) {
    return (error as Error).message;
  }
};

describe("the changelog of the engine", () => {
  test("the first release loads from changelog/2026-12-08.json with eight highlights, four fixes, and art that page/art holds", () => {
    const entries = loadChangelog(engineRoot);
    const first = entries.find((item) => item.date === "2026-12-08")!;
    expect([first.throughCommit, first.title, first.hog]).toEqual(["6e0377cf95b0f90717261643af54da817b9770ff", "Slack, Mac setup, and tighter review loops", "desk-hog.png"]);
    expect(first.highlights.map((item) => item.slug)).toEqual(["slack", "machines", "sliders", "reviews", "build", "cost", "packs", "learn"]);
    expect(first.fixes?.map((fix) => fix.prs)).toEqual([[386, 387], [495, 611], [574], [646]]);
    expect(changelogArtFiles([first])).toContain("robot-hog.png");
  });
});

describe("loading changelog files", () => {
  test("a folder without changelog/ has no releases", () => {
    expect(loadChangelog(temp.make())).toEqual([]);
  });

  test("releases come newest first, whatever order the folder lists them in", () => {
    const root = engineWith({ "2026-11-01.json": entry(), "2026-12-22.json": entry(), "2026-12-08.json": entry(), "notes.md": "not a release" });
    expect(loadChangelog(root).map((item) => item.date)).toEqual(["2026-12-22", "2026-12-08", "2026-11-01"]);
  });

  test("a file name that is not a calendar date stops the load", () => {
    for (const name of ["2026-02-31.json", "2026-13-01.json", "latest.json", "2026-1-08.json"]) expect(() => loadChangelog(engineWith({ [name]: entry() }))).toThrow(`changelog/${name}: name each release YYYY-MM-DD.json`);
  });

  test("a file that is not JSON names the file", () => {
    expect(() => loadChangelog(engineWith({ "2026-12-08.json": "{ not json" }))).toThrow("changelog/2026-12-08.json:");
  });

  test("art that is missing, outside page/art, or a symlink stops the load", () => {
    expect(() => loadChangelog(engineWith({ "2026-12-08.json": entry({ hog: "gone-hog.png" }) }))).toThrow("page/art has no plain file gone-hog.png");
    expect(() => loadChangelog(engineWith({ "2026-12-08.json": entry({ hog: "../secret.png" }) }))).toThrow("hog must be a PNG file name in page/art");
    const root = engineWith({ "2026-12-08.json": entry({ hog: "linked-hog.png" }) });
    symlinkSync(join(root, "page/art/slack-hog.png"), join(root, "page/art/linked-hog.png"));
    expect(() => loadChangelog(root)).toThrow("page/art has no plain file linked-hog.png");
  });

  test("a symlinked release file, changelog folder, or art folder stops the load", () => {
    const linkedFile = engineWith({ "2026-12-08.json": entry() });
    symlinkSync(join(linkedFile, "changelog/2026-12-08.json"), join(linkedFile, "changelog/2026-12-22.json"));
    expect(() => loadChangelog(linkedFile)).toThrow("changelog/2026-12-22.json must be a plain file, not a symlink");
    const elsewhere = engineWith({ "2026-12-08.json": entry() });
    const linkedChangelog = engineWith({});
    rmSync(join(linkedChangelog, "changelog"), { recursive: true });
    symlinkSync(join(elsewhere, "changelog"), join(linkedChangelog, "changelog"));
    expect(() => loadChangelog(linkedChangelog)).toThrow("changelog must be a real folder, not a symlink");
    const linkedArt = engineWith({ "2026-12-08.json": entry() }, []);
    rmSync(join(linkedArt, "page/art"), { recursive: true });
    symlinkSync(join(elsewhere, "page/art"), join(linkedArt, "page/art"));
    expect(() => loadChangelog(linkedArt)).toThrow("page/art must be a real folder, not a symlink");
  });
});

describe("parsing a changelog entry", () => {
  test("a valid entry keeps its optional fields and takes its date from the file name", () => {
    const raw = entry({ highlights: [highlight({ bullets: ["One `code` line."], command: "/slack-pair", link: { label: "Pair", to: "slack/", fallbackTo: "start/#how-it-works" } })], fixes: [{ text: "A fix.", prs: [3, 4] }] });
    const parsed = parseChangelogEntry("2026-12-08", raw);
    expect(parsed).toEqual({ date: "2026-12-08", ...raw } as ChangelogEntry);
  });

  test("a version is optional and must be a release tag", () => {
    expect(parseChangelogEntry("2026-12-08", entry({ version: "v1.2.3" })).version).toBe("v1.2.3");
    for (const version of ["1.2.3", "v1.2", "v1.2.3-rc1", "latest", ""]) expect([version, problemOf(entry({ version }))]).toEqual([version, "changelog/2026-12-08.json: version must be a release tag such as v1.2.3"]);
  });

  test("a date inside the JSON is refused, since the file name owns the date", () => {
    expect(problemOf(entry({ date: "2026-12-08" }))).toBe("changelog/2026-12-08.json: the entry has unknown keys: date");
  });

  test("unknown keys are refused at every level", () => {
    expect(problemOf(entry({ extra: 1 }))).toContain("the entry has unknown keys: extra");
    expect(problemOf(entry({ highlights: [highlight({ hero: "slack" })] }))).toContain("highlights[0] has unknown keys: hero");
    expect(problemOf(entry({ highlights: [highlight({ link: { label: "Pair", to: "slack/", href: "x" } })] }))).toContain("highlights[0].link has unknown keys: href");
    expect(problemOf(entry({ fixes: [{ text: "A fix.", prs: [1], why: "x" }] }))).toContain("fixes[0] has unknown keys: why");
  });

  test("bad shapes are refused with the field they come from", () => {
    const cases: Array<[unknown, string]> = [
      [[], "the entry must be an object"],
      [null, "the entry must be an object"],
      [entry({ throughCommit: "6e0377cf" }), "throughCommit must be a full 40-character lowercase commit SHA"],
      [entry({ throughCommit: commit.toUpperCase() }), "throughCommit must be"],
      [entry({ title: " padded" }), "title must be a non-empty trimmed string"],
      [entry({ summary: "" }), "summary must be a non-empty trimmed string"],
      [entry({ highlights: [] }), "highlights must be a non-empty list"],
      [entry({ highlights: [highlight({ slug: "Slack_Pair" })] }), "highlights[0].slug must be kebab-case"],
      [entry({ highlights: [highlight(), highlight({ title: "Again" })] }), "highlights repeat the slug slack"],
      [entry({ highlights: [highlight({ prs: [] })] }), "highlights[0].prs must be a non-empty list"],
      [entry({ highlights: [highlight({ prs: [0] })] }), "highlights[0].prs[0] must be a pull request number"],
      [entry({ highlights: [highlight({ prs: [1.5] })] }), "highlights[0].prs[0] must be a pull request number"],
      [entry({ highlights: [highlight({ prs: ["12"] })] }), "highlights[0].prs[0] must be a pull request number"],
      [entry({ highlights: [highlight({ bullets: ["ok", ""] })] }), "highlights[0].bullets[1] must be a non-empty trimmed string"],
      [entry({ highlights: [highlight({ command: "" })] }), "highlights[0].command must be a non-empty trimmed string"],
      [entry({ highlights: [highlight({ hog: "art/slack-hog.png" })] }), "highlights[0].hog must be a PNG file name in page/art"],
      [entry({ highlights: [highlight({ hog: "slack-hog.svg" })] }), "highlights[0].hog must be a PNG file name in page/art"],
      [entry({ highlights: [highlight({ link: { to: "slack/" } })] }), "highlights[0].link misses keys: label"],
      [entry({ fixes: [{ text: "A fix.", prs: [] }] }), "fixes[0].prs must be a non-empty list"],
      [entry({ fixes: [] }), "fixes must be a non-empty list"],
    ];
    for (const [raw, problem] of cases) expect([problem, problemOf(raw).includes(problem)]).toEqual([problem, true]);
    expect(problemOf(entry(), "2026-02-31")).toContain("the file name must be a calendar date");
  });

  test("a link must be a relative site route: no scheme, no root path, no protocol-relative URL, no way up", () => {
    for (const to of ["javascript:alert(1)", "https://example.com/", "//example.com/", "/slack/", "../slack/", "slack/../../x/", "slack\\x/", "", " slack/", "slack", "slack/?x=1", "#top", "data:text/html,x", "JAVASCRIPT:x", "./", "."]) {
      expect([to, problemOf(entry({ highlights: [highlight({ link: { label: "Go", to } })] })).includes("highlights[0].link.to must be a relative site route")]).toEqual([to, true]);
    }
    expect(problemOf(entry({ highlights: [highlight({ link: { label: "Go", to: "learn/", fallbackTo: "//x/" } })] }))).toContain("highlights[0].link.fallbackTo must be a relative site route");
    for (const to of ["slack/", "start/#how-it-works", "learn/", "packs/pull-requests/"]) expect([to, problemOf(entry({ highlights: [highlight({ link: { label: "Go", to, fallbackTo: to } })] }))]).toEqual([to, "parsed"]);
  });
});

describe("changelog helpers", () => {
  test("calendar dates round-trip through UTC and print without a time zone shift", () => {
    expect(["2026-12-08", "2024-02-29", "2026-02-31", "2026-13-01", "2025-02-29", "2026-12-8", "2026-12-08T00:00"].map(isCalendarDate)).toEqual([true, true, false, false, false, false, false]);
    expect(["2026-12-08", "2027-01-01", "2026-12-31"].map(formatChangelogDate)).toEqual(["Dec 8, 2026", "Jan 1, 2027", "Dec 31, 2026"]);
    expect(() => formatChangelogDate("2026-02-31")).toThrow("not a calendar date");
  });

  test("emphasis escapes all HTML first, keeps inline code literal, and marks only non-space-bounded stars", () => {
    const shown = (text: string) => {
      const paragraph = parsePage(`<p>${fmtEmphasis(text)}</p>`, "https://site.test/").document.querySelector("p")!;
      return [paragraph.textContent, [...paragraph.querySelectorAll("*")].map((element) => `${element.tagName.toLowerCase()}:${element.textContent}`)];
    };
    expect(shown("A *base read budget* and `hedge cost prs`.")).toEqual(["A base read budget and hedge cost prs.", ["em:base read budget", "code:hedge cost prs"]]);
    expect(shown("<script>alert('x')</script> & *<b>bold</b>*")).toEqual(["<script>alert('x')</script> & <b>bold</b>", ["em:<b>bold</b>"]]);
    expect(shown("`a *b* c` and *d*")).toEqual(["a *b* c and d", ["code:a *b* c", "em:d"]]);
    expect(shown("2 * 3 * 4, ** and * spaced *")).toEqual(["2 * 3 * 4, ** and * spaced *", []]);
    expect(shown('`"><img src=x onerror=alert(1)>` "quoted" \'single\'')).toEqual(['"><img src=x onerror=alert(1)> "quoted" \'single\'', ['code:"><img src=x onerror=alert(1)>']]);
  });
});

describe("parsing a scene", () => {
  const sceneProblem = (scene: unknown) => problemOf(entry({ highlights: [highlight({ scene })] }));
  const chat = { kind: "chat", channel: "team-web", views: [{ label: "Private", messages: [{ sender: "Sam", avatar: "S", text: "@Hedge help" }] }] };
  const sliders = { kind: "stops", mode: "sliders", tracks: [{ label: "Mode", hint: "how much", defaultIndex: 1, stops: [{ label: "Auto", detail: "Decides." }, { label: "Full", detail: "Merges." }] }] };
  const cap = { kind: "stops", mode: "cap", steps: ["Read 1", "Read 2", "Read 3"], levels: [{ label: "Low", cap: 1, detail: "One." }, { label: "High", cap: 2, detail: "Two." }], defaultIndex: 0, doneLabel: "Done" };
  const list = { kind: "list", rows: [{ title: "PR 1" }], modes: [{ label: "draft PR", note: "Holds.", states: [{ tone: "muted", text: "draft" }] }, { label: "ship it", note: "Merges.", states: [{ tone: "ok", text: "merged" }] }], defaultIndex: 1 };
  const valid = [
    chat,
    { kind: "nodes", center: { title: "Your Mac", sub: "Starts here" }, targets: [{ title: "VM", sub: "cloud VM", detail: "Over SSH." }, { title: "Home", sub: "server", detail: "Over SSH." }] },
    sliders,
    cap,
    list,
    { kind: "list", tiles: [{ label: "Base" }, { label: "yours", accent: true }], panelLabel: "Source gate", checks: ["Checked"], badge: { tone: "ok", text: "Approved" } },
    { kind: "bars", heading: "Cost per PR", caption: "Example shape", rows: [{ label: "a", width: 5 }, { label: "b", width: 100, tone: "orange" }] },
    { kind: "preview", url: "example.test", headline: "Hello", cta: { label: "Start", to: "start/" }, cards: [{ eyebrow: "Lesson 1", title: "Tour", link: { to: "learn/tour/", fallbackTo: "start/#how-it-works" } }] },
  ];

  test("each of the six scene kinds parses and keeps its fields", () => {
    for (const scene of valid) expect(parseChangelogEntry("2026-12-08", entry({ highlights: [highlight({ scene })] })).highlights[0]!.scene).toEqual(scene as never);
  });

  test("an unknown kind or mode, an extra key, and an empty or oversized list are refused with the field they come from", () => {
    const cases: Array<[unknown, string]> = [
      ["chat", "highlights[0].scene must be an object"],
      [{ kind: "video" }, "highlights[0].scene.kind must be one of chat, nodes, stops, list, bars, preview"],
      [{ ...sliders, mode: "dial" }, "highlights[0].scene.mode must be one of sliders, cap"],
      [{ ...chat, html: "<b>x</b>" }, "highlights[0].scene has unknown keys: html"],
      [{ ...chat, tracks: [] }, "highlights[0].scene has unknown keys: tracks"],
      [{ ...chat, views: [{ ...chat.views[0], messages: [{ ...chat.views[0]!.messages[0], onclick: "x" }] }] }, "highlights[0].scene.views[0].messages[0] has unknown keys: onclick"],
      [{ ...chat, views: [] }, "highlights[0].scene.views must be a non-empty list"],
      [{ ...chat, views: [chat.views[0], chat.views[0], chat.views[0]] }, "highlights[0].scene.views must hold 1 to 2 items"],
      [{ ...sliders, tracks: [{ ...sliders.tracks[0], stops: [] }] }, "highlights[0].scene.tracks[0].stops must be a non-empty list"],
      [{ ...sliders, tracks: [{ ...sliders.tracks[0], defaultIndex: 2 }] }, "highlights[0].scene.tracks[0].defaultIndex must name one of the 2 options"],
      [{ ...sliders, tracks: [{ ...sliders.tracks[0], defaultIndex: -1 }] }, "highlights[0].scene.tracks[0].defaultIndex must be a whole number from 0 to 4"],
      [{ ...cap, levels: [{ label: "Low", cap: 3, detail: "All." }, cap.levels[1]] }, "highlights[0].scene.levels[0].cap must stop before the last step"],
      [{ ...cap, defaultIndex: 2 }, "highlights[0].scene.defaultIndex must name one of the 2 options"],
      [{ ...list, modes: [list.modes[0], { ...list.modes[1], states: [] }] }, "highlights[0].scene.modes[1].states must be a non-empty list"],
      [{ ...list, rows: [{ title: "PR 1" }, { title: "PR 2" }] }, "highlights[0].scene.modes[0].states must hold one state for each row"],
      [{ ...list, modes: [{ ...list.modes[0], states: [{ tone: "red", text: "x" }] }, list.modes[1]] }, "highlights[0].scene.modes[0].states[0].tone must be one of ok, warn, info, muted"],
      [{ kind: "list" }, "highlights[0].scene misses keys: rows"],
      [{ kind: "list", tiles: [{ label: "Base", accent: "yes" }], checks: ["Checked"] }, "highlights[0].scene.tiles[0].accent must be true when set"],
      [{ kind: "list", tiles: [{ label: "Base" }] }, "highlights[0].scene misses keys: checks"],
      [{ ...list, checks: ["Checked"], badge: { tone: "ok", text: "Approved" } }, "highlights[0].scene has unknown keys: checks, badge"],
      [{ kind: "list", rows: [{ title: "PR 1" }], badge: { tone: "ok", text: "Approved" } }, "highlights[0].scene has unknown keys: badge"],
      [{ kind: "list", rows: [{ title: "PR 1" }], panelLabel: "Say where it stops" }, "highlights[0].scene.panelLabel needs modes, because it names the mode choice"],
      [{ kind: "list", tiles: [{ label: "Base" }], checks: ["Checked"], rows: [{ title: "PR 1" }] }, "highlights[0].scene has unknown keys: rows"],
      [{ ...list, modes: [list.modes[0], { ...list.modes[1], states: Array(6).fill({ tone: "ok", text: "x" }) }] }, "highlights[0].scene.modes[1].states must hold 1 to 5 items"],
      [{ ...chat, views: [{ ...chat.views[0], messages: Array(7).fill(1) }] }, "highlights[0].scene.views[0].messages must hold 1 to 6 items"],
      [{ ...valid[6], rows: [{ label: "a", width: 4 }] }, "highlights[0].scene.rows[0].width must be a whole number from 5 to 100"],
      [{ ...valid[6], rows: [{ label: "a", width: 101 }] }, "highlights[0].scene.rows[0].width must be a whole number from 5 to 100"],
      [{ ...valid[6], rows: [{ label: "a", width: 50.5 }] }, "highlights[0].scene.rows[0].width must be a whole number from 5 to 100"],
      [{ ...chat, channel: " padded" }, "highlights[0].scene.channel must be a non-empty trimmed string"],
    ];
    for (const [scene, problem] of cases) expect([problem, sceneProblem(scene)]).toEqual([problem, `changelog/2026-12-08.json: ${problem}`]);
  });

  test("a link inside a preview passes the same route check as a card link", () => {
    for (const to of ["javascript:alert(1)", "https://example.com/", "//example.com/", "/start/", "../start/", "./"]) {
      expect([to, sceneProblem({ kind: "preview", url: "x", headline: "y", cta: { label: "Go", to } })]).toEqual([to, "changelog/2026-12-08.json: highlights[0].scene.cta.to must be a relative site route, such as slack/ or start/#how-it-works"]);
      expect([to, sceneProblem({ kind: "preview", url: "x", headline: "y", cards: [{ eyebrow: "a", title: "b", link: { to: "learn/", fallbackTo: to } }] })]).toEqual([to, "changelog/2026-12-08.json: highlights[0].scene.cards[0].link.fallbackTo must be a relative site route, such as slack/ or start/#how-it-works"]);
    }
    expect(sceneProblem({ kind: "preview", url: "x", headline: "y", cta: { label: "Go", to: "start/", href: "https://example.com/" } })).toContain("highlights[0].scene.cta has unknown keys: href");
    expect(sceneProblem({ kind: "preview", url: "x", headline: "y", cards: [{ eyebrow: "a", title: "b", link: { label: "Unused", to: "start/" } }] })).toContain("highlights[0].scene.cards[0].link has unknown keys: label");
  });
});
