import { parseArgs } from "node:util";
import type { Context } from "../../../src/sdk/index.ts";

export const sourceSecret = "source";

export const usage = `Usage: hedge page --key <key> --title <title> [--description <text>] [--source-url <url>] [--dry-run]
       hedge page --key <key> --resolve [--title <title>] [--dry-run]
       hedge page setup <alert source URL> < <token file>

Sends one alert event to your incident.io HTTP alert source. The alert route on that
source decides who is paged, not this command. Set it up to page only you.

  --key <key>          Deduplication key. Required. The same key never pages twice, so a
                       retry is safe. Use the same key with --resolve to withdraw the page.
  --title <title>      What happened, in a few words. Required unless --resolve.
  --description <text> What to look at, and how to undo it.
  --source-url <url>   A link to the evidence, such as a dashboard.
  --resolve            Sends status "resolved" for --key. The route withdraws the page.
  --dry-run            Checks the input and the saved source, prints the event, sends nothing.

  setup <URL>          Saves the alert source URL and the token on standard input.

A value that starts with a dash goes after an equals sign: --description="-5% errors".

Give each tripwire its own key. On exit 1 or a two-minute timeout, retry once
with the same key. If the workflow is off, skip the retry. Report any remaining
failure to the owner. Resolve the same key when the condition clears or the
owner takes over. Acceptance alone does not confirm delivery.

Each machine sends from its own saved source. With a hub, save it on the hub:
the next hedge apply on each other machine copies it.
It prints the HTTP status and incident.io's answer, never the token or the URL.
Exit 0: incident.io accepted the event. 1: it did not, the source is not set up,
or the page-owner workflow is off. 2: wrong input.`;

const setupLine = "hedge page setup <alert source URL> < <token file>";

type Source = { url: string; token: string };
export type PageEvent = { title: string; status: "firing" | "resolved"; deduplication_key: string; description?: string; source_url?: string; metadata: Record<string, string> };

class InputError extends Error {}

const loopbackHosts = ["127.0.0.1", "localhost", "[::1]"];

function urlProblem(url: string): string | undefined {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return "is not a URL";
  }
  const incident = parsed.protocol === "https:" && parsed.hostname === "api.incident.io" && !parsed.port;
  const loopback = parsed.protocol === "http:" && loopbackHosts.includes(parsed.hostname);
  if (!incident && !loopback) return "is not an https://api.incident.io URL";
  if (parsed.search || parsed.hash || parsed.username || parsed.password) return "has more than a path";
  if (!/^\/v2\/alert_events\/http\/[A-Za-z0-9]+$/.test(parsed.pathname)) return "is not an /v2/alert_events/http/<alert source config id> URL";
  return undefined;
}

function parsedSource(value: string): Source | string {
  let source: Partial<Source>;
  try {
    source = JSON.parse(value);
  } catch {
    return "is not readable";
  }
  if (typeof source?.url !== "string" || typeof source.token !== "string" || !source.token || /\s/.test(source.token)) return "has no URL or no token";
  const problem = urlProblem(source.url);
  if (problem) return `URL ${problem}`;
  return { url: source.url, token: source.token };
}

export async function copiedSourceProblem(value: string): Promise<string | undefined> {
  const parsed = parsedSource(value);
  if (typeof parsed === "string") return `the alert source ${parsed}`;
  return new URL(parsed.url).protocol === "https:" ? undefined : "the alert source is a loopback URL, which on another machine reaches another listener";
}

async function savedSource(ctx: Context): Promise<Source> {
  const saved = await ctx.secrets.read(sourceSecret);
  if (saved === undefined) throw new Error(`no incident.io alert source is saved. Set it up: ${setupLine}`);
  const parsed = parsedSource(saved);
  if (typeof parsed === "string") throw new Error(`the saved alert source ${parsed}. Save it again: ${setupLine}`);
  return parsed;
}

export async function sourceSaved(ctx: Context): Promise<boolean> {
  try {
    return await savedSource(ctx), true;
  } catch {
    return false;
  }
}

const flagOptions = {
  key: { type: "string" },
  title: { type: "string" },
  description: { type: "string" },
  "source-url": { type: "string" },
  resolve: { type: "boolean" },
  "dry-run": { type: "boolean" },
  help: { type: "boolean", short: "h" },
} as const;

type Flags = ReturnType<typeof parseFlags>;

function parseFlags(args: string[]) {
  try {
    return parseArgs({ args, options: flagOptions, strict: true }).values;
  } catch (error) {
    throw new InputError((error as Error).message.replaceAll("\n", " "));
  }
}

function eventOf(flags: Flags): PageEvent {
  const key = flags.key?.trim();
  if (!key) throw new InputError("--key is required, so a retry never pages twice");
  const title = flags.title?.trim() || (flags.resolve ? `Resolved: ${key}` : "");
  if (!title) throw new InputError("--title is required");
  const sourceUrl = flags["source-url"];
  const description = flags.description?.trim();
  return {
    title,
    status: flags.resolve ? "resolved" : "firing",
    deduplication_key: key,
    ...(description ? { description } : {}),
    ...(sourceUrl ? { source_url: sourceUrl } : {}),
    metadata: { sent_by: "hedge page" },
  };
}

function redactor({ url, token }: Source) {
  const secrets = [token, url, url.split("/").at(-1)!].filter((secret) => secret.length >= 4).sort((a, b) => b.length - a.length);
  return (text: string) => secrets.reduce((result, secret) => result.split(secret).join("[redacted]"), text).slice(0, 500);
}

const retry = "Send it again with the same --key: it never pages twice.";

async function send(source: Source, event: PageEvent, ctx: Context): Promise<number> {
  const redact = redactor(source);
  let response: Response;
  try {
    response = await fetch(source.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${source.token}`, "Content-Type": "application/json" },
      body: JSON.stringify(event),
      signal: AbortSignal.timeout(20_000),
    });
  } catch (error) {
    ctx.print(`hedge page: not sent: ${redact((error as Error).message)}. ${retry}`);
    return 1;
  }
  const answer: unknown = await response.json().catch(() => undefined);
  const body: { status?: unknown; message?: unknown; errors?: unknown } = typeof answer === "object" && answer !== null ? answer : {};
  const errors = Array.isArray(body.errors) ? body.errors.map((each) => (each as { message?: unknown } | null)?.message) : [];
  const parts = [body.status, body.message, ...errors].filter((part) => typeof part === "string" || typeof part === "number").map((part) => redact(String(part)));
  const line = `HTTP ${response.status}${parts.length ? `: ${parts.join(": ")}` : ""}`;
  if (response.ok) {
    ctx.print(`hedge page: ${event.status === "resolved" ? "resolved" : "sent"} ${event.deduplication_key}. ${line}`);
    return 0;
  }
  ctx.print(`hedge page: incident.io did not accept the event. ${line}. ${retry}`);
  return 1;
}

async function setup(args: string[], ctx: Context): Promise<number> {
  const [url, ...rest] = args;
  if (!url || rest.length) throw new InputError(`setup takes the alert source URL alone: ${setupLine}`);
  const problem = urlProblem(url);
  if (problem) throw new InputError(`the alert source URL ${problem}`);
  const token = (await new Response(ctx.stdin()).text()).trim();
  if (!token || /\s/.test(token)) throw new InputError("standard input must hold the alert source token alone, on one line");
  await ctx.secrets.write(sourceSecret, `${JSON.stringify({ url, token })}\n`);
  ctx.print('hedge page: saved the alert source. Check it with: hedge page --key setup-check --title "Setup check" --dry-run');
  return 0;
}

export async function page(args: string[], ctx: Context): Promise<number> {
  try {
    if (!args.length) return ctx.print(usage), 2;
    if (args[0] === "setup") return await setup(args.slice(1), ctx);
    const flags = parseFlags(args);
    if (flags.help) return ctx.print(usage), 0;
    const event = eventOf(flags);
    const source = await savedSource(ctx);
    if (!flags["dry-run"]) return await send(source, event, ctx);
    ctx.print("hedge page: dry run, nothing sent. It would POST this to the saved alert source:");
    ctx.print("Authorization: Bearer [redacted]");
    ctx.print(JSON.stringify(event, null, 2));
    return 0;
  } catch (error) {
    ctx.print(`hedge page: ${(error as Error).message}`);
    if (!(error instanceof InputError)) return 1;
    ctx.print("Run hedge page --help for the flags.");
    return 2;
  }
}
