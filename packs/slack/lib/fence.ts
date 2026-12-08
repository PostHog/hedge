const invisible = /[\p{Cf}\p{Mn}\p{Me}\p{Default_Ignorable_Code_Point}]/u;
const plain = /[\p{Lu}\p{Ll}\p{Lt}\p{Lo}\p{N}\s\p{Emoji_Presentation}\x20-\x7e]/u;

function longestRun(text: string, mark: string) {
  let longest = 0;
  let run = 0;
  for (const character of text) {
    if (invisible.test(character)) continue;
    run = character === mark || !plain.test(character) ? run + 1 : 0;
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
