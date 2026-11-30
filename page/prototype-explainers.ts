import { packCast } from "./cast.ts";
import { logoMark } from "./logo.ts";
import { esc } from "./prompt.ts";
import type { PrototypeKit, Route } from "./views.ts";

// PROTOTYPE, throw away. Round 1: two explainers ("What a hub is", "Packs and your profile"), each in three forms that read "Hedge style" three ways. Built only with HEDGE_PROTOTYPE=1.

const base = "prototype/explainers";
const root = "../../../";

type Status = "today" | "missing" | "predicted";

const statusTag: Record<Status, string> = { today: "In the code today", missing: "Not built yet", predicted: "Predicted, nobody ran it" };

const flag = (status: Status, note = "") => `<span class="pf ${status}">${statusTag[status]}${note ? ` · ${esc(note)}` : ""}</span>`;

type Kind = "hub" | "packs";

type Chapter = { head: string; captions: string[]; status: Status; note?: string };

type Explainer = { kind: Kind; title: string; sub: string; hog: string; moment: string; ask: string; chapters: Chapter[] };

const picked = ["pull-requests", "orchestration", "communication", "memory"] as const;

const packName: Record<string, string> = { "pull-requests": "Pull requests", orchestration: "Orchestration", communication: "Communication", memory: "Memory" };

const packShort: Record<string, string> = {
  "pull-requests": "Every change is proven and reviewed before it merges.",
  orchestration: "Big work becomes a map that one thread shapes with you.",
  communication: "Agents write short updates in your voice.",
  memory: "Every machine reads what your agents learn.",
};

const explainers: Record<Kind, Explainer> = {
  hub: {
    kind: "hub",
    title: "What a hub is",
    sub: "Before you add your second machine",
    hog: "space-hog.png",
    moment: "Add devbox-1 to my Hedge.",
    ask: "hedge devbox add devbox-1",
    chapters: [
      { head: "One machine is the hub", captions: ["Your Hedge is about to have two machines.", "One of them becomes the hub. The others are nodes, and nodes do the work."], status: "today", note: "hub and nodes" },
      { head: "The hub holds the keys", captions: ["It keeps your sign-ins for Slack and other tools, your pack secrets, and every decision on a pull request.", "Every machine reaches them there. Your Mac too."], status: "predicted", note: "a Mac that uses the hub" },
      { head: "The hub runs what runs once", captions: ["The Slack listener and the nightly loops run on the hub.", "So they never run twice."], status: "today" },
      { head: "Pick a machine that stays on", captions: ["Any machine can be the hub: a Linux machine in the cloud, or your Mac.", "While the hub sleeps, its jobs wait. You can move the hub later."], status: "missing", note: "a Mac as hub, a safe move" },
    ],
  },
  packs: {
    kind: "packs",
    title: "Packs and your profile",
    sub: "While Hedge sets up your packs",
    hog: "explorer-hog.png",
    moment: "Set up Hedge with me.",
    ask: "hedge setup --chat --preset everyday",
    chapters: [
      { head: "A pack adds one way of working", captions: ["Each pack brings the rules, skills and jobs for one way of working.", "Base comes with every Hedge."], status: "today" },
      { head: "You picked Everyday", captions: ["Pull requests proves every change. Orchestration turns big work into a map.", "Communication writes your updates. Memory keeps what your agents learn."], status: "today" },
      { head: "Your profile keeps your picks", captions: ["Your picks live in a private GitHub repo, you/you-hedge.", "Every machine you add reads it, so they all match."], status: "today" },
      { head: "Change them any time", captions: ["Ask an agent, or run hedge packs --add slack.", "Each machine takes the change at its nightly update."], status: "today", note: "nightly update on a Mac: predicted" },
    ],
  },
};

type FormKey = "a" | "b" | "c";

type Form = { key: FormKey; name: string; reading: string; bet: string; chat: string; chatStatus: Status; terminal: string };

const forms: Form[] = [
  {
    key: "a",
    name: "The site's look",
    reading: "Hedge style is how the Hedge site looks: the yellow, the ink borders, the dotted stages, the hedgehogs.",
    bet: "A person learns faster from one picture than from a paragraph, and the picture tells them this is Hedge talking, not the agent.",
    chat: "The agent writes the card to a file, checks it with html_preview, and shows it with html_render, above its reply. The hedgehog is a file of page/art, inlined unchanged.",
    chatStatus: "missing",
    terminal: "Three plain lines, and a link to the Hub pack page of the site, which is in the code today.",
  },
  {
    key: "b",
    name: "A clip like the lessons",
    reading: "Hedge style is how the lessons teach: chapters, one diagram that grows, captions, the lesson voice.",
    bet: "A person waits anyway, so half a minute of a moving picture is worth more than text they skim.",
    chat: "The agent downloads the clip and shows it by its full path, like the lesson \"What Hedge is\" today. Here the clip is silent stills; the real one moves and uses the lesson voice.",
    chatStatus: "missing",
    terminal: "The chapter titles, and a link to the clip's page on the site, which plays it.",
  },
  {
    key: "c",
    name: "The voice, in plain text",
    reading: "Hedge style is how Hedge talks: short sentences, you and your, one idea a line, the lessons' words. No picture.",
    bet: "Text works the same in the chat, in a terminal and on a phone, and it is the cheapest form to keep true.",
    chat: "The agent writes it as its reply, with a small text diagram in a code block. Today's SETUP.md does this in two or three lines at each wait.",
    chatStatus: "today",
    terminal: "The same words, with the headline in yellow.",
  },
];

const formOf = (key: FormKey) => forms.find((form) => form.key === key)!;

const art = (file: string, prefix: string) => `${prefix}assets/art/${file}`;

const tick = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12.5 4.5 4.5L19 7.5"/></svg>`;

export const cardStyle = `<style>
.hx { --ink: #151515; --paper: #fdfdf8; --yel: #f9bd2b; --edge: var(--foreground, #151515); display: grid; gap: 14px; padding: 2px 2px 12px; color: var(--foreground, #151515); font-family: "IBM Plex Sans", var(--font-sans, system-ui), sans-serif; }
.hx * { box-sizing: border-box; }
.hx-eyebrow { display: flex; align-items: center; gap: 8px; font: 600 11px/1.2 "IBM Plex Mono", var(--font-mono, ui-monospace), monospace; letter-spacing: .14em; text-transform: uppercase; color: var(--muted-foreground, #5c5d56); }
.hx-eyebrow svg { width: 20px; height: 20px; flex: none; }
.hx h2 { margin: 0; font-size: 28px; line-height: 1.05; letter-spacing: -.03em; font-weight: 700; }
.hx mark { color: inherit; background: linear-gradient(transparent 56%, var(--yel) 56% 92%, transparent 92%); padding-inline: .06em; }
.hx-stage { position: relative; display: grid; grid-template-columns: 150px minmax(0, 1fr); gap: 14px; align-items: end; padding: 16px 16px 0; border: 2px solid var(--edge); border-radius: 18px; box-shadow: 0 5px 0 var(--edge); background-color: #b8d3ff; background-image: radial-gradient(rgb(21 21 21 / .16) 1.4px, transparent 1.6px); background-size: 18px 18px; color: var(--ink); }
.hx-stage.mint { background-color: #bfe9d2; }
.hx-stage > img { width: 150px; height: auto; display: block; }
.hx-panel { align-self: center; display: grid; gap: 8px; margin-bottom: 16px; }
.hx-hub { padding: 10px 12px; background: var(--paper); border: 2px solid var(--ink); border-radius: 12px; box-shadow: 0 3px 0 var(--ink); }
.hx-hub b { display: block; font: 600 11px/1.2 "IBM Plex Mono", monospace; letter-spacing: .12em; margin-bottom: 6px; }
.hx-pills { display: flex; flex-wrap: wrap; gap: 5px; }
.hx-pill { font: 600 11px/1 "IBM Plex Mono", monospace; padding: 5px 7px; border-radius: 999px; background: var(--yel); border: 1.5px solid var(--ink); }
.hx-nodes { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
.hx-node { padding: 7px 10px; background: var(--paper); border: 1.5px solid var(--ink); border-radius: 10px; font: 600 12px/1.25 "IBM Plex Sans", sans-serif; }
.hx-node span { display: block; font-weight: 400; color: #5c5d56; font-size: 11px; }
.hx-ticks { list-style: none; margin: 0; padding: 0; display: grid; gap: 9px; font-size: 15px; line-height: 1.4; }
.hx-ticks li { display: grid; grid-template-columns: 24px minmax(0, 1fr); gap: 10px; }
.hx-ticks li > span:first-child { width: 22px; height: 22px; margin-top: 1px; border-radius: 7px; border: 2px solid var(--ink); background: var(--yel); color: var(--ink); display: grid; place-items: center; }
.hx-ticks svg { width: 13px; height: 13px; }
.hx-packs { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 8px; }
.hx-pack { display: grid; gap: 6px; align-content: start; padding: 7px 7px 9px; background: var(--card, #fdfdf8); border: 2px solid var(--edge); border-radius: 14px; box-shadow: 0 4px 0 var(--edge); }
.hx-pack .hx-mini { height: 64px; display: grid; place-items: end center; border: 1.5px solid var(--ink); border-radius: 9px; background-image: radial-gradient(rgb(21 21 21 / .16) 1.2px, transparent 1.4px); background-size: 14px 14px; overflow: hidden; }
.hx-pack img { height: 60px; width: auto; display: block; }
.hx-pack b { font-size: 13px; line-height: 1.15; }
.hx-pack span { font-size: 11.5px; line-height: 1.3; color: var(--muted-foreground, #5c5d56); }
.hx-profile { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 12px; padding: 10px 12px; border: 2px dashed var(--border, #cfd1c8); border-radius: 14px; font-size: 14px; }
.hx .hx-profile code { font: 600 13px "IBM Plex Mono", monospace; padding: 3px 7px; border-radius: 6px; background: var(--yel); color: var(--ink); }
.hx code { font: 600 12.5px "IBM Plex Mono", monospace; padding: 1px 5px; border-radius: 5px; background: rgb(127 127 127 / .22); color: inherit; }
.hx-foot { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; font-size: 13px; color: var(--muted-foreground, #5c5d56); }
.hx-foot a { color: inherit; font-weight: 600; text-underline-offset: 3px; }
.hx-proto { font: 600 10px/1 "IBM Plex Mono", monospace; letter-spacing: .06em; text-transform: uppercase; padding: 4px 6px; border-radius: 5px; background: #151515; color: #f9bd2b; }
@media (max-width: 520px) { .hx-stage { grid-template-columns: 90px minmax(0, 1fr); } .hx-stage > img { width: 90px; } .hx-packs { grid-template-columns: 1fr 1fr; } }
</style>`;

const tone: Record<string, string> = { "pull-requests": "#f9bd2b", orchestration: "#b8d3ff", communication: "#ffc9ae", memory: "#bfe9d2" };

export function card(kind: Kind, prefix: string) {
  const explainer = explainers[kind];
  const head = `<div class="hx-eyebrow">${logoMark}<span>Hedge · while ${kind === "hub" ? "devbox-1 starts" : "your packs install"}</span></div>`;
  const ticks = (lines: string[]) => `<ul class="hx-ticks">${lines.map((line) => `<li><span>${tick}</span><span>${line}</span></li>`).join("")}</ul>`;
  const foot = (link: string, label: string) => `<div class="hx-foot"><span class="hx-proto">Prototype</span><a href="${link}">${label}</a></div>`;
  if (kind === "hub") {
    return `${cardStyle}<div class="hx">${head}
<h2>One of your machines is <mark>the hub</mark></h2>
<div class="hx-stage"><img src="${art(explainer.hog, prefix)}" alt=""><div class="hx-panel">
  <div class="hx-hub"><b>THE HUB HOLDS</b><div class="hx-pills"><span class="hx-pill">Sign-ins</span><span class="hx-pill">Pack secrets</span><span class="hx-pill">Decisions</span><span class="hx-pill">Nightly jobs</span></div></div>
  <div class="hx-nodes"><div class="hx-node">Node<span>does the work</span></div><div class="hx-node">Node<span>does the work</span></div></div>
</div></div>
${ticks(["The hub keeps your sign-ins, your pack secrets, and every decision on a pull request. Every machine reaches them there.", "It runs what runs once, such as the Slack listener and the nightly loops.", "Any machine can be the hub. Pick one that stays on: while it sleeps, its jobs wait."])}
${foot("https://posthog.github.io/hedge/packs/hub/", "How the hub works")}
</div>`;
  }
  const packs = picked.map((name) => `<div class="hx-pack"><div class="hx-mini" style="background-color:${tone[name]}"><img src="${art(packCast[name]!.art.file, prefix)}" alt=""></div><b>${packName[name]}</b><span>${packShort[name]}</span></div>`).join("");
  return `${cardStyle}<div class="hx">${head}
<h2>A pack adds <mark>one way of working</mark></h2>
<div class="hx-packs">${packs}</div>
<div class="hx-profile"><span>Your picks live in</span><code>you/you-hedge</code><span>a private GitHub repo. Every machine you add reads it, so they all match.</span></div>
${ticks(["Base comes with every Hedge. You picked Everyday: these four.", "Change them any time: ask an agent, or run <code>hedge packs --add slack</code>."])}
${foot("https://posthog.github.io/hedge/packs/", "All packs")}
</div>`;
}

const clipStyle = `<style>
* { box-sizing: border-box; margin: 0; }
html, body { width: 1280px; height: 720px; overflow: hidden; }
body { background: #eeefe9; color: #151515; font-family: "IBM Plex Sans", system-ui, sans-serif; }
.f { position: relative; width: 1280px; height: 720px; padding: 34px 40px; }
.f h1 { font-size: 44px; letter-spacing: -.03em; line-height: 1.05; font-weight: 700; }
.f .count { position: absolute; top: 34px; right: 40px; display: flex; align-items: center; gap: 10px; font: 600 15px "IBM Plex Mono", monospace; letter-spacing: .12em; color: #5c5d56; }
.f .count svg { width: 30px; height: 30px; }
.f .count b { color: #151515; }
.proto { position: absolute; top: 0; left: 50%; transform: translateX(-50%); padding: 4px 12px; background: #151515; color: #f9bd2b; font: 600 13px "IBM Plex Mono", monospace; border-radius: 0 0 8px 8px; }
.cap { position: absolute; left: 50%; bottom: 30px; transform: translateX(-50%); max-width: 1000px; padding: 12px 22px; background: rgb(21 21 21 / .86); color: #fdfdf8; font-size: 25px; line-height: 1.35; border-radius: 12px; text-align: center; }
.title { display: grid; grid-template-columns: 1fr 380px; align-items: center; height: 100%; padding: 0 60px; }
.title .eyebrow { font: 600 18px "IBM Plex Mono", monospace; letter-spacing: .14em; color: #5c5d56; margin-bottom: 18px; }
.title h1 { font-size: 92px; letter-spacing: -.04em; }
.title p { margin-top: 20px; font-size: 30px; font-weight: 600; color: #5c5d56; }
.title img { width: 360px; }
.scene { position: absolute; left: 40px; right: 40px; top: 120px; bottom: 120px; display: grid; grid-template-columns: 220px 1fr; gap: 30px; align-items: center; }
.scene > img { width: 210px; }
.cloud { position: relative; height: 100%; border: 2px dashed #b5b7ae; border-radius: 26px; padding: 36px 24px 22px; display: grid; grid-template-columns: 1fr 1fr; gap: 22px; background-image: radial-gradient(#cfd1c8 1.2px, transparent 1.4px); background-size: 20px 20px; }
.cloud::before { content: "YOUR MACHINES"; position: absolute; top: 10px; left: 18px; font: 600 13px "IBM Plex Mono", monospace; letter-spacing: .14em; color: #5c5d56; }
.box { border: 2.5px solid #151515; border-radius: 16px; box-shadow: 0 5px 0 #151515; padding: 14px 16px; background: #fdfdf8; display: grid; align-content: start; gap: 10px; }
.box.hub { background: #b0eedc; }
.box .lbl { font: 600 15px "IBM Plex Mono", monospace; letter-spacing: .14em; }
.box .sec { font: 600 12px "IBM Plex Mono", monospace; letter-spacing: .14em; color: #2f5d4f; margin-top: 4px; }
.pills { display: flex; flex-wrap: wrap; gap: 8px; }
.pill { padding: 5px 12px; border: 2px solid #151515; border-radius: 999px; background: #f9bd2b; font-weight: 600; font-size: 15px; }
.svc { display: flex; align-items: center; gap: 8px; font-size: 18px; font-weight: 500; }
.svc::before { content: ""; width: 12px; height: 12px; border-radius: 50%; background: #2f5d4f; }
.nodes { display: grid; gap: 22px; }
.thread { padding: 6px 10px; border: 2px solid #151515; border-radius: 10px; font-size: 14px; font-weight: 600; background: #fff; }
.dim { opacity: .35; }
.full { position: absolute; left: 40px; right: 40px; top: 110px; bottom: 120px; }
.pick { display: grid; grid-template-columns: 1fr 1fr; gap: 30px; height: 100%; }
.pick .box { align-content: center; justify-items: center; text-align: center; gap: 14px; }
.pick .box img { height: 170px; }
.pick .box p { font-size: 20px; }
.pick .ok { background: #b0eedc; }
.packs4 { display: grid; grid-template-columns: repeat(4, 1fr); gap: 18px; height: 100%; }
.packs4 .box { justify-items: center; align-content: center; text-align: center; }
.packs4 span { max-width: 22ch; }
.packs4 img { height: 150px; }
.packs4 b { font-size: 22px; }
.packs4 span { font-size: 16px; color: #5c5d56; }
.repo { display: grid; grid-template-columns: 1.1fr .9fr; gap: 30px; height: 100%; align-items: center; }
.repo pre { font: 500 17px/1.6 "IBM Plex Mono", monospace; }
.arrows { display: grid; gap: 18px; }
.cmd { font: 600 26px "IBM Plex Mono", monospace; padding: 18px 22px; background: #151515; color: #f9bd2b; border-radius: 14px; }
</style>`;

const clipCount = (index: number, total: number) => `<div class="count">${logoMark}<span>EXPLAINER <b>${index}/${total}</b></span></div>`;

const clipScene = (kind: Kind, chapter: number, prefix: string) => {
  const img = (file: string) => `<img src="${art(file, prefix)}" alt="">`;
  if (kind === "hub") {
    if (chapter === 0) return `<div class="scene">${img("robot-hog.png")}<div class="cloud"><div class="box hub"><span class="lbl">HUB</span></div><div class="nodes"><div class="box"><span class="lbl">NODE</span></div><div class="box dim"><span class="lbl">NODE</span></div></div></div></div>`;
    if (chapter === 1) return `<div class="scene">${img("space-hog.png")}<div class="cloud"><div class="box hub"><span class="lbl">HUB</span><span class="sec">SIGN-INS</span><div class="pills"><span class="pill">Slack</span><span class="pill">Mail</span><span class="pill">Tools</span></div><span class="sec">PACK SECRETS</span><div class="pills"><span class="pill">incident.io</span><span class="pill">Gateway</span></div><span class="sec">DECISIONS</span><div class="svc">One log for every pull request</div></div><div class="nodes"><div class="box"><span class="lbl">NODE</span><div class="thread">Dark mode</div></div><div class="box"><span class="lbl">YOUR MAC</span><div class="thread">Footer links</div></div></div></div></div>`;
    if (chapter === 2) return `<div class="scene">${img("space-hog.png")}<div class="cloud"><div class="box hub"><span class="lbl">HUB</span><span class="sec">RUNS ONCE, HERE</span><div class="svc">Slack listener</div><div class="svc">Nightly loops</div><div class="svc">Disk watch</div></div><div class="nodes"><div class="box"><span class="lbl">NODE</span><div class="thread">Dark mode</div></div><div class="box"><span class="lbl">NODE</span><div class="thread">Order page</div></div></div></div></div>`;
    return `<div class="full"><div class="pick"><div class="box ok">${img("space-hog.png")}<span class="lbl">A MACHINE IN THE CLOUD</span><p>Stays on. Its jobs never wait.</p></div><div class="box">${img("sleeping-hog.png")}<span class="lbl">YOUR MAC</span><p>Sleeps when you close the lid. The hub's jobs wait with it.</p></div></div></div>`;
  }
  if (chapter === 0 || chapter === 1) {
    return `<div class="full"><div class="packs4">${picked.map((name) => `<div class="box" style="background:${tone[name]}">${img(packCast[name]!.art.file)}<b>${packName[name]}</b>${chapter === 1 ? `<span>${packShort[name]}</span>` : ""}</div>`).join("")}</div></div>`;
  }
  if (chapter === 2) return `<div class="full"><div class="repo"><div class="box"><span class="lbl">YOU/YOU-HEDGE · PRIVATE</span><pre>packs:
  pull-requests
  orchestration
  communication
  memory</pre></div><div class="arrows"><div class="box"><span class="lbl">YOUR MAC</span><div class="svc">reads your profile</div></div><div class="box"><span class="lbl">DEVBOX-1</span><div class="svc">reads your profile</div></div></div></div></div>`;
  return `<div class="full"><div class="repo"><div class="cmd">$ hedge packs --add slack</div><div class="arrows"><div class="box"><span class="lbl">TONIGHT</span><div class="svc">Your Mac updates</div><div class="svc">devbox-1 updates</div></div></div></div></div>`;
};

const captionSeconds = (caption: string) => Math.max(3, Math.round(caption.split(" ").length / 2.6));

const clipLength = (kind: Kind) => {
  const seconds = 3 + explainers[kind].chapters.flatMap((chapter) => chapter.captions).reduce((sum, caption) => sum + captionSeconds(caption), 0);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

export type ClipFrame = { path: string; seconds: number };

const clipFrames = (kind: Kind) => {
  const explainer = explainers[kind];
  const prefix = "../../../../../";
  const frames: Array<{ path: string; html: string; seconds: number }> = [];
  const page = (body: string) => `<!doctype html><html lang="en"><head><meta charset="utf-8"><link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600;700&family=IBM+Plex+Mono:wght@500;600&display=swap">${clipStyle}</head><body><div class="f"><span class="proto">PROTOTYPE · silent stills</span>${body}</div></body></html>`;
  frames.push({ path: `${base}/clip/${kind}/0/index.html`, seconds: 3, html: page(`<div class="title"><div><div class="eyebrow">HEDGE EXPLAINER · ${clipLength(kind)}</div><h1>${esc(explainer.title)}</h1><p>${esc(explainer.sub)}</p></div><img src="${art(explainer.hog, prefix)}" alt=""></div>`) });
  explainer.chapters.forEach((chapter, index) => {
    chapter.captions.forEach((caption, line) => {
      frames.push({
        path: `${base}/clip/${kind}/${index + 1}-${line + 1}/index.html`,
        seconds: captionSeconds(caption),
        html: page(`<h1>${esc(chapter.head)}</h1>${clipCount(index + 1, explainer.chapters.length)}${clipScene(kind, index, prefix)}<div class="cap">${esc(caption)}</div>`),
      });
    });
  });
  return frames;
};

const yellow = (text: string) => `<span class="ty">${esc(text)}</span>`;

const textDiagram: Record<Kind, string> = {
  hub: ["  your Mac ──┐", "             ├──▶ hub: keys · decisions · jobs", "  devbox-1 ──┘"].join("\n"),
  packs: ["  you/you-hedge (private)", "    ├─ pull-requests   ├─ orchestration", "    ├─ communication   └─ memory", "  every machine reads it, every night"].join("\n"),
};

const voiceText: Record<Kind, { lead: string; paras: string[] }> = {
  hub: {
    lead: "While devbox-1 starts, here is what a hub is.",
    paras: [
      "One of your machines is the hub. The others are nodes, and nodes do the work.",
      "The hub holds the keys: your sign-ins for Slack and other tools, your pack secrets, and every decision on a pull request. It also runs what runs once, such as the Slack listener and the nightly loops.",
      "Any machine can be the hub. Pick one that stays on: while the hub sleeps, its jobs wait. You can move it later.",
    ],
  },
  packs: {
    lead: "While your packs install, here is what a pack is.",
    paras: [
      "A pack adds one way of working: its rules, skills and jobs. Base comes with every Hedge, and you picked Everyday: Pull requests, Orchestration, Communication and Memory.",
      "Your picks live in your profile, a private GitHub repo called you/you-hedge. Every machine you add reads it, so they all match.",
      "Change them any time. Ask an agent, or run `hedge packs --add slack`, and each machine takes it at its nightly update.",
    ],
  },
};

const md = (text: string) => esc(text).replace(/`([^`]+)`/g, "<code>$1</code>");

const voiceHtml = (kind: Kind) => {
  const text = voiceText[kind];
  return `<div class="t3-md"><p><strong>${esc(text.lead)}</strong></p>${text.paras.slice(0, 1).map((para) => `<p>${md(para)}</p>`).join("")}<pre>${esc(textDiagram[kind])}</pre>${text.paras.slice(1).map((para) => `<p>${md(para)}</p>`).join("")}</div>`;
};

const question = (kind: Kind) => kind === "hub"
  ? `<div class="t3-card"><div class="t3-card-head">Question · Hub</div><p>Which machine is your hub?</p>
<label><span class="radio on"></span><span><b>devbox-1 (Recommended)</b><br>It stays on, so the Slack listener and the nightly jobs never wait.</span></label>
<label><span class="radio"></span><span><b>This Mac</b><br>It sleeps when you close the lid, and the hub's jobs wait with it.</span></label>
<label><span class="radio"></span><span><b>Other</b></span></label>
<div class="t3-card-foot">${flag("missing", "hedge devbox add asks no hub question")}</div></div>`
  : `<div class="t3-tool">✓ hedge setup · 4 packs · profile you/you-hedge</div>`;

const terminal: Record<FormKey, (kind: Kind) => string> = {
  a: (kind) => kind === "hub"
    ? `$ hedge devbox add devbox-1\n▶ Starting devbox-1 (about 4 minutes)\n\n${yellow("One of your machines is the hub.")}\nIt keeps your sign-ins, pack secrets and decisions,\nand runs what runs once, such as the nightly loops.\nRead more: https://posthog.github.io/hedge/packs/hub/\n\n? Which machine is your hub?\n  ❯ devbox-1 (Recommended: it stays on)\n    this Mac`
    : `$ hedge setup --preset everyday\n▶ Installing 4 packs\n\n${yellow("A pack adds one way of working.")}\nYou picked Everyday. Your picks live in\nyou/you-hedge, so every machine you add matches.\nRead more: https://posthog.github.io/hedge/packs/`,
  b: (kind) => kind === "hub"
    ? `$ hedge devbox add devbox-1\n▶ Starting devbox-1 (about 4 minutes)\n\n▶ Watch while you wait: ${yellow("What a hub is")} (${clipLength(kind)})\n  https://posthog.github.io/hedge/learn/what-a-hub-is/\n  1 One machine is the hub\n  2 The hub holds the keys\n  3 The hub runs what runs once\n  4 Pick a machine that stays on\n\n? Which machine is your hub?\n  ❯ devbox-1 (Recommended: it stays on)\n    this Mac`
    : `$ hedge setup --preset everyday\n▶ Installing 4 packs\n\n▶ Watch while you wait: ${yellow("Packs and your profile")} (${clipLength(kind)})\n  https://posthog.github.io/hedge/learn/packs-and-your-profile/\n  1 A pack adds one way of working\n  2 You picked Everyday\n  3 Your profile keeps your picks\n  4 Change them any time`,
  c: (kind) => {
    const text = voiceText[kind];
    const intro = kind === "hub" ? "$ hedge devbox add devbox-1\n▶ Starting devbox-1 (about 4 minutes)" : "$ hedge setup --preset everyday\n▶ Installing 4 packs";
    const wrap = (para: string) => para.replaceAll("`", "").replace(/(.{1,50})(\s|$)/g, "$1\n").trimEnd();
    const after = kind === "hub" ? "\n\n? Which machine is your hub?\n  ❯ devbox-1 (Recommended: it stays on)\n    this Mac" : "";
    return `${intro}\n\n${yellow(text.lead)}\n\n${esc(wrap(text.paras[0]!))}\n\n${esc(textDiagram[kind])}\n\n${esc(text.paras.slice(1).map(wrap).join("\n\n"))}${after}`;
  },
};

const clipPlayer = (kind: Kind) => `<figure class="t3-media"><video src="../clips/${kind}.mp4" poster="../clips/${kind}.jpg" controls muted playsinline preload="metadata"></video><figcaption>~/.cache/hedge-setup/${kind === "hub" ? "what-a-hub-is" : "packs-and-your-profile"}.mp4</figcaption></figure><p class="t3-plain">Watch it while devbox-1 starts, or open <a href="#">posthog.github.io/hedge/learn/${kind === "hub" ? "what-a-hub-is" : "packs-and-your-profile"}/</a>, which plays it in a browser.</p>`;

const explainerIn = (form: FormKey, kind: Kind) => {
  if (form === "a") return `<div class="t3-render"><div class="t3-render-tag">html_render · ${kind === "hub" ? "What a hub is" : "Packs and your profile"}</div>${card(kind, root)}</div>`;
  if (form === "b") return clipPlayer(kind);
  return voiceHtml(kind);
};

const chat = (form: FormKey, kind: Kind) => {
  const explainer = explainers[kind];
  const before = kind === "hub" ? "I'll add devbox-1 to your Hedge. It takes about four minutes to start." : "Your answers are in. I'm installing your packs now; it takes a few minutes.";
  return `<div class="t3"><div class="t3-top"><span class="dots"><i></i><i></i><i></i></span><span>T3 Code · ${kind === "hub" ? "Add a machine" : "Set up Hedge"}</span></div>
<div class="t3-body">
<div class="t3-user">${esc(explainer.moment)}</div>
<p class="t3-plain">${esc(before)}</p>
<div class="t3-tool">▶ ${esc(explainer.ask)} · running</div>
${explainerIn(form, kind)}
${question(kind)}
</div></div>`;
};

const term = (form: FormKey, kind: Kind) => `<div class="term"><div class="t3-top"><span class="dots"><i></i><i></i><i></i></span><span>Terminal</span></div><pre>${terminal[form](kind)}</pre></div>`;

const style = `<style>
body { padding-bottom: 90px; }
.pbanner { background: #151515; color: #f9bd2b; font: 600 .8rem var(--f-mono); text-align: center; padding: 6px 12px; }
.pf { display: inline-block; font: 600 .7rem/1.2 var(--f-mono); text-transform: uppercase; letter-spacing: .04em; padding: 3px 7px; border-radius: 6px; border: 1.5px solid; margin: 2px 4px 2px 0; }
.pf.today { background: #d9f2e3; color: #13532f; border-color: #13532f; }
.pf.missing { background: #fbebc8; color: #6a4500; border-color: #6a4500; }
.pf.predicted { background: #e6e0ff; color: #3b2a8a; border-color: #3b2a8a; }
.phead { display: grid; gap: 14px; padding-block: 26px 10px; }
.phead h1 { font-size: clamp(2rem, 4.4vw, 3.2rem); }
.preading { font-size: 1.15rem; max-width: 62ch; }
.pfacts { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr)); gap: 12px; }
.pfacts .fact { font-size: .93rem; }
.pex { padding-block: 28px; }
.pex h2 { font-size: clamp(1.5rem, 3vw, 2rem); margin-bottom: 6px; }
.pex .claims { margin: 8px 0 16px; }
.pgrid { display: grid; grid-template-columns: minmax(0, 728px) minmax(0, 1fr); gap: 22px; align-items: start; }
.t3 { --background: #111113; --foreground: #ececec; --muted-foreground: #9a9aa2; --card: #1b1b1f; --border: #34343a; --font-sans: "Inter", system-ui, sans-serif; --font-mono: ui-monospace, monospace; background: var(--background); color: var(--foreground); border-radius: 14px; border: 1px solid #000; overflow: hidden; font-family: var(--font-sans); font-size: 14.5px; line-height: 1.55; }
.t3.light { --background: #ffffff; --foreground: #1a1a1a; --muted-foreground: #6b6b72; --card: #f6f6f4; --border: #dedede; }
.t3-top { display: flex; align-items: center; gap: 10px; padding: 9px 14px; background: #1f1f23; color: #b9b9c0; font: 500 .8rem var(--f-mono); }
.dots { display: inline-flex; gap: 5px; } .dots i { width: 10px; height: 10px; border-radius: 50%; background: #55555c; display: block; }
.t3-body { display: grid; gap: 12px; padding: 18px 18px 22px; }
.t3-user { justify-self: end; max-width: 80%; padding: 8px 12px; border-radius: 12px; background: #2a2a30; }
.t3.light .t3-user { background: #ececef; }
.t3-plain { margin: 0; }
.t3-plain a, .t3-md a { color: #8aa2ff; }
.t3-tool { font: 500 .8rem var(--f-mono); color: var(--muted-foreground); padding: 6px 10px; border: 1px solid var(--border); border-radius: 8px; justify-self: start; }
.t3-render { position: relative; padding: 8px; border: 1px dashed #4a4a52; border-radius: 10px; }
.t3-render-tag { position: absolute; top: -10px; right: 10px; padding: 1px 6px; background: var(--background); color: var(--muted-foreground); font: 500 .68rem var(--f-mono); }
.t3-md { display: grid; gap: 10px; } .t3-md p { margin: 0; }
.t3-md pre { margin: 0; padding: 10px 12px; background: #0a0a0c; border: 1px solid var(--border); border-radius: 8px; font: .8rem/1.5 var(--f-mono); white-space: pre; overflow-x: auto; }
.t3-md code { background: #26262c; color: inherit; }
.t3-media { margin: 0; display: grid; gap: 6px; } .t3-media video { width: 100%; border-radius: 10px; border: 1px solid var(--border); background: #000; aspect-ratio: 16 / 9; }
.t3-media figcaption { font: .72rem var(--f-mono); color: var(--muted-foreground); }
.t3-card { display: grid; gap: 8px; padding: 14px; border: 1px solid var(--border); border-radius: 12px; background: var(--card); }
.t3-card-head { font: 600 .7rem var(--f-mono); text-transform: uppercase; letter-spacing: .08em; color: var(--muted-foreground); }
.t3-card p { margin: 0; font-weight: 600; }
.t3-card label { display: grid; grid-template-columns: 18px 1fr; gap: 10px; padding: 8px 10px; border: 1px solid var(--border); border-radius: 9px; font-size: .88rem; line-height: 1.4; }
.radio { width: 14px; height: 14px; margin-top: 3px; border-radius: 50%; border: 2px solid var(--muted-foreground); } .radio.on { border-color: #8aa2ff; background: radial-gradient(#8aa2ff 40%, transparent 45%); }
.term { background: #0b0b0b; color: #e6e6e6; border-radius: 14px; overflow: hidden; border: 1px solid #000; }
.term pre { margin: 0; padding: 16px; font: .78rem/1.55 var(--f-mono); white-space: pre; overflow-x: auto; }
.ty { color: #f9bd2b; font-weight: 600; }
.plabel { font: 600 .74rem var(--f-mono); letter-spacing: .1em; text-transform: uppercase; color: var(--muted); margin-bottom: 8px; }
.pforms { list-style: none; padding: 0; display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 320px), 1fr)); gap: 18px; }
.pforms a { display: grid; gap: 8px; padding: 18px; border: 2px solid var(--edge); border-radius: 18px; background: var(--surface); color: var(--fg); text-decoration: none; box-shadow: 0 6px 0 var(--shadow); height: 100%; }
.pforms b { font-size: 1.3rem; }
.pforms span { font-weight: 400; }
.pbar { position: fixed; left: 50%; bottom: 18px; transform: translateX(-50%); z-index: 50; display: flex; align-items: center; gap: 6px; padding: 6px; border-radius: 999px; background: #151515; color: #fdfdf8; box-shadow: 0 6px 24px rgba(0,0,0,.35); font: 500 .85rem var(--f-mono); }
.pbar a, .pbar button { color: inherit; background: transparent; border: 0; font: inherit; cursor: pointer; padding: 6px 10px; border-radius: 999px; text-decoration: none; white-space: nowrap; font-weight: 500; }
.pbar a:hover, .pbar button:hover { background: #333; }
.pbar .now { padding: 6px 12px; background: #f9bd2b; color: #151515; border-radius: 999px; }
.pbar .sep { width: 1px; height: 20px; background: #555; }
@media (max-width: 1100px) { .pgrid { grid-template-columns: minmax(0, 1fr); } }
</style>`;

const banner = `<div class="pbanner">PROTOTYPE · not the live site · arrow keys switch forms · each part says whether it is in the code today</div>`;

const bar = (key: FormKey | "") => {
  const index = forms.findIndex((form) => form.key === key);
  const now = index < 0 ? `<span class="now">All forms</span>` : `<button type="button" data-go="-1" aria-label="Previous form">←</button><span class="now">${key.toUpperCase()} · ${esc(forms[index]!.name)}</span><button type="button" data-go="1" aria-label="Next form">→</button>`;
  const prefix = index < 0 ? "" : "../";
  return `<nav class="pbar" aria-label="Prototype switcher">${now}<span class="sep"></span><a href="${prefix}">All</a></nav><script>
(() => {
  const keys = ${JSON.stringify(forms.map((form) => form.key))};
  const here = ${index};
  const go = (step) => { location.href = "${prefix}" + keys[((here < 0 ? (step > 0 ? -1 : 0) : here) + step + keys.length) % keys.length] + "/"; };
  document.addEventListener("keydown", (event) => {
    const target = event.target;
    if (target instanceof HTMLElement && (target.closest("input, textarea, select") || target.isContentEditable)) return;
    if (event.key === "ArrowLeft") go(-1);
    if (event.key === "ArrowRight") go(1);
  });
  document.querySelectorAll("[data-go]").forEach((button) => button.addEventListener("click", () => go(Number(button.dataset.go))));
})();
</script>`;
};

const claims = (kind: Kind) => `<div class="claims">${explainers[kind].chapters.map((chapter) => `<div>${esc(chapter.head)}: ${flag(chapter.status, chapter.note)}</div>`).join("")}</div>`;

const formPage = (form: Form) => `<div class="wrap phead">
  <span class="eyebrow">Form ${form.key.toUpperCase()} of 3 · what "Hedge style" means here</span>
  <h1>${esc(form.name)}</h1>
  <p class="preading">${esc(form.reading)}</p>
  <div class="pfacts">
    <div class="fact"><span class="eyebrow">The bet</span><span>${esc(form.bet)}</span></div>
    <div class="fact"><span class="eyebrow">How it reaches the chat</span><span>${esc(form.chat)}</span><span>${flag(form.chatStatus, form.key === "c" ? "the form, not these words" : "")}</span></div>
    <div class="fact"><span class="eyebrow">What a terminal gets</span><span>${esc(form.terminal)}</span><span>${flag("missing", "no explainer in the CLI today")}</span></div>
  </div>
</div>
${(["hub", "packs"] as Kind[]).map((kind) => `<section class="wrap pex">
  <h2>${esc(explainers[kind].title)}</h2>
  <p class="muted">${kind === "hub" ? "Shown when a person adds their second machine, right before Hedge asks which machine is the hub." : "Shown while setup installs the packs a person picked, for the pick \"Your profile\" or \"The packs\"."}</p>
  ${claims(kind)}
  <div class="pgrid"><div><div class="plabel">In the chat of T3 Code</div>${chat(form.key, kind)}</div><div><div class="plabel">In a terminal</div>${term(form.key, kind)}</div></div>
</section>`).join("")}`;

const indexPage = () => `<div class="wrap phead">
  <span class="eyebrow">Prototype · round 1</span>
  <h1>An explainer in the <mark>Hedge style</mark></h1>
  <p class="preading">Two explainers, "What a hub is" and "Packs and your profile", in three forms. Each form reads "Hedge style" a different way: the site's look, the lessons' clips, or Hedge's voice in plain text. Each form page shows both explainers in the chat of T3 Code and in a terminal.</p>
  <div class="fact"><span class="eyebrow">In the code today</span><span>SETUP.md, "While something runs": at the first wait the agent shows the lesson "What Hedge is" in the chat, by its full path; at each later wait it explains one topic in two or three plain lines. No hub explainer, no hub question, no packs explainer, and no explainer in a terminal.</span><span>${flag("today", "the lesson video and the plain lines")} ${flag("missing", "everything else here")}</span></div>
</div>
<section class="wrap pex"><ul class="pforms">${forms.map((form) => `<li><a href="${form.key}/"><span class="eyebrow">Form ${form.key.toUpperCase()}</span><b>${esc(form.name)}</b><span>${esc(form.reading)}</span></a></li>`).join("")}</ul></section>`;

export function explainersPrototype(kit: PrototypeKit): Route[] {
  const page = (path: string, title: string, body: string, key: FormKey | "", depth = root) => ({
    path: `${base}/${path}index.html`,
    html: kit.frame({ root: depth, title: `PROTOTYPE · ${title}`, description: "A throwaway prototype of the Hedge explainers.", body: `${banner}${style}${body}${bar(key)}` }),
  });
  const clips = (["hub", "packs"] as Kind[]).flatMap(clipFrames).map(({ path, html }) => ({ path, html }));
  return [page("", "Explainers", indexPage(), "", "../../"), ...forms.map((form) => page(`${form.key}/`, form.name, formPage(form), form.key)), ...clips];
}

export const clipPlan = () => Object.fromEntries((["hub", "packs"] as Kind[]).map((kind) => [kind, clipFrames(kind).map(({ path, seconds }) => ({ path, seconds }))]));
