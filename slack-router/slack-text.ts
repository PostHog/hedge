export const defaultLinkHosts = ["app.t3.codes", "github.com"];
export const ephemeralPartsLimit = 50;
export const ephemeralLengthLimit = 2_000;
export const ephemeralByteLimit = 3_900;
export const postLengthLimit = 3_000;
export const linkLabelLimit = 200;
export const postLinkLengthLimit = 2_000;
export const postMentionLimit = 5;
export const postLinkLimit = 50;

export type PostLink = { url: string; label: string };
export type EphemeralPart = { text: string } | PostLink;

const controlCharacters = /[\x00-\x1f\x7f]/g;
const formatCharacters = /\p{Cf}/gu;
const githubRepositoryPage = /^\/[^/]+\/[^/]+\/(?:(?:issues|pull|actions\/runs)\/\d+(?:\/|$)|(?:commit|blob|tree|compare)\/[^/])/;
const unsafeInLink = /[\x00-\x1f\x7f<>|\s]/;
const dnsLabel = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
const dnsName = new RegExp(`^(?:${dnsLabel}\\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$`);

export const isDnsHostname = (value: string) => value.length <= 253 && dnsName.test(value);

export const slackText = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export const shownPartOf = (label: string) => label.replace(controlCharacters, "").replace(formatCharacters, " ");

const formatCharacter = /\p{Cf}/u;
export const fixedLinkLabel = "Open link";

export function slackLinkLabel(label: string) {
  const plain = label.replace(controlCharacters, "");
  if (plain.length > linkLabelLimit) return undefined;
  if (formatCharacter.test(plain)) return fixedLinkLabel;
  if (plain.trim().length === 0) return undefined;
  return slackText(plain).replaceAll("|", "¦");
}

type LinkCheck = (url: URL) => boolean;

export function allowsLinkTo(hosts: Iterable<string>): LinkCheck {
  const allowed = new Set(hosts);
  return (url) => allowed.has(url.hostname) && (url.hostname !== "github.com" || githubRepositoryPage.test(url.pathname));
}

export function checkedHref(url: string, allowsLink: LinkCheck) {
  const parsed = URL.parse(url);
  if (!parsed || parsed.protocol !== "https:" || parsed.username || parsed.password || !allowsLink(parsed) || unsafeInLink.test(parsed.href)) return undefined;
  return parsed.href.replaceAll("&", "&amp;");
}

function slackLink(url: string, label: string, allowsLink: LinkCheck) {
  const href = checkedHref(url, allowsLink);
  const text = slackLinkLabel(label);
  return href && text ? `<${href}|${text}>` : undefined;
}

export function renderEphemeral(parts: readonly EphemeralPart[], hosts: readonly string[]) {
  if (parts.length === 0 || parts.length > ephemeralPartsLimit) return undefined;
  const allowsLink = allowsLinkTo(hosts);
  let rendered = "";
  for (const part of parts) {
    const piece = "url" in part ? slackLink(part.url, part.label, allowsLink) : slackText(part.text);
    if (piece === undefined) return undefined;
    rendered += piece;
  }
  return rendered.length > 0 && rendered.length <= ephemeralLengthLimit && Buffer.byteLength(rendered) <= ephemeralByteLimit ? rendered : undefined;
}

export function renderPostLink({ url, label }: PostLink, hosts: readonly string[]) {
  const rendered = slackLink(url, label, allowsLinkTo(hosts));
  return rendered !== undefined && rendered.length <= postLinkLengthLimit ? rendered : undefined;
}

type Delimiter = "*" | "~";
type Swap = { width: 1 | 2; swap: string };
type Token = { kind: "text"; text: string; at: number } | { kind: "plain"; text: string } | { kind: "slack"; text: string };
type Found = { token: Token; end: number };
type PostState = { allowsLink: LinkCheck; links: number; linkLimit: number; mentions: Set<string>; onLink?: (raw: string, href: string) => void };

const userMention = /^@[UW][A-Z0-9]{8,15}$/;
export const isUserMention = (inner: string) => userMention.test(inner);
const httpsPrefix = /^https:\/\//i;
const wordBeforeLink = /[A-Za-z0-9_[<]/;
const whiteSpace = /\s/;
const onlyBackticks = /^`+$/;
const stopsLink = new Set(["<", ">", "|", "[", "]", "`"]);
const stopsMarkdownUrl = new Set(["<", ">", "[", "]", "`"]);
const trailingPunctuation = new Set([".", ",", ";", ":", "!", "?", "*", "~", '"', "'"]);
const isSpace = (char: string | undefined) => char === undefined || whiteSpace.test(char);
const endsLink = (char: string | undefined) => char === undefined || whiteSpace.test(char) || stopsLink.has(char);
const unescapeSlackAmp = (value: string) => value.replaceAll("&amp;", "&");
const breakInnerFences = (line: string) => line.replace(/``(?=`)/g, "``\u200b");

function countedLink(state: PostState, url: string, label: string | undefined, source: string): Token {
  if (state.links >= state.linkLimit) return { kind: "plain", text: source };
  const href = checkedHref(url, state.allowsLink);
  if (href === undefined) return { kind: "plain", text: source };
  const text = label === undefined ? undefined : slackLinkLabel(label);
  if (label !== undefined && text === undefined) return { kind: "plain", text: source };
  state.links += 1;
  state.onLink?.(url, unescapeSlackAmp(href));
  return { kind: "slack", text: text === undefined ? `<${href}>` : `<${href}|${text}>` };
}

type ImageBrackets = { square: ReadonlyMap<number, number>; paren: ReadonlyMap<number, number> };

function backtickRun(line: string, at: number) {
  let end = at;
  while (line[end] === "`") end += 1;
  return end - at;
}

function backtickPairs(line: string) {
  const nextByLength = new Map<number, number>();
  const pairs = new Map<number, number>();
  let at = line.length;
  while (at > 0) {
    if (line[at - 1] !== "`") {
      at -= 1;
      continue;
    }
    let start = at - 1;
    while (start > 0 && line[start - 1] === "`") start -= 1;
    const run = at - start;
    const next = nextByLength.get(run);
    if (next !== undefined) pairs.set(start, next + run);
    nextByLength.set(run, start);
    at = start;
  }
  return pairs;
}

function bracketEnds(line: string, open: string, close: string) {
  const stack: number[] = [];
  const ends = new Map<number, number>();
  for (let at = 0; at < line.length; at += 1) {
    if (line[at] === open) stack.push(at);
    else if (line[at] === close && stack.length > 0) ends.set(stack.pop()!, at);
  }
  return ends;
}

function codeSpanAt(line: string, at: number, pairs: ReadonlyMap<number, number>): Found | undefined {
  if (line[at] !== "`") return undefined;
  const end = pairs.get(at) ?? at + backtickRun(line, at);
  return { token: { kind: "plain", text: line.slice(at, end) }, end };
}

function imageAt(line: string, at: number, brackets: ImageBrackets | undefined): Found | undefined {
  if (!brackets || line[at] !== "!" || line[at + 1] !== "[") return undefined;
  const close = brackets.square.get(at + 1);
  if (close === undefined || line[close + 1] !== "(") return undefined;
  const end = brackets.paren.get(close + 1);
  if (end === undefined) return undefined;
  return { token: { kind: "plain", text: line.slice(at, end + 1) }, end: end + 1 };
}

function markdownLinkAt(line: string, at: number, state: PostState): Found | undefined {
  if (line[at] !== "[") return undefined;
  let close = at + 1;
  while (close < line.length && line[close] !== "[" && line[close] !== "]") close += 1;
  if (line[close] !== "]" || line[close + 1] !== "(") return undefined;
  let end = close + 2;
  let nested = false;
  for (; ; end += 1) {
    const char = line[end];
    if (char === undefined || whiteSpace.test(char) || stopsMarkdownUrl.has(char)) return undefined;
    if (char === "(") {
      if (nested) return undefined;
      nested = true;
    } else if (char === ")") {
      if (!nested) break;
      nested = false;
    }
  }
  const source = line.slice(at, end + 1);
  const label = line.slice(at + 1, close);
  const url = line.slice(close + 2, end);
  if (label.length === 0 || !httpsPrefix.test(url) || unsafeInLink.test(url)) return { token: { kind: "plain", text: source }, end: end + 1 };
  return { token: countedLink(state, url, label, source), end: end + 1 };
}

function angleAt(line: string, at: number, state: PostState): Found | undefined {
  if (line[at] !== "<") return undefined;
  if (line.startsWith("<https://", at)) {
    let end = at + 1;
    let depth = 1;
    let nested = false;
    while (end < line.length && depth > 0) {
      if (line[end] === "<") {
        depth += 1;
        nested = true;
      } else if (line[end] === ">") depth -= 1;
      end += 1;
    }
    if (depth !== 0) return nested ? { token: { kind: "plain", text: line.slice(at, end) }, end } : undefined;
    const source = line.slice(at, end);
    if (nested) return { token: { kind: "plain", text: source }, end };
    const inner = line.slice(at + 1, end - 1);
    const bar = inner.indexOf("|");
    const url = unescapeSlackAmp(bar === -1 ? inner : inner.slice(0, bar));
    if ([...url].some((char) => isSpace(char))) return { token: { kind: "plain", text: source }, end };
    return { token: countedLink(state, url, bar === -1 ? undefined : unescapeSlackAmp(inner.slice(bar + 1)), source), end };
  }
  let close = at + 1;
  while (close < line.length && line[close] !== "<" && line[close] !== ">") close += 1;
  if (line[close] !== ">") return undefined;
  const inner = line.slice(at + 1, close);
  if (!userMention.test(inner)) return undefined;
  const source = line.slice(at, close + 1);
  const end = close + 1;
  const user = inner.slice(1);
  if (!state.mentions.has(user) && state.mentions.size >= postMentionLimit) return { token: { kind: "plain", text: source }, end };
  state.mentions.add(user);
  return { token: { kind: "slack", text: source }, end };
}

function bareLinkAt(line: string, at: number, state: PostState): Found | undefined {
  if (!line.startsWith("https://", at) || (at > 0 && wordBeforeLink.test(line[at - 1] ?? ""))) return undefined;
  let end = at;
  let opened = 0;
  for (; !endsLink(line[end]); end += 1) {
    if (line[end] === "(") opened += 1;
    else if (line[end] === ")") {
      if (opened === 0) break;
      opened -= 1;
    }
  }
  while (end > at && trailingPunctuation.has(line[end - 1] ?? "")) end -= 1;
  if (end - at <= "https://".length) return undefined;
  const url = line.slice(at, end);
  return { token: countedLink(state, url, undefined, url), end };
}

function inlineTokens(line: string, state: PostState) {
  const tokens: Token[] = [];
  const ticks = line.includes("`") ? backtickPairs(line) : new Map<number, number>();
  const images = line.includes("![") ? { square: bracketEnds(line, "[", "]"), paren: bracketEnds(line, "(", ")") } : undefined;
  let textStart = 0;
  let at = 0;
  while (at < line.length) {
    const found = codeSpanAt(line, at, ticks) ?? imageAt(line, at, images) ?? markdownLinkAt(line, at, state) ?? angleAt(line, at, state) ?? bareLinkAt(line, at, state);
    if (!found) {
      at += 1;
      continue;
    }
    if (at > textStart) tokens.push({ kind: "text", text: line.slice(textStart, at), at: textStart });
    tokens.push(found.token);
    at = textStart = found.end;
  }
  if (line.length > textStart) tokens.push({ kind: "text", text: line.slice(textStart), at: textStart });
  return tokens;
}

function pairedDelimiters(tokens: readonly Token[], line: string, bold: string) {
  const swaps = new Map<number, Swap>();
  const open: Record<Delimiter, number | undefined> = { "*": undefined, "~": undefined };
  let singleStar: number | undefined;
  for (const token of tokens) {
    if (token.kind !== "text") continue;
    for (let offset = 0; offset < token.text.length; offset += 1) {
      const at = token.at + offset;
      const char = line[at];
      if (bold === "" && char === "*" && line[at - 1] !== "*" && line[at + 1] !== "*") {
        if (singleStar !== undefined && !isSpace(line[at - 1])) {
          swaps.set(singleStar, { width: 1, swap: "" }).set(at, { width: 1, swap: "" });
          singleStar = undefined;
        } else if (!isSpace(line[at + 1])) singleStar = at;
        continue;
      }
      if ((char !== "*" && char !== "~") || line[at + 1] !== char || line[at - 1] === char || line[at + 2] === char) continue;
      const pending = open[char];
      if (pending !== undefined && !isSpace(line[at - 1])) {
        const swap = char === "*" ? bold : "~";
        swaps.set(pending, { width: 2, swap }).set(at, { width: 2, swap });
        open[char] = undefined;
      } else if (!isSpace(line[at + 2])) open[char] = at;
      offset += 1;
    }
  }
  return swaps;
}

function renderInline(line: string, state: PostState, bold: string) {
  const tokens = inlineTokens(line, state);
  const swaps = pairedDelimiters(tokens, line, bold);
  let rendered = "";
  for (const token of tokens) {
    if (token.kind === "slack") rendered += token.text;
    else if (token.kind === "plain") rendered += slackText(token.text);
    else {
      let chunkStart = 0;
      for (let offset = 0; offset < token.text.length; offset += 1) {
        const swap = swaps.get(token.at + offset);
        if (swap === undefined) continue;
        rendered += slackText(token.text.slice(chunkStart, offset)) + swap.swap;
        offset += swap.width - 1;
        chunkStart = offset + 1;
      }
      rendered += slackText(token.text.slice(chunkStart));
    }
  }
  return rendered;
}

function headingOf(line: string) {
  let level = 0;
  while (line[level] === "#") level += 1;
  if (level === 0 || level > 6 || (line[level] !== " " && line[level] !== "\t")) return undefined;
  const body = line.slice(level).trim();
  return body.length === 0 ? undefined : body;
}

function bulletOf(line: string) {
  let indent = 0;
  while (indent <= 8 && (line[indent] === " " || line[indent] === "\t")) indent += 1;
  if (indent > 8 || (line[indent] !== "-" && line[indent] !== "*") || (line[indent + 1] !== " " && line[indent + 1] !== "\t")) return undefined;
  const body = line.slice(indent + 2).trimStart();
  return body.trim().length === 0 ? undefined : { indent: line.slice(0, indent), body };
}

function renderLine(line: string, state: PostState) {
  const heading = headingOf(line);
  if (heading !== undefined) return `*${renderInline(heading, state, "")}*`;
  const bullet = bulletOf(line);
  if (bullet) return `${bullet.indent}• ${renderInline(bullet.body, state, "*")}`;
  return renderInline(line, state, "*");
}

function fenceOpening(line: string) {
  const trimmed = line.trim();
  let length = 0;
  while (trimmed[length] === "`") length += 1;
  return length >= 3 && !trimmed.includes("`", length) ? length : 0;
}

const closesFence = (line: string, length: number) => {
  const trimmed = line.trim();
  return trimmed.length >= length && onlyBackticks.test(trimmed);
};

function formatPost(text: string, state: PostState) {
  const lines: string[] = [];
  let fence = 0;
  for (const line of text.replaceAll("\r\n", "\n").split("\n")) {
    if (fence > 0) {
      const closed = closesFence(line, fence);
      lines.push(closed ? "```" : slackText(breakInnerFences(line)));
      if (closed) fence = 0;
      continue;
    }
    fence = fenceOpening(line);
    lines.push(fence > 0 ? "```" : renderLine(line, state));
  }
  if (fence > 0) lines.push("```");
  return lines.join("\n");
}

export function renderedPost(text: string, hosts: readonly string[] = defaultLinkHosts) {
  if (text.trim().length === 0) return undefined;
  const state: PostState = { allowsLink: allowsLinkTo(hosts), links: 0, linkLimit: postLinkLimit, mentions: new Set() };
  const rendered = formatPost(text, state);
  return rendered.length <= postLengthLimit ? { text: rendered, mentions: [...state.mentions] } : undefined;
}

export const renderPost = (text: string, hosts: readonly string[] = defaultLinkHosts) => renderedPost(text, hosts)?.text;

export function inspectPost(text: string): { mrkdwn: string; urls: string[] } | undefined {
  if (text.trim().length === 0) return undefined;
  const urls: string[] = [];
  const mrkdwn = formatPost(text, {
    allowsLink: () => true,
    links: 0,
    linkLimit: Number.POSITIVE_INFINITY,
    mentions: new Set(),
    onLink: (raw, href) => {
      urls.push(raw);
      if (href !== raw) urls.push(href);
    },
  });
  return { mrkdwn, urls };
}
