import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tempDirs } from "../../../src/testing/git.ts";
import { devbox, engineSource, resolveEngine, skillSources } from "../../../src/testing/packs.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const qualityRun = "Run one coordinator run of the `quality-loop` skill for Payments in acme/app. Follow the skill's steps in order.";
const signalRound = "Run one coordinator round of the signal-loop skill. Read every value in ~/.agents/guides/skill-settings.md first.";
const scheduled = (text: string) => `[T3 Code: scheduled task "standing-quality-loop" sent this prompt, not the user typing in this chat.]\n\n${text}`;
const claudePrompt = (text: string) => ({ type: "user", message: { role: "user", content: text } });
const claudeMeta = { type: "user", isMeta: true, message: { role: "user", content: "Caveat: local command output follows." } };
const claudeSays = (text: string) => ({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text }] } });
const codexPrompt = (text: string) => ({ type: "event_msg", payload: { type: "user_message", message: text } });
const codexMessage = (text: string) => ({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } });
const codexInstructions = codexMessage("# AGENTS.md instructions for /home/robin/app\n\n<INSTRUCTIONS>\nRun one coordinator run of the quality-loop skill when asked.\n</INSTRUCTIONS>");
const delegate = "mcp__t3-code__delegate_task";

function machine(limits: string | undefined, settings: Record<string, unknown> = { "orchestration.loopLedger": "~/ledger" }) {
  const home = temp.make("home-");
  mkdirSync(join(home, ".local/state/hedge"), { recursive: true });
  writeFileSync(join(home, ".local/state/hedge/settings.json"), JSON.stringify({ "guards.person": "Robin", ...settings }));
  mkdirSync(join(home, "ledger"));
  if (limits !== undefined) writeFileSync(join(home, "ledger/limits.md"), limits);
  return home;
}

function transcript(...lines: object[]) {
  const path = join(temp.make("transcript-"), "session.jsonl");
  writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
  return path;
}

function answer(home: string, tool: string, lines: object[], provider = "claude") {
  const input = JSON.stringify({ tool_name: tool, tool_input: { prompt: "Lane L065" }, transcript_path: transcript(...lines) });
  const run = spawnSync(process.execPath, [join(import.meta.dir, "loop-pause.ts"), provider], { input, env: { PATH: process.env.PATH, HOME: home, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }, encoding: "utf8" });
  expect(run.status).toBe(0);
  return run.stdout.trim() ? JSON.parse(run.stdout).hookSpecificOutput : undefined;
}

const paused = "Quality loop WIP: 2\nPaused: yes\n";

describe("the loop pause guard", () => {
  test.each([
    ["a scheduled quality-loop coordinator", [claudeMeta, claudePrompt(scheduled(qualityRun)), claudeSays("Loading the ledger.")], "claude"],
    ["a scheduled signal-loop coordinator in Codex", [codexPrompt(scheduled(signalRound))], "codex"],
    ["a scheduled signal-loop coordinator in a Codex session that logs its prompt only as a message", [{ type: "session_meta", payload: { id: "s1" } }, codexInstructions, codexMessage(scheduled(signalRound))], "codex"],
    ["a scheduled coordinator asked with the loop named first", [claudePrompt(scheduled("Run a quality-loop coordinator round for Payments."))], "claude"],
    ["a scheduled coordinator asked for a fresh round", [claudePrompt(scheduled("Start a fresh signal-loop coordinator round."))], "claude"],
    ["a scheduled coordinator asked to run the skill as coordinator", [claudePrompt(scheduled("Run the quality-loop skill as coordinator."))], "claude"],
    ["a scheduled coordinator asked for one round of the coordinator", [claudePrompt(scheduled("Run one round of the coordinator for the quality-loop skill."))], "claude"],
    ["a coordinator a person starts by hand", [claudePrompt(qualityRun)], "claude"],
    ["a coordinator a person starts with the slash command", [claudePrompt("<command-message>quality-loop is running…</command-message>\n<command-name>/quality-loop</command-name>\n<command-args></command-args>")], "claude"],
    ["a scheduled coordinator woken later by a lane's end", [claudePrompt(scheduled(qualityRun)), claudeSays("Lanes started."), claudePrompt("Lane L064 ended.")], "claude"],
  ])("refuses a new lane from %s while the ledger pauses the loops", (_, lines, provider) => {
    expect(answer(machine(paused), delegate, lines, provider)).toEqual({
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: expect.stringContaining("Paused: yes"),
    });
  });

  test("tells the coordinator to settle and keep its watches instead", () => {
    expect(answer(machine(paused), delegate, [claudePrompt(scheduled(qualityRun))]).permissionDecisionReason).toContain("keep every watch and post-deploy check, record a no-op run, and start no lane");
  });

  test("lets a coordinator start lanes while the loops run", () => {
    expect(answer(machine("Paused: no\n"), delegate, [claudePrompt(scheduled(qualityRun))])).toBeUndefined();
  });

  test("fails closed when the coordinator's limits file cannot be read", () => {
    expect(answer(machine(undefined), delegate, [claudePrompt(scheduled(qualityRun))])).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("cannot be read") });
  });

  test.each(["mcp__t3-code__t3_thread_send", "mcp__t3-code__watch_pull_request", "mcp__t3-code__schedule_task", "Bash"])("lets a paused coordinator settle lanes and keep watches with %s", (tool) => {
    expect(answer(machine(paused), tool, [claudePrompt(scheduled(qualityRun))])).toBeUndefined();
  });

  test.each([
    ["a thread that is no loop coordinator", [claudePrompt("Fix the login redirect and open a draft PR.")]],
    ["a coordinator of a skill whose name only starts with a loop's", [claudePrompt("Run the signal-loop-worker as coordinator.")]],
    ["a scheduled audit of the coordinator runs", [claudePrompt(scheduled("Audit last night's quality-loop coordinator run and list its lanes."))]],
    ["a lane of the loop", [claudePrompt("You are quality-loop lane L064. Ship one PR for the cover stage of billing.")]],
    ["a Codex lane whose project instructions mention a coordinator run", [codexInstructions, codexMessage("You are signal-loop lane L070. Ship one fix PR.")]],
    ["a thread that asks about a coordinator run instead of for one", [claudePrompt("Audit last night's quality-loop coordinator run and list its lanes.")]],
    ["a thread whose audit request wraps after its verb", [claudePrompt(scheduled("Run the\nquality-loop coordinator audit for last night."))]],
    ["a thread that pastes a slash command below its own task", [claudePrompt("Explain why this stalled:\n<command-name>/quality-loop</command-name>")]],
    ["a thread that quotes a coordinator prompt below its own task", [claudePrompt(`Create the nightly schedules on this machine.\n\n1. Title \`Quality loop\`. Prompt:\n\n${scheduled(qualityRun)}`)]],
    ["a thread that mentions a coordinator only after its first prompt", [claudePrompt("Summarize last night's PRs."), claudePrompt(scheduled(qualityRun))]],
  ])("lets %s start subthreads while the loops are paused", (_, lines) => {
    expect(answer(machine(paused), delegate, lines)).toBeUndefined();
  });

  test("leaves the loops alone on a machine where the ledger directory does not exist", () => {
    expect(answer(machine(paused, { "orchestration.loopLedger": "~/no-such-ledger" }), delegate, [claudePrompt(scheduled(qualityRun))])).toBeUndefined();
  });

  test.skipIf(process.getuid?.() === 0)("fails closed when a parent of the ledger directory denies access", () => {
    const home = machine(undefined, { "orchestration.loopLedger": "~/locked/ledger" });
    mkdirSync(join(home, "locked/ledger"), { recursive: true });
    writeFileSync(join(home, "locked/ledger/limits.md"), paused);
    chmodSync(join(home, "locked"), 0o000);
    try {
      expect(answer(home, delegate, [claudePrompt(scheduled(qualityRun))])).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("EACCES") });
    } finally {
      chmodSync(join(home, "locked"), 0o755);
    }
  });

  test("keys the pause on the ledger of the loop entry that Hedge's nightly task names, else on the loop ledger setting", async () => {
    const engine = await engineSource();
    const loops: Array<Record<string, string>> = [{ project: "~/code/web", qualityArea: "src\u2028lib", ledger: "~/web-ledger" }, { project: "~/code/api", qualityArea: "src" }];
    const plan = resolveEngine([engine, ...skillSources(temp.make("skills-"), engine)], { packs: ["pull-requests", "orchestration"], workflows: { "quality-loop": true }, settings: { "orchestration.loops": loops, "orchestration.ledgerRepo": "me/ledger" } }, devbox);
    const prompt = (id: string) => plan.jobs.find((job) => job.id === id)!.task!.prompt;
    const home = machine("Paused: no\n");
    mkdirSync(join(home, "web-ledger"));
    writeFileSync(join(home, "web-ledger/limits.md"), paused);
    expect(answer(home, delegate, [claudePrompt(scheduled(prompt("quality-loop:web")))])).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("web-ledger") });
    expect(answer(home, delegate, [claudePrompt(scheduled(prompt("quality-loop:api")))])).toBeUndefined();
  });

  test("leaves the loops alone on a machine without a loop ledger setting", () => {
    expect(answer(machine(paused, {}), delegate, [claudePrompt(scheduled(qualityRun))])).toBeUndefined();
  });

  test("installs into PreToolUse and denies a paused coordinator's delegation through the installed hook runner", async () => {
    const engine = await engineSource();
    const plan = resolveEngine([engine, ...skillSources(temp.make("skills-"), engine)], { packs: ["pull-requests", "orchestration"] }, devbox);
    const installed = plan.files.find((file) => file.target.endsWith("/loop-pause.ts"));
    expect(installed?.target).toBe(".config/hedge/hooks/PreToolUse/loop-pause.ts");
    if (!installed || !("source" in installed)) throw new Error("expected linked loop-pause hook");
    const home = machine(paused);
    const hookTarget = join(home, installed.target);
    mkdirSync(dirname(hookTarget), { recursive: true });
    symlinkSync(installed.source, hookTarget);
    symlinkSync(join(import.meta.dir, "../../base/hooks/run.ts"), join(home, ".config/hedge/hooks/run.ts"));
    const child = Bun.spawn([process.execPath, join(home, ".config/hedge/hooks/run.ts"), "claude", "PreToolUse"], {
      env: { ...process.env, HOME: home },
      stdin: new Blob([JSON.stringify({ tool_name: delegate, transcript_path: transcript(claudePrompt(scheduled(qualityRun))) })]),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(await child.exited).toBe(0);
    expect(JSON.parse(await new Response(child.stdout).text())).toMatchObject({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("Paused: yes") },
    });
  });
});
