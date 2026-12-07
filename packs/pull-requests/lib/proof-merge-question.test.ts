import { afterEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { mergeCardGate } from "../../guards/hooks/merge-gate.ts";
import { ledgerPath, mergeCardQuestion, type LedgerEvent } from "./decision-ledger.ts";
import { sshStoppedBy } from "./proof-cli.ts";
import { checkout, cleanFixtures, graded, hubAt, inMode, inRepoMode, reviewHead, verdict, type Checkout } from "./proof-testing.ts";

afterEach(cleanFixtures);

const ref = { repository: "example/product", pr: 42 };
const lower = { repository: "example/product", pr: 41 };
const lowerHead = "a".repeat(40);
const reason = "No production read access";

async function passing(pr: Checkout) {
  pr.pullRequestState({ body: graded("non-critical", "medium") });
  await pr.commit("feature.txt", "new\n");
  await reviewHead(pr);
}

async function withoutGaps() {
  const pr = await checkout();
  await passing(pr);
  await pr.hedge("require", "--none", "--reason", "docs only");
  return { pr, head: await pr.git("rev-parse", "HEAD") };
}

async function withHeldGap() {
  const pr = await checkout();
  inRepoMode(pr.home, "auto");
  await passing(pr);
  await pr.hedge("require", "--kinds", "prod-shape");
  await pr.hedge("gap", "--kind", "prod-shape", "--reason", reason);
  const decided = await pr.decide("record", "--mark", "🤖", "--class", "proof-gap", "--kind", "prod-shape", "--pr", "example/product#42", "--question", `Accept the prod-shape gap? example/product#42: ${reason}`, "--answer", "Accept the gap", "--rejected", "Keep the gap open", "--reason", "The change reads no stored rows");
  const id = /\[(d-[0-9a-f]+)\]/.exec(decided.output)![1]!;
  return { pr, id, head: await pr.git("rev-parse", "HEAD") };
}

const afterCard = (output: string) => {
  const lines = output.split("\n");
  return lines.slice(lines.findIndex((line) => line.startsWith("merge card:")) + 1, -1);
};

const ledgerEvents = (pr: Checkout) => readFileSync(ledgerPath(pr.home), "utf8").trim().split("\n").map((line) => JSON.parse(line) as LedgerEvent);

const lastDecision = (pr: Checkout) => ledgerEvents(pr).findLast((event) => event.type === "decide");

const keepOpen = async (pr: Checkout, at: { repository: string; pr: number }, head: string, question: string) => {
  pr.choose("Keep it open", question);
  expect((await pr.decide("record", "--mark", "👤", "--class", "merge", "--pr", `${at.repository}#${at.pr}`, "--condition", `${head}: merge card`)).code).toBe(0);
  const decided = lastDecision(pr);
  return decided?.type === "decide" ? decided.decision.id : undefined;
};

const lowerGatePass = (pr: Checkout, agentGaps: string[], onEnd: boolean) =>
  appendFileSync(ledgerPath(pr.home), `${JSON.stringify({ type: "gate", repository: lower.repository, pr: lower.pr, commit: lowerHead, passed: true, machine: "box", at: "2026-10-25T11:00:00Z", landed: false, ...onEnd ? { onEnd: true } : {}, agentGaps, seenGaps: [] })}\n`);

const githubFile = (pr: Checkout, name: string) => join(pr.repository, "../github", name);

const sharedPass = (pr: Checkout, head: string) => expect(ledgerEvents(pr).findLast((event) => event.type === "gate")).toMatchObject({ repository: "example/product", pr: 42, commit: head, passed: true });

const underInheritedFull = (pr: Checkout) => {
  pr.env.T3CODE_THREAD_ID = "conductor";
  inMode(pr, "full");
  pr.env.T3CODE_THREAD_ID = "thread-1";
  pr.t3.threads = async () => [{ id: "conductor", title: "conductor", projectId: "product", status: "idle" }, { id: "thread-1", title: "thread-1", projectId: "product", status: "idle", lineage: { parentThreadId: "conductor" } }];
};

const stackOnLower = async (pr: Checkout) => {
  await pr.git("update-ref", "refs/remotes/origin/topic", "refs/remotes/origin/main");
  pr.pullRequestState({ base: "topic" });
  pr.stackedOn(lower.pr, "topic", lowerHead);
};

test("a gate pass that holds a gap the agent accepted prints, right after the merge card line, the exact question the merge card hook takes", async () => {
  const { pr, id, head } = await withHeldGap();
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  const exact = mergeCardQuestion(ref, head, [`${id} for prod-shape`]);
  expect(afterCard(gate.output)).toEqual([`merge question (thread thread-1): ${exact}`]);
  const where = { home: pr.home, env: { HEDGE_SETTINGS: pr.env.HEDGE_SETTINGS!, T3CODE_THREAD_ID: "thread-1" }, threads: () => pr.t3.threads(), github: { pull: async () => ({ head, base: "main", defaultBranch: "main", open: true }), pullFor: async () => undefined } };
  const card = (question: string) => mergeCardGate({ tool_name: "AskUserQuestion", tool_input: { questions: [{ question, header: "Merge", options: [{ label: "Merge" }, { label: "Keep it open" }], multiSelect: false }] } }, where);
  expect(await card(exact)).toBeUndefined();
  expect(await card(mergeCardQuestion(ref, head))).toBeDefined();
});

test("in mode supervised a gate pass prints the bare merge question, since every merge waits for the person's word", async () => {
  const { pr, head } = await withoutGaps();
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(afterCard(gate.output)).toEqual([`merge question (thread thread-1): ${mergeCardQuestion(ref, head)}`]);
});

test("the person's Keep it open on the PR still prints the exact merge question, with the hold it must lift, in mode full too", async () => {
  const { pr, head } = await withoutGaps();
  inMode(pr, "full");
  const hold = await keepOpen(pr, ref, head, mergeCardQuestion(ref, head));
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(afterCard(gate.output)).toEqual([
    `merge question (thread thread-1): ${mergeCardQuestion(ref, head)}`,
    `merge hold: "Keep it open" holds example/product#42 (${hold}): only a newer "Merge" answer to this exact card, asked in this thread, lifts it, in mode full too`,
  ]);
});

test("a thread granted mode full itself prints no merge question", async () => {
  const { pr } = await withoutGaps();
  inMode(pr, "full");
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(gate.output).toContain("merge card:");
  expect(gate.output).not.toContain("merge question");
});

test("a dream PR under an inherited mode full still prints the merge question, and a plain PR under it prints none", async () => {
  const { pr, head } = await withoutGaps();
  underInheritedFull(pr);
  pr.pullRequestState({ headRef: "dream/nightly-notes" });
  const dream = await pr.hedge("gate");
  expect(dream.code).toBe(0);
  expect(afterCard(dream.output)).toEqual([`merge question (thread thread-1): ${mergeCardQuestion(ref, head)}`]);
  pr.pullRequestState({ headRef: "feature" });
  const plain = await pr.hedge("gate");
  expect(plain.code).toBe(0);
  expect(plain.output).not.toContain("merge question");
});

test("a stacked PR whose lower layer holds a gap says to ask and record the lower card first, or to resolve its Keep it open", async () => {
  const { pr, id, head } = await withHeldGap();
  await stackOnLower(pr);
  lowerGatePass(pr, ["d-0a1b2c3d"], true);
  const lowerExact = mergeCardQuestion(lower, lowerHead, ["d-0a1b2c3d"]);
  const top = `merge question (thread thread-1): ${mergeCardQuestion(ref, head, [`${id} for prod-shape`])}`;
  const first = (step: string) => `merge question: first ask the card of each lower layer that holds a gap, alone, and record its answer before you ask this one: ${step}`;
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(afterCard(gate.output)).toEqual([first(`ask "${lowerExact}" and record it with \`hedge decision record --mark 👤 --class merge --pr example/product#41 --condition '${lowerHead}: merge card'\``), top]);
  const hold = await keepOpen(pr, lower, lowerHead, lowerExact);
  expect(afterCard((await pr.hedge("gate")).output)).toEqual([first(`example/product#41 is held by "Keep it open" (${hold}): ask what should change before you ask its card again`), top]);
});

test("a merge question longer than T3 keeps says why it cannot be asked yet", async () => {
  const { pr } = await withoutGaps();
  await stackOnLower(pr);
  const held = Array.from({ length: 45 }, (_, index) => `d-${String(index).padStart(20, "0")}`);
  lowerGatePass(pr, held, false);
  const tooLong = mergeCardQuestion(lower, lowerHead, held);
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(afterCard(gate.output)).toEqual([`merge question: cannot be asked yet: the exact question for example/product#41 is ${tooLong.length} characters, and T3 keeps 1000, so the recorded answer would not name every held decision. Clear some held decisions with a gate pass that does not rely on them, then run the gate again`]);
});

test("without T3CODE_THREAD_ID the merge question says no thread is set", async () => {
  const { pr, id, head } = await withHeldGap();
  delete pr.env.T3CODE_THREAD_ID;
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(afterCard(gate.output)).toEqual([`merge question (no thread: T3CODE_THREAD_ID is unset, and the merge hook refuses a merge without one): ${mergeCardQuestion(ref, head, [`${id} for prod-shape`])}`]);
});

test("a failed read after the pass is shared prints the merge question as unavailable, and the gate still passes with its pass in the ledger", async () => {
  const { pr, head } = await withHeldGap();
  await stackOnLower(pr);
  pr.pullRequestState({ number: lower.pr, unreadable: "gh: Bad Gateway (HTTP 502)" });
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(afterCard(gate.output)).toEqual(["merge question: unavailable (GitHub answered 502 for repos/example/product/pulls/41)"]);
  expect(gate.output.split("\n").at(-1)).toStartWith("gate: pass");
  sharedPass(pr, head);
});

test("a stack lookup that stalls is killed at the deadline, and the gate passes with the merge question unavailable", async () => {
  const { pr, head } = await withHeldGap();
  await stackOnLower(pr);
  pr.pullRequestState({ number: lower.pr, hangs: true });
  const holder = Bun.spawn(["cat", githubFile(pr, "pull-hang-41")], { stdout: "pipe" });
  try {
    const stalled = holder.stdout.getReader();
    pr.deadlines.mergeQuestion = async (_ms, signal) => {
      signal.addEventListener("abort", () => void stalled.cancel(), { once: true });
      await stalled.read();
    };
    const gate = await pr.hedge("gate");
    expect(gate.code).toBe(0);
    expect(afterCard(gate.output)).toEqual(["merge question: unavailable (no answer within 8 seconds)"]);
    sharedPass(pr, head);
    expect(await holder.exited).toBe(0);
  } finally { holder.kill(); }
});

test("the merge question reuses the T3 lineage the gate read, and makes no T3 call after the judge", async () => {
  const { pr, head } = await withoutGaps();
  underInheritedFull(pr);
  pr.pullRequestState({ headRef: "dream/nightly-notes" });
  const judged = githubFile(pr, "judged");
  pr.env.HEDGE_PROOF_JUDGE = `cat >/dev/null; : > "${judged}"; echo '${verdict()}'`;
  const threads = pr.t3.threads;
  pr.t3.threads = (thread) => {
    if (existsSync(judged)) throw new Error("the merge question read T3 after the judge");
    return threads(thread);
  };
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(afterCard(gate.output)).toEqual([`merge question (thread thread-1): ${mergeCardQuestion(ref, head)}`]);
});

const holdOpen = (fifo: string) => {
  Bun.spawnSync(["mkfifo", fifo]);
  const holder = Bun.spawn(["cat", fifo], { stdout: "pipe" });
  return { holder, stalled: holder.stdout.getReader() };
};

const proxyHolding = (fifo: string) => `sh -c 'exec 3> "${fifo}"; echo stalled >&3; exec sleep 30' & wait`;

test("a hub read that stalls in a child of ssh is killed with its whole process group when the deadline fires", async () => {
  const pr = await checkout();
  const fifo = githubFile(pr, "proxy-hold");
  const { holder, stalled } = holdOpen(fifo);
  try {
    const stopped = new AbortController();
    const read = sshStoppedBy(stopped.signal, {}, () => ["sh", "-c", proxyHolding(fifo)])("hub", "cat ledger");
    await stalled.read();
    stopped.abort();
    expect((await read).code).toBe(124);
    expect(await holder.exited).toBe(0);
  } finally { holder.kill(); }
});

test("a gate whose hub ledger read stalls in a child of ssh passes with the merge question unavailable, and the child dies at the deadline", async () => {
  const pr = await checkout();
  hubAt(pr);
  inRepoMode(join(pr.home, "hub-home"), "auto");
  await passing(pr);
  await pr.hedge("require", "--none", "--reason", "docs only");
  const head = await pr.git("rev-parse", "HEAD");
  const { holder, stalled } = holdOpen(githubFile(pr, "ssh-hang"));
  try {
    pr.deadlines.mergeQuestion = async (_ms, signal) => {
      signal.addEventListener("abort", () => void stalled.cancel(), { once: true });
      await stalled.read();
    };
    const gate = await pr.hedge("gate");
    expect(gate.code).toBe(0);
    expect(afterCard(gate.output)).toEqual(["merge question: unavailable (no answer within 8 seconds)"]);
    expect(readFileSync(ledgerPath(join(pr.home, "hub-home")), "utf8")).toContain(`"commit":"${head}","passed":true`);
    expect(await holder.exited).toBe(0);
  } finally { holder.kill(); }
});

test("Ctrl-C during the merge question kills the stalled ssh child's process group and still ends the command", async () => {
  const pr = await checkout();
  const fifo = githubFile(pr, "proxy-hold");
  const { holder, stalled } = holdOpen(fifo);
  const script = githubFile(pr, "interrupted.ts");
  writeFileSync(script, `import { abortOnSignals, sshStoppedBy } from ${JSON.stringify(join(import.meta.dir, "proof-cli.ts"))};
const done = new AbortController();
abortOnSignals(done);
await sshStoppedBy(done.signal, {}, () => ["sh", "-c", process.argv.at(-1)!])("hub", "cat ledger");
`);
  const command = Bun.spawn([process.execPath, script, proxyHolding(fifo)], { stdout: "ignore", stderr: "ignore" });
  try {
    await stalled.read();
    command.kill("SIGINT");
    await command.exited;
    expect(command.signalCode).toBe("SIGINT");
    expect(await holder.exited).toBe(0);
  } finally {
    command.kill();
    holder.kill();
  }
});

test("a PR head that moves while the judge reads prints the merge question as unavailable, and the gate passes for the head it checked", async () => {
  const { pr, head } = await withHeldGap();
  const moved = "b".repeat(40);
  pr.env.HEDGE_PROOF_JUDGE = `cat >/dev/null; echo ${moved} > "${githubFile(pr, "head")}"; echo '${verdict()}'`;
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(afterCard(gate.output)).toEqual([`merge question: unavailable (the PR's head moved to ${moved} during the gate, so run the gate again)`]);
  sharedPass(pr, head);
});

test("a settings snapshot that is not a regular file prints the merge question as unavailable at once, without a read that waits", async () => {
  const { pr } = await withoutGaps();
  const settings = join(pr.home, ".local/state/hedge/settings.json");
  mkdirSync(dirname(settings), { recursive: true });
  Bun.spawnSync(["mkfifo", settings]);
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(afterCard(gate.output)).toEqual([`merge question: unavailable (${settings} is not a regular file)`]);
});

test("a settings snapshot that is not a JSON object prints the merge question as unavailable, as the merge hook refuses it", async () => {
  const { pr } = await withoutGaps();
  const settings = join(pr.home, ".local/state/hedge/settings.json");
  mkdirSync(dirname(settings), { recursive: true });
  for (const text of ["null", "[]", "7"]) {
    writeFileSync(settings, text);
    const gate = await pr.hedge("gate");
    expect(gate.code).toBe(0);
    expect(afterCard(gate.output)).toEqual([`merge question: unavailable (${settings} is not a JSON object)`]);
  }
});

test("a stack list GitHub answers 404 for prints the merge question as unavailable, not as a stack without lower layers", async () => {
  const { pr, head } = await withHeldGap();
  await stackOnLower(pr);
  writeFileSync(githubFile(pr, "stacked-error"), "gh: Not Found (HTTP 404)");
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(afterCard(gate.output)).toEqual(["merge question: unavailable (GitHub answered 404 for repos/example/product/pulls?state=open&per_page=2&head=example:topic)"]);
  sharedPass(pr, head);
});

test("a lower layer in a repository guards.merge-gate-exempt lists needs no gate pass for the merge question", async () => {
  const { pr, head } = await withoutGaps();
  await stackOnLower(pr);
  const notYet = await pr.hedge("gate");
  expect(afterCard(notYet.output)).toEqual([`merge question: not yet: hedge proof gate has not passed at the head of example/product#41. Run \`hedge proof gate --repo example/product --pr 41 --commit ${lowerHead}\` until it exits 0, then run this gate again`]);
  const settings = join(pr.home, ".local/state/hedge/settings.json");
  mkdirSync(dirname(settings), { recursive: true });
  writeFileSync(settings, JSON.stringify({ "guards.merge-gate-exempt": "example/*" }));
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(afterCard(gate.output)).toEqual([`merge question (thread thread-1): ${mergeCardQuestion(ref, head)}`]);
});

test("once this thread answered Merge on the top card, a lower layer that holds a gap prints only its own card", async () => {
  const { pr, id, head } = await withHeldGap();
  await stackOnLower(pr);
  lowerGatePass(pr, ["d-0a1b2c3d"], true);
  pr.choose("Merge", mergeCardQuestion(ref, head, [`${id} for prod-shape`]));
  expect((await pr.decide("record", "--mark", "👤", "--class", "merge", "--pr", "example/product#42", "--condition", `${head}: merge card`)).code).toBe(0);
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(afterCard(gate.output)).toEqual([`merge question: first ask the card of each lower layer that holds a gap, alone, and record its answer: ask "${mergeCardQuestion(lower, lowerHead, ["d-0a1b2c3d"])}" and record it with \`hedge decision record --mark 👤 --class merge --pr example/product#41 --condition '${lowerHead}: merge card'\``]);
});

test("a Keep it open whose time the merge hook cannot read prints a blocker, not a card a fresh answer would lift", async () => {
  const { pr, head } = await withoutGaps();
  const hold = await keepOpen(pr, ref, head, mergeCardQuestion(ref, head));
  const events = ledgerEvents(pr).map((event) => event.type === "decide" && event.decision.id === hold ? { ...event, decision: { ...event.decision, at: "not a time" } } : event);
  writeFileSync(ledgerPath(pr.home), events.map((event) => `${JSON.stringify(event)}\n`).join(""));
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(afterCard(gate.output)).toEqual([`merge question: cannot be asked yet: "Keep it open" (${hold}) holds example/product#42 with a time the merge hook cannot read, so the hook refuses its merge after every "Merge" answer, newer ones too. Fix that time in the decision ledger, then run the gate again`]);
});

test("a dream label added while the judge reads still prints the merge question under an inherited mode full", async () => {
  const { pr, head } = await withoutGaps();
  underInheritedFull(pr);
  pr.env.HEDGE_PROOF_JUDGE = `cat >/dev/null; echo '[{"name":"dream"}]' > "${githubFile(pr, "labels-42")}"; echo '${verdict()}'`;
  const gate = await pr.hedge("gate");
  expect(gate.code).toBe(0);
  expect(afterCard(gate.output)).toEqual([`merge question (thread thread-1): ${mergeCardQuestion(ref, head)}`]);
});

test("under a mode full grant for the repository, a PR by the signed-in GitHub user prints no merge question, one by someone else prints it, and an unread login prints it as unavailable", async () => {
  const { pr, head } = await withoutGaps();
  inRepoMode(pr.home, "full");
  pr.pullRequestState({ author: "the-user" });
  const own = await pr.hedge("gate");
  expect(own.code).toBe(0);
  expect(own.output).toContain("merge card:");
  expect(own.output).not.toContain("merge question");
  pr.pullRequestState({ author: "someone-else" });
  const other = await pr.hedge("gate");
  expect(other.code).toBe(0);
  expect(afterCard(other.output)).toEqual([`merge question (thread thread-1): ${mergeCardQuestion(ref, head)}`]);
  pr.pullRequestState({ author: "the-user" });
  writeFileSync(githubFile(pr, "user-error"), "gh: Not Found (HTTP 404)");
  const unread = await pr.hedge("gate");
  expect(unread.code).toBe(0);
  expect(afterCard(unread.output)).toEqual(["merge question: unavailable (GitHub answered 404 for user)"]);
});
