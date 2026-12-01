import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { guard } from "../../guards/hooks/guards.ts";
import { mergeGate, type Denial } from "../../guards/hooks/merge-gate.ts";
import { aloneReason, realGateIO, type GateIO, type Pull } from "../../guards/lib/merge-gate.ts";
import { tempDirs } from "../../../src/testing/git.ts";
import type { Decision, LedgerEvent, ModeGrant } from "./decision-ledger.ts";
import type { Mode } from "./mode.ts";
import { ghMerger, mergeCommand, mergeUsage, prMerge } from "./pr-merge.ts";
import { checkout, cleanFixtures } from "./proof-testing.ts";

const temp = tempDirs();
afterEach(() => { temp.cleanup(); cleanFixtures(); });

const head = "a".repeat(40);
const moved = "b".repeat(40);
const ref = "example/product#9";
const args = [ref, "--head", head];
const open: Pull = { head, base: "main", defaultBranch: "main", open: true };
const settings = { person: "Robin", exempt: [] as string[], owners: null };
const pass: LedgerEvent = { type: "gate", repository: "example/product", pr: 9, commit: head, passed: true, machine: "box", at: "2026-12-01T08:00:00Z" };
const merge = (answer: string, extra: Partial<Decision> = {}, at = "2026-12-01T09:00:00Z"): LedgerEvent => ({
  type: "decide", decision: {
    id: `d-${answer.length}-${at.slice(11, 16)}`, at, class: "merge", mark: "👤", question: `Merge [#9](https://github.com/example/product/pull/9) at ${head}?`, answer: `2026-12-01 "${answer}"`,
    scope: { prs: [ref], condition: `${head}: merge card` }, where: { thread: "lane", message: `m-${at}`, machine: "hub" }, ...extra,
  },
});
const override: LedgerEvent = merge("Override the gate", { scope: { prs: [ref], kinds: ["gate-override"], condition: `${head}: incident fix` }, where: { thread: "other", machine: "hub" } });

type Request = { method: string; path: string; fields: Record<string, string> };
type GitHub = { rules?: unknown[][] | string; repository?: object; trunk?: boolean | "directory" | Error; merged?: object; onRead?: (path: string) => void };
function github({ rules = [[]], repository = { allow_merge_commit: true }, trunk = false, merged, onRead }: GitHub = {}) {
  const writes: Request[] = [];
  const gh = async (call: string[]) => {
    const request: Request = { method: "GET", path: "", fields: {} };
    for (let index = 1; index < call.length; index++) {
      const word = call[index]!;
      if (word === "-X") request.method = call[++index]!;
      else if (word === "-f") {
        const [key = "", ...value] = call[++index]!.split("=");
        request.fields[key] = value.join("=");
        if (request.method === "GET") request.method = "POST";
      } else if (word.startsWith("-")) throw new Error(`the fake GitHub does not know ${word}`);
      else request.path = word;
    }
    if (request.method !== "GET") {
      writes.push(request);
      return request.method === "PUT" ? JSON.stringify(merged ?? { sha: "c".repeat(40), merged: true, message: "Pull Request successfully merged" }) : JSON.stringify({ id: 1, body: request.fields.body });
    }
    onRead?.(request.path);
    if (request.path.startsWith("repos/example/product/rules/branches/main?")) {
      const query = new URLSearchParams(request.path.split("?")[1]);
      const size = Number(query.get("per_page") ?? 30);
      const page = Number(query.get("page") ?? 1);
      return typeof rules === "string" ? rules : JSON.stringify(rules.flat().slice((page - 1) * size, page * size));
    }
    if (request.path === "repos/example/product/contents/.trunk/trunk.yaml?ref=main") {
      if (trunk === true) return JSON.stringify({ type: "file", path: ".trunk/trunk.yaml" });
      if (trunk === "directory") return JSON.stringify([{ type: "file", path: ".trunk/trunk.yaml/notes" }]);
      throw trunk || new Error("gh api failed: gh: Not Found (HTTP 404)");
    }
    if (request.path === "repos/example/product") return JSON.stringify(repository);
    throw new Error(`gh api failed: gh: Not Found (HTTP 404) for ${request.path}`);
  };
  return { gh, writes };
}

const putMerge = (method = "merge"): Request => ({ method: "PUT", path: "repos/example/product/pulls/9/merge", fields: { merge_method: method, sha: head } });
const trunkComment: Request = { method: "POST", path: "repos/example/product/issues/9/comments", fields: { body: "/trunk merge" } };

function setup(options: { mode?: Mode; ledger?: LedgerEvent[]; ledgerWhileReading?: LedgerEvent[]; ledgerFromRead?: [number, LedgerEvent[]]; pull?: Pull; later?: Pull; sequence?: Pull[]; thread?: string | null; movesWhileReading?: string } & GitHub = {}) {
  const { mode = "full", ledger = [pass] } = options;
  const first = "pull" in options ? options.pull : open;
  let reads = 0;
  let ledgerNow = ledger;
  let pushed: Pull | undefined;
  const io: GateIO = {
    pull: async () => {
      const read = reads++;
      if (options.ledgerFromRead && read >= options.ledgerFromRead[0]) ledgerNow = options.ledgerFromRead[1];
      return options.sequence?.[read] ?? (read === 0 ? first : pushed ?? options.later ?? first);
    },
    pullFor: async () => undefined,
    isIssue: async () => false,
    ledger: async () => ledgerNow,
    mode: async () => mode,
    ...options.thread === null ? {} : { thread: options.thread ?? "lane" },
  };
  const remote = github({ ...options, onRead: (path) => {
    if (options.movesWhileReading && path.includes(options.movesWhileReading)) pushed = { ...open, head: moved };
    if (options.ledgerWhileReading && path.includes("/rules/branches/")) ledgerNow = options.ledgerWhileReading;
  } });
  const run = (given = args, more: Partial<typeof settings> = {}) => prMerge(given, io, ghMerger(remote.gh), { ...settings, ...more });
  return { run, writes: remote.writes, reads: () => reads };
}

describe("hedge pr merge", () => {
  test("a thread in mode full merges the PR at the head it names, and GitHub gets that head as the sha", async () => {
    const { run, writes } = setup();
    expect(await run()).toBe(`Merged example/product#9 at ${head} by the merge method`);
    expect(writes).toEqual([putMerge()]);
  });

  test("with no grant it refuses and names the mode, unless the user chose Merge on a merge card at that head in this thread", async () => {
    const auto = setup({ mode: "auto" });
    await expect(auto.run()).rejects.toThrow("no grant. The thread runs in mode auto for example/product");
    expect(auto.writes).toEqual([]);
    const card = setup({ mode: "auto", ledger: [pass, merge("Merge")] });
    await card.run();
    expect(card.writes).toEqual([putMerge()]);
    await setup({ mode: "supervised", ledger: [pass, merge("Merge (Recommended)")] }).run();
    for (const denied of [
      setup({ mode: "auto", ledger: [pass, merge("Merge", { where: { thread: "other", machine: "hub" } })] }),
      setup({ mode: "auto", ledger: [pass, merge("Merge", { mark: "🤖" })] }),
      setup({ mode: "auto", ledger: [pass, merge("Merge")], thread: null }),
    ]) {
      await expect(denied.run()).rejects.toThrow("no grant");
      expect(denied.writes).toEqual([]);
    }
  });

  test("the user's gate override lets a mode full thread past the gate, but it is no grant to merge", async () => {
    const auto = setup({ mode: "auto", ledger: [override] });
    await expect(auto.run()).rejects.toThrow("no grant");
    expect(auto.writes).toEqual([]);
    const full = setup({ ledger: [override] });
    await full.run();
    expect(full.writes).toEqual([putMerge()]);
  });

  test("a moved head refuses and names the new head, also when it moves while Hedge checks it", async () => {
    const before = setup({ pull: { ...open, head: moved } });
    await expect(before.run()).rejects.toThrow(`its head moved to ${moved}`);
    const during = setup({ later: { ...open, head: moved }, ledger: [pass, { ...pass, commit: moved } as LedgerEvent] });
    await expect(during.run()).rejects.toThrow("changed on GitHub while Hedge checked it");
    const closed = setup({ later: { ...open, open: false } });
    await expect(closed.run()).rejects.toThrow("changed on GitHub while Hedge checked it");
    const awayAndBack = setup({ sequence: [open, { ...open, head: moved }, open], ledger: [{ ...pass, commit: moved } as LedgerEvent] });
    await expect(awayAndBack.run()).rejects.toThrow("changed on GitHub while Hedge checked it");
    const otherBase = setup({ sequence: [open, { ...open, base: "release" }, open] });
    await expect(otherBase.run()).rejects.toThrow("changed on GitHub while Hedge checked it");
    expect([...awayAndBack.writes, ...otherBase.writes]).toEqual([]);
    const readingRules = setup({ movesWhileReading: "/rules/branches/" });
    await expect(readingRules.run()).rejects.toThrow(moved.slice(0, 12));
    const readingTrunk = setup({ rules: [[{ type: "update" }]], trunk: true, movesWhileReading: "/contents/.trunk/" });
    await expect(readingTrunk.run()).rejects.toThrow(moved.slice(0, 12));
    expect([...before.writes, ...during.writes, ...closed.writes, ...readingRules.writes, ...readingTrunk.writes]).toEqual([]);
  });

  test("an owed proof refuses: no gate pass at the head, even in mode full", async () => {
    const { run, writes } = setup({ ledger: [] });
    await expect(run()).rejects.toThrow(`hedge proof gate --repo example/product --pr 9 --commit ${head}`);
    expect(writes).toEqual([]);
  });

  test("an owner hold refuses in every mode until the user's Merge on a merge card at that head answered after it", async () => {
    const hold = merge("Keep it open", { scope: { prs: [ref] } }, "2026-12-01T08:30:00Z");
    const held = setup({ ledger: [pass, hold] });
    await expect(held.run()).rejects.toThrow('Robin chose "Keep it open" for it');
    expect(held.writes).toEqual([]);
    const earlierMergeRecordedLate = setup({ ledger: [pass, hold, merge("Merge", {}, "2026-12-01T08:00:00Z")] });
    await expect(earlierMergeRecordedLate.run()).rejects.toThrow("Keep it open");
    const spaced = setup({ ledger: [pass, merge("Keep it open", { scope: { prs: [ref] }, answer: '  2026-12-01 "Keep it open"' }, "2026-12-01T08:30:00Z")] });
    await expect(spaced.run()).rejects.toThrow("Keep it open");
    const otherWords = setup({ ledger: [pass, hold, merge("Ship it", { scope: { prs: [ref] } })] });
    await expect(otherWords.run()).rejects.toThrow("Keep it open");
    const heldWhileChecking = setup({ ledger: [pass], ledgerWhileReading: [pass, hold] });
    await expect(heldWhileChecking.run()).rejects.toThrow('Robin chose "Keep it open" for it');
    expect(heldWhileChecking.writes).toEqual([]);
    const plain = setup();
    await plain.run();
    const heldAtGateRead = setup({ ledgerFromRead: [plain.reads() - 2, [pass, hold]] });
    await expect(heldAtGateRead.run()).rejects.toThrow('Robin chose "Keep it open" for it');
    expect(heldAtGateRead.writes).toEqual([]);
    const failedAtGateRead = setup({ ledgerFromRead: [plain.reads() - 2, [pass, { ...pass, passed: false, at: "2026-12-01T09:00:00Z" }]] });
    await expect(failedAtGateRead.run()).rejects.toThrow("`hedge proof gate` has not passed at the head of example/product#9");
    expect(failedAtGateRead.writes).toEqual([]);
    const overrideGone = setup({ ledger: [override], ledgerFromRead: [plain.reads() - 2, []] });
    await expect(overrideGone.run()).rejects.toThrow("`hedge proof gate` has not passed at the head of example/product#9");
    expect(overrideGone.writes).toEqual([]);
    const heldBeforeQueue = setup({ ledger: [pass, hold], rules: [[{ type: "merge_queue" }]] });
    await expect(heldBeforeQueue.run()).rejects.toThrow('Robin chose "Keep it open" for it');
    const otherHead = setup({ ledger: [pass, hold, merge("Merge", { scope: { prs: [ref], condition: `${moved}: merge card` } })] });
    await expect(otherHead.run()).rejects.toThrow("Keep it open");
    const lifted = setup({ ledger: [pass, hold, merge("Merge")] });
    await lifted.run();
    expect(lifted.writes).toEqual([putMerge()]);
  });

  test("the recorder takes a Keep it open answer from T3, and the command then holds the PR", async () => {
    const pr = await checkout();
    pr.choose("Keep it open", `Merge [#9](https://github.com/example/product/pull/9) at ${head}?`);
    expect((await pr.decide("record", "--mark", "👤", "--class", "merge", "--pr", ref)).code).toBe(0);
    const remote = github();
    const where = { github: { pull: async () => open, pullFor: async () => undefined } };
    await expect(mergeCommand(args, pr.home, { HEDGE_SETTINGS: "{}" }, remote.gh, where, temp.make("merge-root-"))).rejects.toThrow('chose "Keep it open" for it');
    expect(remote.writes).toEqual([]);
  });

  test("an owner setting that is not text refuses, as the shell guards refuse it", async () => {
    const home = temp.make("merge-home-");
    mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
    const malformed = JSON.stringify({ "guards.owners": ["acme"] });
    writeFileSync(join(home, ".local/state/hedge/settings.json"), malformed);
    const remote = github();
    await expect(mergeCommand(args, home, { HEDGE_SETTINGS: malformed }, remote.gh, { github: { pull: async () => open, pullFor: async () => undefined } }, temp.make("merge-root-"))).rejects.toThrow(/guards.owners in .* is not text/);
    expect(remote.writes).toEqual([]);
  });

  test("a closed PR refuses", async () => {
    await expect(setup({ pull: { ...open, open: false } }).run()).rejects.toThrow("not an open pull request");
    await expect(setup({ pull: undefined }).run()).rejects.toThrow("not an open pull request");
  });

  test("an owner that guards.owners does not list refuses before any GitHub call", async () => {
    const unread = async () => { throw new Error("read"); };
    const io: GateIO = { pull: unread, pullFor: unread, isIssue: unread, ledger: unread };
    await expect(prMerge(args, io, unread, { ...settings, owners: new Set(["acme"]) })).rejects.toThrow("does not name example");
  });

  test("a repository that skips the gate merges without a pass", async () => {
    const { run, writes } = setup({ ledger: [] });
    await run(args, { exempt: ["example/*"] });
    expect(writes).toEqual([putMerge()]);
  });

  test.each([
    ["an extra argument", [...args, "--admin"]],
    ["an extra target", [ref, "example/product#10", "--head", head]],
    ["a wildcard target", ["example/*#9", "--head", head]],
    ["a wildcard number", ["example/product#*", "--head", head]],
    ["a URL target", ["https://github.com/example/product/pull/9", "--head", head]],
    ["a dot repository", ["example/..#9", "--head", head]],
    ["a short head", [ref, "--head", head.slice(0, 12)]],
    ["the flag first", ["--head", head, ref]],
    ["a joined flag", [ref, `--head=${head}`]],
    ["no head", [ref]],
  ])("%s refuses before it reads anything", async (_, given) => {
    const unread = async () => { throw new Error("read"); };
    const io: GateIO = { pull: unread, pullFor: unread, isIssue: unread, ledger: unread };
    await expect(prMerge(given, io, unread, settings)).rejects.toThrow(mergeUsage);
  });

  test("the mode comes from the thread's grant in the ledger, read by the engine's one check", async () => {
    const home = temp.make("merge-home-");
    const grant: ModeGrant = { type: "mode", mode: "full", for: "lane", words: '2026-12-01 "mode full"', thread: "lane", message: "m-grant", machine: "box", at: "2026-12-01T07:00:00Z" };
    mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
    const write = (events: LedgerEvent[]) => writeFileSync(join(home, ".local/state/hedge/decisions.jsonl"), events.map((event) => JSON.stringify(event) + "\n").join(""));
    const threads = async () => [{ id: "lane", title: "lane", projectId: "product", status: "idle" }];
    const io = (): GateIO => ({ ...realGateIO(home, { HEDGE_SETTINGS: "{}", T3CODE_THREAD_ID: "lane" }, "{}", undefined, threads), pull: async () => open, pullFor: async () => undefined });
    const remote = github();
    write([pass]);
    await expect(prMerge(args, io(), ghMerger(remote.gh), settings)).rejects.toThrow("no grant. The thread runs in mode supervised");
    write([grant, pass]);
    await prMerge(args, io(), ghMerger(remote.gh), settings);
    expect(remote.writes).toEqual([putMerge()]);
    const lowered: ModeGrant = { ...grant, mode: "auto", message: "m-lowered", words: '2026-12-01 "mode auto"', at: "2026-12-01T09:00:00Z" };
    const lowering = github({ onRead: (path) => { if (path.includes("/rules/branches/")) write([grant, lowered, pass]); } });
    write([grant, pass]);
    await expect(prMerge(args, io(), ghMerger(lowering.gh), settings)).rejects.toThrow("no grant. The thread runs in mode auto");
    expect(lowering.writes).toEqual([]);
  });

  test("a repository skips the gate only while both the applied and the resolved settings exempt it", async () => {
    const home = temp.make("merge-home-");
    const state = join(home, ".local/state/hedge");
    mkdirSync(state, { recursive: true });
    const exempt = JSON.stringify({ "guards.person": "Robin", "guards.merge-gate-exempt": "example/product" });
    writeFileSync(join(state, "settings.json"), exempt);
    const grant: ModeGrant = { type: "mode", mode: "full", for: "lane", words: '2026-12-01 "mode full"', thread: "lane", message: "m-grant", machine: "box", at: "2026-12-01T07:00:00Z" };
    writeFileSync(join(state, "decisions.jsonl"), JSON.stringify(grant) + "\n");
    const where = { github: { pull: async () => open, pullFor: async () => undefined }, threads: async () => [{ id: "lane", title: "lane", projectId: "product", status: "idle" }] };
    const run = (resolved: string) => {
      const remote = github();
      return { remote, done: mergeCommand(args, home, { HEDGE_SETTINGS: resolved, T3CODE_THREAD_ID: "lane" }, remote.gh, where, temp.make("merge-root-")) };
    };
    const revoked = run(JSON.stringify({ "guards.person": "Robin" }));
    await expect(revoked.done).rejects.toThrow("`hedge proof gate` has not passed at the head of example/product#9");
    expect(revoked.remote.writes).toEqual([]);
    const both = run(exempt);
    await both.done;
    expect(both.remote.writes).toEqual([putMerge()]);
  });

  test("the signed owner list that the shell guards trust wins over guards.owners in the settings", async () => {
    const home = temp.make("merge-home-");
    const root = temp.make("merge-root-");
    mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
    mkdirSync(join(root, "etc/fleet"), { recursive: true });
    const listed = JSON.stringify({ "guards.person": "Robin", "guards.owners": "example" });
    writeFileSync(join(home, ".local/state/hedge/settings.json"), listed);
    writeFileSync(join(root, "etc/fleet/git-allowlist"), "acme\n");
    const remote = github();
    const unread = { pull: async () => { throw new Error("read"); }, pullFor: async () => undefined };
    await expect(mergeCommand(args, home, { HEDGE_SETTINGS: listed }, remote.gh, { github: unread }, root)).rejects.toThrow("does not name example");
    expect(remote.writes).toEqual([]);
  });
});

describe("the one shape it merges in", () => {
  test("a base that only Trunk's queue updates gets /trunk merge and nothing else", async () => {
    const { run, writes } = setup({ rules: [Array.from({ length: 100 }, () => ({ type: "deletion" })), [{ type: "update" }]], trunk: true });
    expect(await run()).toContain("Trunk enqueues the head it finds then");
    expect(writes).toEqual([trunkComment]);
  });

  test("a base that only a queue updates, without Trunk, or that uses GitHub's own merge queue, refuses and writes nothing", async () => {
    const noTrunk = setup({ rules: [[{ type: "update" }]] });
    await expect(noTrunk.run()).rejects.toThrow("has no .trunk/trunk.yaml there");
    const native = setup({ rules: [[{ type: "merge_queue" }]] });
    await expect(native.run()).rejects.toThrow("GitHub's merge queue");
    const directory = setup({ rules: [[{ type: "update" }]], trunk: "directory" });
    await expect(directory.run()).rejects.toThrow("has no .trunk/trunk.yaml there");
    const unreadable = setup({ rules: [[{ type: "update" }]], trunk: new Error("gh api failed: HTTP 502") });
    await expect(unreadable.run()).rejects.toThrow("HTTP 502");
    const text = setup({ rules: JSON.stringify("unavailable") });
    await expect(text.run()).rejects.toThrow("did not answer the rules of main");
    const shapeless = setup({ rules: [[{ name: "queue" }]] });
    await expect(shapeless.run()).rejects.toThrow("did not answer the rules of main");
    expect([...noTrunk.writes, ...native.writes, ...directory.writes, ...unreadable.writes, ...text.writes, ...shapeless.writes]).toEqual([]);
  });

  test("any other base merges with the first method the repository and every page of its rules allow", async () => {
    const squashOnly = setup({ repository: { allow_merge_commit: false, allow_squash_merge: true } });
    await squashOnly.run();
    const linear = setup({ rules: [[{ type: "required_linear_history" }]], repository: { allow_merge_commit: true, allow_squash_merge: true } });
    await linear.run();
    const fullPage = Array.from({ length: 100 }, () => ({ type: "deletion" }));
    const laterPage = setup({ rules: [fullPage, [{ type: "pull_request", parameters: { allowed_merge_methods: ["rebase"] } }]] });
    await laterPage.run();
    expect([...squashOnly.writes, ...linear.writes, ...laterPage.writes]).toEqual([putMerge("squash"), putMerge("squash"), putMerge("rebase")]);
    const unconfirmed = setup({ merged: { merged: false, message: "Base branch was modified" } });
    await expect(unconfirmed.run()).rejects.toThrow("GitHub did not merge example/product#9: Base branch was modified");
    const none = setup({ repository: { allow_merge_commit: false, allow_squash_merge: false, allow_rebase_merge: false } });
    await expect(none.run()).rejects.toThrow("allow no merge method");
    expect(none.writes).toEqual([]);
  });
});

describe("the hooks let hedge pr merge run only alone", () => {
  const plain = `hedge pr merge ${ref} --head ${head}`;
  const hook = (tool_input: Record<string, unknown>, tool_name = "Bash") => mergeGate({ tool_name, tool_input, cwd: temp.make("cwd-") }, { home: temp.make("home-"), env: {} });
  const denial = (reason: string): Denial => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });

  const shellGuard = (command: string) => guard({ tool_name: "Bash", tool_input: { command }, cwd: temp.make("cwd-") }, temp.make("home-"), temp.make("root-"));

  test("the plain command passes both hooks, which leave the checks to the command", async () => {
    expect(await hook({ command: plain })).toBeUndefined();
    expect(shellGuard(plain)).toBeUndefined();
    expect(await hook({ command: `  ${plain}\n` })).toBeUndefined();
    expect(await hook({ command: 'env -S "hedge --version"' })).toBeUndefined();
    expect(shellGuard('env -S "hedge --version"')).toBeUndefined();
    expect(shellGuard("printf '%s %s %s' '$HOME' '$PATH' merge")).toBeUndefined();
    expect(await hook({ command: "printf '%s %s %s' '$HOME' '$PATH' merge" })).toBeUndefined();
    expect(shellGuard("hedge proof gate --repo example/product --pr 9 --commit $(git rev-parse HEAD)")).toBeUndefined();
    expect(await hook({ command: "hedge proof gate --repo example/product --pr 9 --commit $(git rev-parse HEAD)" })).toBeUndefined();
    for (const borrowed of [`T3CODE_THREAD_ID=other ${plain}`, `sudo ${plain}`, `${plain} --admin`, `env -S "${plain}"`]) expect(shellGuard(borrowed)).toEqual(denial(aloneReason));
    expect(await hook({ cmd: ["bash", "-lc", plain] }, "exec_command")).toBeUndefined();
  });

  test.each([
    ["an extra argument", `${plain} --admin`],
    ["a wildcard target", `hedge pr merge example/*#9 --head ${head}`],
    ["a quoted word", `hedge pr merge '${ref}' --head ${head}`],
    ["a variable", `hedge pr merge ${ref} --head $HEAD`],
    ["a variable for the command", `h=hedge; $h pr merge ${ref} --head ${head}`],
    ["a substitution for the command", `"$(command -v hedge)" pr merge ${ref} --head ${head}`],
    ["a variable for the group", `g=pr; hedge $g merge ${ref} --head ${head}`],
    ["a variable for the action", `T3CODE_THREAD_ID=other hedge pr $a ${ref} --head ${head}`],
    ["variables for the command and the group", `h=hedge; g=pr; $h $g merge ${ref} --head ${head}`],
    ["a substitution for the action", `hedge pr "$(echo merge)" ${ref} --head ${head}`],
    ["an env assignment", `T3CODE_THREAD_ID=other ${plain}`],
    ["an env wrapper", `env T3CODE_THREAD_ID=other ${plain}`],
    ["sudo", `sudo ${plain}`],
    ["xargs", `echo ${ref} | xargs -I{} hedge pr merge {} --head ${head}`],
    ["timeout", `timeout 60 ${plain}`],
    ["hedge heavy", `hedge heavy -- ${plain}`],
    ["a path to the binary", `/tmp/bin/hedge pr merge ${ref} --head ${head}`],
    ["the old name", `fleet pr merge ${ref} --head ${head}`],
    ["a nested shell", `bash -c '${plain}'`],
    ["a substitution", `echo $(${plain})`],
    ["eval", `eval "${plain}"`],
    ["a second command", `${plain} && echo done`],
    ["an export before it", `export T3CODE_THREAD_ID=other; ${plain}`],
    ["a pipe", `${plain} | tee out.txt`],
    ["a redirect", `${plain} > out.txt`],
    ["an unclosed quote", `${plain} '`],
    ["a split string", `env -S "${plain}"`],
  ])("%s fails closed in the merge hook and in the shell guards, which start on", async (_, command) => {
    expect(await hook({ command })).toEqual(denial(aloneReason));
    expect(shellGuard(command)?.hookSpecificOutput.permissionDecision).toBe("deny");
  });

  test("a Codex argv with a trailing flag or a wrapper fails closed", async () => {
    expect(await hook({ cmd: ["hedge", "pr", "merge", ref, "--head", head, "--admin"] }, "exec_command")).toEqual(denial(aloneReason));
    expect(await hook({ cmd: ["env", "T3CODE_THREAD_ID=other", "hedge", "pr", "merge", ref, "--head", head] }, "exec_command")).toEqual(denial(aloneReason));
    expect(await hook({ cmd: ["bash", "-lc", `sudo ${plain}`] }, "exec_command")).toEqual(denial(aloneReason));
  });
});
