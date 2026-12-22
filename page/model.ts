import { bootstrapRevision, setupRevision } from "../src/setup/revisions.ts";
import type { Need, PackSetting } from "../src/pack/types.ts";

export type PageWorkflow = { id: string; name: string; sentence: string; needs: Need[]; default: boolean; risk?: string };

export type SettingWhen = "on-add" | "by-setup" | "with-pack" | "with-workflow" | "to-turn-on" | "optional";

export type SettingNeed = { when: SettingWhen; packs?: string[]; workflows?: string[]; optionalWorkflows?: boolean };

export type PageSetting = PackSetting & { need: SettingNeed };

export type PromptPack = { name: string; title: string; requires: string[]; always: boolean; setupNote?: string };

export type PagePack = PromptPack & { summary: string; cost?: string; risk?: string; workflows: PageWorkflow[]; settings: PageSetting[] };

export type PromptData<Pack extends PromptPack = PromptPack> = {
  engineRepo: string;
  packs: Pack[];
  teamPacks: string[];
  startPacks: string[];
  hubStartPacks: string[];
  needsHubPacks: string[];
};

export type PageData = PromptData<PagePack> & { needLabels: Partial<Record<Need, string>> };

export type Start = { off: string[] };

export const firstStart: Start = { off: [] };

export const promptLabels = {
  intro: "My picks from the Hedge page:",
  firstPacks: "Packs on the first setup",
  laterPacks: "Packs once the hub runs",
};

export const noPack = "none";

export const macLine = "Where Hedge runs: this Mac";

export const listed = (words: string[]) => (words.length < 3 ? words.join(" and ") : `${words.slice(0, -1).join(", ")}, and ${words.at(-1)}`);

export function promptData(data: PromptData): PromptData {
  const { engineRepo, teamPacks, startPacks, hubStartPacks, needsHubPacks } = data;
  const packs = data.packs.map(({ name, title, requires, always, setupNote }) => ({ name, title, requires, always, ...(setupNote ? { setupNote } : {}) }));
  return { engineRepo, packs, teamPacks, startPacks, hubStartPacks, needsHubPacks };
}

function inPageOrder(data: PromptData, names: Iterable<string>) {
  const wanted = new Set(names);
  return data.packs.map((pack) => pack.name).filter((name) => wanted.has(name));
}

export function toggleSelected(data: PromptData, selected: string[], name: string): string[] {
  const packs = new Set(selected);
  const card = (target: string) => data.packs.find((pack) => pack.name === target && !pack.always);
  const drop = (target: string) => {
    packs.delete(target);
    for (const pack of data.packs) if (packs.has(pack.name) && pack.requires.includes(target)) drop(pack.name);
  };
  const add = (target: string) => {
    const pack = card(target);
    if (!pack || packs.has(target)) return;
    packs.add(target);
    pack.requires.forEach(add);
  };
  if (packs.has(name)) drop(name);
  else add(name);
  return inPageOrder(data, packs);
}

export function installNames(data: PromptData, picks: string[]): string[] {
  const names = new Set([...picks.flatMap((name) => data.packs.find((pack) => pack.name === name)?.requires ?? []), ...picks]);
  const onPage = new Set(data.packs.map((pack) => pack.name));
  return [...[...names].filter((name) => !onPage.has(name)), ...inPageOrder(data, names)];
}

const requiredBy = (data: PromptData, names: string[]) => names.flatMap((name) => [...(data.packs.find((pack) => pack.name === name)?.requires ?? []), name]);

export const heldOnStart = (data: PromptData) => data.startPacks.filter((name) => requiredBy(data, data.teamPacks).includes(name));

export const startPacksOn = (data: PromptData, start: Start) => data.startPacks.filter((name) => !start.off.includes(name) || heldOnStart(data).includes(name));

export function toggleStart(data: PromptData, start: Start, name: string): Start {
  if (!data.startPacks.includes(name) || heldOnStart(data).includes(name)) return start;
  const on = toggleSelected(data, startPacksOn(data, start), name);
  return { ...start, off: data.startPacks.filter((pack) => !on.includes(pack)) };
}

export function setupSplit(data: PromptData, start: Start) {
  const later = inPageOrder(data, data.hubStartPacks);
  return { first: inPageOrder(data, [...startPacksOn(data, start), ...requiredBy(data, data.teamPacks)]).filter((name) => !later.includes(name)), later };
}

export function startPrompt(data: PromptData, start: Start) {
  const { first, later } = setupSplit(data, start);
  return [
    `Set up Hedge with me. Read https://raw.githubusercontent.com/${data.engineRepo}/${setupRevision}/SETUP.md and follow it step by step.`,
    macLine,
    "",
    promptLabels.intro,
    `- ${promptLabels.firstPacks}: ${first.join(", ") || noPack}`,
    `- ${promptLabels.laterPacks}: ${later.join(", ") || noPack}`,
  ].join("\n");
}

export const startStatus = (data: PromptData, start: Start) => {
  const { first } = setupSplit(data, start);
  const titles = first.map((name) => data.packs.find((pack) => pack.name === name)!.title);
  return `The prompt now sets up ${titles.length ? listed(titles) : "no pack"} first.`;
};

export const installLine = (engineRepo: string) => `curl -fsSL https://raw.githubusercontent.com/${engineRepo}/${bootstrapRevision}/get.sh | sh`;

export const installCommand = (selected: string[]) => `hedge packs ${selected.map((name) => `--add ${name}`).join(" ")}`;

function findWhere(data: PromptData, named: string[], guide: string, notes: boolean) {
  const hubOnly = named.filter((name) => data.needsHubPacks.includes(name));
  const titles = listed(hubOnly.map((name) => data.packs.find((pack) => pack.name === name)?.title ?? name));
  return [
    "Find where my Hedge runs. Run `hedge hub status` here.",
    `When it names a hub, the name after "The hub:" is the SSH name of the hub. Run each command of this prompt on the hub over SSH, or here when this machine is the hub.${notes ? " In each SSH command of a note, put that whole name in place of the host that holds `<hub>`." : ""}`,
    `When it prints "The hub: not named." or "no profile on this machine", or \`hedge\` is not found, ask me where my Hedge runs: on this machine, on another machine that I reach over SSH, such as my hub or a Linux VM, or nowhere yet. When it runs here and this machine printed "The hub: not named.", run each command of this prompt here, without SSH. For another machine, ask me for its SSH name, and run \`hedge hub status\` there over SSH. When that names a hub, use the hub as above. When it prints "The hub: not named.", run each command of this prompt on that machine over SSH. When it prints anything else, or the SSH call fails, show me what it printed, and stop. When my Hedge runs nowhere yet, or here without a profile, offer to set it up first with ${guide}.`,
    ...(hubOnly.length
      ? [`${titles} ${hubOnly.length === 1 ? "needs" : "need"} an always-on Linux hub. When no hub is named, tell me. When my Hedge runs on a Linux machine that stays on, offer to make it the hub: run \`hedge hub here <SSH name>\` on it, with the SSH name that my other machines use for it. Otherwise offer to set up a hub first with ${guide}. Before a command that adds ${titles}, run \`hedge hub status\` there, and go on with ${hubOnly.length === 1 ? "it" : "them"} only when it names the hub. When \`hedge hub here\` fails, stop and show me what it printed, also when \`hedge hub status\` names the hub after its local commit. When I turn both down, or no hub is named, leave ${titles} out of every command of this prompt, and stop when no pack is left.`]
      : []),
  ].join(" ");
}

function noteStep(notes: PromptPack[]) {
  const source = notes.some((pack) => pack.setupNote!.includes("<source>")) ? ["   `<source>` is the folder in `~/.local/share/hedge/sources` that holds the pack."] : [];
  return [
    'Read the setup note of each pack. Ask me what it asks, and collect the flags that it names. Where a note names "the setup command" or "the command in item 2 of step 9", use the `hedge packs` command of this prompt. Do not run a step that a note puts after that command yet.',
    ...notes.map((pack) => `   - ${pack.title}: ${pack.setupNote}`),
    ...source,
  ].join("\n");
}

export function installPrompt(data: PromptData, picks: string[]) {
  const named = installNames(data, picks);
  const packs = data.packs.filter((pack) => named.includes(pack.name));
  if (!named.length) return "";
  const guide = `https://raw.githubusercontent.com/${data.engineRepo}/${setupRevision}/SETUP.md`;
  const notes = packs.filter((pack) => pack.setupNote);
  const steps = [
    findWhere(data, named, guide, notes.length > 0),
    "Run `hedge update` there, so it has the newest engine, packs, and profile. Then run `hedge hub status` there again. When it now names a hub that step 1 did not use, go on with that hub as step 1 says. Then run `hedge packs` there, and leave out each pack that is already on.",
    ...(notes.length ? [noteStep(notes)] : []),
    `Turn the packs on with one command there${notes.length ? ", and add the flags that the notes name" : ""}:\n   ${installCommand(named)}`,
    ...(notes.length ? ["Do the steps that each note puts after the command."] : []),
    "Run `hedge doctor` there, and explain each line. Do each `To do:` line with me, and say what a sign-in is for before it opens.",
    "With a hub, my other machines take the change at their next `hedge update`. To give it to one now, run `hedge update` there.",
  ];
  return [
    `Add ${named.length === 1 ? "this Hedge pack" : "these Hedge packs"} to my setup with me: ${listed(named.map((name) => packs.find((pack) => pack.name === name)?.title ?? name))}.`,
    "",
    `Hedge runs on this machine, or on my hub. Begin each command with the \`PATH\` line of ${guide}, also over SSH. Ask me each choice with your question tool, and run every command yourself.`,
    "",
    ...steps.map((step, index) => `${index + 1}. ${step}`),
  ].join("\n");
}
