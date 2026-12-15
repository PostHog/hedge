import { minimumCredentialKeyLength, realEvery, startRouter } from "./router.ts";
import { revoke } from "./revoke.ts";
import { isDatabaseUrl } from "./store.ts";
import { isDnsHostname } from "./slack-text.ts";

const names = {
  signingSecret: "SLACK_SIGNING_SECRET",
  clientId: "SLACK_CLIENT_ID",
  clientSecret: "SLACK_CLIENT_SECRET",
  redirectUri: "SLACK_REDIRECT_URI",
  credentialKey: "HEDGE_ROUTER_CREDENTIAL_KEY",
  allowedTeam: "HEDGE_ROUTER_ALLOWED_TEAM",
  databaseUrl: "DATABASE_URL",
  botToken: "SLACK_BOT_TOKEN",
} as const;

type Env = Record<string, string | undefined>;

const isHttpsUrl = (value: string) => URL.parse(value)?.protocol === "https:";
const isLoopbackHost = (host: string) => host === "localhost" || host === "[::1]" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
const isLoopbackUrl = (value: string) => {
  const url = URL.parse(value);
  return url?.protocol === "http:" && isLoopbackHost(url.hostname);
};
const proxySettings = ["HTTP_PROXY", "http_proxy", "ALL_PROXY", "all_proxy"];
const isHeaderName = (value: string) => /^[!#$%&'*+\-.^_`|~0-9a-z]+$/i.test(value);

function readSettings(env: Env) {
  const missing = Object.values(names).filter((name) => !env[name]?.trim());
  if (missing.length > 0) return { problem: `missing: ${missing.join(", ")}` };
  const value = (key: keyof typeof names) => (env[names[key]] ?? "").trim();
  if (value("credentialKey").length < minimumCredentialKeyLength) return { problem: `${names.credentialKey} needs at least ${minimumCredentialKeyLength} characters` };
  if (!isHttpsUrl(value("redirectUri"))) return { problem: `${names.redirectUri} must be an https URL` };
  if (!isDatabaseUrl(value("databaseUrl"))) return { problem: `${names.databaseUrl} must start with postgres://, postgresql:// or sqlite://, or be :memory:` };
  const port = Number(env.PORT?.trim() || 8080);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) return { problem: "PORT must be a port number" };
  if (!value("botToken").startsWith("xoxb-")) return { problem: `${names.botToken} must be a bot token that starts with xoxb-` };
  const visibleReplies = env.HEDGE_ROUTER_ALLOW_VISIBLE_REPLIES?.trim() || "false";
  if (visibleReplies !== "true" && visibleReplies !== "false") return { problem: "HEDGE_ROUTER_ALLOW_VISIBLE_REPLIES must be true or false" };
  const linkHosts = (env.HEDGE_ROUTER_ALLOWED_LINK_HOSTS ?? "").split(",").map((host) => host.trim().toLowerCase()).filter((host) => host !== "");
  if (!linkHosts.every(isDnsHostname)) return { problem: "HEDGE_ROUTER_ALLOWED_LINK_HOSTS must list DNS host names, separated by commas" };
  const slackBotApi = env.HEDGE_ROUTER_SLACK_API_URL?.trim().replace(/\/?$/, "/") || undefined;
  if (slackBotApi && !isLoopbackUrl(slackBotApi)) return { problem: "HEDGE_ROUTER_SLACK_API_URL is for tests only and must be http to a loopback address; leave it unset to call slack.com" };
  if (slackBotApi && proxySettings.some((name) => env[name]?.trim())) return { problem: "HEDGE_ROUTER_SLACK_API_URL cannot go through a proxy: unset HTTP_PROXY and ALL_PROXY" };
  const clientAddressHeader = env.HEDGE_ROUTER_CLIENT_ADDRESS_HEADER?.trim() || undefined;
  const analyticsKey = env.HEDGE_ROUTER_POSTHOG_KEY?.trim() || undefined;
  if (clientAddressHeader && !isHeaderName(clientAddressHeader)) return { problem: "HEDGE_ROUTER_CLIENT_ADDRESS_HEADER must be a header name" };
  return {
    settings: {
      signingSecret: value("signingSecret"),
      credentialKey: value("credentialKey"),
      slackApp: { clientId: value("clientId"), clientSecret: value("clientSecret"), redirectUri: value("redirectUri") },
      slackBotApi,
      botToken: value("botToken"),
      allowVisibleReplies: visibleReplies === "true",
      linkHosts,
      team: value("allowedTeam"),
      databaseUrl: value("databaseUrl"),
      hostname: env.HOST?.trim() || "0.0.0.0",
      clientAddressHeader,
      analytics: analyticsKey ? { key: analyticsKey } : undefined,
      port,
    },
  };
}

if (process.argv[2] === "revoke") {
  const { exitCode, line } = await revoke(process.env, process.argv[3]);
  if (exitCode === 0) console.log(line);
  else console.error(`slack-router: ${line}`);
  process.exit(exitCode);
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
