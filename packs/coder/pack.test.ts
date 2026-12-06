import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AvailableSource, FetchedSource, KnownMachine, LoadedPack, PackManifest, Plan, Profile } from "../../src/pack/types.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { devbox, engineSource, engineSteps, mac, resolveEngine, skillSources } from "../../src/testing/packs.ts";
import { main, type CliOptions } from "../../src/cli.ts";

const repoRoot = join(import.meta.dir, "../..");
const temp = tempDirs();
const suite = tempDirs();
afterEach(() => temp.cleanup());
afterAll(() => suite.cleanup());
let sources: AvailableSource[];
beforeAll(async () => {
  const engine = await engineSource();
  sources = [engine, ...skillSources(suite.make("skills-"), engine)];
});

const hub: KnownMachine = { schema: 1, role: "hub", os: "linux" };
const answers = { "hub.alias": "my-hub", "hub.coderUrl": "https://coder.example.com", "hub.boxTemplate": "linux" };
const workflow = (result: Plan, id: string) => result.workflows.find((item) => item.id === id);
const order = (result: Plan) => result.packs.filter((pack) => pack.available).map((pack) => pack.name);

function teamSource(fields: Partial<PackManifest> = {}): AvailableSource {
  const dir = temp.make("team-");
  return { ref: { name: "team", repo: "example/team-packs", ref: "main" }, dir, packs: [{ dir, manifest: { schema: 1, name: "posthog", summary: "A team pack that brings Coder.", ...fields } }] };
}

describe("the Coder pack", () => {
  test("brings Coder on its own, so a workflow that needs Coder turns on without a team pack", () => {
    expect(workflow(resolveEngine(sources, { packs: ["communication"] }, mac), "previews")).toMatchObject({ active: false, reason: "needs coder" });
    expect(workflow(resolveEngine(sources, { packs: ["communication", "coder"] }, mac), "previews")).toMatchObject({ active: true });
  });

  test("comes with a stored profile that lists the posthog team pack without it, and resolves before a team pack that requires it", () => {
    for (const team of [teamSource(), teamSource({ requires: ["coder"] })]) {
      const result = resolveEngine([...sources, team], { packs: ["communication", "posthog"] }, mac);
      expect(result.packs.filter((pack) => !pack.available)).toEqual([]);
      expect(order(result).toSorted()).toEqual(["base", "coder", "communication", "posthog"]);
      expect(workflow(result, "previews")).toMatchObject({ active: true });
    }
    const requiring = teamSource({ requires: ["coder"] });
    expect(order(resolveEngine([...sources, requiring], { packs: ["posthog"] }, mac))).toEqual(["base", "coder", "posthog"]);
    expect(order(resolveEngine([...sources, requiring], { packs: ["coder", "posthog"] }, mac))).toEqual(["base", "coder", "posthog"]);
  });

  test("stays off beside the posthog team pack that keeps it while that pack is off, stays on while its source does not answer, and stays on when the profile lists it", () => {
    const unreachable: FetchedSource = { ref: { name: "team", repo: "example/team-packs", ref: "main" }, error: "the team source did not answer" };
    const blocked = teamSource({ requires: ["coder", "slack"] });
    const grants = (result: Plan) => result.jobs.some((job) => job.id === "devbox-grants");
    const cases = [[unreachable, "not found; unreachable sources: team", true], [blocked, "requires slack", false]] as const;
    for (const [team, posthog, kept] of cases) {
      const carried = resolveEngine([...sources, team], { settings: answers, packs: ["hub", "posthog"] }, hub);
      expect(carried.packs.find((pack) => pack.name === "posthog")).toMatchObject({ available: false, reason: posthog });
      expect([order(carried).includes("coder"), grants(carried)]).toEqual([kept, kept]);
      const listed = resolveEngine([...sources, team], { settings: answers, packs: ["hub", "posthog", "coder"] }, hub);
      expect([order(listed).includes("coder"), grants(listed)]).toEqual([true, true]);
    }
    const helpers: FetchedSource = { ref: { name: "helpers", repo: "example/helper-packs", ref: "main" }, error: "the helper source did not answer" };
    const behind = resolveEngine([...sources, teamSource({ requires: ["coder", "team-helper"] }), helpers], { settings: answers, packs: ["hub", "posthog", "team-helper"] }, hub);
    expect(behind.packs.find((pack) => pack.name === "posthog")).toMatchObject({ available: false, reason: "requires team-helper" });
    expect([order(behind).includes("coder"), grants(behind)]).toEqual([true, true]);
    const alsoBlocked = resolveEngine([...sources, teamSource({ requires: ["coder", "team-helper", "slack"] }), helpers], { settings: answers, packs: ["hub", "posthog", "team-helper"] }, hub);
    expect([order(alsoBlocked).includes("coder"), grants(alsoBlocked)]).toEqual([false, false]);
    const [engine, ...rest] = sources;
    const withoutCoder = { ...engine!, packs: engine!.packs.filter((pack) => pack.manifest.name !== "coder") };
    const missing = resolveEngine([withoutCoder, ...rest, blocked], { settings: answers, packs: ["hub", "posthog"] }, hub);
    expect(missing.packs.find((pack) => pack.name === "posthog")).toMatchObject({ available: false, reason: "requires slack, coder" });
    const helper: LoadedPack = { dir: blocked.dir, manifest: { schema: 1, name: "helper", summary: "Another team pack.", requires: ["coder", "memory"] } };
    const beside = resolveEngine([...sources, { ...blocked, packs: [...blocked.packs, helper] }], { settings: answers, packs: ["hub", "posthog", "helper"] }, hub);
    expect(beside.packs.filter((pack) => !pack.available).map((pack) => [pack.name, pack.reason])).toEqual([["posthog", "requires slack"], ["helper", "requires coder, memory"]]);
  });

  test("plans the devbox token grants and the Coder session check on the hub as its own, with Boxes off too, and only beside the Hub pack", () => {
    const items = (fields: Partial<Profile>, machine: KnownMachine) => {
      const result = resolveEngine(sources, { settings: answers, packs: ["hub", "coder"], ...fields }, machine);
      return [
        ...result.jobs.filter((job) => job.workflow === "devbox-tokens").map((job) => `${job.pack} job ${job.id}: ${job.command.join(" ")} every ${job.schedule.every} at ${job.schedule.at}`),
        ...result.checks.filter((item) => item.workflow === "devbox-tokens").map((item) => `${item.pack} check ${item.id}: ${item.run.join(" ")}`),
      ];
    };
    const planned = ["coder job devbox-grants: hedge box grants every 1d at 02:47", "coder check coder-session: hedge box session"];
    expect(items({}, hub)).toEqual(planned);
    expect(items({ workflows: { boxes: true } }, hub)).toEqual(planned);
    expect(items({ workflows: { "devbox-tokens": false } }, hub)).toEqual([]);
    expect(items({}, devbox)).toEqual([]);
    expect(items({ packs: ["coder"] }, hub)).toEqual([]);
    expect(workflow(resolveEngine(sources, { packs: ["coder"] }, devbox), "devbox-tokens")).toMatchObject({ pack: "coder", active: false, reason: "needs hub" });
  });

  test("asks setup for the Coder address beside the Hub pack, and for the box template only while Boxes is on", () => {
    const asked = (fields: Partial<Profile>) => resolveEngine(sources, { packs: ["hub", "coder"], ...fields }, devbox).unanswered.map((setting) => setting.key);
    expect(asked({})).toEqual(["hub.alias", "hub.coderUrl"]);
    expect(asked({ workflows: { boxes: true } })).toEqual(["hub.alias", "hub.coderUrl", "hub.boxTemplate"]);
    expect(asked({ workflows: { boxes: true }, settings: answers })).toEqual([]);
  });

  test("asks nothing about Coder on a machine without the Hub pack, alone or under a team pack that requires it", () => {
    const team = teamSource({ requires: ["coder"], settingPrefixes: ["hub"], settings: [{ key: "hub.boxTemplate", question: "Which Coder template do new boxes start from?", type: "string", default: "team-linux" }] });
    for (const machine of [mac, devbox]) {
      for (const packs of [["coder"], ["posthog"], ["coder", "posthog"]]) {
        const result = resolveEngine([...sources, team], { packs }, machine);
        const keys = [...result.unanswered, ...result.ask].map((setting) => setting.key);
        expect([machine.role, packs, keys.filter((key) => key.startsWith("hub."))]).toEqual([machine.role, packs, []]);
      }
    }
  });

  test("takes the box template default of the posthog team pack, before and after it requires Coder, with Coder listed after it too, until the profile sets one", () => {
    const template = { key: "hub.boxTemplate", question: "Which Coder template do new boxes start from?", type: "string" as const, default: "team-linux" };
    const { "hub.boxTemplate": _, ...unset } = answers;
    for (const team of [teamSource({ settingPrefixes: ["hub"], settings: [template] }), teamSource({ requires: ["coder"], settingPrefixes: ["hub"], settings: [template] })]) {
      for (const packs of [["hub", "posthog"], ["hub", "posthog", "coder"]]) {
        const resolved = (settings: Record<string, string>) => resolveEngine([...sources, team], { packs, workflows: { boxes: true }, settings }, hub);
        expect([packs, resolved(unset).settings["hub.boxTemplate"], resolved(unset).unanswered]).toEqual([packs, "team-linux", []]);
        expect(resolved(answers).settings["hub.boxTemplate"]).toBe("linux");
      }
    }
  });

  test("leaves a listed MCP gateway after the packs listed before it, as before the Coder pack, so its own mail query default wins", () => {
    const query = { key: "mcp-gateway.mailQuery", question: "Which Gmail search?", type: "string" as const, default: "team-query" };
    const team = teamSource({ settingPrefixes: ["mcp-gateway"], settings: [query] });
    const resolved = resolveEngine([...sources, team], { settings: answers, packs: ["hub", "posthog", "mcp-gateway"], workflows: { "linked-hub": false, gmail: true, "mail-watch": true } }, hub);
    expect(order(resolved).filter((name) => ["hub", "posthog", "mcp-gateway"].includes(name))).toEqual(["hub", "posthog", "mcp-gateway"]);
    expect(resolved.settings["mcp-gateway.mailQuery"]).toBe("in:inbox -from:me -category:promotions -category:social -category:forums");
  });

  test("leaves a carried MCP gateway after every listed pack, as before the Coder pack, so its own mail query default wins", () => {
    const query = { key: "mcp-gateway.mailQuery", question: "Which Gmail search?", type: "string" as const, default: "team-query" };
    const team = teamSource({ settingPrefixes: ["mcp-gateway"], settings: [query] });
    const resolved = resolveEngine([...sources, team], { settings: answers, packs: ["hub", "posthog"], workflows: { "linked-hub": false, gmail: true, "mail-watch": true } }, hub);
    expect(order(resolved).filter((name) => ["hub", "posthog", "mcp-gateway"].includes(name))).toEqual(["hub", "posthog", "mcp-gateway"]);
    expect(resolved.settings["mcp-gateway.mailQuery"]).toBe("in:inbox -from:me -category:promotions -category:social -category:forums");
  });

  test("hedge doctor on the hub asks the profile's Coder about the hub's Coder session, and names the fix only while Coder rejects it", async () => {
    const home = temp.make("hub-session-");
    const profile = temp.make("profile-");
    const asked: string[] = [];
    let accepted = false;
    const valid = { expires_at: new Date(Date.now() + 90 * 86_400_000).toISOString(), lifetime_seconds: 90 * 86_400 };
    const session = ["Ab3dE6gH9k", "x".repeat(22)].join("-");
    const answer = (request: Request) => {
      asked.push(`${request.method} ${new URL(request.url).pathname}`);
      const genuine = request.method === "GET" && new URL(request.url).pathname === "/api/v2/users/me/keys/Ab3dE6gH9k" && request.headers.get("Coder-Session-Token") === session;
      return accepted && genuine ? Response.json(valid) : Response.json({ message: "API key expired." }, { status: 401 });
    };
    using coder = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: answer });
    writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "example/engine", ref: "main", channel: "track" }, sources: [], packs: ["hub", "coder"], plan: "codex", settings: { ...answers, "hub.coderUrl": coder.url.origin }, workflows: { "linked-hub": false }, hub: "my-hub" }));
    for (const dir of [".config/hedge", ".config/coderv2"]) mkdirSync(join(home, dir), { recursive: true });
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "hub", os: "linux", name: "my-hub", profileDir: profile }));
    writeFileSync(join(home, ".config/coderv2/session"), `${session}\n`);
    const env = { ...Object.fromEntries(Object.entries(Bun.env).filter(([key]) => !/^(CODER|HEDGE|FLEET)_/.test(key))), HEDGE_PROFILE_DIR: profile };
    const become = async (command: string[], childEnv: Record<string, string | undefined>) => Bun.spawn(command, { env: Object.fromEntries(Object.entries(childEnv).filter(([key]) => !key.startsWith("CODER_") && key !== "FLEET_PROFILE_DIR")), stdout: "ignore", stderr: "ignore" }).exited;
    const lines: string[] = [];
    const options: CliOptions = { home, engineRoot: repoRoot, platform: "linux", env, print: (line) => lines.push(line), hostname: () => "my-hub", adapters: () => [], become, run: engineSteps(repoRoot, (args) => main(args, { ...options, print: () => {} })) };
    const finding = "Fix: The hub's Coder session expires soon, has expired, or Coder did not answer, so devbox tokens and boxes stop working when it runs out. Run hedge box session on the hub to see which. Most often the fix is coder login <your Coder address> on the hub.";
    expect(await main(["doctor"], options)).toBe(1);
    expect(asked).toEqual(["GET /api/v2/users/me/keys/Ab3dE6gH9k"]);
    expect(lines).toContain(finding);
    accepted = true;
    lines.length = 0;
    await main(["doctor"], options);
    expect(asked).toHaveLength(2);
    expect(lines).not.toContain(finding);
  });
});
