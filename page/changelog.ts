import { esc } from "./prompt.ts";

export type ChangelogLink = { label: string; to: string; fallbackTo?: string };

export type ChangelogFix = { text: string; prs: number[] };

export type ChangelogHighlight = { slug: string; tag: string; title: string; summary: string; bullets?: string[]; hog: string; prs: number[]; link?: ChangelogLink; command?: string };

export type ChangelogEntry = { date: string; throughCommit: string; title: string; summary: string; hog: string; highlights: ChangelogHighlight[]; fixes?: ChangelogFix[] };

type Raw = Record<string, unknown>;

const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const routeShape = /^(?:\.\/|(?:[a-z0-9][a-z0-9_-]*\/)+)(?:#[a-z0-9][a-z0-9_-]*)?$/;
const slugShape = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const hogShape = /^[a-z0-9][a-z0-9._-]*\.png$/;
const commitShape = /^[0-9a-f]{40}$/;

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

const routeFile = (to: string) => {
  const path = to.replace(/#.*$/, "").replace(/^\.\//, "");
  return path === "" ? "index.html" : `${path}index.html`;
};

export const resolveChangelogLink = (link: ChangelogLink, routePaths: ReadonlySet<string>) =>
  [link.to, link.fallbackTo].find((to): to is string => to !== undefined && isSafeRelativeRoute(to) && routePaths.has(routeFile(to)));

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
  const highlight = (value: unknown, where: string): ChangelogHighlight => {
    const raw = record(value, where, ["slug", "tag", "title", "summary", "hog", "prs"], ["bullets", "link", "command"]);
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
    };
  };
  const fix = (value: unknown, where: string): ChangelogFix => {
    const raw = record(value, where, ["text", "prs"]);
    return { text: text(raw.text, `${where}.text`), prs: list(raw.prs, `${where}.prs`, pr) };
  };
  const entry = record(raw, "the entry", ["throughCommit", "title", "summary", "hog", "highlights"], ["fixes"]);
  const highlights = list(entry.highlights, "highlights", highlight);
  const slugs = highlights.map((item) => item.slug);
  const repeated = slugs.filter((slug, index) => slugs.indexOf(slug) !== index);
  if (repeated.length) fail("highlights", `repeat the slug ${repeated[0]}`);
  return {
    date,
    throughCommit: shaped(entry.throughCommit, "throughCommit", commitShape, "a full 40-character lowercase commit SHA"),
    title: text(entry.title, "title"),
    summary: text(entry.summary, "summary"),
    hog: hog(entry.hog, "hog"),
    highlights,
    ...("fixes" in entry ? { fixes: list(entry.fixes, "fixes", fix) } : {}),
  };
}
