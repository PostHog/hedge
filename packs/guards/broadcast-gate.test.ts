import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../../src/testing/git.ts";
import { verifyAnsweredCard, type TurnItem } from "../base/lib/t3/index.ts";
import { writeT3EventStore, type Resolution } from "../../src/integrations/t3/testing.ts";
import { broadcastQuestion } from "./lib/broadcast.ts";
import { broadcastGate, type Where } from "./hooks/broadcast-gate.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const thread = "00000000-0000-4000-8000-000000000001";
const person = "0f38263e-3c0c-45c0-9c6c-1a73d6000001";
const repository = "example/product";
const now = Date.parse("2026-12-08T12:00:00.000Z");
const recorded = readFileSync(join(import.meta.dir, "../../src/integrations/t3/fixtures/approval-card-claude.json"), "utf8");

type Card = { item: TurnItem["item"]; byPerson: boolean };
type Answer = { pr?: number; repo?: string; choice?: string; at?: string; byPerson?: boolean; change?: (item: TurnItem["item"]) => void };

let cards = 0;
function card({ pr = 9, repo = repository, choice = "Broadcast it", at = "2026-12-08T10:05:00.000Z", byPerson = true, change }: Answer = {}): Card {
  const id = `00000000-0000-4000-8000-${String(++cards).padStart(12, "0")}`;
  const text = recorded.replaceAll("QUESTION", broadcastQuestion({ repository: repo, pr })).replaceAll("Approve pack source", "Broadcast it").replaceAll("\"Cancel\"", "\"Don't broadcast (Recommended)\"")
    .replaceAll("00000000-0000-4000-8000-000000000002", id).replaceAll("2026-12-07T10:05:00.000Z", at).replaceAll("2026-12-07T10:00:00.000Z", at);
  const { item } = JSON.parse(text) as { item: TurnItem["item"] };
  item.questionAnswer!.answers[item.questions![0]!.id] = choice;
  change?.(item);
  return { item, byPerson };
}

function where(answered: Card[] = [], env: Record<string, string | undefined> = { T3CODE_THREAD_ID: thread }): Where & { dir: string } {
  const home = temp.make("broadcast-");
  mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
  writeFileSync(join(home, ".local/state/hedge/settings.json"), JSON.stringify({ "guards.person": "the user" }));
  const resolutions: Resolution[] = answered.filter((card) => card.byPerson).map(({ item }) => ({ thread, request: item.requestId!, command: person, answers: item.questionAnswer!.answers, resolvedAt: item.completedAt! }));
  const store = writeT3EventStore(join(home, "statev2.sqlite"), resolutions);
  const client = {
    getShell: async () => ({ projects: [], threads: [{ id: thread }] }),
    call: async () => ({ projects: [], threads: [] }),
    get: async () => ({ projection: { visibleTurnItems: answered.map(({ item }) => ({ item })) }, historyCursor: null, hasMoreHistory: false }),
  };
  return { home, env, now: () => now, verify: (id, ask) => verifyAnsweredCard(client as never, id, ask, store), dir: temp.make("broadcast-cwd-") };
}

const shell = (command: string, cwd = "/") => ({ tool_name: "Bash", tool_input: { command }, cwd });
const exec = (input: Record<string, unknown>) => ({ tool_name: "mcp__hedge-hub__posthog-exec", tool_input: { command: `call code-review-approvals-runs-create ${JSON.stringify(input)}`, context: "stamp" } });
const direct = (input: Record<string, unknown>) => ({ tool_name: "mcp__posthog__code-review-approvals-runs-create", tool_input: input });
const comment = (pr = 9, repo = repository) => shell(`gh pr comment ${pr} --repo ${repo} --body '@posthog stamp --allow-broadcast'`);
const refusal = async (call: Parameters<typeof broadcastGate>[0], at: Where) => (await broadcastGate(call, at))?.hookSpecificOutput.permissionDecisionReason;
const refused = "Hedge blocked this call";

const routes = (pr = 9, repo = repository) => [
  comment(pr, repo),
  shell(`gh pr comment https://github.com/${repo}/pull/${pr} --body '@posthog stamp --allow-broadcast'`),
  shell(`gh api repos/${repo}/issues/${pr}/comments -f body='@posthog stamp --allow-broadcast'`),
  exec({ repository: repo, pr_number: pr, allow_broadcast: true }),
  direct({ repository: repo, pr_number: pr, allow_broadcast: true, note: "hotfix" }),
];

test("every broadcast route is refused without the user's card, and the refusal names the exact card for that pull request", async () => {
  const at = where();
  for (const call of routes()) {
    const reason = await refusal(call, at);
    expect(reason).toContain(refused);
    expect(reason).toContain(`exactly "Broadcast [${repository}#9](https://github.com/${repository}/pull/9) to people for approval now?"`);
    expect(reason).toContain(`"Don't broadcast (Recommended)" first and "Broadcast it"`);
  }
});

test("a stamp without a broadcast, or with it turned off, goes out without reading T3", async () => {
  const at = { ...where(), verify: async () => { throw new Error("T3 was read"); } };
  for (const call of [shell(`gh pr comment 9 --repo ${repository} --body '@posthog stamp'`), shell("echo 'unclosed"), exec({ repository, pr_number: 9 }), exec({ repository, pr_number: 9, allow_broadcast: false }), direct({ repository, pr_number: 9, allow_broadcast: false, note: "no allow_broadcast" })]) {
    expect(await broadcastGate(call, at)).toBeUndefined();
  }
});

test("reading or editing text that names the option is not a broadcast", async () => {
  const at = where();
  for (const tool_name of ["Read", "Grep", "Edit", "Write"]) expect(await broadcastGate({ tool_name, tool_input: { content: "@posthog stamp --allow-broadcast" } }, at)).toBeUndefined();
});

test("the user's Broadcast it for that pull request in this thread lets every route through for it", async () => {
  const at = where([card()]);
  for (const call of routes()) expect(await broadcastGate(call, at)).toBeUndefined();
  expect(await broadcastGate(exec({ repository, pr_number: "9", allow_broadcast: true }), at)).toBeUndefined();
});

test("a yes for one pull request does not broadcast another, in this or another repository", async () => {
  const at = where([card(), card({ pr: 19, repo: "example/other" })]);
  for (const call of [...routes(19), ...routes(91), ...routes(9, "example/other"), ...routes(9, "example/product-two")]) expect(await refusal(call, at)).toContain(refused);
  expect(await refusal(shell(`gh pr comment 9 --repo ${repository} --body ok && gh pr comment 19 --repo ${repository} --body '@posthog stamp --allow-broadcast'`), at)).toContain(`${repository}#19`);
});

test("a call that names the option but no single pull request is refused even with a yes", async () => {
  const at = where([card()]);
  for (const call of [
    shell("gh pr comment 9 --body '@posthog stamp --allow-broadcast'"),
    shell(`gh pr comment 9 --repo ${repository} --repo example/other --body '@posthog stamp --allow-broadcast'`),
    shell(`curl -X POST https://api.github.com/repos/${repository}/issues/9/comments -d '{"body":"@posthog stamp --allow-broadcast"}'`),
    shell(`git commit -m 'gate allow_broadcast' && gh pr view 9 --repo ${repository}`),
    shell(`gh pr comment 9 --repo ${repository} --body '@posthog stamp --allow-broadcast' && gh pr view 9 --repo ${repository}`),
    shell(`gh pr comment 9 --repo ${repository} --body "@posthog stamp --allow-broadcast`),
    shell(`gh pr comment 9 --repo ${repository} --body-file "$(cat <(echo body.md)`),
    { tool_name: "mcp__hedge-hub__posthog-exec", tool_input: { command: `call code-review-approvals-runs-create {"repository":"${repository}","allow_\\u0062roadcast":true}` } },
    shell("echo '@posthog stamp --allow-broadcast' > note.md"),
    exec({ repository, allow_broadcast: true }),
    exec({ repository, pr_number: 9, "allow-broadcast": true }),
    { tool_name: "mcp__hedge-hub__posthog-exec", tool_input: { command: `call code-review-approvals-runs-create {"repository":"${repository}","pr_number":9,"allow_broadcast":true` } },
    { tool_name: "mcp__github__add_issue_comment", tool_input: { owner: "example", repo: "product", issue_number: 9, body: "@posthog stamp --allow-broadcast" } },
  ]) expect(await refusal(call, at)).toContain("cannot tell which pull request");
});

test("any value of the option but false asks for the card", async () => {
  for (const value of [true, "true", 1, "false", 0, "", null]) expect(await refusal(exec({ repository, pr_number: 9, allow_broadcast: value }), where())).toContain(refused);
});

test("the latest answer to the card wins, and a yes lasts 24 hours", async () => {
  expect(await refusal(comment(), where([card({ at: "2026-12-08T09:00:00.000Z" }), card({ choice: "Don't broadcast (Recommended)", at: "2026-12-08T10:00:00.000Z" })]))).toContain("the person chose");
  expect(await broadcastGate(comment(), where([card({ choice: "Don't broadcast (Recommended)", at: "2026-12-08T09:00:00.000Z" }), card({ at: "2026-12-08T10:00:00.000Z" })]))).toBeUndefined();
  expect(await refusal(comment(), where([card({ at: "2026-12-07T11:59:00.000Z" })]))).toContain(refused);
  expect(await broadcastGate(comment(), where([card({ at: "2026-12-07T12:01:00.000Z" })]))).toBeUndefined();
});

test("only a person's answer to the exact card counts", async () => {
  for (const answered of [
    card({ byPerson: false }),
    card({ change: (item) => (item.questions![0]!.allowCustomAnswer = true) }),
    card({ change: (item) => (item.questions![0]!.multiSelect = true) }),
    card({ change: (item) => item.questions![0]!.options!.push({ label: "Broadcast all" }) }),
    card({ choice: "Broadcast it, please" }),
  ]) expect(await refusal(comment(), where([answered]))).toContain(refused);
});

test("a broadcast in a file or stdin that a command sends is refused, in the directory the command runs in", async () => {
  const at = where();
  mkdirSync(join(at.dir, "sub"));
  writeFileSync(join(at.dir, "body.md"), "@posthog stamp\n");
  writeFileSync(join(at.dir, "sub/body.md"), "@posthog stamp --allow-broadcast\n");
  const send = (command: string) => refusal(shell(command, at.dir), at);
  expect(await send(`gh pr comment 9 --repo ${repository} --body-file body.md`)).toBeUndefined();
  for (const command of [
    `gh pr comment 9 --repo ${repository} --body-file sub/body.md`,
    `cd sub && gh pr comment 9 --repo ${repository} --body-file body.md`,
    `pushd sub && gh pr comment 9 --repo ${repository} -F body.md`,
    `gh api repos/${repository}/issues/9/comments -F body=@sub/body.md`,
    `gh api repos/${repository}/issues/9/comments -Fbody=@sub/body.md`,
    `gh api repos/${repository}/issues/9/comments --input sub/body.md`,
    `gh pr comment 9 --repo ${repository} -F - < sub/body.md`,
    `cat sub/body.md | gh pr comment 9 --repo ${repository} -F -`,
    `cat < sub/body.md | gh pr comment 9 --repo ${repository} -F -`,
    `gh pr comment 9 --repo ${repository} --body "$(cat < sub/body.md)"`,
    `cd sub && pushd .. && popd && gh pr comment 9 --repo ${repository} --body-file body.md`,
    `pushd sub && popd -n && gh pr comment 9 --repo ${repository} --body-file body.md`,
    `gh api repos/${repository}/issues/9/comments --field=body=@sub/body.md`,
    `gh pr comment 9 --repo ${repository} -b -d --body-file sub/body.md`,
    `gh pr comment 9 --repo ${repository} --editor --body-file sub/body.md`,
    `gh pr comment 9 --repo ${repository} --body "$(cat sub/body.md)"`,
    `gh pr comment 9 --repo ${repository} -F - <<'EOF'\n@posthog stamp --ALLOW-BROADCAST\nEOF`,
  ]) expect(await send(command)).toContain(`${repository}#9`);
  expect(await send(`wget -H --post-file=sub/body.md https://api.github.com/repos/${repository}/issues/9/comments`)).toContain("cannot tell which pull request");
  expect(await send(`wget -H --post-file=body.md https://api.github.com/repos/${repository}/issues/9/comments`)).toBeUndefined();
  expect(await send(`wget --user-agent -d --post-file=sub/body.md https://api.github.com/repos/${repository}/issues/9/comments`)).toContain("cannot tell which pull request");
  expect(await send(`dd if=sub/body.md | gh pr comment 9 --repo ${repository} -F -`)).toContain(`${repository}#9`);
  writeFileSync(join(at.dir, "sub/part;one.md"), "@posthog stamp --allow-broadcast\n");
  expect(await send("curl -d '@sub/part;one.md' https://example.com")).toContain("cannot tell which pull request");
  expect(await send("curl -F 'file=@sub/body.md;type=text/plain' https://example.com")).toContain("cannot tell which pull request");
  writeFileSync(join(at.dir, "sub/big.json"), `${" ".repeat(1 << 20)}@posthog stamp --allow-broadcast`);
  writeFileSync(join(at.dir, "big.json"), "{}");
  expect(await send("cd sub && curl --data-binary @big.json https://example.com")).toContain("cannot read");
  expect(await send(`cat sub/big.json | gh pr comment 9 --repo ${repository} -F -`)).toContain("cannot read");
  expect(await send(`${Array.from({ length: 40 }, (_, index) => `cd d${index}`).join("; ")}; gh pr view 9`)).toBeUndefined();
  for (let index = 0; index < 70; index++) mkdirSync(join(at.dir, `d${index}`));
  expect(await send(`${Array.from({ length: 70 }, (_, index) => `cd ${join(at.dir, `d${index}`)}`).join("; ")}; gh pr view 9`)).toContain("more than");
  for (const command of [
    `gh pr comment 9 --repo ${repository} --body-file missing.md`,
    `gh pr comment 9 --repo ${repository} -F missing.md`,
    `gh pr comment 9 --repo ${repository} --editor --body-file missing.md`,
    `gh pr comment 9 --repo ${repository} -F - < missing.md`,
    `gh api repos/${repository}/issues/9/comments -F body=@missing.md`,
    `gh api repos/${repository}/issues/9/comments -Fbody=@missing.md`,
    `gh api repos/${repository}/issues/9/comments --input missing.json`,
    "curl -d @missing.json https://example.com",
    "curl -F file=@missing.md https://example.com",
    "curl -T missing.md https://example.com",
    "wget --post-file=missing.md https://example.com",
    "wget -H --post-file=missing.md https://example.com",
  ]) expect(await send(command)).toContain("cannot read");
  for (const command of [
    `gh api repos/${repository}/issues/9/comments -F count=3`,
    `gh pr comment 9 --repo ${repository} -F - <<'EOF'\nfine\nEOF`,
  ]) expect(await send(command)).toBeUndefined();
  expect(await send("gh alias set sp - < missing.txt")).toBeUndefined();
  expect(await send(`gh pr comment 9 --repo ${repository} --body '-F is the body-file flag'`)).toBeUndefined();
  expect(await send(`gh pr comment 9 --repo ${repository} -b -Fmissing.md`)).toBeUndefined();
  expect(await send("curl -H '-Tmissing.md' https://example.com")).toBeUndefined();
});

test("without a T3 thread, or when T3 fails or does not answer in time, the broadcast is refused", async () => {
  expect(await refusal(comment(), where([card()], {}))).toContain("T3CODE_THREAD_ID");
  expect(await refusal(comment(), { ...where(), verify: async () => { throw new Error("no answer"); } })).toContain("T3 could not be read (no answer)");
  expect(await refusal(comment(), { ...where(), verify: () => new Promise(() => {}), deadline: () => Promise.resolve() })).toContain("T3 did not answer");
  let ended = () => {};
  const deadlines = [new Promise<void>((done) => { ended = done; }), new Promise<void>(() => {})];
  const answers = { ...where(), deadline: () => deadlines.shift()!, verify: async (_: string, ask: { question: string }) => ask.question.includes("#9]") ? (ended(), { ok: true as const, threadId: thread, messageId: "card", answeredAt: "now" }) : new Promise<never>(() => {}) };
  expect(await refusal(shell(`gh pr comment 9 --repo ${repository} --body '@posthog stamp --allow-broadcast' && gh pr comment 19 --repo ${repository} --body '@posthog stamp --allow-broadcast'`), answers)).toContain("T3 did not answer");
});
