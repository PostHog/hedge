import { slackSignature } from "./fake-slack.ts";

const image = process.argv[2];
if (!image) {
  console.error("usage: bun smoke.ts <image>");
  process.exit(1);
}

const signingSecret = crypto.randomUUID();
const settings = {
  SLACK_SIGNING_SECRET: signingSecret,
  SLACK_CLIENT_ID: "1234.5678",
  SLACK_CLIENT_SECRET: crypto.randomUUID(),
  SLACK_REDIRECT_URI: "https://router.example/slack/oauth/callback",
  SLACK_USER_SCOPES: "reactions:read",
  HEDGE_ROUTER_CREDENTIAL_KEY: `${crypto.randomUUID()}${crypto.randomUUID()}`,
  HEDGE_ROUTER_ALLOWED_TEAM: "T0000000001",
  HEDGE_ROUTER_ALLOWED_USERS: "U0000000001",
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

async function postEvent(base: URL, body: string, signed: boolean) {
  const timestamp = Math.floor(Date.now() / 1000);
  const headers: Record<string, string> = { "content-type": "application/json" };
  if (signed) Object.assign(headers, { "x-slack-request-timestamp": String(timestamp), "x-slack-signature": slackSignature(signingSecret, timestamp, body) });
  return fetch(new URL("/slack/events", base), { method: "POST", headers, body });
}

const environment = Object.keys(settings).flatMap((name) => ["--env", name]);
const container = await docker("run", "--detach", "--publish", "127.0.0.1::8080", ...environment, image);
const checks: [string, boolean][] = [];
try {
  const line = await listeningLine(container);
  checks.push([`the router starts: ${line}`, line === "slack-router listening on 0.0.0.0:8080"]);
  const port = (await docker("port", container, "8080")).split("\n")[0]?.split(":").at(-1) ?? "";
  const base = new URL(`http://127.0.0.1:${port}/`);
  const challenge = crypto.randomUUID();
  const verified = await postEvent(base, JSON.stringify({ type: "url_verification", challenge }), true);
  checks.push([`a signed url_verification gets its challenge back: ${verified.status}`, verified.status === 200 && (await verified.json()).challenge === challenge]);
  const unsigned = await postEvent(base, JSON.stringify({ type: "url_verification", challenge }), false);
  checks.push([`an unsigned request gets 401: ${unsigned.status}`, unsigned.status === 401]);
  await docker("stop", "--time", "10", container);
  const exit = await docker("inspect", "--format", "{{.State.ExitCode}}", container);
  checks.push([`SIGTERM stops it with exit 0: ${exit}`, exit === "0"]);
} finally {
  await docker("rm", "--force", container).catch(() => undefined);
}
for (const [check, passed] of checks) console.log(`${passed ? "ok" : "FAILED"}: ${check}`);
process.exit(checks.length === 4 && checks.every(([, passed]) => passed) ? 0 : 1);
