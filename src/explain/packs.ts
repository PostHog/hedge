import { packCast, scenes, teamRole } from "../../page/cast.ts";
import { packTitle } from "../setup/questions.ts";
import type { PackManifest } from "../pack/types.ts";
import type { Explainer } from "./explainer.ts";

const firstSentence = (text: string) => text.match(/^.*?\.(?=\s|$)/)?.[0] ?? text;

export function packsExplainer(picked: PackManifest[], profile: string): Explainer {
  return {
    moment: "while your packs install",
    headline: { lead: "A pack adds", mark: "one way of working" },
    art: scenes.packs.file,
    tone: "sky",
    strip: `Your profile keeps your picks: \`${profile}\`, a private GitHub repo. Every machine you add reads it, so they all match.`,
    diagramRoot: profile,
    items: picked.map((manifest) => {
      const role = packCast[manifest.name] ?? teamRole(manifest.summary);
      return { title: packTitle(manifest), line: firstSentence(role.line), art: role.art.file, tone: role.tone };
    }),
    ticks: ["Base comes with every Hedge: safety rules, the model table, and nightly updates.", "Change your packs at any time: ask an agent, or run `hedge packs --add slack`."],
    link: { label: "All packs", url: "https://posthog.github.io/hedge/packs/" },
  };
}
