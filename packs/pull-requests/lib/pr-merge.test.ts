import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { aloneReason, mergeIntent, realGateIO, type GateIO, type Layer, type Pull } from "../../guards/lib/merge-gate.ts";
import { tempDirs } from "../../../src/testing/git.ts";
import type { Decision, LedgerEvent, ModeGrant } from "./decision-ledger.ts";
import type { Mode } from "./mode.ts";
import { ghMerger, mergeShape, mergeUsage, prMerge } from "./pr-merge.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const head = "a".repeat(40);
const moved = "b".repeat(40);
const ref = "example/product#9";
const args = [ref, "--head", head];
const open: Pull = { head, base: "main", defaultBranch: "main", open: true };
const pass: LedgerEvent = { type: "gate", repository: "example/product", pr: 9, commit: head, passed: true, machine: "box", at: "2026-12-01T08:00:00Z" };
const merge = (answer: string, extra: Partial<Decision> = {}, at = "2026-12-01T09:00:00Z"): LedgerEvent => ({
  type: "decide", decision: {
    id: `d-${answer.length}-${at.slice(11, 13)}`, at, class: "merge", mark: "👤", question: `Merge [#9](https://github.com/example/product/pull/9) at ${head}?`, answer: `2026-12-01 "${answer}"`,
    scope: { prs: [ref], condition: `${head}: merge card` }, where: { thread: "lane", message: `m-${at}`, machine: "hub" }, ...extra,
  },
});

type Run = { io: GateIO; merged: Layer[] };
function setup(options: { mode?: Mode; ledger?: LedgerEvent[]; pull?: Pull } = {}): Run & { run: (given?: string[], exempt?: string[]) => Promise<string> } {
  const { mode = "full", ledger = [pass] } = options;
  const pull = "pull" in options ? options.pull : open;
  const merged: Layer[] = [];
  const io: GateIO = {
    pull: async () => pull,
    pullFor: async () => undefined,
    isIssue: async () => false,
    ledger: async () => ledger,
    mode: async () => mode,
    thread: "lane",
  };
  const run = (given = args, exempt: string[] = []) => prMerge(given, io, async (layer) => { merged.push(layer); return "merged"; }, "Robin", exempt);
  return { io, merged, run };
}

describe("hedge pr merge", () => {
  test("a thread in mode full merges the PR at the head it names once the gate passed there", async () => {
    const { run, merged } = setup();
    expect(await run()).toBe("merged");
    expect(merged).toEqual([{ repository: "example/product", pr: 9, head }]);
  });

  test("with no grant it refuses and names the mode, unless the user chose Merge on a merge card at that head in this thread", async () => {
    const auto = setup({ mode: "auto" });
    await expect(auto.run()).rejects.toThrow("no grant. The thread runs in mode auto for example/product");
    expect(auto.merged).toEqual([]);
    expect(await setup({ mode: "auto", ledger: [pass, merge("Merge")] }).run()).toBe("merged");
    expect(await setup({ mode: "supervised", ledger: [pass, merge("Merge (Recommended)")] }).run()).toBe("merged");
    await expect(setup({ mode: "auto", ledger: [pass, merge("Merge", { where: { thread: "other", machine: "hub" } })] }).run()).rejects.toThrow("no grant");
    await expect(setup({ mode: "auto", ledger: [pass, merge("Merge", { mark: "🤖" })] }).run()).rejects.toThrow("no grant");
    const outside = setup({ mode: "auto", ledger: [pass, merge("Merge")] });
    delete outside.io.thread;
    await expect(outside.run()).rejects.toThrow("no grant");
  });

  test("a moved head refuses and names the new head", async () => {
    const { run, merged } = setup({ pull: { ...open, head: moved } });
    await expect(run()).rejects.toThrow(`its head moved to ${moved}`);
    expect(merged).toEqual([]);
  });

  test("an owed proof refuses: no gate pass at the head, even in mode full", async () => {
    const { run, merged } = setup({ ledger: [] });
    await expect(run()).rejects.toThrow(`hedge proof gate --repo example/product --pr 9 --commit ${head}`);
    expect(merged).toEqual([]);
  });

  test("an owner hold refuses in every mode until the user's newer Merge answer", async () => {
    const hold = merge("Keep it open", { scope: { prs: [ref] } }, "2026-12-01T08:30:00Z");
    const { run, merged } = setup({ ledger: [pass, hold] });
    await expect(run()).rejects.toThrow('Robin chose "Keep it open" for it');
    expect(merged).toEqual([]);
    expect(await setup({ ledger: [pass, hold, merge("Merge")] }).run()).toBe("merged");
  });

  test("a closed PR refuses", async () => {
    await expect(setup({ pull: { ...open, open: false } }).run()).rejects.toThrow("not an open pull request");
    await expect(setup({ pull: undefined }).run()).rejects.toThrow("not an open pull request");
  });

  test("a repository that skips the gate merges without a pass", async () => {
    expect(await setup({ ledger: [] }).run(args, ["example/*"])).toBe("merged");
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
    await expect(prMerge(given, io, unread, "Robin", [])).rejects.toThrow(mergeUsage);
  });

  test("the mode comes from the thread's grant in the ledger, read by the engine's one check", async () => {
    const home = temp.make("merge-home-");
    const grant: ModeGrant = { type: "mode", mode: "full", for: "lane", words: '2026-12-01 "mode full"', thread: "lane", message: "m-grant", machine: "box", at: "2026-12-01T07:00:00Z" };
    mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
    const write = (events: LedgerEvent[]) => writeFileSync(join(home, ".local/state/hedge/decisions.jsonl"), events.map((event) => JSON.stringify(event) + "\n").join(""));
    const threads = async () => [{ id: "lane", title: "lane", projectId: "product", status: "idle" }];
    const io = (): GateIO => ({ ...realGateIO(home, { HEDGE_SETTINGS: "{}", T3CODE_THREAD_ID: "lane" }, "{}", undefined, threads), pull: async () => open, pullFor: async () => undefined });
    const merged: Layer[] = [];
    const record = async (layer: Layer) => { merged.push(layer); return "merged"; };
    write([pass]);
    await expect(prMerge(args, io(), record, "Robin", [])).rejects.toThrow("no grant. The thread runs in mode supervised");
    write([grant, pass]);
    expect(await prMerge(args, io(), record, "Robin", [])).toBe("merged");
    expect(merged).toHaveLength(1);
  });
});

describe("the one shape it merges in", () => {
  test("a base that only a merge queue updates enters the Trunk queue; any other takes the first method allowed", () => {
    expect(mergeShape([{ type: "deletion" }, { type: "update" }], {})).toEqual({ queue: true });
    expect(mergeShape([], { allow_merge_commit: true })).toEqual({ method: "merge" });
    expect(mergeShape([], { allow_merge_commit: false, allow_squash_merge: true })).toEqual({ method: "squash" });
    expect(mergeShape([{ type: "pull_request", parameters: { allowed_merge_methods: ["squash"] } }], { allow_merge_commit: true, allow_squash_merge: true })).toEqual({ method: "squash" });
    expect(() => mergeShape([], { allow_merge_commit: false, allow_squash_merge: false, allow_rebase_merge: false })).toThrow("allow no merge method");
  });

  test("a direct merge binds GitHub to the named head, and a queued one posts only /trunk merge", async () => {
    const calls: string[][] = [];
    const gh = (rules: object[]) => async (call: string[]) => { calls.push(call); return call[1]?.includes("/rules/") ? JSON.stringify(rules) : call[1] === "repos/example/product" ? '{"allow_merge_commit":true}' : "{}"; };
    await ghMerger(gh([]))({ repository: "example/product", pr: 9, head }, open);
    expect(calls.at(-1)).toEqual(["api", "-X", "PUT", "repos/example/product/pulls/9/merge", "-f", "merge_method=merge", "-f", `sha=${head}`]);
    await ghMerger(gh([{ type: "update" }]))({ repository: "example/product", pr: 9, head }, open);
    expect(calls.at(-1)).toEqual(["api", "repos/example/product/issues/9/comments", "-f", "body=/trunk merge"]);
  });
});

describe("the merge hook lets hedge pr merge run only alone", () => {
  const bash = (command: string) => mergeIntent({ tool_name: "Bash", tool_input: { command }, cwd: "/work" }, command, [], { readText: () => undefined, checkoutRepo: () => undefined });
  const plain = `hedge pr merge ${ref} --head ${head}`;

  test("the plain command passes the hook, which leaves the checks to the command", () => {
    expect(bash(plain)).toEqual({ targets: [] });
    expect(bash(`  ${plain}\n`)).toEqual({ targets: [] });
  });

  test.each([
    ["an extra argument", `${plain} --admin`],
    ["a wildcard target", `hedge pr merge example/*#9 --head ${head}`],
    ["a quoted word", `hedge pr merge '${ref}' --head ${head}`],
    ["a variable", `hedge pr merge ${ref} --head $HEAD`],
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
  ])("%s fails closed", (_, command) => {
    expect(bash(command)).toEqual({ targets: [], refusal: aloneReason });
  });

  test("a Codex argv with a trailing flag fails closed", () => {
    const argv = ["hedge", "pr", "merge", ref, "--head", head, "--admin"];
    expect(mergeIntent({ tool_name: "exec_command", tool_input: { cmd: argv } }, argv.join(" "), [], { readText: () => undefined, checkoutRepo: () => undefined }).refusal).toBe(aloneReason);
  });
});
