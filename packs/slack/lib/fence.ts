const letterOrDigit = /[\p{Lu}\p{Ll}\p{Lt}\p{Lo}\p{Nd}]/u;
const ignorable = /\p{Default_Ignorable_Code_Point}/u;

function longestRun(text: string, other: string) {
  let longest = 0;
  let run = 0;
  for (const character of text) {
    run = character === other || character === "\n" || (letterOrDigit.test(character) && !ignorable.test(character)) ? 0 : run + 1;
    if (run > longest) longest = run;
  }
  return longest;
}

function fenceFor(text: string) {
  const ticks = longestRun(text, "~");
  const tildes = longestRun(text, "`");
  return ticks <= tildes ? "`".repeat(Math.max(3, ticks + 1)) : "~".repeat(Math.max(3, tildes + 1));
}

export const fenced = (text: string) => {
  const fence = fenceFor(text);
  return `${fence}text\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}`;
};
