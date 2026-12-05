import { randomBytes } from "node:crypto";
import { credentialClaims, fingerprintOf, issueCredential } from "./credential.ts";
import { sealToken } from "./seal.ts";
import { sendFrame, toBase64Url, type FrameSocket, type HubRegistration, type SealedToken } from "./wire.ts";
import { isSameCode, pairingCode } from "./words.ts";

const registrationMs = 10 * 60_000;
const pendingLimit = 100;
const codeTries = 5;
const exchangeTimeoutMs = 8_000;

export type SlackAppConfig = { clientId: string; clientSecret: string; redirectUri: string; userScopes: string[]; apiBase?: string };
export type Allowlist = { team: string; users: string[] };

type SignedIn = { team: string; user: string; token: SealedToken; code: string[] };
type Registration = HubRegistration & { socket: FrameSocket; expiresAt: number; triesLeft: number; linkUsed: boolean; exchange?: AbortController; signedIn?: SignedIn };
type Grant = { team: string; user: string; token: string };
type OAuthAccess = { ok?: boolean; team?: { id?: unknown }; authed_user?: { id?: unknown; scope?: unknown; access_token?: unknown; token_type?: unknown } };
type After = (ms: number, run: () => void) => () => void;
type PairingOptions = { slackApp: SlackAppConfig; allow: Allowlist; credentialKey: string; now: () => number; after: After; nextGeneration: () => number };

const isSameScopeSet = (granted: string, wanted: string[]) => {
  const scopes = new Set(granted.split(","));
  return scopes.size === new Set(wanted).size && wanted.every((scope) => scopes.has(scope));
};

export const isAllowed = (allow: Allowlist, person: { team: string; user: string }) => person.team === allow.team && allow.users.includes(person.user);

function page(status: number, body: string) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Hedge Slack sign-in</title></head><body>${body}</body></html>`;
  const headers = { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'", "x-frame-options": "DENY" };
  return new Response(html, { status, headers });
}

const codePage = (label: string, code: string[]) =>
  page(
    200,
    [
      "<h1>Signed in to Slack</h1>",
      `<p>Setup on <strong>${Bun.escapeHTML(label)}</strong> asked for this sign-in. Type these six words into it:</p>`,
      `<p id="code">${code.join(" ")}</p>`,
      "<p>Type these only into the <code>hedge slack-trigger setup</code> you started yourself; never send them to anyone.</p>",
    ].join(""),
  );

const failurePage = (status: number, message: string) => page(status, `<h1>Sign-in failed</h1><p>${message}</p>`);
const spentLinkPage = () => failurePage(400, "This sign-in link is no longer valid. Run setup again.");

export function createPairing({ slackApp, allow, credentialKey, now, after, nextGeneration }: PairingOptions) {
  const registrations = new Map<string, Registration>();

  const isLive = (state: string, registration: Registration) => registrations.get(state) === registration && registration.expiresAt > now();
  const end = (state: string) => {
    const registration = registrations.get(state);
    if (!registration) return;
    registrations.delete(state);
    registration.exchange?.abort();
    sendFrame(registration.socket, { type: "code-refused", triesLeft: 0 });
    registration.socket.close(1000, "registration ended");
  };
  const endExpired = () => {
    for (const [state, registration] of registrations) if (registration.expiresAt <= now()) end(state);
  };
  const makeRoom = () => {
    endExpired();
    if (registrations.size < pendingLimit) return true;
    const waiting = [...registrations].find(([, registration]) => !registration.signedIn && !registration.exchange);
    if (waiting) end(waiting[0]);
    return waiting !== undefined;
  };

  const exchange = async (code: string, signal: AbortSignal): Promise<Grant | "busy" | "slow" | "scopes" | undefined> => {
    const response = await fetch(new URL("oauth.v2.access", slackApp.apiBase ?? "https://slack.com/api/"), {
      method: "POST",
      signal,
      headers: { authorization: `Basic ${btoa(`${slackApp.clientId}:${slackApp.clientSecret}`)}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code, redirect_uri: slackApp.redirectUri }),
    });
    if (response.status === 429) return "busy";
    const access = (await response.json().catch(() => undefined)) as OAuthAccess | undefined;
    const team = access?.team?.id;
    const user = access?.authed_user;
    if (access?.ok !== true || typeof team !== "string" || user?.token_type !== "user" || typeof user.id !== "string" || typeof user.access_token !== "string") return undefined;
    if (typeof user.scope !== "string" || !isSameScopeSet(user.scope, slackApp.userScopes)) return "scopes";
    return { team, user: user.id, token: user.access_token };
  };

  const exchangeFor = async (registration: Registration, code: string) => {
    const controller = new AbortController();
    registration.exchange = controller;
    const stopTimer = after(exchangeTimeoutMs, () => controller.abort());
    const grant = await exchange(code, controller.signal).catch(() => (controller.signal.aborted ? "slow" : undefined));
    stopTimer();
    registration.exchange = undefined;
    return grant;
  };

  const signedInWith = async (registration: Registration, code: string): Promise<SignedIn | Response> => {
    const grant = await exchangeFor(registration, code);
    if (grant === "busy") return failurePage(503, "Slack is busy. Run setup again in a minute.");
    if (grant === "slow") return failurePage(504, "Slack took too long to answer. Run setup again.");
    if (grant === "scopes") return failurePage(403, "Slack granted this app other permissions than it asks for. Remove the app from your Slack account's apps, then run setup again.");
    if (!grant) return failurePage(502, "Slack did not confirm the sign-in. Run setup again.");
    if (!isAllowed(allow, grant)) return failurePage(403, "This Slack account may not use this app yet.");
    const token = await sealToken(registration.encryptionKey, grant.token).catch(() => undefined);
    if (!token) return failurePage(400, "Setup sent a key the router cannot seal to. Run setup again.");
    return { team: grant.team, user: grant.user, token, code: pairingCode() };
  };

  return {
    register(socket: FrameSocket, hub: HubRegistration) {
      if (!makeRoom()) {
        sendFrame(socket, { type: "code-refused", triesLeft: 0 });
        socket.close(1000, "registration ended");
        return undefined;
      }
      const state = toBase64Url(randomBytes(32));
      const expiresAt = now() + registrationMs;
      registrations.set(state, { ...hub, socket, expiresAt, triesLeft: codeTries, linkUsed: false });
      const signInUrl = new URL("https://slack.com/oauth/v2/authorize");
      signInUrl.search = new URLSearchParams({ client_id: slackApp.clientId, user_scope: slackApp.userScopes.join(","), redirect_uri: slackApp.redirectUri, state, team: allow.team }).toString();
      sendFrame(socket, { type: "registered", signInUrl: signInUrl.href, expiresAt: new Date(expiresAt).toISOString() });
      return state;
    },
    async callback(request: Request) {
      const query = new URL(request.url).searchParams;
      const state = query.get("state") ?? "";
      const registration = registrations.get(state);
      if (!registration || registration.linkUsed) return spentLinkPage();
      if (!isLive(state, registration)) return end(state), spentLinkPage();
      registration.linkUsed = true;
      const code = query.get("code");
      if (!code) return end(state), failurePage(400, "Slack did not sign you in. Run setup again.");
      const outcome = await signedInWith(registration, code);
      if (!isLive(state, registration)) return end(state), spentLinkPage();
      if (outcome instanceof Response) return end(state), outcome;
      registration.signedIn = outcome;
      return codePage(registration.label, outcome.code);
    },
    code(state: string, typed: string) {
      const registration = registrations.get(state);
      if (!registration) return;
      if (!isLive(state, registration)) return end(state);
      const { signedIn, socket } = registration;
      if (!signedIn) return sendFrame(socket, { type: "code-refused", triesLeft: registration.triesLeft });
      if (!isSameCode(signedIn.code, typed)) {
        registration.triesLeft -= 1;
        if (registration.triesLeft === 0) return end(state);
        return sendFrame(socket, { type: "code-refused", triesLeft: registration.triesLeft });
      }
      registrations.delete(state);
      const { team, user, token } = signedIn;
      const credential = issueCredential(credentialKey, credentialClaims({ team, user, fingerprint: fingerprintOf(registration.signingKey), generation: nextGeneration() }, now()));
      sendFrame(socket, { type: "paired", team, user, token, credential });
      socket.close(1000, "paired");
    },
    forget(state: string) {
      registrations.get(state)?.exchange?.abort();
      registrations.delete(state);
    },
    sweep: endExpired,
  };
}
