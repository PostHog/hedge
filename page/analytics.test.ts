import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { buildSite, type SiteFiles } from "../scripts/build-page.ts";
import { withLessons } from "../src/testing/lessons.ts";

const engineRoot = join(import.meta.dir, "..");
const hedgeProject = "phc_vatpy5EiZbDrY3QfPsGc7mfsDZPPXevgxn9kDLd8Bc99";
const captureHost = "https://us.i.posthog.com";
const library = "https://us-assets.i.posthog.com/static/array.js";
const usageDoc = "https://github.com/PostHog/hedge/blob/main/docs/usage-data.md";

type Snippet = unknown[] & { _i: [string, Record<string, unknown>][] };

let site: SiteFiles;
beforeAll(async () => {
  site = await buildSite({ ...withLessons(), audience: "public" });
});

const open: Window[] = [];
afterEach(async () => {
  for (const window of open.splice(0)) await window.happyDOM.close();
});

const pages = () => Object.entries(site).flatMap(([path, content]) => (path.endsWith(".html") ? [[path, content as string] as const] : []));

type Visit = { doNotTrack?: string; at?: string; preloaded?: { capture: (...call: unknown[]) => void } };

function visit(path: string, { doNotTrack, at = "https://posthog.github.io/hedge/", preloaded }: Visit = {}) {
  const window = new Window({ url: `${at}${path.replace(/index\.html$/, "")}`, settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true, disableJavaScriptFileLoading: true, disableCSSFileLoading: true } });
  open.push(window);
  if (doNotTrack) Object.defineProperty(window.navigator, "doNotTrack", { value: doNotTrack, configurable: true });
  if (preloaded) Object.assign(window, { posthog: preloaded });
  window.document.write(site[path] as string);
  window.document.addEventListener("click", (event) => {
    if ((event.target as unknown as Element).closest("a")) event.preventDefault();
  });
  return window;
}

const press = (window: Window, link: unknown) => (link as EventTarget).dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
const snippetOf = (window: Window) => (window as unknown as { posthog?: Snippet }).posthog;
const libraryScripts = (window: Window) => [...window.document.querySelectorAll("script[src]")].map((script) => script.getAttribute("src")).filter((src) => src === library);
const captures = (window: Window) => [...(snippetOf(window) ?? [])].filter((call) => Array.isArray(call) && call[0] === "capture");

describe("site analytics", () => {
  test("every built route starts PostHog with the Hedge project key, the US capture host, and no cookies, storage, profiles, autocapture, or replay", () => {
    for (const [path] of pages()) {
      const window = visit(path);
      const [key, config] = snippetOf(window)!._i[0]!;
      expect([path, key, config.api_host, libraryScripts(window).length]).toEqual([path, hedgeProject, captureHost, 1]);
      expect([path, config]).toMatchObject([path, { persistence: "memory", person_profiles: "never", autocapture: false, capture_pageview: true, capture_pageleave: false, disable_session_recording: true, disable_surveys: true, advanced_disable_flags: true, disable_external_dependency_loading: true, respect_dnt: true }]);
    }
  });

  test("a browser that sends Do Not Track starts no PostHog and loads no library", () => {
    for (const value of ["1", "yes"]) {
      const window = visit("index.html", { doNotTrack: value });
      expect([value, snippetOf(window), libraryScripts(window)]).toEqual([value, undefined, []]);
    }
    expect(libraryScripts(visit("index.html", { doNotTrack: "0" }))).toEqual([library]);
  });

  test("a copy of the site anywhere but /hedge/ on posthog.github.io, such as a local build, a team build, or a preview under another path, starts no PostHog and loads no library", () => {
    for (const at of ["http://127.0.0.1:8080/hedge/", "http://localhost:3000/", "https://hedge.test/hedge/", "https://team.example.com/hedge/", "https://posthog.github.io.example.com/hedge/", "https://posthog.github.io/hedge-preview/", "https://posthog.github.io/"]) {
      const window = visit("index.html", { at });
      press(window, window.document.querySelector('header a[data-event="get_started_clicked"]'));
      expect([at, snippetOf(window), libraryScripts(window)]).toEqual([at, undefined, []]);
    }
  });

  test("a page that already has a PostHog client sends neither clicks nor copies through it on another host, under another path, or with Do Not Track", async () => {
    for (const [at, doNotTrack] of [["https://team.example.com/hedge/"], ["https://posthog.github.io/hedge-preview/"], ["https://posthog.github.io/hedge/", "1"], ["https://posthog.github.io/hedge/", "yes"]] as [string, string?][]) {
      const calls: unknown[][] = [];
      const window = visit("start/index.html", { at, doNotTrack, preloaded: { capture: (...call) => calls.push(call) } });
      press(window, window.document.querySelector('header a[data-event="get_started_clicked"]'));
      const copy = window.document.querySelector('[data-copy="start-text"]') as unknown as HTMLButtonElement;
      copy.click();
      for (let turn = 0; turn < 50; turn++) await Promise.resolve();
      expect([at, doNotTrack, copy.textContent, calls]).toEqual([at, doNotTrack, "Copied", []]);
    }
  });

  test("a middle click on Get started, which opens it in a new tab, sends get_started_clicked too, and other buttons send nothing", () => {
    const window = visit("index.html");
    const link = window.document.querySelector('header a[data-event="get_started_clicked"]')!;
    for (const button of [1, 2]) link.dispatchEvent(new window.MouseEvent("auxclick", { bubbles: true, button }));
    expect(captures(window)).toEqual([["capture", "get_started_clicked", { place: "header" }, { send_instantly: true }]]);
  });

  test("every Get started link sends get_started_clicked with the place it sits in, and no other link sends an event", () => {
    const places = new Set<string>();
    const isGetStarted = (link: Element) => /^(No Hedge yet\? )?Get started$/.test(link.textContent!.trim());
    const pressed = (window: Window, index: number) => {
      const link = window.document.querySelectorAll("a")[index]!;
      const before = captures(window).length;
      const reached = !press(window, link);
      const sent = captures(window).slice(before);
      const state = `${window.location.origin}${window.location.pathname} doNotTrack=${window.navigator.doNotTrack} snippet=${Array.isArray(snippetOf(window))} reached=${reached}`;
      return { text: link.textContent!.trim(), at: state, sent };
    };
    for (const [path] of pages()) {
      const window = visit(path);
      const url = `${window.location.origin}${window.location.pathname} doNotTrack=unspecified snippet=true reached=true`;
      [...window.document.querySelectorAll("a")].forEach((link, index) => {
        const getStarted = isGetStarted(link as unknown as Element);
        const { text, at, sent } = pressed(getStarted ? visit(path) : window, index);
        expect([path, text, at, sent.length]).toEqual([path, text, url, getStarted ? 1 : 0]);
        if (!getStarted) return;
        const [, event, properties, options] = sent[0] as [string, string, { place: string }, unknown];
        expect([path, event, options]).toEqual([path, "get_started_clicked", { send_instantly: true }]);
        places.add(properties.place);
      });
    }
    expect([...places].toSorted()).toEqual(["footer", "header", "hero", "packs"]);
  });

  test("each copy of a setup prompt or the Linux line sends prompt_copied with which one, and a refused copy sends nothing", async () => {
    const copy = async (path: string, id: string, refuse = false) => {
      const window = visit(path);
      if (refuse) window.navigator.clipboard.writeText = () => Promise.reject(new Error("refused"));
      (window.document.querySelector(`[data-copy="${id}"]`) as unknown as HTMLButtonElement).click();
      for (let turn = 0; turn < 5; turn++) await Promise.resolve();
      return captures(window);
    };
    expect(await copy("start/index.html", "start-text")).toEqual([["capture", "prompt_copied", { prompt: "start" }, { send_instantly: true }]]);
    expect(await copy("start/index.html", "by-hand-text")).toEqual([["capture", "prompt_copied", { prompt: "by-hand" }, { send_instantly: true }]]);
    const packs = visit("packs/index.html");
    (packs.document.querySelector('input[name="pack"]') as unknown as HTMLInputElement).click();
    (packs.document.querySelector('[data-copy="install-text"]') as unknown as HTMLButtonElement).click();
    for (let turn = 0; turn < 5; turn++) await Promise.resolve();
    expect([await packs.navigator.clipboard.readText(), captures(packs)]).toEqual([packs.document.getElementById("install-text")!.textContent, [["capture", "prompt_copied", { prompt: "install" }, { send_instantly: true }]]]);
    expect(packs.document.getElementById("install-text")!.textContent).toContain("hedge packs --add");
    expect(await copy("start/index.html", "start-text", true)).toEqual([]);
  });

  test("the footer of every route links the usage data page, and the README links it too", () => {
    for (const [path] of pages()) {
      const links = [...visit(path).document.querySelectorAll("footer a")].filter((link) => link.getAttribute("href") === usageDoc).map((link) => link.textContent);
      expect([path, links]).toEqual([path, ["Usage data"]]);
    }
    expect(readFileSync(join(engineRoot, "README.md"), "utf8")).toContain("(docs/usage-data.md)");
  });

  test("the usage data page names every event and field the site sends, the campaign fields of a tagged link, the one host that sends, the host it sends to, and what the Packs page keeps in session storage", () => {
    const doc = readFileSync(join(engineRoot, "docs/usage-data.md"), "utf8");
    const html = pages().map(([, content]) => content).join("\n");
    const events = new Set(["$pageview", "prompt_copied", ...[...html.matchAll(/data-event="([^"]+)"/g)].map((match) => match[1]!)]);
    const fields = ["place", "prompt", ...[...html.matchAll(/data-place="([^"]+)"/g)].map((match) => match[1]!), "start", "install", "by-hand"];
    expect([...[...events, ...fields].map((word) => `\`${word}\``), "`us.i.posthog.com`", "`posthog.github.io/hedge/`", "Do Not Track", "`utm_source`", "`gclid`", "`hedge-packs`", "`app.t3.codes`"].filter((word) => !doc.includes(word))).toEqual([]);
  });
});
