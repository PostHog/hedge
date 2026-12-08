import { join } from "node:path";
import { Window } from "happy-dom";
import type { HubKeys, TestRouter } from "../../slack-router/test-hub.ts";
import { fromBase64Url } from "../../slack-router/wire.ts";
import { secretStore } from "../../src/runner/context.ts";
import { slackTrigger, type SlackCommandDeps } from "./lib/command.ts";

export type Person = { team: string; user: string };

export async function signIn(router: TestRouter, printed: string[], who: Person) {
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

export async function savedKeys(saved: { signingKey: string; signingPrivateKey: string }): Promise<HubKeys> {
  const privateKey = await crypto.subtle.importKey("pkcs8", fromBase64Url(saved.signingPrivateKey), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const publicKey = await crypto.subtle.importKey("spki", fromBase64Url(saved.signingKey), { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]);
  return { signing: { privateKey, publicKey }, signingKey: saved.signingKey } as HubKeys;
}

export function pairDeps(home: string, router: TestRouter | string, slackBase: string, extra: Partial<SlackCommandDeps>): SlackCommandDeps {
  const threads = { start: async () => { throw new Error("pairing starts no thread"); }, send: async () => { throw new Error("pairing sends no message"); }, title: async () => { throw new Error("pairing reads no title"); } };
  return {
    env: { HEDGE_SETTINGS: JSON.stringify({ "slack.userId": "U0SETTING", "slack.router": typeof router === "string" ? router : router.router.url.href }) },
    home, slackUserId: () => "U0SETTING", slackEmoji: () => "t3code", secrets: secretStore(home, "slack"), stateDir: join(home, "state"), threads,
    print: () => {}, readStdin: async () => "", every: () => () => {}, run: async () => ({ code: 1, stdout: "", stderr: "pairing runs no program" }), slackBase, onHub: true, ...extra,
  };
}

type BotCall = ReturnType<TestRouter["slackApi"]["callsOf"]>[number];
const isPairingNotice = (call: BotCall) => call.args.text?.startsWith("A hub named ") === true && call.args.text.includes(" just paired with your Slack account");
export const postsBesidePairingNotices = (router: TestRouter) => router.slackApi.callsOf("chat.postMessage").filter((call) => !isPairingNotice(call));

const pairingNoticesTo = (router: TestRouter, who: Person) => router.slackApi.callsOf("chat.postMessage").filter((call) => call.args.channel === who.user && isPairingNotice(call)).length;

async function nextPairingNoticeTo(router: TestRouter, who: Person, seen: number) {
  const arrived = () => pairingNoticesTo(router, who) > seen;
  for (let turn = 0; turn < 2000 && !arrived(); turn += 1) await new Promise((wake) => setImmediate(wake));
  if (!arrived()) throw new Error("the router sent no pairing notice");
}

export async function pairHome(home: string, router: TestRouter, slackBase: string, who: Person) {
  const printed: string[] = [];
  const seen = pairingNoticesTo(router, who);
  const code = await slackTrigger(["pair"], pairDeps(home, router, slackBase, { print: (line) => printed.push(line), readSecret: async () => (await signIn(router, printed, who)).code }));
  if (code !== 0) throw new Error(`pair failed: ${printed.join("\n")}`);
  await nextPairingNoticeTo(router, who, seen);
  return JSON.parse((await secretStore(home, "slack").read("shared"))!) as { router: string; credential: string; signingKey: string; signingPrivateKey: string; userToken: string };
}
