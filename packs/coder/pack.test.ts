import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { check } from "../../src/reconciler/apply.ts";
import type { AvailableSource, KnownMachine, PackManifest, Plan, Profile } from "../../src/pack/types.ts";
import { tempDirs } from "../../src/testing/git.ts";
import { devbox, engineSource, mac, resolveEngine, skillSources } from "../../src/testing/packs.ts";
import { boxCommand } from "../hub/lib/box-command.ts";
import { Coder } from "./lib/coder.ts";
import { fakeMachine } from "../hub/lib/testing.ts";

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

  test("hedge doctor on the hub names the fix when Coder rejects the hub's Coder session", async () => {
    const home = temp.make("hub-session-");
    for (const dir of [".config/hedge", ".config/coderv2"]) mkdirSync(join(home, dir), { recursive: true });
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, role: "hub", os: "linux" }));
    writeFileSync(join(home, ".config/coderv2/session"), `${["Ab3dE6gH9k", "x".repeat(22)].join("-")}\n`);
    const rejecting = (async () => Response.json({ message: "API key expired." }, { status: 401 })) as unknown as typeof fetch;
    const { machine } = fakeMachine(home, { self: "my-hub", isHub: true });
    const coder = new Coder({ home, env: {}, coderUrl: "https://coder.example.com", template: "linux", fetch: rejecting });
    const run = async (command: string[]) => (command.join(" ").endsWith("hedge box session") ? boxCommand(["session"], { machine: () => { throw new Error("Boxes is off."); }, coder: () => coder, tokens: () => ({ here: machine, hub: "my-hub", coder }), print: machine.print, readStdin: async () => "", hooks: {} }) : 0);
    const report = await check(resolveEngine(sources, { settings: answers, packs: ["hub", "coder"], workflows: { "linked-hub": false } }, hub), { home, adapters: [], run });
    const finding = report.findings.find((item) => item.id === "check:coder-session");
    expect(report.ok).toBe(false);
    expect(finding?.say).toContain("coder login");
  });
});
