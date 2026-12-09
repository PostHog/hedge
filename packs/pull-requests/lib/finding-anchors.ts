export type EarlierFindings = { label: string; findings: string };

type Finding = { text: string; file: string; lines: [number, number]; anchor: string };
type Side = Map<number, string>;
type FileLines = { added: Side; removed: Side };

export const anchorHeading = "## Anchor check";

const anchorMarker = /\|\s*anchor:\s*/;
const location = /([^\s|`(]+):(\d+)(?:-(\d+))?/g;
const hasLocation = /[^\s|`(]+:\d+/;
const citationStart = /(?:^|[\s|`(])[[*]*(?:[ab.]\/)?$/;
const unwrapped = (path: string) => path.replace(path.includes("]") ? /^\*+/ : /^[[*]+/, "");
const shortestQuote = 10;

export function anchorCheck(findings: string, diff: string, earlier: EarlierFindings[]) {
  const lines = diffLines(diff);
  const anchored = anchoredFindings(findings, lines);
  const unanchored = findingLines(findings).length - anchored.length;
  const missing = anchored.filter((finding) => !inDiff(finding, lines));
  const repeats = anchored.flatMap((finding) => {
    const seen = earlier.filter((review) => anchoredFindings(review.findings, lines).some((before) => sameFinding(before, finding)));
    return seen.length ? [`- Seen before in ${seen.map((review) => review.label).join(", ")}: ${finding.file}: \`${finding.anchor}\``] : [];
  });
  const notes = [
    ...missing.map((finding) => `- Not in the diff, so check it before triage: ${finding.text}`),
    ...unanchored > 0 ? [`- ${unanchored} finding${unanchored === 1 ? "" : "s"} quote${unanchored === 1 ? "s" : ""} no anchor.`] : [],
    ...repeats,
  ];
  return notes.length ? `${anchorHeading}\n\nhedge compared each finding's anchor with the diff and with earlier reviews of this PR.\n\n${notes.join("\n")}` : "";
}

function findingLines(findings: string) {
  return findings.split("\n").map((line) => line.trim()).filter((line) => /^(?:[-*]|\d+[.)])\s+\S/.test(line) && hasLocation.test(line));
}

function anchoredFindings(findings: string, lines: Map<string, FileLines>): Finding[] {
  return findingLines(findings).flatMap((text) => {
    const marker = anchorMarker.exec(text);
    if (!marker) return [];
    const anchor = normalized(text.slice(marker.index + marker[0].length));
    const cited = text.slice(0, marker.index);
    const locations = [...cited.matchAll(location)].map(([whole, path, first, last]) => [whole, unwrapped(path!), first, last] as const);
    const found = diffPathIn(cited, lines) ?? locations.find((match) => lines.has(match[1]!)) ?? locations[0];
    if (!anchor || !found) return [];
    const first = Number(found[2]);
    return [{ text, file: found[1]!, lines: [first, Math.max(first, Number(found[3] ?? first))], anchor }];
  });
}

function diffPathIn(cited: string, lines: Map<string, FileLines>) {
  return [...lines.keys()].flatMap((path) => {
    const at = cited.indexOf(`${path}:`);
    const range = at < 0 || !citationStart.test(cited.slice(0, at)) ? null : /^(\d+)(?:-(\d+))?/.exec(cited.slice(at + path.length + 1));
    return range ? [{ at, match: [`${path}:${range[0]}`, path, range[1]!, range[2]] as const }] : [];
  }).sort((left, right) => left.at - right.at || right.match[1].length - left.match[1].length)[0]?.match;
}

export function anchoredInDelta(finding: string, diff: string) {
  const itemLines = finding.split("\n").map((line) => line.trim());
  const marker = itemLines.map((line) => anchorMarker.exec(line)).find(Boolean);
  const anchor = marker && normalized(marker.input.slice(marker.index + marker[0].length));
  if (!anchor) return false;
  return [...diffLines(diff, false).values()].some(({ added, removed }) => [...added.values(), ...removed.values()].some((text) => quotes(text, anchor)));
}

function diffLines(diff: string, context = true) {
  const files = new Map<string, FileLines>();
  let current: FileLines | undefined;
  let oldPath: string | undefined;
  let [oldLine, newLine] = [0, 0];
  for (const line of diff.split("\n")) {
    if (line.startsWith("diff --git ")) { current = undefined; oldPath = undefined; continue; }
    if (!current && line.startsWith("--- ")) { oldPath = headerPath(line, "a/"); continue; }
    if (!current && line.startsWith("+++ ")) {
      const path = headerPath(line, "b/") ?? oldPath;
      if (path) files.set(path, current = { added: new Map(), removed: new Map() });
      if (current && oldPath && oldPath !== path) files.set(oldPath, current);
      continue;
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) { [oldLine, newLine] = [Number(hunk[1]), Number(hunk[2])]; continue; }
    if (!current) continue;
    const text = normalized(line.slice(1));
    if (line.startsWith("+")) current.added.set(newLine++, text);
    else if (line.startsWith("-")) current.removed.set(oldLine++, text);
    else if (line.startsWith(" ") || line === "") {
      if (context) { current.added.set(newLine, text); current.removed.set(oldLine, text); }
      newLine++;
      oldLine++;
    }
  }
  return files;
}

const escaped: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, "\"": 34, "\\": 92 };

function unquoted(path: string) {
  if (!/^".*"$/.test(path)) return path;
  const bytes: number[] = [];
  for (const [, escape, plain] of path.slice(1, -1).matchAll(/\\([0-7]{3}|.)|([^\\]+)/g)) {
    if (plain) bytes.push(...new TextEncoder().encode(plain));
    else if (/^[0-7]{3}$/.test(escape!)) bytes.push(parseInt(escape!, 8));
    else bytes.push(escaped[escape!] ?? escape!.charCodeAt(0));
  }
  return new TextDecoder().decode(Uint8Array.from(bytes));
}

function headerPath(line: string, side: "a/" | "b/") {
  const path = unquoted(line.slice(4).replace(/\t$/, ""));
  return path.startsWith(side) ? path.slice(side.length) : undefined;
}

function inDiff({ file, lines: [first, last], anchor }: Finding, lines: Map<string, FileLines>) {
  const changed = lines.get(file);
  if (!changed || !Number.isSafeInteger(first) || !Number.isSafeInteger(last)) return false;
  const inRange = ([line, text]: [number, string]) => line >= first && line <= last && quotes(text, anchor);
  return [...changed.added, ...changed.removed].some(inRange);
}

function quotes(text: string, anchor: string) {
  return text === anchor || (anchor.length >= shortestQuote && text.includes(anchor));
}

function sameFinding(left: Finding, right: Finding) {
  return left.file === right.file && left.anchor === right.anchor;
}

function normalized(text: string) {
  return text.trim().replace(/^`+|`+$/g, "").trim().replace(/\s+/g, " ");
}
