const hop = ["host", "connection", "content-length", "transfer-encoding", "accept-encoding"];

/** Passes model calls from a container without a network to the model API. The key stays on this side of the socket. */
export function hostRelay(socket: string, upstream: string, key: string) {
  // Bun closes a request that is quiet for 10 seconds, and a model can think for longer. Its types miss this option for sockets.
  const patient: object = { idleTimeout: 0 };
  return Bun.serve({
    ...patient,
    unix: socket,
    async fetch(request) {
      const { pathname, search } = new URL(request.url);
      if (request.method !== "POST" || !/^\/v1\/messages(\/count_tokens)?$/.test(pathname)) return new Response("not a model call", { status: 403 });
      const headers = new Headers(request.headers);
      for (const name of [...hop, "authorization", "x-api-key"]) headers.delete(name);
      headers.set("x-api-key", key);
      headers.set("authorization", `Bearer ${key}`);
      const answer = await fetch(upstream.replace(/\/$/, "") + pathname + search, { method: "POST", headers, body: await request.arrayBuffer(), signal: request.signal, redirect: "manual" });
      if (answer.status >= 300 && answer.status < 400) return new Response("the model API sent a redirect", { status: 502 });
      const reply = new Headers(answer.headers);
      for (const name of ["content-encoding", "content-length", "transfer-encoding"]) reply.delete(name);
      return new Response(answer.body, { status: answer.status, headers: reply });
    },
  });
}

if (import.meta.main) {
  Bun.serve({
    hostname: "127.0.0.1", port: 8317, idleTimeout: 0,
    fetch: async (request) => {
      const { pathname, search } = new URL(request.url);
      const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
      return fetch(`http://relay${pathname}${search}`, { unix: "/run/eval/model.sock", method: request.method, headers: request.headers, body });
    },
  });
}
