import { eyebrow, headline, phraseParts, type Explainer } from "./explainer.ts";

const textWidth = 50;

const plain = (text: string) => text.split(/\s+/).filter(Boolean);

function phrase(text: string) {
  const words: string[] = [];
  let joined = false;
  for (const part of phraseParts(text)) {
    const pieces = part.code ? [part.text] : part.text.split(/\s+/);
    pieces.forEach((piece, index) => {
      if (joined && index === 0 && words.length) words[words.length - 1] += piece;
      else words.push(piece);
    });
    joined = part.code || !/\s$/.test(part.text);
  }
  return words.filter(Boolean);
}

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
