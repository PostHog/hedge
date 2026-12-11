import { afterEach, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../../src/testing/git.ts";
import { broadcastGate, broadcastQuestion, type Where } from "./hooks/broadcast-gate.ts";
import type { ThreadWord } from "../pull-requests/lib/proof-answers.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const thread = "lane";
const repository = "example/product";

const answer = (pr: number, text: string, at: string, repo = repository): ThreadWord =>
  ({ thread, id: `${pr}-${at}`, text, answered: broadcastQuestion(repo, pr), at, source: "question" });

function where(words: ThreadWord[] = [], env: Record<string, string | undefined> = { T3CODE_THREAD_ID: thread }): Where & { dir: string } {
  const home = temp.make("broadcast-");
  mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
  writeFileSync(join(home, ".local/state/hedge/settings.json"), JSON.stringify({ "guards.person": "the user" }));
  return { home, env, words: async () => words, dir: temp.make("broadcast-cwd-") };
}

const shell = (command: string, cwd = "/") => ({ tool_name: "Bash", tool_input: { command }, cwd });
const exec = (input: Record<string, unknown>) => ({ tool_name: "mcp__hedge-hub__posthog-exec", tool_input: { command: `call code-review-approvals-runs-create ${JSON.stringify(input)}`, context: "stamp" } });
const direct = (input: Record<string, unknown>) => ({ tool_name: "mcp__posthog__code-review-approvals-runs-create", tool_input: input });

const comment = (pr = 9) => shell(`gh pr comment ${pr} --repo ${repository} --body '@posthog stamp --allow-broadcast'`);
const refusal = async (call: Parameters<typeof broadcastGate>[0], at: Where) => (await broadcastGate(call, at))?.hookSpecificOutput.permissionDecisionReason;

test("every broadcast route is refused without the user's card, and the refusal names the exact card", async () => {
  const at = where();
  for (const call of [comment(), exec({ repository, pr_number: 9, allow_broadcast: true }), direct({ repository, pr_number: 9, allow_broadcast: true, note: "hotfix" })]) {
    const reason = await refusal(call, at);
    expect(reason).toContain("Hedge blocked this call");
    expect(reason).toContain("Broadcast [<owner/repo>#<n>](https://github.com/<owner/repo>/pull/<n>) to people for approval now?");
    expect(reason).toContain("Don't broadcast (Recommended)");
  }
});

test("a stamp without a broadcast, or with it turned off, goes out", async () => {
  const at = where();
  expect(await broadcastGate(shell(`gh pr comment 9 --repo ${repository} --body '@posthog stamp'`), at)).toBeUndefined();
  expect(await broadcastGate(exec({ repository, pr_number: 9 }), at)).toBeUndefined();
  expect(await broadcastGate(exec({ repository, pr_number: 9, allow_broadcast: false }), at)).toBeUndefined();
  expect(await broadcastGate(direct({ repository, pr_number: 9, allow_broadcast: false }), at)).toBeUndefined();
});

test("reading or editing text that names the flag is not a broadcast", async () => {
  const at = where();
  for (const tool_name of ["Read", "Grep", "Edit", "Write"]) expect(await broadcastGate({ tool_name, tool_input: { content: "@posthog stamp --allow-broadcast" } }, at)).toBeUndefined();
});

test("the user's Broadcast it for that pull request in this thread lets every route through for it", async () => {
  const at = where([answer(9, "Broadcast it", "2026-12-11T09:00:00Z")]);
  expect(await broadcastGate(comment(), at)).toBeUndefined();
  expect(await broadcastGate(shell(`gh pr comment https://github.com/${repository}/pull/9 --body '@posthog stamp --allow-broadcast'`), at)).toBeUndefined();
  expect(await broadcastGate(exec({ repository, pr_number: 9, allow_broadcast: true }), at)).toBeUndefined();
  expect(await broadcastGate(direct({ repository, pr_number: 9, allow_broadcast: true }), at)).toBeUndefined();
});

test("a yes for one pull request does not broadcast another, in this or another repository", async () => {
  const at = where([answer(9, "Broadcast it", "2026-12-11T09:00:00Z"), answer(19, "Broadcast it", "2026-12-11T09:00:00Z", "example/other")]);
  expect(await refusal(comment(19), at)).toContain("Hedge blocked this call");
  expect(await refusal(comment(91), at)).toContain("Hedge blocked this call");
  expect(await refusal(exec({ repository: "example/other", pr_number: 9, allow_broadcast: true }), at)).toContain("Hedge blocked this call");
  expect(await refusal(shell("gh pr comment 9 --body '@posthog stamp --allow-broadcast'"), at)).toContain("Hedge blocked this call");
});

test("the latest answer for the pull request wins, so Don't broadcast takes a yes back", async () => {
  expect(await refusal(comment(), where([answer(9, "Broadcast it", "2026-12-11T09:00:00Z"), answer(9, "Don't broadcast (Recommended)", "2026-12-11T10:00:00Z")]))).toContain("Hedge blocked this call");
  expect(await broadcastGate(comment(), where([answer(9, "Don't broadcast (Recommended)", "2026-12-11T09:00:00Z"), answer(9, "Broadcast it", "2026-12-11T10:00:00Z")]))).toBeUndefined();
});

test("only a card answer counts: typed words, another question, or another choice do not", async () => {
  const typed: ThreadWord = { ...answer(9, "Broadcast it", "2026-12-11T09:00:00Z"), source: "typed" };
  const otherQuestion: ThreadWord = { ...answer(9, "Broadcast it", "2026-12-11T09:00:00Z"), answered: `Stamp ${repository}#9 now?` };
  for (const words of [[typed], [otherQuestion], [answer(9, "Yes", "2026-12-11T09:00:00Z")]]) expect(await refusal(comment(), where(words))).toContain("Hedge blocked this call");
});

test("a broadcast hidden in a body file or a here-document is refused too", async () => {
  const at = where();
  const body = join(at.dir, "body.md");
  writeFileSync(body, "@posthog stamp --allow-broadcast\n");
  expect(await refusal(shell(`gh pr comment 9 --repo ${repository} --body-file body.md`, at.dir), at)).toContain("Hedge blocked this call");
  expect(await refusal(shell(`gh api repos/${repository}/issues/9/comments -F body=@${body}`), at)).toContain("Hedge blocked this call");
  expect(await refusal(shell(`gh pr comment 9 --repo ${repository} --body "$(cat ${body})"`), at)).toContain("Hedge blocked this call");
  expect(await refusal(shell(`gh pr comment 9 --repo ${repository} -F - <<'EOF'\n@posthog stamp --ALLOW-BROADCAST\nEOF`), at)).toContain("Hedge blocked this call");
});

test("without a T3 thread, or when T3 cannot be read, the broadcast is refused", async () => {
  expect(await refusal(comment(), where([answer(9, "Broadcast it", "2026-12-11T09:00:00Z")], {}))).toContain("T3CODE_THREAD_ID");
  const down = { ...where(), words: async () => { throw new Error("no answer"); } };
  expect(await refusal(comment(), down)).toContain("no answer");
});
