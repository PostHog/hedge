import { afterEach, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { secretStore } from "../../src/runner/context.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { hubSecretValues } from "./lib/hub-secrets.ts";
import { holdsValue, valueCandidates } from "./lib/reply.ts";
import { tryLock } from "../../src/lock.ts";
import { digestingSecrets, digestsLock, writeSlackDigests } from "./lib/digest-writer.ts";
import { digestsOf, fingerprintOf, holdsDigest, modulus, readDigests, secretDigestsDir } from "./lib/value-digests.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const hex = (text: string) => Buffer.from(text).toString("hex");
const base64 = (text: string) => Buffer.from(text).toString("base64");
const reversed = (text: string) => [...text].reverse().join("");

test("the digests find a value exactly where the value check finds it, in each encoding the reply path checks", () => {
  const token = `xoxp-${crypto.randomUUID()}`;
  const key = Buffer.from(crypto.getRandomValues(new Uint8Array(48))).toString("base64url");
  const accented = `clé-${crypto.randomUUID()}`;
  const values = [token, key, accented];
  const digests = digestsOf(values);
  const texts = [
    `token: ${token}`, base64(`prefix ${key} suffix`), `x${base64(`ab${token}`)}`, hex(accented), `f${hex(token)}`, reversed(`note ${key}`),
    `<https://example.com/?q=${encodeURIComponent(token)}|link>`, `${token.slice(0, 12)} ${token.slice(12)}`, token.slice(0, -1),
    "The deploy failed at the migration step.", base64("nothing secret here at all"), "",
  ];
  const found = texts.map((text) => holdsDigest(valueCandidates(text)!, digests));
  expect(found).toEqual(texts.map((text) => holdsValue(text, values)));
  expect(found).toEqual([true, true, true, true, true, true, true, false, false, false, false, false]);
});

test("a window whose fingerprint matches a value but whose text differs is not that value", () => {
  const secret = `cred-${crypto.randomUUID()}`;
  const digests = digestsOf([secret]);
  const [wanted] = digests.values;
  let twin = "";
  while (!twin) {
    const prefix = `${crypto.randomUUID()}${crypto.randomUUID()}`.slice(0, secret.length - 1);
    const last = (((wanted!.fingerprint - fingerprintOf(prefix, digests.base) * digests.base) % modulus) + modulus) % modulus;
    if (last < 0x10000) twin = prefix + String.fromCharCode(last);
  }
  expect(fingerprintOf(twin, digests.base)).toBe(wanted!.fingerprint);
  expect(holdsDigest([`a ${twin} b`], digests)).toBe(false);
  expect(holdsDigest([`a ${secret} b`], digests)).toBe(true);
});

test("writing a Slack secret through the pack's store refreshes the digests, so a renewed credential is found and no digest file holds a value", async () => {
  const home = temp.make("hub-home-");
  const secrets = digestingSecrets(secretStore(home, "slack"), home);
  await secrets.write("shared", JSON.stringify({ router: "https://router.example", team: "T1", user: "U1", userToken: `xoxp-${crypto.randomUUID()}`, credential: `cred-${crypto.randomUUID()}`, signingKey: "public-signing-key", signingPrivateKey: base64(crypto.randomUUID()) }));
  const renewed = `renewed-${crypto.randomUUID()}`;
  expect(holdsDigest(valueCandidates(`credential ${renewed}`)!, (await readDigests(secretDigestsDir(home)))!)).toBe(false);
  await secrets.write("shared.renewal", JSON.stringify({ credential: renewed }));
  expect(holdsDigest(valueCandidates(`credential ${renewed}`)!, (await readDigests(secretDigestsDir(home)))!)).toBe(true);
  const values = hubSecretValues(home);
  expect(values).toContain(renewed);
  const files = readdirSync(secretDigestsDir(home)).map((name) => join(secretDigestsDir(home), name));
  expect(files).toEqual([join(secretDigestsDir(home), "slack.json")]);
  for (const file of files) {
    expect(holdsValue(readFileSync(file, "utf8"), values)).toBe(false);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  }
  expect(await secrets.read("shared.renewal")).toBe(JSON.stringify({ credential: renewed }));
});

test("a Slack secret write that fails after the save leaves no digests, so the bridge refuses canvases until a refresh succeeds", async () => {
  const home = temp.make("hub-home-");
  const store = secretStore(home, "slack");
  await digestingSecrets(store, home).write("shared", JSON.stringify({ credential: `cred-${crypto.randomUUID()}` }));
  expect(await readDigests(secretDigestsDir(home))).toBeDefined();
  const failing = digestingSecrets({ read: store.read, write: async (name, value) => {
    await store.write(name, value);
    throw new Error("the disk is full");
  } }, home);
  await expect(failing.write("shared.renewal", JSON.stringify({ credential: `renewed-${crypto.randomUUID()}` }))).rejects.toThrow("the disk is full");
  expect(await readDigests(secretDigestsDir(home))).toBeUndefined();
});

test("an install that waits while a renewal saves a newer secret publishes digests of the newer secret", async () => {
  const home = temp.make("hub-home-");
  const store = secretStore(home, "slack");
  await digestingSecrets(store, home).write("shared", JSON.stringify({ credential: `cred-${crypto.randomUUID()}` }));
  const renewed = `renewed-${crypto.randomUUID()}`;
  const renewal = tryLock(digestsLock(home))!;
  await writeSlackDigests(home, async () => {
    await store.write("shared.renewal", JSON.stringify({ credential: renewed }));
    renewal.release();
  });
  expect(holdsDigest(valueCandidates(`credential ${renewed}`)!, (await readDigests(secretDigestsDir(home)))!)).toBe(true);
});

test("a renewal waits while an install publishes digests, and saves its secret only after", async () => {
  const home = temp.make("hub-home-");
  const store = secretStore(home, "slack");
  const renewed = `renewed-${crypto.randomUUID()}`;
  const install = tryLock(digestsLock(home))!;
  let savedWhileHeld: string | undefined = "never waited";
  await digestingSecrets(store, home, async () => {
    savedWhileHeld = await store.read("shared.renewal");
    install.release();
  }).write("shared.renewal", JSON.stringify({ credential: renewed }));
  expect(savedWhileHeld).toBeUndefined();
  expect(holdsDigest(valueCandidates(`credential ${renewed}`)!, (await readDigests(secretDigestsDir(home)))!)).toBe(true);
});

test("a refresh of unchanged secrets publishes the same digests, so a reader of many refreshes learns nothing new", async () => {
  const home = temp.make("hub-home-");
  const secrets = digestingSecrets(secretStore(home, "slack"), home);
  await secrets.write("shared", JSON.stringify({ credential: `cred-${crypto.randomUUID()}`, signingPrivateKey: base64(crypto.randomUUID()) }));
  const published = readFileSync(join(secretDigestsDir(home), "slack.json"), "utf8");
  await writeSlackDigests(home);
  await secrets.write("shared.renewal", JSON.stringify({ credential: `renewed-${crypto.randomUUID()}` }));
  await writeSlackDigests(home);
  const refreshed = (await readDigests(secretDigestsDir(home)))!;
  const first = JSON.parse(published) as typeof refreshed;
  expect(refreshed.values).toEqual(expect.arrayContaining(first.values));
  expect(refreshed.values.length).toBeGreaterThan(first.values.length);
  expect({ salt: refreshed.salt, base: refreshed.base }).toEqual({ salt: first.salt, base: first.base });
  expect(readdirSync(secretDigestsDir(home))).toEqual(["slack.json"]);
});

test("digests that are cut short, of a wrong salt, or of a wrong shape read as missing", async () => {
  const dir = temp.make("digests-");
  const good = digestsOf(["a-value-of-some-length"]);
  for (const text of ["{", JSON.stringify({ ...good, salt: "c2hvcnQ=" }), JSON.stringify({ ...good, base: 1 }), JSON.stringify({ ...good, values: [{ length: 0, fingerprint: 1, digest: "00" }] })]) {
    writeFileSync(join(dir, "slack.json"), text);
    expect(await readDigests(dir)).toBeUndefined();
  }
  writeFileSync(join(dir, "slack.json"), JSON.stringify(good));
  expect(await readDigests(dir)).toEqual(good);
});
