import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { buildSite, type SiteFiles } from "../scripts/build-page.ts";
import { withLessons } from "../src/testing/lessons.ts";

const engineRoot = join(import.meta.dir, "..");
const hedgeProject = "phc_vatpy5EiZbDrY3QfPsGc7mfsDZPPXevgxn9kDLd8Bc99";
const captureHost = "https://us.i.posthog.com";
const earlyCapture = `${captureHost}/e/`;
const library = "https://us-assets.i.posthog.com/static/array.js";
const usageDoc = "https://github.com/PostHog/hedge/blob/main/docs/usage-data.md";

type Snippet = unknown[] & { _i: [string, Record<string, unknown> & { bootstrap: { distinctID: string } }][] };
type Early = { api_key: string; event: string; timestamp: string; properties: Record<string, unknown> };
type Sent = { url: string; body: Early; keepalive?: boolean };

let site: SiteFiles;
beforeAll(async () => {
  site = await buildSite({ ...withLessons(), audience: "public" });
});

const open: Window[] = [];
afterEach(async () => {
  for (const window of open.splice(0)) await window.happyDOM.close();
});

const pages = () => Object.entries(site).flatMap(([path, content]) => (path.endsWith(".html") ? [[path, content as string] as const] : []));

type Visit = { doNotTrack?: string; at?: string; query?: string; referrer?: string; beaconRefused?: boolean; preloaded?: { capture: (...call: unknown[]) => void }; prepare?: (window: Window) => void };
type Visited = Window & { sent: Sent[] };

function visit(path: string, { doNotTrack, at = "https://posthog.github.io/hedge/", query = "", referrer, beaconRefused, preloaded, prepare }: Visit = {}) {
  const window = new Window({ url: `${at}${path.replace(/index\.html$/, "")}${query}`, settings: { enableJavaScriptEvaluation: true, suppressInsecureJavaScriptEnvironmentWarning: true, disableJavaScriptFileLoading: true, disableCSSFileLoading: true } });
  open.push(window);
  const sent: Sent[] = [];
  Object.defineProperty(window.navigator, "sendBeacon", { value: (url: string, body: string) => (beaconRefused ? false : (sent.push({ url, body: JSON.parse(body) }), true)), configurable: true });
  Object.assign(window, { fetch: async (url: string, init: { body: string; keepalive: boolean }) => (sent.push({ url, body: JSON.parse(init.body), keepalive: init.keepalive }), new Response(null)) });
  if (doNotTrack) Object.defineProperty(window.navigator, "doNotTrack", { value: doNotTrack, configurable: true });
  if (referrer) Object.defineProperty(window.document, "referrer", { value: referrer, configurable: true });
  if (preloaded) Object.assign(window, { posthog: preloaded });
  prepare?.(window);
  window.document.write(site[path] as string);
  window.document.addEventListener("click", (event) => {
    if ((event.target as unknown as Element).closest("a")) event.preventDefault();
  });
  return Object.assign(window, { sent }) as Visited;
}

const press = (window: Window, link: unknown) => (link as EventTarget).dispatchEvent(new window.MouseEvent("click", { bubbles: true, cancelable: true }) as unknown as Event);
const snippetOf = (window: Window) => (window as unknown as { posthog?: Snippet }).posthog;
const libraryScripts = (window: Window) => [...window.document.querySelectorAll("script[src]")].map((script) => script.getAttribute("src")).filter((src) => src === library);
const queued = (window: Window) => [...(snippetOf(window) ?? [])].filter((call) => Array.isArray(call) && call[0] === "capture");
const events = (window: Visited) => window.sent.map(({ body }) => [body.event, Object.fromEntries(Object.entries(body.properties).filter(([key]) => !key.startsWith("$") && key !== "distinct_id"))]);

function loadLibrary(window: Window) {
  const calls: unknown[][] = [];
  Object.assign(window, { posthog: { __loaded: true, capture: (...call: unknown[]) => calls.push(call) } });
  return calls;
}

function sentId(window: Visited) {
  press(window, window.document.querySelector('header a[data-event="get_started_clicked"]'));
  return window.sent.at(-1)!.body.properties.distinct_id as string;
}

function copy(window: Window, id: string) {
  const button = window.document.querySelector(`[data-copy="${id}"]`) as unknown as HTMLButtonElement;
  const settled = new Promise<string>((resolve) => new window.MutationObserver(() => resolve(button.textContent!)).observe(button as never, { childList: true, characterData: true, subtree: true }));
  button.click();
  return settled;
}

const trackedLinks = [
  ["get_started_clicked", /^(No Hedge yet\? )?Get started$/],
  ["slack_pair_opened", /^Open in T3 Code$/],
  ["slack_pack_clicked", /^set up the Slack pack$/],
  ["install_clicked", /^Install Hedge$/],
] as const;

describe("site analytics", () => {
  test("every built route starts PostHog with the Hedge project key, the US capture host, a page-load ID, and no cookies, storage, profiles, autocapture, or replay", () => {
    for (const [path] of pages()) {
      const window = visit(path);
      const [key, config] = snippetOf(window)!._i[0]!;
      expect([path, key, config.api_host, libraryScripts(window).length]).toEqual([path, hedgeProject, captureHost, 1]);
      expect([path, config]).toMatchObject([path, { persistence: "memory", person_profiles: "never", autocapture: false, capture_pageview: true, capture_pageleave: false, disable_session_recording: true, disable_surveys: true, advanced_disable_flags: true, disable_external_dependency_loading: true, respect_dnt: true }]);
      expect(config.bootstrap.distinctID).toMatch(/^hv-[0-9a-f]{12}$/);
    }
    expect(snippetOf(visit("index.html"))!._i[0]![1].bootstrap.distinctID).not.toBe(snippetOf(visit("index.html"))!._i[0]![1].bootstrap.distinctID);
  });

  test("a browser that sends Do Not Track starts no PostHog, loads no library, and sends no click or copy", async () => {
    for (const value of ["1", "yes"]) {
      const window = visit("slack/index.html", { doNotTrack: value });
      press(window, window.document.querySelector('header a[data-event="get_started_clicked"]'));
      press(window, window.document.querySelector('a[data-event="slack_pair_opened"]'));
      expect(await copy(window, "pair-text")).toBe("Copied");
      expect([value, snippetOf(window), libraryScripts(window), window.sent]).toEqual([value, undefined, [], []]);
    }
    expect(libraryScripts(visit("index.html", { doNotTrack: "0" }))).toEqual([library]);
  });

  test("a copy of the site anywhere but /hedge/ on posthog.github.io, such as a local build, a team build, or a preview under another path, starts no PostHog, loads no library, and sends nothing", () => {
    for (const at of ["http://127.0.0.1:8080/hedge/", "http://localhost:3000/", "https://hedge.test/hedge/", "https://team.example.com/hedge/", "https://posthog.github.io.example.com/hedge/", "https://posthog.github.io/hedge-preview/", "https://posthog.github.io/"]) {
      const window = visit("index.html", { at });
      press(window, window.document.querySelector('header a[data-event="get_started_clicked"]'));
      expect([at, snippetOf(window), libraryScripts(window), window.sent]).toEqual([at, undefined, [], []]);
    }
  });

  test("a page that already has a PostHog client sends neither clicks nor copies through it on another host, under another path, or with Do Not Track", async () => {
    for (const [at, doNotTrack] of [["https://team.example.com/hedge/"], ["https://posthog.github.io/hedge-preview/"], ["https://posthog.github.io/hedge/", "1"], ["https://posthog.github.io/hedge/", "yes"]] as [string, string?][]) {
      const calls: unknown[][] = [];
      const window = visit("start/index.html", { at, doNotTrack, preloaded: { capture: (...call) => calls.push(call) } });
      press(window, window.document.querySelector('header a[data-event="get_started_clicked"]'));
      expect([at, doNotTrack, await copy(window, "start-text"), calls, window.sent]).toEqual([at, doNotTrack, "Copied", [], []]);
    }
  });

  test("a click before PostHog's library loads goes straight to the capture endpoint with the page-load ID, the page address with its campaign tags, and the referrer, and stays out of the library's queue", () => {
    const window = visit("slack/index.html", { query: "?utm_source=slack&utm_content=intro", referrer: "https://app.slack.com/" });
    press(window, window.document.querySelector('header a[data-event="get_started_clicked"]'));
    const distinctID = snippetOf(window)!._i[0]![1].bootstrap.distinctID;
    expect(window.sent).toEqual([
      {
        url: earlyCapture,
        body: {
          api_key: hedgeProject,
          event: "get_started_clicked",
          timestamp: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
          properties: { place: "header", utm_source: "slack", utm_content: "intro", distinct_id: distinctID, $current_url: "https://posthog.github.io/hedge/slack/?utm_source=slack&utm_content=intro", $host: "posthog.github.io", $pathname: "/hedge/slack/", $referrer: "https://app.slack.com/", $lib: "hedge-site", $process_person_profile: false },
        },
      },
    ]);
    expect(queued(window)).toEqual([]);
  });

  test("a page with no referrer and no campaign tags sends neither", () => {
    const window = visit("index.html", { query: "?ref=elsewhere" });
    press(window, window.document.querySelector(".hero-ship a[data-event]"));
    expect(Object.keys(window.sent[0]!.body.properties).toSorted()).toEqual(["$current_url", "$host", "$lib", "$pathname", "$process_person_profile", "distinct_id", "place"]);
  });

  test("an early click sends the page address and a same-site referrer with only their campaign tags, and no other query field, fragment, or credentials", () => {
    const window = visit("extend/index.html", { query: "?repo=org/private-pack&utm_source=slack&ref=abc123#frag", referrer: "https://user:secret@posthog.github.io/hedge/extend/?repo=org/private-pack&ref=abc123&utm_content=home#frag" });
    press(window, window.document.querySelector('header a[data-event="get_started_clicked"]'));
    const { $current_url, $referrer, $pathname } = window.sent[0]!.body.properties;
    expect([$current_url, $referrer, $pathname]).toEqual(["https://posthog.github.io/hedge/extend/?utm_source=slack", "https://posthog.github.io/hedge/extend/?utm_content=home", "/hedge/extend/"]);
    const empty = visit("extend/index.html", { query: "?utm_source=&repo=org/private-pack" });
    press(empty, empty.document.querySelector('header a[data-event="get_started_clicked"]'));
    expect(empty.sent[0]!.body.properties.$current_url).toBe("https://posthog.github.io/hedge/extend/?utm_source=");
  });

  test("before posthog-js sends an event, the site strips every query field but the campaign tags, and the fragment, from each page address and referrer, and drops the search words of a referrer, in the event and in its person fields", () => {
    const before_send = snippetOf(visit("index.html"))!._i[0]![1].before_send as (event: unknown) => unknown;
    const leaky = "https://posthog.github.io/hedge/extend/?repo=org/private-pack&ref=abc123&utm_source=slack#frag";
    const clean = "https://posthog.github.io/hedge/extend/?utm_source=slack";
    const fields = () => ({ $current_url: leaky, $referrer: leaky, $initial_current_url: leaky, $initial_referrer: leaky, $session_entry_url: leaky, $session_entry_referrer: leaky, ph_keyword: "org private pack", $initial_ph_keyword: "org private pack", $session_entry_ph_keyword: "org private pack", $search_engine: "google" });
    const cleaned = { $current_url: clean, $referrer: clean, $initial_current_url: clean, $initial_referrer: clean, $session_entry_url: clean, $session_entry_referrer: clean, $search_engine: "google" };
    const event = { event: "$pageview", properties: { ...fields(), $pathname: "/hedge/extend/", $referring_domain: "posthog.github.io", place: "header", $set: fields(), $set_once: fields() }, $set: fields(), $set_once: fields() };
    expect(before_send(event)).toEqual({ event: "$pageview", properties: { ...cleaned, $pathname: "/hedge/extend/", $referring_domain: "posthog.github.io", place: "header", $set: cleaned, $set_once: cleaned }, $set: cleaned, $set_once: cleaned });
    expect(before_send({ event: "$pageview", properties: { $current_url: "https://posthog.github.io/hedge/?utm_source=&ref=x", $referrer: "$direct", $initial_referrer: "/hedge/extend/?repo=org/private-pack&utm_term=hub#frag", $session_entry_referrer: "//posthog.github.io/hedge/extend/?ref=abc123" } })).toEqual({ event: "$pageview", properties: { $current_url: "https://posthog.github.io/hedge/?utm_source=", $referrer: "$direct", $initial_referrer: "/hedge/extend/?utm_term=hub", $session_entry_referrer: "https://posthog.github.io/hedge/extend/" } });
    expect(before_send(null)).toBeNull();
  });

  test("an early click keeps a campaign tag that the address names with no value", () => {
    const window = visit("slack/index.html", { query: "?utm_source=&utm_content=intro" });
    press(window, window.document.querySelector('a[data-event="slack_pack_clicked"]'));
    expect(events(window)).toEqual([["slack_pack_clicked", { place: "slack", utm_source: "", utm_content: "intro" }]]);
  });

  test("an early click carries each of the five campaign tags it finds in the address", () => {
    const window = visit("slack/index.html", { query: "?utm_source=slack&utm_medium=app&utm_campaign=pair&utm_content=home&utm_term=hub&gclid=x" });
    press(window, window.document.querySelector('a[data-event="slack_pack_clicked"]'));
    expect(events(window)).toEqual([["slack_pack_clicked", { place: "slack", utm_source: "slack", utm_medium: "app", utm_campaign: "pair", utm_content: "home", utm_term: "hub" }]]);
  });

  test("Global Privacy Control, Do Not Track on the window or as msDoNotTrack, and a PostHog opt-out stored in local storage or a cookie each load no library and send no early click or copy", async () => {
    const optOutKey = `__ph_opt_in_out_${hedgeProject}`;
    const signals: [string, (window: Window) => void][] = [
      ["globalPrivacyControl true", (window) => Object.defineProperty(window.navigator, "globalPrivacyControl", { value: true, configurable: true })],
      ["globalPrivacyControl 1", (window) => Object.defineProperty(window.navigator, "globalPrivacyControl", { value: "1", configurable: true })],
      ["window.doNotTrack", (window) => Object.defineProperty(window, "doNotTrack", { value: "1", configurable: true })],
      ["msDoNotTrack", (window) => Object.defineProperty(window.navigator, "msDoNotTrack", { value: "1", configurable: true })],
      ["stored opt-out", (window) => window.localStorage.setItem(optOutKey, "0")],
      ["stored opt-out as JSON", (window) => window.localStorage.setItem(optOutKey, '"false"')],
      ["cookie opt-out", (window) => (window.document.cookie = `${optOutKey}=0; path=/`)],
      ["navigator.doNotTrack true", (window) => Object.defineProperty(window.navigator, "doNotTrack", { value: "true", configurable: true })],
      ["globalPrivacyControl number 1", (window) => Object.defineProperty(window.navigator, "globalPrivacyControl", { value: 1, configurable: true })],
      ["window.doNotTrack number 1", (window) => Object.defineProperty(window, "doNotTrack", { value: 1, configurable: true })],
      ["stored opt-out in single quotes", (window) => window.localStorage.setItem(optOutKey, "'no'")],
      ["malformed opt-out cookie, then one that opts out", (window) => Object.defineProperty(window.document, "cookie", { get: () => `${optOutKey}=%E0%A4%A; other=1; ${optOutKey}=0`, configurable: true })],
    ];
    for (const [signal, prepare] of signals) {
      const window = visit("slack/index.html", { prepare });
      press(window, window.document.querySelector('header a[data-event="get_started_clicked"]'));
      expect(await copy(window, "pair-text")).toBe("Copied");
      expect([signal, snippetOf(window), libraryScripts(window), window.sent]).toEqual([signal, undefined, [], []]);
    }
    const counted: [string, (window: Window) => void][] = [
      ["stored opt-in", (window) => window.localStorage.setItem(optOutKey, "1")],
      ["stored value with an unmatched opening quote", (window) => window.localStorage.setItem(optOutKey, '"0')],
      ["stored value with an unmatched closing quote", (window) => window.localStorage.setItem(optOutKey, "0'")],
      ["stored value with mismatched quotes", (window) => window.localStorage.setItem(optOutKey, `"0'`)],
      ...(["0", "false", "no", "unspecified", "TRUE"] as const).map((value) => [`navigator.doNotTrack ${value}`, (window: Window) => Object.defineProperty(window.navigator, "doNotTrack", { value, configurable: true })] as [string, (window: Window) => void]),
      ...([false, 0, "0"] as const).map((value) => [`globalPrivacyControl ${JSON.stringify(value)}`, (window: Window) => Object.defineProperty(window.navigator, "globalPrivacyControl", { value, configurable: true })] as [string, (window: Window) => void]),
    ];
    for (const [signal, prepare] of counted) expect([signal, libraryScripts(visit("index.html", { prepare }))]).toEqual([signal, [library]]);
  });

  test("storage that throws on read still lets the page count", () => {
    const window = visit("index.html", { prepare: (window) => Object.defineProperty(window, "localStorage", { get: () => { throw new Error("blocked"); }, configurable: true }) });
    expect(libraryScripts(window)).toEqual([library]);
  });

  test("when the browser refuses the beacon, the click goes out as a keepalive fetch to the same endpoint", () => {
    const window = visit("index.html", { beaconRefused: true });
    press(window, window.document.querySelector(".finale a[data-event]"));
    expect(window.sent.map(({ url, keepalive, body }) => [url, keepalive, body.event, body.properties.place])).toEqual([[earlyCapture, true, "get_started_clicked", "closing"]]);
  });

  test("once PostHog's library has loaded, a click goes through it as a beacon and never also straight to the endpoint", async () => {
    const window = visit("slack/index.html");
    const calls = loadLibrary(window);
    press(window, window.document.querySelector('a[data-event="slack_pair_opened"]'));
    await copy(window, "pair-text");
    expect([calls, window.sent]).toEqual([
      [
        ["slack_pair_opened", { place: "slack" }, { send_instantly: true, transport: "sendBeacon" }],
        ["prompt_copied", { prompt: "pair" }, { send_instantly: true, transport: "sendBeacon" }],
      ],
      [],
    ]);
  });

  test("a middle click on Get started, which opens it in a new tab, sends get_started_clicked too, and other buttons send nothing", () => {
    const window = visit("index.html");
    const link = window.document.querySelector('header a[data-event="get_started_clicked"]')!;
    for (const button of [1, 2]) link.dispatchEvent(new window.MouseEvent("auxclick", { bubbles: true, button }));
    expect(events(window)).toEqual([["get_started_clicked", { place: "header" }]]);
  });

  test("every Get started link sends get_started_clicked with the place it sits in, the Slack page sends its pair, pack, and install links, and no other link sends an event", () => {
    const sections = [["header.top", "header"], ["footer.foot", "footer"], [".tray", "packs-tray"], [".lesson-rail", "lesson-rail"], [".lesson-end", "lesson-end"], [".hero-ship", "hero"], [".packs-hero", "packs"], ['[aria-labelledby="learn-start-h"]', "learn"], ['[aria-labelledby="finale-h"]', "closing"], ["#pair-hub, #what", "slack"], ['[aria-labelledby="faq-more-h"]', "faq"]] as const;
    const placeOf = (link: Element) => sections.find(([selector]) => link.closest(selector))?.[1];
    const seen = new Set<string>();
    for (const [path] of pages()) {
      const window = visit(path);
      for (const link of window.document.querySelectorAll("a")) {
        const before = window.sent.length;
        press(window, link);
        const sent = events(window).slice(before);
        const text = link.textContent!.trim();
        const expected = trackedLinks.find(([event, pattern]) => pattern.test(text) && (event === "get_started_clicked" || path === "slack/index.html"))?.[0];
        expect([path, text, sent.map(([event]) => event)]).toEqual([path, text, expected ? [expected] : []]);
        if (!expected) continue;
        expect([path, text, sent[0]![1]]).toEqual([path, text, { place: placeOf(link as unknown as Element) }]);
        seen.add(`${expected}:${(sent[0]![1] as { place: string }).place}`);
      }
    }
    expect([...seen].toSorted()).toEqual(["get_started_clicked:closing", "get_started_clicked:faq", "get_started_clicked:footer", "get_started_clicked:header", "get_started_clicked:hero", "get_started_clicked:learn", "get_started_clicked:lesson-end", "get_started_clicked:lesson-rail", "get_started_clicked:packs", "get_started_clicked:packs-tray", "install_clicked:slack", "slack_pack_clicked:slack", "slack_pair_opened:slack"]);
  });

  test("each copy of a setup prompt or the Linux line sends prompt_copied with which one, and a refused copy sends nothing", async () => {
    const copied = async (path: string, id: string, refuse = false) => {
      const window = visit(path);
      if (refuse) window.navigator.clipboard.writeText = () => Promise.reject(new Error("refused"));
      await copy(window, id);
      return events(window);
    };
    expect(await copied("start/index.html", "start-text")).toEqual([["prompt_copied", { prompt: "start" }]]);
    expect(await copied("start/index.html", "by-hand-text")).toEqual([["prompt_copied", { prompt: "by-hand" }]]);
    expect(await copied("slack/index.html", "pair-text")).toEqual([["prompt_copied", { prompt: "pair" }]]);
    const packs = visit("packs/index.html");
    (packs.document.querySelector('input[name="pack"]') as unknown as HTMLInputElement).click();
    await copy(packs, "install-text");
    expect([await packs.navigator.clipboard.readText(), events(packs)]).toEqual([packs.document.getElementById("install-text")!.textContent, [["prompt_copied", { prompt: "install" }]]]);
    expect(packs.document.getElementById("install-text")!.textContent).toContain("hedge packs --add");
    expect(await copied("start/index.html", "start-text", true)).toEqual([]);
  });

  test("the visit banner asks once; Allow keeps the page-load ID as the visit code, puts it in the start prompt, and the next page starts with it", async () => {
    const first = visit("start/index.html");
    const banner = () => first.document.querySelector(".visit-banner");
    const prompt = (window: Window) => window.document.getElementById("start-text")!.textContent!;
    const code = sentId(first);
    expect([banner()?.textContent, prompt(first).includes("Visit code")]).toEqual([expect.stringContaining("May we keep a random visit code in this browser"), false]);
    press(first, first.document.querySelector('[data-visit="allow"]'));
    expect([banner(), first.localStorage.getItem("hedge-visit"), prompt(first).split("\n").at(-1)]).toEqual([null, code, `- Visit code: ${code}`]);
    expect(await copy(first, "start-text")).toBe("Copied");
    expect(await first.navigator.clipboard.readText()).toContain(`- Visit code: ${code}`);
    const next = visit("start/index.html", { prepare: (window) => window.localStorage.setItem("hedge-visit", code) });
    expect([sentId(next), next.document.querySelector(".visit-banner"), prompt(next).split("\n").at(-1)]).toEqual([code, null, `- Visit code: ${code}`]);
  });

  test("a No thanks in another tab takes the code back out of this tab's prompt and closes its banner", () => {
    const allowed = visit("start/index.html");
    press(allowed, allowed.document.querySelector('[data-visit="allow"]'));
    expect(allowed.document.getElementById("start-text")!.textContent).toContain("- Visit code: ");
    const answeredElsewhere = (window: Visited, value: string) => (window.localStorage.setItem("hedge-visit", value), window.dispatchEvent(new window.StorageEvent("storage", { key: "hedge-visit", newValue: value })));
    answeredElsewhere(allowed, "no");
    expect(allowed.document.getElementById("start-text")!.textContent).not.toContain("Visit code");
    const asking = visit("start/index.html");
    answeredElsewhere(asking, "no");
    expect(asking.document.querySelector(".visit-banner")).toBeNull();
  });

  test("No thanks keeps only the answer: no code in the prompt, a new ID on the next page, and no banner again", () => {
    const first = visit("start/index.html");
    press(first, first.document.querySelector('[data-visit="decline"]'));
    expect([first.document.querySelector(".visit-banner"), first.localStorage.getItem("hedge-visit"), first.document.getElementById("start-text")!.textContent!.includes("Visit code")]).toEqual([null, "no", false]);
    const next = visit("start/index.html", { prepare: (window) => window.localStorage.setItem("hedge-visit", "no") });
    expect([next.document.querySelector(".visit-banner"), sentId(next) === sentId(first), next.document.getElementById("start-text")!.textContent!.includes("Visit code")]).toEqual([null, false, false]);
  });

  test("with Do Not Track, on another host, or with stored text that is not a code, the prompt never carries a visit code and no banner shows", () => {
    const stored = (value: string) => (window: Window) => window.localStorage.setItem("hedge-visit", value);
    for (const [label, options] of [["dnt", { doNotTrack: "1", prepare: stored("hv-3f9a2c7d1b8e") }], ["host", { at: "https://team.example.com/hedge/", prepare: stored("hv-3f9a2c7d1b8e") }], ["text", { prepare: stored("Jane Doe") }], ["dnt-fresh", { doNotTrack: "1" }]] as [string, Visit][]) {
      const window = visit("start/index.html", options);
      expect([label, window.document.querySelector(".visit-banner"), window.document.getElementById("start-text")!.textContent!.includes("Visit code")]).toEqual([label, null, false]);
    }
  });

  test("the Packs page prompt never carries the visit code", () => {
    const packs = visit("packs/index.html", { prepare: (window) => window.localStorage.setItem("hedge-visit", "hv-3f9a2c7d1b8e") });
    (packs.document.querySelector('input[name="pack"]') as unknown as HTMLInputElement).click();
    expect(packs.document.getElementById("install-text")!.textContent).not.toContain("hv-3f9a2c7d1b8e");
  });

  test("the footer of every route links the usage data page, and the README links it too", () => {
    for (const [path] of pages()) {
      const links = [...visit(path).document.querySelectorAll("footer a")].filter((link) => link.getAttribute("href") === usageDoc).map((link) => link.textContent);
      expect([path, links]).toEqual([path, ["Usage data"]]);
    }
    expect(readFileSync(join(engineRoot, "README.md"), "utf8")).toContain("(docs/usage-data.md)");
  });

  test("the usage data page names every event, place, copied prompt, and early-send field the site sends, the campaign fields, the hosts, and what the site keeps in browser storage", () => {
    const doc = readFileSync(join(engineRoot, "docs/usage-data.md"), "utf8");
    const html = pages().map(([, content]) => content).join("\n");
    const sent = new Set(["$pageview", "prompt_copied", "place", "prompt", ...[...html.matchAll(/data-event="([^"]+)"/g)].map((match) => match[1]!), ...[...html.matchAll(/data-place="([^"]+)"/g)].map((match) => match[1]!), ...[...html.matchAll(/data-copy="([^"]+)-text"/g)].map((match) => match[1]!)]);
    const early = ["distinct_id", "$current_url", "$host", "$pathname", "$referrer", "$lib", "hedge-site", "$process_person_profile", "timestamp"];
    expect([...[...sent, ...early].map((word) => `\`${word}\``), "`us.i.posthog.com`", "`us.i.posthog.com/e/`", "`posthog.github.io/hedge/`", "Do Not Track", "`utm_source`", "`utm_content`", "`gclid`", "`hedge-packs`", "`hedge-theme`", "`hedge-visit`", "Visit code", "`app.t3.codes`", "sendBeacon", "keepalive", "IP address", "user agent"].filter((word) => !doc.includes(word))).toEqual([]);
    expect(doc).not.toMatch(/cannot link|impossible to link/i);
  });
});
