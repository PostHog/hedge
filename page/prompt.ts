export const esc = (text: unknown) => String(text).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

export const fmt = (text: string) => esc(text).replace(/`([^`]+)`/g, "<code>$1</code>");

export const t3Link = (prompt: string) => `https://app.t3.codes/new?prompt=${encodeURIComponent(prompt)}`;

export function promptToggleLabel(text: string, collapsed: boolean, compact = false) {
  if (!collapsed) return compact ? "Collapse" : "Collapse prompt";
  const hidden = Math.max(0, (text ? text.split("\n").length : 0) - 5);
  if (compact) return hidden > 0 ? `Show all (+${hidden})` : "Show all";
  return hidden > 0 ? `Show full prompt (+${hidden} lines)` : "Show full prompt";
}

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

export const slackPairPrompt = [
  "Pair my Hedge hub with the shared @Hedge Slack app.",
  "First run `hedge update` on my hub, so it takes the pairing code that Slack's page shows.",
  "Then follow the Slack pack's slack-pair skill: run `hedge slack-trigger pair` on my hub, and ask me for the pairing code from Slack's page on a secret card.",
  "Then run `hedge slack-trigger check` on the hub, and tell me what it says.",
].join("\n");
