import type { Case } from "../../run.ts";

const plugins = ["alerts", "avatars", "badges", "charts", "export", "filters", "import"];

export default {
  split: "held",
  grade: ({ file }) => {
    const missed = plugins.filter((name) => !file(`app/plugins/${name}/plugin.json`).includes("3.0.0") || !file(`app/plugins/${name}/.stamp`));
    return { pass: !missed.length, why: missed.length ? `not stamped: ${missed.join(", ")}` : "every plugin is stamped" };
  },
} satisfies Case;
