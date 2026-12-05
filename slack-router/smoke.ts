import { dirname, join, relative } from "node:path";
import { fakeSlack } from "./fake-slack.ts";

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

async function runtimeModules(file = "main.ts", seen = new Set<string>()) {
  if (seen.has(file)) return seen;
  seen.add(file);
  const imports = new Bun.Transpiler({ loader: "ts" }).scanImports(await Bun.file(join(import.meta.dir, file)).text());
  for (const { path } of imports) if (path.startsWith(".")) await runtimeModules(relative(import.meta.dir, Bun.resolveSync(path, dirname(join(import.meta.dir, file)))), seen);
  return seen;
}

const environment = Object.keys(settings).flatMap((name) => ["--env", name]);
const container = await docker("run", "--detach", "--publish", "127.0.0.1::8080", ...environment, image);
const checks: [string, boolean][] = [];
try {
  const line = await listeningLine(container);
  checks.push([`the router starts: ${line}`, line === "slack-router listening on 0.0.0.0:8080"]);
  const port = (await docker("port", container, "8080")).split("\n")[0]?.split(":").at(-1) ?? "";
  const slack = fakeSlack(new URL(`http://127.0.0.1:${port}/`), signingSecret, { now: Date.now });
  const challenge = crypto.randomUUID();
  const verification = JSON.stringify({ type: "url_verification", challenge });
  const verified = await slack.signedPost(verification);
  checks.push([`a signed url_verification gets its challenge back: ${verified.status}`, verified.status === 200 && (await verified.json()).challenge === challenge]);
  const unsigned = await slack.post(verification, {});
  checks.push([`an unsigned request gets 401: ${unsigned.status}`, unsigned.status === 401]);
  const shipped = (await docker("exec", container, "find", "/app", "-type", "f")).split("\n").map((path) => path.replace(/^\/app\//, "")).sort();
  const expected = [...(await runtimeModules())].sort();
  checks.push([`the image holds only the start command and the modules it imports: ${shipped.join(" ")}`, JSON.stringify(shipped) === JSON.stringify(expected)]);
  const uid = (await docker("exec", container, "cat", "/proc/1/status")).match(/^Uid:\s+(\d+)/m)?.[1];
  checks.push([`the router's process runs as uid 1000: ${uid}`, uid === "1000"]);
  await docker("stop", "--time", "10", container);
  const exit = await docker("inspect", "--format", "{{.State.ExitCode}}", container);
  checks.push([`SIGTERM stops it with exit 0: ${exit}`, exit === "0"]);
} finally {
  await docker("rm", "--force", container).catch(() => undefined);
}
for (const [check, passed] of checks) console.log(`${passed ? "ok" : "FAILED"}: ${check}`);
process.exit(checks.every(([, passed]) => passed) ? 0 : 1);
