export type Message = { user: string; ts: string; text: string; files?: Array<{ id: string; title?: string; filetype?: string; permalink?: string }>; reactions?: Array<{ name: string; users: string[] }> };
type Envelope = Record<string, unknown>;

export function startSlackStub(thread: Message[], ownerId: string, appTokens?: Set<string>, channel = "C1") {
  const calls: Array<{ method: string; args: Record<string, string>; token: string | null }> = [];
  const failing = new Set<string>();
  const stalled = new Map<string, Promise<void>>();
  const acked: string[] = [];
  const sockets: Array<{ send(text: string): void; close(): void }> = [];
  const waiters: Array<{ until: () => boolean; resolve: () => void }> = [];
  const settle = () => waiters.splice(0).forEach((waiter) => (waiter.until() ? waiter.resolve() : waiters.push(waiter)));
  const server = Bun.serve({
    port: 0,
    async fetch(request, server) {
      const url = new URL(request.url);
      if (url.pathname === "/socket") return server.upgrade(request) ? undefined : new Response(null, { status: 400 });
      const method = url.pathname.replace(/^\/api\//, "");
      const args = Object.fromEntries(new URLSearchParams(await request.text()));
      calls.push({ method, args, token: request.headers.get("authorization") });
      queueMicrotask(settle);
      const stall = stalled.get(method);
      stalled.delete(method);
      await stall;
      if (failing.has(method)) return Response.json({ ok: false, error: "fatal_error" });
      if (method === "apps.connections.open") {
        const token = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
        return Response.json(!appTokens || appTokens.has(token) ? { ok: true, url: `ws://127.0.0.1:${server.port}/socket` } : { ok: false, error: "invalid_auth" });
      }
      if (method === "auth.test") return Response.json({ ok: true, user_id: ownerId, team_id: "T0TEAM" });
      if ((method === "reactions.get" || method === "conversations.replies") && args.channel !== channel) return Response.json({ ok: false, error: "channel_not_found" });
      if (method === "reactions.get") {
        const message = thread.find((candidate) => candidate.ts === args.timestamp);
        if (!message) return Response.json({ ok: false, error: "message_not_found" });
        const reactions = (message.reactions ?? []).filter((reaction) => reaction.users.length).map((reaction) => ({ ...reaction, users: args.full === "true" ? reaction.users : reaction.users.slice(0, 1), count: reaction.users.length }));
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
      if (method === "chat.getPermalink") return Response.json({ ok: true, permalink: `https://example.slack.com/archives/${args.channel}/p${args.message_ts}` });
      if (method === "users.info") return Response.json({ ok: true, user: { real_name: args.user === ownerId ? "Nora" : "Sam" } });
      return Response.json({ ok: true });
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
    stall(name: string) {
      let release = () => {};
      stalled.set(name, new Promise<void>((resolve) => (release = resolve)));
      return () => release();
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
    connected(count = 1) {
      return this.until(() => sockets.length >= count);
    },
    stop: () => void server.stop(true),
  };
}
