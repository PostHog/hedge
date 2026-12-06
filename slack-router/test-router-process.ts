import { realEvery, startRouter } from "./router.ts";

const app = JSON.parse(process.argv[2] ?? "{}") as { clientId: string; clientSecret: string; redirectUri: string; apiBase: string };
const router = await startRouter({
  databaseUrl: ":memory:",
  signingSecret: ["test", "signing", "secret"].join("-"),
  credentialKey: ["test", "credential", "key", "of", "enough", "length"].join("-"),
  slackApp: app,
  slackBotApi: app.apiBase,
  botToken: ["xoxb", "0000000000", "test", "bot"].join("-"),
  allow: { team: "T0000000001", users: ["U0000000001"] },
  now: Date.now,
  monotonic: () => performance.now(),
  every: realEvery,
  log: (line) => console.log(line),
});
console.log(router.url.href);
for await (const line of console) if (line.trim() === "stop") break;
router.stop();
process.exit(0);
