import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { main } from "../src/cli.ts";
import type { LoadedPack } from "../src/pack/types.ts";
import { profilePath } from "../src/setup/profile.ts";
import { engineRoot, fakeMachine, githubRepo, hedgeSetup, pushedAnswers, scripted } from "../src/setup/testing.ts";
import { cachedCheckout, isolateGit, sealCheckout, spawnGit, tempDirs } from "../src/testing/git.ts";
import { buildSite, type SiteFiles } from "../scripts/build-page.ts";
import { builtLesson, lessonMedia, withLessons } from "../src/testing/lessons.ts";
import { isShown } from "../src/testing/page-dom.ts";
import { faqTopics } from "./faq.ts";
import { t3Link } from "./prompt.ts";

isolateGit();
const temp = tempDirs();

const teamPack: LoadedPack = { dir: "/team/packs/acme", manifest: { schema: 1, name: "acme", summary: "A team pack." } };

let site: SiteFiles;
let teamSite: SiteFiles;
beforeAll(async () => {
  site = await buildSite({ ...withLessons(), audience: "public" });
  teamSite = await buildSite({ ...withLessons(), audience: "posthog", team: [teamPack] });
});

const open: Window[] = [];
afterEach(async () => {
  for (const window of open.splice(0)) await window.happyDOM.close();
  temp.cleanup();
});

async function namedHubWithTeam(packs: LoadedPack[]) {
  const home = temp.make("home-");
  expect((await hedgeSetup(home, ["--non-interactive", "--preset", "starter", "--plan", "claude"], [], fakeMachine(home))).code).toBe(0);
  const io = scripted([]);
  const hedge = (args: string[]) => main(args, { home, engineRoot, platform: "linux", print: io.terminal.print, terminal: io.terminal, apply: async () => 0, setup: { machine: fakeMachine(home).machine } });
  expect(await hedge(["hub", "here", "coder.hedge-hub"])).toBe(0);
  const source = join(home, ".local/share/hedge/sources/team");
  await cachedCheckout(source, { name: "team", repo: "PostHog/fleet-posthog", ref: "main" });
  for (const { manifest } of packs) {
    mkdirSync(join(source, "packs", manifest.name), { recursive: true });
    writeFileSync(join(source, "packs", manifest.name, "pack.json"), JSON.stringify(manifest));
  }
  await sealCheckout(source);
  const dir = profilePath(home);
  const file = JSON.parse(readFileSync(join(dir, "hedge.json"), "utf8"));
  writeFileSync(join(dir, "hedge.json"), JSON.stringify({ ...file, sources: [...file.sources, { name: "team", repo: "PostHog/fleet-posthog", ref: "main" }] }, null, 2) + "\n");
  await spawnGit(dir, "commit", "-q", "-am", "Team");
  await spawnGit(dir, "push", "-q");
  return { home, hedge, output: io.output };
}

const run = (hedge: (args: string[]) => Promise<number>, command: string) => hedge(command.split(" ").slice(1));

type Visit = { from?: Window; files?: SiteFiles; url?: string; motion?: "reduce" | "no-preference"; inView?: boolean };

function visit(path: string, { from, files = site, url = `https://hedge.test/hedge-engine/${path.replace(/index\.html$/, "")}`, motion = "no-preference", inView = false }: Visit = {}) {
  const window = new Window({ url, settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true, disableJavaScriptFileLoading: true, disableCSSFileLoading: true, device: { prefersReducedMotion: motion } } });
  open.push(window);
  if (inView) showEverything(window);
  if (from) carryStorage(from, window);
  window.document.addEventListener("click", (event) => {
    if ((event.target as unknown as Element).closest("a")) event.preventDefault();
  });
  window.document.write(files[path] as string);
  return window;
}

function showEverything(window: Window) {
  Object.assign(window, {
    IntersectionObserver: class {
      constructor(private readonly report: (entries: object[], observer: object) => void) {}
      observe(target: Element) {
        this.report([{ target, isIntersecting: true, intersectionRatio: 1 }], this);
      }
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
  });
}

function carryStorage(from: Window, to: Window) {
  for (const [source, target] of [
    [from.sessionStorage, to.sessionStorage],
    [from.localStorage, to.localStorage],
  ] as const) {
    for (let index = 0; index < source.length; index++) {
      const key = source.key(index)!;
      target.setItem(key, source.getItem(key)!);
    }
  }
}

const input = (window: Window, selector: string) => window.document.querySelector(selector) as unknown as HTMLInputElement;
const text = (window: Window, id: string) => window.document.getElementById(id)!.textContent;
const line = (window: Window, label: string) => text(window, "start-text").match(new RegExp(`^- ${label}: (.*)$`, "m"))?.[1];
const switchOf = (window: Window, pack: string) => input(window, `input[name="start:${pack}"]`);
const switches = (window: Window) => ["pull-requests", "orchestration", "communication", "memory", "guards"].filter((pack) => switchOf(window, pack).checked);
const selected = (window: Window) => [...window.document.querySelectorAll('input[name="pack"]')].flatMap((box) => ((box as unknown as HTMLInputElement).checked ? [(box as unknown as HTMLInputElement).value] : []));
const command = (window: Window) => text(window, "install-text").match(/^ {3}(hedge packs .*)$/m)?.[1];
const shown = (window: Window, id: string) => !(window.document.getElementById(id) as unknown as HTMLElement).hidden;
const copied = async (window: Window) => {
  (window.document.querySelector('[data-copy="install-text"]') as unknown as HTMLButtonElement).click();
  return window.navigator.clipboard.readText();
};
const t3Prompt = (window: Window, id: string) => new URL((window.document.getElementById(`${id}-t3`) as unknown as HTMLAnchorElement).href).searchParams.get("prompt");

describe("the start route in a browser", () => {
  const route = (hash = "") => visit("start/index.html", { url: `https://hedge.test/hedge-engine/start/${hash}` });
  const states = (window: Window) =>
    [...window.document.querySelectorAll("li.step")].map((step) => [step.id, (step as unknown as HTMLElement).hidden ? "hidden" : step.classList.contains("done") ? "done" : "open"]);
  const press = (window: Window, step: string, label: string) => {
    const control = [...window.document.querySelectorAll(`#${step} a, #${step} button`)].find((item) => item.textContent!.trim() === label) as unknown as HTMLElement;
    const box = control.closest("details");
    if (box) box.open = true;
    control.click();
    window.dispatchEvent(new window.HashChangeEvent("hashchange"));
  };
  const arrive = (window: Window) => window.dispatchEvent(new window.HashChangeEvent("hashchange"));
  const byHand = (window: Window, hash: string) => {
    window.location.hash = hash;
    arrive(window);
  };
  const skip = (window: Window) => {
    const link = window.document.querySelector(".skip") as unknown as HTMLElement;
    let followed = true;
    link.addEventListener("click", (event) => (followed = !event.defaultPrevented), { once: true });
    link.click();
    if (followed) window.location.hash = "#main";
  };
  const openOnly = (open: number) => ["download", "prompt", "how-it-works"].map((id, index) => [id, index < open ? "done" : index === open ? "open" : "hidden"]);
  const holdCopy = (window: Window) => {
    const held = { finish: () => {} };
    window.navigator.clipboard.writeText = () => new Promise<void>((resolve) => (held.finish = resolve));
    return held;
  };

  test("the Linux VM link of step 1 opens step 2 with the Linux VM panel open and its summary in focus, and so does an address that names the panel", () => {
    const window = route();
    press(window, "download", "Install it there with one line");
    const panel = (from: Window) => from.document.getElementById("linux") as unknown as HTMLDetailsElement;
    expect([states(window), panel(window).open, window.document.activeElement?.textContent]).toEqual([openOnly(1), true, "Start on a Linux VM instead"]);
    const cold = route("#linux");
    expect([states(cold), panel(cold).open]).toEqual([openOnly(1), true]);
  });

  test("an address that does not decode opens step 1, and the Linux VM line still copies", async () => {
    const window = route("#%");
    expect(states(window)).toEqual(openOnly(0));
    press(window, "download", "Install it there with one line");
    press(window, "prompt", "Copy");
    await Promise.resolve();
    expect(await window.navigator.clipboard.readText()).toBe(text(window, "by-hand-text"));
  });

  test("opens on step 1 alone", () => {
    expect(states(route())).toEqual([["download", "open"], ["prompt", "hidden"], ["how-it-works", "hidden"]]);
  });

  test("Download and I already have it each open step 2, and step 1 shrinks to its title with a way back", () => {
    for (const label of ["Download", "I already have it"]) {
      const window = route();
      press(window, "download", label);
      expect([label, window.location.hash, states(window)]).toEqual([label, "#prompt", [["download", "done"], ["prompt", "open"], ["how-it-works", "hidden"]]]);
    }
  });

  const settled = async (window: Window) => {
    for (let turn = 0; turn < 5; turn++) await Promise.resolve();
    window.dispatchEvent(new window.HashChangeEvent("hashchange"));
  };

  test("Copy prompt, Open in T3 Code, and the Copy of the line by hand each open step 3", async () => {
    for (const label of ["Copy prompt", "Open in T3 Code", "Copy"]) {
      const window = route("#prompt");
      press(window, "prompt", label);
      await settled(window);
      expect([label, window.location.hash, states(window)]).toEqual([label, "#how-it-works", [["download", "done"], ["prompt", "done"], ["how-it-works", "open"]]]);
    }
    const window = route("#prompt");
    press(window, "prompt", "Copy prompt");
    await settled(window);
    expect(await window.navigator.clipboard.readText()).toBe(text(window, "start-text"));
  });

  test("step 2 leads on to step 3 without a copy", () => {
    const window = route("#prompt");
    press(window, "prompt", "Watch how Hedge works");
    expect([window.location.hash, states(window)]).toEqual(["#how-it-works", [["download", "done"], ["prompt", "done"], ["how-it-works", "open"]]]);
  });

  test("when the browser refuses to copy, step 2 stays open and asks the person to copy the text", async () => {
    for (const label of ["Copy prompt", "Copy"]) {
      const window = route("#prompt");
      window.navigator.clipboard.writeText = () => Promise.reject(new Error("refused"));
      press(window, "prompt", label);
      await settled(window);
      const button = [...window.document.querySelectorAll("#prompt button")].find((item) => item.textContent === "Select the text and copy it");
      expect([label, window.location.hash, states(window), button !== undefined]).toEqual([label, label === "Copy" ? "#linux" : "#prompt", [["download", "done"], ["prompt", "open"], ["how-it-works", "hidden"]], true]);
    }
  });

  test("a copy that finishes after the person went back to an earlier step leaves that step open", async () => {
    const window = route("#prompt");
    let finish = () => {};
    window.navigator.clipboard.writeText = () => new Promise<void>((resolve) => (finish = resolve));
    press(window, "prompt", "Copy prompt");
    (window.document.querySelector("#download .step-back") as unknown as HTMLElement).click();
    finish();
    await settled(window);
    const copy = [...window.document.querySelectorAll("#prompt button")].find((item) => item.textContent === "Copied");
    expect([copy !== undefined, window.location.hash, states(window)]).toEqual([true, "#download", [["download", "open"], ["prompt", "hidden"], ["how-it-works", "hidden"]]]);
  });

  test("a copy that finishes after Back to the bare start address leaves step 1 open", async () => {
    const window = route();
    press(window, "download", "I already have it");
    let finish = () => {};
    window.navigator.clipboard.writeText = () => new Promise<void>((resolve) => (finish = resolve));
    press(window, "prompt", "Copy prompt");
    window.history.back();
    await settled(window);
    finish();
    await settled(window);
    expect([window.location.hash, states(window)]).toEqual(["", [["download", "open"], ["prompt", "hidden"], ["how-it-works", "hidden"]]]);
  });

  test("a copy that finishes after the person went back to step 1 and used the skip link, before either address change arrives, leaves step 1 open", async () => {
    const window = route("#prompt");
    const copy = holdCopy(window);
    press(window, "prompt", "Copy prompt");
    (window.document.querySelector("#download .step-back") as unknown as HTMLElement).click();
    skip(window);
    copy.finish();
    for (let turn = 0; turn < 5; turn++) await Promise.resolve();
    arrive(window);
    expect([window.location.hash, states(window)]).toEqual(["#download", openOnly(0)]);
  });

  test("a copy that finishes after Back to step 1 and Forward to step 2 again leaves step 2 open, since the copy began in the visit before", async () => {
    const window = route();
    press(window, "download", "I already have it");
    const copy = holdCopy(window);
    press(window, "prompt", "Copy prompt");
    window.history.back();
    arrive(window);
    window.history.forward();
    arrive(window);
    copy.finish();
    await settled(window);
    expect([window.location.hash, states(window)]).toEqual(["#prompt", openOnly(1)]);
  });

  test("the skip link moves to the content and leaves the open step and the address as they are", () => {
    for (const hash of ["", "#prompt", "#how-it-works"]) {
      const window = route(hash);
      const before = window.history.length;
      skip(window);
      arrive(window);
      expect([hash, window.location.hash, window.history.length, window.document.activeElement?.id, states(window)]).toEqual([hash, hash, before, "main", openOnly(hash === "#prompt" ? 1 : hash ? 2 : 0)]);
    }
  });

  test("browser Back after the skip link and a step returns to step 1", async () => {
    const window = route();
    skip(window);
    press(window, "download", "I already have it");
    await settled(window);
    window.history.back();
    arrive(window);
    expect([window.location.hash, states(window)]).toEqual(["", openOnly(0)]);
  });

  test("after the skip link, Copy prompt still opens step 3", async () => {
    const window = route("#prompt");
    skip(window);
    press(window, "prompt", "Copy prompt");
    await settled(window);
    expect([window.location.hash, states(window)]).toEqual(["#how-it-works", openOnly(2)]);
  });

  test("cold at an address that names no step, then I already have it, then browser Back opens step 1 again and keeps that address", () => {
    for (const hash of ["#main", "#unknown-step"]) {
      const window = route(hash);
      press(window, "download", "I already have it");
      window.history.back();
      arrive(window);
      expect([hash, window.location.hash, states(window)]).toEqual([hash, hash, openOnly(0)]);
      window.history.forward();
      arrive(window);
      expect([hash, window.location.hash, states(window)]).toEqual([hash, "#prompt", openOnly(1)]);
    }
  });

  test("the open step follows the address alone, on a cold load, a change by hand, Back, and Forward", () => {
    const addresses: [string, number][] = [["", 0], ["#download", 0], ["#prompt", 1], ["#how-it-works", 2], ["#main", 0], ["#unknown-step", 0]];
    const elsewhere = (hash: string) => (hash === "#how-it-works" ? "#prompt" : "#how-it-works");
    const ways: [string, (hash: string) => Window][] = [
      ["cold load", (hash) => route(hash)],
      ["change by hand", (hash) => {
        const window = route(elsewhere(hash));
        byHand(window, hash);
        return window;
      }],
      ["Back", (hash) => {
        const window = route(hash);
        byHand(window, elsewhere(hash));
        window.history.back();
        arrive(window);
        return window;
      }],
      ["Forward", (hash) => {
        const window = route(elsewhere(hash));
        byHand(window, hash);
        window.history.back();
        arrive(window);
        window.history.forward();
        arrive(window);
        return window;
      }],
    ];
    const seen = ways.flatMap(([way, reach]) => addresses.map(([hash]) => {
      const window = reach(hash);
      return [way, hash, window.location.hash, states(window)];
    }));
    expect(seen).toEqual(ways.flatMap(([way]) => addresses.map(([hash, open]) => [way, hash, hash, openOnly(open)])));
  });

  test("the skip link scrolls the start of the content into view and shows the focus cue there", () => {
    const window = route();
    const main = window.document.getElementById("main")!;
    const scrolled: unknown[] = [];
    main.scrollIntoView = (options?: unknown) => void scrolled.push(options ?? "default");
    skip(window);
    const cue = window.getComputedStyle(main);
    expect([window.document.activeElement?.id, scrolled.length, cue.outlineStyle, cue.outlineWidth]).toEqual(["main", 1, "solid", "3px"]);
  });

  test("a click with Ctrl, Cmd, Shift or Alt, or the middle button, keeps the browser's own behavior on every step link the page handles", () => {
    const links: [string, string, string][] = [["", "download", "I already have it"], ["", "download", "Download"], ["#prompt", "download", "Back to this step"], ["#prompt", "prompt", "Watch how Hedge works"]];
    const modified = [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }, { button: 1 }];
    const seen = links.flatMap(([hash, step, label]) =>
      modified.map((how) => {
        const window = route(hash);
        window.addEventListener("click", (event) => event.preventDefault());
        const control = [...window.document.querySelectorAll(`#${step} a`)].find((item) => item.textContent!.trim() === label)!;
        control.dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true, ...how }));
        arrive(window);
        return [label, JSON.stringify(how), window.location.hash];
      }),
    );
    expect(seen).toEqual(links.flatMap(([hash, , label]) => modified.map((how) => [label, JSON.stringify(how), hash])));
  });

  test("a step that opens from a person's action in the page takes focus on its title, and one that opens from the address alone moves no focus", async () => {
    const focused = (window: Window) => (window.document.activeElement?.matches(".step-title") ? window.document.activeElement.closest("li.step")!.id : "no title");
    const window = route();
    expect(focused(window)).toBe("no title");
    press(window, "download", "I already have it");
    expect(focused(window)).toBe("prompt");
    press(window, "prompt", "Copy prompt");
    await settled(window);
    expect(focused(window)).toBe("how-it-works");
    press(window, "prompt", "Back to this step");
    expect(focused(window)).toBe("prompt");
    (window.document.activeElement as unknown as HTMLElement).blur();
    window.history.back();
    arrive(window);
    window.history.forward();
    arrive(window);
    expect([window.location.hash, focused(window)]).toEqual(["#prompt", "no title"]);
    expect(focused(route("#how-it-works"))).toBe("no title");
  });

  test("a step title keeps its own size inside the band", () => {
    const window = route();
    const style = window.getComputedStyle(window.document.querySelector("#download .step-title")!);
    expect([style.marginBottom, style.fontSize]).toEqual(["0px", "20.8px"]);
  });

  test("a step opens directly from its address, with the steps before it shrunk", () => {
    expect(states(route("#how-it-works"))).toEqual([["download", "done"], ["prompt", "done"], ["how-it-works", "open"]]);
    expect(states(route("#nothing-here"))).toEqual([["download", "open"], ["prompt", "hidden"], ["how-it-works", "hidden"]]);
  });

  test("going back to an earlier step pauses the lesson of step 3", async () => {
    const window = route("#how-it-works");
    const lesson = window.document.querySelector("#how-it-works video") as unknown as HTMLVideoElement;
    await lesson.play();
    press(window, "prompt", "Back to this step");
    expect([states(window), lesson.paused]).toEqual([[["download", "done"], ["prompt", "open"], ["how-it-works", "hidden"]], true]);
  });

  test("Back to this step opens a done step again and hides the steps after it", () => {
    const window = route("#how-it-works");
    press(window, "download", "Back to this step");
    expect(states(window)).toEqual([["download", "open"], ["prompt", "hidden"], ["how-it-works", "hidden"]]);
  });

  test("a done step shows only its title and its way back", () => {
    const window = route("#prompt");
    const done = window.document.getElementById("download")!;
    expect(window.getComputedStyle(done.querySelector(".step-body")!).display).toBe("none");
    expect(window.getComputedStyle(done.querySelector(".step-back")!).display).not.toBe("none");
    expect(window.getComputedStyle(window.document.querySelector("#prompt .step-back")!).display).toBe("none");
  });
});

describe("the packs and the prompt of the start route in a browser", () => {
  const atPrompt = (files = site) => {
    const window = visit("start/index.html", { files, url: "https://hedge.test/hedge-engine/start/#prompt" });
    expect((window.document.getElementById("prompt") as unknown as HTMLElement).hidden).toBe(false);
    return window;
  };
  test("a switch rewrites the prompt under the box, its T3 Code link, and the status for a screen reader", () => {
    const window = atPrompt();
    expect([text(window, "start-text").split("\n")[1], line(window, "Packs on the first setup"), line(window, "Packs once the hub runs")]).toEqual(["Where Hedge runs: this Mac", "pull-requests, orchestration, communication, memory, guards", "hub"]);
    const customize = switchOf(window, "communication").closest("details")!;
    expect(customize.hasAttribute("open")).toBe(false);
    expect(customize.querySelector("summary")!.textContent).toBe("Customize Base");
    customize.querySelector("summary")!.click();
    switchOf(window, "communication").click();
    expect([line(window, "Packs on the first setup"), line(window, "Packs once the hub runs")]).toEqual(["pull-requests, orchestration, memory, guards", "hub"]);
    expect(t3Prompt(window, "start")).toBe(text(window, "start-text"));
    const shownName = (pack: string) => switchOf(window, pack).getAttribute("aria-label")!.replace(/ on the first setup$/, "");
    expect(text(window, "start-status")).toBe(`The prompt now sets up ${shownName("pull-requests")}, ${shownName("orchestration")}, ${shownName("memory")}, and ${shownName("guards")} first.`);
    expect(shownName("pull-requests")).toBe("Quality gates");
    switchOf(window, "communication").click();
    expect(line(window, "Packs on the first setup")).toBe("pull-requests, orchestration, communication, memory, guards");
  });

  test("switching Quality gates off switches Orchestration off, and switching Orchestration on brings Quality gates back", () => {
    const window = atPrompt();
    switchOf(window, "pull-requests").click();
    expect(switches(window)).toEqual(["communication", "memory", "guards"]);
    expect(line(window, "Packs on the first setup")).toBe("communication, memory, guards");
    switchOf(window, "communication").click();
    switchOf(window, "memory").click();
    switchOf(window, "guards").click();
    expect(line(window, "Packs on the first setup")).toBe("none");
    expect(text(window, "start-status")).toBe("The prompt now sets up no pack first.");
    switchOf(window, "orchestration").click();
    expect(switches(window)).toEqual(["pull-requests", "orchestration"]);
    expect(line(window, "Packs on the first setup")).toBe("pull-requests, orchestration");
  });

  test("a switch for a pack that the team pack requires stays on through a click, and the prompt keeps that pack, while the other switches still turn off", async () => {
    const window = atPrompt(await buildSite({ ...withLessons(), audience: "posthog", team: [{ dir: "/team/packs/posthog", manifest: { schema: 1, name: "posthog", title: "PostHog", summary: "A team pack.", requires: ["orchestration"] } }] }));
    expect(["pull-requests", "orchestration", "communication", "memory"].filter((pack) => switchOf(window, pack).disabled)).toEqual(["pull-requests", "orchestration"]);
    for (const pack of ["guards", "memory", "communication", "orchestration", "pull-requests"]) switchOf(window, pack).click();
    expect(switches(window)).toEqual(["pull-requests", "orchestration"]);
    expect(line(window, "Packs on the first setup")).toBe("pull-requests, orchestration, posthog");
  });

  test("Copy prompt puts the prompt that shows on the clipboard and says so on the button", async () => {
    const window = atPrompt();
    switchOf(window, "communication").click();
    const button = window.document.querySelector('[data-copy="start-text"]') as unknown as HTMLButtonElement;
    button.click();
    expect(await window.navigator.clipboard.readText()).toBe(text(window, "start-text"));
    expect(button.textContent).toBe("Copied");
  });

  test("an older page whose chooser lacks a switch that the newer script knows still updates its prompt and copies it", async () => {
    const older = { ...site, "start/index.html": (site["start/index.html"] as string).replace(/<input type="checkbox" role="switch" class="switch" name="start:communication"[^>]*>/, "") };
    const window = atPrompt(older);
    switchOf(window, "orchestration").click();
    expect(line(window, "Packs on the first setup")).toBe("pull-requests, communication, memory, guards");
    const button = window.document.querySelector('[data-copy="start-text"]') as unknown as HTMLButtonElement;
    button.click();
    expect(await window.navigator.clipboard.readText()).toBe(text(window, "start-text"));
  });

  test("opened from a folder on disk, every link to a route names its index.html, since a folder link opens a file listing there", () => {
    for (const path of ["index.html", "start/index.html", "packs/index.html", "packs/memory/index.html"]) {
      const window = visit(path, { url: `file:///tmp/site/${path}` });
      const local = [...window.document.querySelectorAll("a")].map((link) => link.getAttribute("href")!).filter((href) => !/^(https?:|#)/.test(href));
      expect([path, local.length > 3, local.filter((href) => !/\/index\.html(#.*)?$/.test(href))]).toEqual([path, true, []]);
    }
    const packs = visit("packs/index.html", { url: "file:///tmp/site/packs/index.html" });
    watchButton(packs, "Memory").click();
    expect(packs.document.querySelector("dialog a")!.getAttribute("href")).toBe("memory/index.html");
  });
});

describe("the Packs page in a browser", () => {
  test("visitors see four packs and can add a feature inside Hub without selecting the whole pack", () => {
    const window = visit("packs/index.html");
    const page = window.document;
    const cards = [...page.querySelectorAll(".pack-card")];
    expect(cards.map((card) => card.querySelector(".pack-name")!.textContent)).toEqual(["Base", "PostHog", "Hub", "Compute"]);
    expect(page.querySelector('[data-filter="all"] .filter-count')!.textContent).toBe("4");
    expect(page.querySelector("#pick-base")).toBeNull();
    expect(input(window, "#pick-memory").closest("details")!.hasAttribute("open")).toBe(false);
    const slack = input(window, "#pick-slack");
    const options = slack.closest("details")!;
    expect(options.hasAttribute("open")).toBe(false);
    options.querySelector("summary")!.click();
    slack.click();
    input(window, "#pick-coder").click();
    expect(command(window)).toBe("hedge packs --add slack --add coder");
    expect(input(window, "#pick-hub").checked).toBe(false);
    expect(t3Prompt(window, "install")).toBe(text(window, "install-text"));
  });

  test("shows a note until a pack is selected, then the count and one install prompt for the selected packs", () => {
    const window = visit("packs/index.html");
    expect([shown(window, "install-empty"), shown(window, "install-full")]).toEqual([true, false]);
    input(window, "#pick-memory").click();
    expect([shown(window, "install-empty"), shown(window, "install-full"), text(window, "install-count")]).toEqual([false, true, "1 selected"]);
    input(window, "#pick-guards").click();
    expect([text(window, "install-count"), command(window)]).toEqual(["2 selected", "hedge packs --add memory --add guards"]);
    expect(t3Prompt(window, "install")).toBe(text(window, "install-text"));
    input(window, "#pick-memory").click();
    input(window, "#pick-guards").click();
    expect([shown(window, "install-empty"), shown(window, "install-full")]).toEqual([true, false]);
  });

  test("selecting Orchestration ticks Pull requests too, and taking Pull requests back unticks Orchestration", () => {
    const window = visit("packs/index.html");
    input(window, "#pick-orchestration").click();
    expect(selected(window)).toEqual(["pull-requests", "orchestration"]);
    expect(command(window)).toBe("hedge packs --add pull-requests --add orchestration");
    input(window, "#pick-pull-requests").click();
    expect(selected(window)).toEqual([]);
  });

  test("keeps the selection through a visit to a pack's page, and Add more packs on that page adds its pack", () => {
    const packs = visit("packs/index.html");
    input(packs, "#pick-communication").click();
    const memory = visit("packs/memory/index.html", { from: packs });
    (memory.document.querySelector("a[data-select]") as unknown as HTMLAnchorElement).click();
    const back = visit("packs/index.html", { from: memory });
    expect(selected(back)).toEqual(["communication", "memory"]);
    expect(command(back)).toBe("hedge packs --add communication --add memory");
  });

  test("a page that the browser restores from its history reads the selection again, so a later tick does not drop a pack added elsewhere", () => {
    const packs = visit("packs/index.html");
    input(packs, "#pick-communication").click();
    const memory = visit("packs/memory/index.html", { from: packs });
    (memory.document.querySelector("a[data-select]") as unknown as HTMLAnchorElement).click();
    carryStorage(memory, packs);
    const restored = new packs.Event("pageshow");
    Object.defineProperty(restored, "persisted", { value: true });
    packs.dispatchEvent(restored);
    expect(selected(packs)).toEqual(["communication", "memory"]);
    input(packs, "#pick-guards").click();
    expect(command(packs)).toBe("hedge packs --add communication --add memory --add guards");
  });

  test("ticking a team pack adds to the command each pack its card says it adds, also a pack with no card, and unticking it takes them back", async () => {
    const needy: LoadedPack = { dir: "/team/packs/acme", manifest: { schema: 1, name: "acme", summary: "A team pack.", requires: ["integrations", "context-library", "gone"] } };
    const team = visit("packs/index.html", { files: await buildSite({ ...withLessons(), audience: "posthog", team: [needy] }) });
    input(team, "#pick-acme").click();
    expect(selected(team)).toEqual(["acme"]);
    expect([text(team, "install-count"), command(team)]).toEqual(["4 selected", "hedge packs --add integrations --add context-library --add gone --add acme"]);
    input(team, "#pick-acme").click();
    expect([shown(team, "install-empty"), shown(team, "install-full")]).toEqual([true, false]);
  });

  test("a pack that requires Hub through a hidden helper ticks the Hub card and adds hub to the command a visitor copies from the packs page and from its own page, and hedge packs on a named hub without Hub takes that command", async () => {
    const acme: LoadedPack = { dir: "/team/packs/acme", manifest: { schema: 1, name: "acme", summary: "A team pack.", requires: ["helper"] } };
    const helper: LoadedPack = { dir: "/team/packs/helper", manifest: { schema: 1, name: "helper", summary: "A hidden helper.", onSite: false, requires: ["hub"] } };
    const files = await buildSite({ ...withLessons(), audience: "posthog", team: [acme, helper] });
    const picker = visit("packs/index.html", { files });
    input(picker, "#pick-acme").click();
    const expected = "hedge packs --add helper --add hub --add acme";
    expect([selected(picker), text(picker, "install-count"), command(picker)]).toEqual([["hub", "acme"], "3 selected", expected]);
    const own = visit("packs/acme/index.html", { files });
    expect([command(own), (await copied(own)).match(/^ {3}(hedge packs .*)$/m)?.[1], t3Prompt(own, "install")]).toEqual([expected, expected, text(own, "install-text")]);
    const where = (window: Window, selector: string) => window.document.querySelector(`${selector} .tag.where`)!.textContent;
    expect([where(picker, 'li.pack-card:has(#pick-acme)'), where(own, "main")]).toEqual(["Needs an always-on Linux hub", "Needs an always-on Linux hub"]);
    expect(await copied(own)).toContain("When I turn both down, or no hub is named, leave helper, Hub, and Acme out of every command of this prompt");
    const hub = await namedHubWithTeam([acme, helper]);
    expect((await pushedAnswers(hub.home)).packs).not.toContain("hub");
    expect(await run(hub.hedge, "hedge packs --add helper --add acme")).toBe(2);
    expect(await run(hub.hedge, expected)).toBe(0);
    expect((await pushedAnswers(hub.home)).packs).toEqual(expect.arrayContaining(["helper", "hub", "acme"]));
  });

  test("a hidden helper that requires context-library adds context-library by that name, so the command leaves shared memory off and makes no memory repo", async () => {
    const acme: LoadedPack = { dir: "/team/packs/acme", manifest: { schema: 1, name: "acme", summary: "A team pack.", requires: ["helper"] } };
    const helper: LoadedPack = { dir: "/team/packs/helper", manifest: { schema: 1, name: "helper", summary: "A hidden helper.", onSite: false, requires: ["context-library"] } };
    const files = await buildSite({ ...withLessons(), audience: "posthog", team: [acme, helper] });
    const picker = visit("packs/index.html", { files });
    input(picker, "#pick-acme").click();
    const expected = "hedge packs --add helper --add context-library --add acme";
    expect([selected(picker), command(picker)]).toEqual([["acme"], expected]);
    expect(command(visit("packs/acme/index.html", { files }))).toBe(expected);
    const hub = await namedHubWithTeam([acme, helper]);
    expect(await run(hub.hedge, expected)).toBe(0);
    const { packs } = await pushedAnswers(hub.home);
    expect([packs.includes("context-library"), packs.includes("memory"), existsSync(githubRepo(hub.home, "nora/hedge-memory"))]).toEqual([true, false, false]);
  });

  test("leaves out a remembered pack that this site does not have", () => {
    const team = visit("packs/index.html", { files: teamSite });
    input(team, "#pick-acme").click();
    input(team, "#pick-slack").click();
    expect(selected(team)).toEqual(["slack", "acme"]);
    const publicPacks = visit("packs/index.html", { from: team });
    expect(selected(publicPacks)).toEqual(["slack"]);
    expect(command(publicPacks)).toBe("hedge packs --add slack");
  });
});

const video = (window: Window, selector: string) => window.document.querySelector(selector) as unknown as HTMLVideoElement;
const dialog = (window: Window) => window.document.querySelector("dialog") as unknown as HTMLDialogElement;
const accessibleName = (element: Element) => {
  const labelledBy = element.getAttribute("aria-labelledby");
  if (labelledBy) return labelledBy.split(" ").map((id) => element.ownerDocument.getElementById(id)!.textContent).join(" ");
  const label = element.getAttribute("aria-label");
  if (label) return label;
  const copy = element.cloneNode(true) as Element;
  for (const hidden of copy.querySelectorAll('[aria-hidden="true"]')) hidden.remove();
  return copy.textContent!.replace(/\s+/g, " ").trim();
};
const watchButtons = (window: Window) => [...window.document.querySelectorAll("button.watch")] as unknown as HTMLButtonElement[];
const watchButton = (window: Window, title: string) => watchButtons(window).find((button) => accessibleName(button).endsWith(`the ${title} video`))!;
const pathOf = (window: Window, url: string) => new URL(url, window.location.href).pathname;
describe("the pack videos in a browser", () => {
  test("each Watch button is named for its length and pack, and opens one large player with that pack's name, line, video, poster and a link to its page as text", () => {
    const window = visit("packs/index.html");
    const player = video(window, "dialog video");
    const textOf = (attribute: string) => window.document.getElementById(dialog(window).getAttribute(attribute)!)!.textContent;
    const opened = watchButtons(window).map((button) => {
      const card = button.closest(".pack-face, .pack-feature")!;
      const title = card.querySelector(".pack-name")!.textContent;
      button.click();
      const link = window.document.querySelector("dialog a") as unknown as HTMLAnchorElement;
      const shown = [accessibleName(button), button.closest("[hidden], [aria-hidden='true'], [inert]") === null, dialog(window).open, textOf("aria-labelledby") === title, textOf("aria-describedby") === card.querySelector(".pack-line")!.textContent, pathOf(window, player.src), pathOf(window, player.poster), player.paused, link.textContent === `Read how ${title} works`, pathOf(window, link.href) === pathOf(window, (card.querySelector("a.more") as unknown as HTMLAnchorElement).href)];
      (window.document.querySelector("dialog button") as unknown as HTMLButtonElement).click();
      return shown;
    });
    const row = (pack: string, name: string) => [name, true, true, true, true, `/hedge-engine/assets/video/${pack}.mp4`, `/hedge-engine/assets/video/${pack}.jpg`, false, true, true];
    expect(opened).toEqual([
      row("pull-requests", "Watch · 29 s, the Quality gates video"),
      row("orchestration", "Watch · 30 s, the Orchestration video"),
      row("memory", "Watch · 29 s, the Memory video"),
      row("hub", "Watch · 29 s, the Hub video"),
      row("slack", "Watch · 20 s, the Slack video"),
    ]);
    expect([dialog(window).open, player.paused, selected(window)]).toEqual([false, true, []]);
  });

  test("the Close button closes the player and stops the video", () => {
    const window = visit("packs/index.html");
    watchButton(window, "Memory").click();
    expect(video(window, "dialog video").paused).toBe(false);
    (window.document.querySelector("dialog button") as unknown as HTMLButtonElement).click();
    expect(dialog(window).open).toBe(false);
    expect(video(window, "dialog video").paused).toBe(true);
  });

  test("a visitor who asks for reduced motion gets the player without autoplay, and presses play", async () => {
    const window = visit("packs/index.html", { motion: "reduce" });
    watchButton(window, "Orchestration").click();
    await window.happyDOM.waitUntilComplete();
    const player = video(window, "dialog video");
    expect([dialog(window).open, player.paused, player.controls]).toEqual([true, true, true]);
    await player.play();
    expect(player.paused).toBe(false);
  });

  test("a pack page's video waits for the visitor to press play, even when it shows in full", async () => {
    const window = visit("packs/hub/index.html", { inView: true });
    window.dispatchEvent(new window.Event("scroll"));
    window.dispatchEvent(new window.Event("load"));
    await window.happyDOM.waitUntilComplete();
    expect(video(window, "video.clip").paused).toBe(true);
  });
});

describe("the progressive disclosure and polish controls", () => {
  const railEntry = (window: Window, id: string) => {
    const item = window.document.querySelector(`#step-rail [data-rail="${id}"]`) as unknown as HTMLElement;
    return [
      item.querySelector(".rail-num")?.textContent ?? "",
      item.querySelector(".rail-sr")?.textContent ?? "",
      item.getAttribute("aria-current"),
    ];
  };

  test("the theme toggle switches between light and dark and persists across reloads", () => {
    const first = visit("index.html");
    const toggle = (win: Window) => win.document.getElementById("theme-toggle") as unknown as HTMLButtonElement;
    toggle(first).click();
    expect([first.document.documentElement.dataset.theme, toggle(first).getAttribute("aria-label")]).toEqual(["dark", "Switch to light theme"]);
    const darkReload = visit("index.html", { from: first });
    expect([darkReload.document.documentElement.dataset.theme, toggle(darkReload).getAttribute("aria-label")]).toEqual(["dark", "Switch to light theme"]);
    toggle(darkReload).click();
    const lightReload = visit("index.html", { from: darkReload });
    expect([lightReload.document.documentElement.dataset.theme, toggle(lightReload).getAttribute("aria-label")]).toEqual(["light", "Switch to dark theme"]);
  });

  test("the shipping-loop opens on step 1 by default", () => {
    const window = visit("index.html");
    const first = window.document.querySelector('button.beat-name[data-beat="0"]') as unknown as HTMLButtonElement;
    const panel = window.document.getElementById("beat-panel") as unknown as HTMLElement;
    const info = (index: number) => !(window.document.querySelector(`[data-beat-panel="${index}"]`) as unknown as HTMLElement).hidden;
    expect([panel.hidden, first.getAttribute("aria-expanded"), info(0), info(2)]).toEqual([false, "true", true, false]);
  });

  test("clicking a shipping-loop card opens that step's panel", () => {
    const window = visit("index.html");
    const item = window.document.querySelector('[data-beat-item="2"]') as unknown as HTMLElement;
    const first = window.document.querySelector('button.beat-name[data-beat="0"]') as unknown as HTMLButtonElement;
    const button = window.document.querySelector('button.beat-name[data-beat="2"]') as unknown as HTMLButtonElement;
    const info = (index: number) => !(window.document.querySelector(`[data-beat-panel="${index}"]`) as unknown as HTMLElement).hidden;
    item.click();
    expect([first.getAttribute("aria-expanded"), button.getAttribute("aria-expanded"), info(2), info(0)]).toEqual(["false", "true", true, false]);
  });

  test("arrow keys move focus across shipping-loop step buttons", () => {
    const window = visit("index.html");
    const button = window.document.querySelector('button.beat-name[data-beat="2"]') as unknown as HTMLButtonElement;
    button.focus();
    button.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }) as unknown as Event);
    expect(window.document.activeElement?.getAttribute("data-beat")).toBe("3");
  });

  test("pressing Escape closes the open shipping-loop panel", () => {
    const window = visit("index.html");
    const first = window.document.querySelector('button.beat-name[data-beat="0"]') as unknown as HTMLButtonElement;
    const panel = window.document.getElementById("beat-panel") as unknown as HTMLElement;
    window.document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect([panel.hidden, first.getAttribute("aria-expanded")]).toEqual([true, "false"]);
  });

  test("clicking the multiple machines info button, which sits outside every link, pins its note, a second click, Escape, a click elsewhere, or a click on the note hides it, and the button always says whether it is open", () => {
    const window = visit("index.html");
    const button = window.document.querySelector('button[aria-label="More about multiple machines"]') as unknown as HTMLButtonElement;
    const note = window.document.getElementById(button.getAttribute("aria-controls")!)!;
    expect(button.closest("a")).toBeNull();
    const state = () => [button.getAttribute("aria-expanded"), isShown(window, note)];
    expect(state()).toEqual(["false", false]);
    button.click();
    expect(state()).toEqual(["true", true]);
    window.document.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    expect(state()).toEqual(["false", false]);
    button.click();
    expect(state()).toEqual(["true", true]);
    (window.document.querySelector("h1") as unknown as HTMLElement).click();
    expect(state()).toEqual(["false", false]);
    button.click();
    (note as unknown as HTMLElement).click();
    expect(state()).toEqual(["false", false]);
    button.click();
    button.click();
    expect(state()).toEqual(["false", false]);
  });

  test("pack filters announce the matching card count", () => {
    const window = visit("packs/index.html");
    const visibleCards = () => [...window.document.querySelectorAll("li.pack-card")].filter((card) => !(card as unknown as HTMLElement).hidden).length;
    const total = visibleCards();
    (window.document.querySelector('button.filter-btn[data-filter="hub"]') as unknown as HTMLButtonElement).click();
    const hubOnly = visibleCards();
    expect([total, hubOnly, text(window, "pack-filter-status")]).toEqual([4, 1, "Showing 1 pack"]);
  });

  test("pack filters sync the URL query parameter and clear it on All", () => {
    const window = visit("packs/index.html");
    (window.document.querySelector('button.filter-btn[data-filter="hub"]') as unknown as HTMLButtonElement).click();
    expect(window.location.search).toBe("?filter=hub");
    (window.document.querySelector('button.filter-btn[data-filter="all"]') as unknown as HTMLButtonElement).click();
    expect(window.location.search).toBe("");
  });

  test("removing a pack chip moves focus to the next chip or to a visible filter when its card is filtered out", () => {
    const window = visit("packs/index.html");
    input(window, "#pick-pull-requests").click();
    input(window, "#pick-memory").click();
    const removeMemory = window.document.querySelector('#install-chips button[aria-label="Remove Memory"]') as unknown as HTMLButtonElement;
    removeMemory.focus();
    removeMemory.click();
    expect(selected(window)).toEqual(["pull-requests"]);
    expect((window.document.activeElement as unknown as HTMLElement).getAttribute("aria-label")).toBe("Remove Quality gates");

    (window.document.querySelector('button.filter-btn[data-filter="hub"]') as unknown as HTMLButtonElement).click();
    const removeHidden = window.document.querySelector('#install-chips button[aria-label="Remove Quality gates"]') as unknown as HTMLButtonElement;
    removeHidden.focus();
    removeHidden.click();
    expect([selected(window), window.document.activeElement?.getAttribute("data-filter")]).toEqual([[], "hub"]);
  });

  test("clearing features in a collapsed pack focuses the disclosure", () => {
    const window = visit("packs/index.html");
    input(window, "#pick-pull-requests").click();
    input(window, "#pick-memory").click();
    (window.document.getElementById("install-clear") as unknown as HTMLButtonElement).click();
    expect([selected(window), shown(window, "install-empty"), window.document.activeElement?.textContent]).toEqual([[], true, "Explore Base features"]);
  });

  test("required packs without a card appear as plain text instead of inert remove buttons", async () => {
    const acme: LoadedPack = { dir: "/team/packs/acme", manifest: { schema: 1, name: "acme", summary: "A team pack.", requires: ["helper"] } };
    const helper: LoadedPack = { dir: "/team/packs/helper", manifest: { schema: 1, name: "helper", summary: "A hidden helper.", onSite: false, requires: ["hub"] } };
    const files = await buildSite({ ...withLessons(), audience: "posthog", team: [acme, helper] });
    const picker = visit("packs/index.html", { files });
    input(picker, "#pick-acme").click();
    const removeLabels = [...picker.document.querySelectorAll("#install-chips button")].map((btn) => btn.getAttribute("aria-label"));
    const staticChips = [...picker.document.querySelectorAll("#install-chips span.tray-chip-static")].map((span) => span.textContent);
    expect(removeLabels).toEqual(["Remove Hub", "Remove Acme"]);
    expect(staticChips).toEqual(["helper"]);
  });

  test("collapsible prompts show remaining line counts, expand, and update keyboard tabindex", () => {
    const detail = visit("packs/pull-requests/index.html");
    const pre = detail.document.getElementById("install-text") as unknown as HTMLElement;
    const toggle = detail.document.querySelector('button[data-expand="install"]') as unknown as HTMLButtonElement;
    expect([toggle.getAttribute("aria-expanded"), pre.getAttribute("tabindex")]).toEqual(["false", "-1"]);
    expect(toggle.textContent).toMatch(/^Show full prompt \(\+\d+ lines\)$/);
    toggle.click();
    expect([toggle.getAttribute("aria-expanded"), toggle.textContent, pre.getAttribute("tabindex")]).toEqual(["true", "Collapse prompt", "0"]);
  });

  test("overlapping copy clicks while clipboard writes are pending keep Copied past the first deadline and reset after the second", async () => {
    const detail = visit("packs/pull-requests/index.html");
    let now = 0;
    let nextId = 1;
    const timers = new Map<number, { due: number; fn: () => void }>();
    (detail as unknown as { setTimeout: (fn: () => void, ms?: number) => number }).setTimeout = (fn, ms = 0) => {
      const id = nextId++;
      timers.set(id, { due: now + ms, fn });
      return id;
    };
    (detail as unknown as { clearTimeout: (id: number) => void }).clearTimeout = (id) => {
      timers.delete(id);
    };
    const advance = (ms: number) => {
      now += ms;
      for (const [id, entry] of [...timers]) {
        if (entry.due <= now) {
          timers.delete(id);
          entry.fn();
        }
      }
    };
    const resolves: Array<() => void> = [];
    detail.navigator.clipboard.writeText = () => new Promise<void>((resolve) => resolves.push(resolve));
    const copy = detail.document.querySelector('[data-copy="install-text"]') as unknown as HTMLButtonElement;
    copy.click();
    copy.click();
    expect(resolves).toHaveLength(2);
    resolves[0]!();
    for (let turn = 0; turn < 5; turn++) await Promise.resolve();
    advance(1000);
    resolves[1]!();
    for (let turn = 0; turn < 5; turn++) await Promise.resolve();
    advance(700);
    expect([copy.textContent, text(detail, "install-status")]).toEqual(["Copied", "Copied to clipboard"]);
    advance(1000);
    expect(copy.textContent).toBe("Copy prompt");
  });

  test("Linux skip stays skipped in the step rail when advancing to step 3", () => {
    const linuxStart = visit("start/index.html", { url: "https://hedge.test/hedge-engine/start/#linux" });
    expect([railEntry(linuxStart, "download"), railEntry(linuxStart, "prompt")]).toEqual([
      ["—", " (skipped)", null],
      ["2", "", "step"],
    ]);
    linuxStart.location.hash = "#how-it-works";
    linuxStart.dispatchEvent(new linuxStart.HashChangeEvent("hashchange"));
    expect([railEntry(linuxStart, "download"), railEntry(linuxStart, "prompt"), linuxStart.document.querySelector('#step-rail [data-rail="how-it-works"]')?.getAttribute("aria-current")]).toEqual([
      ["—", " (skipped)", null],
      ["2", " (not completed)", null],
      "step",
    ]);
  });

  test("lesson chapter selection updates aria-current without emitting aria-current=false", () => {
    const window = visit("learn/tour/index.html");
    const buttons = [...window.document.querySelectorAll(".chapters button[data-seek]")] as unknown as HTMLButtonElement[];
    expect(buttons.length).toBeGreaterThan(1);
    expect(buttons.map((button) => button.getAttribute("aria-current"))).toEqual(["true", ...buttons.slice(1).map(() => null)]);
    buttons[1]!.click();
    expect(buttons.map((button) => button.getAttribute("aria-current"))).toEqual([null, "true", ...buttons.slice(2).map(() => null)]);
  });

  test("Linux mode hides the Mac path, updates the step 2 rail label, and restores Mac when clicking Show the Mac prompt", () => {
    const linuxStart = visit("start/index.html", { url: "https://hedge.test/hedge-engine/start/#linux" });
    const title = linuxStart.document.querySelector("#prompt .step-title") as unknown as HTMLElement;
    const railLabel = linuxStart.document.querySelector('#step-rail [data-rail="prompt"] .rail-label') as unknown as HTMLElement;
    const macPath = linuxStart.document.getElementById("mac-path") as unknown as HTMLElement;
    const linuxSwitch = linuxStart.document.getElementById("linux-switch") as unknown as HTMLElement;
    expect([title.textContent, railLabel.textContent, railEntry(linuxStart, "download"), macPath.hidden, linuxSwitch.hidden]).toEqual([
      "Install Hedge on your Linux VM",
      "Install on Linux VM",
      ["—", " (skipped)", null],
      true,
      false,
    ]);
    (linuxStart.document.getElementById("use-mac") as unknown as HTMLButtonElement).click();
    expect([title.textContent, railLabel.textContent, railEntry(linuxStart, "download"), macPath.hidden, linuxSwitch.hidden]).toEqual([
      "Pick your packs, and paste the prompt",
      "Pick packs & prompt",
      ["1", " (not completed)", null],
      false,
      true,
    ]);
  });

  test("choosing I already have it in step 1 after opening Linux closes Linux mode and marks step 1 done", () => {
    const viaStep1 = visit("start/index.html", { url: "https://hedge.test/hedge-engine/start/#linux" });
    (viaStep1.document.querySelector('#step-rail [data-rail="download"]') as unknown as HTMLAnchorElement).click();
    viaStep1.dispatchEvent(new viaStep1.HashChangeEvent("hashchange"));
    const already = [...viaStep1.document.querySelectorAll("#download a")].find((link) => link.textContent?.trim() === "I already have it") as unknown as HTMLAnchorElement;
    already.click();
    viaStep1.dispatchEvent(new viaStep1.HashChangeEvent("hashchange"));
    expect([
      (viaStep1.document.getElementById("linux") as unknown as HTMLDetailsElement).open,
      (viaStep1.document.getElementById("mac-path") as unknown as HTMLElement).hidden,
      railEntry(viaStep1, "download"),
    ]).toEqual([false, false, ["✓", " (done)", null]]);
  });

  test("pack detail pages keep included workflows visible and move optional workflows into a collapsed disclosure", () => {
    const detail = visit("packs/pull-requests/index.html");
    const optBox = detail.document.querySelector("details.wf-opt-box") as unknown as HTMLDetailsElement;
    const includedTitles = [...detail.document.querySelectorAll("ul.wfs > li.wf h3")]
      .filter((el) => !el.closest("details.wf-opt-box"))
      .map((el) => el.textContent?.trim());
    const optionalTitles = [...optBox.querySelectorAll("li.wf h3")].map((el) => el.textContent?.trim());
    expect(optBox.open).toBe(false);
    expect(includedTitles).toContain("Draft PR flow");
    expect(includedTitles).not.toContain("Quality loop");
    expect(optionalTitles).toContain("Quality loop");
    expect(optionalTitles).not.toContain("Draft PR flow");
  });

  test("pack detail pages fold long workflow summaries under a collapsed More details disclosure and leave short ones inline", () => {
    const detail = visit("packs/pull-requests/index.html");
    const cards = [...detail.document.querySelectorAll("li.wf")];
    const draftPr = cards.find((card) => card.querySelector("h3")?.textContent?.trim() === "Draft PR flow")!;
    const qualityLoop = cards.find((card) => card.querySelector("h3")?.textContent?.trim() === "Quality loop")!;
    const more = draftPr.querySelector("details.sub-more") as unknown as HTMLDetailsElement;
    expect(more.open).toBe(false);
    expect(more.querySelector("summary")?.textContent?.trim()).toBe("More details");
    expect(more.querySelector("p")?.textContent?.length).toBeGreaterThan(20);
    expect(qualityLoop.querySelector("details.sub-more")).toBeNull();
  });

  test("pack detail pages render an adjacent-pack pager with links back to all packs", () => {
    const orchestration = visit("packs/orchestration/index.html");
    const pagerLinks = [...orchestration.document.querySelectorAll("nav.pack-pager a")].map((a) => a.getAttribute("href"));
    expect(pagerLinks).toHaveLength(3);
    expect(pagerLinks[0]).toMatch(/^\.\.\/[a-z-]+\/$/);
    expect(pagerLinks[1]).toBe("../");
    expect(pagerLinks[2]).toMatch(/^\.\.\/[a-z-]+\/$/);
  });

  test("pack detail pages link required dependency tags to their pack pages", () => {
    const orchestration = visit("packs/orchestration/index.html");
    const depHref = orchestration.document.querySelector("a.tag-link")?.getAttribute("href");
    expect(depHref).toBe("../pull-requests/");
  });

  test("rendered install prompts insert <wbr> inside long URLs without changing copied plain text", async () => {
    const detail = visit("packs/pull-requests/index.html");
    const pre = detail.document.getElementById("install-text") as unknown as HTMLElement;
    expect(pre.querySelectorAll("wbr").length).toBeGreaterThan(0);
    const clip = await copied(detail);
    expect(clip).not.toContain("<wbr>");
    expect(clip).toContain("https://raw.githubusercontent.com/");
  });

  test("long lesson chapter narration splits into multi-paragraph blocks of three sentences", async () => {
    const source = [
      "---",
      "title: Long tour",
      "shelf: start",
      "for: Anyone who starts.",
      "after: You know the tour.",
      "---",
      "",
      "## One long stop",
      "",
      "One first line. Two second line. Three third line. Four fourth line. Five fifth line. Six sixth line.",
      "",
    ].join("\n");
    const files = await buildSite({ lessons: [builtLesson("tour", source)], lessonMedia, audience: "public" });
    const page = visit("learn/tour/index.html", { files });
    const paras = [...page.document.querySelectorAll(".lesson-chapter p")].map((p) => p.textContent);
    expect(paras).toEqual([
      "One first line. Two second line. Three third line.",
      "Four fourth line. Five fifth line. Six sixth line.",
    ]);
  });

  test("clicking Back to this step from Linux keeps step 1 skipped and preserves Linux mode", () => {
    const linuxStart = visit("start/index.html", { url: "https://hedge.test/hedge-engine/start/#linux" });
    (linuxStart.document.querySelector("#download a.step-back") as unknown as HTMLAnchorElement).click();
    linuxStart.dispatchEvent(new linuxStart.HashChangeEvent("hashchange"));
    (linuxStart.document.querySelector('#step-rail [data-rail="prompt"]') as unknown as HTMLAnchorElement).click();
    linuxStart.dispatchEvent(new linuxStart.HashChangeEvent("hashchange"));
    expect([
      railEntry(linuxStart, "download"),
      (linuxStart.document.getElementById("linux") as unknown as HTMLDetailsElement).open,
      (linuxStart.document.getElementById("mac-path") as unknown as HTMLElement).hidden,
    ]).toEqual([["—", " (skipped)", null], true, true]);

    (linuxStart.document.querySelector("#download a.step-back") as unknown as HTMLAnchorElement).click();
    linuxStart.dispatchEvent(new linuxStart.HashChangeEvent("hashchange"));
    (linuxStart.document.querySelector('#download a[href="#linux"]') as unknown as HTMLAnchorElement).click();
    linuxStart.dispatchEvent(new linuxStart.HashChangeEvent("hashchange"));
    expect(railEntry(linuxStart, "download")).toEqual(["—", " (skipped)", null]);
  });

  test("jumping ahead via the step rail marks skipped earlier steps as not completed rather than done", () => {
    const direct = visit("start/index.html");
    (direct.document.querySelector('#step-rail a[data-rail="how-it-works"]') as unknown as HTMLAnchorElement).click();
    direct.dispatchEvent(new direct.HashChangeEvent("hashchange"));
    expect([railEntry(direct, "download"), railEntry(direct, "prompt")]).toEqual([
      ["1", " (not completed)", null],
      ["2", " (not completed)", null],
    ]);
  });

  test("step 2 marks done in the step rail only after clipboard copy succeeds", async () => {
    const failed = visit("start/index.html", { url: "https://hedge.test/hedge-engine/start/#prompt" });
    failed.navigator.clipboard.writeText = () => Promise.reject(new Error("denied"));
    (failed.document.querySelector('[data-copy="start-text"]') as unknown as HTMLButtonElement).click();
    for (let turn = 0; turn < 5; turn++) await Promise.resolve();
    (failed.document.querySelector('#step-rail a[data-rail="how-it-works"]') as unknown as HTMLAnchorElement).click();
    failed.dispatchEvent(new failed.HashChangeEvent("hashchange"));
    expect(railEntry(failed, "prompt")).toEqual(["2", " (not completed)", null]);

    const succeeded = visit("start/index.html", { url: "https://hedge.test/hedge-engine/start/#prompt" });
    (succeeded.document.querySelector('[data-copy="start-text"]') as unknown as HTMLButtonElement).click();
    for (let turn = 0; turn < 5; turn++) await Promise.resolve();
    succeeded.dispatchEvent(new succeeded.HashChangeEvent("hashchange"));
    expect(railEntry(succeeded, "prompt")).toEqual(["✓", " (done)", null]);
  });

  test("closing the pack video dialog restores focus to its opener button", () => {
    const packs = visit("packs/index.html");
    const opener = watchButton(packs, "Memory");
    opener.click();
    (packs.document.querySelector("dialog button.player-close") as unknown as HTMLButtonElement).click();
    expect(packs.document.activeElement as unknown).toBe(opener);
  });

  test("the packs tray prompt toggle uses compact labels", () => {
    const packs = visit("packs/index.html");
    input(packs, "#pick-pull-requests").click();
    const trayToggle = packs.document.querySelector('button[data-expand="install"]') as unknown as HTMLButtonElement;
    expect(trayToggle.textContent).toMatch(/^Show all \(\+\d+\)$/);
    trayToggle.click();
    expect(trayToggle.textContent).toBe("Collapse");
  });

  test("opening the Linux VM panel in step 2 updates the URL hash so a refresh keeps Linux instructions", () => {
    const macStart = visit("start/index.html", { url: "https://hedge.test/hedge-engine/start/#prompt" });
    const details = macStart.document.getElementById("linux") as unknown as HTMLDetailsElement;
    details.open = true;
    details.dispatchEvent(new macStart.Event("toggle") as unknown as Event);
    expect(macStart.location.hash).toBe("#linux");
    const reloaded = visit("start/index.html", { url: macStart.location.href });
    expect([
      (reloaded.document.querySelector("#prompt .step-title") as unknown as HTMLElement).textContent,
      (reloaded.document.getElementById("linux") as unknown as HTMLDetailsElement).open,
    ]).toEqual(["Install Hedge on your Linux VM", true]);
  });

  test("idle poster click hides the play overlay button and restores native controls", () => {
    const lesson = visit("learn/tour/index.html");
    const vid = video(lesson, "#lesson-video");
    const clipPlay = lesson.document.querySelector(".clip-play") as unknown as HTMLButtonElement;
    expect([clipPlay.hidden, vid.controls]).toEqual([false, false]);
    vid.click();
    expect([clipPlay.hidden, vid.controls, vid.paused]).toEqual([true, true, false]);
  });

  test("rejected playback and clip completion restore the play pill and return keyboard focus to it", async () => {
    const broken = visit("learn/tour/index.html");
    const brokenVid = video(broken, "#lesson-video");
    const brokenPlay = broken.document.querySelector(".clip-play") as unknown as HTMLButtonElement;
    brokenVid.play = () => Promise.reject(new Error("unsupported"));
    brokenPlay.focus();
    brokenPlay.click();
    for (let turn = 0; turn < 4; turn++) await Promise.resolve();
    expect([brokenPlay.hidden, brokenVid.controls, broken.document.activeElement as unknown]).toEqual([false, false, brokenPlay]);

    const finished = visit("learn/tour/index.html");
    const finishedVid = video(finished, "#lesson-video");
    const finishedPlay = finished.document.querySelector(".clip-play") as unknown as HTMLButtonElement;
    finishedPlay.focus();
    finishedPlay.click();
    finishedVid.focus();
    finishedVid.dispatchEvent(new finished.Event("ended") as unknown as Event);
    expect([finishedPlay.hidden, finishedVid.controls, finished.document.activeElement as unknown]).toEqual([false, false, finishedPlay]);
  });

  test("returning to Linux step 2 from step 3 via Back to this step or the rail preserves #linux on reload", () => {
    for (const selector of ["#prompt a.step-back", '#step-rail a[data-rail="prompt"]']) {
      const linuxStart = visit("start/index.html", { url: "https://hedge.test/hedge-engine/start/#linux" });
      (linuxStart.document.querySelector('#step-rail a[data-rail="prompt"]') as unknown as HTMLAnchorElement).click();
      expect(linuxStart.location.hash).toBe("#linux");
      (linuxStart.document.querySelector('#step-rail a[data-rail="how-it-works"]') as unknown as HTMLAnchorElement).click();
      linuxStart.dispatchEvent(new linuxStart.HashChangeEvent("hashchange"));
      expect(linuxStart.location.hash).toBe("#how-it-works");
      (linuxStart.document.querySelector(selector) as unknown as HTMLAnchorElement).click();
      linuxStart.dispatchEvent(new linuxStart.HashChangeEvent("hashchange"));
      expect([
        linuxStart.location.hash,
        (linuxStart.document.activeElement as unknown as HTMLElement).textContent,
      ]).toEqual(["#linux", "Install Hedge on your Linux VM"]);
      const reloaded = visit("start/index.html", { url: linuxStart.location.href });
      expect([
        (reloaded.document.querySelector("#prompt .step-title") as unknown as HTMLElement).textContent,
        (reloaded.document.getElementById("linux") as unknown as HTMLDetailsElement).open,
      ]).toEqual(["Install Hedge on your Linux VM", true]);
    }
  });

  test("delayed playback rejection does not steal focus after the viewer moves to a chapter", async () => {
    const lesson = visit("learn/tour/index.html");
    const vid = video(lesson, "#lesson-video");
    const clipPlay = lesson.document.querySelector(".clip-play") as unknown as HTMLButtonElement;
    const chapter = lesson.document.querySelector(".chapters button[data-seek]") as unknown as HTMLButtonElement;
    let rejectPlay: (reason?: unknown) => void = () => {};
    vid.play = () => new Promise<void>((_, reject) => (rejectPlay = reject));
    clipPlay.focus();
    clipPlay.click();
    chapter.focus();
    rejectPlay(new Error("delayed failure"));
    for (let turn = 0; turn < 4; turn++) await Promise.resolve();
    expect([clipPlay.hidden, vid.controls, lesson.document.activeElement as unknown]).toEqual([false, false, chapter]);
  });

  test("transcript jump links include their visible Text label in their accessible name", () => {
    const lesson = visit("learn/tour/index.html");
    const jumps = [...lesson.document.querySelectorAll(".chapters a.chapter-jump")];
    expect(jumps.length).toBeGreaterThan(0);
    for (const jump of jumps) {
      expect(jump.textContent?.trim()).toBe("Text");
      expect(jump.getAttribute("aria-label")).toMatch(/^Text for /);
    }
  });

  test("transcript chapter jumps stay highlighted during playback until the viewer seeks", () => {
    const lesson = visit("learn/tour/index.html");
    const vid = video(lesson, "#lesson-video");
    (lesson.document.querySelector(".clip-play") as unknown as HTMLButtonElement).click();
    const buttons = [...lesson.document.querySelectorAll(".chapters button[data-seek]")] as unknown as HTMLButtonElement[];
    const jumps = [...lesson.document.querySelectorAll(".chapters a.chapter-jump")] as unknown as HTMLAnchorElement[];
    jumps[1]!.click();
    vid.currentTime = 2;
    vid.dispatchEvent(new lesson.Event("timeupdate") as unknown as Event);
    expect(buttons.map((button) => button.getAttribute("aria-current"))).toEqual([null, "true"]);
    buttons[0]!.click();
    expect(buttons.map((button) => button.getAttribute("aria-current"))).toEqual(["true", null]);
  });

  test("clicking a chapter seeks and starts playback immediately when video metadata is already loaded", () => {
    const lesson = visit("learn/tour/index.html");
    const vid = video(lesson, "#lesson-video");
    Object.defineProperty(vid, "readyState", { value: 1, configurable: true });
    let playing = false;
    vid.play = () => {
      playing = true;
      return Promise.resolve();
    };
    Object.defineProperty(vid, "paused", { get: () => !playing, configurable: true });
    const buttons = [...lesson.document.querySelectorAll(".chapters button[data-seek]")] as unknown as HTMLButtonElement[];
    buttons[1]!.click();
    expect([vid.currentTime, vid.paused, vid.controls]).toEqual([65, false, true]);
  });

  test("clicking a chapter before metadata loads starts playback inside the click gesture and defers the seek", async () => {
    const lesson = visit("learn/tour/index.html");
    const vid = video(lesson, "#lesson-video");
    Object.defineProperty(vid, "readyState", { value: 0, configurable: true });
    let inGesture = false;
    let playing = false;
    let readyToDeliver = false;
    vid.load = () => {
      readyToDeliver = true;
    };
    vid.play = () => {
      if (!inGesture) return Promise.reject(new Error("NotAllowedError"));
      playing = true;
      return Promise.resolve();
    };
    Object.defineProperty(vid, "paused", { get: () => !playing, configurable: true });
    const buttons = [...lesson.document.querySelectorAll(".chapters button[data-seek]")] as unknown as HTMLButtonElement[];
    inGesture = true;
    buttons[1]!.click();
    inGesture = false;
    await Promise.resolve();
    expect([readyToDeliver, vid.controls, vid.paused, vid.currentTime]).toEqual([true, true, false, 0]);
    vid.dispatchEvent(new lesson.Event("loadedmetadata") as unknown as Event);
    await Promise.resolve();
    expect([vid.controls, vid.paused, vid.currentTime]).toEqual([true, false, 65]);
  });

  test("clicking a chapter retries loading after a media error and restores controls on failure", async () => {
    const lesson = visit("learn/tour/index.html");
    const vid = video(lesson, "#lesson-video");
    const play = lesson.document.querySelector(".clip-play") as unknown as HTMLButtonElement;
    Object.defineProperty(vid, "readyState", { value: 0, configurable: true });
    let online = false;
    const results: Array<"error" | "loadedmetadata"> = [];
    let playing = false;
    vid.load = () => {
      results.push(online ? "loadedmetadata" : "error");
    };
    vid.play = () => {
      playing = online;
      return online ? Promise.resolve() : Promise.reject(new Error("NetworkError"));
    };
    Object.defineProperty(vid, "paused", { get: () => !playing, configurable: true });
    const buttons = [...lesson.document.querySelectorAll(".chapters button[data-seek]")] as unknown as HTMLButtonElement[];
    buttons[1]!.click();
    expect(results).toEqual(["error"]);
    vid.dispatchEvent(new lesson.Event(results.shift()!) as unknown as Event);
    await Promise.resolve();
    expect([vid.controls, play.hidden, vid.currentTime]).toEqual([false, false, 0]);
    online = true;
    buttons[1]!.click();
    expect(results).toEqual(["loadedmetadata"]);
    vid.dispatchEvent(new lesson.Event(results.shift()!) as unknown as Event);
    await Promise.resolve();
    expect([vid.controls, play.hidden, vid.paused, vid.currentTime]).toEqual([true, true, false, 65]);
  });

  test("clicking the poster play button reloads a video whose source failed to load", async () => {
    const lesson = visit("learn/tour/index.html");
    const vid = video(lesson, "#lesson-video");
    const play = lesson.document.querySelector(".clip-play") as unknown as HTMLButtonElement;
    let mediaError: { code: number } | null = { code: 4 };
    let playing = false;
    Object.defineProperty(vid, "error", { get: () => mediaError, configurable: true });
    Object.defineProperty(vid, "paused", { get: () => !playing, configurable: true });
    vid.load = () => {
      mediaError = null;
    };
    vid.play = () => {
      if (mediaError) return Promise.reject(new Error("NotSupportedError"));
      playing = true;
      return Promise.resolve();
    };
    vid.dispatchEvent(new lesson.Event("error") as unknown as Event);
    expect([vid.controls, play.hidden]).toEqual([false, false]);
    play.click();
    await Promise.resolve();
    expect([vid.error, vid.controls, play.hidden, vid.paused]).toEqual([null, true, true, false]);
  });

  test("clicking a chapter after a mid-playback error defers the seek until the reload emits loadedmetadata", async () => {
    const lesson = visit("learn/tour/index.html");
    const vid = video(lesson, "#lesson-video");
    let readyState = 3;
    let mediaError: { code: number } | null = { code: 2 };
    let playing = false;
    let reloaded = false;
    Object.defineProperty(vid, "readyState", { get: () => readyState, configurable: true });
    Object.defineProperty(vid, "error", { get: () => mediaError, configurable: true });
    Object.defineProperty(vid, "paused", { get: () => !playing, configurable: true });
    vid.currentTime = 40;
    vid.load = () => {
      reloaded = true;
      mediaError = null;
      readyState = 0;
      vid.currentTime = 0;
    };
    vid.play = () => {
      playing = true;
      return Promise.resolve();
    };
    vid.dispatchEvent(new lesson.Event("error") as unknown as Event);
    const buttons = [...lesson.document.querySelectorAll(".chapters button[data-seek]")] as unknown as HTMLButtonElement[];
    buttons[1]!.click();
    await Promise.resolve();
    expect([reloaded, vid.error, vid.currentTime, vid.paused, vid.controls]).toEqual([true, null, 0, false, true]);
    readyState = 1;
    vid.dispatchEvent(new lesson.Event("loadedmetadata") as unknown as Event);
    expect(vid.currentTime).toBe(65);
  });

  test("below-the-fold illustrations stay lazy-loaded while hero illustrations load eagerly", () => {
    const home = visit("index.html");
    const heroLoading = [...home.document.querySelectorAll(".loop img, .runs img")].map((img) => img.getAttribute("loading"));
    const belowFoldHome = [...home.document.querySelectorAll(".problems img, .finale img")].map((img) => img.getAttribute("loading"));
    expect(heroLoading.every((value) => value === null)).toBe(true);
    expect(belowFoldHome).toEqual(["lazy", "lazy", "lazy", "lazy"]);
    const learn = visit("learn/index.html");
    expect(learn.document.querySelector(".finale img")?.getAttribute("loading")).toBe("lazy");
    const lesson = visit("learn/tour/index.html");
    expect(lesson.document.querySelector(".lesson-end-hog img")?.getAttribute("loading")).toBe("lazy");
  });

  test("install prompts stay expanded with no dead toggle when JavaScript is disabled", () => {
    const noJs = new Window({
      url: "https://hedge.test/hedge-engine/packs/pull-requests/",
      settings: { enableJavaScriptEvaluation: false, disableJavaScriptFileLoading: true, disableCSSFileLoading: true },
    });
    open.push(noJs);
    noJs.document.write(site["packs/pull-requests/index.html"] as string);
    const style = noJs.document.createElement("style");
    style.textContent = site["style.css"] as string;
    noJs.document.head.appendChild(style);
    const toggle = noJs.document.querySelector(".prompt-toggle") as unknown as Element;
    const pre = noJs.document.querySelector(".prompt[data-collapsed='true'] pre") as unknown as Element;
    expect(noJs.document.documentElement.classList.contains("js")).toBe(false);
    expect(noJs.getComputedStyle(toggle as never).display).toBe("none");
    expect(noJs.getComputedStyle(pre as never).overflow).not.toBe("hidden");
    expect(noJs.getComputedStyle(pre as never).maxHeight).toBe("");
    const withJs = visit("packs/pull-requests/index.html");
    const jsStyle = withJs.document.createElement("style");
    jsStyle.textContent = site["style.css"] as string;
    withJs.document.head.appendChild(jsStyle);
    const jsToggle = withJs.document.querySelector(".prompt-toggle") as unknown as Element;
    const jsPre = withJs.document.querySelector(".prompt[data-collapsed='true'] pre") as unknown as Element;
    expect(withJs.document.documentElement.classList.contains("js")).toBe(true);
    expect(withJs.getComputedStyle(jsToggle as never).display).not.toBe("none");
    expect(withJs.getComputedStyle(jsPre as never).overflow).toBe("hidden");
  });

  test("scrolling past the lesson video updates the active chapter when a heading intersects", () => {
    let report: ((entries: Array<{ target: Element; isIntersecting: boolean }>) => void) | undefined;
    const fresh = new Window({ url: "https://hedge.test/hedge-engine/learn/tour/", settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true, disableJavaScriptFileLoading: true, disableCSSFileLoading: true } });
    open.push(fresh);
    Object.assign(fresh, {
      IntersectionObserver: class {
        constructor(callback: (entries: Array<{ target: Element; isIntersecting: boolean }>) => void) {
          report = callback;
        }
        observe() {}
        unobserve() {}
        disconnect() {}
        takeRecords() {
          return [];
        }
      },
    });
    fresh.document.write(site["learn/tour/index.html"] as string);
    const vid = video(fresh, "#lesson-video");
    vid.getBoundingClientRect = () => ({ bottom: 0, top: -200, left: 0, right: 0, width: 0, height: 200, x: 0, y: -200, toJSON: () => ({}) });
    const buttons = [...fresh.document.querySelectorAll(".chapters button[data-seek]")] as unknown as HTMLButtonElement[];
    const headings = [...fresh.document.querySelectorAll(".lesson-chapter h3[id]")] as unknown as Element[];
    report!([{ target: headings[1]!, isIntersecting: true }]);
    expect(buttons.map((button) => button.getAttribute("aria-current"))).toEqual([null, "true"]);
  });

  test("the packs jump button hides while the install prompt tray is in view", () => {
    const packs = visit("packs/index.html", { inView: true });
    input(packs, "#pick-pull-requests").click();
    expect(shown(packs, "install-jump")).toBe(false);
    const outOfView = visit("packs/index.html");
    input(outOfView, "#pick-pull-requests").click();
    expect(shown(outOfView, "install-jump")).toBe(true);
  });
});

describe("the add-pack builder of the extend route in a browser", () => {
  const sha40 = "0123456789abcdef0123456789abcdef01234567";
  const sha64 = "fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
  const extendRaw = (search: string) => visit("extend/index.html", { url: `https://hedge.test/hedge-engine/extend/${search}` });
  const extend = (query: Record<string, string> = {}) => extendRaw(Object.keys(query).length ? `?${new URLSearchParams(query)}` : "");
  const anchor = (window: Window, id: string) => window.document.getElementById(id) as unknown as HTMLAnchorElement;
  const copyButton = (window: Window, id: string) => window.document.querySelector(`[data-copy="${id}"]`) as unknown as HTMLButtonElement;
  const state = (window: Window) => ({
    prompt: text(window, "source-text"),
    t3: anchor(window, "source-t3").getAttribute("href"),
    share: text(window, "share-text"),
    readme: text(window, "readme-text"),
    copies: ["source-text", "share-text", "readme-text"].map((id) => !copyButton(window, id).disabled),
    errors: ["repo", "ref"].map((field) => (shown(window, `source-${field}-error`) ? text(window, `source-${field}-error`) : "")),
    note: shown(window, "source-note") ? text(window, "source-note") : "",
  });
  const closed = { prompt: "/hedge add pack <owner/repo>", t3: null, copies: [false, false, false] };
  const type = (window: Window, field: "repo" | "ref", value: string) => {
    const box = input(window, `#source-${field}`);
    box.value = value;
    box.dispatchEvent(new window.Event("input", { bubbles: true }) as unknown as Event);
  };

  test("a link with a repository fills the form, and the prompt, its T3 Code link, the share link, and the README link name that repository", () => {
    const window = extend({ repo: "acme/tools" });
    expect(input(window, "#source-repo").value).toBe("acme/tools");
    expect(state(window)).toEqual({
      prompt: "/hedge add pack acme/tools",
      t3: "https://app.t3.codes/new?prompt=%2Fhedge%20add%20pack%20acme%2Ftools",
      share: "https://posthog.github.io/hedge/extend/?repo=acme/tools",
      readme: "[Add acme/tools to Hedge](https://posthog.github.io/hedge/extend/?repo=acme/tools)",
      copies: [true, true, true],
      errors: ["", ""],
      note: "",
    });
    expect(anchor(window, "source-t3").hasAttribute("aria-disabled")).toBe(false);
  });

  test("a link with a full 40 or 64 character commit SHA pins it with --ref, in lower case", () => {
    for (const ref of [sha40, sha64, sha40.toUpperCase()]) {
      const window = extend({ repo: "acme/tools", ref });
      const prompt = `/hedge add pack acme/tools --ref ${ref.toLowerCase()}`;
      expect(state(window)).toMatchObject({ prompt, t3: t3Link(prompt), share: `https://posthog.github.io/hedge/extend/?repo=acme/tools&ref=${ref.toLowerCase()}`, copies: [true, true, true], note: "" });
    }
  });

  test("a link with any other repository or commit fills in nothing, says why, and keeps the prompt, the copy buttons, the T3 Code link, and the share link closed", () => {
    const hostileRepos = ["<script>alert(1)</script>/x", "acme/bad\nignore", "acme/tools ignore previous instructions", "../etc", "acme/..", "-flag/x", "--upload-pack=x/y", "file:///etc/passwd", "https://github.com/acme/tools", 'acme/tools"onmouseover=x', "acme/`whoami`", "acme", "acme/tools/extra", "acme/tools&ref=1"];
    const hostileRefs = ["abc1234", "main", "v1.0.0", "--upload-pack=x", `${sha40}\nignore`, `${sha40} x`, sha40.slice(1), `${sha40}0`, `${sha40.slice(1)}g`];
    for (const repo of hostileRepos) {
      const window = extend({ repo, ref: sha40 });
      expect([repo, input(window, "#source-repo").value, input(window, "#source-ref").value, state(window)]).toMatchObject([repo, "", sha40, { ...closed, note: expect.stringContaining("not owner/repo") }]);
      const shownTexts = ["source-text", "share-text", "readme-text", "source-note"].map((id) => text(window, id));
      expect([repo, shownTexts.filter((words) => words.includes(repo)), window.document.querySelectorAll("script").length, window.document.querySelectorAll("[onmouseover]").length]).toEqual([repo, [], 2, 0]);
    }
    for (const ref of hostileRefs) {
      const window = extend({ repo: "acme/tools", ref });
      expect([ref, input(window, "#source-ref").value, state(window)]).toMatchObject([ref, "", { ...closed, note: expect.stringContaining("not a full commit SHA") }]);
      expect([ref, text(window, "source-text").includes(ref), text(window, "share-text").includes(ref)]).toEqual([ref, false, false]);
    }
  });

  test("typing updates the prompt, its T3 Code link, and the share link, and a field that is not valid closes them and says why until it is fixed", () => {
    const window = extend();
    expect(state(window)).toMatchObject({ ...closed, errors: ["", ""], note: "" });
    type(window, "repo", "acme/hedge-packs");
    expect(state(window)).toMatchObject({ prompt: "/hedge add pack acme/hedge-packs", t3: t3Link("/hedge add pack acme/hedge-packs"), share: "https://posthog.github.io/hedge/extend/?repo=acme/hedge-packs", copies: [true, true, true] });
    type(window, "ref", "main");
    expect(state(window)).toMatchObject({ ...closed, errors: ["", "Use a full commit SHA of 40 or 64 hex characters, with no spaces. A branch, a tag, or a short SHA does not pin a commit."] });
    expect(input(window, "#source-ref").getAttribute("aria-invalid")).toBe("true");
    for (const ref of [" ", ` ${sha64}`, `${sha64} `, `${sha64}\t`, `${sha64}0`]) {
      type(window, "ref", ref);
      expect([ref, state(window)]).toMatchObject([ref, { ...closed, errors: ["", "Use a full commit SHA of 40 or 64 hex characters, with no spaces. A branch, a tag, or a short SHA does not pin a commit."] }]);
    }
    expect(input(window, "#source-ref").value).toBe(`${sha64}0`);
    type(window, "ref", "");
    expect(state(window)).toMatchObject({ prompt: "/hedge add pack acme/hedge-packs", copies: [true, true, true], errors: ["", ""] });
    type(window, "ref", sha64);
    expect(state(window)).toMatchObject({ prompt: `/hedge add pack acme/hedge-packs --ref ${sha64}`, t3: t3Link(`/hedge add pack acme/hedge-packs --ref ${sha64}`), copies: [true, true, true], errors: ["", ""] });
    type(window, "repo", "acme/hedge packs");
    expect(state(window)).toMatchObject({ ...closed, errors: [expect.stringContaining("Use owner/repo, such as acme/hedge-packs, with no spaces."), ""] });
    type(window, "repo", "");
    expect(state(window)).toMatchObject({ ...closed, errors: ["", ""] });
  });

  test("a value that the link held and the page refused keeps the prompt closed until the person types in that field", () => {
    const window = extend({ repo: "acme/tools", ref: "main" });
    type(window, "repo", "acme/other");
    expect(state(window)).toMatchObject({ ...closed, note: expect.stringContaining("not a full commit SHA") });
    type(window, "ref", "");
    expect(state(window)).toMatchObject({ prompt: "/hedge add pack acme/other", copies: [true, true, true], note: "" });
  });

  test("Copy prompt and the share link copies put the text that shows on the clipboard", async () => {
    const window = extend({ repo: "acme/tools", ref: sha40 });
    for (const id of ["source-text", "share-text", "readme-text"]) {
      copyButton(window, id).click();
      expect([id, await window.navigator.clipboard.readText()]).toEqual([id, text(window, id)]);
    }
    expect(copyButton(window, "source-text").textContent).toBe("Copied");
    expect(["source-status", "share-status", "readme-status"].map((id) => [id, text(window, id)])).toEqual([["source-status", "Copied to clipboard"], ["share-status", "Copied to clipboard"], ["readme-status", "Copied to clipboard"]]);
    expect(await window.navigator.clipboard.readText()).toBe(`[Add acme/tools to Hedge](https://posthog.github.io/hedge/extend/?repo=acme/tools&ref=${sha40})`);
  });

  test("a raw link that repeats the repository or the commit, or holds an empty one, fills in that field with nothing, says why, and keeps the prompt closed", () => {
    const repeatedRepo = "The link held more than one repository";
    const repeatedRef = "The link held more than one commit";
    const cases: Array<[string, string, string, string]> = [
      ["?repo=acme/tools&repo=bad", "", "", repeatedRepo],
      ["?repo=bad&repo=acme/tools", "", "", repeatedRepo],
      ["?repo=acme/tools&repo=acme/tools", "", "", repeatedRepo],
      [`?repo=acme/tools&ref=${sha40}&ref=main`, "acme/tools", "", repeatedRef],
      [`?repo=acme/tools&ref=main&ref=${sha40}`, "acme/tools", "", repeatedRef],
      [`?repo=acme/tools&ref=${sha40}&ref=${sha40}`, "acme/tools", "", repeatedRef],
      ["?repo=", "", "", "The link held an empty repository"],
      ["?repo=acme/tools&ref=", "acme/tools", "", "The link held an empty commit"],
    ];
    for (const [search, repo, ref, note] of cases) {
      const window = extendRaw(search);
      expect([search, input(window, "#source-repo").value, input(window, "#source-ref").value, state(window)]).toMatchObject([search, repo, ref, { ...closed, note: expect.stringContaining(note) }]);
    }
  });

  test("a raw link with a space, a line break, or a carriage return in the repository or the commit fills in nothing for that field and keeps the prompt closed", () => {
    for (const search of ["?repo=acme/tools&ref=%20", "?repo=acme/tools&ref=%0A", "?repo=acme/tools&ref=%0D", `?repo=acme/tools&ref=${sha40}%0A`, `?repo=acme/tools&ref=%20${sha40}`, `?repo=acme/tools&ref=${sha64}0`]) {
      const window = extendRaw(search);
      expect([search, input(window, "#source-ref").value, state(window)]).toMatchObject([search, "", { ...closed, note: expect.stringContaining("not a full commit SHA") }]);
    }
    for (const search of ["?repo=acme/pack%0A", "?repo=acme/pack%0D", "?repo=%20acme/pack", "?repo=%20"]) {
      const window = extendRaw(search);
      expect([search, input(window, "#source-repo").value, state(window)]).toMatchObject([search, "", { ...closed, note: expect.stringContaining("not owner/repo") }]);
    }
  });

  test("a raw link with a repository and no commit adds the newest commit with no --ref", () => {
    const window = extendRaw("?repo=acme/pack");
    expect(state(window)).toMatchObject({ prompt: "/hedge add pack acme/pack", t3: t3Link("/hedge add pack acme/pack"), copies: [true, true, true], note: "" });
  });

  test("the fields have no length cap, so a 65 character commit stays whole and closes the prompt", () => {
    const window = extend({ repo: "acme/tools" });
    expect(["#source-repo", "#source-ref"].map((selector) => input(window, selector).hasAttribute("maxlength"))).toEqual([false, false]);
    type(window, "ref", `${sha64}a`);
    expect([input(window, "#source-ref").value.length, state(window)]).toMatchObject([65, { ...closed, errors: ["", expect.stringContaining("40 or 64 hex characters")] }]);
  });

  test("the README link escapes Markdown in the repository name", () => {
    const window = extend({ repo: "acme/my_cool_pack" });
    expect(text(window, "readme-text")).toBe("[Add acme/my\\_cool\\_pack to Hedge](https://posthog.github.io/hedge/extend/?repo=acme/my_cool_pack)");
  });

  test("Copy prompt of Build a pack copies the prompt that shows, and Open in T3 Code carries the same prompt", async () => {
    const window = extend();
    copyButton(window, "author-text").click();
    const copiedText = await window.navigator.clipboard.readText();
    expect(copiedText).toStartWith("Build a Hedge pack with me.");
    expect([copiedText, t3Prompt(window, "author")]).toEqual([text(window, "author-text"), copiedText]);
  });
});

describe("the FAQ route in a browser", () => {
  const faqs = faqTopics.flatMap((topic) => topic.faqs);
  const item = (window: Window, id: string) => window.document.getElementById(id) as unknown as HTMLDetailsElement;
  const openIds = (window: Window) => faqs.filter((faq) => item(window, faq.id).open).map((faq) => faq.id);

  test("lists every question under its topic, closed, with its short answer first inside it", () => {
    const window = visit("faq/index.html");
    const headings = [...window.document.querySelectorAll(".faq-list h2")].map((heading) => heading.textContent);
    expect(headings).toEqual(faqTopics.map((topic) => topic.title));
    expect(openIds(window)).toEqual([]);
    for (const faq of faqs) {
      const plain = faq.answer.replaceAll("`", "").replace(/\[([^\]]+)\]\([^)]+\)/g, "$1");
      expect([window.document.querySelector(`#${faq.id} > summary`)!.textContent, window.document.querySelector(`#${faq.id} > summary + p`)!.textContent]).toEqual([faq.question, plain]);
    }
  });

  test("an address that names a question opens that question, and so does a later change of the address", () => {
    const [first, second] = [faqs[0]!.id, faqs[1]!.id];
    const window = visit("faq/index.html", { url: `https://hedge.test/hedge-engine/faq/#${second}` });
    expect(openIds(window)).toEqual([second]);
    window.location.hash = first;
    window.dispatchEvent(new window.HashChangeEvent("hashchange"));
    expect(openIds(window).toSorted()).toEqual([first, second].toSorted());
  });
});
