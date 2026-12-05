import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { Window } from "happy-dom";
import { readCredential, fingerprintOf } from "../../slack-router/credential.ts";
import { startTestRouter, TestHub, type HubKeys, type TestRouter } from "../../slack-router/test-hub.ts";
import { fromBase64Url } from "../../slack-router/wire.ts";
import { secretStore } from "../../src/runner/context.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { slackTrigger, type SlackCommandDeps } from "./lib/command.ts";
import { Interrupted } from "./lib/secret.ts";

const temp = tempDirs();
const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  temp.cleanup();
});

const person = { team: "T0000000001", user: "U0000000001" };
const sharedSecretPath = (home: string) => join(home, ".config/hedge/secrets/slack/shared");

function routerUnderTest() {
  const router = startTestRouter();
  stops.push(router.stop);
  return router;
}

function slackFor(answers: (token: string) => Record<string, unknown>) {
  const tokens: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      const method = new URL(request.url).pathname.replace(/^\/api\//, "");
      const token = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
      tokens.push(token);
      return Response.json(method === "auth.test" ? answers(token) : { ok: false, error: "unknown_method" });
    },
  });
  stops.push(() => server.stop(true));
  return { base: `http://127.0.0.1:${server.port}/api`, tokens };
}

async function signIn(router: TestRouter, printed: string[], who = person) {
  const link = printed.join("\n").match(/https:\/\/slack\.com\/oauth\/v2\/authorize\S+/)?.[0];
  if (!link) throw new Error(`setup printed no sign-in link: ${printed.join("\n")}`);
  const approval = router.slackApi.approve(who.team, who.user);
  const page = await fetch(new URL(`/slack/oauth/callback?${new URLSearchParams({ code: approval.code, state: new URL(link).searchParams.get("state") ?? "" })}`, router.router.url));
  const window = new Window();
  window.document.write(await page.text());
  const shown = { code: window.document.getElementById("code")?.textContent ?? "", label: window.document.querySelector("strong")?.textContent ?? "" };
  await window.happyDOM.close();
  return { ...shown, token: `xoxp-${approval.tokenParts[0]}-${approval.tokenParts[1]}` };
}

function setupDeps(home: string, router: TestRouter, slackBase: string, extra: Partial<SlackCommandDeps>): SlackCommandDeps {
  const threads = { start: async () => { throw new Error("setup starts no thread"); }, send: async () => { throw new Error("setup sends no message"); } };
  return {
    env: { HEDGE_SETTINGS: JSON.stringify({ "slack.userId": "U0SETTING", "slack.router": router.router.url.href }) },
    home, slackUserId: () => "U0SETTING", slackEmoji: () => "t3code", secrets: secretStore(home, "slack"), stateDir: join(home, "state"), threads,
    print: () => {}, readStdin: async () => "", every: () => () => {}, run: async () => ({ code: 0, stdout: "Nora Example\n", stderr: "" }), slackBase, ...extra,
  };
}

async function savedKeys(saved: { signingKey: string; signingPrivateKey: string }): Promise<HubKeys> {
  const privateKey = await crypto.subtle.importKey("pkcs8", fromBase64Url(saved.signingPrivateKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const publicKey = await crypto.subtle.importKey("spki", fromBase64Url(saved.signingKey), { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]);
  return { signing: { privateKey, publicKey }, signingKey: saved.signingKey } as HubKeys;
}

describe("hedge slack-trigger setup with slack.router set", () => {
  test("pairs the hub through the router's Slack sign-in and six words, and saves a token, credential and key that reconnect", async () => {
    const router = routerUnderTest();
    let token = "";
    const slack = slackFor((sent) => (sent === token ? { ok: true, team_id: person.team, user_id: person.user } : { ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const printed: string[] = [];
    let label = "";
    const code = await slackTrigger(["setup"], setupDeps(home, router, slack.base, {
      print: (line) => printed.push(line),
      readSecret: async () => {
        const signedIn = await signIn(router, printed);
        [token, label] = [signedIn.token, signedIn.label];
        return signedIn.code;
      },
    }));

    expect(code).toBe(0);
    expect(label).toBe(hostname());
    const saved = JSON.parse(readFileSync(sharedSecretPath(home), "utf8"));
    expect(saved.userToken).toBe(token);
    expect(readCredential(router.credentialKey, saved.credential, router.clock.now())).toMatchObject({ ...person, fingerprint: fingerprintOf(saved.signingKey) });
    expect(existsSync(join(home, ".config/hedge/secrets/slack/app"))).toBe(false);
    expect(printed.join("\n")).not.toContain(token);
    const hub = await TestHub.connect(router.router.url, await savedKeys(saved));
    expect(await hub.reconnect(saved.credential)).toEqual({ type: "ready" });
    await hub.close();
  });

  test("asks for the words again after a wrong code, and pairs with the right one", async () => {
    const router = routerUnderTest();
    let token = "";
    const slack = slackFor((sent) => (sent === token ? { ok: true, team_id: person.team, user_id: person.user } : { ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const printed: string[] = [];
    const typed: string[] = [];
    const code = await slackTrigger(["setup"], setupDeps(home, router, slack.base, {
      print: (line) => printed.push(line),
      readSecret: async () => {
        if (!typed.length) {
          const signedIn = await signIn(router, printed);
          token = signedIn.token;
          typed.push("wrong wrong wrong wrong wrong wrong", signedIn.code);
        }
        return typed.shift()!;
      },
    }));

    expect(code).toBe(0);
    expect(printed.join("\n")).toContain("Those words do not match, or the sign-in has not finished. 4 tries left.");
    expect(JSON.parse(readFileSync(sharedSecretPath(home), "utf8")).userToken).toBe(token);
  });

  test("words typed before the sign-in cost no try, and the words after it pair", async () => {
    const router = routerUnderTest();
    let token = "";
    const slack = slackFor((sent) => (sent === token ? { ok: true, team_id: person.team, user_id: person.user } : { ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const printed: string[] = [];
    let asked = 0;
    const code = await slackTrigger(["setup"], setupDeps(home, router, slack.base, {
      print: (line) => printed.push(line),
      readSecret: async () => {
        if (asked++ === 0) return "early early early early early early";
        const signedIn = await signIn(router, printed);
        token = signedIn.token;
        return signedIn.code;
      },
    }));

    expect(code).toBe(0);
    expect(printed.join("\n")).toContain("Those words do not match, or the sign-in has not finished. 5 tries left.");
    expect(JSON.parse(readFileSync(sharedSecretPath(home), "utf8")).userToken).toBe(token);
  });

  test("refuses a router address without https on another machine before it connects, and saves nothing", async () => {
    const router = routerUnderTest();
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const printed: string[] = [];
    const deps = setupDeps(home, router, slack.base, { print: (line) => printed.push(line), readSecret: async () => "never asked" });
    deps.env = { HEDGE_SETTINGS: JSON.stringify({ "slack.userId": "U0SETTING", "slack.router": "http://router.example" }) };

    const code = await slackTrigger(["setup"], deps);

    expect(code).toBe(1);
    expect(printed.join("\n")).toContain('slack.router is "http://router.example", not an https:// address. Set it with hedge set slack.router=https://<router>. Nothing was saved.');
    expect(existsSync(sharedSecretPath(home))).toBe(false);
  });

  test("saves nothing when Slack says the sealed token belongs to another person", async () => {
    const router = routerUnderTest();
    let token = "";
    const slack = slackFor((sent) => (sent === token ? { ok: true, team_id: person.team, user_id: "U0000000002" } : { ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const printed: string[] = [];
    const code = await slackTrigger(["setup"], setupDeps(home, router, slack.base, {
      print: (line) => printed.push(line),
      readSecret: async () => {
        const signedIn = await signIn(router, printed);
        token = signedIn.token;
        return signedIn.code;
      },
    }));

    expect(code).toBe(1);
    expect(printed.join("\n")).toContain(`Slack says the token belongs to U0000000002 in ${person.team}, not to ${person.user} in ${person.team}. Nothing was saved.`);
    expect(existsSync(sharedSecretPath(home))).toBe(false);
  });

  test("pairs on a machine without slack.userId or a Git name, which only the own app needs", async () => {
    const router = routerUnderTest();
    let token = "";
    const slack = slackFor((sent) => (sent === token ? { ok: true, team_id: person.team, user_id: person.user } : { ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const printed: string[] = [];
    const code = await slackTrigger(["setup"], setupDeps(home, router, slack.base, {
      slackUserId: () => { throw new Error("slack.userId has no value. Set it with hedge set slack.userId=<value>."); },
      run: async () => ({ code: 1, stdout: "", stderr: "" }),
      print: (line) => printed.push(line),
      readSecret: async () => {
        const signedIn = await signIn(router, printed);
        token = signedIn.token;
        return signedIn.code;
      },
    }));

    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(sharedSecretPath(home), "utf8")).userToken).toBe(token);
  });

  test("saves nothing and says why when Slack refuses the sealed token", async () => {
    const router = routerUnderTest();
    const slack = slackFor(() => ({ ok: false, error: "token_revoked" }));
    const home = temp.make("home-");
    const printed: string[] = [];
    const code = await slackTrigger(["setup"], setupDeps(home, router, slack.base, {
      print: (line) => printed.push(line),
      readSecret: async () => (await signIn(router, printed)).code,
    }));

    expect(code).toBe(1);
    expect(printed.at(-1)).toBe("Slack refused the token from the sign-in: auth.test: token_revoked. Nothing was saved. Run hedge slack-trigger setup again.");
    expect(existsSync(sharedSecretPath(home))).toBe(false);
  });

  test("saves nothing when the router ends the registration after five wrong codes", async () => {
    const router = routerUnderTest();
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const printed: string[] = [];
    let signedIn = false;
    const code = await slackTrigger(["setup"], setupDeps(home, router, slack.base, {
      print: (line) => printed.push(line),
      readSecret: async () => {
        if (!signedIn) await signIn(router, printed), (signedIn = true);
        return "wrong wrong wrong wrong wrong wrong";
      },
    }));

    expect(code).toBe(1);
    expect(printed.join("\n")).toContain("The router ended the pairing. Nothing was saved. Run hedge slack-trigger setup again.");
    expect(existsSync(sharedSecretPath(home))).toBe(false);
  });

  test("saves nothing when the person stops at the code", async () => {
    const router = routerUnderTest();
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const printed: string[] = [];
    const code = await slackTrigger(["setup"], setupDeps(home, router, slack.base, {
      print: (line) => printed.push(line),
      readSecret: async () => {
        throw new Interrupted();
      },
    }));

    expect(code).toBe(130);
    expect(printed.join("\n")).toContain("https://slack.com/oauth/v2/authorize");
    expect(printed.join("\n")).toContain("Stopped. Nothing was saved.");
    expect(existsSync(sharedSecretPath(home))).toBe(false);
  });
});
