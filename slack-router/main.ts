import { minimumCredentialKeyLength, realEvery, startRouter } from "./router.ts";
import { isDatabaseUrl } from "./store.ts";

const names = {
  signingSecret: "SLACK_SIGNING_SECRET",
  clientId: "SLACK_CLIENT_ID",
  clientSecret: "SLACK_CLIENT_SECRET",
  redirectUri: "SLACK_REDIRECT_URI",
  credentialKey: "HEDGE_ROUTER_CREDENTIAL_KEY",
  allowedTeam: "HEDGE_ROUTER_ALLOWED_TEAM",
  allowedUsers: "HEDGE_ROUTER_ALLOWED_USERS",
  databaseUrl: "DATABASE_URL",
} as const;

type Env = Record<string, string | undefined>;

const isHttpsUrl = (value: string) => URL.parse(value)?.protocol === "https:";
const isHeaderName = (value: string) => /^[!#$%&'*+\-.^_`|~0-9a-z]+$/i.test(value);

function readSettings(env: Env) {
  const missing = Object.values(names).filter((name) => !env[name]?.trim());
  if (missing.length > 0) return { problem: `missing: ${missing.join(", ")}` };
  const value = (key: keyof typeof names) => (env[names[key]] ?? "").trim();
  const allowedUsers = value("allowedUsers").split(",").map((entry) => entry.trim());
  if (allowedUsers.includes("")) return { problem: `${names.allowedUsers} has an empty entry` };
  if (value("credentialKey").length < minimumCredentialKeyLength) return { problem: `${names.credentialKey} needs at least ${minimumCredentialKeyLength} characters` };
  if (!isHttpsUrl(value("redirectUri"))) return { problem: `${names.redirectUri} must be an https URL` };
  if (!isDatabaseUrl(value("databaseUrl"))) return { problem: `${names.databaseUrl} must start with postgres://, postgresql:// or sqlite://, or be :memory:` };
  const port = Number(env.PORT?.trim() || 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) return { problem: "PORT must be a port number" };
  const clientAddressHeader = env.HEDGE_ROUTER_CLIENT_ADDRESS_HEADER?.trim() || undefined;
  if (clientAddressHeader && !isHeaderName(clientAddressHeader)) return { problem: "HEDGE_ROUTER_CLIENT_ADDRESS_HEADER must be a header name" };
  return {
    settings: {
      signingSecret: value("signingSecret"),
      credentialKey: value("credentialKey"),
      slackApp: { clientId: value("clientId"), clientSecret: value("clientSecret"), redirectUri: value("redirectUri") },
      allow: { team: value("allowedTeam"), users: allowedUsers },
      databaseUrl: value("databaseUrl"),
      hostname: env.HOST?.trim() || "0.0.0.0",
      clientAddressHeader,
      port,
    },
  };
}

const read = readSettings(process.env);
if (!read.settings) {
  console.error(`slack-router: ${read.problem}`);
  process.exit(1);
}
const router = await startRouter({ ...read.settings, now: Date.now, monotonic: () => performance.now(), every: realEvery, log: (line) => console.log(line) }).catch((error: Error) => {
  console.error(`slack-router: ${error.message}`);
  process.exit(1);
});
process.on("SIGTERM", () => {
  router.stop();
  process.exit(0);
});
console.log(`slack-router listening on ${router.url.host}`);
