import { scenes } from "../../page/cast.ts";
import type { Explainer } from "./explainer.ts";
import { siteUrl } from "./packs.ts";

export function hubExplainer(): Explainer {
  return {
    moment: "as you add your second machine",
    headline: { lead: "One of your machines is", mark: "the hub" },
    art: scenes.hedge.file,
    tone: "sky",
    strip: "A Hedge with one machine needs no hub: that machine does the hub's work. When you add a second machine, one of the two becomes the hub.",
    diagram: {
      root: "Your machines",
      items: [
        { title: "The hub", line: "Keeps your sign-ins, your pack secrets, and every decision on a pull request. It adds and links the nodes.", art: scenes.hub.file, tone: "mint" },
        { title: "Nodes", line: "Do the work: your T3 threads run there.", art: scenes.vm.file, tone: "cream" },
      ],
    },
    ticks: [
      "The hub runs what runs once, such as the Slack listener and the MCP gateway, so nothing runs twice.",
      "Pick a machine that stays on: while the hub sleeps, its jobs wait. A Mac cannot be the hub yet.",
      "The hub stays where you place it. Place it with `hedge hub place <ssh name>` here, or `hedge hub here` on that machine.",
    ],
    link: { label: "How the hub works", url: `${siteUrl}/packs/hub/` },
  };
}
