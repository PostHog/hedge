import { groupOf } from "../src/catalog.ts";
import { logoPacks, logos, packCast, packVideos, scenes, teamRole, type Art, type Role, type Tone } from "./cast.ts";
import { packFlows } from "./flows.ts";
import { brandIcons, packIcon, uiIcons } from "./icons.ts";
import { clock, minutes, shelves, type BuiltLesson } from "./lessons.ts";
import { logoMark } from "./logo.ts";
import { firstStart, heldOnStart, installLine, installPrompt, promptData, startPacksOn, startPrompt, type PageData, type PagePack, type PageSetting, type SettingWhen } from "./model.ts";
import { addPackTemplate, buildPackPrompt, engineFile, engineFolder, pagesUrl } from "./extend.ts";
import { esc, fmt, promptHtml, promptToggleLabel, slackPairPrompt, t3Link } from "./prompt.ts";
import { cardId, changelogLinkTarget, fmtEmphasis, formatChangelogDate, highlightLinks, resolveChangelogLink, type ChangelogEntry, type ChangelogHighlight, type ChangelogRoute } from "./changelog.ts";
import { renderChangelogScene } from "./changelog-scenes.ts";
import { faqTopics, type Faq } from "./faq.ts";

export type ArtSizes = Record<string, { width: number; height: number }>;

export type Route = { path: string; html: string };

export type Assets = { script: string; styles: string; changelogStyles?: string };

type Frame = { root: string; title: string; description: string; current?: "packs" | "learn" | "start" | "extend" | "changelog" | "faq"; body: string; data?: unknown; extraStyles?: string };

type Place = { title: string; line: string; href: string; art: Art; tone: Tone; more?: string };

const places: Place[] = [
  { title: "Your Mac", line: "Start here with one prompt.", href: "start/", art: scenes.mac, tone: "cream" },
  { title: "Multiple machines", line: "Add a Linux devbox.", href: "start/#linux", art: scenes.vm, tone: "sky", more: "Hedge grows to any computer that you reach over SSH, such as a cloud VM, a dev server, or a box at home. Your agents keep working there while your Mac sleeps. Linux machines work today, and Macs come next." },
  { title: "Always-on hub", line: "Links machines, keeps secrets.", href: "packs/hub/", art: scenes.hub, tone: "lilac" },
];

const tracked = (event: string, place: string) => ` data-event="${event}" data-place="${place}"`;

const tagline = "Turn Claude Code and Codex into a team that ships.";

const themeInit = `document.documentElement.classList.add("js");try{const t=localStorage.getItem("hedge-theme");if(t==="light"||t==="dark")document.documentElement.dataset.theme=t;}catch{}`;

const paragraphs = (text: string) => {
  const sentences = text.split(/(?<=[.!?]) +/).filter(Boolean);
  if (sentences.length <= 4) return `<p>${fmt(text)}</p>`;
  const chunks: string[] = [];
  for (let i = 0; i < sentences.length; i += 3) chunks.push(sentences.slice(i, i + 3).join(" "));
  return chunks.map((chunk) => `<p>${fmt(chunk)}</p>`).join("");
};

const splitSummary = (text: string): [string, string] => {
  const sentences = text.split(/(?<=[.!?]) +/).filter(Boolean);
  if (text.length <= 145) return [text, ""];
  if (sentences.length >= 2) return [sentences[0]!, sentences.slice(1).join(" ")];
  const colon = text.indexOf(": ");
  if (colon > 24 && colon < text.length - 24) return [`${text.slice(0, colon)}.`, text.slice(colon + 2)];
  return [text, ""];
};

export function site(data: PageData, sizes: ArtSizes, assets: Assets, lessons: BuiltLesson[] = [], changelog: ChangelogEntry[] = []): Route[] {
  const repoUrl = `https://github.com/${data.engineRepo}`;
  const packOf = (name: string) => data.packs.find((pack) => pack.name === name)!;
  const roleOf = (pack: PagePack): Role => packCast[pack.name] ?? teamRole(pack.summary);
  const needsHub = (pack: PagePack) => data.needsHubPacks.includes(pack.name);
  const onByDefault = (pack: PagePack) => data.startPacks.includes(pack.name) || data.teamPacks.includes(pack.name);
  const posthogMark = (root: string) => `<span class="logo-mark"><img src="${root}assets/art/${logos.light}" width="160" height="28" alt=""></span>`;
  const icon = (root: string, name: string, size = "") => `<span class="icon ${size} ${brandIcons.has(name) || logoPacks.has(name) ? "brand" : ""}">${logoPacks.has(name) ? posthogMark(root) : packIcon(name)}</span>`;

  const image = (root: string, art: Art, eager = false) => {
    const size = sizes[art.file]!;
    return `<img src="${root}assets/art/${art.file}" width="${size.width}" height="${size.height}" alt="${esc(art.alt)}"${eager ? "" : ' loading="lazy" decoding="async"'}>`;
  };

  const stage = (root: string, art: Art, tone: Tone, eager = false) => `<div class="stage tone-${tone}">${image(root, art, eager)}</div>`;

  const posthogLogo = (root: string) =>
    `<span class="posthog-lockup"><img class="posthog posthog-light" src="${root}assets/art/${logos.light}" width="160" height="28" alt="PostHog"><img class="posthog posthog-dark" src="${root}assets/art/${logos.dark}" width="160" height="28" alt="PostHog"></span>`;

  const inlineStyle = (css: string) => `<style>${css.replace(/<\/style/gi, "<\\/style")}</style>`;

  const frame = ({ root, title, description, current, body, data: pageJson, extraStyles }: Frame) => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>${esc(title)}</title>
<meta name="description" content="${esc(description)}">
<link rel="icon" type="image/svg+xml" href="data:image/svg+xml,${encodeURIComponent(logoMark)}">
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://brand.posthog.com" crossorigin>
<link rel="stylesheet" href="https://brand.posthog.com/fonts/roundhog.css">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans:wght@400;500;600;700&family=IBM+Plex+Mono:wght@400;500;600&display=swap">
<script>${themeInit}</script>
${inlineStyle(assets.styles)}${extraStyles ? inlineStyle(extraStyles) : ""}
</head>
<body>
<a class="skip" href="#main">Skip to the content</a>
<header class="top"><div class="wrap top-in">
  <a class="brand" href="${root}"><span class="mark" aria-hidden="true">${logoMark}</span><span>Hedge</span></a>
  <span class="byline"><span>a side project at</span>${posthogLogo(root)}</span>
  <nav aria-label="Site">${lessons.length ? `<a href="${root}learn/"${current === "learn" ? ' aria-current="page"' : ""}>Learn</a>` : ""}<a href="${root}packs/"${current === "packs" ? ' aria-current="page"' : ""}>Packs</a><a href="${root}extend/"${current === "extend" ? ' aria-current="page"' : ""}>Extend</a>${changelog.length ? `<a href="${root}changelog/"${current === "changelog" ? ' aria-current="page"' : ""}>Changelog</a>` : ""}<a href="${root}faq/"${current === "faq" ? ' aria-current="page"' : ""}>FAQ</a><a href="${repoUrl}">GitHub</a><button type="button" class="theme-toggle" id="theme-toggle" aria-label="Switch color theme" title="Switch color theme"><span class="theme-moon">${uiIcons.moon}</span><span class="theme-sun">${uiIcons.sun}</span></button><a class="btn btn-yellow small" href="${root}start/"${tracked("get_started_clicked", "header")}${current === "start" ? ' aria-current="page"' : ""}>Get started</a></nav>
</div></header>
<main id="main" tabindex="-1">
${body}
</main>
<footer class="foot"><div class="wrap foot-in">
  <div class="foot-brand"><a class="brand" href="${root}"><span class="mark" aria-hidden="true">${logoMark}</span><span>Hedge</span></a><p>${tagline}</p></div>
  <nav aria-label="More"><a href="${root}start/"${tracked("get_started_clicked", "footer")}>Get started</a>${lessons.length ? `<a href="${root}learn/">Learn</a>` : ""}<a href="${root}packs/">Packs</a><a href="${root}extend/">Extend</a>${changelog.length ? `<a href="${root}changelog/">Changelog</a>` : ""}<a href="${root}faq/">FAQ</a><a href="${repoUrl}">GitHub</a><a href="${repoUrl}#set-it-up-by-hand">Set it up by hand</a></nav>
  <p class="foot-note"><span>A side project at</span>${posthogLogo(root)}<span>The hedgehogs and the PostHog logo belong to PostHog.</span><a href="${repoUrl}/tree/main/page/art">Credits</a><a href="${repoUrl}/blob/main/docs/usage-data.md">Usage data</a></p>
</div></footer>
${pageJson ? `<script id="hedge-data" type="application/json">${JSON.stringify(pageJson).replaceAll("<", "\\u003c")}</script>\n` : ""}<script>${assets.script.replace(/<\/script/gi, "<\\/script")}</script>
</body>
</html>
`;

  const nextStep = (step?: string) => (step ? ` data-next="${step}"` : "");

  const promptCard = (id: string, title: string, text: string, next?: string, collapsible = false, compact = false, t3Tracking = "") => `<div class="prompt" id="${id}"${collapsible ? ' data-collapsed="true"' : ""}>
    <div class="prompt-head"><span class="prompt-dots" aria-hidden="true"><i></i><i></i><i></i></span><h3 id="${id}-title">${title}</h3>${collapsible ? `<button type="button" class="prompt-toggle" data-expand="${id}"${compact ? ' data-compact="true"' : ""} aria-controls="${id}-text" aria-expanded="false">${esc(promptToggleLabel(text, true, compact))}</button>` : ""}</div>
    <div class="prompt-body"><pre id="${id}-text" tabindex="${collapsible ? "-1" : "0"}" aria-labelledby="${id}-title">${promptHtml(text)}</pre></div>
    <div class="prompt-foot"><button type="button" class="btn btn-yellow" data-copy="${id}-text"${nextStep(next)}>Copy prompt</button><a class="btn btn-ghost" id="${id}-t3" href="${t3Link(text)}" target="_blank" rel="noopener"${nextStep(next)}${t3Tracking}>Open in T3 Code${uiIcons.arrow}</a><span class="sr" role="status" id="${id}-status"></span></div>
  </div>`;

  const packRow = (root: string, pack: PagePack, control: string, interactive = false) =>
    interactive
      ? `<li class="row row-switch"><label class="row-toggle">${icon(root, pack.name, "mini")}<span class="row-text"><b>${esc(pack.title)}</b><span>${esc(roleOf(pack).line)}</span></span>${control}</label></li>`
      : `<li class="row">${icon(root, pack.name, "mini")}<span class="row-text"><b>${esc(pack.title)}</b><span>${esc(roleOf(pack).line)}</span></span>${control}</li>`;

  const box = (root: string) => {
    const on = startPacksOn(data, firstStart);
    const held = heldOnStart(data);
    const switches = data.startPacks.map((pack) =>
      packRow(root, packOf(pack), `<input type="checkbox" role="switch" class="switch" name="start:${pack}" aria-label="${esc(packOf(pack).title)} on the first setup"${on.includes(pack) ? " checked" : ""}${held.includes(pack) ? " disabled" : ""}>`, true),
    );
    const fixed = data.teamPacks.map((pack) => packRow(root, packOf(pack), `<span class="tag">Your team's pack</span>`));
    return `<section class="box">
      <div class="box-head"><span class="box-name">Your Mac</span><span class="sticker">Base included</span></div>
      <p class="box-fact">Base includes quality gates, orchestration, communication and shared memory. You can <a href="${root}packs/">add more packs</a> later.</p>
      <details class="by-hand"><summary>Customize Base</summary><ul class="rows" aria-label="Base features">${switches.join("")}</ul></details>
      ${fixed.length ? `<ul class="rows" aria-label="Your team's packs">${fixed.join("")}</ul>` : ""}
    </section>`;
  };

  const lessonPath = (root: string, file: string) => `${root}assets/lessons/${file}`;
  const lessonOf = (id: string) => lessons.find((lesson) => lesson.id === id);
  const firstLesson = lessons.find((lesson) => lesson.shelf === "start");
  const secondLesson = firstLesson?.next ? lessonOf(firstLesson.next) : lessons[1];

  const lessonCard = (root: string, lesson: BuiltLesson, index: number) => `<li class="lesson-card"><a href="${root}learn/${lesson.id}/">
      <span class="poster"><img src="${lessonPath(root, `${lesson.id}.jpg`)}" width="1280" height="720" alt="" loading="lazy" decoding="async"><span class="watch">${uiIcons.play}${minutes(lesson.cut.seconds)}</span></span>
      <span class="lesson-copy"><span class="eyebrow">Lesson ${index + 1}</span><span class="lesson-name">${esc(lesson.title)}</span><span class="lesson-for">${esc(lesson.for)}</span><span class="lesson-after"><b>After it:</b> ${esc(lesson.after)}</span></span>
    </a></li>`;

  const clipBox = (videoHtml: string, label: string, kind: "lesson" | "pack", duration: string) =>
    `<div class="clip-box clip-box-${kind}">${videoHtml}<button type="button" class="clip-play" data-pill="Watch · ${esc(duration)}" aria-label="Watch · ${esc(duration)}, ${esc(label)}">${uiIcons.play}</button></div>`;

  const lessonInPlace = (root: string, lesson: BuiltLesson) =>
    clipBox(`<video class="clip" src="${lessonPath(root, `${lesson.id}.mp4`)}" poster="${lessonPath(root, `${lesson.id}.jpg`)}" width="1280" height="720" controls playsinline preload="metadata"><track kind="captions" srclang="en" label="English" src="${lessonPath(root, `${lesson.id}.vtt`)}" default></video>`, lesson.title, "lesson", minutes(lesson.cut.seconds));

  const videoBand = (root: string) => {
    if (!firstLesson) return "";
    return `<section class="band band-ink" id="watch" aria-labelledby="watch-h"><div class="wrap watch-band">
  <header class="band-head"><p class="eyebrow">See how Hedge works · ${minutes(firstLesson.cut.seconds)}</p><h2 id="watch-h">${esc(firstLesson.title)}</h2><p class="lead">See how packs set up your agents and how your profile keeps their instructions in sync across machines.</p></header>
  ${lessonInPlace(root, firstLesson)}
  <p class="after"><a class="link-arrow" href="${root}learn/${firstLesson.id}/">Read it as text${uiIcons.arrow}</a><a class="link-arrow" href="${root}learn/">All lessons${uiIcons.arrow}</a></p>
</div></section>`;
  };

  const library = () => {
    const root = "../";
    const body = `<section class="hero hero-small"><div class="wrap hero-in">
  <div class="hero-text">
    <h1>Learn <mark>Hedge</mark>.</h1>
    <p class="lead">Start with what Hedge is. Each lesson has its full text below the video, so you can read it too.</p>
  </div>
  ${stage(root, scenes.lessons, "sky", true)}
</div></section>
${shelves
  .map((shelf) => ({ ...shelf, lessons: lessons.filter((lesson) => lesson.shelf === shelf.id) }))
  .filter((shelf) => shelf.lessons.length)
  .map((shelf) => `<section class="band band-tight" aria-labelledby="shelf-${shelf.id}"><div class="wrap"><h2 class="group-head" id="shelf-${shelf.id}">${shelf.title}</h2><ul class="lesson-grid">${shelf.lessons.map((lesson) => lessonCard(root, lesson, lessons.indexOf(lesson))).join("")}</ul></div></section>`)
  .join("\n")}
<section class="band band-ink finale" aria-labelledby="learn-start-h"><div class="wrap">
  <div class="stage tone-mint finale-stage">${image(root, packCast.memory!.art)}</div>
  <h2 id="learn-start-h">Ready to set up your Hedge?</h2>
  <p class="lead">Download T3 Code, paste one prompt, and watch the first lesson while setup runs.</p>
  <p class="cta"><a class="btn btn-yellow big" href="${root}start/"${tracked("get_started_clicked", "learn")}>Get started</a></p>
</div></section>`;
    return frame({ root, current: "learn", title: "Learn Hedge: lessons with a narrator", description: "Video lessons that show how Hedge works: packs, your profile, building features, and shipping safely. Each lesson has its full text.", body });
  };

  const lessonPage = (lesson: BuiltLesson) => {
    const root = "../../";
    const index = lessons.indexOf(lesson);
    const next = lesson.next ? lessonOf(lesson.next) : undefined;
    const chapters = lesson.chapters.map((chapter, idx) => ({ ...chapter, at: lesson.cut.chapters[idx]!, anchor: `chapter-${idx + 1}` }));
    const nextBlock = next
      ? `<div class="next-card"><span class="poster"><img src="${lessonPath(root, `${next.id}.jpg`)}" width="1280" height="720" alt="" loading="lazy" decoding="async"><span class="watch">${uiIcons.play}${minutes(next.cut.seconds)}</span></span><div class="next-copy"><a class="next-link" href="../${next.id}/">Next lesson: ${esc(next.title)}${uiIcons.arrow}</a><span>${esc(next.for)}</span></div></div>`
      : `<a class="link-arrow" href="../">All lessons${uiIcons.arrow}</a>`;
    const railAside = `<div class="rail-cards">
      <div class="rail-start"><p class="eyebrow">Try it yourself</p><p>Set up Hedge on your Mac or a Linux VM in two steps.</p><a class="btn btn-yellow small" href="${root}start/"${tracked("get_started_clicked", "lesson-rail")}>Get started</a></div>
    </div>`;
    const body = `<section class="hero hero-small lesson-hero"><div class="wrap">
  <a class="back" href="../">${uiIcons.arrow}All lessons</a>
  <p class="eyebrow lesson-eyebrow">Lesson ${index + 1} · ${minutes(lesson.cut.seconds)}</p>
  <h1>${esc(lesson.title)}</h1>
  <dl class="lesson-facts"><div><dt>For</dt><dd>${esc(lesson.for)}</dd></div><div><dt>After it</dt><dd>${esc(lesson.after)}</dd></div></dl>
</div></section>
<section class="band band-tight" aria-label="Lesson"><div class="wrap lesson-watch">
  ${clipBox(`<video id="lesson-video" class="clip" src="${lessonPath(root, `${lesson.id}.mp4`)}" poster="${lessonPath(root, `${lesson.id}.jpg`)}" width="1280" height="720" controls playsinline preload="metadata"><track kind="captions" srclang="en" label="English" src="${lessonPath(root, `${lesson.id}.vtt`)}"></video>`, lesson.title, "lesson", minutes(lesson.cut.seconds))}
  <aside class="lesson-rail" aria-label="Lesson navigation">
    <nav class="chapters" aria-label="Chapters"><h2>Chapters</h2><ol>${chapters.map((chapter, idx) => `<li><button type="button"${idx === 0 ? ' aria-current="true"' : ""} data-seek="${chapter.at}"><span class="at">${clock(chapter.at)}</span>${esc(chapter.headline)}</button><a class="chapter-jump" href="#${chapter.anchor}" aria-label="Text for ${esc(chapter.headline)}">Text</a></li>`).join("")}</ol></nav>
    ${railAside}
  </aside>
  <article class="lesson-text" aria-labelledby="text-h">
    <h2 id="text-h">The lesson as text</h2>
    ${chapters.map((chapter) => `<section class="lesson-chapter"><span class="chapter-meta" aria-hidden="true">${clock(chapter.at)}</span><h3 id="${chapter.anchor}">${esc(chapter.headline)}</h3>${paragraphs(chapter.text)}</section>`).join("\n    ")}
    <div class="lesson-end">${nextBlock}<div class="lesson-end-cta"><span class="lesson-end-hog">${image(root, packCast["pull-requests"]!.art)}</span><div><p>Ready to try it yourself?</p><span class="muted">Download T3 Code, paste one prompt, and let your agent set up the rest.</span></div><a class="btn btn-yellow" href="${root}start/"${tracked("get_started_clicked", "lesson-end")}>Get started</a></div></div>
  </article>
</div></section>`;
    return frame({ root, current: "learn", title: `${lesson.title}: a Hedge lesson`, description: `${lesson.for} ${lesson.after}`, body });
  };

  const landing = () => {
    const root = "./";
    const beat = ({ art, title, says }: (typeof scenes.loop)[number], index: number) =>
      `<li class="beat" data-beat-item="${index}"${index === 0 ? ' data-active="true"' : ""}><span class="bubble">${esc(says)}</span>${image(root, art, true)}<button type="button" class="beat-name" data-beat="${index}" aria-expanded="${index === 0 ? "true" : "false"}" aria-controls="beat-panel"><span class="beat-num">${index + 1}</span><span>${esc(title)}</span></button></li>`;
    const beatInfo = ({ title, detail, pack, packLabel }: (typeof scenes.loop)[number], index: number) =>
      `<div class="beat-info" data-beat-panel="${index}"${index === 0 ? "" : " hidden"}><p><b class="sr">${esc(title)}. </b>${esc(detail)}</p><a class="link-arrow" href="${root}packs/${pack}/">${esc(packLabel)}${uiIcons.arrow}</a></div>`;
    const place = ({ title, line, href, art, tone, more }: Place, index: number) => {
      const tip = `place-more-${index}`;
      const info = more ? `<span class="place-more"><button type="button" class="info" aria-label="More about ${title.toLowerCase()}" aria-controls="${tip}">${uiIcons.info}</button><span class="tip" id="${tip}">${more}</span></span>` : "";
      return `<div class="place"><span class="place-art tone-${tone}">${image(root, art)}</span><span><b><a class="place-link" href="${root}${href}"${more ? ` aria-describedby="${tip}"` : ""}>${title}</a>${info}</b>${line}</span><span class="place-go" aria-hidden="true">${uiIcons.arrow}</span></div>`;
    };
    const body = `<section class="hero hero-ship" id="start"><div class="wrap">
  <div class="ship-head">
    <h1>Build what’s <mark>next.</mark></h1>
    <p class="lead">Give Claude Code or Codex a task. Hedge brings you a pull request with test results and a second model’s review.</p>
    <p class="cta"><a class="btn btn-yellow big" href="start/"${tracked("get_started_clicked", "hero")}>Get started${uiIcons.arrow}</a>${firstLesson
      ? `<a class="btn btn-line big" href="#watch">${uiIcons.play}Watch the tour · ${minutes(firstLesson.cut.seconds)}</a>`
      : `<a class="btn btn-line big" href="packs/">Browse the packs</a>`}</p>
  </div>
  <figure class="ship-stage" aria-label="How a change ships with Hedge">
    <ol class="loop">${scenes.loop.map(beat).join(`<li class="loop-arrow" aria-hidden="true">${uiIcons.arrow}</li>`)}</ol>
    <div class="beat-drawer">
      <p class="beat-hint" id="beat-hint" hidden>Select any step to see what happens</p>
      <div class="beat-panel" id="beat-panel" role="region" aria-label="Step detail">${scenes.loop.map(beatInfo).join("")}</div>
    </div>
  </figure>
  <p class="hero-summary">Open source · Runs in <a href="https://t3.codes" target="_blank" rel="noopener">T3 Code</a><span class="summary-sep" aria-hidden="true"> · </span><span class="summary-req">Uses GitHub and your Claude or ChatGPT plan.</span></p>
</div></section>
<section class="band" id="inbox" aria-labelledby="inbox-h"><div class="wrap inbox-band">
  <div class="hero-text">
    <p class="eyebrow">Optional PostHog pack</p>
    <h2 id="inbox-h">Let PostHog find the small fixes.</h2>
    <p class="lead">Choose which reports to fix by project and priority. By default, Claude Code takes one Inbox report at a time, tests the fix and links a draft pull request back to the report.</p>
    <a class="link-arrow" href="packs/posthog-self-driving/">Explore the PostHog pack${uiIcons.arrow}</a>
  </div>
  <figure class="stage tone-mint inbox-example">
    ${image(root, packCast["posthog-self-driving"]!.art)}
    <figcaption><span class="eyebrow">Inbox report</span><strong>Date filter resets on reload</strong><span>Before <s>All time</s></span><span>After <b>Last 7 days</b></span></figcaption>
  </figure>
</div></section>
${videoBand(root)}
<section class="band" id="setup" aria-labelledby="setup-h"><div class="wrap">
  <div class="hero-text">
    <h2 id="setup-h">Start with Base.</h2>
    <p class="lead"><a href="packs/base/">Base</a> includes <code>/build</code>, code review, proof and shared memory. Add <a href="packs/hub/">Hub</a> to connect machines or <a href="packs/coder/">Compute</a> to run agents in Coder workspaces.</p>
    <a class="link-arrow" href="packs/">Browse the packs${uiIcons.arrow}</a>
  </div>
  <nav class="runs" id="grow" aria-label="Runs where you want"><span class="eyebrow">Runs where you want</span>${places.map(place).join("")}</nav>
</div></section>
<section class="band band-ink finale" aria-labelledby="finale-h"><div class="wrap">
  <div class="stage tone-yellow finale-stage finale-pair">${image(root, scenes.finale)}</div>
  <h2 id="finale-h">Start your Hedge with one prompt.</h2>
  <p class="lead">Download T3 Code, paste one prompt, and your agent sets up the rest.</p>
  <p class="cta"><a class="btn btn-yellow big" href="start/"${tracked("get_started_clicked", "closing")}>Get started</a></p>
</div></section>`;
    return frame({
      root,
      title: "Hedge · Build what’s next with Claude Code and Codex",
      description: "Give Claude Code or Codex a task. Hedge brings you a pull request with test results and a second model’s review. You decide whether to merge.",
      body,
    });
  };

  const startStep = (id: string, title: string, body: string, titleAttrs = "") => `<li class="step" id="${id}">
      <h2 class="step-title" tabindex="-1"${titleAttrs}>${title}</h2>
      <a class="step-back" href="#${id}">Back to this step</a>
      <div class="step-body">${body}</div>
    </li>`;

  const startRoute = () => {
    const root = "../";
    const nextLessonCta = secondLesson
      ? `<a class="btn btn-yellow" href="${root}learn/${secondLesson.id}/">Next lesson: ${esc(secondLesson.title)}${uiIcons.arrow}</a>`
      : "";
    const step3Media = firstLesson
      ? `<div class="step3-grid">${lessonInPlace(root, firstLesson)}<ul class="ticks step-points">
        <li><span><b>Your profile.</b> A private GitHub repo with your answers. Every machine you add reads it.</span></li>
        <li><span><b>Packs.</b> Base comes with every Hedge. Add PostHog, Hub or Compute when you need them.</span></li>
        <li><span><b>Then your first prompt.</b> Setup ends with a first prompt: your agent gives it to you in T3 Code, or the terminal of your Linux VM shows it. Start a new thread in a project of yours, and paste it.</span></li>
      </ul></div>`
      : `<ul class="ticks step-points">
        <li><span><b>Your profile.</b> A private GitHub repo with your answers. Every machine you add reads it.</span></li>
        <li><span><b>Packs.</b> Base comes with every Hedge. Add PostHog, Hub or Compute when you need them.</span></li>
        <li><span><b>Then your first prompt.</b> Setup ends with a first prompt: your agent gives it to you in T3 Code, or the terminal of your Linux VM shows it. Start a new thread in a project of yours, and paste it.</span></li>
      </ul>`;
    const body = `<section class="hero hero-small hero-start"><div class="wrap hero-in">
  <div class="hero-text">
    <h1>Get <mark>started</mark>.</h1>
    <p class="lead">Two steps, then your agent leads. You need a GitHub account and a Claude or ChatGPT plan.</p>
  </div>
  ${stage(root, scenes.mac, "cream", true)}
</div></section>
<section class="band band-tight"><div class="wrap">
  <nav class="step-rail" id="step-rail" aria-label="Setup progress">
    <a class="rail-item" href="#download" data-rail="download" data-state="active" aria-current="step"><span class="rail-num">1</span><span class="rail-label">Download T3 Code</span><span class="sr rail-sr"></span></a>
    <a class="rail-item" href="#prompt" data-rail="prompt" data-state="upcoming"><span class="rail-num">2</span><span class="rail-label" data-mac-label="Pick packs &amp; prompt" data-linux-label="Install on Linux VM">Pick packs &amp; prompt</span><span class="sr rail-sr"></span></a>
    <a class="rail-item" href="#how-it-works" data-rail="how-it-works" data-state="upcoming" data-optional="true"><span class="rail-num" aria-hidden="true">${uiIcons.play}</span><span class="rail-label">How Hedge works</span><span class="sr rail-sr"> (while it runs)</span></a>
  </nav>
  <ol class="steps" id="steps">
    ${startStep("download", "Download T3 Code", `<div class="step1-grid">
      <div class="step1-main">
        <p>T3 Code is the app your agents work in. Download the desktop app on your Mac, and open it once. Its Welcome page sets up Claude Code or Codex.</p>
        <p class="cta"><a class="btn btn-yellow big" href="https://t3.codes" target="_blank" rel="noopener" data-next="prompt">Download</a><a class="btn btn-line big" href="#prompt">I already have it</a></p>
        <p>Starting on a Linux VM instead? <a href="#linux">Install it there with one line</a>.</p>
      </div>
      <aside class="step1-aside" aria-label="Before you begin">
        <p class="eyebrow">Before you begin</p>
        <ul class="step1-checks">
          <li>A GitHub account for your private Hedge profile repo</li>
          <li>A Claude or ChatGPT plan signed in through T3 Code</li>
          <li>About three minutes while your agent configures everything</li>
        </ul>
      </aside>
    </div>`)}
    ${startStep("prompt", "Pick your packs, and paste the prompt", `<div class="mac-path" id="mac-path">
        <p class="step2-intro">Keep the defaults or customize Base. The prompt updates as you choose. Start a new thread in T3 Code on your Mac, and paste it. Your agent installs Hedge on your Mac, asks its questions as cards, and opens each sign-in in your browser.</p>
        <form id="chooser" class="chooser" autocomplete="off">
          ${box(root)}
          ${promptCard("start", "Your start prompt", startPrompt(data, firstStart), "how-it-works")}
        </form>
      </div>
      <details class="by-hand" id="linux"><summary><span>Start on a Linux VM<span class="linux-instead"> instead</span></span></summary>
        <p>Any Linux machine you reach over SSH works: AWS, Hetzner, a cloud workspace, or a box at home. It needs x86_64 or arm64, systemd with lingering on, a user that is not root, and curl, git, tar, sha256sum, and python3. Log in to it over SSH as that user, and paste this line. Setup asks its questions there.</p>
        <div class="line"><pre id="by-hand-text" tabindex="0">${esc(installLine(data.engineRepo))}</pre><button type="button" class="btn btn-yellow" data-copy="by-hand-text" data-next="how-it-works">Copy</button></div>
      </details>
      <p class="linux-switch" id="linux-switch" hidden>Using a Mac instead? <button type="button" class="link-btn" id="use-mac">Show the Mac prompt</button></p>
      <p><a href="#how-it-works">${firstLesson ? "Watch" : "Read"} how Hedge works</a> while setup runs.</p>`, ' data-mac-title="Pick your packs, and paste the prompt" data-linux-title="Install Hedge on your Linux VM"')}
    ${startStep("how-it-works", "How Hedge works", `<p>Setup starts once you send the prompt in T3 Code, or run the line on your Linux VM. ${firstLesson ? "Watch" : "Read"} this while it runs, and answer its questions when they come.</p>
      ${step3Media}
      <p>When you want more, ask your agent to add a Linux VM or a hub. Adding a Mac over SSH is not live yet. <a href="../#grow">Where Hedge runs</a></p>
      ${nextLessonCta ? `<p class="cta">${nextLessonCta}</p>` : ""}`)}
  </ol>
</div></section>`;
    return frame({ root, current: "start", title: "Get started with PostHog Hedge", description: "Download T3 Code, pick your packs, and paste one prompt. Your agent sets up Hedge on your Mac and asks you each choice. Or start on any Linux VM with one line.", body, data: promptData(data) });
  };

  const packTags = (pack: PagePack, linkDeps = false) =>
    [
      pack.always ? `<span class="tag on">On in every Hedge</span>` : "",
      onByDefault(pack) ? `<span class="tag on">On by default</span>` : "",
      needsHub(pack) ? `<span class="tag where">Needs an always-on Linux hub</span>` : `<span class="tag where">${esc("Mac & Linux")}</span>`,
      ...pack.requires.map((name) => {
        const dep = data.packs.find((item) => item.name === name);
        const label = `Adds ${esc(dep?.title ?? name)}`;
        return linkDeps && dep ? `<a class="tag tag-link" href="../${esc(dep.name)}/">${label}${uiIcons.arrow}</a>` : `<span class="tag">${label}</span>`;
      }),
    ].join("");

  const videoPath = (root: string, file: string) => `${root}assets/video/${file}`;

  const watchButton = (root: string, pack: PagePack) => {
    const video = packVideos[pack.name];
    if (!video) return "";
    const label = `Watch · ${Math.round(video.seconds)} s`;
    return `<button type="button" class="watch" data-video="${videoPath(root, video.file)}" data-poster="${videoPath(root, video.poster)}" data-title="${esc(pack.title)}" data-page="${esc(pack.name)}/" data-line="${esc(roleOf(pack).line)}" aria-label="${label}, the ${esc(pack.title)} video">${uiIcons.play}${label}</button>`;
  };

  const player = `<dialog class="player" aria-labelledby="player-title" aria-describedby="player-line">
  <div class="player-in">
    <div class="player-head"><div><h2 id="player-title"></h2><p id="player-line" class="player-line"></p></div><button type="button" class="btn small player-close">Close</button></div>
    <video id="player-video" muted loop playsinline controls preload="none"></video>
    <div class="player-foot"><a id="player-page" class="player-page link-arrow" href="./"></a></div>
  </div>
</dialog>`;

  const videoSection = (root: string, pack: PagePack) => {
    const video = packVideos[pack.name];
    if (!video) return "";
    return `<section class="band band-tight" aria-labelledby="video-h"><div class="wrap"><h2 id="video-h">Watch it work</h2>${clipBox(`<video class="clip" src="${videoPath(root, video.file)}" poster="${videoPath(root, video.poster)}" width="1280" height="720" muted loop playsinline controls preload="none" aria-label="${esc(pack.title)} explainer, a silent loop" aria-describedby="pack-summary${packFlows[pack.name] ? " flow-steps" : ""}"></video>`, `${pack.title} video`, "pack", `${Math.round(video.seconds)} s`)}</div></section>`;
  };

  const packChoice = (root: string, pack: PagePack, feature = false) => {
    const role = roleOf(pack);
    const id = `pick-${pack.name}`;
    const name = `${icon(root, pack.name, "mini")}<span class="pack-name">${esc(pack.title)}</span>`;
    const head = pack.always
      ? `<div class="pack-main">${name}</div>`
      : `<input class="sr" type="checkbox" name="pack" id="${id}" value="${esc(pack.name)}"><label class="pack-main" for="${id}">${name}<span class="check" aria-hidden="true"></span></label>`;
    return `<div class="${feature ? "pack-feature" : "pack-face"}">
      ${feature ? "" : stage(root, role.art, role.tone, pack.always)}${watchButton(root, pack)}
      ${head}
      <p class="pack-line">${esc(role.line)}</p>
      <p class="pack-meta">${packTags(pack)}<a class="more" href="${esc(pack.name)}/" aria-label="${esc(pack.title)} details">Details${uiIcons.arrow}</a></p>
    </div>`;
  };

  const packs = () => {
    const root = "../";
    const cards = data.packs.filter((pack) => {
      const group = groupOf(pack.name);
      return !group || group.parts[0] === pack.name;
    });
    const card = (pack: PagePack) => {
      const group = groupOf(pack.name);
      const features = group ? data.packs.filter((other) => other !== pack && groupOf(other.name) === group) : [];
      const options = features.length ? `<details class="sub sub-more pack-options">
        <summary>Explore ${esc(pack.title)} features</summary>
        <p class="pack-hint">Select any features you want to add to your existing setup.</p>
        ${features.map((part) => packChoice(root, part, true)).join("")}
      </details>` : "";
      return `<li class="pack-card" data-scope="${needsHub(pack) ? "hub" : "local"}" data-preset="${pack.always || onByDefault(pack) ? "default" : "extra"}">
        ${packChoice(root, pack)}${options}
      </li>`;
    };
    const grid = (items: PagePack[], title?: string) => items.length ? `<div class="pack-group">${title ? `<h2 class="group-head">${title}</h2>` : ""}<ul class="pack-grid">${items.map(card).join("")}</ul></div>` : "";
    const team = cards.filter((pack) => data.teamPacks.includes(pack.name));
    const total = cards.length;
    const hubCount = cards.filter(needsHub).length;
    const localCount = total - hubCount;
    const defaultCount = cards.filter((pack) => pack.always || onByDefault(pack)).length;
    const body = `<section class="hero hero-small packs-hero"><div class="wrap hero-in">
  <div class="hero-text">
    <h1>Choose packs for your <mark>Hedge</mark>.</h1>
    <p class="lead">Base comes with every Hedge. Choose what to add and copy one prompt for your agent.</p>
    <p class="cta packs-hero-start"><a class="link-arrow" href="${root}start/"${tracked("get_started_clicked", "packs")}>No Hedge yet? Get started${uiIcons.arrow}</a></p>
    <p class="cta packs-hero-extend"><a class="btn btn-line" href="${root}extend/">Add or build a pack${uiIcons.arrow}</a><span class="muted">From another repository, or your own</span></p>
  </div>
  ${stage(root, scenes.packs, "yellow", true)}
</div></section>
<section class="band band-tight"><div class="wrap">
  <div class="filter-bar" id="pack-filters" role="group" aria-label="Filter packs">
    <button type="button" class="filter-btn" data-filter="all" aria-pressed="true">All <span class="filter-count">${total}</span></button>
    <button type="button" class="filter-btn" data-filter="local" aria-pressed="false">Mac &amp; Linux <span class="filter-count">${localCount}</span></button>
    <button type="button" class="filter-btn" data-filter="hub" aria-pressed="false">Linux hub <span class="filter-count">${hubCount}</span></button>
    <button type="button" class="filter-btn" data-filter="default" aria-pressed="false">On by default <span class="filter-count">${defaultCount}</span></button>
    <span class="sr" role="status" id="pack-filter-status"></span>
  </div>
  <form id="picker" class="picker" autocomplete="off">
    <div class="pack-groups">${grid(cards.filter((pack) => !team.includes(pack)))}${grid(team, "Your team's packs")}</div>
    <aside class="tray" aria-label="Install prompt">
      <div class="tray-empty" id="install-empty">${image(root, scenes.empty, true)}<p><b>Select a pack.</b> The install prompt appears here.</p><a class="link-arrow tray-start" href="${root}start/"${tracked("get_started_clicked", "packs-tray")}>No Hedge yet? Get started${uiIcons.arrow}</a></div>
      <div id="install-full" hidden>
        <div class="tray-bar"><p class="tray-count" id="install-count"></p><button type="button" class="tray-clear" id="install-clear">Clear</button></div>
        <ul class="tray-chips" id="install-chips" aria-label="Selected packs and features"></ul>
        ${promptCard("install", "Install prompt", "", undefined, true, true)}
      </div>
    </aside>
    <a class="btn btn-yellow jump" id="install-jump" href="#install" hidden></a>
  </form>
</div></section>
<section class="band band-ink finale" aria-labelledby="packs-extend-h"><div class="wrap">
  <div class="stage tone-mint finale-stage">${image(root, scenes.packsFinale)}</div>
  <h2 id="packs-extend-h">Need a pack that is not here?</h2>
  <p class="lead">Add a pack from another repository, or build your own. Hedge checks every outside pack before it loads anything from it.</p>
  <p class="cta"><a class="btn btn-yellow big" href="${root}extend/">Add or build a pack</a></p>
</div></section>
${player}`;
    return frame({
      root,
      current: "packs",
      title: "Hedge packs: extend your Hedge",
      description: "Every Hedge pack on one page. Select the packs you want, and copy one prompt that adds them to the Hedge you already run.",
      body,
      data: promptData(data),
    });
  };

  const workflowItem = (workflow: PagePack["workflows"][number], splitSection = false) => {
    const needs = workflow.needs.map((need) => `<span class="tag">Needs ${esc(data.needLabels[need] ?? need)}</span>`).join("");
    const [lead, rest] = splitSummary(workflow.sentence);
    const more = rest ? `<details class="sub sub-more"><summary>More details</summary><p>${fmt(rest)}</p></details>` : "";
    const risk = workflow.risk ? `<details class="sub"><summary>Read before you turn it on</summary><p>${fmt(workflow.risk)}</p></details>` : "";
    const badge = splitSection && workflow.default ? "" : `<span class="tag ${workflow.default ? "on" : ""}">${workflow.default ? "On with the pack" : "Off until you turn it on"}</span>`;
    return `<li class="wf${workflow.default ? "" : " wf-opt"}"><div class="wf-head"><h3>${esc(workflow.name)}</h3>${badge}${needs}</div><p>${fmt(lead)}</p>${more}${risk}</li>`;
  };

  const workflowsSection = (pack: PagePack) => {
    if (!pack.workflows.length) return "";
    const included = pack.workflows.filter((workflow) => workflow.default);
    const optional = pack.workflows.filter((workflow) => !workflow.default);
    const addJump = pack.name === "base" ? "" : `<a class="link-arrow wf-jump" href="#add">Add to your Hedge${uiIcons.arrow}</a>`;
    if (!included.length || !optional.length) {
      return `<section class="band band-tight" aria-labelledby="wf-h"><div class="wrap"><div class="section-row"><h2 id="wf-h">Workflows</h2>${addJump}</div><ul class="wfs">${pack.workflows.map((workflow) => workflowItem(workflow, false)).join("")}</ul></div></section>`;
    }
    return `<section class="band band-tight" aria-labelledby="wf-h"><div class="wrap"><div class="section-row"><h2 id="wf-h">Workflows</h2>${addJump}</div>
  <p class="wf-group-label">Included with the pack</p>
  <ul class="wfs">${included.map((workflow) => workflowItem(workflow, true)).join("")}</ul>
  <details class="wf-opt-box"><summary><span class="wf-opt-title">Optional workflows (${optional.length})</span><span class="wf-opt-note">Off until you turn them on</span></summary><ul class="wfs">${optional.map((workflow) => workflowItem(workflow, false)).join("")}</ul></details>
</div></section>`;
  };

  const listedOr = (items: string[]) => (items.length < 2 ? items.join("") : `${items.slice(0, -1).join(", ")} or ${items.at(-1)}`);

  const needNote = ({ need }: PageSetting) => {
    if (need.when === "on-add") return "Required when you add the pack";
    if (need.when === "by-setup") return "Set automatically during setup";
    if (need.when === "with-pack") return `Required while the ${listedOr(need.packs ?? [])} pack is on`;
    if (need.when === "with-workflow") return `Required when you turn on ${listedOr(need.workflows ?? [])}`;
    if (need.when === "to-turn-on") return `${listedOr(need.workflows ?? [])} stays off until it is set`;
    return "";
  };

  const defaultNote = (setting: PageSetting) =>
    setting.fromContext ? "Default: from your context repo" : setting.default === undefined || setting.default === "" ? (setting.need.when === "optional" ? "Optional" : "") : `Default: <code>${esc(setting.default)}</code>`;

  const settingItem = (setting: PageSetting) =>
    `<li><code>${esc(setting.key)}</code><span>${fmt(setting.question)}</span>${[defaultNote(setting), esc(needNote(setting))].filter(Boolean).map((note) => `<span class="muted">${note}</span>`).join("")}</li>`;

  const settingCount = (count: number) => (count === 1 ? "1 setting" : `${count} settings`);

  const distinct = (settings: PageSetting[], key: (setting: PageSetting) => string[] | undefined) => new Set(settings.map((setting) => (key(setting) ?? []).join("|"))).size;

  const needGroups = (pack: PagePack): Array<[number, string]> => {
    const of = (when: SettingWhen) => pack.settings.filter((setting) => setting.need.when === when);
    const withPack = of("with-pack");
    const withWorkflow = of("with-workflow");
    const toTurnOn = of("to-turn-on");
    const packs = [...new Set(withPack.flatMap((setting) => setting.need.packs ?? []))];
    const several = (settings: PageSetting[]) => distinct(settings, (setting) => setting.need.workflows) > 1;
    const optional = toTurnOn.every((setting) => setting.need.optionalWorkflows);
    const turnOn = several(toTurnOn) ? `${optional ? "optional " : ""}workflows` : optional ? "an optional workflow" : "a workflow";
    const groups: Array<[number, string]> = [
      [of("on-add").length, "required when you add the pack"],
      [of("by-setup").length, "set automatically during setup"],
      [withPack.length, distinct(withPack, (setting) => setting.need.packs) > 1 ? "required while another pack is on" : `required while the ${listedOr(packs)} pack is on`],
      [withWorkflow.length, several(withWorkflow) ? "required across optional workflows" : "required by an optional workflow"],
      [toTurnOn.length, `needed to turn on ${turnOn}`],
      [of("optional").length, "optional"],
    ];
    return groups.filter(([count]) => count > 0);
  };

  const settingsSummary = (pack: PagePack) => {
    const groups = needGroups(pack);
    if (groups.length === 1) {
      const [[count, phrase]] = groups as [[number, string]];
      return phrase === "optional" ? `${count} optional ${count === 1 ? "setting" : "settings"}` : `${settingCount(count)} ${phrase}`;
    }
    return `${settingCount(pack.settings.length)}: ${groups.map(([count, phrase]) => `${count} ${phrase}`).join(", ")}`;
  };

  const addStep = (pack: PagePack) => {
    const required = pack.settings.filter((setting) => setting.need.when === "on-add").length;
    if (pack.setupNote) return `Your agent sets up ${esc(pack.title)} with you and syncs it to every machine.`;
    if (required) return `Your agent asks for ${settingCount(required)} and syncs ${esc(pack.title)} to every machine.`;
    return `Every machine in your Hedge gets ${esc(pack.title)}.`;
  };

  const slackEmojiBand = (root: string) => {
    const href = `${root}assets/emoji/hedge.png`;
    const steps = [
      "Download <code>hedge.png</code>.",
      "In Slack desktop, click the emoji icon in any message box and choose <strong>Add Emoji</strong>. You can also open your workspace name, then <strong>Tools &amp; settings</strong>, <strong>Customize workspace</strong>, <strong>Emoji</strong>, and <strong>Add Custom Emoji</strong>. If you do not see the option, ask a workspace owner or admin to upload it.",
      "Choose <strong>Upload Image</strong>, select <code>hedge.png</code>, name it <code>hedge</code>, and click <strong>Save</strong>.",
      "Run <code>hedge set slack.emoji=hedge</code> on your hub (or on a lone Mac with no hub). Skip this if your team pack already sets it, or use any other emoji name you prefer.",
    ];
    return `<section class="band band-tight" id="emoji" aria-labelledby="emoji-h"><div class="wrap">
  <header class="band-head"><p class="eyebrow">Workspace emoji · once per workspace</p><h2 id="emoji-h">Add the <code>:hedge:</code> emoji to Slack</h2><p class="lead">Slack does not let a standard app upload custom emoji on its own. One person adds it once for the whole workspace. The default trigger emoji is <code>:t3code:</code>, so skip the upload if your workspace already has <code>:hedge:</code> and run step 4.</p></header>
  <div class="emoji-grid">
    <div class="fact emoji-card">
      <div class="emoji-card-head">
        <img class="emoji-preview" src="${href}" width="64" height="64" alt="Hedge Slack emoji" loading="lazy" decoding="async">
        <div class="emoji-meta">
          <p class="emoji-name"><code>:hedge:</code></p>
          <p>128 × 128 PNG, transparent corners</p>
        </div>
      </div>
      <a class="btn btn-yellow" href="${href}" download="hedge.png">Download hedge.png</a>
    </div>
    <aside class="add-aside" aria-labelledby="emoji-steps-h">
      <p class="eyebrow" id="emoji-steps-h">Upload to Slack</p>
      <ol class="emoji-steps">${steps.map((step) => `<li><span>${step}</span></li>`).join("")}</ol>
    </aside>
  </div>
</div></section>`;
  };

  const packPage = (pack: PagePack) => {
    const root = "../../";
    const role = roleOf(pack);
    const flow = packFlows[pack.name];
    const prompt = installPrompt(data, [pack.name]);
    const group = groupOf(pack.name);
    const parent = group && group.parts[0] !== pack.name ? group.name : undefined;
    const index = data.packs.indexOf(pack);
    const prev = data.packs[(index - 1 + data.packs.length) % data.packs.length]!;
    const next = data.packs[(index + 1) % data.packs.length]!;
    const step3 = addStep(pack);
    const pager = `<section class="band band-pager" aria-label="Browse more packs"><div class="wrap"><nav class="pack-pager" aria-label="Packs and features"><a class="pager-link pager-prev" href="../${esc(prev.name)}/"><span class="eyebrow">Previous</span><strong>${uiIcons.arrow}<span>${esc(prev.title)}</span></strong></a><a class="pager-all" href="../">All packs</a><a class="pager-link pager-next" href="../${esc(next.name)}/"><span class="eyebrow">Next</span><strong><span>${esc(next.title)}</span>${uiIcons.arrow}</strong></a></nav></div></section>`;
    const add = pack.name === "base"
      ? `<section class="band band-tight" id="add"><div class="wrap"><p class="note">Every Hedge has this pack. You add nothing.</p></div></section>`
      : `<section class="band band-pick band-tight" id="add" aria-labelledby="add-h"><div class="wrap">
  <header class="band-head"><h2 id="add-h">Add ${esc(pack.title)} to your Hedge</h2><p class="lead">Paste this prompt into a T3 Code thread on your Mac or on a machine that runs Hedge. Your agent finds your hub when you have one.</p></header>
  <div class="add-grid">
    <div>
      ${promptCard("install", "Your install prompt", prompt, undefined, true)}
      ${pack.always ? "" : `<p class="after"><a class="link-arrow" href="../" data-select="${esc(pack.name)}">Add more packs in one prompt${uiIcons.arrow}</a></p>`}
    </div>
    <aside class="add-aside" aria-label="What happens next">
      <p class="eyebrow">What happens next</p>
      <ol class="add-steps">
        <li>Paste the prompt into a T3 Code thread.</li>
        <li>Your agent updates your private profile repo.</li>
        <li>${step3}</li>
      </ol>
    </aside>
  </div>
</div></section>`;
    const body = `<section class="hero hero-small"><div class="wrap hero-in">
  <div class="hero-text">
    <a class="back" href="../">${uiIcons.arrow}All packs</a>
    ${parent ? `<p class="eyebrow">Part of ${esc(parent)}</p>` : ""}
    <h1 class="pack-title">${icon(root, pack.name, "big")}<span>${esc(pack.title)}</span></h1>
    <p class="lead" id="pack-summary">${esc(pack.summary)}</p>
    <p class="tags">${packTags(pack, true)}</p>
    ${pack.name === "base" ? "" : `<p class="cta"><a class="btn btn-yellow big" href="#add">Add to your Hedge</a>${pack.name === "slack" ? `<a class="btn btn-line big" href="${root}slack/">Pair your hub</a>` : ""}</p>`}
  </div>
  ${stage(root, role.art, role.tone, true)}
</div></section>
${videoSection(root, pack)}
${flow ? `<section class="band band-tight" aria-labelledby="flow-h"><div class="wrap"><h2 id="flow-h">How it works</h2><ol class="flow" id="flow-steps">${flow.map((step) => `<li><span class="flow-step">${esc(step)}</span></li>`).join("")}</ol></div></section>` : ""}
${workflowsSection(pack)}
<section class="band band-tight" aria-label="Cost and risk"><div class="wrap facts">
  ${pack.cost ? `<div class="fact"><p class="eyebrow">What it costs</p><p>${fmt(pack.cost)}</p></div>` : ""}
  ${pack.risk ? `<div class="fact warn"><p class="eyebrow">Know before you turn it on</p><p>${fmt(pack.risk)}</p></div>` : ""}
  ${pack.settings.length ? `<details class="fact settings"><summary><span class="eyebrow">Settings</span><span>${esc(settingsSummary(pack))}</span></summary><ul>${pack.settings.map(settingItem).join("")}</ul></details>` : ""}
</div></section>
${pack.name === "slack" ? slackEmojiBand(root) : ""}
${add}
${pager}`;
    return frame({ root, current: "packs", title: parent ? `${pack.title} in the Hedge ${parent} pack` : `${pack.title}: a Hedge pack`, description: pack.summary, body });
  };

  const extend = () => {
    const root = "../";
    const extendUrl = `${pagesUrl(data.engineRepo)}extend/`;
    const field = (name: string, label: string, hint: string, attrs: string) => `<div class="field">
        <label for="source-${name}">${label}</label>
        <input id="source-${name}" name="${name}" type="text" ${attrs} autocomplete="off" autocapitalize="off" spellcheck="false" aria-describedby="source-${name}-hint source-${name}-error">
        <p class="field-hint" id="source-${name}-hint">${hint}</p>
        <p class="field-error" id="source-${name}-error" hidden></p>
      </div>`;
    const gate = [
      ["Fetch without running code", "`hedge source inspect` fetches one commit into a quarantined bare repository. Without `--ref`, it takes the newest commit on the remote's default branch. No hook, filter, or script runs, and nothing loads."],
      ["Build the capability card", "Hedge reads every file, `pack.json` too, as data and without a model. It labels the source `content-only` or `executable`, and refuses `pack.ts`, symlinks, submodules, unknown fields, targets, and config keys, and files over the size limits."],
      ["Audit it with AI", "A Claude run with no tools reads every file as untrusted data, and answers `safe`, `caution`, or `block`. The audit needs a Claude model for now: Hedge has no confined Codex runner yet, so a Codex audit ends `incomplete`. A static refusal is `refused`."],
      ["Ask you on a question card", "You approve one exact commit on a T3 question card, also in mode `full`. Hedge records that commit in the approvals ledger, `approved-sources.jsonl`. The approval turns nothing on."],
      ["Turn it on", "Your agent asks you again first, because turning it on runs the source's setup. Then it runs `hedge packs --add <pack>`, or you link skills through `overrides.skills` and it runs `hedge apply`. `hedge source update` moves to a new commit. After `hedge source remove`, each machine removes what the source set up on its next `hedge apply` after it receives the removal."],
    ];
    const contract = [
      ["Pack repository", "`packs/<name>/pack.json` with `\"schema\": 1`, beside its skills, guides, and files. A person turns it on with `hedge packs --add <name>`."],
      ["Skills-only repository", "`skills/<name>/SKILL.md` or `skills/<group>/<name>/SKILL.md`, and no `packs/` folder. A profile links its skills through `overrides.skills`."],
      ["Content-only or executable", "A source is `content-only` when each `pack.json` uses only content fields, such as instructions, guides, skills, workflows, and settings, and every file has no executable bit and is `.md`, `.markdown`, `.txt`, an image (`.png`, `.gif`, `.webp`, `.jpg`, `.jpeg`), `LICENSE`, `NOTICE`, `COPYING`, `.gitignore`, `.gitattributes`, or `packs/<name>/pack.json`. Any other field, such as `files`, `config`, `jobs`, `steps`, or `checks`, any other file (such as a script or another `.json` file), or an executable bit makes it `executable`. A `commands/` folder of only Markdown stays `content-only`."],
      ["Where files may go", "Only under `.config/hedge/packs/<name>/`, `.local/share/hedge/packs/<name>/`, `.config/hedge/hooks/<Event>/`, and `.config/hedge/mcp-gateway/upstreams/`."],
      ["Provider config", "Only `mcpServers.<name>` for Claude, `mcp_servers.<name>` for Codex, and `providerInstances.<id>` for T3. Hedge refuses every other key."],
      ["Check it before you push", "`hedge source validate <dir>` runs the same static checks as `hedge source inspect`, and prints each problem it finds."],
    ];
    const docs = [
      ["The pack guide", engineFile(data.engineRepo, "docs/packs.md")],
      ["The pack.json schema", engineFile(data.engineRepo, "docs/pack.schema.json")],
      ["The starter pack", engineFolder(data.engineRepo, "examples/starter-pack")],
      ["Why Hedge checks packs (ADR 0002)", engineFile(data.engineRepo, "docs/adr/0002-custom-packs-and-source-gate.md")],
    ];
    const body = `<section class="hero hero-small extend-hero"><div class="wrap hero-in">
  <div class="hero-text">
    <h1>Add or build a <mark>pack</mark>.</h1>
    <p class="lead">A pack source is a GitHub repository with packs, each a <code>pack.json</code>, or a skills-only repo with <code>SKILL.md</code> files. Hedge checks each one before it loads anything from it.</p>
    <p class="cta"><a class="btn btn-yellow" href="#add">Add a custom pack</a><a class="btn btn-line" href="#build">Build a pack</a></p>
  </div>
  ${stage(root, scenes.extend, "sky", true)}
</div></section>
<section class="band band-pick band-tight" id="add" aria-labelledby="add-h"><div class="wrap">
  <header class="band-head"><h2 id="add-h">Add a custom pack</h2><p class="lead">Name the repository, and pin a commit when you have one. Paste the prompt into a T3 Code thread on a machine that runs Hedge.</p></header>
  <div class="add-grid">
    <div class="source-main">
      <form id="source-form" class="source-form" autocomplete="off" novalidate data-share="${esc(extendUrl)}">
        ${field("repo", "Repository", "owner/repo on GitHub", 'placeholder="acme/hedge-packs"')}
        ${field("ref", 'Commit SHA <span class="optional">optional</span>', "The full 40 or 64 character SHA. Leave it empty, and Hedge takes the newest commit on the default branch.", 'placeholder="0123abcd…"')}
        <p class="source-note" id="source-note" role="alert" hidden></p>
      </form>
      <div class="prompt" id="source" data-empty="true">
        <div class="prompt-head"><span class="prompt-dots" aria-hidden="true"><i></i><i></i><i></i></span><h3 id="source-title">Add pack prompt</h3></div>
        <div class="prompt-body"><pre id="source-text" tabindex="0" aria-labelledby="source-title">${esc(addPackTemplate)}</pre></div>
        <div class="prompt-foot"><button type="button" class="btn btn-yellow" data-copy="source-text" disabled>Copy prompt</button><a class="btn btn-ghost" id="source-t3" target="_blank" rel="noopener" aria-disabled="true">Open in T3 Code${uiIcons.arrow}</a><span class="sr" role="status" id="source-status"></span></div>
      </div>
    </div>
    <aside class="add-aside share-aside" aria-labelledby="share-h">
      <p class="eyebrow" id="share-h">For pack authors</p>
      <p>Link your README here. The link fills in this form, and nothing more: Hedge's source gate does every check.</p>
      <div class="share-line"><pre id="share-text" tabindex="0" data-empty="true">${esc(`${extendUrl}?repo=<owner/repo>&ref=<sha>`)}</pre><button type="button" class="btn small" data-copy="share-text" disabled>Copy link</button></div>
      <div class="share-line"><pre id="readme-text" tabindex="0" data-empty="true">${esc(`[Add <owner/repo> to Hedge](${extendUrl}?repo=<owner/repo>&ref=<sha>)`)}</pre><button type="button" class="btn small" data-copy="readme-text" disabled>Copy Markdown</button></div>
      <span class="sr" role="status" aria-live="polite" id="share-status"></span>
      <span class="sr" role="status" aria-live="polite" id="readme-status"></span>
    </aside>
  </div>
</div></section>
<section class="band band-tight band-gate" id="gate" aria-labelledby="gate-h"><div class="wrap">
  <div class="gate-head">
    <header class="band-head"><p class="eyebrow">The source gate</p><h2 id="gate-h">How Hedge checks a pack</h2><p class="lead">Every pack source from outside your Hedge passes five steps before anything from it loads. Hedge refuses by default, and a check that cannot finish stops the source.</p></header>
    ${stage(root, scenes.gate, "lilac")}
  </div>
  <ol class="gate-steps">${gate.map(([title, text]) => `<li><h3>${esc(title!)}</h3><p>${fmt(text!)}</p></li>`).join("")}</ol>
  <p class="note gate-note">${fmt("Hedge never lets anyone approve a `refused` or `incomplete` source. A `block` gets no approval card in a thread. The share link above is a convenience, and the gate is the check.")}</p>
</div></section>
<section class="band band-tight" id="build" aria-labelledby="build-h"><div class="wrap">
  <header class="band-head"><p class="eyebrow">For pack authors</p><h2 id="build-h">Build a pack</h2><p class="lead">A pack is a declarative <code>pack.json</code>. Hedge reads it as data when it checks a source, and runs nothing from it. Only when a person turns the pack on does <code>hedge apply</code> set up its files, hooks, and jobs. Use the same contract for a pack repository and a skills-only repository.</p></header>
  <ul class="contract">${contract.map(([title, text]) => `<li class="fact"><h3>${esc(title!)}</h3><p>${fmt(text!)}</p></li>`).join("")}</ul>
  <div class="add-grid build-grid">
    ${promptCard("author", "Build a pack prompt", buildPackPrompt(data.engineRepo), undefined, true)}
    <aside class="add-aside" aria-labelledby="docs-h">
      <p class="eyebrow" id="docs-h">Read the contract</p>
      <ul class="doc-links">${docs.map(([label, href]) => `<li><a class="link-arrow" href="${esc(href!)}">${esc(label!)}${uiIcons.arrow}</a></li>`).join("")}</ul>
    </aside>
  </div>
</div></section>
<section class="band band-ink finale" aria-labelledby="extend-packs-h"><div class="wrap">
  <div class="stage tone-mint finale-stage">${image(root, scenes.packsFinale)}</div>
  <h2 id="extend-packs-h">Start with a ready-made pack.</h2>
  <p class="lead">${data.teamPacks.length ? "Every pack on the Packs page comes with the engine or your team's own pack source, so it skips the source gate." : "Every pack on the Packs page comes with the engine, so it skips the source gate."}</p>
  <p class="cta"><a class="btn btn-yellow big" href="${root}packs/">Browse the packs</a></p>
</div></section>`;
    return frame({
      root,
      current: "extend",
      title: "Extend Hedge: add or build a pack",
      description: "Add a pack from another repository with one safe prompt, or build your own pack.json pack. Hedge checks every outside pack source before it loads anything from it.",
      body,
    });
  };

  const slackPage = () => {
    const root = "../";
    const role = packCast.slack!;
    const marks = [
      ["Start a thread", "Mention `@Hedge` in a message, or react to a message with your trigger emoji. Your hub starts a T3 Code thread on that message. Mention `@Hedge` again in that Slack thread, and your hub sends your message to the same T3 Code thread while it still tracks it: for 31 days after its last message from Slack, and while the T3 Code thread exists. After that, a mention starts a new thread."],
      ["Choose an open thread", "To send a message and its thread to a T3 Code thread that is already open, choose Send to Hedge thread in the message's More actions menu. Set `slack.shortcuts` to your router's address to turn on this shortcut. Then the router's operator can read the titles of your open threads, and can send instructions to any open thread, including one that runs with full access."],
      ["Forward a message", "With `slack.shortcuts` on, forward a message to Hedge in a direct message and choose an open thread. To also get a Start new thread button, set `slack.forwardStarts` to the same router address. This lets the router start new T3 Code threads. Hedge starts the thread with your note and the original conversation, without a Slack confirmation. To request a Slack reply, ask later in the new T3 Code thread."],
      ["Save a thread", "With the context library of the Memory pack on, react with your capture emoji, `:brain:` by default. Your hub saves the Slack thread to the library."],
      ["Private by default", "React with your trigger emoji to start work silently. Ask in T3 Code if you want a Slack reply. When you mention `@Hedge`, the bot reacts with `:eyes:` and by default only you see its replies."],
      ["Visible replies when you want them", "When the router allows visible replies, and once your hub is paired, open the Home tab of the Hedge app in Slack and turn on visible replies. Then your agent can reply in the thread for everyone to see. For mentions, set `slack.verbosity` to `updates` for reactions and short replies at milestones, or to `live` for one status message that stays up to date."],
    ];
    const steps = ["On your hub, run `hedge slack-trigger pair`.", "Open the link it shows, and sign in to Slack as yourself. The link lasts 10 minutes.", "The page shows a pairing code. Copy it and paste it into the terminal.", "Run `hedge slack-trigger check` to check the pairing."];
    const body = `<section class="hero hero-small slack-hero"><div class="wrap hero-in">
  <div class="hero-text">
    <h1>Hedge in <mark>Slack</mark>.</h1>
    <p class="lead">The shared <code>@Hedge</code> Slack app passes your own mentions and reactions to your own Hedge hub. Your hub starts a T3 Code thread, or saves the Slack thread to your context library.</p>
    <p class="cta"><a class="btn btn-yellow" href="#pair-hub">I use Hedge</a><a class="btn btn-line" href="#what">What is Hedge?</a></p>
  </div>
  ${stage(root, role.art, role.tone, true)}
</div></section>
<section class="band band-tight" id="marks" aria-labelledby="marks-h"><div class="wrap">
  <header class="band-head"><h2 id="marks-h">What the Hedge app does</h2><p class="lead">Only your own marks count. A mention or reaction by anyone else starts nothing on your hub.</p></header>
  <ul class="contract contract-pairs">${marks.map(([title, text]) => `<li class="fact"><h3>${esc(title!)}</h3><p>${fmt(text!)}</p></li>`).join("")}</ul>
</div></section>
${slackEmojiBand(root)}
<section class="band band-pick band-tight" id="pair-hub" aria-labelledby="pair-h"><div class="wrap">
  <header class="band-head"><p class="eyebrow">I use Hedge</p><h2 id="pair-h">Pair your hub</h2><p class="lead">Open the prompt in T3 Code, or paste it into a thread on a machine that runs Hedge. Your agent pairs your hub and asks you for the pairing code from Slack on a secret card. Your hub needs the Slack pack and its router settings first: <a href="${root}packs/slack/"${tracked("slack_pack_clicked", "slack")}>set up the Slack pack</a>.</p></header>
  <div class="add-grid">
    ${promptCard("pair", "Pair prompt", slackPairPrompt, undefined, false, false, tracked("slack_pair_opened", "slack"))}
    <aside class="add-aside" aria-labelledby="pair-steps-h">
      <p class="eyebrow" id="pair-steps-h">Without T3 Code</p>
      <ol class="pair-steps">${steps.map((step) => `<li>${fmt(step)}</li>`).join("")}</ol>
    </aside>
  </div>
</div></section>
<section class="band band-ink finale" id="what" aria-labelledby="what-h"><div class="wrap">
  <div class="stage tone-mint finale-stage">${image(root, packCast.memory!.art)}</div>
  <h2 id="what-h">What is Hedge?</h2>
  <p class="lead">${esc(tagline)} Hedge sets up your agents, your machines, and an always-on hub with one prompt.</p>
  <p class="cta"><a class="btn btn-yellow big" href="${root}"${tracked("install_clicked", "slack")}>Install Hedge</a></p>
</div></section>`;
    return frame({ root, title: "Hedge in Slack: pair your hub with the Hedge app", description: "Mention @Hedge or react to a message in Slack, and your own Hedge hub starts a T3 Code thread, or saves the Slack thread to your context library. Pair your hub with one prompt.", body });
  };

  const hog = (root: string, file: string, className: string) => {
    const size = sizes[file];
    if (!size) throw new Error(`the changelog art ${file} was not loaded`);
    return `<img class="${className}" src="${root}assets/art/${file}" width="${size.width}" height="${size.height}" alt=""${size.width / size.height > 1.25 ? ' data-wide="true"' : ""} loading="lazy" decoding="async">`;
  };

  const prLink = (pr: number) => `<a class="cl-chip" href="${repoUrl}/pull/${pr}">#${pr}</a>`;

  const resolvedLink = (entry: ChangelogEntry, highlight: ChangelogHighlight, routePaths: ReadonlySet<string>) => (link: ChangelogRoute) =>
    resolveChangelogLink(link, routePaths) ??
    (() => {
      throw new Error(`changelog/${entry.date}.json: the link of ${highlight.slug} leads to no page of the site: ${link.to}`);
    })();

  const highlightCard = (root: string, routePaths: ReadonlySet<string>, entry: ChangelogEntry, highlight: ChangelogHighlight, index: number) => {
    const id = cardId(entry.date, highlight.slug);
    const resolve = resolvedLink(entry, highlight, routePaths);
    const cta = highlight.link ? `<a class="link-arrow" href="${root}${resolve(highlight.link)}">${esc(highlight.link.label)}${uiIcons.arrow}</a>` : "";
    const command = highlight.command ? `<code class="cl-cmd">${esc(highlight.command)}</code>` : "";
    const bullets = highlight.bullets ? `<ul class="cl-bullets">${highlight.bullets.map((bullet) => `<li>${fmtEmphasis(bullet)}</li>`).join("")}</ul>` : "";
    const scene = highlight.scene ? `<div class="cl-scene">${renderChangelogScene(highlight.scene, `cl-sc-${id}`, (link) => `${root}${resolve(link)}`)}</div>` : "";
    return `<section class="cl-card${scene ? " cl-card-scene" : ""}" id="${id}" aria-labelledby="cl-h-${id}">
    <div class="cl-head"><p class="cl-eyebrow"><span class="cl-pill"><b>${index + 1}</b>${esc(highlight.tag)}</span><a class="cl-anchor" href="#${id}" aria-label="Link to ${esc(highlight.title)}">#</a></p><h3 id="cl-h-${id}">${esc(highlight.title)}</h3></div>
    <div class="cl-art">${hog(root, highlight.hog, "cl-hog")}</div>
    <div class="cl-body"><p class="cl-summary">${fmtEmphasis(highlight.summary)}</p>${bullets}${command || cta ? `<div class="cl-foot">${command}${cta}</div>` : ""}<details class="cl-prs"><summary>${highlight.prs.length === 1 ? "1 PR" : `${highlight.prs.length} PRs`}</summary><p>${highlight.prs.map(prLink).join("")}</p></details></div>${scene}
  </section>`;
  };

  const release = (root: string, routePaths: ReadonlySet<string>, entry: ChangelogEntry) => {
    const count = entry.highlights.length;
    const jumps = entry.highlights.map((highlight, index) => `<li><a href="#${cardId(entry.date, highlight.slug)}"><span class="cl-num">${index + 1}</span><span>${esc(highlight.title)}</span></a></li>`).join("");
    const fixes = entry.fixes?.length
      ? `<section class="cl-fixes" id="cl-fixes-${entry.date}" aria-labelledby="cl-fixes-h-${entry.date}"><h3 id="cl-fixes-h-${entry.date}">Notable fixes</h3><ul>${entry.fixes.map((fix) => `<li><span>${fmtEmphasis(fix.text)}</span><span class="cl-chips">${fix.prs.map(prLink).join("")}</span></li>`).join("")}</ul></section>`
      : "";
    return `<article class="cl-release" id="${entry.date}" aria-labelledby="cl-title-${entry.date}">
  <header class="cl-cover">
    <div class="cl-cover-text"><p class="cl-pill cl-release-pill">${entry.version ? `<b class="cl-version">${esc(entry.version)}</b>` : ""}<time datetime="${entry.date}">${entry.date}</time><span aria-hidden="true">·</span><span>${formatChangelogDate(entry.date)}</span><span aria-hidden="true">·</span><span>${count === 1 ? "1 highlight" : `${count} highlights`}</span></p><h2 id="cl-title-${entry.date}">${esc(entry.title)}</h2><p class="cl-lead">${fmtEmphasis(entry.summary)}</p>${hog(root, entry.hog, "cl-cover-hog")}</div>
    <nav class="cl-jump" aria-label="Highlights of ${formatChangelogDate(entry.date)}"><ol>${jumps}</ol></nav>
  </header>
  ${entry.highlights.map((highlight, index) => highlightCard(root, routePaths, entry, highlight, index)).join("\n  ")}
  ${fixes}
</article>`;
  };

  const changelogPage = (routePaths: ReadonlySet<string>) => {
    const root = "../";
    const newestFirst = changelog.toSorted((left, right) => right.date.localeCompare(left.date));
    const releases = changelog.length > 1 ? `<nav class="cl-releases" aria-label="Releases">${newestFirst.map((entry) => `<a href="#${entry.date}">${formatChangelogDate(entry.date)}</a>`).join("")}</nav>` : "";
    const body = `<section class="hero hero-small cl-hero"><div class="wrap">
  <div class="hero-text">
    <h1>What's new in <mark>Hedge</mark>.</h1>
    <p class="lead">The biggest changes to Hedge, one card each. Every card links the pull requests behind it.</p>
    <p class="cta"><a class="link-arrow" href="${repoUrl}/blob/main/CHANGELOG.md">Every change in CHANGELOG.md${uiIcons.arrow}</a></p>
    ${releases}
  </div>
</div></section>
<section class="band band-tight"><div class="wrap cl-list">
${newestFirst.map((entry) => release(root, routePaths, entry)).join("\n")}
</div></section>`;
    return frame({ root, current: "changelog", title: "PostHog Hedge changelog: major updates and fixes", description: "The biggest changes to PostHog Hedge, one card each, with the pull requests behind them and the notable fixes of each release.", body, extraStyles: assets.changelogStyles });
  };

  const faqText = (root: string, text: string) => fmt(text).replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, label: string, href: string) => `<a href="${/^https?:/.test(href) ? href : `${root}${href}`}">${label}</a>`);

  const faqItem = (root: string, { id, question, answer, more = [] }: Faq) =>
    `<details class="faq" id="${id}"><summary>${esc(question)}</summary><p class="faq-short">${faqText(root, answer)}</p>${more.map((paragraph) => `<p>${faqText(root, paragraph)}</p>`).join("")}</details>`;

  const faqPage = () => {
    const root = "../";
    const role = packCast.orchestration!;
    const body = `<section class="hero hero-small"><div class="wrap hero-in">
  <div class="hero-text">
    <h1>Questions, <mark>answered</mark>.</h1>
    <p class="lead">What people ask about Hedge most. Each answer starts with the short version. Open a question for the details.</p>
  </div>
  ${stage(root, role.art, role.tone, true)}
</div></section>
<section class="band band-tight"><div class="wrap faq-list">
${faqTopics.map((topic, index) => `<section class="faq-topic" aria-labelledby="faq-topic-${index}"><h2 id="faq-topic-${index}">${esc(topic.title)}</h2>${topic.faqs.map((faq) => faqItem(root, faq)).join("")}</section>`).join("\n")}
</div></section>
<section class="band band-ink finale" aria-labelledby="faq-more-h"><div class="wrap">
  <h2 id="faq-more-h">Something else?</h2>
  <p class="lead">Ask your agent: it reads the Hedge docs on your machine. When something breaks, run <code>hedge triage</code>. Or <a href="${repoUrl}/issues">open an issue on GitHub</a>.</p>
  <p class="cta"><a class="btn btn-yellow big" href="${root}start/"${tracked("get_started_clicked", "faq")}>Get started</a></p>
</div></section>`;
    return frame({ root, current: "faq", title: "PostHog Hedge FAQ: questions, answered", description: "Short answers to what people ask about PostHog Hedge: what it is, what it costs, where it runs, and how it works day to day.", body });
  };

  const learn = lessons.length ? [{ path: "learn/index.html", html: library() }, ...lessons.map((lesson) => ({ path: `learn/${lesson.id}/index.html`, html: lessonPage(lesson) }))] : [];
  const routes = [{ path: "index.html", html: landing() }, { path: "start/index.html", html: startRoute() }, { path: "packs/index.html", html: packs() }, ...data.packs.map((pack) => ({ path: `packs/${pack.name}/index.html`, html: packPage(pack) })), { path: "extend/index.html", html: extend() }, { path: "slack/index.html", html: slackPage() }, { path: "faq/index.html", html: faqPage() }];
  if (!changelog.length) return [...routes, ...learn];
  const routePaths = new Set([...routes, ...learn].map((route) => route.path).concat("changelog/index.html"));
  const built = [...routes, { path: "changelog/index.html", html: changelogPage(routePaths) }, ...learn];
  const htmlOf = new Map(built.map((route) => [route.path, route.html]));
  for (const entry of changelog) {
    for (const highlight of entry.highlights) {
      for (const link of highlightLinks(highlight)) {
        const target = changelogLinkTarget(resolvedLink(entry, highlight, routePaths)(link));
        if (target.anchor && !htmlOf.get(target.file)?.includes(` id="${target.anchor}"`)) throw new Error(`changelog/${entry.date}.json: the link of ${highlight.slug} leads to no #${target.anchor} on ${target.file}`);
      }
    }
  }
  return built;
}
