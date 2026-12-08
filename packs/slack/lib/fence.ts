const backtickLike = new Set(["`", "ˋ", "ˎ", "˴", "`", "‵", "｀"]);
const tildeLike = new Set(["~", "˜", "˷", "⁓", "∼", "〜", "～"]);

function longestRun(text: string, marks: Set<string>) {
  let longest = 0;
  let run = 0;
  for (const character of text) {
    run = marks.has(character) ? run + 1 : 0;
    if (run > longest) longest = run;
  }
  return longest;
}

export function fenceFor(text: string) {
  const ticks = longestRun(text, backtickLike);
  const tildes = longestRun(text, tildeLike);
  return ticks <= tildes ? "`".repeat(Math.max(3, ticks + 1)) : "~".repeat(Math.max(3, tildes + 1));
}

export const fenced = (text: string) => {
  const fence = fenceFor(text);
  return `${fence}text\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}`;
};
