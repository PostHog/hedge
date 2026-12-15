import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { packCast, teamRole } from "../../page/cast.ts";
import { packTitle } from "../setup/questions.ts";
import type { LoadedPack } from "../pack/types.ts";
import type { Explainer } from "./explainer.ts";
import { siteUrl } from "./packs.ts";
import { isHidden } from "../catalog.ts";

const storyHeading = "What this pack does for you";

export function packStory(pack: LoadedPack) {
  const path = join(pack.dir, "SETUP.md");
  const note = existsSync(path) ? readFileSync(path, "utf8").replace(/\r\n/g, "\n") : "";
  const heading = `\n## ${storyHeading}\n`;
  const at = note.indexOf(heading);
  if (at < 0) return undefined;
  const story = note.slice(at + heading.length).split(/\n#/)[0]!.replace(/\s+/g, " ").trim();
  return story || undefined;
}

export function packExplainer(pack: LoadedPack): Explainer {
  const { name } = pack.manifest;
  const role = packCast[name] ?? teamRole(pack.manifest.summary);
  const story = packStory(pack);
  if (!story) throw new Error(`pack ${name} has no explainer: its setup note needs the section "${storyHeading}" at its end`);
  const title = packTitle(pack.manifest);
  return {
    moment: "while setup runs",
    headline: { lead: `What ${title}`, mark: "does for you" },
    art: role.art.file,
    tone: role.tone,
    strip: story,
    ticks: ["After setup, change your packs at any time: ask an agent, or run `hedge packs`."],
    link: pack.manifest.onSite === false || isHidden(name) ? { label: "All packs", url: `${siteUrl}/packs/` } : { label: `${title} on the Hedge site`, url: `${siteUrl}/packs/${name}/` },
  };
}
