import { anchorHeading } from "./finding-anchors.ts";

const findingItem = /^\s*(?:[-*]|\d+[.)])\s+\S/;
export const fenceLine = /^\uFEFF?\s*(?:(?:[-*+]|\d+[.)])\s+)*(?:`{3}|~{3})/;
const answerItem = /^\s*(?:[-*]\s+)?(\d+)[.):]\s+\**(fixed|rejected|known)\b/i;

const noFinding = /^(?:#.*|no findings\.?|findings:?|\(none\))$/i;

const findingsBlock = /^\s*FINDINGS\b:?/;
const testsBlock = /^\s*(?:#+\s*)?\**TESTS\b/;
const testsHeading = /^\s*(?:#+\s*)?\**TESTS\**:?\**\s*$/;
const listItem = /^\s*(?:[-*]|\d+[.)])\s+(.*)/;
const severityField = /^\**(blocker|major|minor|nit)\**$/i;
const severityShorthand = /^\**(minor|nit)(?:[,:]\**|\**[,:])\s/i;

function closingRun(line: string, size: number, from: number) {
  let at = from;
  for (;;) {
    at = line.indexOf("`".repeat(size), at);
    if (at < 0 || (line[at - 1] !== "`" && line[at + size] !== "`")) return at;
    while (line[at] === "`") at++;
  }
}

function splitOutsideCode(line: string) {
  const fields: string[] = [];
  let start = 0, at = 0;
  while (at < line.length) {
    if (line[at] === "\\") { at += 2; continue; }
    if (line[at] === "|") { fields.push(line.slice(start, at)); start = ++at; continue; }
    if (line[at] !== "`") { at++; continue; }
    let end = at;
    while (line[end] === "`") end++;
    const close = closingRun(line, end - at, end);
    at = close < 0 ? end : close + end - at;
  }
  return [...fields, line.slice(start)].map((field) => field.trim());
}

export const fieldsOutsideCode = (text: string) => {
  const item = listItem.exec(text.split("\n").map((line) => line.trim()).join(" "))?.[1];
  return item === undefined ? undefined : splitOutsideCode(item);
};

const itemFields = (text: string) => listItem.exec(text.split("\n")[0]!)?.[1]?.split("|").map((field) => field.trim());

export const shorthandSeverity = (fields: string[]) => severityShorthand.exec(fields.join("|"))?.[1]?.toLowerCase();

export const statedSeverity = (fields: string[]) => fields.slice(0, Math.min(2, fields.length - 1)).map((field) => severityField.exec(field)?.[1]?.toLowerCase()).find(Boolean);

function flooredItem(text: string) {
  const fields = itemFields(text);
  if (fields === undefined) return false;
  const stated = statedSeverity(fields);
  return stated ? stated === "minor" || stated === "nit" : severityShorthand.test(fields.join("|"));
}

const anchorIntro = /^(?:fleet|hedge) compared each finding's anchor with the diff and with earlier reviews of this PR\.$/;
const anchorNote = /^- (?:Not in the diff, so check it before triage: \S|Seen before in [^:\n]+: \S|\d+ findings? quotes? no anchor\.$)/;

type ReviewedLine = { text: string; note: boolean; headed?: boolean };

function anchorCheckLines(lines: string[]) {
  const notes = new Set<number>();
  lines.forEach((line, index) => {
    if (line.trim() !== anchorHeading) return;
    let next = index + 1;
    while (next < lines.length && !lines[next]!.trim()) next++;
    if (!anchorIntro.test(lines[next]?.trim() ?? "")) return;
    notes.add(index).add(next);
    for (next++; next < lines.length && (!lines[next]!.trim() || anchorNote.test(lines[next]!)); next++) notes.add(next);
  });
  return notes;
}

function reviewedLines(findings: string) {
  const lines = findings.replace(/\r\n?/g, "\n").split("\n");
  const notes = anchorCheckLines(lines);
  const lensAnswer = lines.some((line) => findingsBlock.test(line));
  const blockEnd = lines[0]?.trim() === "VERIFY:" ? /^(?:COVERED\b|NOTES:|VERIFY:)/ : /^COVERED\b/;
  let inside = !lensAnswer;
  let tests = false;
  let headed = false;
  const kept: ReviewedLine[] = [];
  const tested: ReviewedLine[] = [];
  lines.forEach((line, index) => {
    const note = notes.has(index);
    if (testsBlock.test(line)) { tests = true; headed = testsHeading.test(line); inside = false; return; }
    if (findingsBlock.test(line)) { tests = false; inside = true; kept.push({ text: line.replace(findingsBlock, ""), note }); return; }
    if (blockEnd.test(line)) { tests = false; inside = false; }
    else if (/^#/.test(line)) { tests = false; if (!lensAnswer) inside = true; }
    if (tests) tested.push({ text: line, note, headed });
    else if (inside) kept.push({ text: line, note });
  });
  return { kept, tested };
}

const continued = /^\s+\S/;
const lazyContinued = /^[^\s#]/;

/** The findings, then the TESTS items. Each part on its own: prose without list items is one finding of its part, and prose beside only Anchor check notes is one finding after all items, so no earlier number moves. */
export function reviewedFindings(findings: string) {
  return reviewedItems(findings).map(({ text }) => text);
}

function reviewedItems(findings: string) {
  const { kept, tested } = reviewedLines(findings);
  const parts = [listedItems(kept), testItems(listedItems(tested))];
  return [...parts.flatMap(({ items }) => items), ...parts.flatMap(({ recovered }) => recovered)];
}

function testItems({ items, recovered }: { items: ReviewedItem[]; recovered: ReviewedItem[] }) {
  const mark = (item: ReviewedItem) => ({ ...item, test: true });
  return { items: items.map(mark), recovered: recovered.map(mark) };
}

type ReviewedItem = ReviewedLine & { test?: boolean };

function listedItems(reviewed: ReviewedLine[]): { items: ReviewedItem[]; recovered: ReviewedItem[] } {
  const items: ReviewedLine[] = [];
  let open = false;
  for (const { text: line, note, headed } of reviewed) {
    const joins: boolean = items.length > 0 && (continued.test(line) || (open && lazyContinued.test(line)));
    if (findingItem.test(line)) items.push({ text: line.trim(), note, ...headed ? { headed } : {} });
    else if (joins) {
      const last = items[items.length - 1]!;
      last.text += `\n${line.trim()}`;
      if (!headed) delete last.headed;
    }
    open = Boolean(line.trim()) && (findingItem.test(line) || joins);
  }
  const text = reviewed.flatMap(({ text: line, note }) => note || !line.trim() ? [] : [line.trim()]);
  if (items.some(({ note }) => !note) || text.every((line) => noFinding.test(line))) return { items, recovered: [] };
  const prose = { text: text.join("\n"), note: false };
  return items.length ? { items, recovered: [prose] } : { items: [prose], recovered: [] };
}

export type Answer = { verdict: "fixed" | "rejected" | "known"; text: string };

const listMark = /^[^\S\n]*(?:[-*]|\d+[.)])[^\S\n]+/;

export const triageRule = `Triage each finding by this rule:
- Fix only a blocker or major whose trigger a normal user meets, such as at a security boundary or on hostile input the code reaches. Name the trigger.
- Reject every other finding in one line that says why its trigger does not hold. No fix, no test.
- A round-1 TESTS item asks to rewrite or delete a test. Fix it when that is cheap, and never reject it only because it has no severity. It is never a blocker.
- After read 2, add no new mechanism for a finding: revert the fix, cut the scope, or answer known.
- Fix everything from one read, get CI green on it, then run one verify read.
- NOTES, minors, nits, and TESTS items after round 1 need no answer.
- At the cap, revert the failed fix or list the major under Known issues; an open blocker is one question to the user, and in mode full gets one closing read, then a close. After a revert, answer the original finding again.`;

export function answerNumbers(findings: string) {
  const items = reviewedItems(findings);
  if (!items.length) return "";
  const lines = items.map(({ text, test, note }, index) => `${index + 1}. ${note ? "anchor check note, no answer needed: " : test ? "TESTS: " : ""}${text.replace(listMark, "").split("\n").join("\n   ")}`);
  return ["Answer each finding by these numbers, in hedge proof respond:", ...lines, triageRule].join("\n");
}

export function numbersPast(findings: string, responses: string) {
  const count = reviewedItems(findings).length;
  const written = new Map<bigint, string>();
  for (const line of responses.split("\n")) {
    const digits = answerItem.exec(line)?.[1];
    if (digits && BigInt(digits) > BigInt(count) && !written.has(BigInt(digits))) written.set(BigInt(digits), digits);
  }
  return { count, past: [...written].sort(([a], [b]) => a < b ? -1 : 1) };
}

export function spans(numbers: [bigint, string][]) {
  const runs: [bigint, string][][] = [];
  for (const number of numbers) {
    const run = runs.at(-1);
    if (run && run.at(-1)![0] === number[0] - 1n) run.push(number);
    else runs.push([number]);
  }
  return runs.map((run) => run.length > 2 ? `${run[0]![1]} to ${run.at(-1)![1]}` : run.map(([, digits]) => digits).join(", ")).join(", ");
}

export function answeredFindings(findings: string, responses: string) {
  const items = reviewedItems(findings);
  const answers = new Map<number, Answer>();
  const other: string[] = [];
  let last: Answer | undefined;
  for (const line of responses.split("\n")) {
    const match = answerItem.exec(line);
    const number = Number(match?.[1]);
    if (match && number >= 1 && number <= items.length && !answers.has(number)) answers.set(number, last = { verdict: match[2]!.toLowerCase() as Answer["verdict"], text: line.trim() });
    else if (!match && last && continued.test(line)) last.text += `\n${line.trim()}`;
    else if (line.trim()) { last = undefined; other.push(line.trim()); }
  }
  return { findings: items.map(({ text, note, test, headed }, index) => ({ text, ...note ? { note } : {}, ...test ? { test } : {}, ...test && headed ? { headed } : {}, ...answers.has(index + 1) ? { answer: answers.get(index + 1)! } : {} })), other: other.join("\n") };
}

export type FinishedRead = { name: string; findings: string; responses?: string };

const flat = (text: string) => text.replaceAll("\n", " ").replace(/<(\/?)earlier-answers/gi, "‹$1earlier-answers");

const partCap = 2_000;

const cut = (text: string) => text.length > partCap ? `${text.slice(0, partCap)} [cut]` : text;

const leftOutNotice = (count: number) => `[${count} older answered findings left out]`;

export function earlierAnswers(reads: FinishedRead[], cap: number) {
  const entries = reads.flatMap(({ name, findings, responses }) => responses === undefined ? [] : answeredFindings(findings, responses).findings.flatMap(({ text, test, answer }, index) =>
    answer ? [`${name}.${index + 1} ${answer.verdict}: ${test ? "TESTS: " : ""}${cut(flat(text))}\n  answer: ${cut(flat(answer.text.replace(answerItem, "").replace(/^\**:?\s*/, "")))}`] : []));
  const shown = (left: number) => [...left ? [leftOutNotice(left)] : [], ...entries.slice(left)].join("\n");
  let left = 0;
  while (left < entries.length && shown(left).length > cap) left++;
  return shown(left);
}

const majorItem = /^\s*(?:[-*]|\d+[.)])\s+(?:[^|\n]*\|)?\s*\**major\**\s*\|/i;

export const isBlockerItem = (finding: Item) => !finding.headed && !majorItem.test(finding.text) && !answerFree(finding);

export const knownBlockers = (findings: string, responses: string) =>
  answeredFindings(findings, responses).findings.flatMap((finding, index) => finding.answer?.verdict === "known" && isBlockerItem(finding) ? [index + 1] : []);

export const locations = (text: string) => [...text.matchAll(/(?<![\w./-])([\w./-]+:\d+)(?![\w:])/g)].map((match) => match[1]!);

export const unlistedKnown = (findings: string, responses: string, listed: string[]) =>
  answeredFindings(findings, responses).findings.flatMap(({ text, headed, answer }, index) => {
    const location = locations(text)[0];
    return answer?.verdict === "known" && !headed && !(location && listed.some((item) => locations(item).includes(location))) ? [index + 1] : [];
  });

type Item = { text: string; note?: boolean; test?: boolean; headed?: boolean };

const answerFree = ({ text, note, test }: Item) => note || (!test && flooredItem(text));

const needsNoAnswer = (finding: Item, round: string) => answerFree(finding) || (Boolean(finding.headed) && round !== "1");

export const unanswered = (findings: string, responses: string, round: string) =>
  answeredFindings(findings, responses).findings.flatMap((finding, index) => finding.answer || needsNoAnswer(finding, round) ? [] : [index + 1]);
