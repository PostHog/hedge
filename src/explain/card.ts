import { readFileSync } from "node:fs";
import { join } from "node:path";
import { logoMark } from "../../page/logo.ts";
import { esc } from "../../page/prompt.ts";
import type { Tone } from "../../page/cast.ts";
import { eyebrow, headline, phraseParts, type Explainer } from "./explainer.ts";

type Look = { yellow: string; ink: string; paper: string; tone: (tone: Tone) => string };

function siteLook(engineRoot: string): Look {
  const css = readFileSync(join(engineRoot, "page/style.css"), "utf8");
  const root = css.match(/:root\s*{([^}]*)}/)?.[1] ?? "";
  const token = (name: string) => {
    const value = root.match(new RegExp(`--${name}:\\s*([^;]+);`))?.[1];
    if (!value) throw new Error(`page/style.css has no --${name} in :root.`);
    return value.trim();
  };
  const tone = (name: Tone) => {
    const value = css.match(new RegExp(`\\.tone-${name}\\s*{\\s*--tone:\\s*([^;]+);`))?.[1];
    if (!value) throw new Error(`page/style.css has no .tone-${name}.`);
    return value.trim();
  };
  return { yellow: token("yellow"), ink: token("ink"), paper: token("paper"), tone };
}

const tick = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>`;

const phrase = (text: string) => phraseParts(text).map((part) => (part.code ? `<code>${esc(part.text)}</code>` : esc(part.text))).join("");

const style = (look: Look) => `
html, body { margin: 0; background: none; }
.hx { --yellow: ${look.yellow}; --ink: ${look.ink}; --paper: ${look.paper}; --edge: var(--foreground, ${look.ink}); display: grid; gap: 14px; padding-bottom: 10px; color: var(--foreground, ${look.ink}); font-family: var(--font-sans, system-ui), sans-serif; }
.hx * { box-sizing: border-box; }
.hx code { display: inline-block; max-width: 100%; overflow-wrap: anywhere; }
.hx-eyebrow { display: flex; align-items: center; gap: 8px; font: 600 11px/1.2 var(--font-mono, ui-monospace), monospace; letter-spacing: .14em; text-transform: uppercase; color: var(--muted-foreground, ${look.ink}); }
.hx-eyebrow > span:first-child { display: flex; flex: none; }
.hx-eyebrow svg { width: 20px; height: 20px; }
.hx h2 { margin: 0; font-size: 26px; line-height: 1.1; letter-spacing: -.02em; font-weight: 700; text-wrap: balance; }
.hx mark { color: inherit; background: none; text-decoration: underline var(--yellow); text-decoration-thickness: .2em; text-underline-offset: .12em; }
.hx-stage { display: grid; grid-template-columns: 130px minmax(0, 1fr); gap: 14px; align-items: end; padding: 14px 14px 0; border: 2px solid var(--ink); border-radius: 18px; box-shadow: 0 5px 0 var(--edge); background-image: radial-gradient(rgb(21 21 21 / .16) 1.4px, transparent 1.6px); background-size: 18px 18px; color: var(--ink); }
.hx-stage > img { width: 130px; height: auto; display: block; }
.hx-strip { align-self: center; margin-bottom: 14px; padding: 10px 12px; background: var(--paper); border: 2px solid var(--ink); border-radius: 12px; box-shadow: 0 3px 0 var(--ink); font-size: 14px; line-height: 1.45; }
.hx-strip code { font: 600 13px var(--font-mono, ui-monospace), monospace; padding: 2px 6px; border-radius: 6px; background: var(--yellow); color: var(--ink); }
.hx-diagram { display: grid; gap: 8px; }
.hx-root { margin: 0; font: 600 12px/1.3 var(--font-mono, ui-monospace), monospace; overflow-wrap: anywhere; color: var(--muted-foreground, ${look.ink}); }
.hx-items { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(min(150px, 100%), 1fr)); gap: 10px; }
.hx-item { min-width: 0; overflow-wrap: anywhere; display: grid; gap: 6px; align-content: start; padding: 7px 7px 9px; background: var(--card, ${look.paper}); border: 2px solid var(--edge); border-radius: 14px; box-shadow: 0 4px 0 var(--edge); }
.hx-mini { height: 64px; display: grid; place-items: end center; border: 1.5px solid var(--ink); border-radius: 9px; background-image: radial-gradient(rgb(21 21 21 / .16) 1.2px, transparent 1.4px); background-size: 14px 14px; overflow: hidden; }
.hx-mini img { height: 60px; width: auto; display: block; }
.hx-item b { font-size: 13px; line-height: 1.15; }
.hx-item span { font-size: 12px; line-height: 1.35; color: var(--muted-foreground, ${look.ink}); }
.hx-ticks { list-style: none; margin: 0; padding: 0; display: grid; gap: 9px; font-size: 15px; line-height: 1.4; }
.hx-ticks li { display: grid; grid-template-columns: 24px minmax(0, 1fr); gap: 10px; }
.hx-ticks i { width: 22px; height: 22px; margin-top: 1px; border-radius: 7px; border: 2px solid var(--ink); background: var(--yellow); color: var(--ink); display: grid; place-items: center; }
.hx-ticks svg { width: 13px; height: 13px; }
.hx-ticks code { font: 600 12.5px var(--font-mono, ui-monospace), monospace; padding: 1px 5px; border-radius: 5px; background: rgb(127 127 127 / .22); }
.hx-foot { font-size: 13px; }
.hx-foot a { color: inherit; font-weight: 600; text-underline-offset: 3px; }
@media (max-width: 480px) { .hx-stage { grid-template-columns: minmax(0, 1fr); } .hx-stage > img { width: 100px; } .hx-strip { order: -1; margin-bottom: 0; } .hx-items { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
`;

export function explainerCard(explainer: Explainer, engineRoot: string) {
  const look = siteLook(engineRoot);
  const art = (file: string) => `<img src="data:image/png;base64,${readFileSync(join(engineRoot, "page/art", file)).toString("base64")}" alt="">`;
  const items = (explainer.diagram?.items ?? []).map((item) => `<li class="hx-item"><div class="hx-mini" style="background-color:${look.tone(item.tone)}">${art(item.art)}</div><b>${esc(item.title)}</b><span>${esc(item.line)}</span></li>`).join("");
  const ticks = explainer.ticks.map((line) => `<li><i>${tick}</i><span>${phrase(line)}</span></li>`).join("");
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${esc(headline(explainer))}</title><style>${style(look)}</style></head>
<body><div class="hx">
<div class="hx-eyebrow"><span aria-hidden="true">${logoMark}</span><span>${esc(eyebrow(explainer))}</span></div>
<h2>${esc(explainer.headline.lead)} <mark>${esc(explainer.headline.mark)}</mark></h2>
<div class="hx-stage" style="background-color:${look.tone(explainer.tone)}">${art(explainer.art)}<div class="hx-strip">${phrase(explainer.strip)}</div></div>
${explainer.diagram ? `<div class="hx-diagram"><p class="hx-root" id="hx-root">${esc(explainer.diagram.root)}</p><ul class="hx-items" aria-labelledby="hx-root">${items}</ul></div>` : ""}
<ul class="hx-ticks">${ticks}</ul>
<div class="hx-foot"><a href="${esc(explainer.link.url)}">${esc(explainer.link.label)}</a></div>
</div></body></html>`;
}
