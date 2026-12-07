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

export const recordedAnswer = (name: string) => JSON.parse(readFileSync(join(import.meta.dir, "fixtures/mcp", `${name}.json`), "utf8")) as { request: { tool: string; args: Record<string, unknown> }; body: string };
export const recordedText = (name: string) => {
  const data = recordedAnswer(name).body.split("\n").find((line) => line.startsWith("data: "))!;
  return (JSON.parse(data.slice("data: ".length)) as { result: { content: Array<{ text: string }>; isError?: boolean } }).result;
};

export type SlackPerson = { name: string; email?: string; title?: string; bot?: true };
export type SlackChannel = { name?: string; kind: "public" | "private" | "im" | "mpim"; members?: string[] };
export type SlackPost = { channel: string; user: string; ts: string; text: string; threadTs?: string; unindexed?: true };

const toolArgs: Record<string, Record<string, string | string[]>> = {
  slack_search_public_and_private: {
    channel_types: "string", content_types: "string", context_channel_id: "string", cursor: "string", limit: "integer", after: "string", before: "string", include_bots: "boolean",
    sort: ["score", "timestamp"], sort_dir: ["asc", "desc"], response_format: ["detailed", "concise"], include_context: "boolean", max_context_length: "integer", only_my_channels: "boolean",
    keywords: "array", filters: "string", natural_language_query: "string",
  },
  slack_read_thread: { channel_id: "string", message_ts: "string", cursor: "string", limit: "integer", oldest: "string", latest: "string", response_format: ["detailed", "concise"] },
  slack_read_channel: { channel_id: "string", cursor: "string", limit: "integer", oldest: "string", latest: "string", response_format: ["detailed", "concise"] },
  slack_read_user_profile: { user_id: "string", include_locale: "boolean", response_format: ["detailed", "concise"] },
};
const typeOf = (value: unknown) => (Array.isArray(value) ? "array" : Number.isInteger(value) ? "integer" : typeof value);
const fits = (tool: string) => ([name, value]: [string, unknown]) => {
  const wanted = toolArgs[tool]![name];
  return Array.isArray(wanted) ? wanted.includes(value as string) : wanted === typeOf(value);
};
const berlin = new Intl.DateTimeFormat("en-GB", { timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23", timeZoneName: "short" });
const timeOf = (ts: string) => {
  const part = Object.fromEntries(berlin.formatToParts(new Date(Number(ts) * 1000)).map(({ type, value }) => [type, value]));
  return `${part.year}-${part.month}-${part.day} ${part.hour}:${part.minute}:${part.second} ${part.timeZoneName}`;
};
const quoted = (text: string) => text.split("\n").map((line) => (line ? `> ${line}` : ">")).join("\n");
const cursorOf = (ts: string) => btoa(`next_ts:${ts.replace(".", "")}`);
const byTs = (a: SlackPost, b: SlackPost) => Number(a.ts) - Number(b.ts);
const failure = (text: string, structuredContent?: unknown) => ({ content: [{ type: "text", text }], isError: true, ...(structuredContent === undefined ? {} : { structuredContent }) });
const channelNotFound = "execution_failed: channel_not_found\n\nThe channel could not be found. It may not exist, may be in a different workspace than your app is installed on, or your app may lack permission to access it. Verify the channel ID is correct and belongs to a workspace where your app is installed. Do not retry with the same channel ID unless the underlying issue is resolved.";
const answer = (text: unknown) => ({ content: [{ type: "text", text: JSON.stringify(text) }] });

export function slackWorkspace() {
  const people: Record<string, SlackPerson> = {};
  const channels: Record<string, SlackChannel> = {};
  const posts: SlackPost[] = [];
  let caller: string | undefined;
  const person = (id: string) => people[id] ?? { name: id };
  const emailOf = (id: string) => person(id).email ?? `${person(id).name.replace(/ Example$/, "").replace(/^-/, "").toLowerCase().replace(/ /g, "-")}@example`;
  const named = (text: string) => text.replace(/<@([UW][A-Z0-9]+)>/g, (_, id: string) => `<@${id}|${person(id).name}>`);
  const isReply = (post: SlackPost) => post.threadTs !== undefined && post.threadTs !== post.ts;
  const repliesTo = (post: SlackPost) => posts.filter((reply) => reply.channel === post.channel && reply.threadTs === post.ts && isReply(reply)).sort(byTs);
  const channelLine = (id: string, form: "search" | "read") => {
    const channel = channels[id] ?? { kind: "public", name: id.toLowerCase() };
    const direct = channel.kind === "im" || channel.kind === "mpim";
    const label = direct ? "DM" : `#${channel.name}`;
    if (form === "read") return `Channel: ${label} (${id})`;
    return [`Channel: ${label} (ID: ${id})`, ...(direct && channel.members ? [`Participants: ${channel.members.map((member) => `${person(member).name} (ID: ${member})`).join(", ")}`] : [])].join("\n");
  };
  const permalinkOf = (post: SlackPost) => `https://example.slack.com/archives/${post.channel}/p${post.ts.replace(".", "")}${isReply(post) || repliesTo(post).length ? `?thread_ts=${post.threadTs ?? post.ts}&cid=${post.channel}` : ""}`;

  function search(args: Record<string, any>) {
    const mention = /^mentions:<@([UW][A-Z0-9]+)>$/.exec(args.filters ?? "")?.[1];
    const from = /^from:<@([UW][A-Z0-9]+)> in:<#([A-Z0-9]+)>$/.exec(args.filters ?? "");
    if (!mention && !from) return failure(`no fake search for ${args.filters}`);
    const types = args.channel_types ? String(args.channel_types).split(",") : ["public_channel", "private_channel", "im", "mpim"];
    const kindOf = (post: SlackPost) => ({ public: "public_channel", private: "private_channel", im: "im", mpim: "mpim" })[(channels[post.channel] ?? { kind: "public" }).kind];
    const found = posts
      .filter((post) => !post.unindexed)
      .filter((post) => (mention ? post.text.includes(`<@${mention}>`) && types.includes(kindOf(post)) : post.user === from![1] && post.channel === from![2]))
      .filter((post) => args.after === undefined || Number(post.ts) > Number(args.after))
      .sort((a, b) => (args.sort_dir === "asc" ? byTs(a, b) : byTs(b, a)));
    const page = args.cursor ? Number(/^CURRENT_PAGE:(\d+)$/.exec(atob(args.cursor))?.[1]) : 1;
    const limit = args.limit ?? 20;
    const shown = found.slice((page - 1) * limit, page * limit);
    const block = (post: SlackPost, at: number) => [
      `### Result ${at + 1} of ${shown.length}`, channelLine(post.channel, "search"),
      person(post.user).bot ? `From: ${person(post.user).name} (ID: ${post.user})  [BOT]` : `From: ${person(post.user).name} <${emailOf(post.user)}> (ID: ${post.user}) `,
      `Time: ${timeOf(post.ts)}`, `Message_ts: ${post.ts}`, ...(repliesTo(post).length ? [`Reply count: ${repliesTo(post).length}`] : []), `Permalink: [link](${permalinkOf(post)})`, "Text: ", quoted(named(post.text)), "", "---", "", "",
    ].join("\n");
    const results = shown.length ? `# Search Results for: \n\n## Messages (${shown.length} results)\n${shown.map(block).join("")}` : "# Search Results for: \n\nNo results found.\n";
    return answer({ results, pagination_info: found.length > page * limit ? `For the next page of results use cursor \`${btoa(`CURRENT_PAGE:${page + 1}`)}\`\n` : "End of results - No more pages available.\n" });
  }

  function thread(args: Record<string, any>) {
    if (!channels[args.channel_id] && !posts.some((post) => post.channel === args.channel_id)) return failure(channelNotFound);
    const parent = posts.find((post) => post.channel === args.channel_id && post.ts === args.message_ts);
    if (!parent) return failure("execution_failed: thread_not_found");
    const replies = isReply(parent) ? [] : repliesTo(parent).reverse();
    const from = args.cursor ? replies.findIndex((reply) => cursorOf(reply.ts) === args.cursor) : 0;
    const shown = replies.slice(from, from + (args.limit ?? 1000)).reverse();
    const next = replies[from + (args.limit ?? 1000)];
    const said = (post: SlackPost) => `From: ${person(post.user).name} <${emailOf(post.user)}> (${post.user})\nTime: ${timeOf(post.ts)}\nMessage TS: ${post.ts}\n${quoted(named(post.text))}\n`;
    const messages = `=== THREAD PARENT MESSAGE ===\n${said(parent)}\n${shown.length ? `=== THREAD REPLIES (${shown.length} total) ===\n\n${shown.map((reply, at) => `--- Reply ${at + 1} of ${shown.length} ---\n${said(reply)}`).join("\n")}` : "No thread messsages\n"}`;
    return answer({ messages, pagination_info: next ? `There are more messages in this thread. To view the next page, use cursor: \`${cursorOf(next.ts)}\`\n` : "There are no more messages in this thread.\n" });
  }

  function history(args: Record<string, any>) {
    if (!channels[args.channel_id] && !posts.some((post) => post.channel === args.channel_id)) return failure(channelNotFound);
    const found = posts
      .filter((post) => post.channel === args.channel_id && !isReply(post))
      .filter((post) => (args.oldest === undefined || Number(post.ts) > Number(args.oldest)) && (args.latest === undefined || Number(post.ts) < Number(args.latest)))
      .sort((a, b) => byTs(b, a));
    const from = args.cursor ? found.findIndex((post) => cursorOf(post.ts) === args.cursor) : 0;
    const limit = args.limit ?? 100;
    const shown = found.slice(from, from + limit);
    const next = found[from + limit];
    const said = (post: SlackPost) => `=== Message from ${person(post.user).name} <${emailOf(post.user)}> (${post.user}) at ${timeOf(post.ts)} === \nMessage TS: ${post.ts}\n${quoted(named(post.text))}`;
    return answer({ messages: `${channelLine(args.channel_id, "read")}\n\n${shown.map(said).join("\n\n")}`, pagination_info: next ? `There are more messages available. To view the next page, use cursor: \`${cursorOf(next.ts)}\`\n` : "There are no more messages available.\n" });
  }

  function profile(args: Record<string, any>) {
    const id = args.user_id ?? caller;
    const found = people[id];
    if (!found) return failure("execution_failed: user_not_found");
    const email = emailOf(id);
    const result = [
      `User ID: ${id}`, `Username: ${email.split("@")[0]}`, `Display Name: ${found.name.split(" ")[0]}`, `Real Name: ${found.name}`, "Pronouns: ", `Title: ${found.title ?? ""}`, `Email: ${email}`,
      "Organization Name: Example Co", "Phone: ", "Status:  ", "Timezone: Europe/Berlin", "Admin: No", "Owner: No", `Bot: ${found.bot ? "Yes" : "No"}`, "Restricted: No", "",
    ].join("\n");
    return { content: [{ type: "text", text: JSON.stringify({ result }) }] };
  }

  const tools: Record<string, (args: Record<string, any>) => { content: Array<{ type: string; text: string }>; isError?: boolean }> = {
    slack_search_public_and_private: search, slack_read_thread: thread, slack_read_channel: history, slack_read_user_profile: profile,
  };
  return {
    people, channels, posts,
    person: (id: string, said: SlackPerson) => void (people[id] = said),
    signIn: (id: string) => void (caller = id),
    channel: (id: string, said: SlackChannel) => void (channels[id] = said),
    post: (said: SlackPost) => (posts.push(said), said),
    answer(tool: string, args: Record<string, unknown>) {
      if (!tools[tool]) return failure(`Tool not found: slack-${tool}`);
      const misfit = Object.entries(args).find((arg) => !fits(tool)(arg));
      return misfit ? failure(`Invalid arguments: ${misfit[0]}`) : tools[tool]!(args);
    },
  };
}

export type SlackWorkspace = ReturnType<typeof slackWorkspace>;
export type SlackGateway = ReturnType<typeof startSlackGateway>;
type Fault = { tool: string; text?: string; structured?: unknown; status?: number; raw?: string; stream?: true; times: number };

export function startSlackGateway(workspace = slackWorkspace()) {
  const key = "gateway-key";
  const calls: Array<{ tool: string; args: Record<string, any> }> = [];
  const faults: Fault[] = [];
  const hooks: Array<(tool: string, args: Record<string, any>) => Promise<string | void> | string | void> = [];
  const deliveries: Array<(tool: string, args: Record<string, any>) => Promise<void> | void> = [];
  const sessions = new Set<string>();
  let opened = 0;
  let held: Promise<void> | undefined;
  const reached: Array<() => void> = [];
  const closers: Array<() => void> = [];
  const sse = (id: number | undefined, result: unknown) => new Response(`event: message\ndata: ${JSON.stringify({ result, jsonrpc: "2.0", id })}\n\n`, { headers: { "content-type": "text/event-stream" } });
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      if (new URL(request.url).pathname !== "/mcphub/mcp/hedge") return new Response(null, { status: 404 });
      if (request.headers.get("authorization") !== `Bearer ${key}`) return new Response(null, { status: 401 });
      const session = request.headers.get("mcp-session-id") ?? "";
      if (request.method === "DELETE") {
        const known = sessions.delete(session);
        closers.splice(0).forEach((resolve) => resolve());
        return new Response(null, { status: known ? 200 : 404 });
      }
      const body = (await request.json()) as { id?: number; method: string; params?: { name: string; arguments: Record<string, any> } };
      if (body.method === "initialize") {
        const id = crypto.randomUUID();
        sessions.add(id);
        opened++;
        return Response.json({ jsonrpc: "2.0", id: body.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }, { headers: { "mcp-session-id": id } });
      }
      if (!sessions.has(session)) return new Response(null, { status: 404 });
      if (body.method !== "tools/call") return new Response(null, { status: 202 });
      const tool = body.params!.name.replace(/^slack-/, "");
      const args = body.params!.arguments;
      calls.push({ tool, args });
      reached.splice(0).forEach((resolve) => resolve());
      await held;
      for (const hook of hooks) {
        const refused = await hook(tool, args);
        if (refused) return sse(body.id, failure(refused));
      }
      const fault = faults.find((each) => each.times > 0 && (each.tool === "*" || each.tool === tool));
      if (fault) {
        fault.times--;
        if (fault.status) return new Response(null, { status: fault.status });
        if (fault.raw !== undefined) return fault.stream ? new Response(`event: message\ndata: ${fault.raw}\n\n`, { headers: { "content-type": "text/event-stream" } }) : new Response(fault.raw, { headers: { "content-type": "application/json" } });
        return sse(body.id, failure(fault.text!, fault.structured));
      }
      if (!body.params!.name.startsWith("slack-")) return sse(body.id, failure(`Tool not found: ${body.params!.name}`));
      const answer = workspace.answer(tool, args);
      for (const deliver of deliveries) await deliver(tool, args);
      return sse(body.id, answer);
    },
  });
  const url = `http://127.0.0.1:${server.port}`;
  return {
    url, key, workspace, calls,
    open: () => openRoute({ gateway: { url, credential: key }, fetch: (input, init) => fetch(input, init) }, "slack", "hedge-mention-pager"),
    fail: (tool: string, text: string, times = 1, structured?: unknown) => void faults.push({ tool, text, times, structured }),
    failHttp: (status: number, times = 1) => void faults.push({ tool: "*", status, times }),
    garble: (raw: string, times = 1, stream?: true) => void faults.push({ tool: "*", raw, times, ...(stream ? { stream } : {}) }),
    heal: () => void faults.splice(0),
    during: (hook: (typeof hooks)[number]) => void hooks.push(hook),
    delivering: (hook: (typeof deliveries)[number]) => void deliveries.push(hook),
    searches: () => calls.filter((call) => call.tool === "slack_search_public_and_private").map((call) => call.args),
    polls: () => calls.filter((call) => call.tool === "slack_search_public_and_private" && call.args.channel_types === "public_channel" && call.args.cursor === undefined),
    reached: () => new Promise<void>((resolve) => reached.push(resolve)),
    closed: () => new Promise<void>((resolve) => closers.push(resolve)),
    openSessions: () => sessions.size,
    opened: () => opened,
    hold() {
      const { promise, resolve } = Promise.withResolvers<void>();
      held = promise;
      return () => ((held = undefined), resolve());
    },
    stop: () => void server.stop(true),
  };
}

export const recordedThread = () => (JSON.parse(readFileSync(join(import.meta.dir, "fixtures/mcp/read-thread.json"), "utf8")) as { text: string }).text;

export const profileAnswer = (user: string) => recordedText("profile-self").content[0]!.text.replace("User ID: U0OWNER", `User ID: ${user}`);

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
