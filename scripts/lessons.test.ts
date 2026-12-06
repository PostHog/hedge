import { beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { captions, parseLesson, type Lesson } from "../page/lessons.ts";
import { loadPacks } from "../src/pack/manifest.ts";
import { builtLesson, lessonMedia, testVoice, tourSource } from "../src/testing/lessons.ts";
import { buildSite, type SiteFiles } from "./build-page.ts";
import { knownNames, lessonProblems, loadLessons, loadVoice, type Names } from "./lessons.ts";

const root = join(import.meta.dir, "..");
let names: Names;
let site: SiteFiles;
beforeAll(async () => {
  names = knownNames(await loadPacks(root), loadLessons(root));
  site = await buildSite({ audience: "public", lessons: [builtLesson("tour", tourSource.replace("for: Anyone who starts.", "for: Anyone who starts.\nnext: tour"))], lessonMedia });
});

const withText = (text: string) => parseLesson("probe", `---\ntitle: Probe\nshelf: build\nfor: Tests.\nafter: Nothing.\n---\n\n## One\n\n${text}\n`);
const page = (path: string) => site[path] as string;

describe("lessons", () => {
  test("every lesson in the repository names only commands, skills, packs, and lessons that exist, and its cut matches its narration", () => {
    const lessons = loadLessons(root);
    expect(lessons.map((lesson) => lesson.id)).toContain("what-hedge-is");
    expect(lessons.flatMap((lesson) => lessonProblems(lesson, names, loadVoice(root)))).toEqual([]);
  });

  test("a lesson comes after every lesson whose next link names it, a chain stays together, and a loop starts at its first name", () => {
    const ids = loadLessons(root).map((lesson) => lesson.id);
    expect(ids).toContain("build-your-first-feature");
    expect(ids.indexOf("what-hedge-is")).toBeGreaterThanOrEqual(0);
    expect(ids.indexOf("what-hedge-is")).toBeLessThan(ids.indexOf("build-your-first-feature"));
    const order = (links: [string, string?][]) => {
      const probe = mkdtempSync(join(tmpdir(), "lessons-"));
      try {
        mkdirSync(join(probe, "lessons"));
        for (const [id, next] of links) writeFileSync(join(probe, "lessons", `${id}.md`), `---\ntitle: Probe\nshelf: start\nfor: Tests.\nafter: Nothing.\n${next ? `next: ${next}\n` : ""}---\n\n## One\n\nA line.\n`);
        return loadLessons(probe).map((lesson) => lesson.id);
      } finally {
        rmSync(probe, { recursive: true, force: true });
      }
    };
    expect(order([["a-second"], ["m-alone"], ["z-first", "a-second"], ["loop-one", "loop-two"], ["loop-two", "loop-one"]])).toEqual(["m-alone", "z-first", "a-second", "loop-one", "loop-two"]);
    expect(order([["a", "c"], ["b", "c"], ["c"]])).toEqual(["a", "b", "c"]);
    expect(order([["a", "z"], ["b", "c"], ["c"], ["z"]])).toEqual(["a", "z", "b", "c"]);
    expect(order([["a", "c"], ["b", "a"], ["c", "b"]])).toEqual(["a", "c", "b"]);
    expect(order([["x", "a"], ["a", "b"], ["b", "a"]])).toEqual(["x", "a", "b"]);
  });

  test("the setup guide shows the first lesson at its first wait, from the site, and names only lessons that have a cut", () => {
    const guide = readFileSync(join(root, "SETUP.md"), "utf8");
    const named = [...guide.matchAll(/posthog\.github\.io\/hedge\/(?:learn|assets\/lessons)\/([a-z-]+)[/.]/g)].map(([, id]) => id!);
    expect(named).toContain("what-hedge-is");
    const built = loadLessons(root).filter((lesson) => lesson.cut).map((lesson) => lesson.id);
    expect(named.filter((id) => !built.includes(id))).toEqual([]);
  });

  test("the check fails a lesson that names a hedge command, a skill, a pack, or a next lesson that does not exist", () => {
    const known = withText("Run `hedge doctor`, then `hedge help`. Say `/qa-swarm`. Turn on the Slack pack and the Quality gates pack. The Memory pack keeps notes.");
    expect(lessonProblems(known, names, testVoice)).toEqual([]);
    const unknown: Lesson = { ...withText("Run `hedge teleport`. Say `/fly`. Turn on the Rocket pack. Use the Made Up Rocket Science pack. Enable the Node.js pack. The Mac opens T3 Code to set up the Slack pack."), next: "gone" };
    expect(lessonProblems(unknown, names, testVoice)).toEqual([
      "lessons/probe.md: names hedge teleport, which no command ships",
      "lessons/probe.md: names /fly, which no pack's skill ships",
      "lessons/probe.md: names the Rocket pack, which does not exist",
      "lessons/probe.md: names the Made Up Rocket Science pack, which does not exist",
      "lessons/probe.md: names the Node.js pack, which does not exist",
      "lessons/probe.md: next names lesson gone, which does not exist",
    ]);
  });

  test("a lesson may send the person to /learn-hedge for the next lesson and to /add-hedge-machine for another machine, which the Base pack ships", () => {
    expect(lessonProblems(withText("Say `/learn-hedge` for the next lesson. Say `/add-hedge-machine` to add a machine."), names, testVoice)).toEqual([]);
  });

  test("the check fails a cut whose narration, voice, chapters, or captions no longer match the lesson", () => {
    const built = builtLesson();
    expect(lessonProblems(built, names, testVoice)).toEqual([]);
    const edited = { ...built, chapters: [...built.chapters.slice(0, 1), { headline: "The second stop", text: "Run `hedge doctor` now." }] };
    expect(lessonProblems(edited, names, testVoice)).toEqual(["lessons/tour.md: the narration or the voice changed after its cut. Render the lesson again"]);
    expect(lessonProblems(built, names, JSON.stringify({ ...JSON.parse(testVoice), seed: 2 }))).toEqual(["lessons/tour.md: the narration or the voice changed after its cut. Render the lesson again"]);
    const short = { ...built, cut: { ...built.cut, chapters: [0], captions: [[0, 1] as [number, number]] } };
    expect(lessonProblems(short, names, testVoice)).toEqual(["lessons/tour.md: has 2 chapters, but its cut has 1", "lessons/tour.md: has 4 sentences, but its cut has 1 captions"]);
  });

  test("the voice that a cut is checked against comes from lessons/voice.json, and a missing file fails", () => {
    expect(loadVoice(root)).toBe(JSON.stringify(JSON.parse(readFileSync(join(root, "lessons", "voice.json"), "utf8"))));
    expect(() => loadVoice(join(root, "scripts"))).toThrow("voice.json");
  });

  test("the captions leave out code marks and escape the characters WebVTT reserves", () => {
    const lesson = builtLesson("tour", tourSource.replace("Run `hedge doctor` when something looks wrong.", "Type `<login>` & go."));
    expect(captions(lesson).split("\n\n").at(-1)).toBe("00:00:15.000 --> 00:00:19.000\nType &lt;login&gt; &amp; go.\n");
  });

  test("the check fails a cut whose chapter or caption times run backwards or past the end of the video", () => {
    const built = builtLesson();
    const problem = ["lessons/tour.md: its cut has chapter or caption times out of order or outside the video"];
    expect(lessonProblems({ ...built, cut: { ...built.cut, captions: [[0, 4], [9, 5], [10, 14], [15, 19]] } }, names, testVoice)).toEqual(problem);
    expect(lessonProblems({ ...built, cut: { ...built.cut, chapters: [0, 151] } }, names, testVoice)).toEqual(problem);
    expect(lessonProblems({ ...built, cut: { ...built.cut, chapters: [65, 0] } }, names, testVoice)).toEqual(problem);
    expect(lessonProblems({ ...built, cut: { ...built.cut, chapters: [null, 65] as unknown as number[] } }, names, testVoice)).toEqual(problem);
    expect(lessonProblems({ ...built, cut: { ...built.cut, captions: [[0, 4], [3, 9], [10, 14], [15, 19]] } }, names, testVoice)).toEqual(problem);
    expect(lessonProblems({ ...built, cut: { ...built.cut, captions: [[0, 4], [4, 9], [9, 14], [15, 19]] } }, names, testVoice)).toEqual([]);
  });

  test("the check fails a cut whose time or caption is not a number or a pair of numbers", () => {
    const built = builtLesson();
    const withCue = (cue: unknown) => lessonProblems({ ...built, cut: { ...built.cut, captions: [[0, 4], cue as [number, number], [10, 14], [15, 19]] } }, names, testVoice);
    for (const cue of [null, [5], { 0: 5, 1: 9, length: 2 }]) expect(withCue(cue)).toEqual(["lessons/tour.md: its cut has chapter or caption times out of order or outside the video"]);
  });

  test("a lesson source needs its front matter, a known shelf, and chapters with narration", () => {
    expect(() => parseLesson("bad", "## One\n\nText.")).toThrow("lessons/bad.md: starts with front matter between --- lines");
    expect(() => parseLesson("bad", tourSource.replace("shelf: start", "shelf: attic"))).toThrow("lessons/bad.md: shelf is one of start, build, live");
    expect(() => parseLesson("bad", tourSource.replace("title: The tour", "colour: red"))).toThrow('lessons/bad.md: unknown front matter line "colour: red"');
    expect(() => parseLesson("bad", tourSource.split("## ")[0]!)).toThrow("lessons/bad.md: needs chapters, each a ## headline over its narration");
  });

  test("the captions give each sentence of the narration its own cue, at the times of the cut", () => {
    expect(captions(builtLesson()).split("\n\n")).toEqual([
      "WEBVTT",
      "00:00:00.000 --> 00:00:04.000\nYou open the inbox.",
      "00:00:05.000 --> 00:00:09.000\nA card waits:",
      "00:00:10.000 --> 00:00:14.000\nyou answer it.",
      "00:00:15.000 --> 00:00:19.000\nRun hedge doctor when something looks wrong.\n",
    ]);
  });
});

describe("the lessons on the site", () => {
  test("the landing page plays only the first lesson, links the library from its band, and the start route plays the first lesson while setup runs", async () => {
    const second = { ...builtLesson("second", tourSource.replace("title: The tour", "title: The second lesson").replace("shelf: start", "shelf: build")), cut: builtLesson().cut };
    const landing = (await buildSite({ audience: "public", lessons: [builtLesson(), second], lessonMedia }))["index.html"] as string;
    const band = landing.match(/<section[^>]* id="watch"[\s\S]*?<\/section>/)![0];
    const resolved = (href: string) => new URL(href, "https://site.test/index.html").href;
    const textOf = (html: string) => [...`>${html}<`.matchAll(/>([^<]*)</g)].map((match) => match[1]).join("").trim();
    expect([...band.matchAll(/<(?:video|source)\b[^>]*\ssrc="([^"]*)"/g)].map((match) => resolved(match[1]!))).toEqual(["https://site.test/assets/lessons/tour.mp4"]);
    expect([...band.matchAll(/<a\b[^>]*\shref="([^"]*)"[^>]*>([\s\S]*?)<\/a>/g)].map((match) => [textOf(match[2]!), resolved(match[1]!)])).toEqual([["Read it as text", "https://site.test/learn/tour/"], ["All lessons", "https://site.test/learn/"]]);
    const targetsInMain: string[] = [];
    await new HTMLRewriter().on("main [href], main [src], main [poster]", { element: (element) => {
      for (const name of ["href", "src", "poster"]) {
        const value = element.getAttribute(name);
        if (value !== null) targetsInMain.push(new URL(value, "https://site.test/index.html").pathname);
      }
    } }).transform(new Response(landing)).text();
    expect(targetsInMain).toContain("/assets/lessons/tour.mp4");
    expect(targetsInMain.filter((path) => path.startsWith("/learn/second/") || path.startsWith("/assets/lessons/second."))).toEqual([]);
    const howItWorks = page("start/index.html").match(/<li class="step" id="how-it-works">[\s\S]*?<\/li>\s*<\/ol>/)![0];
    expect(howItWorks).toContain('<video class="clip" src="../assets/lessons/tour.mp4" poster="../assets/lessons/tour.jpg"');
  });

  test("a lesson page plays the video with its captions, lists the chapters at their times, prints the narration under each headline, and links the next lesson", () => {
    const html = page("learn/tour/index.html");
    expect(html).toContain('<video id="lesson-video" class="clip" src="../../assets/lessons/tour.mp4" poster="../../assets/lessons/tour.jpg"');
    expect(html).toContain('<track kind="captions" srclang="en" label="English" src="../../assets/lessons/tour.vtt">');
    expect([...html.matchAll(/data-seek="([\d.]+)"><span class="at">([^<]+)<\/span>([^<]+)</g)].map((match) => match.slice(1))).toEqual([
      ["0", "0:00", "The first stop"],
      ["65", "1:05", "The second stop"],
    ]);
    expect(html).toContain('<h3 id="chapter-2">The second stop</h3><p>Run <code>hedge doctor</code> when something looks wrong.</p>');
    expect(html).toContain('href="../tour/">Next lesson: The tour');
  });

  test("a build ships each lesson's video, poster and captions, and refuses media it cannot find", async () => {
    expect(Buffer.from(site["assets/lessons/tour.mp4"] as Uint8Array).equals(readFileSync(join(lessonMedia, "tour-take.mp4")))).toBe(true);
    expect(Buffer.from(site["assets/lessons/tour.jpg"] as Uint8Array).equals(readFileSync(join(lessonMedia, "tour-take.jpg")))).toBe(true);
    expect(site["assets/lessons/tour.vtt"]).toBe(captions(builtLesson()));
    expect(buildSite({ audience: "public", lessons: [builtLesson("gone")], lessonMedia })).rejects.toThrow(`lesson media gone-take.mp4 is missing from ${lessonMedia}. Download the lessons release first`);
  });

  test("without a built lesson, or without the lesson media, the site has no Learn link, no lesson band, and no lesson route", async () => {
    for (const bare of [await buildSite({ audience: "public", lessons: [], lessonMedia }), await buildSite({ audience: "public" })]) {
      expect(Object.keys(bare).filter((path) => path.startsWith("learn/") || path.startsWith("assets/lessons/"))).toEqual([]);
      expect(bare["index.html"]).not.toMatch(/learn\/|learn-h/);
    }
  });
});
