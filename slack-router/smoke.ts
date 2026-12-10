import { fakeSlack } from "./fake-slack.ts";

const image = process.argv[2];
if (!image) {
  console.error("usage: bun smoke.ts <image>");
  process.exit(1);
}

const signingSecret = crypto.randomUUID();
const botToken = ["xoxb", crypto.randomUUID()].join("-");
const team = "T0000000001";
const confirmed: string[] = [];
const slackApi = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(request) {
    if (new URL(request.url).pathname !== "/api/auth.test") return new Response(null, { status: 404 });
    const known = request.headers.get("authorization") === `Bearer ${botToken}`;
    confirmed.push(known ? "bot token" : "another token");
    return Response.json(known ? { ok: true, team_id: team, user_id: "U0000000BOT", bot_id: "B0000000BOT" } : { ok: false, error: "invalid_auth" });
  },
});
const settings = {
  SLACK_SIGNING_SECRET: signingSecret,
  SLACK_CLIENT_ID: "1234.5678",
  SLACK_CLIENT_SECRET: crypto.randomUUID(),
  SLACK_REDIRECT_URI: "https://router.example/slack/oauth/callback",
  HEDGE_ROUTER_CREDENTIAL_KEY: `${crypto.randomUUID()}${crypto.randomUUID()}`,
  HEDGE_ROUTER_ALLOWED_TEAM: team,
  DATABASE_URL: ":memory:",
  SLACK_BOT_TOKEN: botToken,
  HEDGE_ROUTER_SLACK_API_URL: `http://127.0.0.1:${slackApi.port}/api/`,
  HOST: "127.0.0.1",
  PORT: "0",
};
const startupMs = 60_000;

const docker = async (...args: string[]) => {
  const child = Bun.spawn(["docker", ...args], { env: { ...process.env, ...settings }, stdout: "pipe", stderr: "pipe" });
  const [exit, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  if (exit !== 0) throw new Error(`docker ${args[0]} exited ${exit}: ${stderr.trim()}`);
  return stdout.trim();
};

async function listeningLine(container: string) {
  const logs = Bun.spawn(["docker", "logs", "--follow", container], { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => logs.kill(), startupMs);
  let text = "";
  for await (const chunk of logs.stdout.pipeThrough(new TextDecoderStream())) {
    text += chunk;
    if (text.includes("\n")) break;
  }
  clearTimeout(timer);
  logs.kill();
  return text.split("\n")[0] ?? "";
}

const runtimeModules = ["allow-button.ts", "allow-revokes.ts", "channel-posts-button.ts", "channel-posts.ts", "code.ts", "counts.ts", "credential.ts", "events.ts", "home.ts", "hour-report.ts", "hub-connection.ts", "intro-limit.ts", "main.ts", "message-menu.ts", "mute-button.ts", "mute.ts", "notices.ts", "page.ts", "pairing.ts", "revoke.ts", "router.ts", "routes.ts", "scopes.ts", "seal.ts", "shortcuts.ts", "slack-api.ts", "slack-signature.ts", "slack-text.ts", "source-limit.ts", "store.ts", "wire.ts", "writes.ts"];

const environment = Object.keys(settings).flatMap((name) => ["--env", name]);
const container = await docker("run", "--detach", "--network", "host", ...environment, image);
const checks: [string, boolean][] = [];
try {
  const line = await listeningLine(container);
  checks.push([`the router starts: ${line}`, line !== ""]);
  checks.push([`the router confirmed its bot token's workspace with Slack before it listened: ${confirmed.join(", ")}`, confirmed.length === 1 && confirmed[0] === "bot token"]);
  const slack = fakeSlack(new URL(`http://${line.split(" ").at(-1)}/`), signingSecret, { now: Date.now });
  const challenge = crypto.randomUUID();
  const verification = JSON.stringify({ type: "url_verification", challenge });
  const verified = await slack.signedPost(verification);
  checks.push([`a signed url_verification gets its challenge back: ${verified.status}`, verified.status === 200 && (await verified.json()).challenge === challenge]);
  const unsigned = await slack.post(verification, {});
  checks.push([`an unsigned request gets 401: ${unsigned.status}`, unsigned.status === 401]);
  const click = await slack.interactUnsigned({ type: "block_actions" });
  checks.push([`an unsigned click on /slack/interactions gets 401: ${click.status}`, click.status === 401]);
  const shipped = (await docker("exec", container, "find", "/app", "-mindepth", "1", "-printf", "%y %P\\n")).split("\n").sort();
  checks.push([`the image holds the router's runtime modules as plain files and nothing else: ${shipped.join(", ")}`, JSON.stringify(shipped) === JSON.stringify(runtimeModules.map((name) => `f ${name}`).sort())]);
  const uid = (await docker("exec", container, "cat", "/proc/1/status")).match(/^Uid:\s+(\d+)/m)?.[1];
  checks.push([`the router's process runs as uid 1000: ${uid}`, uid === "1000"]);
  const imageUser = await docker("image", "inspect", "--format", "{{.Config.User}}", image);
  checks.push([`the image names its user by number, so a host with runAsNonRoot can check it is not root: ${imageUser}`, imageUser === "1000"]);
  await docker("stop", "--time", "10", container);
  const exit = await docker("inspect", "--format", "{{.State.ExitCode}}", container);
  checks.push([`SIGTERM stops it with exit 0: ${exit}`, exit === "0"]);
} finally {
  await docker("rm", "--force", container).catch(() => undefined);
  slackApi.stop(true);
}
for (const [check, passed] of checks) console.log(`${passed ? "ok" : "FAILED"}: ${check}`);
process.exit(checks.every(([, passed]) => passed) ? 0 : 1);
