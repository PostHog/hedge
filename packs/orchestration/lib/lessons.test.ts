import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { runLessons, type LessonsIo } from "./lessons.ts";
import { missesPath, type Miss } from "../../pull-requests/lib/proof-misses.ts";
import { ledgerRoot } from "../../pull-requests/lib/proof.ts";
import { fakeGitHub, fixtureFetchers, issueNode, runPackCommand, type GitHubFixture } from "./testing.ts";

const cleanups: string[] = [];
afterEach(async () => {
  for (const directory of cleanups.splice(0)) await rm(directory, { recursive: true, force: true });
});

async function temporaryHome(): Promise<string> {
  const home = await mkdtemp(join(tmpdir(), "hedge-lessons-"));
  cleanups.push(home);
  return home;
}

const repository = "acme/maps";
const mapBody = [
  "Goal.",
  "- ❌ **Cache in memory** Lost on restart",
  "## Stacks",
  "- acme/app#10 then acme/app#11",
  "- acme/app#12 and acme/app#10 again",
  "## Notes",
  "- acme/app#99 is not on the board",
].join("\n");

const fixture: GitHubFixture = {
  issues: [issueNode(repository, 1, { labels: ["wayfinder:map"], children: [issueNode(repository, 2), issueNode(repository, 3, { state: "CLOSED" })] })],
  discussions: {
    "acme/maps#1": { body: mapBody, comments: [{ author: "ada", body: "- ❌ **Skip the flag** Broke staging", url: `https://github.com/${repository}/issues/1#c1`, createdAt: "2026-11-02T00:00:00Z" }] },
    "acme/maps#3": { body: "", comments: [{ author: "ada", body: "```\n- ❌ **Fenced** ignored\n```\n- ❌ **Use a | pipe** It split", url: `https://github.com/${repository}/issues/3#c2`, createdAt: "2026-11-03T00:00:00Z" }] },
  },
};

const failures = [
  "| Tried | What happened | Where |",
  "| --- | --- | --- |",
  `| Cache in memory | Lost on restart | [map #1](https://github.com/${repository}/issues/1) |`,
  `| Skip the flag | Broke staging | [map](https://github.com/${repository}/issues/1#c1) |`,
  `| Use a \\| pipe | It split | [#3](https://github.com/${repository}/issues/3#c2) |`,
];

function miss(fields: Partial<Miss>): string {
  return JSON.stringify({
    id: "case-1", at: "2026-11-03T00:00:00Z", repo: "acme/app", pr: 11, commit: "abc123", source: "human", finding: "Null check",
    base: "base123", head: "head123", scope: "diff", round: "1", title: "Add the cache", body: "Adds a cache.", ...fields,
  });
}

async function writeLedger(home: string): Promise<string> {
  const reviews = (pr: number) => join(ledgerRoot(home), "acme/app", String(pr), "reviews");
  for (const [pr, round] of [[10, "1"], [10, "2"], [10, "3"], [11, "1"]] as const) {
    await mkdir(join(reviews(pr), round), { recursive: true });
    await writeFile(join(reviews(pr), round, "findings.md"), "Findings.");
  }
  await mkdir(join(reviews(10), "4"), { recursive: true });
  await writeFile(join(reviews(10), "3", "round.json"), JSON.stringify({ arbiter: { verdict: "escalate", reason: "scope grew" } }));
  await writeFile(missesPath(home), [
    miss({}),
    miss({ id: "case-2", pr: 99, finding: "Elsewhere" }),
  ].join("\n"));
  const log = join(home, "rollouts.jsonl");
  await writeFile(log, [
    JSON.stringify({ repo: "acme/app", pr: 11, stage: "10%", state: "rolled-back", note: "errors rose" }),
    JSON.stringify({ repo: "acme/app", pr: 10, stage: "100%", state: "done", note: "fine" }),
  ].join("\n"));
  return log;
}

const signals = (host: string, log: string) => [
  `PR signals from the proof ledger on ${host} and the rollout log ${log}:`,
  "- acme/app#10: 3 review rounds; arbiter escalated: review 3: scope grew",
  "- acme/app#11: missed by review: Null check (human); rollout rolled-back at 10%: errors rose",
  "- No proof ledger on this machine has acme/app#12.",
];

function io(home: string, lines: string[], rolloutLog = "", warnings: string[] = []): LessonsIo {
  return { ...fixtureFetchers(fixture), home, host: "this-box", tracker: () => "", rolloutLog: () => rolloutLog, print: (line) => lines.push(line), warn: (line) => warnings.push(line) };
}

test("hedge lessons tables the map's ❌ lines and its stack PRs' review and rollout trouble", async () => {
  const home = await temporaryHome();
  const log = await writeLedger(home);
  const lines: string[] = [];

  const code = await runLessons(["acme/maps#1"], io(home, lines, "~/rollouts.jsonl"));

  expect(lines.join("\n")).toBe([...failures, "", ...signals("this-box", log)].join("\n"));
  expect(code).toBe(0);
});

test("hedge lessons takes the rollout log from --rollouts, and says when the log is missing or unset", async () => {
  const home = await temporaryHome();
  const log = await writeLedger(home);
  const run = async (args: string[], setting: string) => {
    const lines: string[] = [];
    await runLessons(args, io(home, lines, setting));
    return lines.join("\n").split("\n").find((line) => line.startsWith("PR signals"));
  };

  expect(await run(["acme/maps#1", "--rollouts", log], "")).toBe(`PR signals from the proof ledger on this-box and the rollout log ${log}:`);
  expect(await run(["acme/maps#1"], "~/missing.jsonl")).toBe(`PR signals from the proof ledger on this-box and no rollout log (${join(home, "missing.jsonl")} is missing, so holds and rollbacks are unknown):`);
  expect(await run(["acme/maps#1"], "")).toBe("PR signals from the proof ledger on this-box and no rollout log (orchestration.rolloutLog is empty, so holds and rollbacks are unknown):");
});

test("hedge lessons says when nothing went wrong and when the map has no stack PRs", async () => {
  const home = await temporaryHome();
  await mkdir(join(ledgerRoot(home), "acme/app/10/reviews/1"), { recursive: true });
  await writeFile(join(ledgerRoot(home), "acme/app/10/reviews/1/findings.md"), "Findings.");
  const quiet = (body: string): LessonsIo => ({
    ...io(home, []),
    ...fixtureFetchers({ issues: [issueNode(repository, 1)], discussions: { "acme/maps#1": { body, comments: [] } } }),
  });
  const run = async (body: string) => {
    const lines: string[] = [];
    await runLessons(["acme/maps#1"], { ...quiet(body), print: (line) => lines.push(line) });
    return lines.join("\n");
  };

  expect(await run("## Stacks\n- acme/app#10")).toBe([
    "No ❌ lines on the map or its tickets.",
    "",
    "PR signals from the proof ledger on this-box and no rollout log (orchestration.rolloutLog is empty, so holds and rollbacks are unknown):",
    "- none: no stack PR took more than two review rounds or had an escalation, a miss, a hold, or a rollback.",
  ].join("\n"));
  expect(await run("No board.")).toBe("No ❌ lines on the map or its tickets.\n\nNo stack PRs on the map's implement tickets or its Stacks board.");
});

test("hedge lessons finds a map's stack PRs in the links on its implement tickets when the map has no Stacks board", async () => {
  const home = await temporaryHome();
  const log = await writeLedger(home);
  const comment = (number: number, body: string) => ({ author: "ada", body, url: `https://github.com/${repository}/issues/${number}#c${number}`, createdAt: "2026-11-02T00:00:00Z" });
  const lines: string[] = [];

  await runLessons(["acme/maps#1"], {
    ...io(home, lines, log),
    ...fixtureFetchers({
      issues: [issueNode(repository, 1, { labels: ["wayfinder:map"], children: [
        issueNode(repository, 2, { labels: ["wayfinder:implement"], state: "CLOSED" }),
        issueNode(repository, 3, { labels: ["wayfinder:implement"] }),
        issueNode(repository, 4, { labels: ["wayfinder:research"] }),
      ] })],
      discussions: {
        "acme/maps#1": { body: "## Decisions so far\n\n- [Ticket 2](https://github.com/acme/maps/issues/2): merged as [acme/app#99](https://github.com/acme/app/pull/99).", comments: [] },
        "acme/maps#2": { body: "## Scope\n\nWaits on https://github.com/acme/infra/pull/3 and builds on https://github.com/acme/app/pull/96.", comments: [comment(2, "PR https://github.com/acme/app/pull/10, head 5176151b2367b8b055950fb85714d1de2b0cf4fd, draft. Waits on https://github.com/acme/infra/pull/17.\nDraft: [acme/app#11](https://github.com/acme/app/pull/11), head `abcdefa`."), comment(2, "Merged [acme/app#10](https://github.com/acme/app/pull/10) as `9f8e7d6`, and the release notes say 1234567 in https://github.com/acme/app/pull/95.")] },
        "acme/maps#3": { body: "1. [ ] https://github.com/acme/app/pull/12\n\n```\nhttps://github.com/acme/app/pull/98 at `9f8e7d6`\n```", comments: [] },
        "acme/maps#4": { body: "Prior art: https://github.com/acme/app/pull/97", comments: [] },
      },
    }),
  });

  expect(lines.join("\n").split("\n").slice(2)).toEqual(signals("this-box", log));
});

test("hedge lessons counts a ticket's PR link only when it is the subject of its line: it opens a checklist item, or a commit follows it", async () => {
  const home = await temporaryHome();
  const lines: string[] = [];

  await runLessons(["acme/maps#1"], {
    ...io(home, lines),
    ...fixtureFetchers({
      issues: [issueNode(repository, 1, { labels: ["wayfinder:map"], children: [issueNode(repository, 2, { labels: ["wayfinder:implement"] })] })],
      discussions: {
        "acme/maps#1": { body: "No board.", comments: [] },
        "acme/maps#2": { body: [
          "- [x] After https://github.com/acme/infra/pull/18, merged https://github.com/acme/app/pull/13 at 9f8e7d6",
          "- [ ] Review https://github.com/acme/infra/pull/19 first",
          "- [ ] [acme/app#15](https://github.com/acme/app/pull/15)",
          "Merged https://github.com/acme/app/pull/14 with commit 1234567, and https://github.com/acme/infra/pull/20 in 2026",
          "- [ ] <https://github.com/acme/app/pull/16>",
          "Uses https://github.com/acme/infra/pull/21 for prior art. This ticket's head is `9f8e7d6`.",
          "PR <https://github.com/acme/app/pull/17>, head abcdef1, draft",
          "- [ ] [PR 18](<https://github.com/acme/app/pull/18>)",
          "Depends on https://github.com/acme/infra/pull/22 in 20261128",
          "- [x] **[Ship the queue](https://github.com/acme/app/pull/19)**",
          "PR https://github.com/acme/app/pull/20, head 1234567890123456789012345678901234567890, draft",
          "Depends on https://github.com/acme/infra/pull/23 at `9f8e7d6`, and builds on [acme/infra#24](https://github.com/acme/infra/pull/24) as `abcdef1`",
          "Requires https://github.com/acme/infra/pull/26 at abcdef1",
          "Reverts https://github.com/acme/infra/pull/27 merged as abcdef1",
          "Blocked by #3 (https://github.com/acme/infra/pull/28) at abcdef1",
          "Prior art: see https://github.com/acme/infra/pull/29 at abcdef1",
          "Merged https://github.com/acme/app/pull/21 and https://github.com/acme/infra/pull/30 at abcdef1",
          "PR https://github.com/acme/app/pull/22, head: 1234567, draft",
          "Engine part: [acme/app#23](https://github.com/acme/app/pull/23), draft, head `d153438a`.",
          "Merged: [acme/app#24](https://github.com/acme/app/pull/24), commit `d5c4315`.",
          "[acme/app#25](https://github.com/acme/app/pull/25) merged as `04393f8`, with all checks green.",
          "Draft pull request: [acme/app#26](https://github.com/acme/app/pull/26), head `11f5d09`.",
          "Lane update: draft PR [acme/app#27](https://github.com/acme/app/pull/27), head `5176151b2367b8b055950fb85714d1de2b0cf4fd`.",
          "Merged on the steer at the return (\"Merge and install\"): [acme/app#28](https://github.com/acme/app/pull/28), merge commit `5d29fd4`.",
          "The rewrite ([acme/infra#31](https://github.com/acme/infra/pull/31)) changes nothing until head `5d29fd4` ships.",
          "- [ ] Prior art: https://github.com/acme/infra/pull/32",
          "- [ ] Depends on: [acme/infra#33](https://github.com/acme/infra/pull/33)",
          "- [ ] https://github.com/acme/infra/pull/34/files",
          "- [ ] https://github.com/acme/infra/pull/35#discussion_r1",
          "Merged https://github.com/acme/infra/pull/36 in `20261129`.",
          "**PR:** [acme/app#29](https://github.com/acme/app/pull/29), head `abcdef1`.",
          "- **Merged:** [acme/app#30](https://github.com/acme/app/pull/30), commit `abcdef1`.",
          "**[acme/app#31](https://github.com/acme/app/pull/31)**, head `abcdef1`.",
        ].join("\n"), comments: [] },
      },
    }),
  });

  expect(lines.join("\n").split("\n").at(-1)).toBe("- No proof ledger on this machine has acme/app#15, acme/app#14, acme/app#16, acme/app#17, acme/app#18, acme/app#19, acme/app#20, acme/app#22, acme/app#23, acme/app#24, acme/app#25, acme/app#26, acme/app#27, acme/app#28, acme/app#29, acme/app#30, acme/app#31.");
});

test("hedge lessons runs as a pack command with the tracker and rollout log from the settings", async () => {
  const home = await temporaryHome();
  const log = await writeLedger(home);
  const bin = await fakeGitHub(home, fixture);
  const settings = { "orchestration.tracker": repository, "orchestration.rolloutLog": "~/rollouts.jsonl" };

  const result = await runPackCommand("lessons", ["#1"], { HOME: home, PATH: `${bin}:${Bun.env.PATH}`, HEDGE_SETTINGS: JSON.stringify(settings) });

  expect(result).toEqual({ stdout: `${[...failures, "", ...signals(hostname(), log)].join("\n")}\n`, stderr: "", code: 0 });
});

test("hedge lessons skips malformed rollout rows with a warning that names the file and line, and still reports", async () => {
  const home = await temporaryHome();
  const log = await writeLedger(home);
  await writeFile(log, [
    JSON.stringify({ repo: "acme/app", pr: 11, stage: "10%", state: "rolled-back", note: "errors rose" }),
    '{"repo":"acme/app","pr":10,"stage":"50%","state":"rolled-ba',
    "null",
    "",
    JSON.stringify({ repo: "acme/app", pr: "10", stage: "50%", state: "holding", note: "slow" }),
    JSON.stringify({ repo: "acme/app", pr: 10, stage: "50%", state: "holding" }),
    "[]",
  ].join("\n"));
  const lines: string[] = [];
  const warnings: string[] = [];

  const code = await runLessons(["acme/maps#1"], io(home, lines, log, warnings));

  expect(lines.join("\n")).toBe([...failures, "", ...signals("this-box", log)].join("\n"));
  expect(warnings).toEqual([
    `Skipped line 2 of ${log}: not valid JSON.`,
    `Skipped line 3 of ${log}: missing or mistyped fields.`,
    `Skipped line 5 of ${log}: missing or mistyped fields.`,
    `Skipped line 6 of ${log}: missing or mistyped fields.`,
    `Skipped line 7 of ${log}: missing or mistyped fields.`,
  ]);
  expect(code).toBe(0);

  const bin = await fakeGitHub(home, fixture);
  const settings = { "orchestration.tracker": repository, "orchestration.rolloutLog": log };
  const command = await runPackCommand("lessons", ["#1"], { HOME: home, PATH: `${bin}:${Bun.env.PATH}`, HEDGE_SETTINGS: JSON.stringify(settings) });
  expect(command).toEqual({ stdout: `${[...failures, "", ...signals(hostname(), log)].join("\n")}\n`, stderr: `${warnings.join("\n")}\n`, code: 0 });
});

test("hedge lessons skips malformed miss ledger entries with a warning, and still reports the valid ones", async () => {
  const home = await temporaryHome();
  const log = await writeLedger(home);
  const ledger = missesPath(home);
  await writeFile(ledger, [
    "null",
    miss({}),
    '{"repo":"acme/app",',
    miss({ id: "case-3", pr: "11" as unknown as number }),
    miss({ id: "case-4", source: "gut" as Miss["source"] }),
    miss({ id: "case-5", line: "7" as unknown as number }),
    JSON.stringify({ repo: "acme/app", pr: 11, finding: "Partial", source: "human" }),
  ].join("\n"));
  const lines: string[] = [];
  const warnings: string[] = [];

  await runLessons(["acme/maps#1"], io(home, lines, log, warnings));

  expect(lines.join("\n")).toBe([...failures, "", ...signals("this-box", log)].join("\n"));
  expect(warnings).toEqual([
    ...[1, 3, 4, 5, 6].map((line) => `Skipped line ${line} of ${ledger}: ${line === 3 ? "not valid JSON" : "missing or mistyped fields"}.`),
    `Skipped 1 more line of ${ledger}.`,
  ]);
});

test("hedge lessons caps the warnings for one file, and reads no ledger for a map without stack PRs", async () => {
  const home = await temporaryHome();
  const log = await writeLedger(home);
  await writeFile(missesPath(home), Array.from({ length: 2000 }, () => "null").join("\n"));
  await writeFile(log, Array.from({ length: 2000 }, () => "null").join("\n"));
  const warnings: string[] = [];

  await runLessons(["acme/maps#1"], io(home, [], log, warnings));
  expect(warnings).toEqual([
    ...[1, 2, 3, 4, 5].map((line) => `Skipped line ${line} of ${missesPath(home)}: missing or mistyped fields.`),
    `Skipped 1995 more lines of ${missesPath(home)}.`,
    ...[1, 2, 3, 4, 5].map((line) => `Skipped line ${line} of ${log}: missing or mistyped fields.`),
    `Skipped 1995 more lines of ${log}.`,
  ]);

  const quiet: string[] = [];
  await runLessons(["acme/maps#1"], {
    ...io(home, [], log, quiet),
    ...fixtureFetchers({ issues: [issueNode(repository, 1)], discussions: { "acme/maps#1": { body: "No stacks yet.", comments: [] } } }),
  });
  expect(quiet).toEqual([]);
});

test("hedge lessons refuses bad arguments", async () => {
  const home = await temporaryHome();
  const usage = "Usage: hedge lessons <map URL | owner/repo#number | number> [--rollouts <file>]";
  for (const args of [[], ["acme/maps#1", "--rollouts"], ["acme/maps#1", "--other", "x"], ["acme/maps#1", "--rollouts", "x", "y"], ["--local", "--prs", "acme/app#1"]]) {
    await expect(runLessons(args, io(home, []))).rejects.toThrow(usage);
  }
});
