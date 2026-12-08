import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { replyProblem, statusProblem } from "./lib/reply.ts";
import { serveReplies } from "./lib/reply-socket.ts";
import { tempDirs } from "../../src/testing/git.ts";
import type { Written } from "../../slack-router/wire.ts";

const temp = tempDirs();
const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  temp.cleanup();
});

const team = "T0000000001";
const owner = "U0000000001";
const token = "f".repeat(64);
const envSecret = randomBytes(24).toString("hex");
const start = 1_700_000_000_000;
const zeroWidth = "​";
const githubToken = ["ghp", "a1B2c3D4e5".repeat(4)].join("_");
const reversed = (text: string) => [...text].reverse().join("");
const base64url = (text: string) => Buffer.from(text).toString("base64url");
const encodings = (value: string): Array<[string, string]> => [
  ["base64", Buffer.from(value).toString("base64")],
  ["base64url", base64url(value)],
  ["hex", Buffer.from(value).toString("hex")],
  ["upper-case hex", Buffer.from(value).toString("hex").toUpperCase()],
  ["reversed", reversed(value)],
  ["split by zero-width spaces", [...value].join(zeroWidth)],
  ["split by one word joiner", `${value.slice(0, 6)}⁠${value.slice(6)}`],
];

describe("the reply scan looks through encodings", () => {
  test.each(encodings(githubToken))("refuses a GitHub token %s", (_, encoded) => {
    expect(replyProblem(`debug value: ${encoded}`)).toContain("GitHub token");
    expect(statusProblem(`debug value: ${encoded}`)).toContain("GitHub token");
  });

  test.each([
    ["a commit and a long path", "Fixed in 9fceb02d0ae598e95dc970b74767f19372d61af8, see packs/slack/lib/reply-socket.ts and slack-router/hub-connection.ts."],
    ["a pull request link", "Opened [#1234](https://github.com/PostHog/hedge/pull/1234) with the fix."],
    ["a SHA-256 digest", `The file's digest is ${"0123456789abcdef".repeat(4)}.`],
  ])("lets %s through", (_, text) => {
    expect(replyProblem(text)).toBeUndefined();
  });
});

async function hub(hubSecrets?: () => string[]) {
  const home = temp.make("home-");
  const stateDir = join(home, ".local/state/hedge/slack");
  mkdirSync(stateDir, { recursive: true });
  const threadKey = `${team}:${owner}:C1:1700000000.000100`;
  const threadUrl = "https://app.t3.codes/threads/env-1/thread-1";
  writeFileSync(join(stateDir, "slack-trigger.json"), JSON.stringify({ handled: {}, pending: {}, followed: {}, replyTokens: { [token]: { eventId: "Ev1", team, user: owner, expiresAt: start + 60_000, threadKey, threadUrl, threadTitle: "Checkout breaks" } } }));
  const secrets = join(home, ".config/hedge/secrets/slack");
  mkdirSync(secrets, { recursive: true });
  const pairing = { router: "https://router.example.com", team, user: owner, credential: `${base64url(JSON.stringify({ team, user: owner, generation: 1 }))}.${randomBytes(32).toString("base64url")}`, signingPrivateKey: randomBytes(138).toString("base64url") };
  writeFileSync(join(secrets, "shared"), JSON.stringify(pairing, null, 2));
  mkdirSync(join(home, ".config/hedge/secrets/ci"), { recursive: true });
  writeFileSync(join(home, ".config/hedge/secrets/ci/env"), `CI_DEPLOY_KEY=${envSecret}\n`);
  const writes: unknown[] = [];
  const logged: string[] = [];
  const server = await serveReplies({
    home, stateDir, statePath: join(stateDir, "slack-trigger.json"), ...(hubSecrets ? { hubSecrets } : {}), paired: { team, user: owner }, stillPaired: async () => true, now: () => start, log: (line) => logged.push(line),
    link: { write: async (_, action) => (writes.push(action), { ok: true, ts: "1700000001.000100" }) as Written, takesWrites: () => true, visibleReplies: () => true },
  });
  stops.push(() => server.stop());
  const reply = (text: string) => fetch("http://localhost/reply", { unix: server.path, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, text }) }).then(async (response) => [response.status, await response.json()]);
  return { pairing, reply, writes, logged, threadKey, threadUrl };
}

describe("the reply socket refuses the hub's own secrets by value", () => {
  test("a pairing credential that matches no secret shape, plain or encoded, never reaches the router", async () => {
    const rig = await hub();
    for (const [, form] of [["plain", rig.pairing.credential] as [string, string], ...encodings(rig.pairing.credential)]) {
      expect(await rig.reply(`credential ${form}`)).toEqual([400, { ok: false, code: "invalid", message: "it holds one of the hub's secrets" }]);
    }
    expect(await rig.reply(`key ${rig.pairing.signingPrivateKey}`)).toEqual([400, { ok: false, code: "invalid", message: "it holds one of the hub's secrets" }]);
    expect(rig.writes).toEqual([]);
  });

  test.each([
    ["glued behind other base64 text", (value: string) => `AB${Buffer.from(`x${value}`).toString("base64")}`],
    ["as hex shifted by one digit", (value: string) => `f${Buffer.from(value).toString("hex")}`],
  ])("finds the credential %s", async (_, encode) => {
    const rig = await hub();
    expect(await rig.reply(`blob ${encode(rig.pairing.credential)}`)).toEqual([400, { ok: false, code: "invalid", message: "it holds one of the hub's secrets" }]);
  });

  test("a value from an env file in the secrets folder is refused too", async () => {
    const rig = await hub();
    expect(await rig.reply(`deploy key ${envSecret}`)).toEqual([400, { ok: false, code: "invalid", message: "it holds one of the hub's secrets" }]);
  });

  test("when Hedge cannot read the hub's secrets, it sends nothing", async () => {
    const rig = await hub(() => { throw new Error("EACCES"); });
    expect(await rig.reply("Found the cause.")).toEqual([400, { ok: false, code: "invalid", message: "Hedge could not check it for secrets" }]);
    expect(rig.writes).toEqual([]);
  });

  test("a reply that names the router or the owner still goes out", async () => {
    const rig = await hub();
    expect(await rig.reply(`Paired with ${rig.pairing.router} as ${owner}.`)).toEqual([200, { ok: true, ts: "1700000001.000100" }]);
  });
});

describe("the hub log of a write", () => {
  test("names the Slack thread and the T3 thread it wrote for, and never the token", async () => {
    const rig = await hub();
    await rig.reply("Found the cause.");
    expect(rig.logged).toEqual([`slack-reply: posted, for Slack thread ${rig.threadKey} and T3 thread ${rig.threadUrl}`]);
    expect(rig.logged.join("\n")).not.toContain(token);
  });
});
