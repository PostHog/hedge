import { grantedScopes } from "./fake-slack.ts";
import { realEvery, startRouter } from "./router.ts";

const app = JSON.parse(process.argv[2] ?? "{}") as { clientId: string; clientSecret: string; redirectUri: string; apiBase: string };
const router = startRouter({
  signingSecret: ["test", "signing", "secret"].join("-"),
  credentialKey: ["test", "credential", "key", "of", "enough", "length"].join("-"),
  slackApp: { ...app, userScopes: grantedScopes },
  allow: { team: "T0000000001", users: ["U0000000001"] },
  now: Date.now,
  every: realEvery,
  log: (line) => console.log(line),
});
console.log(router.url.href);
for await (const line of console) {
  const path = line.trim();
  if (path === "stop") break;
  if (!path) continue;
  Bun.gc(true);
  await Bun.write(path, Bun.generateHeapSnapshot("v8"));
  console.log("written");
}
router.stop();
process.exit(0);
