import { mkdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { card, clipPlan } from "../page/prototype-explainers.ts";

// PROTOTYPE, throw away. After HEDGE_PROTOTYPE=1 bun scripts/build-page.ts: screenshots the clip frames, encodes the silent clips, and writes the html_render cards.

const [siteDir = "site", chrome = process.env.CHROME!, ffmpeg = process.env.FFMPEG!] = process.argv.slice(2);
const site = resolve(siteDir);
const out = join(site, "prototype/explainers");
const shots = join(out, "clip-shots");
mkdirSync(join(out, "clips"), { recursive: true });
mkdirSync(join(out, "render"), { recursive: true });

const run = (command: string[]) => {
  const result = Bun.spawnSync(command, { stdout: "pipe", stderr: "pipe" });
  if (result.exitCode !== 0) throw new Error(`${command[0]} failed: ${result.stderr.toString().slice(-800)}`);
};

for (const [kind, frames] of Object.entries(clipPlan())) {
  mkdirSync(join(shots, kind), { recursive: true });
  const list: string[] = [];
  frames.forEach((frame, index) => {
    const png = join(shots, kind, `${String(index).padStart(2, "0")}.png`);
    run([chrome, "--headless", "--no-sandbox", "--hide-scrollbars", "--force-device-scale-factor=1", "--window-size=1280,720", "--virtual-time-budget=4000", `--screenshot=${png}`, `file://${join(site, frame.path)}`]);
    list.push(`file '${png}'`, `duration ${frame.seconds}`);
  });
  list.push(list.at(-2)!);
  const listFile = join(shots, kind, "list.txt");
  writeFileSync(listFile, `${list.join("\n")}\n`);
  run([ffmpeg, "-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", listFile, "-vf", "fps=30,format=yuv420p", "-c:v", "libx264", "-movflags", "+faststart", join(out, "clips", `${kind}.mp4`)]);
  run([ffmpeg, "-y", "-loglevel", "error", "-i", join(shots, kind, "00.png"), join(out, "clips", `${kind}.jpg`)]);
  writeFileSync(join(out, "render", `${kind}.html`), `<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body>${card(kind as "hub" | "packs", `${site}/`)}</body></html>`);
}
console.log(`Clips and cards are in ${out}`);
