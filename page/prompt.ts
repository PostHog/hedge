export const esc = (text: unknown) => String(text).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

export const fmt = (text: string) => esc(text).replace(/`([^`]+)`/g, "<code>$1</code>");

export const t3Link = (prompt: string) => `https://app.t3.codes/new?prompt=${encodeURIComponent(prompt)}`;

const pickLine = /^(- [^:]+: |Add th(?:is|ese) Hedge packs? to my setup with me: )(.*)$/;
const commandLine = /^( +)(hedge packs --add .*)$/;

const urlToken = /https?:\/\/[^\s]+/g;

const wrapUrls = (text: string) =>
  esc(text).replace(urlToken, (url) => url.replace(/^(https?:\/\/)(.*)$/, (_, scheme: string, rest: string) => `${scheme}${rest.replaceAll("/", "/<wbr>")}`));

export function promptHtml(text: string, before: string[] = []) {
  return text
    .split("\n")
    .map((line) => {
      const parts = line.match(pickLine) ?? line.match(commandLine);
      const body = parts ? `${wrapUrls(parts[1]!) }<span class="tok">${wrapUrls(parts[2]!)}</span>` : wrapUrls(line);
      return before.length && !before.includes(line) ? `<span class="fresh">${body}</span>` : body;
    })
    .join("\n");
}
