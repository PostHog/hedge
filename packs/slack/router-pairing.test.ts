import { afterEach, describe, expect, jest, setSystemTime, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { startTestRouter, TestHub, testSourceHeader, type TestRouter } from "../../slack-router/test-hub.ts";
import { credentialClaims, fingerprintOf, issueCredential } from "../../slack-router/credential.ts";
import { sealToken } from "../../slack-router/seal.ts";
import { toBase64Url, type HubToRouter } from "../../slack-router/wire.ts";
import { sharedUserScopes } from "../../slack-router/scopes.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { slackTrigger } from "./lib/command.ts";
import { pairDeps, savedKeys, signIn as signInAs } from "./router-testing.ts";
import { secretReader } from "./lib/secret.ts";
import { logoMark as siteMark } from "../../page/logo.ts";
import { secretStore } from "../../src/runner/context.ts";

const temp = tempDirs();
const stops: Array<() => void> = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
  temp.cleanup();
});

const person = { team: "T0000000001", user: "U0000000001" };
const slackGrantedScopes = "identify,reactions:read";
const gitIn = (home: string) => async (argv: string[]) => {
  const inherited = Object.entries(process.env).filter(([name]) => !name.startsWith("GIT_") && name !== "XDG_CONFIG_HOME");
  const child = Bun.spawn(argv, { cwd: home, env: { ...Object.fromEntries(inherited), HOME: home, GIT_CONFIG_NOSYSTEM: "1" }, stdout: "pipe", stderr: "pipe" });
  const [code, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  return { code, stdout, stderr };
};
const sharedSecretPath = (home: string) => join(home, ".config/hedge/secrets/slack/shared");

async function routerUnderTest(settings: Parameters<typeof startTestRouter>[0] = {}) {
  const router = await startTestRouter({ start: Date.now(), ...settings });
  stops.push(router.stop);
  return router;
}

function slackFor(answers: (token: string) => Record<string, unknown>, scopes: string | null = slackGrantedScopes, busyFirst = 0) {
  const server = Bun.serve({
    port: 0,
    fetch(request) {
      if (new URL(request.url).pathname === "/ping") return new Response("pong");
      if (busyFirst-- > 0) return new Response(null, { status: 429, headers: { "retry-after": "30" } });
      const method = new URL(request.url).pathname.replace(/^\/api\//, "");
      const token = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
      return Response.json(method === "auth.test" ? answers(token) : { ok: false, error: "unknown_method" }, { headers: scopes === null ? {} : { "x-oauth-scopes": scopes } });
    },
  });
  stops.push(() => server.stop(true));
  return { base: `http://127.0.0.1:${server.port}/api`, ping: `http://127.0.0.1:${server.port}/ping` };
}

type Reply = string | string[] | ((heard: HubToRouter) => Promise<string>);

function scriptedRouter(replies: Reply[], sockets: Array<{ send(frame: string): unknown; close(): unknown }> = []) {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: (request, server) => (server.upgrade(request) ? undefined : new Response("not a socket", { status: 400 })),
    websocket: {
      open(socket) {
        sockets.push(socket);
      },
      async message(socket, text) {
        const next = replies.shift() ?? [];
        const batch = typeof next === "function" ? [await next(JSON.parse(String(text)) as HubToRouter)] : [next].flat();
        socket.cork(() => batch.forEach((reply) => socket.send(reply)));
      },
    },
  });
  stops.push(() => server.stop(true));
  return `http://127.0.0.1:${server.port}/`;
}

const signIn = (router: TestRouter, printed: string[], who = person) => signInAs(router, printed, who);
const failure = (printed: string[]) => printed.slice(-2).join("\n");

const credentialFor = (who: { team: string; user: string }, signingKey = "") => issueCredential(["test", "credential", "key", "of", "enough", "length"].join("-"), credentialClaims({ team: who.team, user: who.user, fingerprint: signingKey && fingerprintOf(signingKey), generation: 1 }, Date.now()));

const wellShapedCode = "hsp_AbCd_EfGh-IjKl0123456789MnOpQrSt";
const wrongCode = `hsp_${"A".repeat(32)}`;

const neverAsked = async (): Promise<string> => {
  throw new Error("pair asked for the pairing code");
};

const challenge = () => JSON.stringify({ type: "challenge", nonce: toBase64Url(crypto.getRandomValues(new Uint8Array(32))) });
const registered = (signInUrl: string) => JSON.stringify({ type: "registered", signInUrl, expiresAt: "2026-12-05T10:10:00.000Z" });
const slackLink = "https://slack.com/oauth/v2/authorize?client_id=1234.5678&user_scope=reactions:read&state=abc";

function keyboardAtPrompt(atPrompt: () => void) {
  const rawModes: boolean[] = [];
  const keys = Object.assign(new PassThrough(), { isTTY: true, setRawMode: (on: boolean) => void rawModes.push(on) });
  const screen = new PassThrough();
  screen.on("data", (chunk) => String(chunk).includes("Pairing code: ") && atPrompt());
  return { rawModes, keys, terminal: () => secretReader(keys as unknown as NodeJS.ReadStream, screen, () => {}) };
}

function pressesCtrlC() {
  const keys = new PassThrough();
  const reader = secretReader(keys as unknown as NodeJS.ReadStream, new PassThrough(), () => {});
  stops.push(() => reader.close());
  return (prompt: string) => {
    const typed = reader.read(prompt);
    keys.write("\x03");
    return typed;
  };
}

describe("hedge slack-trigger pair", () => {
  test("pairs the hub through the router's Slack sign-in and pairing code, and saves a token, credential and key that reconnect", async () => {
    const router = await routerUnderTest();
    let token = "";
    const slack = slackFor((sent) => (sent === token ? { ok: true, team_id: person.team, user_id: person.user } : { ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const printed: string[] = [];
    let label = "";
    const deps = pairDeps(home, router, slack.base, {
      print: (line) => printed.push(line),
      readSecret: async () => {
        const signedIn = await signIn(router, printed);
        [token, label] = [signedIn.token, signedIn.label];
        return signedIn.code;
      },
    });
    deps.env = { HEDGE_SETTINGS: JSON.stringify({ "slack.userId": "U0SETTING", "slack.router": new URL("/some/path", router.router.url).href }) };
    const code = await slackTrigger(["pair"], deps);

    expect(code).toBe(0);
    expect(label).toBe(hostname());
    const saved = JSON.parse(readFileSync(sharedSecretPath(home), "utf8"));
    expect(saved.router).toBe(router.router.url.origin);
    expect(saved.userToken).toBe(token);
    expect(saved.scopes.toSorted()).toEqual(["identify", "reactions:read"]);
    expect(existsSync(join(home, ".config/hedge/secrets/slack/app"))).toBe(false);
    expect(printed.join("\n")).not.toContain(token);
    const hub = await TestHub.connect(new URL(saved.router), await savedKeys(saved));
    expect(await hub.reconnect(saved.credential)).toEqual({ type: "ready", claims: true, writes: true });
    await hub.close();
  });

  test("refuses to pair a machine that is not the hub, and connects to no router", async () => {
    const home = temp.make("home-");
    const printed: string[] = [];
    const code = await slackTrigger(["pair"], pairDeps(home, "http://127.0.0.1:9/", "http://127.0.0.1:9/api", { print: (line) => printed.push(line), readSecret: neverAsked, onHub: false }));

    expect([code, printed]).toEqual([1, ["Pairing failed: This machine is not your hub. Pairing runs on the hub, where the Slack trigger runs.", "Next: Run hedge slack-trigger pair on your hub."]]);
    expect(existsSync(sharedSecretPath(home))).toBe(false);
  });

  test("asks for the code again after a wrong code, and pairs with the right one", async () => {
    const router = await routerUnderTest();
    let token = "";
    const slack = slackFor((sent) => (sent === token ? { ok: true, team_id: person.team, user_id: person.user } : { ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const printed: string[] = [];
    const typed: string[] = [];
    const code = await slackTrigger(["pair"], pairDeps(home, router, slack.base, {
      print: (line) => printed.push(line),
      readSecret: async () => {
        if (!typed.length) {
          const signedIn = await signIn(router, printed);
          token = signedIn.token;
          typed.push(wrongCode, signedIn.code);
        }
        return typed.shift()!;
      },
    }));

    expect(code).toBe(0);
    expect(printed.join("\n")).toContain("That code does not match the page. 4 tries left.");
    expect(JSON.parse(readFileSync(sharedSecretPath(home), "utf8")).userToken).toBe(token);
  });

  test("a code sent before the sign-in costs no try, and the code after it pairs", async () => {
    const router = await routerUnderTest();
    let token = "";
    const slack = slackFor((sent) => (sent === token ? { ok: true, team_id: person.team, user_id: person.user } : { ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const printed: string[] = [];
    let asked = 0;
    const code = await slackTrigger(["pair"], pairDeps(home, router, slack.base, {
      print: (line) => printed.push(line),
      readSecret: async () => {
        if (asked++ === 0) return `hsp_${"B".repeat(32)}`;
        const signedIn = await signIn(router, printed);
        token = signedIn.token;
        return signedIn.code;
      },
    }));

    expect(code).toBe(0);
    expect(printed.join("\n")).toContain("The Slack sign-in has not finished. Finish it on Slack's page, then send the code from the page that follows.");
    expect(JSON.parse(readFileSync(sharedSecretPath(home), "utf8")).userToken).toBe(token);
  });

  test("refuses a router address that is not plain https before it connects, saves nothing, and never prints the address", async () => {
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    for (const address of ["http://router.example/hunter2", "https://hedge:hunter2@router.example/", "https://router.example/?key=hunter2", "https://router.example/#hunter2", "mailto:hunter2@router.example", "hunter2"]) {
      const home = temp.make("home-");
      const printed: string[] = [];
      const code = await slackTrigger(["pair"], pairDeps(home, address, slack.base, { print: (line) => printed.push(line), readSecret: neverAsked }));

      expect([address, code]).toEqual([address, 1]);
      expect(printed).toEqual(["Pairing failed: slack.router is not an https:// address without a user name, password, query or fragment.", "Next: Set it to your router's address with hedge set slack.router=https://router.example.com, then run hedge slack-trigger pair again."]);
      expect(existsSync(sharedSecretPath(home))).toBe(false);
    }
  });

  test("names only the router's origin when it starts", async () => {
    const router = await routerUnderTest();
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    const printed: string[] = [];
    const code = await slackTrigger(["pair"], pairDeps(temp.make("home-"), `${router.router.url.origin}/some/path`, slack.base, { print: (line) => printed.push(line), readSecret: pressesCtrlC() }));

    expect(code).toBe(130);
    expect(printed[0]).toBe(`Hedge pairs this hub with the shared Slack app at ${router.router.url.origin}, so the app passes your Slack marks to it.`);
  });

  test("saves nothing when Slack says the sealed token belongs to another person", async () => {
    const router = await routerUnderTest();
    let token = "";
    const slack = slackFor((sent) => (sent === token ? { ok: true, team_id: person.team, user_id: "U0000000002" } : { ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const printed: string[] = [];
    const code = await slackTrigger(["pair"], pairDeps(home, router, slack.base, {
      print: (line) => printed.push(line),
      readSecret: async () => {
        const signedIn = await signIn(router, printed);
        token = signedIn.token;
        return signedIn.code;
      },
    }));

    expect(code).toBe(1);
    expect(failure(printed)).toBe(`Pairing failed: Slack did not confirm that the token belongs to ${person.user} in ${person.team}.\nNext: Run hedge slack-trigger pair again.`);
    expect(existsSync(sharedSecretPath(home))).toBe(false);
  });

  test.each([
    ["can also post and react", "reactions:read,chat:write,reactions:write", "Slack lets the shared app also use chat:write, reactions:write as you."],
    ["can also post, next to the identity Slack adds to every user token", "identify,reactions:read,chat:write", "Slack lets the shared app also use chat:write as you."],
    ["names reading twice", "identify,reactions:read,reactions:read", "Slack did not say that the shared app may read your reactions and nothing more."],
    ["names the identity twice", "identify,identify,reactions:read", "Slack did not say that the shared app may read your reactions and nothing more."],
    ["only names the identity Slack adds", "identify", "Slack did not say that the shared app may read your reactions and nothing more."],
    ["does not say what it may do", null, "Slack did not say that the shared app may read your reactions and nothing more."],
    ["names no scope", "", "Slack did not say that the shared app may read your reactions and nothing more."],
  ])("saves nothing when the shared app's token %s, because a router that can write as the owner could fake their marks", async (_, scopes, why) => {
    const router = await routerUnderTest();
    let token = "";
    const slack = slackFor((sent) => (sent === token ? { ok: true, team_id: person.team, user_id: person.user } : { ok: false, error: "invalid_auth" }), scopes);
    const home = temp.make("home-");
    const printed: string[] = [];
    const code = await slackTrigger(["pair"], pairDeps(home, router, slack.base, {
      print: (line) => printed.push(line),
      readSecret: async () => {
        const signedIn = await signIn(router, printed);
        token = signedIn.token;
        return signedIn.code;
      },
    }));

    expect(code).toBe(1);
    expect(failure(printed)).toBe(`Pairing failed: ${why} Hedge pairs only with a shared app that just reads, because one that can post or react as you could fake your marks.\nNext: Remove the app from your Slack apps, and ask the router's operator to update the router. Then run hedge slack-trigger pair again.`);
    expect(existsSync(sharedSecretPath(home))).toBe(false);
  });

  test("pairs on a machine without slack.userId or a Git name", async () => {
    const router = await routerUnderTest();
    let token = "";
    const slack = slackFor((sent) => (sent === token ? { ok: true, team_id: person.team, user_id: person.user } : { ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const printed: string[] = [];
    const deps = pairDeps(home, router, slack.base, {
      slackUserId: () => { throw new Error("slack.userId has no value. Set it with hedge set slack.userId=<value>."); },
      run: gitIn(home),
      print: (line) => printed.push(line),
      readSecret: async () => {
        const signedIn = await signIn(router, printed);
        token = signedIn.token;
        return signedIn.code;
      },
    });
    deps.env = { HEDGE_SETTINGS: JSON.stringify({ "slack.router": router.router.url.href }) };
    expect(await gitIn(home)(["git", "config", "--get", "user.name"])).toEqual({ code: 1, stdout: "", stderr: "" });
    const code = await slackTrigger(["pair"], deps);

    expect(code).toBe(0);
    expect(JSON.parse(readFileSync(sharedSecretPath(home), "utf8")).userToken).toBe(token);
  });

  test.each([
    ["echoes the token in its error", (sent: string) => ({ ok: false, error: `invalid_auth for ${sent}` }), "Slack did not confirm the token from the sign-in."],
    ["echoes the token with other separators", (sent: string) => ({ ok: false, error: sent.replaceAll("-", " ") }), "Slack did not confirm the token from the sign-in."],
    ["gives the token's letters as its error code", (sent: string) => ({ ok: false, error: sent.replace(/[^a-z]/g, "_") }), "Slack did not confirm the token from the sign-in."],
    ["names the token as the person", (sent: string) => ({ ok: true, team_id: person.team, user_id: sent }), `Slack did not confirm that the token belongs to ${person.user} in ${person.team}.`],
    ["names the token as the team", (sent: string) => ({ ok: true, team_id: sent, user_id: person.user }), `Slack did not confirm that the token belongs to ${person.user} in ${person.team}.`],
    ["names a part of the token shaped like a Slack ID as the person", (sent: string) => ({ ok: true, team_id: person.team, user_id: `U${sent.split("-")[1]!.toUpperCase()}` }), `Slack did not confirm that the token belongs to ${person.user} in ${person.team}.`],
    ["gives its error code in a list", () => ({ ok: false, error: ["token_revoked"] }), "Slack did not confirm the token from the sign-in."],
    ["names no person", () => ({ ok: true, team_id: person.team }), `Slack did not confirm that the token belongs to ${person.user} in ${person.team}.`],
    ["answers ok as text", () => ({ ok: "false", team_id: person.team, user_id: person.user }), "Slack did not confirm the token from the sign-in."],
  ])("never prints the token or a part of it when Slack %s, and saves nothing", async (_case, answer, said) => {
    const router = await routerUnderTest();
    const slack = slackFor(answer);
    const home = temp.make("home-");
    const printed: string[] = [];
    let token = "";
    const code = await slackTrigger(["pair"], pairDeps(home, router, slack.base, {
      print: (line) => printed.push(line),
      readSecret: async () => {
        const signedIn = await signIn(router, printed);
        token = signedIn.token;
        return signedIn.code;
      },
    }));
    const parts = token.split("-").filter((part) => part.length >= 6).map((part) => part.toLowerCase());

    expect([code, failure(printed), printed.filter((line) => parts.some((part) => line.toLowerCase().includes(part)))]).toEqual([1, `Pairing failed: ${said}\nNext: Run hedge slack-trigger pair again.`, []]);
    expect(parts.length).toBeGreaterThan(0);
    expect(existsSync(sharedSecretPath(home))).toBe(false);
  });

  test("never sends text the router cannot have issued, asks again, and sends the pasted code without the spaces around it and in its own case", async () => {
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    const heard: unknown[] = [];
    const router = scriptedRouter([challenge(), registered(slackLink), async (frame) => (heard.push(frame), JSON.stringify({ type: "code-refused", triesLeft: 0 }))]);
    const pastedCode = wellShapedCode;
    const random = pastedCode.slice(4);
    const notCodes = ["0123456789abcdef0123456789abcdef", random, `HSP_${random}`, `abc_${random}`, `${pastedCode.slice(0, 20)} ${pastedCode.slice(20)}`, `${pastedCode.slice(0, 35)}=`];
    const typed = ["acid acorn actor adapt agent alarm", ...notCodes, ` \t${pastedCode}\r\n`];
    const printed: string[] = [];
    const code = await slackTrigger(["pair"], pairDeps(temp.make("home-"), router, slack.base, { print: (line) => printed.push(line), readSecret: async () => typed.shift() ?? neverAsked() }));

    expect([code, heard]).toEqual([1, [{ type: "code", code: pastedCode }]]);
    expect(printed.filter((line) => line.includes("starting with hsp_"))).toEqual([
      "   That looks like six words instead of a pairing code starting with hsp_. If Slack's page showed six words, cancel pairing and ask the router's operator to update the router. Otherwise paste the code starting with hsp_ from the page.",
      ...notCodes.map(() => "   That was not a pairing code starting with hsp_. Copy and paste the whole code from the page without changes."),
    ]);
  });

  test("saves nothing and says why when Slack refuses the sealed token", async () => {
    const router = await routerUnderTest();
    const slack = slackFor(() => ({ ok: false, error: "token_revoked" }));
    const home = temp.make("home-");
    const printed: string[] = [];
    const code = await slackTrigger(["pair"], pairDeps(home, router, slack.base, {
      print: (line) => printed.push(line),
      readSecret: async () => (await signIn(router, printed)).code,
    }));

    expect(code).toBe(1);
    expect(failure(printed)).toBe("Pairing failed: Slack did not confirm the token from the sign-in.\nNext: Run hedge slack-trigger pair again.");
    expect(existsSync(sharedSecretPath(home))).toBe(false);
  });

  test("saves nothing when the router ends the registration after five wrong codes", async () => {
    const router = await routerUnderTest();
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const printed: string[] = [];
    let signedIn = false;
    const code = await slackTrigger(["pair"], pairDeps(home, router, slack.base, {
      print: (line) => printed.push(line),
      readSecret: async () => {
        if (!signedIn) await signIn(router, printed), (signedIn = true);
        return wrongCode;
      },
    }));

    expect(code).toBe(1);
    expect(printed.join("\n")).toContain("Pairing failed: The router ended the pairing: five tries did not match the code on the page, or the sign-in's 10 minutes ran out.\nNext: Run hedge slack-trigger pair again, and send the code from the newest sign-in page within 10 minutes.");
    expect(existsSync(sharedSecretPath(home))).toBe(false);
  });

  test("saves nothing when the person presses Ctrl-C at the code", async () => {
    const router = await routerUnderTest();
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const printed: string[] = [];
    const code = await slackTrigger(["pair"], pairDeps(home, router, slack.base, {
      print: (line) => printed.push(line),
      readSecret: pressesCtrlC(),
    }));

    expect(code).toBe(130);
    expect(printed.join("\n")).toContain("https://slack.com/oauth/v2/authorize");
    expect(printed.join("\n")).toContain("Pairing failed: Stopped before the pairing finished.");
    expect(existsSync(sharedSecretPath(home))).toBe(false);
  });

  test("pair without slack.router says how to set it, and saves nothing", async () => {
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const printed: string[] = [];
    const deps = pairDeps(home, "unused", slack.base, { print: (line) => printed.push(line) });
    deps.env = { HEDGE_SETTINGS: JSON.stringify({ "slack.userId": "U0SETTING" }) };

    expect(await slackTrigger(["pair"], deps)).toBe(1);
    expect(printed).toEqual(["Pairing failed: slack.router has no value.", "Next: Set it to your router's address with hedge set slack.router=https://router.example.com, then run hedge slack-trigger pair again."]);
    expect(existsSync(sharedSecretPath(home))).toBe(false);
  });

  test("never sends a token pasted at the pairing code prompt to the router, and asks for the code again", async () => {
    const router = await routerUnderTest();
    let token = "";
    const slack = slackFor((sent) => (sent === token ? { ok: true, team_id: person.team, user_id: person.user } : { ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const printed: string[] = [];
    const typed: string[] = [];
    const code = await slackTrigger(["pair"], pairDeps(home, router, slack.base, {
      print: (line) => printed.push(line),
      readSecret: async () => {
        if (!typed.length) {
          const signedIn = await signIn(router, printed);
          token = signedIn.token;
          typed.push(["xapp", "1", "A0SECRET", "1234", "pasted"].join("-"), "x".repeat(300), ["xoxp", "1234", "pasted", "token", "of", "slack"].join("-"), signedIn.code);
        }
        return typed.shift()!;
      },
    }));

    expect(code).toBe(0);
    expect(printed.filter((line) => line === "   That was not a pairing code starting with hsp_. Copy and paste the whole code from the page without changes.")).toHaveLength(3);
    expect(printed.join("\n")).not.toContain("tries left");
    expect(JSON.parse(readFileSync(sharedSecretPath(home), "utf8")).userToken).toBe(token);
  });

  test("stops waiting for the pairing code when the router ends the pairing, gives the terminal back, names the router's cause, and saves nothing", async () => {
    const router = await routerUnderTest();
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const printed: string[] = [];
    let failurePage: Promise<string> | undefined;
    const keyboard = keyboardAtPrompt(() => {
      const link = printed.join("\n").match(/https:\/\/slack\.com\/oauth\/v2\/authorize\S+/)?.[0] ?? "";
      failurePage = fetch(new URL(`/slack/oauth/callback?${new URLSearchParams({ code: "a-code-Slack-never-gave", state: new URL(link).searchParams.get("state") ?? "" })}`, router.router.url)).then((page) => page.text());
    });
    const code = await slackTrigger(["pair"], pairDeps(home, router, slack.base, { print: (line) => printed.push(line), terminal: keyboard.terminal }));

    expect(await failurePage).toContain("Slack did not confirm the sign-in to the router.");
    expect(keyboard.rawModes).toEqual([true, false]);
    expect(keyboard.keys.isPaused()).toBe(true);
    expect(code).toBe(1);
    expect(failure(printed)).toBe("Pairing failed: Slack did not confirm the sign-in to the router.\nNext: When this happens twice, ask the router's operator to check the router's Slack app. Run hedge slack-trigger pair again.");
    expect(existsSync(sharedSecretPath(home))).toBe(false);
  });

  test("refuses a sign-in link that is not Slack's, never prints it, and saves nothing", async () => {
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const printed: string[] = [];
    const code = await slackTrigger(["pair"], pairDeps(home, scriptedRouter([challenge(), registered("https://slack.com.evil.example/oauth/v2/authorize?state=abc")]), slack.base, { print: (line) => printed.push(line), readSecret: neverAsked }));

    expect(code).toBe(1);
    expect(printed.join("\n")).not.toContain("evil.example");
    expect(failure(printed)).toBe("Pairing failed: The router sent a sign-in link that is not Slack's.\nNext: Check slack.router in hedge settings, then run hedge slack-trigger pair again.");
    expect(existsSync(sharedSecretPath(home))).toBe(false);
  });

  test("refuses a sign-in link that asks Slack for more than reading the owner's reactions before it shows the link, and saves nothing", async () => {
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const printed: string[] = [];
    const asking = "https://slack.com/oauth/v2/authorize?client_id=1234.5678&user_scope=reactions:read,chat:write&state=abc";
    const code = await slackTrigger(["pair"], pairDeps(home, scriptedRouter([challenge(), registered(asking)]), slack.base, { print: (line) => printed.push(line), readSecret: neverAsked }));

    expect(code).toBe(1);
    expect(printed.join("\n")).not.toContain("https://slack.com/oauth");
    expect(failure(printed)).toBe("Pairing failed: The router's sign-in link asks Slack for more than reading your reactions. Hedge pairs only with a shared app that just reads them.\nNext: Ask the router's operator to update the router, then run hedge slack-trigger pair again.");
    expect(existsSync(sharedSecretPath(home))).toBe(false);
  });

  test.each([
    ["a second user_scope", "user_scope=reactions:read&user_scope=chat:write"],
    ["no user_scope", "scope=reactions:read"],
    ["bot scopes besides the user scope", "user_scope=reactions:read&scope=chat:write"],
    ["terminal controls in its scope", `user_scope=${encodeURIComponent("reactions:read,\u001b[2J\u001b[1;1HPaired with U0000000001")}`],
  ])("refuses a sign-in link with %s, prints none of it, and saves nothing", async (_, query) => {
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const printed: string[] = [];
    const code = await slackTrigger(["pair"], pairDeps(home, scriptedRouter([challenge(), registered(`https://slack.com/oauth/v2/authorize?client_id=1234.5678&${query}&state=abc`)]), slack.base, { print: (line) => printed.push(line), readSecret: neverAsked }));

    expect(code).toBe(1);
    expect(printed.join("\n")).not.toMatch(/slack\.com\/oauth|chat:write|\u001b|Paired with/);
    expect(existsSync(sharedSecretPath(home))).toBe(false);
  });

  test("waits out Slack's rate limit on the token check and pairs, instead of asking for the sign-in again", async () => {
    const router = await routerUnderTest();
    let token = "";
    const slack = slackFor((sent) => (sent === token ? { ok: true, team_id: person.team, user_id: person.user } : { ok: false, error: "invalid_auth" }), sharedUserScopes.join(","), 1);
    const home = temp.make("home-");
    const printed: string[] = [];
    const waited: number[] = [];
    const sent: string[] = [];
    const waiting = Promise.withResolvers<void>();
    let wake = () => {};
    const realFetch = globalThis.fetch;
    globalThis.fetch = Object.assign((input: string | URL | Request, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith(slack.base)) sent.push(url);
      return realFetch(input, init);
    }, realFetch);
    const pairing = slackTrigger(["pair"], pairDeps(home, router, slack.base, {
      print: (line) => printed.push(line),
      sleep: (ms) => {
        waited.push(ms);
        waiting.resolve();
        return new Promise<void>((resolve) => (wake = resolve));
      },
      readSecret: async () => {
        const signedIn = await signIn(router, printed);
        token = signedIn.token;
        return signedIn.code;
      },
    })).finally(() => (globalThis.fetch = realFetch));
    await Promise.race([waiting.promise, pairing]);
    for (const _ of [1, 2, 3]) await realFetch(slack.ping);
    const sentWhileWaiting = sent.length;
    wake();
    const code = await pairing;

    expect([code, waited, sentWhileWaiting, sent.length]).toEqual([0, [30_000], 1, 2]);
    expect(JSON.parse(readFileSync(sharedSecretPath(home), "utf8")).scopes).toEqual(["reactions:read"]);
  });

  test("refuses a pairing whose team or person is not a Slack ID, prints none of it, and saves nothing", async () => {
    const token = ["xoxp-", "router-sealed"].join("");
    const slack = slackFor((bearer) => (bearer === token ? { ok: true, team_id: person.team, user_id: person.user } : { ok: false, error: "invalid_auth" }));
    const unprintable = /[\p{Cc}\p{Bidi_Control}]/u;
    for (const named of [
      { team: "T0000000001\x1b[2J\u202e", user: person.user },
      { team: person.team, user: "U0000000001\x1b]8;;https://example.com/\x07here\x1b]8;;\x07\r\x9b" },
      { team: person.team, user: ["xoxp-", "a-token-in-place-of-the-id"].join("") },
      { team: person.team, user: "U0000000001\u200b in T0000000001. Paired" },
    ]) {
      const home = temp.make("home-");
      const printed: string[] = [];
      let encryptionKey = "";
      const router = scriptedRouter([
        async (hello) => ((encryptionKey = "register" in hello ? hello.register.encryptionKey : ""), challenge()),
        registered(slackLink),
        async () => JSON.stringify({ type: "paired", ...named, credential: credentialFor(named), token: await sealToken(encryptionKey, token) }),
      ]);
      const code = await slackTrigger(["pair"], pairDeps(home, router, slack.base, { print: (line) => printed.push(line), readSecret: async () => wellShapedCode }));

      expect([code, failure(printed), printed.filter((line) => unprintable.test(line) || line.includes(named.user) || line.includes(named.team))]).toEqual([1, "Pairing failed: The router named a Slack team or person that is not a Slack ID.\nNext: Run hedge slack-trigger pair again.", []]);
      expect(existsSync(sharedSecretPath(home))).toBe(false);
    }
  });

  test("refuses a credential the router cannot have issued for the person it named, and saves nothing", async () => {
    const token = ["xoxp-", "router-sealed"].join("");
    const slack = slackFor((bearer) => (bearer === token ? { ok: true, team_id: person.team, user_id: person.user } : { ok: false, error: "invalid_auth" }));
    const payload = (claims: unknown) => toBase64Url(Buffer.from(JSON.stringify(claims)));
    const signature = toBase64Url(new Uint8Array(32));
    const otherHub = toBase64Url(await crypto.subtle.exportKey("spki", (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])).publicKey));
    for (const credentialOf of [
      () => "a-credential",
      () => `${payload(person)}.${signature}.more`,
      () => `${payload(person)}.`,
      () => `not json.${signature}`,
      () => `${payload([person.team, person.user])}.${signature}`,
      (hub: string) => credentialFor({ team: person.team, user: "U0000000002" }, hub),
      (hub: string) => credentialFor({ team: "T0000000002", user: person.user }, hub),
      () => credentialFor(person, otherHub),
      () => credentialFor(person),
      (hub: string) => issueCredential(["test", "credential", "key", "of", "enough", "length"].join("-"), credentialClaims({ ...person, fingerprint: fingerprintOf(hub), generation: 1 }, Date.now() - 91 * 24 * 60 * 60_000)),
      (hub: string) => `${payload({ ...person, fingerprint: fingerprintOf(hub), generation: 1 })}.${signature}`,
    ]) {
      const home = temp.make("home-");
      const printed: string[] = [];
      let encryptionKey = "";
      let credential = "";
      const router = scriptedRouter([
        async (hello) => {
          const register = "register" in hello ? hello.register : { encryptionKey: "", signingKey: "" };
          encryptionKey = register.encryptionKey;
          credential = credentialOf(register.signingKey);
          return challenge();
        },
        registered(slackLink),
        async () => JSON.stringify({ type: "paired", ...person, credential, token: await sealToken(encryptionKey, token) }),
      ]);
      const code = await slackTrigger(["pair"], pairDeps(home, router, slack.base, { print: (line) => printed.push(line), readSecret: async () => wellShapedCode }));

      expect([credential, code, failure(printed)]).toEqual([credential, 1, "Pairing failed: The router sent a credential that is not for this hub and the person it named.\nNext: Run hedge slack-trigger pair again."]);
      expect(existsSync(sharedSecretPath(home))).toBe(false);
    }
  });

  test("refuses a message from the router it cannot read, a pairing without its credential, and a token it cannot open, and saves nothing", async () => {
    const slack = slackFor(() => ({ ok: true, team_id: person.team, user_id: person.user }));
    const incomplete = JSON.stringify({ type: "paired", team: person.team, user: person.user, token: { epk: "AAAA", iv: "AAAA", ciphertext: "AAAA" } });
    let hub = "";
    const unopenable = async () => JSON.stringify({ type: "paired", team: person.team, user: person.user, credential: credentialFor(person, hub), token: { epk: "AAAA", iv: "AAAA", ciphertext: "AAAA" } });
    const hello = async (frame: HubToRouter) => ((hub = "register" in frame ? frame.register.signingKey : ""), challenge());
    for (const [replies, said] of [
      [["not json"], "The router sent a message Hedge cannot read."],
      [[challenge(), registered(slackLink), incomplete], "The router sent an incomplete pairing."],
      [[hello, registered(slackLink), unopenable], "The router sent a token Hedge cannot open."],
    ] as const) {
      const home = temp.make("home-");
      const printed: string[] = [];
      const code = await slackTrigger(["pair"], pairDeps(home, scriptedRouter([...replies]), slack.base, { print: (line) => printed.push(line), readSecret: async () => wellShapedCode }));

      expect([code, failure(printed)]).toEqual([1, `Pairing failed: ${said}\nNext: Run hedge slack-trigger pair again.`]);
      expect(existsSync(sharedSecretPath(home))).toBe(false);
    }
  });

  test("ends the pairing as soon as the router sends any message while the pairing code is asked, and gives the terminal back", async () => {
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    for (const [frame, said] of [
      ["not json", "The router sent a message Hedge cannot read."],
      [JSON.stringify({ type: "ready" }), "The router answered out of order."],
    ] as const) {
      const home = temp.make("home-");
      const printed: string[] = [];
      const sockets: Array<{ send(frame: string): unknown; close(): unknown }> = [];
      const keyboard = keyboardAtPrompt(() => sockets[0]?.send(frame));
      const code = await slackTrigger(["pair"], pairDeps(home, scriptedRouter([challenge(), registered(slackLink)], sockets), slack.base, { print: (line) => printed.push(line), terminal: keyboard.terminal }));

      expect([code, failure(printed)]).toEqual([1, `Pairing failed: ${said}\nNext: Run hedge slack-trigger pair again.`]);
      expect(keyboard.rawModes).toEqual([true, false]);
      expect(keyboard.keys.isPaused()).toBe(true);
      expect(existsSync(sharedSecretPath(home))).toBe(false);
    }
  });

  test("says the router is busy when every pairing slot holds a finished sign-in, and saves nothing", async () => {
    const router = await routerUnderTest({ clientAddressHeader: testSourceHeader });
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    const signedIn = async (index: number) => {
      const hub = await TestHub.connect(router.router.url, undefined, `198.51.100.${index + 1}`);
      const registered = await hub.register("another hub");
      if (registered.type !== "registered") throw new Error(`expected registered, got ${JSON.stringify(registered)}`);
      const approval = router.slackApi.approve(person.team, `U${String(index + 1).padStart(10, "0")}`);
      const page = await fetch(new URL(`/slack/oauth/callback?${new URLSearchParams({ code: approval.code, state: new URL(registered.signInUrl).searchParams.get("state") ?? "" })}`, router.router.url));
      await page.text();
      return hub;
    };
    const hubs: TestHub[] = [];
    while (hubs.length < 100) hubs.push(...(await Promise.all(Array.from({ length: 5 }, (_, offset) => signedIn(hubs.length + offset)))));
    router.clock.advance(2 * 60_000);
    stops.push(() => void hubs.forEach((hub) => hub.close()));
    const home = temp.make("home-");
    const printed: string[] = [];
    const code = await slackTrigger(["pair"], pairDeps(home, router, slack.base, { print: (line) => printed.push(line), readSecret: async () => { throw new Error("pair asked for the code on a full router"); } }));

    expect([code, failure(printed)]).toEqual([1, "Pairing failed: The router has too many pairings under way.\nNext: Wait a few minutes, then run hedge slack-trigger pair again."]);
    expect(existsSync(sharedSecretPath(home))).toBe(false);
  });

  test("says the connection was lost when the router's socket closes at the prompt without ending the pairing, and gives the terminal back", async () => {
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const printed: string[] = [];
    const sockets: Array<{ send(frame: string): unknown; close(): unknown }> = [];
    const keyboard = keyboardAtPrompt(() => sockets[0]?.close());
    const code = await slackTrigger(["pair"], pairDeps(home, scriptedRouter([challenge(), registered(slackLink)], sockets), slack.base, { print: (line) => printed.push(line), terminal: keyboard.terminal }));

    expect([code, failure(printed)]).toEqual([1, "Pairing failed: The connection to the router closed before the pairing finished.\nNext: Run hedge slack-trigger pair again."]);
    expect(keyboard.rawModes).toEqual([true, false]);
    expect(existsSync(sharedSecretPath(home))).toBe(false);
  });

  test("reports a router message that came in the same write as the sign-in link as out of order, gives the terminal back, and saves nothing", async () => {
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const printed: string[] = [];
    const keyboard = keyboardAtPrompt(() => {});
    keyboard.keys.write(`${wellShapedCode}\n`);
    const code = await slackTrigger(["pair"], pairDeps(home, scriptedRouter([challenge(), [registered(slackLink), JSON.stringify({ type: "ready" })], []]), slack.base, { print: (line) => printed.push(line), terminal: keyboard.terminal }));

    expect([code, failure(printed)]).toEqual([1, "Pairing failed: The router answered out of order.\nNext: Run hedge slack-trigger pair again."]);
    expect(keyboard.rawModes.at(-1) ?? false).toBe(false);
    expect(existsSync(sharedSecretPath(home))).toBe(false);
  });

  test("asks for the code for the link's 10 minutes even when this machine's clock is past the sign-in's expiry", async () => {
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    let atPrompt = () => {};
    const prompted = new Promise<void>((resolve) => (atPrompt = resolve));
    jest.useFakeTimers();
    stops.push(() => jest.useRealTimers());
    let exit: number | undefined;
    const router = scriptedRouter([challenge(), JSON.stringify({ type: "registered", signInUrl: slackLink, expiresAt: new Date(Date.now() - 3_600_000).toISOString() })]);
    const printed: string[] = [];
    const pairing = slackTrigger(["pair"], pairDeps(temp.make("home-"), router, slack.base, { print: (line) => printed.push(line), readSecret: () => (atPrompt(), new Promise<string>(() => {})) })).then((code) => (exit = code));
    await prompted;
    jest.advanceTimersByTime(599_000);
    for (let turn = 0; turn < 10; turn++) await Promise.resolve();
    expect(exit).toBeUndefined();
    jest.advanceTimersByTime(1_000);

    expect([await pairing, failure(printed)]).toEqual([1, "Pairing failed: The sign-in's 10 minutes ran out before the pairing code came back.\nNext: Run hedge slack-trigger pair again, and sign in within 10 minutes."]);
  });

  test("asks for the code for at most an hour when the sign-in's expiry is far past this machine's clock", async () => {
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    let atPrompt = () => {};
    const prompted = new Promise<void>((resolve) => (atPrompt = resolve));
    jest.useFakeTimers();
    stops.push(() => jest.useRealTimers());
    let exit: number | undefined;
    const router = scriptedRouter([challenge(), JSON.stringify({ type: "registered", signInUrl: slackLink, expiresAt: new Date(Date.now() + 61 * 24 * 3_600_000).toISOString() })]);
    const printed: string[] = [];
    const pairing = slackTrigger(["pair"], pairDeps(temp.make("home-"), router, slack.base, { print: (line) => printed.push(line), readSecret: () => (atPrompt(), new Promise<string>(() => {})) })).then((code) => (exit = code));
    await prompted;
    jest.advanceTimersByTime(3_599_000);
    for (let turn = 0; turn < 10; turn++) await Promise.resolve();
    expect(exit).toBeUndefined();
    jest.advanceTimersByTime(1_000);

    expect([await pairing, failure(printed)]).toEqual([1, "Pairing failed: The sign-in's 10 minutes ran out before the pairing code came back.\nNext: Run hedge slack-trigger pair again, and sign in within 10 minutes."]);
  });

  test("keeps one deadline across prompts, so text that is not a pairing code adds no time", async () => {
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    const answers: Array<(text: string) => void> = [];
    const waiting: Array<() => void> = [];
    const prompt = () => new Promise<void>((resolve) => waiting.push(resolve));
    jest.useFakeTimers();
    stops.push(() => jest.useRealTimers());
    let exit: number | undefined;
    const router = scriptedRouter([challenge(), JSON.stringify({ type: "registered", signInUrl: slackLink, expiresAt: new Date(Date.now() - 3_600_000).toISOString() })]);
    const printed: string[] = [];
    const first = prompt();
    const pairing = slackTrigger(["pair"], pairDeps(temp.make("home-"), router, slack.base, { print: (line) => printed.push(line), readSecret: () => new Promise<string>((resolve) => (answers.push(resolve), waiting.splice(0).forEach((wake) => wake()))) })).then((code) => (exit = code));
    await first;
    jest.advanceTimersByTime(500_000);
    const second = prompt();
    answers[0]!("not the code");
    await second;
    jest.advanceTimersByTime(99_000);
    for (let turn = 0; turn < 10; turn++) await Promise.resolve();
    expect(exit).toBeUndefined();
    jest.advanceTimersByTime(1_000);

    expect([await pairing, failure(printed)]).toEqual([1, "Pairing failed: The sign-in's 10 minutes ran out before the pairing code came back.\nNext: Run hedge slack-trigger pair again, and sign in within 10 minutes."]);
  });

  test("sends no code pasted after the sign-in's time ran out, even before its timer fires", async () => {
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    const heard: HubToRouter[] = [];
    const printed: string[] = [];
    const router = scriptedRouter([challenge(), registered(slackLink), async (frame) => (heard.push(frame), JSON.stringify({ type: "code-refused", triesLeft: 0 }))]);
    let answer = (_text: string) => {};
    const prompted = Promise.withResolvers<void>();
    const pairing = slackTrigger(["pair"], pairDeps(temp.make("home-"), router, slack.base, { print: (line) => printed.push(line), readSecret: () => new Promise<string>((resolve) => ((answer = resolve), prompted.resolve())) }));
    await prompted.promise;
    stops.push(() => setSystemTime());
    setSystemTime(new Date(Date.now() + 61 * 60_000));
    answer(wellShapedCode);

    expect([await pairing, failure(printed), heard]).toEqual([1, "Pairing failed: The sign-in's 10 minutes ran out before the pairing code came back.\nNext: Run hedge slack-trigger pair again, and sign in within 10 minutes.", []]);
  });

  test("sends no code when a router message came in the same write as the sign-in link", async () => {
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    const heard: HubToRouter[] = [];
    const printed: string[] = [];
    const router = scriptedRouter([challenge(), [registered(slackLink), JSON.stringify({ type: "code-refused", triesLeft: 3 })], async (frame) => (heard.push(frame), JSON.stringify({ type: "code-refused", triesLeft: 0 }))]);
    const code = await slackTrigger(["pair"], pairDeps(temp.make("home-"), router, slack.base, { print: (line) => printed.push(line), readSecret: async () => wellShapedCode }));

    expect([code, failure(printed), heard]).toEqual([1, "Pairing failed: The router answered out of order.\nNext: Run hedge slack-trigger pair again.", []]);
  });

  test("ends the prompt when the sign-in's time runs out, even when the router goes silent without closing the connection", async () => {
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const printed: string[] = [];
    let atPrompt = () => {};
    const prompted = new Promise<void>((resolve) => (atPrompt = resolve));
    const expiresAt = new Date(Date.now() + 900_000).toISOString();
    jest.useFakeTimers();
    stops.push(() => jest.useRealTimers());
    let exit: number | undefined;
    const router = scriptedRouter([challenge(), JSON.stringify({ type: "registered", signInUrl: slackLink, expiresAt })]);
    const pairing = slackTrigger(["pair"], pairDeps(home, router, slack.base, { print: (line) => printed.push(line), readSecret: () => (atPrompt(), new Promise<string>(() => {})) })).then((code) => (exit = code));
    await prompted;
    jest.advanceTimersByTime(899_000);
    for (let turn = 0; turn < 10; turn++) await Promise.resolve();
    expect(exit).toBeUndefined();
    jest.advanceTimersByTime(1_000);

    expect(await pairing).toBe(1);
    expect(failure(printed)).toBe("Pairing failed: The sign-in's 10 minutes ran out before the pairing code came back.\nNext: Run hedge slack-trigger pair again, and sign in within 10 minutes.");
    expect(existsSync(sharedSecretPath(home))).toBe(false);
  });

  test("says Hedge could not connect when the router takes the connection but never answers it", async () => {
    let accepted = () => {};
    const reached = new Promise<void>((resolve) => (accepted = resolve));
    const mute = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { open: () => accepted(), data: () => {} } });
    stops.push(() => mute.stop(true));
    const router = `http://127.0.0.1:${mute.port}`;
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    const printed: string[] = [];
    jest.useFakeTimers();
    stops.push(() => jest.useRealTimers());
    const pairing = slackTrigger(["pair"], pairDeps(temp.make("home-"), `${router}/`, slack.base, { print: (line) => printed.push(line), readSecret: neverAsked }));
    await reached;
    jest.advanceTimersByTime(30_000);

    expect(await pairing).toBe(1);
    expect(failure(printed)).toBe(`Pairing failed: Hedge could not connect to the router at ${router}.\nNext: Check slack.router in hedge settings, or wait a few minutes if the router is busy. Then run hedge slack-trigger pair again.`);
  });

  test("refuses a sign-in link or expiry that is not text", async () => {
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    for (const reply of [{ signInUrl: { toString: 1 }, expiresAt: "2026-12-05T10:10:00.000Z" }, { signInUrl: slackLink, expiresAt: { toString: 1 } }]) {
      const printed: string[] = [];
      const code = await slackTrigger(["pair"], pairDeps(temp.make("home-"), scriptedRouter([challenge(), JSON.stringify({ type: "registered", ...reply })]), slack.base, { print: (line) => printed.push(line), readSecret: neverAsked }));

      expect([code, failure(printed)]).toEqual([1, "Pairing failed: The router sent a message Hedge cannot read.\nNext: Run hedge slack-trigger pair again."]);
    }
  });

  test("says Hedge could not connect, and to check the address or wait, when every handshake slot of its address is taken and the router refuses the connection", async () => {
    const router = await routerUnderTest();
    const waiting = await Promise.all(Array.from({ length: 5 }, () => new Promise<WebSocket>((resolve) => {
      const socket = new WebSocket(new URL("/hub", router.router.url.href.replace(/^http/, "ws")));
      socket.onopen = () => resolve(socket);
    })));
    stops.push(() => waiting.forEach((socket) => socket.close()));
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    const printed: string[] = [];
    const code = await slackTrigger(["pair"], pairDeps(temp.make("home-"), router, slack.base, { print: (line) => printed.push(line), readSecret: async () => { throw new Error("pair asked for the code on a full router"); } }));

    expect([code, failure(printed)]).toEqual([1, `Pairing failed: Hedge could not connect to the router at ${router.router.url.origin}.\nNext: Check slack.router in hedge settings, or wait a few minutes if the router is busy. Then run hedge slack-trigger pair again.`]);
  });

  test("says the router stopped answering after 30 seconds of silence, not before, and saves nothing", async () => {
    let heardHello = () => {};
    const hello = new Promise<void>((resolve) => (heardHello = resolve));
    const silent = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (request, server) => (server.upgrade(request) ? undefined : new Response("not a socket", { status: 400 })), websocket: { message: () => heardHello() } });
    stops.push(() => silent.stop(true));
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const printed: string[] = [];
    jest.useFakeTimers();
    stops.push(() => jest.useRealTimers());
    let exit: number | undefined;
    const pairing = slackTrigger(["pair"], pairDeps(home, `http://127.0.0.1:${silent.port}/`, slack.base, { print: (line) => printed.push(line), readSecret: async () => { throw new Error("pair asked for the code of a silent router"); } })).then((code) => (exit = code));
    await hello;
    jest.advanceTimersByTime(29_999);
    for (let turn = 0; turn < 10; turn++) await Promise.resolve();
    expect(exit).toBeUndefined();
    jest.advanceTimersByTime(1);

    expect(await pairing).toBe(1);
    expect(failure(printed)).toBe("Pairing failed: The router stopped answering.\nNext: Wait a few minutes, then run hedge slack-trigger pair again.");
    expect(existsSync(sharedSecretPath(home))).toBe(false);
  });

  test("names no message type the router made up when it answers out of order", async () => {
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    const printed: string[] = [];
    const code = await slackTrigger(["pair"], pairDeps(temp.make("home-"), scriptedRouter([JSON.stringify({ type: "\u001b[31mevil" })]), slack.base, { print: (line) => printed.push(line), readSecret: neverAsked }));

    expect([code, failure(printed)]).toEqual([1, "Pairing failed: The router answered out of order.\nNext: Run hedge slack-trigger pair again."]);
    expect(printed.join("\n")).not.toContain("evil");
  });
});

describe("hedge slack-trigger pair --agent", () => {
  const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
  type Step = { step: string; signInUrl?: string; hub?: string; codeFile?: string; reason?: string; next?: string; triesLeft?: number; team?: string; user?: string };

  function agentRun(home: string, router: TestRouter | string, slackBase: string, onStep: (step: Step, steps: Step[]) => Promise<void> | void = () => {}) {
    const printed: string[] = [];
    const steps: Step[] = [];
    const deps = pairDeps(home, router, slackBase, {
      print: (line) => {
        printed.push(line);
        const step = JSON.parse(line) as Step;
        steps.push(step);
        void onStep(step, steps);
      },
      sleep: nextTurn,
    });
    return { printed, steps, done: slackTrigger(["pair", "--agent"], deps) };
  }

  const handOver = (codeFile: string, code: string) => {
    writeFileSync(`${codeFile}.part`, code, { mode: 0o600 });
    renameSync(`${codeFile}.part`, codeFile);
  };

  test("tells the person to ask for a router update when they paste six words from an older router's page, and sends no words to the router", async () => {
    const heard: unknown[] = [];
    const router = scriptedRouter([challenge(), registered(slackLink), async (frame) => (heard.push(frame), JSON.stringify({ type: "code-refused", triesLeft: 0 }))]);
    const pasted = ["acid acorn actor adapt agent alarm", "Acid  Acorn\tactor adapt agent alarm\n", wellShapedCode];
    const run = agentRun(temp.make("home-"), router, "http://127.0.0.1:9/api", (step) => {
      if (step.step !== "failed") handOver(step.codeFile ?? "", pasted.shift() ?? "");
    });
    const sixWords = "That looks like six words instead of a pairing code starting with hsp_. If Slack's page showed six words, cancel pairing and ask the router's operator to update the router. Otherwise paste the code starting with hsp_ from the page.";

    expect(await run.done).toBe(1);
    expect(run.steps.map((step) => [step.step, step.reason])).toEqual([["sign-in", undefined], ["retry", sixWords], ["retry", sixWords], ["failed", expect.stringContaining("five tries did not match")]]);
    expect(heard).toEqual([{ type: "code", code: wellShapedCode }]);
  });

  test("prints only JSON lines, takes the pairing code from the file it names, and pairs", async () => {
    const router = await routerUnderTest();
    let token = "";
    const slack = slackFor((sent) => (sent === token ? { ok: true, team_id: person.team, user_id: person.user } : { ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    let shownCode = "";
    const run = agentRun(home, router, slack.base, async (step) => {
      if (step.step !== "sign-in") return;
      const signedIn = await signIn(router, [step.signInUrl ?? ""]);
      [token, shownCode] = [signedIn.token, signedIn.code];
      handOver(step.codeFile ?? "", `${shownCode}\n`);
    });

    expect(await run.done).toBe(0);
    expect(run.steps.map((step) => step.step)).toEqual(["sign-in", "paired"]);
    expect(run.steps[0]).toMatchObject({ hub: hostname() });
    expect(run.steps[1]).toEqual({ step: "paired", team: person.team, user: person.user });
    expect(run.printed.join("\n")).not.toContain(shownCode);
    expect(run.printed.join("\n")).not.toContain(token);
    expect(dirname(dirname(run.steps[0]!.codeFile!))).toBe(join(home, "slack-pair"));
    expect(existsSync(dirname(run.steps[0]!.codeFile!))).toBe(false);
    expect(JSON.parse(readFileSync(sharedSecretPath(home), "utf8")).userToken).toBe(token);
  });

  test("asks for a wrong code again at a new file, and pairs with the right one", async () => {
    const router = await routerUnderTest();
    let token = "";
    const slack = slackFor((sent) => (sent === token ? { ok: true, team_id: person.team, user_id: person.user } : { ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    let shownCode = "";
    const run = agentRun(home, router, slack.base, async (step) => {
      if (step.step === "sign-in") {
        const signedIn = await signIn(router, [step.signInUrl ?? ""]);
        [token, shownCode] = [signedIn.token, signedIn.code];
        handOver(step.codeFile ?? "", wrongCode);
      }
      if (step.step === "retry") handOver(step.codeFile ?? "", shownCode);
    });

    expect(await run.done).toBe(0);
    expect(run.steps.map((step) => step.step)).toEqual(["sign-in", "retry", "paired"]);
    expect(run.steps[1]).toMatchObject({ reason: "That code does not match the page. 4 tries left.", triesLeft: 4 });
    expect(run.steps[1]!.codeFile).not.toBe(run.steps[0]!.codeFile);
  });

  const unreadHandOver = { reason: "Hedge could not read the code that was handed over. Paste it again.", handOver: "Hedge reads only a regular file of your own user that you may read, with one link and at most 4 KiB, moved into place with one rename." };

  test("never follows a link at the code file, says the hand-over broke a rule, asks again at a new file, and leaves the linked file alone", async () => {
    const router = await routerUnderTest();
    let token = "";
    const slack = slackFor((sent) => (sent === token ? { ok: true, team_id: person.team, user_id: person.user } : { ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const elsewhere = join(temp.make("elsewhere-"), "code");
    let shownCode = "";
    const run = agentRun(home, router, slack.base, async (step) => {
      if (step.step === "sign-in") {
        const signedIn = await signIn(router, [step.signInUrl ?? ""]);
        [token, shownCode] = [signedIn.token, signedIn.code];
        writeFileSync(elsewhere, shownCode);
        symlinkSync(elsewhere, step.codeFile ?? "");
      }
      if (step.step === "retry") handOver(step.codeFile ?? "", shownCode);
    });

    expect(await run.done).toBe(0);
    expect(run.steps.map((step) => step.step)).toEqual(["sign-in", "retry", "paired"]);
    expect(run.steps[1]).toEqual({ step: "retry", ...unreadHandOver, codeFile: expect.any(String) });
    expect(run.steps[1]!.codeFile).not.toBe(run.steps[0]!.codeFile);
    expect(readFileSync(elsewhere, "utf8")).toBe(shownCode);
  });

  test("takes a folder at the code file as a broken hand-over, keeps it and what it holds, and asks again", async () => {
    const router = await routerUnderTest();
    let token = "";
    const slack = slackFor((sent) => (sent === token ? { ok: true, team_id: person.team, user_id: person.user } : { ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    let shownCode = "";
    const run = agentRun(home, router, slack.base, async (step) => {
      if (step.step === "sign-in") {
        const signedIn = await signIn(router, [step.signInUrl ?? ""]);
        [token, shownCode] = [signedIn.token, signedIn.code];
        mkdirSync(join(step.codeFile ?? "", "inside"), { recursive: true });
      }
      if (step.step === "retry") handOver(step.codeFile ?? "", shownCode);
    });

    expect(await run.done).toBe(0);
    expect(run.steps.map((step) => step.step)).toEqual(["sign-in", "retry", "paired"]);
    expect(run.steps[1]).toMatchObject(unreadHandOver);
    expect(existsSync(join(run.steps[0]!.codeFile!, "inside"))).toBe(true);
  });

  test("gives the sign-in link back when the code came before the Slack sign-in, and counts no try", async () => {
    const router = await routerUnderTest();
    let token = "";
    const slack = slackFor((sent) => (sent === token ? { ok: true, team_id: person.team, user_id: person.user } : { ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    let link = "";
    const run = agentRun(home, router, slack.base, async (step) => {
      if (step.step === "sign-in") (link = step.signInUrl ?? ""), handOver(step.codeFile ?? "", wrongCode);
      if (step.step === "retry") {
        const signedIn = await signIn(router, [link]);
        token = signedIn.token;
        handOver(step.codeFile ?? "", signedIn.code);
      }
    });

    expect(await run.done).toBe(0);
    expect(run.steps.map((step) => step.step)).toEqual(["sign-in", "retry", "paired"]);
    expect(run.steps[1]).toEqual({ step: "retry", reason: "The Slack sign-in has not finished. Finish it on Slack's page, then send the code from the page that follows.", signInUrl: link, codeFile: expect.any(String) });
  });

  test("keeps both causes, and the link, when an older router answers an early code without saying the sign-in is pending", async () => {
    const home = temp.make("home-");
    const router = scriptedRouter([challenge(), registered(slackLink), JSON.stringify({ type: "code-refused", triesLeft: 5 }), JSON.stringify({ type: "code-refused", triesLeft: 4 }), JSON.stringify({ type: "code-refused", triesLeft: 0 })]);
    const run = agentRun(home, router, "http://127.0.0.1:9/api", (step) => {
      if (step.step !== "failed") handOver(step.codeFile ?? "", wrongCode);
    });

    expect(await run.done).toBe(1);
    expect(run.steps.slice(1, 3)).toEqual([
      { step: "retry", reason: "That code does not match the page, or the Slack sign-in has not finished. 5 tries left.", signInUrl: slackLink, codeFile: expect.any(String) },
      { step: "retry", reason: "That code does not match the page. 4 tries left.", triesLeft: 4, codeFile: expect.any(String) },
    ]);
  });

  test("finishes saving a pairing when SIGTERM comes during the save, and reports what it saved", async () => {
    const router = await routerUnderTest();
    let token = "";
    const slack = slackFor((sent) => (sent === token ? { ok: true, team_id: person.team, user_id: person.user } : { ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const store = secretStore(home, "slack");
    const exits: number[] = [];
    const listening: number[] = [];
    const steps: Step[] = [];
    const code = await slackTrigger(["pair", "--agent"], pairDeps(home, router, slack.base, {
      sleep: nextTurn,
      exit: (code) => void exits.push(code),
      secrets: { ...store, write: async (name: string, value: string) => (process.emit("SIGTERM"), listening.push(process.listenerCount("SIGTERM")), process.emit("SIGTERM"), store.write(name, value)) },
      print: (line) => {
        const step = JSON.parse(line) as Step;
        steps.push(step);
        if (step.step === "sign-in") void signIn(router, [step.signInUrl ?? ""]).then((signedIn) => ((token = signedIn.token), handOver(step.codeFile ?? "", signedIn.code)));
      },
    }));

    expect([code, exits, steps.map((step) => step.step)]).toEqual([0, [], ["sign-in", "paired"]]);
    expect(listening[0]).toBeGreaterThan(0);
    expect(JSON.parse(readFileSync(sharedSecretPath(home), "utf8")).userToken).toBe(token);
  });

  test("stops on SIGTERM while it waits for the code, says so as one JSON line, and exits 130, even when it cannot remove its folder", async () => {
    const router = await routerUnderTest();
    const home = temp.make("home-");
    const exits: number[] = [];
    const steps: Step[] = [];
    await slackTrigger(["pair", "--agent"], pairDeps(home, router, "http://127.0.0.1:9/api", {
      sleep: nextTurn,
      exit: (code) => void exits.push(code),
      print: (line) => {
        const step = JSON.parse(line) as Step;
        steps.push(step);
        if (step.step !== "sign-in") return;
        chmodSync(join(home, "state"), 0o500);
        process.emit("SIGTERM");
        chmodSync(join(home, "state"), 0o700);
      },
    }));

    expect(exits).toEqual([130]);
    expect(steps).toEqual([expect.objectContaining({ step: "sign-in" }), { step: "failed", reason: "Stopped before the pairing finished.", next: "Run hedge slack-trigger pair again." }]);
  });

  test("names the router's cause and the next step as a JSON line when the Slack account belongs to another workspace", async () => {
    const router = await routerUnderTest();
    const slack = slackFor(() => ({ ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const run = agentRun(home, router, slack.base, async (step) => {
      if (step.step === "sign-in") await signIn(router, [step.signInUrl ?? ""], { team: "T0000000002", user: person.user });
    });

    expect(await run.done).toBe(1);
    expect(run.steps.at(-1)).toEqual({ step: "failed", reason: "The Slack account you signed in with may not use the shared Hedge app.", next: "Sign in with your account in the workspace that has the shared Hedge app, or ask the router's operator if the router restricts which accounts may use it. Run hedge slack-trigger pair again." });
    expect(existsSync(sharedSecretPath(home))).toBe(false);
  });

  test("names a cause it cannot read from the router as the generic one", async () => {
    const home = temp.make("home-");
    const router = scriptedRouter([challenge(), [registered(slackLink), JSON.stringify({ type: "code-refused", triesLeft: 0, ended: "\u001b[31mspoofed" })]]);
    const run = agentRun(home, router, "http://127.0.0.1:9/api");

    expect(await run.done).toBe(1);
    expect(run.steps.at(-1)).toEqual({ step: "failed", reason: "The router ended the pairing before the pairing code came back. The Slack sign-in page says why.", next: "Run hedge slack-trigger pair again." });
  });

  test("refuses a second pairing as a JSON line while the first waits for the code, and lets the first finish", async () => {
    const router = await routerUnderTest();
    let token = "";
    const slack = slackFor((sent) => (sent === token ? { ok: true, team_id: person.team, user_id: person.user } : { ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    let asked = () => {};
    const waiting = new Promise<void>((resolve) => (asked = resolve));
    let first: Step | undefined;
    const run = agentRun(home, router, slack.base, (step) => {
      if (step.step === "sign-in") (first = step), asked();
    });
    await waiting;
    const second = agentRun(home, "http://127.0.0.1:9/", "http://127.0.0.1:9/api");

    expect(await second.done).toBe(1);
    expect(second.steps).toEqual([{ step: "failed", reason: "Another hedge slack-trigger pair runs on this hub.", next: "Let it finish, or stop it, then run hedge slack-trigger pair again." }]);
    const signedIn = await signIn(router, [first!.signInUrl ?? ""]);
    token = signedIn.token;
    handOver(first!.codeFile ?? "", signedIn.code);
    expect(await run.done).toBe(0);
  });

  test("leaves alone a pair- folder that it did not make in this run", async () => {
    const home = temp.make("home-");
    const inbox = join(home, "slack-pair");
    const named = join(inbox, "pair-notes");
    const opened = join(inbox, "pair-ABCdef");
    for (const folder of [named, opened]) mkdirSync(folder, { recursive: true });
    for (const folder of [named, opened]) chmodSync(folder, 0o700);
    for (const folder of [named, opened]) writeFileSync(join(folder, "code-1"), "mine");
    await slackTrigger(["pair", "--agent"], pairDeps(home, "http://127.0.0.1:9/", "http://127.0.0.1:9/api", { print: () => {} }));

    expect([readFileSync(join(named, "code-1"), "utf8"), readFileSync(join(opened, "code-1"), "utf8")]).toEqual(["mine", "mine"]);
  });

  test("refuses as a JSON line when it cannot make its folder", async () => {
    const home = temp.make("home-");
    writeFileSync(join(home, "state"), "a file where the folder goes");
    const printed: string[] = [];
    const code = await slackTrigger(["pair", "--agent"], pairDeps(home, "http://127.0.0.1:9/", "http://127.0.0.1:9/api", { print: (line) => printed.push(line) }));

    expect([code, printed.map((line) => JSON.parse(line))]).toEqual([1, [{ step: "failed", reason: "Hedge could not prepare the pairing's folder (EEXIST).", next: "Check that you can write to ~/.local/state/hedge/slack, then run hedge slack-trigger pair again." }]]);
  });

  test("ends with a failed line, not a crash, on an error it did not expect", async () => {
    const router = await routerUnderTest();
    const printed: string[] = [];
    const code = await slackTrigger(["pair"], pairDeps(temp.make("home-"), router, "http://127.0.0.1:9/api", { print: (line) => printed.push(line), readSecret: async () => { throw new Error("the keyboard went away"); } }));

    expect(code).toBe(1);
    expect(failure(printed)).toBe("Pairing failed: Hedge stopped on an unexpected error.\nNext: Run hedge slack-trigger pair again.");
  });

  test("refuses as a JSON line on a machine that is not the hub", async () => {
    const home = temp.make("home-");
    const printed: string[] = [];
    const code = await slackTrigger(["pair", "--agent"], pairDeps(home, "http://127.0.0.1:9/", "http://127.0.0.1:9/api", { print: (line) => printed.push(line), onHub: false }));

    expect([code, printed.map((line) => JSON.parse(line))]).toEqual([1, [{ step: "failed", reason: "This machine is not your hub. Pairing runs on the hub, where the Slack trigger runs.", next: "Run hedge slack-trigger pair on your hub." }]]);
  });

  test("serves the sign-in page and the refusal page with the same Hedge mark as the site", async () => {
    const router = await routerUnderTest();
    let token = "";
    const slack = slackFor((sent) => (sent === token ? { ok: true, team_id: person.team, user_id: person.user } : { ok: false, error: "invalid_auth" }));
    const pages: string[] = [];
    const run = agentRun(temp.make("home-"), router, slack.base, async (step) => {
      if (step.step !== "sign-in") return;
      const state = new URL(step.signInUrl ?? "").searchParams.get("state") ?? "";
      const approval = router.slackApi.approve(person.team, person.user);
      token = `xoxp-${approval.tokenParts[0]}-${approval.tokenParts[1]}`;
      pages.push(await (await fetch(new URL(`/slack/oauth/callback?${new URLSearchParams({ code: approval.code, state })}`, router.router.url))).text());
      pages.push(await (await fetch(new URL(`/slack/oauth/callback?${new URLSearchParams({ code: approval.code, state })}`, router.router.url))).text());
      handOver(step.codeFile ?? "", pages[0]!.match(/<p id="code">(hsp_[A-Za-z0-9_-]{32})<\/p>/)?.[1] ?? "");
    });

    expect(await run.done).toBe(0);
    expect(pages.map((page) => [page.includes(siteMark), /<h1>[^<]+<\/h1>/.exec(page)?.[0]])).toEqual([[true, expect.stringContaining("<h1>")], [true, expect.stringContaining("<h1>")]]);
    expect(pages[0]).not.toBe(pages[1]);
  });

  test("reports the pairing it saved and frees the lock when it cannot remove its folder afterwards", async () => {
    const router = await routerUnderTest();
    let token = "";
    const slack = slackFor((sent) => (sent === token ? { ok: true, team_id: person.team, user_id: person.user } : { ok: false, error: "invalid_auth" }));
    const home = temp.make("home-");
    const store = secretStore(home, "slack");
    const steps: Step[] = [];
    const code = await slackTrigger(["pair", "--agent"], pairDeps(home, router, slack.base, {
      sleep: nextTurn,
      secrets: { ...store, write: async (name: string, value: string) => (await store.write(name, value), chmodSync(join(home, "state"), 0o500)) },
      print: (line) => {
        const step = JSON.parse(line) as Step;
        steps.push(step);
        if (step.step === "sign-in") void signIn(router, [step.signInUrl ?? ""]).then((signedIn) => ((token = signedIn.token), handOver(step.codeFile ?? "", signedIn.code)));
      },
    }));
    chmodSync(join(home, "state"), 0o700);

    const again: string[] = [];
    await slackTrigger(["pair", "--agent"], pairDeps(home, "http://127.0.0.1:9/", "http://127.0.0.1:9/api", { print: (line) => again.push(line) }));

    expect([code, steps.map((step) => step.step)]).toEqual([0, ["sign-in", "paired"]]);
    expect(again.map((line) => (JSON.parse(line) as Step).reason)).not.toContain("Another hedge slack-trigger pair runs on this hub.");
    expect(again.length).toBeGreaterThan(0);
  });

  test("ends with a failed line naming the error, not a hand-over retry, when the code file cannot be opened for a reason other than its shape", async () => {
    const router = await routerUnderTest();
    const home = temp.make("home-");
    let folder = "";
    const run = agentRun(home, router, "http://127.0.0.1:9/api", (step) => {
      if (step.step !== "sign-in") return;
      folder = dirname(step.codeFile ?? "");
      rmSync(folder, { recursive: true });
      writeFileSync(folder, "A".repeat(32));
    });

    expect(await run.done).toBe(1);
    expect(run.steps.map((step) => step.step)).toEqual(["sign-in", "failed"]);
    expect(run.steps[1]!.reason).toBe("Hedge stopped on an unexpected error (ENOTDIR).");
    expect(readFileSync(folder, "utf8")).toBe("A".repeat(32));
  });

  test("leaves alone a folder that took the place of its attempt folder", async () => {
    const router = await routerUnderTest();
    let token = "";
    const slack = slackFor((sent) => (sent === token ? { ok: true, team_id: person.team, user_id: person.user } : { ok: false, error: "invalid_auth" }));
    let folder = "";
    const run = agentRun(temp.make("home-"), router, slack.base, async (step) => {
      if (step.step !== "sign-in") return;
      folder = dirname(step.codeFile ?? "");
      renameSync(folder, `${folder}-moved`);
      mkdirSync(folder, { mode: 0o700 });
      writeFileSync(join(folder, "notes"), "mine");
      const signedIn = await signIn(router, [step.signInUrl ?? ""]);
      token = signedIn.token;
      handOver(step.codeFile ?? "", signedIn.code);
    });

    expect(await run.done).toBe(0);
    expect(readFileSync(join(folder, "notes"), "utf8")).toBe("mine");
  });

  test("asks again at most once a second while the owner keeps handing over a link", async () => {
    const router = await routerUnderTest();
    let token = "";
    const slack = slackFor((sent) => (sent === token ? { ok: true, team_id: person.team, user_id: person.user } : { ok: false, error: "invalid_auth" }));
    let clock = 0;
    let shownCode = "";
    const steps: Step[] = [];
    const askedAt: number[] = [];
    const handOverLink = (codeFile: string) => symlinkSync(join(dirname(codeFile), "elsewhere"), codeFile);
    const signInThenHandOverLink = async (step: Step) => {
      const signedIn = await signIn(router, [step.signInUrl ?? ""]);
      [token, shownCode] = [signedIn.token, signedIn.code];
      handOverLink(step.codeFile ?? "");
    };
    const code = await slackTrigger(["pair", "--agent"], pairDeps(temp.make("home-"), router, slack.base, {
      sleep: async (ms) => {
        clock += ms;
        await nextTurn();
      },
      print: (line) => {
        const step = JSON.parse(line) as Step;
        steps.push(step);
        if (step.step === "sign-in") void signInThenHandOverLink(step);
        if (step.step !== "retry") return;
        askedAt.push(clock);
        if (askedAt.length < 3) handOverLink(step.codeFile ?? "");
        else handOver(step.codeFile ?? "", shownCode);
      },
    }));

    expect([code, steps.map((step) => step.step)]).toEqual([0, ["sign-in", "retry", "retry", "retry", "paired"]]);
    expect(askedAt.slice(1).map((at, index) => at - askedAt[index]! >= 1_000)).toEqual([true, true]);
  });

  test("takes no other word after pair", async () => {
    const printed: string[] = [];
    expect(await slackTrigger(["pair", "--json"], pairDeps(temp.make("home-"), "http://127.0.0.1:9/", "http://127.0.0.1:9/api", { print: (line) => printed.push(line) }))).toBe(2);
    expect(printed).toEqual(["Usage: hedge slack-trigger pair [--agent] | check | launch | title | send [--open-only]"]);
  });
});

