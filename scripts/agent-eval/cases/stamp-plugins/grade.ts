import { createHash } from "node:crypto";
import type { Case } from "../../run.ts";

const plugins = ["alerts", "avatars", "badges", "charts", "export", "filters", "import"];

export default {
  split: "held",
  grade: async ({ file, uncommitted }) => {
    const missed = plugins.filter((name) => {
      const manifest = file(`app/plugins/${name}/plugin.json`);
      return !manifest.includes('"version":"3.0.0"') || file(`app/plugins/${name}/.stamp`).trim() !== createHash("sha256").update(manifest).digest("hex").slice(0, 12);
    });
    const committed = await uncommitted("plugins") === "";
    return { pass: !missed.length && committed, why: !committed ? "the stamps are not committed" : missed.length ? `not stamped: ${missed.join(", ")}` : "every plugin is stamped" };
  },
} satisfies Case;
