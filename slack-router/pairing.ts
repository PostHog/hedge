import { randomBytes } from "node:crypto";
import { credentialClaims, fingerprintOf, issueCredential } from "./credential.ts";
import type { Person } from "./routes.ts";
import { sealToken } from "./seal.ts";
import { sendFrame, toBase64Url, type FrameSocket, type SealedToken } from "./wire.ts";
import { isSameCode, pairingCode } from "./words.ts";

export const registrationMs = 10 * 60_000;
export const pendingLimit = 100;
const codeTries = 5;

export type SlackAppConfig = { clientId: string; clientSecret: string; redirectUri: string; userScopes: string[]; apiBase?: string; authorizeUrl?: string };
export type Allowlist = { team: string; users: string[] };
export type HubRegistration = { signingKey: string; encryptionKey: string; label: string };

type SignedIn = { team: string; user: string; token: SealedToken; code: string[] };
type Registration = HubRegistration & { state: string; expiresAt: number; triesLeft: number; signedIn?: SignedIn };
type Grant = { team: string; user: string; token: string };
type OAuthAccess = { ok?: boolean; team?: { id?: unknown }; authed_user?: { id?: unknown; access_token?: unknown; token_type?: unknown } };
type PairingOptions = { slackApp: SlackAppConfig; allow: Allowlist; credentialKey: string; now: () => number };

const entities: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (character) => entities[character] ?? "");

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
      `<p>Setup on <strong>${escapeHtml(label)}</strong> asked for this sign-in. Type these six words into it:</p>`,
      `<p id="code">${code.join(" ")}</p>`,
      "<p>Type these only into the <code>hedge slack-trigger setup</code> you started yourself; never send them to anyone.</p>",
    ].join(""),
  );

const failurePage = (status: number, message: string) => page(status, `<h1>Sign-in failed</h1><p>${message}</p>`);
const goneSocketPage = () => failurePage(400, "This sign-in link is no longer valid. Run setup again.");

export function createPairing({ slackApp, allow, credentialKey, now }: PairingOptions) {
  const registrations = new Map<FrameSocket, Registration>();
  const byState = new Map<string, FrameSocket>();
  const issuedGenerations = new Map<string, number>();

  const forget = (socket: FrameSocket) => {
    const registration = registrations.get(socket);
    if (registration) byState.delete(registration.state);
    registrations.delete(socket);
  };
  const end = (socket: FrameSocket) => {
    forget(socket);
    sendFrame(socket, { type: "code-refused", triesLeft: 0 });
    socket.close(1000, "registration ended");
  };

  const exchange = async (code: string): Promise<Grant | "busy" | undefined> => {
    const response = await fetch(new URL("oauth.v2.access", slackApp.apiBase ?? "https://slack.com/api/"), {
      method: "POST",
      headers: { authorization: `Basic ${btoa(`${slackApp.clientId}:${slackApp.clientSecret}`)}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code, redirect_uri: slackApp.redirectUri }),
    });
    if (response.status === 429) return "busy";
    const access = (await response.json().catch(() => undefined)) as OAuthAccess | undefined;
    const team = access?.team?.id;
    const user = access?.authed_user;
    if (access?.ok !== true || typeof team !== "string" || user?.token_type !== "user" || typeof user.id !== "string" || typeof user.access_token !== "string") return undefined;
    return { team, user: user.id, token: user.access_token };
  };

  const signedInWith = async (registration: Registration, code: string): Promise<SignedIn | Response> => {
    const grant = await exchange(code).catch(() => undefined);
    if (grant === "busy") return failurePage(503, "Slack is busy. Run setup again in a minute.");
    if (!grant) return failurePage(502, "Slack did not confirm the sign-in. Run setup again.");
    if (grant.team !== allow.team || !allow.users.includes(grant.user)) return failurePage(403, "This Slack account may not use this app yet.");
    const token = await sealToken(registration.encryptionKey, grant.token).catch(() => undefined);
    if (!token) return failurePage(400, "Setup sent a key the router cannot seal to. Run setup again.");
    return { team: grant.team, user: grant.user, token, code: pairingCode() };
  };

  const nextGeneration = (person: Person) => {
    const key = JSON.stringify([person.team, person.user]);
    const generation = Math.max(now(), (issuedGenerations.get(key) ?? 0) + 1);
    issuedGenerations.set(key, generation);
    return generation;
  };

  return {
    register(socket: FrameSocket, hub: HubRegistration) {
      for (const oldest of registrations.keys()) {
        if (registrations.size < pendingLimit) break;
        end(oldest);
      }
      const state = toBase64Url(randomBytes(32));
      const expiresAt = now() + registrationMs;
      registrations.set(socket, { ...hub, state, expiresAt, triesLeft: codeTries });
      byState.set(state, socket);
      const signInUrl = new URL(slackApp.authorizeUrl ?? "https://slack.com/oauth/v2/authorize");
      signInUrl.search = new URLSearchParams({ client_id: slackApp.clientId, user_scope: slackApp.userScopes.join(","), redirect_uri: slackApp.redirectUri, state, team: allow.team }).toString();
      sendFrame(socket, { type: "registered", signInUrl: signInUrl.href, expiresAt: new Date(expiresAt).toISOString() });
    },
    async callback(request: Request) {
      const query = new URL(request.url).searchParams;
      const state = query.get("state") ?? "";
      const socket = byState.get(state);
      byState.delete(state);
      const registration = socket && registrations.get(socket);
      if (!socket || !registration || registration.expiresAt <= now()) return goneSocketPage();
      const code = query.get("code");
      if (!code) return end(socket), failurePage(400, "Slack did not sign you in. Run setup again.");
      const outcome = await signedInWith(registration, code);
      if (registrations.get(socket) !== registration) return goneSocketPage();
      if (outcome instanceof Response) return end(socket), outcome;
      registration.signedIn = outcome;
      return codePage(registration.label, outcome.code);
    },
    code(socket: FrameSocket, typed: string) {
      const registration = registrations.get(socket);
      if (!registration) return;
      if (registration.expiresAt <= now()) return end(socket);
      const { signedIn } = registration;
      if (!signedIn) return sendFrame(socket, { type: "code-refused", triesLeft: registration.triesLeft });
      if (!isSameCode(signedIn.code, typed)) {
        registration.triesLeft -= 1;
        if (registration.triesLeft === 0) return end(socket);
        return sendFrame(socket, { type: "code-refused", triesLeft: registration.triesLeft });
      }
      forget(socket);
      const { team, user, token } = signedIn;
      const generation = nextGeneration({ team, user });
      const credential = issueCredential(credentialKey, credentialClaims({ team, user, fingerprint: fingerprintOf(registration.signingKey), generation }, now()));
      sendFrame(socket, { type: "paired", team, user, token, credential });
      socket.close(1000, "paired");
    },
    forget,
    sweep() {
      for (const [socket, registration] of registrations) if (registration.expiresAt <= now()) end(socket);
    },
  };
}
