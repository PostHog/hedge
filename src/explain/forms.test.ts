import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Window } from "happy-dom";
import { pageData } from "../../scripts/build-page.ts";
import { loadPacks } from "../pack/manifest.ts";
import type { LoadedPack } from "../pack/types.ts";
import { repoRoot } from "../testing/cli.ts";
import { tempDirs } from "../testing/git.ts";
import { explainerCard } from "./card.ts";
import type { Explainer } from "./explainer.ts";
import { packExplainer, storyHeading } from "./pack.ts";
import { packsExplainer, profileExplainer, siteUrl } from "./packs.ts";
import { explainerText } from "./text.ts";

const temp = tempDirs();
const windows: Window[] = [];
afterAll(async () => {
  for (const window of windows.splice(0)) await window.happyDOM.close();
  temp.cleanup();
});

const packs = (await loadPacks(repoRoot)).filter((pack) => pack.manifest.name !== "base");

const explainers = (): Array<[string, Explainer]> => [
  ["packs", packsExplainer(packs.map((pack) => pack.manifest))],
  ["packs without a pick", packsExplainer([])],
  ["profile", profileExplainer("ada/ada-hedge")],
  ["profile without a name", profileExplainer()],
  ...packs.map((pack): [string, Explainer] => [`pack ${pack.manifest.name}`, packExplainer(pack)]),
];

const flat = (text: string) => text.replace(/\s+/g, " ").replace(/ ([.,:;])/g, "$1").trim().toLowerCase();

function cardPhrases(explainer: Explainer) {
  const window = new Window();
  windows.push(window);
  window.document.write(explainerCard(explainer, repoRoot));
  const walker = window.document.createTreeWalker(window.document.body, 4);
  const nodes: string[] = [];
  for (let node = walker.nextNode(); node; node = walker.nextNode()) nodes.push(node.textContent!.trim());
  const links = [...window.document.querySelectorAll("a")].map((link) => link.getAttribute("href")!);
  return [...nodes, ...links];
}

const terminalLines = (explainer: Explainer) =>
  explainerText(explainer, false)
    .split("\n")
    .map((line) => line.replace(/[├└│─]/g, "").trim());

function missing(card: string[], terminal: string[]) {
  const cardText = flat(card.join(" "));
  const terminalText = flat(terminal.join(" "));
  const notFound = (phrases: string[], text: string) => phrases.filter((phrase) => /\p{L}/u.test(phrase) && !text.includes(flat(phrase)));
  return { fromTerminal: notFound(card, terminalText), fromCard: notFound(terminal, cardText) };
}

describe("the two forms of every explainer", () => {
  test("the card and the terminal text say the same words, line for line", () => {
    for (const [name, explainer] of explainers()) expect([name, missing(cardPhrases(explainer), terminalLines(explainer))]).toEqual([name, { fromTerminal: [], fromCard: [] }]);
  });

  test("the check fails when the card or the terminal text misses a line of the other", () => {
    const explainer = profileExplainer("ada/ada-hedge");
    const card = cardPhrases(explainer);
    const terminal = terminalLines(explainer);
    const tick = explainer.ticks[1]!;
    expect(missing(card.filter((phrase) => phrase !== tick), terminal).fromCard).toEqual(explainerText(explainer, false).split("\n").filter((line) => tick.includes(line) && line.length > 0));
    expect(missing(card, terminal.filter((line) => !tick.includes(line) || line === "")).fromTerminal).toEqual([tick]);
  });

  test("every terminal text fits 50 columns, but for the link, which stays whole", () => {
    for (const [name, explainer] of explainers()) expect([name, explainerText(explainer, false).split("\n").filter((line) => line.length > 50 && line !== explainer.link.url)]).toEqual([name, []]);
  });
});

describe("the explainer of each pack", () => {
  test("every pack but Base has an explainer, made from the section at the end of its setup note", () => {
    expect(packs.length).toBeGreaterThan(5);
    for (const pack of packs) {
      const { strip, headline } = packExplainer(pack);
      expect([pack.manifest.name, strip.split(/\s+/).length >= 20, headline.mark]).toEqual([pack.manifest.name, true, "does for you"]);
    }
  });

  test("a pack without that section has no explainer, and says which section it needs", () => {
    const dir = temp.make("pack-");
    const pack: LoadedPack = { dir, manifest: { schema: 1, name: "plain", summary: "A plain pack." } };
    expect(() => packExplainer(pack)).toThrow(`pack plain has no explainer: its setup note needs the section "${storyHeading}" at its end`);
    writeFileSync(join(dir, "SETUP.md"), `# Plain\n\n## ${storyHeading}\n\n`);
    expect(() => packExplainer(pack)).toThrow("pack plain has no explainer");
    writeFileSync(join(dir, "SETUP.md"), `# Plain\n\n## ${storyHeading}\n\nIt  does one\nthing well.\n`);
    expect(packExplainer(pack).strip).toBe("It does one thing well.");
  });

  test("its link opens a page that the site builds", async () => {
    const routes = new Set((await pageData({ audience: "public" })).packs.map((pack) => `${siteUrl}/packs/${pack.name}/`));
    const page = (name: string) => `${siteUrl}/packs/${name}/`;
    const links = packs.map((pack) => [pack.manifest.name, packExplainer(pack).link.url]);
    expect(links).toEqual(packs.map((pack) => [pack.manifest.name, routes.has(page(pack.manifest.name)) ? page(pack.manifest.name) : `${siteUrl}/packs/`]));
    expect(links.filter(([, url]) => url !== `${siteUrl}/packs/`).length).toBeGreaterThan(5);
  });

  test("every hedgehog of every card is a file in page/art", () => {
    const art = explainers().flatMap(([, explainer]) => [explainer.art, ...(explainer.diagram?.items ?? []).map((item) => item.art)]);
    expect([...new Set(art)].filter((file) => !existsSync(join(repoRoot, "page/art", file)))).toEqual([]);
  });
});
