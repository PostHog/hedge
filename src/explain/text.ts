import { eyebrow, headline, phraseParts, type Explainer } from "./explainer.ts";

const textWidth = 50;

const keepTogether = "\uE000";

const words = (phrase: string) =>
  phraseParts(phrase)
    .map((part) => (part.code ? part.text.replaceAll(" ", keepTogether) : part.text))
    .join("")
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => word.replaceAll(keepTogether, " "));

const pieces = (word: string, room: number) => Array.from({ length: Math.ceil(word.length / room) }, (_, index) => word.slice(index * room, (index + 1) * room));

function wrap(phrase: string, first = "", rest = first) {
  const lines: string[] = [];
  let line = first;
  let empty = true;
  for (const word of words(phrase).flatMap((word) => pieces(word, textWidth - rest.length))) {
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
    ...wrap(explainer.diagramRoot, "  "),
    ...explainer.items.flatMap((item, index) => {
      const last = index === explainer.items.length - 1;
      const indent = last ? "     " : "  │  ";
      return [...wrap(item.title, `  ${last ? "└─" : "├─"} `, indent), ...wrap(item.line, indent)];
    }),
  ];
}

export function explainerText(explainer: Explainer, color: boolean) {
  const yellow = (line: string) => (color ? `\u001b[33m${line}\u001b[0m` : line);
  const blocks = [[eyebrow(explainer)], wrap(headline(explainer)).map(yellow), wrap(explainer.strip), diagram(explainer), ...explainer.ticks.map((tick) => wrap(tick)), [explainer.link.label, explainer.link.url]];
  return blocks.map((block) => block.join("\n")).join("\n\n");
}
