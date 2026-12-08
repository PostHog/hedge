import { esc } from "./prompt.ts";
import { fmtEmphasis, type ChangelogRoute, type ChangelogScene, type ChatMessage, type SceneStatus, type SliderTrack } from "./changelog.ts";

type Scene<K extends ChangelogScene["kind"]> = Extract<ChangelogScene, { kind: K }>;
type Href = (link: ChangelogRoute) => string;

const demoNote = `<p class="cl-sc-demo">Interactive demo. It changes no real setting.</p>`;

const withMentions = (html: string) => html.replace(/(^|\s)(@[A-Za-z][\w-]*)/g, '$1<span class="cl-sc-at">$2</span>');

const pill = (status: SceneStatus) => `<span class="cl-sc-pill" data-tone="${status.tone}"><span class="cl-sc-dot" aria-hidden="true"></span>${esc(status.text)}</span>`;

const checkList = (checks?: string[]) => (checks ? `<ul class="cl-sc-checks">${checks.map((check) => `<li>${fmtEmphasis(check)}</li>`).join("")}</ul>` : "");

const showOn = (indexes: number[]) => indexes.join(" ");

const options = (name: string, labels: string[], checked: number, describedBy?: (index: number) => string) =>
  labels.map((label, index) => `<label class="cl-sc-opt"><input type="radio" name="${name}" data-opt="${index}"${index === checked ? " checked" : ""}${describedBy ? ` aria-describedby="${describedBy(index)}"` : ""}><span>${esc(label)}</span></label>`).join("");

const optionGroup = (name: string, legend: string, labels: string[], checked: number, describedBy?: (index: number) => string, legendClass = "sr") =>
  `<fieldset class="cl-sc-opts"><legend class="${legendClass}">${esc(legend)}</legend><div class="cl-sc-pills">${options(name, labels, checked, describedBy)}</div></fieldset>`;

const message = (item: ChatMessage) =>
  `<div class="cl-sc-msg"><span class="cl-sc-avatar" data-tone="${item.tone ?? "user"}" aria-hidden="true">${esc(item.avatar)}</span><div><p class="cl-sc-who">${esc(item.sender)}${item.badge ? ` <small>${esc(item.badge)}</small>` : ""}</p><p class="cl-sc-text">${withMentions(fmtEmphasis(item.text))}</p>${item.status ? `<p class="cl-sc-status">${pill(item.status)}</p>` : ""}</div></div>`;

const threadRuns = (messages: ChatMessage[]) =>
  messages.reduce<ChatMessage[][]>((runs, item) => {
    const last = runs.at(-1);
    if (last && Boolean(last[0]!.reply) === Boolean(item.reply)) last.push(item);
    else runs.push([item]);
    return runs;
  }, []);

const chat = (scene: Scene<"chat">, base: string) => {
  const toggle = scene.views.length > 1 ? optionGroup(`${base}-g0`, "Show", scene.views.map((view) => view.label), 0) : "";
  const views = scene.views
    .map((view, index) => `<div class="cl-sc-view" data-show="${index}">${threadRuns(view.messages).map((run) => (run[0]!.reply ? `<div class="cl-sc-thread">${run.map(message).join("")}</div>` : run.map(message).join(""))).join("")}</div>`)
    .join("");
  const notes = scene.views.map((view, index) => (view.note ? `<p class="cl-sc-note" data-show="${index}">${fmtEmphasis(view.note)}</p>` : "")).join("");
  return `<div class="cl-sc cl-sc-chat cl-sw" data-default="0">${toggle}<div class="cl-sc-panel cl-sc-slack"><p class="cl-sc-channel"># ${esc(scene.channel)}</p>${views}</div>${notes}</div>`;
};

const nodes = (scene: Scene<"nodes">) => {
  const count = scene.targets.length;
  const curves = scene.targets.map((_, index) => {
    const y = ((2 * index + 1) / (2 * count)) * 100;
    return `<path d="M0 50 C50 50 50 ${y} 100 ${y}"/>`;
  });
  const targets = scene.targets.map((target) => `<li><details class="cl-sc-panel cl-sc-node"><summary><b>${esc(target.title)}</b><span>${esc(target.sub)}</span></summary><p>${fmtEmphasis(target.detail)}</p></details></li>`).join("");
  return `<div class="cl-sc cl-sc-nodes"><div class="cl-sc-panel cl-sc-center"><b>${esc(scene.center.title)}</b><span>${esc(scene.center.sub)}</span></div><svg class="cl-sc-links" viewBox="0 0 100 100" preserveAspectRatio="none" aria-hidden="true" focusable="false">${curves.join("")}</svg><ul class="cl-sc-targets">${targets}</ul></div>`;
};

const track = (item: SliderTrack, base: string, group: number) => {
  const detailId = (index: number) => `${base}-g${group}-o${index}`;
  const ticks = item.stops.map(() => `<span class="cl-sc-tick"></span>`).join("");
  const details = item.stops.map((stop, index) => `<p class="cl-sc-detail" id="${detailId(index)}" data-show="${index}">${fmtEmphasis(stop.detail)}</p>`).join("");
  return `<fieldset class="cl-sw cl-sc-track" data-stops="${item.stops.length}" data-default="${item.defaultIndex}"><legend><span class="cl-sc-label">${esc(item.label)}</span><span class="cl-sc-hint">${esc(item.hint)}</span></legend><div class="cl-sc-rail" aria-hidden="true"><span class="cl-sc-fill"></span><span class="cl-sc-ticks">${ticks}</span><span class="cl-sc-thumb"></span></div><div class="cl-sc-stopnames">${options(`${base}-g${group}`, item.stops.map((stop) => stop.label), item.defaultIndex, detailId)}</div>${details}</fieldset>`;
};

const sliders = (scene: Extract<ChangelogScene, { mode: "sliders" }>, base: string) => `<div class="cl-sc cl-sc-stops"><div class="cl-sc-panel cl-sc-sliders">${scene.tracks.map((item, group) => track(item, base, group)).join("")}</div>${demoNote}</div>`;

const cap = (scene: Extract<ChangelogScene, { mode: "cap" }>, base: string) => {
  const levelIndexes = scene.levels.map((_, index) => index);
  const read = (step: string, show: number[], ghost = false) => `<li class="cl-sc-read${ghost ? " cl-sc-ghost" : ""}" data-show="${showOn(show)}"><span>${esc(step)}</span></li>`;
  const reads = scene.steps
    .map((step, at) => {
      const walled = levelIndexes.filter((index) => scene.levels[index]!.cap === at + 1);
      const wall = walled.length ? `<li class="cl-sc-stopwall" data-show="${showOn(walled)}"><span class="cl-sc-wall" aria-hidden="true"></span><span class="cl-sc-done">${esc(scene.doneLabel)}</span></li>` : "";
      return `${read(step, levelIndexes.filter((index) => scene.levels[index]!.cap > at))}${wall}`;
    })
    .join("");
  const ghosts = scene.steps.map((step, at) => read(step, levelIndexes.filter((index) => scene.levels[index]!.cap <= at), true)).join("");
  const detailId = (index: number) => `${base}-g0-o${index}`;
  const details = scene.levels.map((level, index) => `<p class="cl-sc-detail" id="${detailId(index)}" data-show="${index}">${fmtEmphasis(level.detail)}</p>`).join("");
  return `<div class="cl-sc cl-sc-cap cl-sw" data-default="${scene.defaultIndex}"><div class="cl-sc-panel cl-sc-capped"><ol class="cl-sc-reads">${reads}</ol><ol class="cl-sc-reads cl-sc-skipped" aria-label="Skipped">${ghosts}</ol>${optionGroup(`${base}-g0`, "Review level", scene.levels.map((level) => level.label), scene.defaultIndex, detailId)}${details}${checkList(scene.checks)}</div>${demoNote}</div>`;
};

const stack = (scene: Extract<Scene<"list">, { rows: unknown }>, base: string) => {
  const chosen = scene.defaultIndex ?? 0;
  const prompt = scene.prompt ? `<p class="cl-sc-panel cl-sc-prompt"><span>${esc(scene.prompt.prefix)}</span> ${esc(scene.prompt.text)}</p>` : "";
  const states = (row: number) => (scene.modes ?? []).map((mode, index) => `<span class="cl-sc-state" data-show="${index}">${pill(mode.states[row]!)}</span>`).join("");
  const rows = `<ol class="cl-sc-rows">${scene.rows.map((row, index) => `<li class="cl-sc-panel cl-sc-row"><span><b>${esc(row.title)}</b>${row.sub ? ` <span>${esc(row.sub)}</span>` : ""}</span>${states(index)}</li>`).join("")}</ol>`;
  if (!scene.modes) return `<div class="cl-sc cl-sc-list">${prompt}${rows}</div>`;
  const modes = `${optionGroup(`${base}-g0`, scene.panelLabel ?? "Mode", scene.modes.map((mode) => mode.label), chosen, undefined, scene.panelLabel ? "cl-sc-label" : "sr")}${scene.modes.map((mode, index) => `<p class="cl-sc-detail" data-show="${index}">${fmtEmphasis(mode.note)}</p>`).join("")}`;
  return `<div class="cl-sc cl-sc-list cl-sw" data-default="${chosen}">${prompt}${modes}${rows}${demoNote}</div>`;
};

const gate = (scene: Extract<Scene<"list">, { tiles: unknown }>) =>
  `<div class="cl-sc cl-sc-list"><ul class="cl-sc-tiles">${scene.tiles.map((tile) => `<li class="cl-sc-panel"${tile.accent ? ' data-accent="true"' : ""}>${esc(tile.label)}</li>`).join("")}</ul><p class="cl-sc-arrow" aria-hidden="true">↓</p><div class="cl-sc-panel cl-sc-gate"><div>${scene.panelLabel ? `<p class="cl-sc-label">${esc(scene.panelLabel)}</p>` : ""}${checkList(scene.checks)}</div>${scene.badge ? `<p class="cl-sc-badge" data-tone="${scene.badge.tone}">${esc(scene.badge.text)}</p>` : ""}</div></div>`;

const bars = (scene: Scene<"bars">) =>
  `<div class="cl-sc cl-sc-bars"><div class="cl-sc-panel cl-sc-chart"><p class="cl-sc-chart-head"><span class="cl-sc-label">${esc(scene.heading)}</span><span class="cl-sc-hint">${esc(scene.caption)}</span></p><ul>${scene.rows.map((row) => `<li><span>${esc(row.label)}</span><span class="cl-sc-bar"><span data-tone="${row.tone ?? "yellow"}" style="--w: ${row.width}%"></span></span></li>`).join("")}</ul></div>${scene.badge ? `<p class="cl-sc-pill cl-sc-extra">${esc(scene.badge)}</p>` : ""}</div>`;

const preview = (scene: Scene<"preview">, href: Href) => {
  const cta = scene.cta ? `<a class="cl-sc-cta" href="${href(scene.cta)}">${esc(scene.cta.label)}</a>` : "";
  const card = (item: { eyebrow: string; title: string; link?: ChangelogRoute }) => {
    const inner = `<span>${esc(item.eyebrow)}</span><b>${esc(item.title)}</b>`;
    return `<li>${item.link ? `<a class="cl-sc-panel cl-sc-lesson" href="${href(item.link)}">${inner}</a>` : `<p class="cl-sc-panel cl-sc-lesson">${inner}</p>`}</li>`;
  };
  return `<div class="cl-sc cl-sc-preview"><div class="cl-sc-panel cl-sc-browser"><p class="cl-sc-urlbar"><i></i><i></i><i></i><span>${esc(scene.url)}</span></p><div class="cl-sc-site"><p class="cl-sc-headline">${esc(scene.headline)}</p>${cta}</div></div>${scene.cards ? `<ul class="cl-sc-cards">${scene.cards.map(card).join("")}</ul>` : ""}</div>`;
};

export function renderChangelogScene(scene: ChangelogScene, base: string, href: Href) {
  if (scene.kind === "chat") return chat(scene, base);
  if (scene.kind === "nodes") return nodes(scene);
  if (scene.kind === "stops") return scene.mode === "sliders" ? sliders(scene, base) : cap(scene, base);
  if (scene.kind === "list") return "tiles" in scene ? gate(scene) : stack(scene, base);
  if (scene.kind === "bars") return bars(scene);
  return preview(scene, href);
}
