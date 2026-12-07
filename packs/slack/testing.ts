import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openRoute } from "../mcp-gateway/lib/route.ts";
export type Message = { user: string; ts: string; text: string; edited?: { user: string; ts: string }; files?: Array<{ id: string; title?: string; filetype?: string; permalink?: string }>; reactions?: Array<{ name: string; users: string[] }> };
type Envelope = Record<string, unknown>;

const modeledReads = new Set(["auth.test", "reactions.get", "conversations.replies", "chat.getPermalink", "users.info"]);

export const failedAnswersNaming = (code: string): Array<[string, () => Response]> => [
  [`HTTP 503 with a JSON ${code}`, () => Response.json({ ok: false, error: code }, { status: 503 })],
  [`${code} as a one-element array`, () => Response.json({ ok: false, error: [code] })],
  [`HTTP 200 with ${code} and no ok`, () => Response.json({ error: code })],
  [`malformed JSON that names ${code}`, () => new Response(`{"ok":false,"error":${code}}`, { headers: { "content-type": "application/json" } })],
];

export function startSlackStub(thread: Message[], ownerId: string, appTokens?: Set<string>, userToken?: string, team = "T0TEAM") {
  const calls: Array<{ method: string; args: Record<string, string>; token: string | null }> = [];
  const failing = new Map<string, string>();
  const answering = new Map<string, (args: Record<string, string>) => Response | undefined>();
  const stalled = new Map<string, Promise<void>>();
  const held = new Map<string, Promise<void>>();
  const acked: string[] = [];
  const sockets: Array<{ send(text: string): void; close(): void }> = [];
  const waiters: Array<{ until: () => boolean; resolve: () => void }> = [];
  const settle = () => waiters.splice(0).forEach((waiter) => (waiter.until() ? waiter.resolve() : waiters.push(waiter)));
  const server = Bun.serve({
    port: 0,
    async fetch(request, server) {
      const respond = async (): Promise<Response | undefined> => {
        const url = new URL(request.url);
        if (url.pathname === "/socket") return server.upgrade(request) ? undefined : new Response(null, { status: 400 });
        const method = url.pathname.replace(/^\/api\//, "");
        const args = Object.fromEntries(new URLSearchParams(await request.text()));
        calls.push({ method, args, token: request.headers.get("authorization") });
        queueMicrotask(settle);
        const stall = stalled.get(method);
        stalled.delete(method);
        await stall;
        const answer = answering.get(method)?.(args);
        if (answer) return answer;
        if (failing.has(method)) return Response.json({ ok: false, error: failing.get(method) });
        if (!request.headers.get("authorization")?.startsWith("Bearer ")) return Response.json({ ok: false, error: "not_authed" });
        if (userToken && method !== "apps.connections.open" && request.headers.get("authorization") !== `Bearer ${userToken}`) return Response.json({ ok: false, error: "invalid_auth" });
        if (method === "apps.connections.open") {
          const token = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
          return Response.json(!appTokens || appTokens.has(token) ? { ok: true, url: `ws://127.0.0.1:${server.port}/socket` } : { ok: false, error: "invalid_auth" });
        }
        if (method === "auth.test") return Response.json({ ok: true, user_id: ownerId, team_id: team }, { headers: { "x-oauth-scopes": "reactions:read" } });
        if ((method === "reactions.get" || method === "conversations.replies" || method.startsWith("reactions.")) && args.channel !== "C1") return Response.json({ ok: false, error: "channel_not_found" });
        if (method === "reactions.get") {
          const message = thread.find((candidate) => candidate.ts === args.timestamp);
          if (!message) return Response.json({ ok: false, error: "message_not_found" });
          const reactions = (message.reactions ?? []).filter((reaction) => reaction.users.length).map((reaction) => ({ ...reaction, users: args.full === "true" ? reaction.users : [...new Set([reaction.users[0]!, ...reaction.users.filter((user) => user === ownerId)])], count: reaction.users.length }));
          return Response.json({ ok: true, type: "message", channel: args.channel, message: { type: "message", ...message, thread_ts: thread[0]!.ts, ...(reactions.length ? { reactions } : {}) } });
        }
        if (method === "conversations.replies") {
          const [parent, ...replies] = thread.map((message) => ({ ...message, thread_ts: thread[0]!.ts }));
          const reply = replies.find((message) => message.ts === args.ts);
          if (reply) return Response.json({ ok: true, messages: [reply] });
          if (parent?.ts !== args.ts) return Response.json({ ok: false, error: "thread_not_found" });
          const after = (ts: string, bound?: string) => !bound || (args.inclusive === "true" ? Number(ts) >= Number(bound) : Number(ts) > Number(bound));
          const before = (ts: string, bound?: string) => !bound || (args.inclusive === "true" ? Number(ts) <= Number(bound) : Number(ts) < Number(bound));
          const found = [parent, ...replies.filter((message) => after(message.ts, args.oldest) && before(message.ts, args.latest))];
          return Response.json({ ok: true, messages: found.slice(0, Number(args.limit ?? found.length)) });
        }
        if (method === "reactions.add" || method === "reactions.remove") {
          const message = thread.find((candidate) => candidate.ts === args.timestamp);
          if (!message) return Response.json({ ok: false, error: "message_not_found" });
          const named = (message.reactions ?? []).find((reaction) => reaction.name === args.name);
          if (method === "reactions.remove" && !named?.users.includes(ownerId)) return Response.json({ ok: false, error: "no_reaction" });
          const others = named?.users.filter((user) => user !== ownerId) ?? [];
          const users = method === "reactions.add" ? [...others, ownerId] : others;
          message.reactions = [...(message.reactions ?? []).filter((reaction) => reaction.name !== args.name), ...(users.length ? [{ name: args.name!, users }] : [])];
          return Response.json({ ok: true });
        }
        if (method === "chat.getPermalink") return Response.json({ ok: true, permalink: `https://example.slack.com/archives/${args.channel}/p${args.message_ts}` });
        if (method === "users.info") return Response.json({ ok: true, user: { real_name: args.user === ownerId ? "Nora" : "Sam" } });
        return Response.json({ ok: true });
      };
      const response = await respond();
      const method = new URL(request.url).pathname.replace(/^\/api\//, "");
      const hold = held.get(method);
      held.delete(method);
      await hold;
      return response;
    },
    websocket: {
      open(socket) {
        sockets.push(socket);
        socket.send(JSON.stringify({ type: "hello" }));
        queueMicrotask(settle);
      },
      message(_socket, raw) {
        acked.push(JSON.parse(String(raw)).envelope_id);
        settle();
      },
    },
  });
  let id = 0;
  return {
    base: `http://127.0.0.1:${server.port}/api`,
    calls,
    acked,
    failing,
    answering,
    stall(name: string) {
      const { promise, resolve } = Promise.withResolvers<void>();
      stalled.set(name, promise);
      return () => resolve();
    },
    hold(name: string) {
      const { promise, resolve } = Promise.withResolvers<void>();
      held.set(name, promise);
      return () => resolve();
    },
    send(event: Envelope) {
      const envelope_id = `envelope-${++id}`;
      sockets.at(-1)!.send(JSON.stringify({ type: "events_api", envelope_id, payload: { event } }));
      return envelope_id;
    },
    until(check: () => boolean) {
      return new Promise<void>((resolve) => {
        waiters.push({ until: check, resolve });
        settle();
      });
    },
    method: (name: string) => calls.filter((call) => call.method === name),
    notReads: () => calls.map((call) => call.method).filter((method) => !modeledReads.has(method)),
    connected(count = 1) {
      return this.until(() => sockets.length >= count);
    },
    stop: () => void server.stop(true),
  };
}

const searchArgs: Record<string, string | string[]> = {
  channel_types: "string", content_types: "string", context_channel_id: "string", cursor: "string", limit: "integer", after: "string", before: "string", include_bots: "boolean",
  sort: ["score", "timestamp"], sort_dir: ["asc", "desc"], response_format: ["detailed", "concise"], include_context: "boolean", max_context_length: "integer", only_my_channels: "boolean",
  keywords: "array", filters: "string", natural_language_query: "string",
};
const typeOf = (value: unknown) => (Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value);
const fitsSearch = ([name, value]: [string, unknown]) => {
  const wanted = searchArgs[name];
  return Array.isArray(wanted) ? wanted.includes(value as string) : wanted === typeOf(value);
};
export const searchTypes = { publicTypes: "public_channel", privateTypes: "private_channel,im,mpim", nextPage: "Q1VSUkVOVF9QQUdFOjI=" };
export const recordedAnswer = (name: string) => (JSON.parse(readFileSync(join(import.meta.dir, "fixtures/mcp", `${name}.json`), "utf8")) as { body: string }).body;

export type SlackGateway = ReturnType<typeof startSlackGateway>;

export function startSlackGateway() {
  const { publicTypes, privateTypes } = searchTypes;
  const key = "gateway-key";
  const searches: Array<Record<string, any>> = [];
  const answers: Record<string, string[]> = { [publicTypes]: [recordedAnswer("search-public-page-1"), recordedAnswer("search-public-page-2")], [privateTypes]: [recordedAnswer("search-private")] };
  const failing = new Set<string>();
  const sessions = new Set<string>();
  let held: Promise<void> | undefined;
  const reached: Array<() => void> = [];
  const sse = (id: number | undefined, result: unknown) => new Response(`event: message\ndata: ${JSON.stringify({ result, jsonrpc: "2.0", id })}\n\n`, { headers: { "content-type": "text/event-stream" } });
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/mcphub/mcp/hedge") return new Response(null, { status: 404 });
      if (request.headers.get("authorization") !== `Bearer ${key}`) return new Response(null, { status: 401 });
      const session = request.headers.get("mcp-session-id") ?? "";
      if (request.method === "DELETE") return new Response(null, { status: sessions.delete(session) ? 200 : 404 });
      const body = (await request.json()) as { id?: number; method: string; params?: { name: string; arguments: Record<string, any> } };
      if (body.method === "initialize") {
        const id = crypto.randomUUID();
        sessions.add(id);
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }, { headers: { "mcp-session-id": id } });
      }
      if (!sessions.has(session)) return new Response(null, { status: 404 });
      if (body.method !== "tools/call") return new Response(null, { status: 202 });
      const { name, arguments: args } = body.params!;
      searches.push(args);
      reached.splice(0).forEach((resolve) => resolve());
      await held;
      const misfit = Object.entries(args).find((arg) => !fitsSearch(arg));
      const unasked = !["filters", "keywords", "natural_language_query"].some((arg) => arg in args);
      const refused = name !== "slack-slack_search_public_and_private" ? `Tool not found: ${name}` : misfit ? `Invalid arguments: ${misfit[0]}` : unasked ? "Give filters, keywords or a natural language query." : undefined;
      const pages = answers[args.channel_types];
      const page = args.cursor === undefined ? 0 : (pages ?? []).findIndex((body) => body.includes(`cursor \`${args.cursor}\``)) + 1 || -1;
      const text = refused ?? (failing.has(args.channel_types) ? "channel_not_found: #team-secret-plans" : !pages?.[page] ? `no recorded answer for ${args.channel_types} page ${page}` : undefined);
      if (text) return sse(body.id, { content: [{ type: "text", text }], isError: true });
      return new Response(pages[page]!.replace(/"id":\d+}/, `"id":${body.id}}`), { headers: { "content-type": "text/event-stream" } });
    },
  });
  const url = `http://127.0.0.1:${server.port}`;
  return {
    url, key, answers, failing, searches,
    open: () => openRoute({ gateway: { url, credential: key }, fetch: (input, init) => fetch(input, init) }, "slack", "hedge-mention-pager"),
    polls: () => searches.filter((args) => args.channel_types === publicTypes && args.cursor === undefined),
    reached: () => new Promise<void>((resolve) => reached.push(resolve)),
    openSessions: () => sessions.size,
    hold() {
      const { promise, resolve } = Promise.withResolvers<void>();
      held = promise;
      return () => ((held = undefined), resolve());
    },
    stop: () => void server.stop(true),
  };
}

export const recordedThread = () => (JSON.parse(readFileSync(join(import.meta.dir, "fixtures/mcp/read-thread.json"), "utf8")) as { text: string }).text;

export const profileAnswer = (user: string) => (JSON.parse(readFileSync(join(import.meta.dir, "fixtures/mcp/profile-self.json"), "utf8")) as { text: string }).text.replace("User ID: U0OWNER", `User ID: ${user}`);

export function threadAnswer([parent, ...replies]: Message[]): string {
  const said = (message: Message, heading: string) => [heading, `From: Person ${message.user} <${message.user.toLowerCase()}@example> (${message.user})`, "Time: 2026-11-24 10:00:00 CET", `Message TS: ${message.ts}`, ...message.text.split("\n").map((line) => `> ${line}`), ""];
  const lines = [...said(parent!, "=== THREAD PARENT MESSAGE ==="), ...(replies.length ? [`=== THREAD REPLIES (${replies.length} total) ===`, "", ...replies.flatMap((reply, at) => said(reply, `--- Reply ${at + 1} of ${replies.length} ---`))] : [])];
  return JSON.stringify({ messages: lines.join("\n"), pagination_info: "There are no more messages in this thread.\n" });
}

const readArgs: Record<string, string> = { channel_id: "string", message_ts: "string", limit: "integer", cursor: "string" };

export function startThreadGateway(threads: Record<string, Message[]>, signedIn = "U0OWNER") {
  const key = "gateway-key";
  const person = { signedIn, answer: undefined as string | undefined, session: true, afterRead: undefined as string | undefined, reading: undefined as ((id?: number) => Response) | undefined };
  const tools: Array<[string, string]> = [];
  const reads: Array<Record<string, unknown>> = [];
  const failing = new Map<string, string>();
  const paged = new Set<string>();
  const sessions = new Set<string>();
  const closes = { count: 0, waiters: [] as Array<() => void> };
  const sse = (id: number | undefined, result: unknown) => new Response(`event: message\ndata: ${JSON.stringify({ result, jsonrpc: "2.0", id })}\n\n`, { headers: { "content-type": "text/event-stream" } });
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/mcphub/mcp/hedge") return new Response(null, { status: 404 });
      if (request.headers.get("authorization") !== `Bearer ${key}`) return new Response(null, { status: 401 });
      const session = request.headers.get("mcp-session-id") ?? "";
      if (request.method === "DELETE") {
        const known = sessions.delete(session);
        closes.count += known ? 1 : 0;
        closes.waiters.splice(0).forEach((wake) => wake());
        return new Response(null, { status: known ? 200 : 404 });
      }
      const body = (await request.json()) as { id?: number; method: string; params?: { name: string; arguments: Record<string, unknown> } };
      if (body.method === "initialize") {
        const id = crypto.randomUUID();
        sessions.add(id);
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }, { headers: person.session ? { "mcp-session-id": id } : {} });
      }
      if (person.session && !sessions.has(session)) return new Response(null, { status: 404 });
      if (body.method !== "tools/call") return new Response(null, { status: 202 });
      const { name, arguments: args } = body.params!;
      tools.push([name, session]);
      if (name === "slack-slack_read_user_profile" && !Object.keys(args).length) return sse(body.id, { content: [{ type: "text", text: person.answer ?? profileAnswer(person.signedIn) }], isError: false });
      reads.push(args);
      if (name === "slack-slack_read_thread" && person.reading) return person.reading(body.id);
      if (person.afterRead) person.signedIn = person.afterRead;
      const misfit = Object.entries(args).find(([arg, value]) => readArgs[arg] !== typeOf(value));
      const thread = threads[`${args.channel_id}:${args.message_ts}`];
      const refused = name !== "slack-slack_read_thread" ? `Tool not found: ${name}` : misfit ? `Invalid arguments: ${misfit[0]}` : failing.get(String(args.channel_id)) ?? (thread ? undefined : "thread_not_found");
      if (refused) return sse(body.id, { content: [{ type: "text", text: refused }], isError: true });
      const answer = threadAnswer(thread!);
      const text = paged.has(String(args.channel_id)) ? JSON.stringify({ ...JSON.parse(answer), pagination_info: "There are more messages in this thread. To view the next page, use cursor: `cursor-1`\n" }) : answer;
      return sse(body.id, { content: [{ type: "text", text }], isError: false });
    },
  });
  const url = `http://127.0.0.1:${server.port}`;
  return {
    url, key, reads, failing, paged, person, tools,
    closed: (count: number) => new Promise<void>(function wait(resolve) { if (closes.count >= count) resolve(); else closes.waiters.push(() => wait(resolve)); }),
    open: () => openRoute({ gateway: { url, credential: key }, fetch: (input, init) => fetch(input, init) }, "slack", "hedge-slack-trigger"),
    fetch: (input: string | URL | Request, init?: RequestInit) => fetch(String(input instanceof Request ? input.url : input).replace("http://127.0.0.1:3317", url), init),
    client: (home: string) => {
      mkdirSync(join(home, ".config/hedge"), { recursive: true, mode: 0o700 });
      writeFileSync(join(home, ".config/hedge/mcphub.client.json"), JSON.stringify({ baseUrl: "http://127.0.0.1:3317/mcphub", token: key }), { mode: 0o600 });
    },
    stop: () => void server.stop(true),
  };
}
