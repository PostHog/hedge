import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { startTestRouter } from "../../slack-router/test-hub.ts";
import { replyProblem, statusProblem } from "./lib/reply.ts";
import { hubSecretValues } from "./lib/hub-secrets.ts";
import { serveReplies } from "./lib/reply-socket.ts";
import { pairHome } from "./router-testing.ts";
import { startSlackStub } from "./testing.ts";
import { tempDirs } from "../../src/testing/git.ts";
import type { Written } from "../../slack-router/wire.ts";

const temp = tempDirs();
const stops: Array<() => unknown> = [];
afterEach(async () => {
  for (const stop of stops.splice(0)) await stop();
  temp.cleanup();
});

const person = { team: "T0000000001", user: "U0000000001" };
const token = "f".repeat(64);
const envSecret = randomBytes(24).toString("hex");
const zeroWidth = "​";
const githubToken = ["ghp", "a1B2c3D4e5".repeat(4)].join("_");
const reversed = (text: string) => [...text].reverse().join("");
const base64 = (text: string) => Buffer.from(text).toString("base64");
const hex = (text: string) => Buffer.from(text).toString("hex");
const shapeEncodings = (value: string): Array<[string, string]> => [
  ["base64", base64(value)],
  ["base64url", Buffer.from(value).toString("base64url")],
  ["hex", hex(value)],
  ["upper-case hex", hex(value).toUpperCase()],
  ["split by zero-width spaces", [...value].join(zeroWidth)],
  ["split by one word joiner", `${value.slice(0, 6)}⁠${value.slice(6)}`],
  ["base64 behind one more character", `Q${base64(value)}`],
  ["hex behind one more digit", `f${hex(value)}`],
  ["hex split by spaces", hex(value).match(/../g)!.join(" ")],
  ["base64 wrapped at 20 characters", base64(value).match(/.{1,20}/g)!.join("\n")],
];
const valueEncodings = (value: string): Array<[string, string]> => [...shapeEncodings(value), ["reversed", reversed(value)]];

describe("the reply scan looks through encodings", () => {
  test.each(shapeEncodings(githubToken))("refuses a GitHub token %s", (_, encoded) => {
    expect(replyProblem(`debug value: ${encoded}`)).toContain("GitHub token");
    expect(statusProblem(`debug value: ${encoded}`)).toContain("GitHub token");
  });

  test.each([
    ["a commit and a long path", "Fixed in 9fceb02d0ae598e95dc970b74767f19372d61af8, see packs/slack/lib/reply-socket.ts and slack-router/hub-connection.ts."],
    ["a pull request link", "Opened [#1234](https://github.com/PostHog/hedge/pull/1234) with the fix."],
    ["a SHA-256 digest", `The file's digest is ${"0123456789abcdef".repeat(4)}.`],
    ["a branch name that reads like a session token backwards", "workflowemailtemplates-refactored"],
  ])("lets %s through", (_, text) => {
    expect(replyProblem(text)).toBeUndefined();
  });
});

async function hub(withSecrets: (home: string) => void = () => {}) {
  const router = await startTestRouter({ start: Date.now(), allowVisibleReplies: true });
  stops.push(router.stop);
  const slack = startSlackStub([], person.user, undefined, person.team);
  stops.push(slack.stop);
  const home = temp.make("home-");
  const pairing = await pairHome(home, router, slack.base, person);
  mkdirSync(join(home, ".config/hedge/secrets/ci"), { recursive: true, mode: 0o700 });
  writeFileSync(join(home, ".config/hedge/secrets/ci/env"), `CI_DEPLOY_KEY="${envSecret}"\nDATABASE_URL=postgres://app:short-pw-1@db.example.com/app\n`, { mode: 0o600 });
  writeFileSync(join(home, ".config/hedge/secrets/ci/pin"), "12345678901234567890123\n", { mode: 0o600 });
  withSecrets(home);
  const stateDir = join(home, ".local/state/hedge/slack");
  mkdirSync(stateDir, { recursive: true });
  const threadKey = `${person.team}:${person.user}:C1:1700000000.000100`;
  const threadUrl = "https://app.t3.codes/threads/env-1/thread-1";
  const statePath = join(stateDir, "slack-trigger.json");
  const start = Date.now();
  const expiresAt = start + 600_000;
  writeFileSync(statePath, JSON.stringify({ handled: {}, pending: {}, followed: {}, replyTokens: { [token]: { eventId: "Ev1", team: person.team, user: person.user, expiresAt, threadKey, threadUrl, threadTitle: "Checkout breaks", statusKey: "a".repeat(32) } } }));
  const writes: unknown[] = [];
  const logged: string[] = [];
  let visible = true;
  const server = await serveReplies({
    home, stateDir, statePath, paired: { team: person.team, user: person.user }, stillPaired: async () => true, now: () => start, log: (line) => logged.push(line), verbosity: "live",
    link: { write: async (_, action) => (writes.push(action), { ok: true, ts: "1700000001.000100" }) as Written, takesWrites: () => true, visibleReplies: () => visible, replyEdit: () => true },
  });
  stops.push(() => server.stop());
  const call = (path: string, body: object) => fetch(`http://localhost${path}`, { unix: server.path, method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token, ...body }) }).then(async (response) => [response.status, await response.json()]);
  const reply = (text: string) => call("/reply", { text });
  const react = (emoji: string) => call("/react", { emoji });
  const status = (text: string) => call("/status", { text });
  const edit = (text: string) => call("/edit", { ts: "1700000001.000100", text });
  return { home, pairing, reply, react, status, edit, writes, logged, threadKey, threadUrl, expiresAt, hideReplies: () => void (visible = false) };
}

function locked(path: string, mode: number) {
  chmodSync(path, 0o000);
  stops.push(() => chmodSync(path, mode));
}

const heldSecret = [400, { ok: false, code: "invalid", message: "it holds one of the hub's secrets" }];
const shapedCredential = [400, { ok: false, code: "invalid", message: "it looks like it holds a Hedge router credential" }];
const shapedKey = [400, { ok: false, code: "invalid", message: "it looks like it holds a private key" }];
const unchecked = [400, { ok: false, code: "invalid", message: "Hedge could not check it for secrets" }];

describe("the reply socket refuses the hub's own secrets by value", () => {
  test("a pairing credential and key, plain or encoded, never reach the router", async () => {
    const rig = await hub();
    for (const [, form] of [["plain", rig.pairing.credential] as [string, string], ...valueEncodings(rig.pairing.credential)]) {
      expect([heldSecret, shapedCredential]).toContainEqual(await rig.reply(`credential ${form}`));
    }
    expect(await rig.reply(`credential ${reversed(rig.pairing.credential)}`)).toEqual(heldSecret);
    expect([heldSecret, shapedKey]).toContainEqual(await rig.reply(`key ${rig.pairing.signingPrivateKey}`));
    expect(await rig.reply(`key ${reversed(rig.pairing.signingPrivateKey)}`)).toEqual(heldSecret);
    expect([heldSecret, shapedCredential]).toContainEqual(await rig.status(`credential ${rig.pairing.credential}`));
    expect([heldSecret, shapedCredential]).toContainEqual(await rig.edit(`credential ${base64(rig.pairing.credential)}`));
    expect(rig.writes).toEqual([]);
  });

  test.each([
    ["an 8-character value", "s3cr3t-8"],
    ["a value with letters outside ASCII", "pässwörd-ünïcode"],
    ["a value whose literal quotes are part of it", '"abc123"'],
    ["a value whose base64url form uses - and _", "~~~???>>>"],
  ])("%s from a secret file is refused plain and encoded", async (_, value) => {
    const rig = await hub((home) => writeFileSync(join(home, ".config/hedge/secrets/ci/short"), `SHORT=${value}\n`, { mode: 0o600 }));
    for (const form of [value, base64(value), Buffer.from(value).toString("base64url"), hex(value)]) expect(await rig.reply(`value ${form} end`)).toEqual(heldSecret);
    expect(rig.writes).toEqual([]);
  });

  test("the pairing's scopes go out, but a signingKey in another pack's file is refused", async () => {
    const rig = await hub((home) => {
      mkdirSync(join(home, ".config/hedge/secrets/other"), { mode: 0o700 });
      writeFileSync(join(home, ".config/hedge/secrets/other/keys.json"), JSON.stringify({ signingKey: "other-pack-signing-key-1" }), { mode: 0o600 });
    });
    expect(await rig.reply("The app has reactions:read and chat:write.")).toEqual([200, { ok: true, ts: "1700000001.000100" }]);
    expect(await rig.reply("key other-pack-signing-key-1")).toEqual(heldSecret);
  });

  test.each([
    ["glued behind other base64 text", (value: string) => `AB${base64(`x${value}`)}`],
    ["as hex shifted by one digit", (value: string) => `f${hex(value)}`],
  ])("finds the credential %s", async (_, encode) => {
    const rig = await hub();
    expect([heldSecret, shapedCredential]).toContainEqual(await rig.reply(`blob ${encode(rig.pairing.credential)}`));
  });

  test("values from an env file, unquoted, a URL password, and a long number are refused too", async () => {
    const rig = await hub();
    expect(await rig.reply(`deploy key ${envSecret}`)).toEqual(heldSecret);
    expect(await rig.reply("the password is short-pw-1")).toEqual(heldSecret);
    expect(await rig.reply("pin 12345678901234567890123")).toEqual(heldSecret);
  });

  test("a comment line in an env file holds no secret, so its words go out", async () => {
    const rig = await hub((home) => writeFileSync(join(home, ".config/hedge/secrets/ci/notes"), "# Deployment target=staging environment\nNOTE_TOKEN=note-token-value-1\n", { mode: 0o600 }));
    expect(await rig.reply("Deployed to the staging environment.")).toEqual([200, { ok: true, ts: "1700000001.000100" }]);
    expect(await rig.reply("token note-token-value-1")).toEqual(heldSecret);
  });

  test("the inventory skips the scopes of a read-only grant and reads any other value in the scope list as a secret", async () => {
    const rig = await hub();
    const shared = join(rig.home, ".config/hedge/secrets/slack/shared");
    const withScopes = (scopes: unknown) => {
      writeFileSync(shared, JSON.stringify({ ...JSON.parse(readFileSync(shared, "utf8")), scopes }), { mode: 0o600 });
      return hubSecretValues(rig.home);
    };
    const holds = (scopes: unknown, values: string[]) => {
      const inventory = withScopes(scopes);
      return values.map((value) => inventory.includes(value));
    };
    expect(holds(["identify", "reactions:read"], ["identify", "reactions:read"])).toEqual([false, false]);
    expect(holds(["identify", "reactions:read", "chat:write", "stray-scope-secret-1"], ["identify", "stray-scope-secret-1"])).toEqual([true, true]);
    expect(holds({ grant: ["identify", "reactions:read"] }, ["identify", "reactions:read"])).toEqual([true, true]);
  });

  test("a stored value with a Unicode line separator in it is refused as hex", async () => {
    const value = "line\u2028separated-value";
    const rig = await hub((home) => writeFileSync(join(home, ".config/hedge/secrets/ci/separated"), `SEPARATED=${value}\n`, { mode: 0o600 }));
    expect(await rig.reply(`blob ${hex(value)}`)).toEqual(heldSecret);
  });

  test("a URL password with bytes that are not UTF-8 is matched by its bytes, and other text goes out", async () => {
    const rig = await hub((home) => writeFileSync(join(home, ".config/hedge/secrets/ci/bytes"), "BYTES_URL=postgres://app:pw%FF-bytes-9@db.example.com/app\n", { mode: 0o600 }));
    const bytes = Buffer.concat([Buffer.from("pw"), Buffer.from([0xff]), Buffer.from("-bytes-9")]);
    expect(await rig.reply(`blob ${bytes.toString("base64")}`)).toEqual(heldSecret);
    expect(await rig.reply(`blob ${bytes.toString("hex")}`)).toEqual(heldSecret);
    expect(await rig.reply("Found the cause.")).toEqual([200, { ok: true, ts: "1700000001.000100" }]);
  });

  test("a value that shares only the middle of a held value goes out", async () => {
    const rig = await hub((home) => writeFileSync(join(home, ".config/hedge/secrets/ci/build"), "build-identifier-2026-A", { mode: 0o600 }));
    expect(await rig.reply(`blob ${base64("build-identifier-2026-B")}`)).toEqual([200, { ok: true, ts: "1700000001.000100" }]);
  });

  test.each([
    ["a file nobody can read", (home: string) => locked(join(home, ".config/hedge/secrets/ci/env"), 0o600)],
    ["a folder nobody can read", (home: string) => locked(join(home, ".config/hedge/secrets/ci"), 0o700)],
  ])("with %s in the secrets folder, Hedge sends no text, but a reaction still goes out", async (_, block) => {
    const rig = await hub(block);
    expect(await rig.reply("Found the cause.")).toEqual(unchecked);
    expect(await rig.react("mag")).toEqual([200, { ok: true, ts: "1700000001.000100" }]);
    expect(rig.writes).toEqual([{ action: "agent-react", emoji: "mag" }]);
    expect(rig.logged).toContain(`slack-reply: refused, Hedge could not check it for secrets, for Slack thread ${rig.threadKey}`);
  });

  test.each([
    ["a pipe with no writer", (home: string) => expect(Bun.spawnSync(["mkfifo", join(home, ".config/hedge/secrets/ci/pipe")]).exitCode).toBe(0)],
    ["a link out of the folder", (home: string) => (writeFileSync(join(home, "outside"), "outside-value-1234567890"), symlinkSync(join(home, "outside"), join(home, ".config/hedge/secrets/ci/link")))],
    ["a dangling link", (home: string) => symlinkSync(join(home, "gone"), join(home, ".config/hedge/secrets/ci/dangling"))],
  ])("%s in the secrets folder is skipped, never opened", async (_, add) => {
    const rig = await hub(add);
    expect(await rig.reply("Found the cause: outside-value-1234567890.")).toEqual([200, { ok: true, ts: "1700000001.000100" }]);
  });

  test("once visible replies are off, a held value gets the same answer as any other text", async () => {
    const rig = await hub();
    rig.hideReplies();
    const off = [200, { ok: false, code: "denied", message: "visible replies are off for you" }];
    expect([await rig.reply(`value ${envSecret}`), await rig.reply("Found the cause.")]).toEqual([off, off]);
    expect(rig.writes).toEqual([]);
  });

  test("a reply that names the router or the owner still goes out", async () => {
    const rig = await hub();
    expect(await rig.reply(`Paired with ${rig.pairing.router} as ${person.user}.`)).toEqual([200, { ok: true, ts: "1700000001.000100" }]);
  });
});

describe("the hub log of a write", () => {
  test("names the Slack thread and the T3 thread it wrote for, and never the token", async () => {
    const rig = await hub();
    await rig.reply("Found the cause.");
    expect(rig.logged).toEqual([`slack-reply: posted, for Slack thread ${rig.threadKey} and T3 thread ${rig.threadUrl}`]);
    expect(rig.logged.join("\n")).not.toContain(token);
  });

  test("leaves out a T3 address that Slack would not show either", async () => {
    const rig = await hub();
    rmSync(join(rig.home, ".local/state/hedge/slack/slack-trigger.json"));
    const unsafe = `https://app.t3.codes/threads/env-1/${token}`;
    writeFileSync(join(rig.home, ".local/state/hedge/slack/slack-trigger.json"), JSON.stringify({ handled: {}, pending: {}, followed: {}, replyTokens: { [token]: { eventId: "Ev1", team: person.team, user: person.user, expiresAt: rig.expiresAt, threadKey: rig.threadKey, threadUrl: unsafe } } }));
    await rig.reply("Found the cause.");
    expect(rig.logged).toEqual([`slack-reply: posted, for Slack thread ${rig.threadKey}`]);
    expect(rig.logged.join("\n")).not.toContain(token);
  });
});
