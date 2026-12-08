import { esc } from "./prompt.ts";

export type ChangelogRoute = { to: string; fallbackTo?: string };

export type ChangelogLink = ChangelogRoute & { label: string };

export type ChangelogFix = { text: string; prs: number[] };

export type SceneTone = "ok" | "warn" | "info" | "muted";

export type SceneStatus = { tone: SceneTone; text: string };

export type ChatMessage = { sender: string; badge?: string; avatar: string; tone?: "user" | "bot"; text: string; status?: SceneStatus; reply?: boolean };

export type SliderTrack = { label: string; hint: string; defaultIndex: number; stops: { label: string; detail: string }[] };

export type ChangelogScene =
  | { kind: "chat"; channel: string; views: { label: string; note?: string; messages: ChatMessage[] }[] }
  | { kind: "nodes"; center: { title: string; sub: string }; targets: { title: string; sub: string; detail: string }[] }
  | { kind: "stops"; mode: "sliders"; tracks: SliderTrack[] }
  | { kind: "stops"; mode: "cap"; steps: string[]; levels: { label: string; cap: number; detail: string }[]; defaultIndex: number; doneLabel: string; checks?: string[] }
  | { kind: "list"; prompt?: { prefix: string; text: string }; rows: { title: string; sub?: string }[]; modes?: { label: string; note: string; states: SceneStatus[] }[]; defaultIndex?: number; panelLabel?: string }
  | { kind: "list"; tiles: { label: string; accent?: boolean }[]; checks: string[]; panelLabel?: string; badge?: SceneStatus }
  | { kind: "bars"; heading: string; caption: string; rows: { label: string; width: number; tone?: "yellow" | "orange" | "blue" | "ok" }[]; badge?: string }
  | { kind: "preview"; url: string; headline: string; cta?: ChangelogLink; cards?: { eyebrow: string; title: string; link?: ChangelogRoute }[] };

export type ChangelogHighlight = { slug: string; tag: string; title: string; summary: string; bullets?: string[]; hog: string; prs: number[]; link?: ChangelogLink; command?: string; scene?: ChangelogScene };

export type ChangelogEntry = { date: string; version?: string; throughCommit: string; title: string; summary: string; hog: string; highlights: ChangelogHighlight[]; fixes?: ChangelogFix[] };

type Raw = Record<string, unknown>;

const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const routeShape = /^(?:[a-z0-9][a-z0-9_-]*\/)+(?:#[a-z0-9][a-z0-9_-]*)?$/;
const slugShape = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const hogShape = /^[a-z0-9][a-z0-9._-]*\.png$/;
const commitShape = /^[0-9a-f]{40}$/;
const versionShape = /^v\d+\.\d+\.\d+$/;

export function isCalendarDate(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
}

export function formatChangelogDate(date: string) {
  if (!isCalendarDate(date)) throw new Error(`${date} is not a calendar date`);
  const [year, month, day] = date.split("-").map(Number) as [number, number, number];
  return `${months[month - 1]} ${day}, ${year}`;
}

export const isSafeRelativeRoute = (to: string) => routeShape.test(to);

export const cardId = (date: string, slug: string) => `${date}-${slug}`;

export const fmtEmphasis = (text: string) =>
  esc(text)
    .split(/(`[^`]+`)/)
    .map((part, index) => (index % 2 ? `<code>${part.slice(1, -1)}</code>` : part.replace(/\*([^\s*](?:[^*]*[^\s*])?)\*/g, "<em>$1</em>")))
    .join("");

export const changelogLinkTarget = (to: string) => {
  const [path = "", anchor] = to.split("#");
  return { file: `${path}index.html`, anchor };
};

export const sceneLinks = (scene: ChangelogScene | undefined): ChangelogRoute[] =>
  scene?.kind === "preview" ? [...(scene.cta ? [scene.cta] : []), ...(scene.cards ?? []).flatMap((card) => (card.link ? [card.link] : []))] : [];

export const highlightLinks = (highlight: ChangelogHighlight): ChangelogRoute[] => [...(highlight.link ? [highlight.link] : []), ...sceneLinks(highlight.scene)];

export const resolveChangelogLink = (link: ChangelogRoute, routePaths: ReadonlySet<string>) =>
  [link.to, link.fallbackTo].find((to): to is string => to !== undefined && isSafeRelativeRoute(to) && routePaths.has(changelogLinkTarget(to).file));

export function parseChangelogEntry(date: string, raw: unknown): ChangelogEntry {
  const file = `changelog/${date}.json`;
  const fail = (where: string, problem: string): never => {
    throw new Error(`${file}: ${where} ${problem}`);
  };
  if (!isCalendarDate(date)) fail("the file name", "must be a calendar date, YYYY-MM-DD");
  const record = (value: unknown, where: string, required: string[], optional: string[] = []): Raw => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return fail(where, "must be an object");
    const unknown = Object.keys(value).filter((key) => !required.includes(key) && !optional.includes(key));
    if (unknown.length) fail(where, `has unknown keys: ${unknown.join(", ")}`);
    const missing = required.filter((key) => !(key in value));
    if (missing.length) fail(where, `misses keys: ${missing.join(", ")}`);
    return value as Raw;
  };
  const text = (value: unknown, where: string) => (typeof value === "string" && value !== "" && value === value.trim() ? value : fail(where, "must be a non-empty trimmed string"));
  const shaped = (value: unknown, where: string, shape: RegExp, rule: string) => (typeof value === "string" && shape.test(value) ? value : fail(where, `must be ${rule}`));
  const list = <T>(value: unknown, where: string, item: (value: unknown, where: string) => T) => (Array.isArray(value) && value.length ? value.map((entry, index) => item(entry, `${where}[${index}]`)) : fail(where, "must be a non-empty list"));
  const pr = (value: unknown, where: string) => (Number.isSafeInteger(value) && (value as number) >= 1 ? (value as number) : fail(where, "must be a pull request number"));
  const route = (value: unknown, where: string) => (typeof value === "string" && isSafeRelativeRoute(value) ? value : fail(where, "must be a relative site route, such as slack/ or start/#how-it-works"));
  const hog = (value: unknown, where: string) => shaped(value, where, hogShape, "a PNG file name in page/art");
  const link = (value: unknown, where: string): ChangelogLink => {
    const raw = record(value, where, ["label", "to"], ["fallbackTo"]);
    return { label: text(raw.label, `${where}.label`), to: route(raw.to, `${where}.to`), ...("fallbackTo" in raw ? { fallbackTo: route(raw.fallbackTo, `${where}.fallbackTo`) } : {}) };
  };
  const between = (low: number, high: number) => (value: unknown, where: string) => (Number.isSafeInteger(value) && (value as number) >= low && (value as number) <= high ? (value as number) : fail(where, `must be a whole number from ${low} to ${high}`));
  const sized = <T>(low: number, high: number, item: (value: unknown, where: string) => T) => (value: unknown, where: string) => {
    if (Array.isArray(value) && value.length && (value.length < low || value.length > high)) fail(where, `must hold ${low} to ${high} items`);
    return list(value, where, item);
  };
  const oneOf = <T extends string>(...choices: T[]) => (value: unknown, where: string) => (choices.includes(value as T) ? (value as T) : fail(where, `must be one of ${choices.join(", ")}`));
  const flag = (value: unknown, where: string) => (value === true ? true : fail(where, "must be true when set"));
  const shape = <T>(required: Record<string, (value: unknown, where: string) => unknown>, optionalKeys: Record<string, (value: unknown, where: string) => unknown> = {}) => (value: unknown, where: string) => {
    const raw = record(value, where, Object.keys(required), Object.keys(optionalKeys));
    return Object.fromEntries(Object.entries({ ...required, ...optionalKeys }).flatMap(([key, read]) => (key in raw ? [[key, read(raw[key], `${where}.${key}`)]] : []))) as T;
  };
  const status = shape<SceneStatus>({ tone: oneOf("ok", "warn", "info", "muted"), text });
  const routeOnly = shape<ChangelogRoute>({ to: route }, { fallbackTo: route });
  const pick = (count: number, index: number | undefined, where: string) => (index === undefined || index < count ? index : fail(where, `must name one of the ${count} options`));
  const scene = (value: unknown, where: string): ChangelogScene => {
    const kind = record(value, where, ["kind"], ["channel", "views", "center", "targets", "mode", "tracks", "steps", "levels", "defaultIndex", "doneLabel", "checks", "prompt", "rows", "modes", "tiles", "panelLabel", "badge", "heading", "caption", "url", "headline", "cta", "cards"]).kind;
    const checks = sized(1, 4, text);
    if (kind === "chat") {
      const message = shape<ChatMessage>({ sender: text, avatar: text, text }, { badge: text, tone: oneOf("user", "bot"), status, reply: flag });
      return shape<ChangelogScene>({ kind: text, channel: text, views: sized(1, 2, shape({ label: text, messages: sized(1, 6, message) }, { note: text })) })(value, where);
    }
    if (kind === "nodes") return shape<ChangelogScene>({ kind: text, center: shape({ title: text, sub: text }), targets: sized(2, 4, shape({ title: text, sub: text, detail: text })) })(value, where);
    if (kind === "stops" && (value as Raw).mode === "sliders") {
      const parsed = shape<Extract<ChangelogScene, { mode: "sliders" }>>({ kind: text, mode: text, tracks: sized(1, 3, shape<SliderTrack>({ label: text, hint: text, defaultIndex: between(0, 4), stops: sized(2, 5, shape({ label: text, detail: text })) })) })(value, where);
      parsed.tracks.forEach((track, index) => pick(track.stops.length, track.defaultIndex, `${where}.tracks[${index}].defaultIndex`));
      return parsed;
    }
    if (kind === "stops" && (value as Raw).mode === "cap") {
      const parsed = shape<Extract<ChangelogScene, { mode: "cap" }>>({ kind: text, mode: text, steps: sized(2, 8, text), levels: sized(2, 5, shape({ label: text, cap: between(1, 8), detail: text })), defaultIndex: between(0, 4), doneLabel: text }, { checks })(value, where);
      parsed.levels.forEach((level, index) => (level.cap < parsed.steps.length ? level : fail(`${where}.levels[${index}].cap`, "must stop before the last step")));
      pick(parsed.levels.length, parsed.defaultIndex, `${where}.defaultIndex`);
      return parsed;
    }
    if (kind === "stops") return fail(`${where}.mode`, "must be one of sliders, cap");
    if (kind === "list" && "tiles" in (value as Raw)) return shape<ChangelogScene>({ kind: text, tiles: sized(1, 4, shape({ label: text }, { accent: flag })), checks }, { panelLabel: text, badge: status })(value, where);
    if (kind === "list") {
      const parsed = shape<Extract<ChangelogScene, { kind: "list"; rows: unknown }>>({ kind: text, rows: sized(1, 5, shape({ title: text }, { sub: text })) }, { prompt: shape({ prefix: text, text }), modes: sized(2, 5, shape({ label: text, note: text, states: sized(1, 5, status) })), defaultIndex: between(0, 4), panelLabel: text })(value, where);
      parsed.modes?.forEach((mode, index) => mode.states.length === parsed.rows.length || fail(`${where}.modes[${index}].states`, "must hold one state for each row"));
      if (parsed.panelLabel !== undefined && !parsed.modes) fail(`${where}.panelLabel`, "needs modes, because it names the mode choice");
      pick(parsed.modes ? parsed.modes.length : 0, parsed.defaultIndex, `${where}.defaultIndex`);
      return parsed;
    }
    if (kind === "bars") return shape<ChangelogScene>({ kind: text, heading: text, caption: text, rows: sized(1, 6, shape({ label: text, width: between(5, 100) }, { tone: oneOf("yellow", "orange", "blue", "ok") })) }, { badge: text })(value, where);
    if (kind === "preview") return shape<ChangelogScene>({ kind: text, url: text, headline: text }, { cta: link, cards: sized(1, 3, shape({ eyebrow: text, title: text }, { link: routeOnly })) })(value, where);
    return fail(`${where}.kind`, "must be one of chat, nodes, stops, list, bars, preview");
  };
  const highlight = (value: unknown, where: string): ChangelogHighlight => {
    const raw = record(value, where, ["slug", "tag", "title", "summary", "hog", "prs"], ["bullets", "link", "command", "scene"]);
    return {
      slug: shaped(raw.slug, `${where}.slug`, slugShape, "kebab-case"),
      tag: text(raw.tag, `${where}.tag`),
      title: text(raw.title, `${where}.title`),
      summary: text(raw.summary, `${where}.summary`),
      ...("bullets" in raw ? { bullets: list(raw.bullets, `${where}.bullets`, text) } : {}),
      hog: hog(raw.hog, `${where}.hog`),
      prs: list(raw.prs, `${where}.prs`, pr),
      ...("link" in raw ? { link: link(raw.link, `${where}.link`) } : {}),
      ...("command" in raw ? { command: text(raw.command, `${where}.command`) } : {}),
      ...("scene" in raw ? { scene: scene(raw.scene, `${where}.scene`) } : {}),
    };
  };
  const fix = (value: unknown, where: string): ChangelogFix => {
    const raw = record(value, where, ["text", "prs"]);
    return { text: text(raw.text, `${where}.text`), prs: list(raw.prs, `${where}.prs`, pr) };
  };
  const entry = record(raw, "the entry", ["throughCommit", "title", "summary", "hog", "highlights"], ["version", "fixes"]);
  const highlights = list(entry.highlights, "highlights", highlight);
  const slugs = highlights.map((item) => item.slug);
  const repeated = slugs.filter((slug, index) => slugs.indexOf(slug) !== index);
  if (repeated.length) fail("highlights", `repeat the slug ${repeated[0]}`);
  return {
    date,
    ...("version" in entry ? { version: shaped(entry.version, "version", versionShape, "a release tag such as v1.2.3") } : {}),
    throughCommit: shaped(entry.throughCommit, "throughCommit", commitShape, "a full 40-character lowercase commit SHA"),
    title: text(entry.title, "title"),
    summary: text(entry.summary, "summary"),
    hog: hog(entry.hog, "hog"),
    highlights,
    ...("fixes" in entry ? { fixes: list(entry.fixes, "fixes", fix) } : {}),
  };
}
