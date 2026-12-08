const invisible = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
const combining = /[\p{Mn}\p{Me}]/u;
const plain = /[\p{Lu}\p{Ll}\p{Lt}\p{Lo}\p{N}\s\p{Emoji_Presentation}\x20-\x7e]/u;
const clusters = new Intl.Segmenter();

function longestRun(text: string, mark: string) {
  let longest = 0;
  let run = 0;
  for (const { segment } of clusters.segment(text)) {
    const shown = [...segment].filter((character) => !invisible.test(character));
    if (shown.length === 0) continue;
    run = shown.some((character) => character === mark || combining.test(character) || !plain.test(character)) ? run + 1 : 0;
    if (run > longest) longest = run;
  }
  return longest;
}

function fenceFor(text: string) {
  const ticks = longestRun(text, "`");
  const tildes = longestRun(text, "~");
  return ticks <= tildes ? "`".repeat(Math.max(3, ticks + 1)) : "~".repeat(Math.max(3, tildes + 1));
}

export const fenced = (text: string) => {
  const fence = fenceFor(text);
  return `${fence}text\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}`;
};
