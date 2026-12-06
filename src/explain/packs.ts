import { packCast, scenes, teamRole } from "../../page/cast.ts";
import { packTitle } from "../setup/questions.ts";
import type { PackManifest } from "../pack/types.ts";
import type { Explainer } from "./explainer.ts";

export const siteUrl = "https://posthog.github.io/hedge";

export function packsExplainer(shown: PackManifest[]): Explainer {
  return {
    moment: "before you pick your packs",
    headline: { lead: "A pack is", mark: "a set of workflows" },
    art: scenes.packs.file,
    tone: "sky",
    strip: "A workflow is one way of working that agents follow, such as a draft pull request for every fix. You turn a pack on as a whole.",
    diagram: shown.length
      ? {
          root: "The packs you can pick",
          items: shown.map((manifest) => {
            const role = packCast[manifest.name] ?? teamRole(manifest.summary);
            return { title: packTitle(manifest), line: role.line, art: role.art.file, tone: role.tone };
          }),
        }
      : undefined,
    ticks: ["Base is always on: safety rules, the model table, and nightly updates.", "Change your packs at any time: ask an agent, or run `hedge packs --add slack`."],
    link: { label: "All packs", url: `${siteUrl}/packs/` },
  };
}

export function profileExplainer(profile = "<login>/<login>-hedge"): Explainer {
  return {
    moment: "while setup runs",
    headline: { lead: "Your profile is", mark: "one private repo" },
    art: "list-hog.png",
    tone: "cream",
    strip: `Setup saves your choices in \`${profile}\`, a private GitHub repo. It holds your packs and your settings.`,
    diagram: {
      root: profile,
      items: [
        { title: "This machine", line: "Reads your profile at setup, and again each night.", art: scenes.mac.file, tone: "peach" },
        { title: "Each machine you add", line: "Reads the same profile, so it gets the same setup.", art: scenes.vm.file, tone: "sky" },
      ],
    },
    ticks: ["To change something, open a thread in your profile and say what.", "By default, your agents keep their context there too, such as plans, maps, and notes."],
    link: { label: "Lesson: What Hedge is", url: `${siteUrl}/learn/what-hedge-is/` },
  };
}
