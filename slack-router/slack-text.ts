export const defaultLinkHosts = ["app.t3.codes", "github.com"];
export const ephemeralPartsLimit = 50;
export const ephemeralLengthLimit = 2_000;
export const ephemeralByteLimit = 3_900;
export const postLengthLimit = 3_000;
export const linkLabelLimit = 200;

export type EphemeralPart = { text: string } | { url: string; label: string };

const controlCharacters = /[\x00-\x1f\x7f]/g;
const unsafeInLink = /[\x00-\x1f\x7f<>|\s]/;
const dnsLabel = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const dnsName = new RegExp(`^(?:${dnsLabel}\\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$`);

export const isDnsHostname = (value: string) => value.length <= 253 && dnsName.test(value);

export const slackText = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export function slackLinkLabel(label: string) {
  const plain = label.replace(controlCharacters, "");
  if (plain.length === 0 || plain.length > linkLabelLimit) return undefined;
  return slackText(plain).replaceAll("|", "¦");
}

function slackLink(url: string, label: string, hosts: readonly string[]) {
  const parsed = URL.parse(url);
  const text = slackLinkLabel(label);
  if (!parsed || !text || parsed.protocol !== "https:" || parsed.username || parsed.password || !hosts.includes(parsed.hostname) || unsafeInLink.test(parsed.href)) return undefined;
  return `<${parsed.href.replaceAll("&", "&amp;")}|${text}>`;
}

export function renderEphemeral(parts: readonly EphemeralPart[], hosts: readonly string[]) {
  if (parts.length === 0 || parts.length > ephemeralPartsLimit) return undefined;
  let rendered = "";
  for (const part of parts) {
    const piece = "url" in part ? slackLink(part.url, part.label, hosts) : slackText(part.text);
    if (piece === undefined) return undefined;
    rendered += piece;
  }
  return rendered.length > 0 && rendered.length <= ephemeralLengthLimit && Buffer.byteLength(rendered) <= ephemeralByteLimit ? rendered : undefined;
}

export function renderPost(text: string) {
  const rendered = slackText(text);
  return text.trim().length > 0 && rendered.length <= postLengthLimit ? rendered : undefined;
}
