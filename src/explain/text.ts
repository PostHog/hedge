import { eyebrow, headline, phraseParts, type Explainer } from "./explainer.ts";

const textWidth = 50;

const keepTogether = "\uE000";

const plain = (text: string) => text.split(/\s+/).filter(Boolean);

const phrase = (text: string) =>
  phraseParts(text)
    .map((part) => (part.code ? part.text.replaceAll(" ", keepTogether) : part.text))
    .join("")
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.replaceAll(keepTogether, " "));

function wrap(words: string[], first = "", rest = first) {
  const lines: string[] = [];
  let line = first;
  let empty = true;
  for (const word of words) {
    if (!empty && line.length + 1 + word.length > textWidth) {
      lines.push(line);
      line = rest;
      empty = true;
    }
    line += empty ? word : ` ${word}`;
    empty = false;
  }
  return [...lines, line];
}

function diagram(explainer: Explainer) {
  return [
    ...wrap(plain(explainer.diagramRoot), explainer.diagramRoot.length + 2 > textWidth ? "" : "  "),
    ...explainer.items.flatMap((item, index) => {
      const last = index === explainer.items.length - 1;
      const indent = last ? "     " : "  │  ";
      return [...wrap(plain(item.title), `  ${last ? "└─" : "├─"} `, indent), ...wrap(plain(item.line), indent)];
    }),
  ];
}

export function explainerText(explainer: Explainer, color: boolean) {
  const yellow = (line: string) => (color ? `\u001b[33m${line}\u001b[0m` : line);
  const blocks = [[eyebrow(explainer)], wrap(plain(headline(explainer))).map(yellow), wrap(phrase(explainer.strip)), diagram(explainer), ...explainer.ticks.map((tick) => wrap(phrase(tick))), [explainer.link.label, explainer.link.url]];
  return blocks.map((block) => block.join("\n")).join("\n\n");
}
