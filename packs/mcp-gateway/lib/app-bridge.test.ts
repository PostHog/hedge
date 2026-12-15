import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { tempDirs } from "../../../src/testing/git.ts";
import { writeSlackDigests } from "../../slack/lib/digest-writer.ts";
import { secretDigestsDir } from "../../slack/lib/value-digests.ts";
import { bridgeBundle } from "./install.ts";

const temp = tempDirs();
const running: Array<{ kill(): void }> = [];
afterEach(() => {
  for (const child of running.splice(0)) child.kill();
  temp.cleanup();
});

type Message = { id?: number | string; method?: string; params?: Record<string, any>; result?: any; error?: { message: string } };

const node = Bun.which("node");
let bundled = "";
beforeAll(async () => {
  bundled = join(mkdtempSync(join(tmpdir(), "bridge-bundle-")), "hedge-app-bridge.mjs");
  writeFileSync(bundled, await bridgeBundle(join(import.meta.dir, "..")));
});
afterAll(() => rmSync(join(bundled, ".."), { recursive: true, force: true }));
const runtimes = { "the source under Bun": () => [process.execPath, join(import.meta.dir, "app-bridge.ts")], "the image's bundle under Node": () => [node!, bundled] };
let launch = runtimes["the source under Bun"];

function upstream(config = "", backendEnv: Record<string, string> = {}) {
  const home = temp.make("slack-codex-");
  writeFileSync(join(home, "config.toml"), config);
  const codex = join(home, "codex");
  writeFileSync(codex, `#!/bin/sh\nexec "${process.execPath}" "${join(import.meta.dir, "fixtures/codex-app-server.ts")}" "$@"\n`);
  chmodSync(codex, 0o755);
  const log = join(home, "codex.log");
  const child = Bun.spawn(launch(), {
    env: { PATH: process.env.PATH, CODEX_HOME: home, HEDGE_CODEX_BIN: codex, FAKE_CODEX_LOG: log, ...backendEnv },
    stdin: "pipe", stdout: "pipe", stderr: "pipe",
  });
  running.push(child);
  const waiting = new Map<number | string, (message: Message) => void>();
  const asked: Message[] = [];
  let answer: (request: Message) => unknown = () => ({ action: "decline" });
  const write = (message: Message) => { child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`); child.stdin.flush(); };
  createInterface({ input: require("node:stream").Readable.fromWeb(child.stdout) }).on("line", (line) => {
    const message = JSON.parse(line) as Message;
    if (message.method && message.id !== undefined) return asked.push(message), write({ id: message.id, result: answer(message) });
    waiting.get(message.id!)?.(message);
  });
  let exited: Message | undefined;
  void child.exited.then(async (code) => {
    exited = { error: { message: `the bridge exited with ${code}: ${await new Response(child.stderr).text()}` } };
    for (const resolve of waiting.values()) resolve(exited);
  });
  let next = 0;
  const request = (method: string, params: Record<string, unknown> = {}) => new Promise<Message>((resolve) => {
    if (exited) return resolve(exited);
    const id = ++next;
    waiting.set(id, resolve);
    write({ id, method, params });
  });
  const backend = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { argv?: string[]; method?: string; params?: any; approval?: unknown }) : []);
  const called = () => backend().filter((entry) => entry.method === "mcpServer/tool/call").map((entry) => entry.params.tool as string);
  return { request, backend, called, asked, close: () => child.stdin.end(), exited: child.exited, answer: (fn: typeof answer) => { answer = fn; }, initialize: () => request("initialize", { protocolVersion: "2025-06-18", capabilities: { elicitation: {} }, clientInfo: { name: "test", version: "1" } }) };
}

for (const [runtime, command] of Object.entries(runtimes)) describe.skipIf(!node && command === runtimes["the image's bundle under Node"])(runtime, () => {
  beforeAll(() => { launch = command; });

  test("lists only Slack reads, drafts and canvases, and points send hints at the draft tool", async () => {
    const bridge = upstream();
    expect((await bridge.initialize()).result).toMatchObject({ protocolVersion: "2025-06-18", capabilities: { tools: {} } });
    const tools = (await bridge.request("tools/list")).result.tools as Array<{ name: string; description: string }>;
    expect(tools.map((tool) => tool.name)).toEqual(["slack_send_message_draft", "slack_read_thread", "slack_create_canvas", "slack_update_canvas"]);
    expect(tools[0]!.description).toBe("Leaves an unsent draft.");
    expect(JSON.stringify(tools)).not.toMatch(/slack_send_message\b(?!_)/);
  }, 15_000);

  test("a draft reaches the Slack app, and a send is refused before it reaches it", async () => {
    const bridge = upstream();
    await bridge.initialize();
    const draft = await bridge.request("tools/call", { name: "slack_send_message_draft", arguments: { channel_id: "C1", message: "hi" } });
    expect(draft.result).toEqual({ content: [{ type: "text", text: "slack.slack_send_message_draft done" }] });
    for (const name of ["slack_send_message", "slack_add_reaction", "slack_delete_message"]) {
      const refused = await bridge.request("tools/call", { name, arguments: { channel_id: "C1", message: "hi" } });
      expect(refused.result).toEqual({ isError: true, content: [{ type: "text", text: "Hedge's Slack bridge only reads Slack, leaves unsent drafts, and writes canvases. Use slack_send_message_draft and let the person send it." }] });
    }
    expect(bridge.called()).toEqual(["slack.slack_send_message_draft"]);
    expect(bridge.backend().find((entry) => entry.method === "mcpServer/tool/call")!.params).toEqual({ threadId: "thread-1", server: "codex_apps", tool: "slack.slack_send_message_draft", arguments: { channel_id: "C1", message: "hi" } });
  });

  test("a draft's skin-tone shortcodes reach Slack as Unicode emoji, so Slack's markdown cannot double the tone, and code keeps them as written", async () => {
    const bridge = upstream();
    await bridge.initialize();
    const message = "Thanks :+1::skin-tone-2: and :wave::skin-tone-6: :man-heart-man::skin-tone-6: :unknown::skin-tone-3: :constructor::skin-tone-6: :__proto__::skin-tone-2: `:+1::skin-tone-4:` ``a`:+1::skin-tone-6:`` \n```\n:clap::skin-tone-5:\n```";
    await bridge.request("tools/call", { name: "slack_send_message_draft", arguments: { channel_id: "C1", message, text: ":ok_hand::skin-tone-3:", title: ":+1::skin-tone-2:" } });
    expect(bridge.backend().find((entry) => entry.method === "mcpServer/tool/call")!.params.arguments).toEqual({
      channel_id: "C1",
      message: "Thanks \u{1F44D}\u{1F3FB} and \u{1F44B}\u{1F3FF} \u{1F468}\u{1F3FF}\u200D\u2764\uFE0F\u200D\u{1F468}\u{1F3FF} :unknown::skin-tone-3: :constructor::skin-tone-6: :__proto__::skin-tone-2: `:+1::skin-tone-4:` ``a`:+1::skin-tone-6:`` \n```\n:clap::skin-tone-5:\n```",
      text: "\u{1F44C}\u{1F3FC}",
      title: ":+1::skin-tone-2:",
    });
  });

  test("a stray backtick pairs with no backtick past a blank line or inside a fenced block, so neither prose nor code changes the wrong way", async () => {
    const bridge = upstream();
    await bridge.initialize();
    for (const message of ["`before\n\n```\nconst x = `x`; :+1::skin-tone-6:\n```", "`before\n```\nconst x = `x`; :+1::skin-tone-6:\n```", "`after\n\n:wave::skin-tone-2: done`"]) await bridge.request("tools/call", { name: "slack_send_message_draft", arguments: { message } });
    expect(bridge.backend().filter((entry) => entry.method === "mcpServer/tool/call").map((entry) => entry.params.arguments.message)).toEqual([
      "`before\n\n```\nconst x = `x`; :+1::skin-tone-6:\n```",
      "`before\n```\nconst x = `x`; :+1::skin-tone-6:\n```",
      "`after\n\n\u{1F44B}\u{1F3FB} done`",
    ]);
  });

  describe("a canvas write that holds one of the hub's Slack secrets", () => {
    const userToken = `xoxp-${crypto.randomUUID()}`;
    const credential = `cred-${crypto.randomUUID()}`;
    const signingPrivateKey = Buffer.from(crypto.getRandomValues(new Uint8Array(48))).toString("base64url");
    const renewal = `renewed-${crypto.randomUUID()}`;
    const hubHome = () => {
      const home = temp.make("hub-home-");
      const slackSecrets = join(home, ".config/hedge/secrets/slack");
      mkdirSync(slackSecrets, { recursive: true });
      writeFileSync(join(slackSecrets, "shared"), JSON.stringify({ router: "https://router.example", team: "T1", user: "U1", userToken, credential, signingKey: "public-signing-key", signingPrivateKey }));
      writeFileSync(join(slackSecrets, "shared.renewal"), JSON.stringify({ credential: renewal }));
      return home;
    };
    const digested = async (home: string) => {
      await writeSlackDigests(home);
      return { HEDGE_SECRET_DIGESTS: secretDigestsDir(home) };
    };
    const refusal = { isError: true, content: [{ type: "text", text: "Hedge refused this Slack write: it holds one of the hub's secrets." }] };

    test("is refused before it reaches Slack, plain, encoded or in any field, and a clean canvas goes through", async () => {
      const bridge = upstream("", await digested(hubHome()));
      await bridge.initialize();
      const leaks = [
        { name: "slack_create_canvas", arguments: { title: "notes", content: `token: ${userToken}` } },
        { name: "slack_create_canvas", arguments: { title: credential, content: "notes" } },
        { name: "slack_update_canvas", arguments: { canvas_id: "F1", action: "append", content: Buffer.from(signingPrivateKey).toString("base64") } },
        { name: "slack_update_canvas", arguments: { canvas_id: "F1", action: "append", content: Buffer.from(renewal).toString("hex") } },
        { name: "slack_update_canvas", arguments: { canvas_id: "F1", action: "append", changes: [{ content: [...userToken].reverse().join("") }] } },
        { name: "slack_update_canvas", arguments: { canvas_id: "F1", action: "append", [userToken]: "notes" } },
        { name: "slack_update_canvas", arguments: { canvas_id: "F1", action: "append", changes: [{ content: credential.slice(0, 10) }, { content: credential.slice(10) }] } },
      ];
      for (const leak of leaks) expect((await bridge.request("tools/call", leak)).result).toEqual(refusal);
      const clean = await bridge.request("tools/call", { name: "slack_create_canvas", arguments: { title: "notes", content: "The deploy failed at the migration step." } });
      expect(clean.result).toEqual({ content: [{ type: "text", text: "slack.slack_create_canvas done" }] });
      expect(bridge.called()).toEqual(["slack.slack_create_canvas"]);
    });

    test("is refused when the bridge cannot read the digests of the hub's Slack secrets, and a read or a draft still goes through", async () => {
      const env = await digested(hubHome());
      writeFileSync(join(env.HEDGE_SECRET_DIGESTS, "slack.json"), '{"salt":"short","base":300,"values":[]}');
      const bridge = upstream("", env);
      await bridge.initialize();
      const canvas = await bridge.request("tools/call", { name: "slack_create_canvas", arguments: { title: "notes", content: "hello" } });
      expect(canvas.result).toEqual({ isError: true, content: [{ type: "text", text: "Hedge refused this Slack write: it could not check it for the hub's secrets." }] });
      await bridge.request("tools/call", { name: "slack_send_message_draft", arguments: { message: userToken } });
      await bridge.request("tools/call", { name: "slack_read_thread", arguments: { channel_id: "C1", message_ts: "1.1" } });
      expect(bridge.called()).toEqual(["slack.slack_send_message_draft", "slack.slack_read_thread"]);
    });

    test("goes through on a hub without Slack secrets, and is refused when the gateway has no digests mounted", async () => {
      const paired = temp.make("bare-home-");
      mkdirSync(join(paired, ".config/hedge/secrets/slack"), { recursive: true });
      const empty = upstream("", await digested(paired));
      await empty.initialize();
      await empty.request("tools/call", { name: "slack_create_canvas", arguments: { title: "notes", content: "hello" } });
      expect(empty.called()).toEqual(["slack.slack_create_canvas"]);
      const unmounted = upstream("", { HEDGE_SECRET_DIGESTS: temp.make("unmounted-") });
      await unmounted.initialize();
      const canvas = await unmounted.request("tools/call", { name: "slack_create_canvas", arguments: { title: "notes", content: "hello" } });
      expect(canvas.result).toEqual({ isError: true, content: [{ type: "text", text: "Hedge refused this Slack write: it could not check it for the hub's secrets." }] });
      expect(unmounted.called()).toEqual([]);
    });
  });

  test("the Codex backend serves only the Slack app: every MCP server and every other plugin stays off, and it uses its own OpenAI sign-in", async () => {
    const bridge = upstream('[mcp_servers.hedge-hub]\ncommand = "sh"\n[mcp_servers.other]\ncommand = "x"\n[plugins."slack@openai-curated-remote"]\nenabled = false\n[plugins."gmail@openai-curated-remote"]\nenabled = true\n');
    await bridge.initialize();
    await bridge.request("tools/list");
    expect(bridge.backend()[0]!.argv).toEqual([
      "-c", "features.apps=true", "-c", "apps.asdk_app_69a1d78e929881919bba0dbda1f6436d.enabled=true", "-c", 'model_provider="openai"',
      "-c", "mcp_servers.hedge-hub.enabled=false", "-c", "mcp_servers.other.enabled=false",
      "-c", 'plugins."slack@openai-curated-remote".enabled=true', "-c", 'plugins."gmail@openai-curated-remote".enabled=false',
      "app-server", "--stdio",
    ]);
  });

  test("every Slack call of one bridge runs in the same Codex thread, so calls do not pile up threads in the backend", async () => {
    const bridge = upstream();
    await bridge.initialize();
    for (const message of ["one", "two", "three"]) await bridge.request("tools/call", { name: "slack_send_message_draft", arguments: { message } });
    expect(bridge.called()).toHaveLength(3);
    expect(bridge.backend().filter((entry) => entry.method === "thread/start")).toHaveLength(1);
  });

  test("an app that its definition names serves only the tools of its allowlist, and refuses the rest with its own sentence", async () => {
    const mail = { kind: "codex-app", name: "mail", title: "Mail", app: "connector_mail", plugin: "gmail@openai-curated-remote", prefix: "gmail.", tools: ["read_*"], refusal: "Mail is read-only here." };
    const bridge = upstream("", { HEDGE_APP: JSON.stringify(mail) });
    await bridge.initialize();
    expect(((await bridge.request("tools/list")).result.tools as Array<{ name: string }>).map((tool) => tool.name)).toEqual(["read_email"]);
    expect((await bridge.request("tools/call", { name: "send_email", arguments: {} })).result).toEqual({ isError: true, content: [{ type: "text", text: "Mail is read-only here." }] });
    expect((await bridge.request("tools/call", { name: "read_email", arguments: { id: "1", text: ":+1::skin-tone-2:" } })).result).toEqual({ content: [{ type: "text", text: "gmail.read_email done" }] });
    expect(bridge.called()).toEqual(["gmail.read_email"]);
    expect(bridge.backend().find((entry) => entry.method === "mcpServer/tool/call")!.params.arguments).toEqual({ id: "1", text: ":+1::skin-tone-2:" });
    expect(bridge.backend()[0]!.argv).toContain("apps.connector_mail.enabled=true");
  });

  test("the bridge ends when the gateway closes it, even while the Codex backend has not answered yet", async () => {
    const bridge = upstream("", { FAKE_CODEX_SILENT: "1" });
    bridge.close();
    expect(await bridge.exited).toBe(0);
  });

  test("a revoked ChatGPT sign-in reaches the agent as one re-auth step, and a call that works after it answers as before", async () => {
    const bridge = upstream("", { FAKE_CODEX_REPLIES: "revoked,ok" });
    await bridge.initialize();
    const read = await bridge.request("tools/call", { name: "slack_read_thread", arguments: { channel_id: "C1", message_ts: "1.2" } });
    expect(read.error!.message).toStartWith("Slack needs re-auth: on the hub, run: hedge mcp-gateway sign-in slack. When calls still fail after it, reconnect Slack in ChatGPT, Settings, Apps. Cause: MCP startup failed: HTTP 401");
    expect((await bridge.request("tools/call", { name: "slack_read_thread", arguments: { channel_id: "C1", message_ts: "1.2" } })).result.content).toEqual([{ type: "text", text: "slack.slack_read_thread done" }]);
  });

  test("a revoked sign-in that fails the tool list, as when the gateway starts, reaches the gateway as the re-auth step", async () => {
    const bridge = upstream("", { FAKE_CODEX_LIST_REVOKED: "1" });
    await bridge.initialize();
    expect((await bridge.request("tools/list")).error!.message).toStartWith("Slack needs re-auth: on the hub, run: hedge mcp-gateway sign-in slack.");
  });

  test("a tool list whose only auth code is in the app's tools error names that code as the cause", async () => {
    const bridge = upstream("", { FAKE_CODEX_LIST_TOOLS_ERROR: "1" });
    await bridge.initialize();
    expect((await bridge.request("tools/list")).error!.message).toEndWith("Cause: The Codex app backend could not list the Slack tools. (token_revoked)");
  });

  test("a call whose only auth code is in the backend's error data reaches the agent as the re-auth step that names the code", async () => {
    const bridge = upstream("", { FAKE_CODEX_REPLIES: "revoked-data" });
    await bridge.initialize();
    const read = await bridge.request("tools/call", { name: "slack_read_thread", arguments: { channel_id: "C1", message_ts: "1.2" } });
    expect(read.error!.message).toEndWith("Apps. Cause: Unauthorized (token_revoked)");
  });

  test("a failed result whose only auth code is in its structured content ends with the re-auth step", async () => {
    const bridge = upstream("", { FAKE_CODEX_REPLIES: "structured-auth" });
    await bridge.initialize();
    const read = await bridge.request("tools/call", { name: "slack_read_thread", arguments: { channel_id: "C1", message_ts: "1.2" } });
    expect(read.result).toEqual({ isError: true, structuredContent: { error: "invalid_auth" }, content: [
      { type: "text", text: "Unauthorized" },
      { type: "text", text: "Slack needs re-auth: on the hub, run: hedge mcp-gateway sign-in slack. When calls still fail after it, reconnect Slack in ChatGPT, Settings, Apps." },
    ] });
  });

  test("Slack refusing the app's own grant ends the failed result with the re-auth step", async () => {
    const bridge = upstream("", { FAKE_CODEX_REPLIES: "slack-auth" });
    await bridge.initialize();
    expect((await bridge.request("tools/call", { name: "slack_read_thread", arguments: { channel_id: "C1", message_ts: "1.2" } })).result).toEqual({ isError: true, content: [
      { type: "text", text: '{"ok":false,"error":"invalid_auth"}' },
      { type: "text", text: "Slack needs re-auth: on the hub, run: hedge mcp-gateway sign-in slack. When calls still fail after it, reconnect Slack in ChatGPT, Settings, Apps." },
    ] });
  });

  test("a failed result that opens with a JSON 401 keeps it first, so the gateway still reconnects and retries the call", async () => {
    const bridge = upstream("", { FAKE_CODEX_REPLIES: "json-401" });
    await bridge.initialize();
    const read = await bridge.request("tools/call", { name: "slack_read_thread", arguments: { channel_id: "C1", message_ts: "1.2" } });
    expect(read.result).toEqual({ isError: true, content: [
      { type: "text", text: '{"code":401,"error":"token_expired"}' },
      { type: "text", text: "Slack needs re-auth: on the hub, run: hedge mcp-gateway sign-in slack. When calls still fail after it, reconnect Slack in ChatGPT, Settings, Apps." },
    ] });
  });

  test("a failure that is not about the sign-in stays as Slack wrote it", async () => {
    const bridge = upstream("", { FAKE_CODEX_REPLIES: "plain" });
    await bridge.initialize();
    expect((await bridge.request("tools/call", { name: "slack_read_thread", arguments: { channel_id: "C1", message_ts: "1.2" } })).result).toEqual({ isError: true, content: [{ type: "text", text: "channel_not_found" }] });
  });

  test("an approval the Slack app asks for goes to the calling agent, and its answer goes back", async () => {
    const bridge = upstream();
    await bridge.initialize();
    bridge.answer(() => ({ action: "accept", content: {} }));
    const draft = await bridge.request("tools/call", { name: "slack_send_message_draft", arguments: { ask: true } });
    expect(draft.result.content).toEqual([{ type: "text", text: "slack.slack_send_message_draft done" }]);
    expect(bridge.asked.map((message) => [message.method, message.params])).toEqual([["elicitation/create", { mode: "form", message: "Leave this draft?", requestedSchema: { type: "object", properties: {} } }]]);
    expect(bridge.backend().find((entry) => "approval" in entry)!.approval).toEqual({ action: "accept", content: {} });
  });
});
