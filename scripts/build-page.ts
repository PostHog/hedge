import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { artFiles, emojiFiles, packGroups, videoFiles } from "../page/cast.ts";
import { captions, isBuilt, type BuiltLesson } from "../page/lessons.ts";
import type { PageData, PagePack, PageSetting, SettingNeed } from "../page/model.ts";
import { knownNames, lessonProblems, loadLessons, loadVoice } from "./lessons.ts";
import { changelogArtFiles, loadChangelog } from "./changelog.ts";
import type { ChangelogEntry } from "../page/changelog.ts";
import { site, type ArtSizes } from "../page/views.ts";
import { engineSettings, loadPacks } from "../src/pack/manifest.ts";
import type { Audience, LoadedPack, Need, PackManifest, PackSetting, Preset, Workflow } from "../src/pack/types.ts";
import { engineRepo, needsHubPacks } from "../src/setup/defaults.ts";
import { packNamed } from "../src/pack/aliases.ts";
import { asksAtSetup } from "../src/reconciler/resolve.ts";
import { catalogAliases, choosablePacks, defaultPreset, filledBySetup, packTitle, type Catalog } from "../src/setup/questions.ts";

const engineRoot = join(import.meta.dir, "..");
const artDir = join(engineRoot, "page/art");
const emojiDir = join(engineRoot, "page/emoji");
const videoDir = join(engineRoot, "page/video");

export const needPacks: Partial<Record<Need, string>> = { hub: "hub", coder: "coder", "posthog-org": "posthog" };

const needLabels: Record<Need, string> = {
  gh: "GitHub",
  devbox: "a devbox",
  "always-on devbox": "an always-on devbox",
  hub: "the Hub pack",
  coder: "Coder",
  "posthog-org": "your team's GitHub org",
};

export type PageOptions = { audience: Audience; team?: LoadedPack[] };

export type SiteOptions = PageOptions & { lessonMedia?: string; lessons?: BuiltLesson[]; changelog?: ChangelogEntry[] };

export type SiteFiles = Record<string, string | Uint8Array>;

const visible = (audience: Audience) => (item: { audience?: Audience }) => !item.audience || item.audience === "public" || item.audience === audience;

export async function pageData({ audience, team = [] }: PageOptions): Promise<PageData> {
  if (audience === "public" && team.length) throw new Error("the public build lists no pack from a private source");
  const engine = await loadPacks(engineRoot);
  const presets = (await Bun.file(join(engineRoot, "presets.json")).json()) as Preset[];
  const shown = visible(audience);
  const base = engine.filter((pack) => pack.manifest.name === "base").map((pack) => pack.manifest);
  const teamManifests = team.map((pack) => pack.manifest).filter(shown);
  const manifests = [...base, ...choosablePacks({ presets, packs: engine } as Catalog), ...teamManifests].filter(shown).filter((manifest) => manifest.onSite !== false);
  const names = new Set(manifests.map((manifest) => manifest.name));
  const aliases = catalogAliases({ packs: [...engine, ...team] });
  const loaded = new Map([...engine, ...team].map((pack) => [pack.manifest.name, pack.manifest]));
  const needed = (names: string[], found = new Set<string>()): Set<string> => {
    for (const name of names) if (!found.has(name)) needed(loaded.get(packNamed(aliases, name))?.requires ?? [], found.add(name));
    return found;
  };
  const holds = (need: Need) => !needPacks[need] || names.has(needPacks[need]!);
  const runsOnHub = (pack: LoadedPack) => existsSync(join(pack.dir, "SETUP.md")) && readFileSync(join(pack.dir, "SETUP.md"), "utf8").includes("<hub>");
  const hubRooted = new Set([...needsHubPacks, ...[...engine, ...team].filter(runsOnHub).map((pack) => pack.manifest.name)]);
  const noteOn = (loaded: LoadedPack[], folder: string) => loaded.filter((pack) => existsSync(join(pack.dir, "SETUP.md"))).map((pack) => [pack.manifest.name, `${folder}/packs/${pack.manifest.name}/SETUP.md`]);
  const setupNotes: Record<string, string> = Object.fromEntries([...noteOn(engine, "~/.local/share/hedge/engine"), ...noteOn(team, "~/.local/share/hedge/sources/<source>")]);
  const grouped = packGroups.flatMap((group) => group.packs);
  const rank = (name: string) => (name === "base" ? -1 : grouped.includes(name) ? grouped.indexOf(name) : grouped.length);
  const packs = manifests.toSorted((left, right) => rank(left.name) - rank(right.name)).map((manifest) => pagePack(manifest, holds, [...needed(manifest.requires ?? [])].filter((name) => name !== manifest.name), manifest.name === "base", setupNotes[manifest.name], [...loaded.values()].filter(shown)));
  const used = new Set(packs.flatMap((pack) => pack.workflows.flatMap((workflow) => workflow.needs)));
  const start = presets.find((preset) => preset.id === defaultPreset)!;
  const shownNames = (list: string[]) => list.filter((name) => names.has(name));
  return {
    engineRepo,
    packs,
    teamPacks: shownNames(teamManifests.map((manifest) => manifest.name)),
    startPacks: shownNames(start.packs),
    hubStartPacks: shownNames(start.hubPacks ?? []),
    needsHubPacks: [...loaded.keys(), ...aliases.keys()].filter((name) => (names.has(name) || packs.some((pack) => pack.requires.includes(name))) && [...needed([name])].some((need) => hubRooted.has(packNamed(aliases, need)))),
    needLabels: Object.fromEntries(Object.entries(needLabels).filter(([need]) => used.has(need as Need))),
  };
}

function pagePack(manifest: PackManifest, holds: (need: Need) => boolean, requires: string[], always: boolean, setupNote: string | undefined, catalog: PackManifest[]): PagePack {
  const workflows = manifest.workflows ?? [];
  const shownWorkflows = workflows.filter((workflow) => (workflow.needs ?? []).every(holds));
  const listedOnlyByHidden = (key: string) => workflows.some((workflow) => workflow.settings?.includes(key)) && !shownWorkflows.some((workflow) => workflow.settings?.includes(key));
  const placed = [
    ...shownWorkflows.map((workflow) => ({ workflow, pack: manifest })),
    ...catalog.filter((other) => other.name !== manifest.name).flatMap((other) => (other.workflows ?? []).filter((workflow) => (workflow.needs ?? []).every(holds)).map((workflow) => ({ workflow, pack: other }))),
  ];
  return {
    name: manifest.name,
    title: packTitle(manifest),
    summary: manifest.summary,
    ...(manifest.cost ? { cost: manifest.cost } : {}),
    ...(manifest.risk ? { risk: manifest.risk } : {}),
    requires: requires.filter((name) => name !== "base"),
    always,
    ...(setupNote ? { setupNote } : {}),
    workflows: shownWorkflows.map(({ id, name, sentence, needs = [], risk, ...workflow }) => ({ id, name, sentence, needs: needs.filter((need) => needPacks[need] !== manifest.name), default: workflow.default, ...(risk ? { risk } : {}) })),
    settings: (manifest.settings ?? []).filter((setting) => !engineSettings.includes(setting.key) && !listedOnlyByHidden(setting.key)).map((setting): PageSetting => ({ ...setting, need: settingNeed(setting, manifest, placed, catalog) })),
  };
}

type PlacedWorkflow = { workflow: Workflow; pack: PackManifest };

function settingNeed(setting: PackSetting, manifest: PackManifest, placed: PlacedWorkflow[], catalog: PackManifest[]): SettingNeed {
  const listing = placed.filter(({ workflow }) => workflow.settings?.includes(setting.key));
  const gating = listing.filter(({ workflow }) => workflow.offUntilSet?.includes(setting.key));
  const asking = listing.filter((item) => !gating.includes(item));
  const titleOf = (name: string) => packTitle(catalog.find((other) => other.name === name) ?? { name });
  const otherPacks = ({ workflow, pack }: PlacedWorkflow) => [...new Set([pack.name, ...(workflow.needs ?? []).flatMap((need) => needPacks[need] ?? [])])].filter((name) => name !== manifest.name).map(titleOf);
  const named = (item: PlacedWorkflow) => (item.pack.name === manifest.name ? item.workflow.name : `${item.workflow.name} in the ${packTitle(item.pack)} pack`);
  if (asksAtSetup(setting)) {
    if (filledBySetup.has(setting.key)) return { when: "by-setup" };
    const onAdd = asking.filter(({ workflow }) => workflow.default);
    if (!listing.length || onAdd.some((item) => !otherPacks(item).length)) return { when: "on-add" };
    if (onAdd.length) return { when: "with-pack", packs: [...new Set(onAdd.flatMap(otherPacks))] };
    if (asking.length) return { when: "with-workflow", workflows: asking.map(named) };
  }
  if (gating.length) return { when: "to-turn-on", workflows: gating.map(named), optionalWorkflows: gating.every(({ workflow }) => !workflow.default) };
  return { when: "optional" };
}

function pngSize(bytes: Uint8Array) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16), height: view.getUint32(20) };
}

export async function builtLessons() {
  const lessons = loadLessons(engineRoot);
  const names = knownNames(await loadPacks(engineRoot), lessons);
  const voice = loadVoice(engineRoot);
  const problems = lessons.flatMap((lesson) => lessonProblems(lesson, names, voice));
  if (problems.length) throw new Error(problems.join("\n"));
  return lessons.filter(isBuilt);
}

async function lessonFiles(lessons: BuiltLesson[], media: string) {
  const files: SiteFiles = Object.fromEntries(lessons.map((lesson) => [`assets/lessons/${lesson.id}.vtt`, captions(lesson)]));
  for (const lesson of lessons) {
    for (const [file, site] of [[lesson.cut.video, `${lesson.id}.mp4`], [lesson.cut.poster, `${lesson.id}.jpg`]] as const) {
      if (!existsSync(join(media, file))) throw new Error(`lesson media ${file} is missing from ${media}. Download the lessons release first`);
      files[`assets/lessons/${site}`] = await Bun.file(join(media, file)).bytes();
    }
  }
  return files;
}

export async function buildSite(options: SiteOptions): Promise<SiteFiles> {
  const data = await pageData(options);
  const checked = options.lessons ?? (await builtLessons());
  const lessons = options.lessonMedia ? checked : [];
  const bundle = await Bun.build({ entrypoints: [join(engineRoot, "page/app.ts")], root: engineRoot, target: "browser", minify: true });
  if (!bundle.success) throw new AggregateError(bundle.logs, "the page script did not build");
  const changelog = options.changelog ?? loadChangelog(engineRoot);
  const art = await Promise.all([...new Set([...artFiles(), ...changelogArtFiles(changelog)])].map(async (file) => [file, await Bun.file(join(artDir, file)).bytes()] as const));
  const sizes: ArtSizes = Object.fromEntries(art.filter(([file]) => file.endsWith(".png")).map(([file, bytes]) => [file, pngSize(bytes)]));
  const script = await bundle.outputs[0]!.text();
  const styles = await Bun.file(join(engineRoot, "page/style.css")).text();
  const changelogStyles = await Bun.file(join(engineRoot, "page/changelog.css")).text();
  const routes = site(data, sizes, { script, styles, changelogStyles }, lessons, changelog);
  const used = (folder: string, file: string) => routes.some((route) => route.html.includes(`assets/${folder}/${file}"`));
  const shown = art.filter(([file]) => used("art", file));
  const emoji = await Promise.all(emojiFiles().filter((file) => used("emoji", file)).map(async (file) => [file, await Bun.file(join(emojiDir, file)).bytes()] as const));
  const videos = await Promise.all(videoFiles().filter((file) => used("video", file)).map(async (file) => [file, await Bun.file(join(videoDir, file)).bytes()] as const));
  return {
    ...Object.fromEntries(routes.map((route) => [route.path, route.html])),
    ...Object.fromEntries(shown.map(([file, bytes]) => [`assets/art/${file}`, bytes])),
    ...Object.fromEntries(emoji.map(([file, bytes]) => [`assets/emoji/${file}`, bytes])),
    ...Object.fromEntries(videos.map(([file, bytes]) => [`assets/video/${file}`, bytes])),
    ...(options.lessonMedia ? await lessonFiles(lessons, options.lessonMedia) : {}),
  };
}

export async function main(args: string[]) {
  let audience: Audience = "public";
  let out = "site";
  let lessonMedia: string | undefined;
  const team: LoadedPack[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    const value = () => args[++index] ?? fail(`${arg} needs a value`);
    if (arg === "--audience") {
      const name = value();
      if (name !== "public" && name !== "posthog") fail("--audience takes public or posthog");
      audience = name as Audience;
    } else if (arg === "--source") team.push(...(await loadPacks(resolve(value()))));
    else if (arg === "--out") out = value();
    else if (arg === "--lesson-media") lessonMedia = resolve(value());
    else fail(`unknown option ${arg}. Use --audience, --source <dir>, --lesson-media <dir>, and --out <dir>`);
  }
  if (out.endsWith(".html")) fail("--out takes a directory. The site has one HTML file for each route");
  const files = await buildSite({ audience, team, ...(lessonMedia ? { lessonMedia } : {}) });
  for (const [path, content] of Object.entries(files)) {
    await mkdir(dirname(join(out, path)), { recursive: true });
    await Bun.write(join(out, path), content);
  }
  console.log(`Wrote ${Object.keys(files).length} files to ${out}`);
  if (!lessonMedia) console.log("The lessons were left out. Pass --lesson-media <dir> with the files of the lessons release to include them");
}

function fail(message: string): never {
  console.error(`build-page: ${message}`);
  process.exit(2);
}

if (import.meta.main) await main(Bun.argv.slice(2));
