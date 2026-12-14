import { beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../../src/cli.ts";
import { loadPacks } from "../../src/pack/manifest.ts";
import { apply } from "../../src/reconciler/apply.ts";
import type { AiPlan, AvailableSource, KnownMachine, Plan, Profile } from "../../src/pack/types.ts";
import { resolve } from "../../src/reconciler/resolve.ts";
import { ownDevboxPacks } from "../../src/setup/defaults.ts";

const plans: AiPlan[] = ["claude", "codex", "both"];
const mac: KnownMachine = { schema: 1, role: "mac", os: "darwin" };
const devbox: KnownMachine = { schema: 1, role: "devbox", os: "linux" };
let engine: AvailableSource;

beforeAll(async () => {
  const dir = join(import.meta.dir, "../..");
  engine = { ref: { name: "engine", repo: "PostHog/hedge", ref: "main" }, dir, packs: await loadPacks(dir) };
});

function plan(ai: AiPlan, machine = mac, settings: Profile["settings"] = {}, sources = [engine]): Plan {
  const profile: Profile = { schema: 1, dir: "/profile", engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources: [], packs: sources.slice(1).flatMap((source) => source.packs.map((pack) => pack.manifest.name)), plan: ai, settings, workflows: {} };
  return resolve(profile, machine, sources);
}

const isAgentCli = (id: string) => /^(claude|codex)-cli/.test(id);

function agents(result: Plan) {
  const file = result.files.find((item) => item.target === ".agents/AGENTS.md");
  if (!file || !("content" in file)) throw new Error("no AGENTS.md");
  return file.content;
}

describe("the Base pack", () => {
  test.each(plans)("gives a stable AGENTS.md for plan %s", (ai) => {
    expect(agents(plan(ai))).toMatchSnapshot();
    expect(agents(plan(ai, devbox))).toBe(agents(plan(ai)));
  });

  test("names only the models of the chosen plan", () => {
    expect(new Set(plan("claude").models.map((row) => row.provider))).toEqual(new Set(["claude"]));
    expect(new Set(plan("codex").models.map((row) => row.provider))).toEqual(new Set(["codex"]));
    expect(new Set(plan("both").models.map((row) => row.provider))).toEqual(new Set(["claude", "codex"]));
    for (const ai of plans) expect(plan(ai).models.map((row) => row.role)).toEqual(expect.arrayContaining(["lookup", "survey", "research", "implementation", "review"]));
  });

  test("casts every Codex review row on gpt-6.1-sol and keeps deep security review on gpt-6.2-astra", () => {
    for (const ai of ["codex", "both"] as const) {
      const codexRows = plan(ai).models.filter((row) => row.provider === "codex");
      expect(codexRows.filter((row) => row.role === "review").map((row) => row.model)).toEqual(["gpt-6.1-sol"]);
      expect(codexRows.filter((row) => row.role === "security").map((row) => row.model)).toEqual(["gpt-6.2-astra"]);
    }
  });

  test("asks nothing at setup and declares the settings the Base commands read", () => {
    for (const ai of plans) {
      const result = plan(ai, devbox);
      expect(result.unanswered).toEqual([]);
      expect(result.settings).toEqual({ "base.heavySlots": 2, "base.diskFloorGigabytes": 10, "base.startFloorGigabytes": 25, "identity.signer": "ssh", "context.path": "~/dev/context", "base.t3TimeZone": "" });
    }
  });

  test("signs with the Coder key in a Coder workspace and with an SSH key everywhere else", () => {
    const coder: KnownMachine = { schema: 1, role: "devbox", os: "linux", coder: true };
    expect(plan("both", coder).settings["identity.signer"]).toBe("coder");
    expect(plan("both", devbox).settings["identity.signer"]).toBe("ssh");
    expect(plan("both", mac).settings["identity.signer"]).toBe("ssh");
    expect(plan("both", coder, { "identity.signer": "1password" }).settings["identity.signer"]).toBe("1password");
  });

  test("lets a pack override the signer default", () => {
    const signer = { key: "identity.signer", question: "Which key signs?", type: "choice" as const, choices: [{ value: "1password", label: "1Password" }], default: "1password", ask: "never" as const };
    const team: AvailableSource = { ref: { name: "team", repo: "team/packs", ref: "main" }, dir: "/team", packs: [{ manifest: { schema: 1, name: "team", summary: "Team rules.", settings: [signer] }, dir: "/team/packs/team" }] };
    const result = plan("both", { schema: 1, role: "devbox", os: "linux", coder: true }, {}, [engine, team]);
    expect(result.settings["identity.signer"]).toBe("1password");
    expect(result.ask.filter((setting) => setting.key === "identity.signer")).toEqual([]);
  });

  test("keeps Base's signer when a pack's override sits in a workflow that is off", () => {
    const signer = { key: "identity.signer", question: "Which key signs?", type: "choice" as const, choices: [{ value: "1password", label: "1Password" }], default: "1password", ask: "never" as const };
    const workflows = [{ id: "team-signing", name: "Team signing", sentence: "Signs with 1Password.", default: false, settings: ["identity.signer"] }];
    const team: AvailableSource = { ref: { name: "team", repo: "team/packs", ref: "main" }, dir: "/team", packs: [{ manifest: { schema: 1, name: "team", summary: "Team rules.", settings: [signer], workflows }, dir: "/team/packs/team" }] };
    const coder: KnownMachine = { schema: 1, role: "devbox", os: "linux", coder: true };
    expect(plan("both", coder, {}, [engine, team]).settings["identity.signer"]).toBe("coder");
    expect(plan("both", coder, { "identity.signer": "ssh" }, [engine, team]).settings["identity.signer"]).toBe("ssh");
    const on = resolve({ schema: 1, dir: "/profile", engine: { repo: "PostHog/hedge", ref: "main", channel: "track" }, sources: [], packs: ["team"], plan: "both", settings: {}, workflows: { "team-signing": true } }, coder, [engine, team]);
    expect(on.settings["identity.signer"]).toBe("1password");
  });

  test("installs Codex hooks, Codex config, and the Codex CLI only when the plan has Codex", () => {
    const codex = (result: Plan) => result.config.filter((entry) => entry.provider === "codex").map((entry) => entry.key);
    expect(codex(plan("claude"))).toEqual([]);
    expect(codex(plan("codex"))).toEqual(["hooks.UserPromptSubmit", "hooks.PreToolUse", "hooks.PostToolUse", "hooks.SessionStart", "hooks.Stop", "model", "model_reasoning_effort"]);
    expect(plan("both", devbox).steps.map((step) => step.id).filter(isAgentCli)).toEqual(["claude-cli", "codex-cli"]);
    expect(plan("claude", devbox).steps.map((step) => step.id).filter(isAgentCli)).toEqual(["claude-cli"]);
    expect(plan("codex", devbox).steps.map((step) => step.id).filter(isAgentCli)).toEqual(["codex-cli"]);
  });

  test("installs the agent CLIs on a Mac too, Codex from its release package, so a clean Mac without Node or Homebrew can sign in", () => {
    expect(plan("both").steps.map((step) => step.id).filter(isAgentCli)).toEqual(["claude-cli", "codex-cli"]);
    expect(plan("claude").steps.map((step) => step.id).filter(isAgentCli)).toEqual(["claude-cli"]);
    expect(plan("codex").steps.map((step) => step.id).filter(isAgentCli)).toEqual(["codex-cli"]);
    expect(plan("both").steps.find((step) => step.id === "codex-cli")).toMatchObject({ run: ["hedge", "install-codex"] });
  });

  test.each(plans)("installs a pinned Node.js on Linux for plan %s, and a Node install that fails leaves the agent CLIs installed and passing their checks", async (ai) => {
    const devboxPlan = plan(ai, devbox);
    const installed = new Set<string>();
    const launched = (command: string[]) => JSON.stringify(command[0] === "hedge" ? ["/bin/sh", join(engine.dir, "hedge"), ...command.slice(1)] : command);
    const checks = new Map(devboxPlan.steps.flatMap((step) => (step.check ? [[launched(step.check), step.id] as const] : [])));
    const runs = new Map(devboxPlan.steps.map((step) => [launched(step.run), step.id] as const));
    const run = async (command: string[]) => {
      const checked = checks.get(JSON.stringify(command));
      if (checked) return installed.has(checked) ? 0 : 1;
      const step = runs.get(JSON.stringify(command));
      if (step === "node-runtime") return 1;
      if (step) installed.add(step);
      return 0;
    };
    const home = mkdtempSync(join(tmpdir(), "base-home-"));
    try {
      const report = await apply(devboxPlan, { home, run });
      const agentClis = devboxPlan.steps.map((step) => step.id).filter(isAgentCli);
      expect(agentClis.length).toBeGreaterThan(0);
      expect(agentClis.filter((id) => installed.has(id))).toEqual(agentClis);
      expect(report.findings.filter((finding) => finding.id.startsWith("step:")).map((finding) => finding.id)).toEqual(["step:node-runtime"]);
      expect(plan(ai).steps.map((step) => step.id)).not.toContain("node-runtime");
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("gives each plan one T3 default model from its own provider", () => {
    const model = (ai: AiPlan) => plan(ai).config.filter((entry) => entry.key === "defaultModelSelection").map((entry) => (entry.value as { instanceId: string }).instanceId);
    expect(model("claude")).toEqual(["claudeAgent"]);
    expect(model("codex")).toEqual(["codex"]);
    expect(model("both")).toEqual(["claudeAgent"]);
  });

  const plannedMatchers = {
    claude: "^(Bash|Read|Grep|Glob|Agent|Task|AskUserQuestion|Write|Edit|MultiEdit|NotebookEdit|mcp__.*)$",
    codex: "^(Bash|exec_command|shell|shell_command|local_shell|request_user_input|apply_patch|mcp__.*)$",
  };

  test.each(["claude", "codex"] as const)("plans every %s PreToolUse hook group with the matcher that names the shell, file-read, file-edit, agent, question, and MCP tools", (provider) => {
    const entry = plan("both").config.find((item) => item.provider === provider && item.key === "hooks.PreToolUse");
    const groups = entry?.value as Array<{ matcher?: string }>;
    expect(groups.length).toBeGreaterThan(0);
    expect(groups.map((group) => group.matcher)).toEqual(groups.map(() => plannedMatchers[provider]));
  });

  test("links hooks everywhere and the heavy slice only on a devbox", () => {
    const linked = (result: Plan) => result.files.filter((item) => item.target.startsWith(".config/")).map((item) => item.target);
    expect(linked(plan("both", devbox))).toContain(".config/systemd/user/hedge-heavy.slice");
    expect(linked(plan("both"))).not.toContain(".config/systemd/user/hedge-heavy.slice");
    expect(linked(plan("codex"))).not.toContain(".config/hedge/hooks/PreToolUse/name-a-model.ts");
    expect(linked(plan("claude"))).toEqual(expect.arrayContaining([".config/hedge/hooks/run.sh", ".config/hedge/hooks/PostToolUse/secret-guard.ts", ".config/hedge/hooks/PreToolUse/name-a-model.ts"]));
    for (const provider of ["claude", "codex"] as const) expect(linked(plan(provider))).toContain(".config/hedge/hooks/PreToolUse/ledger-guard.ts");
  });

  test("runs the update and prune jobs on every machine and keeps linked machines to devboxes", () => {
    for (const machine of [mac, devbox]) expect(plan("both", machine).jobs.map((job) => job.id)).toEqual(["hedge-update", "agent-update", "source-refresh", "worktree-prune", "usage-heartbeat"]);
    expect(plan("both").workflows.find((workflow) => workflow.id === "linked-machines")).toMatchObject({ active: false, reason: "needs devbox" });
    expect(plan("both", devbox).config.some((entry) => entry.key === "linkedEnvironmentsEnabled")).toBe(true);
  });

  test("links its add-hedge-machine, blast-radius, council, hedge, and learn-hedge skills for every agent on a Mac and on a devbox", () => {
    const roots = [".agents/skills/", ".claude/skills/", ".gemini/config/skills/"];
    const linked = (result: Plan) => result.files.filter((item) => roots.some((root) => item.target.startsWith(root)));
    const expected = roots.flatMap((root) => ["add-hedge-machine", "blast-radius", "council", "hedge", "learn-hedge"].map((name) => ({ target: `${root}${name}`, source: join(engine.dir, `packs/base/skills/${name}`) })));
    for (const machine of [mac, devbox]) expect(linked(plan("both", machine)).sort((a, b) => a.target.localeCompare(b.target))).toEqual(expected.sort((a, b) => a.target.localeCompare(b.target)));
  });

  test("its add-hedge-machine skill leads with a plain SSH host, offers Coder only when the profile uses it, and names no team pack", () => {
    const skill = readFileSync(join(import.meta.dir, "skills/add-hedge-machine/SKILL.md"), "utf8").replace(/\s+/g, " ");
    const guide = readFileSync(join(import.meta.dir, "../../SETUP.md"), "utf8");
    const machine = skill.slice(skill.indexOf("- **The machine.**"), skill.indexOf("- **The hub**"));
    const coderSentences = skill.split(/(?<=\.) /).filter((sentence) => /`coder\.<workspace>`/.test(sentence));
    expect({
      readsPacks: skill.includes("1. **Read the state.** Run `hedge hub status` and `hedge packs`."),
      plainFirst: machine.indexOf("such as `my-vm`") >= 0 && machine.indexOf("such as `my-vm`") < machine.indexOf("coder."),
      coderOnlyWhenUsed: coderSentences.map((sentence) => sentence.startsWith("Only when the profile uses Coder")),
      teamPacks: ownDevboxPacks.filter((pack) => new RegExp(`\\b${pack}\\b`, "i").test(skill)),
      sections: ["### Linux 1. Reach the machine", "## Hedge on a Linux machine", "**A plain Linux machine.**"].map((heading) => guide.includes(heading)),
    }).toEqual({ readsPacks: true, plainFirst: true, coderOnlyWhenUsed: [true], teamPacks: [], sections: [true, true, true] });
  });

  test("its add-hedge-machine skill shows the hub explainer and asks the hub question only while no hub is named, with commands that exist", async () => {
    const skill = readFileSync(join(import.meta.dir, "skills/add-hedge-machine/SKILL.md"), "utf8").replace(/\s+/g, " ");
    const step = skill.slice(skill.indexOf("**Explain the hub and ask"), skill.indexOf("**Check.**"));
    let usage = "";
    await main(["help"], { home: "/nonexistent", engineRoot: engine.dir, platform: "linux", print: (line) => (usage += `${line}\n`) });
    const shown = [...step.matchAll(/`(hedge (?:explain|hub) [^`]+)`/g)].map((match) => match[1]!);
    expect({
      onlyWithoutHub: step.includes("only when the add prints a line that starts with `· No hub is named yet`") && step.includes("When the add does not print that line, skip this step: show no explainer and ask no hub question.") && skill.includes("**The hub.** Never ask it during an add"),
      cardThenText: ["`hedge explain hub --card`", "`html_preview`", "`html_render`", "run `hedge explain hub` and send its text"].map((part) => step.indexOf(part)).every((at, index, all) => at >= 0 && (index === 0 || at > all[index - 1]!)),
      knownCommands: shown.filter((command) => !usage.includes(`  ${command.split(" ").slice(0, 3).join(" ")} `)),
      yesFirst: step.indexOf('"Yes (Recommended)') >= 0 && step.indexOf('"Yes (Recommended)') < step.indexOf('"Not now"'),
      notNowPlacesNothing: step.includes("**Not now.** Place nothing.") && step.indexOf("**Not now.**") < step.indexOf("**Yes.**"),
      yesPlacesFromHere: step.includes("**Yes.** Run `hedge hub place <ssh host>` here.") && !step.includes("ssh <ssh host>"),
    }).toEqual({ onlyWithoutHub: true, cardThenText: true, knownCommands: [], yesFirst: true, notNowPlacesNothing: true, yesPlacesFromHere: true });
  });

  test("its hedge skill runs only hedge commands that exist, sends learning to learn-hedge and machines to add-hedge-machine, and links only lessons the engine has", async () => {
    const skill = readFileSync(join(import.meta.dir, "skills/hedge/SKILL.md"), "utf8");
    let usage = "";
    await main(["help"], { home: "/nonexistent", engineRoot: engine.dir, platform: "linux", print: (line) => (usage += `${line}\n`) });
    const known = new Set(["help", ...[...usage.matchAll(/^ {2}hedge ([a-z][a-z-]*)/gm)].map((match) => match[1]!)]);
    const spans = [...skill.replace(/^ *```[\s\S]*?^ *```$/gm, "").matchAll(/`([^`\n]+)`/g)].map((match) => match[1]!);
    const commands = spans.flatMap((span) => [...span.matchAll(/(?:^|[^/\w-])hedge ([a-z][a-z-]*)/g)].map((match) => match[1]!));
    const shipped = (engine.packs.find((pack) => pack.manifest.name === "base")!.manifest.skills ?? []).map((path) => path.split("/").at(-1)!);
    const rows = [...skill.matchAll(/^\| (.+?) \| (.+) \|$/gm)].map((match) => ({ asks: match[1]!, skill: match[2]!.match(/`packs\/base\/skills\/([a-z-]+)\/SKILL\.md`/)?.[1] }));
    const routeOf = (ask: string) => rows.find((row) => row.asks.includes(ask))?.skill;
    const lessons = [...skill.matchAll(/https:\/\/posthog\.github\.io\/hedge\/learn\/([a-z-]+)\//g)].map((match) => match[1]!);
    expect({
      unknownCommands: commands.length > 0 && commands.filter((command) => !known.has(command)),
      routes: { lesson: routeOf("a lesson"), word: routeOf("what a Hedge word means"), machine: routeOf("add a machine"), hub: routeOf("place the hub") },
      notShipped: rows.flatMap((row) => (row.skill && !shipped.includes(row.skill) ? [row.skill] : [])),
      lessons: [...new Set(lessons)].toSorted(),
      lessonsExist: lessons.every((id) => existsSync(join(engine.dir, "lessons", `${id}.md`))),
    }).toEqual({ unknownCommands: [], routes: { lesson: "learn-hedge", word: "learn-hedge", machine: "add-hedge-machine", hub: "add-hedge-machine" }, notShipped: [], lessons: ["build-your-first-feature", "ship-it", "what-hedge-is"], lessonsExist: true });
  });

  test("names no person, host, or private path in anything it writes", () => {
    for (const ai of plans) {
      const text = JSON.stringify(plan(ai, devbox)) + agents(plan(ai));
      expect(text).not.toMatch(/[\w.+-]+@[\w-]+\.[\w.]+/);
      expect(text).not.toMatch(/\/dev\/fleet\b|\.ts\.net|\bU0[A-Z0-9]{8,}\b/);
    }
  });
});
