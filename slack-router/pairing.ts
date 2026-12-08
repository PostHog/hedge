import { randomBytes } from "node:crypto";
import type { Counts } from "./counts.ts";
import { credentialClaims, fingerprintOf, issueCredential } from "./credential.ts";
import { sharedUserScopes } from "./scopes.ts";
import { sealToken } from "./seal.ts";
import { sendFrame, toBase64Url, type FrameSocket, type HubRegistration, type SealedToken, type SignInFailure, codeTries, failureRefusal } from "./wire.ts";
import { isSameCode, pairingCode } from "./code.ts";
import { codePage, failurePage, pairAgain, type Refusal } from "./page.ts";
import type { Person } from "./routes.ts";
import { registrationSourceOf } from "./source-limit.ts";

const registrationMs = 10 * 60_000;
const pendingLimit = 100;
const registrationLimits = { perSource: 3, sparedMs: 2 * 60_000 };
const exchangeTimeoutMs = 8_000;

export type SlackAppConfig = { clientId: string; clientSecret: string; redirectUri: string; apiBase?: string };

type SignedIn = { team: string; user: string; token: SealedToken; code: string };
type Registration = HubRegistration & { socket: FrameSocket; source: string; startedAt: number; expiresAt: number; triesLeft: number; exchange?: AbortController; signedIn?: SignedIn };
type Grant = { team: string; user: string; token: string; scopes: unknown };
type OAuthAccess = { ok?: boolean; team?: { id?: unknown }; authed_user?: { id?: unknown; scope?: unknown; access_token?: unknown; token_type?: unknown } };
type After = (ms: number, run: () => void) => unknown;
type PairingOptions = { slackApp: SlackAppConfig; team: string; credentialKey: string; now: () => number; monotonic: () => number; after: After; counts: Counts; issueGeneration: (person: Person) => Promise<number>; paired: (person: Person, label: string) => void };

const isSameScopeSet = (granted: string, wanted: string[]) => {
  const scopes = new Set(granted.split(","));
  return scopes.size === new Set(wanted).size && wanted.every((scope) => scopes.has(scope));
};

const spentLink: Refusal = { cause: "This sign-in link is no longer valid: it was used already, or its 10 minutes ran out.", next: pairAgain };

const spentLinkPage = () => failurePage(400, spentLink);

export function createPairing({ slackApp, team: allowedTeam, credentialKey, now, monotonic, after, counts, issueGeneration, paired }: PairingOptions) {
  const finishing = new Set<string>();
  const registrations = new Map<string, Registration>();

  const isLive = (state: string, registration: Registration) => registrations.get(state) === registration && registration.expiresAt > now();
  const end = (state: string, ended?: SignInFailure) => {
    const registration = registrations.get(state);
    if (!registration) return;
    registrations.delete(state);
    registration.exchange?.abort();
    sendFrame(registration.socket, { type: "code-refused", triesLeft: 0, ...(ended ? { ended } : {}) });
    registration.socket.close(1000, "registration ended");
  };
  const endExpired = () => {
    for (const [state, registration] of registrations) if (registration.expiresAt <= now()) end(state);
  };
  const isSpared = (registration: Registration) => registration.exchange !== undefined || monotonic() - registration.startedAt < registrationLimits.sparedMs;
  const hasRoomFor = (source: string) => [...registrations.values()].filter((registration) => registration.source === source).length < registrationLimits.perSource;
  const makeRoom = (source: string) => {
    endExpired();
    if (!hasRoomFor(source)) return false;
    if (registrations.size < pendingLimit) return true;
    const waiting = [...registrations].find(([, registration]) => !isSpared(registration));
    if (waiting) end(waiting[0]);
    return waiting !== undefined;
  };
  const endOtherSignIns = (state: string, { team, user }: SignedIn) => {
    for (const [other, registration] of registrations) if (other !== state && registration.signedIn?.team === team && registration.signedIn.user === user) end(other);
  };

  const exchange = async (code: string, signal: AbortSignal): Promise<Grant | "busy" | "slow" | undefined> => {
    const response = await fetch(new URL("oauth.v2.access", slackApp.apiBase ?? "https://slack.com/api/"), {
      method: "POST",
      signal,
      headers: { authorization: `Basic ${btoa(`${slackApp.clientId}:${slackApp.clientSecret}`)}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ code, redirect_uri: slackApp.redirectUri }),
    });
    if (response.status === 429) return counts.add("slackRateLimited"), "busy";
    const access = (await response.json()) as OAuthAccess | undefined;
    const team = access?.team?.id;
    const user = access?.authed_user;
    if (access?.ok !== true || typeof team !== "string" || user?.token_type !== "user" || typeof user.id !== "string" || typeof user.access_token !== "string") return undefined;
    return { team, user: user.id, token: user.access_token, scopes: user.scope };
  };

  const exchangeFor = async (registration: Registration, code: string) => {
    const controller = new AbortController();
    registration.exchange = controller;
    after(exchangeTimeoutMs, () => controller.abort());
    return exchange(code, controller.signal).catch(() => (controller.signal.aborted ? "slow" : undefined));
  };

  type Refused = { outcome: SignInFailure; page: Response };
  const wrongWorkspace = { cause: "The Slack account you signed in with belongs to another Slack workspace than the shared Hedge app.", next: `Sign in with your account in the workspace that has the shared Hedge app. ${pairAgain}` };
  const refused = (outcome: SignInFailure, status: number): Refused => ({ outcome, page: failurePage(status, outcome === "notAllowed" ? wrongWorkspace : failureRefusal(outcome, pairAgain)) });

  const signedInWith = async (registration: Registration, code: string): Promise<SignedIn | Refused> => {
    const grant = await exchangeFor(registration, code);
    if (grant === "busy") return refused("slackBusy", 503);
    if (grant === "slow") return refused("slackSlow", 504);
    if (!grant) return refused("slackUnconfirmed", 502);
    if (grant.team !== allowedTeam) return refused("notAllowed", 403);
    if (typeof grant.scopes !== "string" || !isSameScopeSet(grant.scopes, sharedUserScopes)) return refused("otherScopes", 403);
    const token = await sealToken(registration.encryptionKey, grant.token).catch(() => undefined);
    if (!token) return refused("unsealable", 400);
    return { team: grant.team, user: grant.user, token, code: pairingCode() };
  };

  return {
    register(socket: FrameSocket, hub: HubRegistration, address: string) {
      const source = registrationSourceOf(address);
      if (source === undefined || !makeRoom(source)) {
        sendFrame(socket, { type: "code-refused", triesLeft: 0 });
        socket.close(1000, "registration ended");
        return undefined;
      }
      const state = toBase64Url(randomBytes(32));
      const expiresAt = now() + registrationMs;
      registrations.set(state, { ...hub, socket, source, startedAt: monotonic(), expiresAt, triesLeft: codeTries });
      counts.add("pairingsStarted");
      const signInUrl = new URL("https://slack.com/oauth/v2/authorize");
      signInUrl.search = new URLSearchParams({ client_id: slackApp.clientId, user_scope: sharedUserScopes.join(","), redirect_uri: slackApp.redirectUri, state, team: allowedTeam }).toString();
      sendFrame(socket, { type: "registered", signInUrl: signInUrl.href, expiresAt: new Date(expiresAt).toISOString() });
      return state;
    },
    async callback(request: Request) {
      const query = new URL(request.url).searchParams;
      const state = query.get("state") ?? "";
      const registration = registrations.get(state);
      if (!registration) return spentLinkPage();
      if (!isLive(state, registration)) return end(state), spentLinkPage();
      if (registration.exchange) return spentLinkPage();
      const code = query.get("code");
      const outcome = code ? await signedInWith(registration, code) : refused("declined", 400);
      if (!isLive(state, registration)) return end(state), spentLinkPage();
      if ("page" in outcome) return end(state, outcome.outcome), counts.signIn(outcome.outcome), outcome.page;
      counts.signIn("signedIn");
      registration.signedIn = outcome;
      endOtherSignIns(state, outcome);
      return codePage(registration.label, outcome.code);
    },
    async code(state: string, pasted: string) {
      const registration = registrations.get(state);
      if (!registration) return;
      if (!isLive(state, registration)) return end(state);
      const { signedIn, socket } = registration;
      if (!signedIn) return sendFrame(socket, { type: "code-refused", triesLeft: registration.triesLeft, pending: true });
      if (!isSameCode(signedIn.code, pasted)) {
        registration.triesLeft -= 1;
        if (registration.triesLeft === 0) return end(state);
        return sendFrame(socket, { type: "code-refused", triesLeft: registration.triesLeft });
      }
      registrations.delete(state);
      finishing.add(state);
      const { team, user, token } = signedIn;
      const generation = await issueGeneration({ team, user }).catch(() => undefined);
      if (!finishing.delete(state)) return;
      if (generation === undefined) return socket.close(1011, "store");
      const credential = issueCredential(credentialKey, credentialClaims({ team, user, fingerprint: fingerprintOf(registration.signingKey), generation }, now()));
      counts.signIn("paired");
      sendFrame(socket, { type: "paired", team, user, token, credential });
      socket.close(1000, "paired");
      paired({ team, user }, registration.label);
    },
    forget(state: string) {
      finishing.delete(state);
      registrations.get(state)?.exchange?.abort();
      registrations.delete(state);
    },
    sweep: endExpired,
  };
}
