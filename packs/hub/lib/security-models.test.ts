import { afterEach, expect, test } from "bun:test";
import { startT3Stub, type T3Stub } from "../../../src/integrations/t3/testing.ts";
import type { ShellSnapshot } from "../../../src/integrations/t3/threads.ts";
import { securityModelsCommand } from "./security-models.ts";

type Instance = { driver: string; [field: string]: unknown };
const stubs: T3Stub[] = [];
afterEach(async () => { await Promise.all(stubs.splice(0).map((stub) => stub.stop())); });

async function t3With(providerInstances: Record<string, Instance>) {
  const settings = { providerInstances: structuredClone(providerInstances), theme: "dark" };
  const rpc = (tag: string, payload: unknown) => {
    if (tag === "server.getConfig") return { settings: structuredClone(settings) };
    if (tag !== "server.updateSettings") return undefined;
    const { patch, providerInstanceMutation: mutation } = payload as { patch: object; providerInstanceMutation?: { operation: string; instanceId: string; instance: Instance } };
    if (Object.keys(patch).length || mutation?.operation !== "upsert" || typeof mutation.instance?.driver !== "string") return undefined;
    settings.providerInstances[mutation.instanceId] = mutation.instance;
    return { settings: structuredClone(settings) };
  };
  const stub = await startT3Stub({ shell: { projects: [], threads: [] } as ShellSnapshot, rpc });
  stubs.push(stub);
  const lines: string[] = [];
  const run = (mode: string) => securityModelsCommand([mode], { print: (line) => lines.push(line), session: { home: stub.home } });
  return { settings, run, lines };
}

test("T3's Claude gains the security/ models next to its own custom models, and keeps its binary and the other instances", async () => {
  const t3 = await t3With({
    claudeAgent: { driver: "claudeAgent", displayName: "Claude", config: { binaryPath: "/home/me/.config/hedge/recovery/claude", customModels: ["claude-test-1"] } },
    codex: { driver: "codex", config: { binaryPath: "codex" } },
  });
  expect(await t3.run("check")).toBe(1);
  expect(t3.lines).toEqual(["T3's Claude does not offer security/claude-opus-5-5, security/claude-fable-5-2, security/claude-mythos-5-2. Run hedge apply."]);
  expect(await t3.run("bind")).toBe(0);
  expect(t3.settings.providerInstances.claudeAgent).toEqual({
    driver: "claudeAgent", displayName: "Claude",
    config: { binaryPath: "/home/me/.config/hedge/recovery/claude", customModels: ["claude-test-1", "security/claude-opus-5-5", "security/claude-fable-5-2", "security/claude-mythos-5-2"] },
  });
  expect(t3.settings.providerInstances.codex).toEqual({ driver: "codex", config: { binaryPath: "codex" } });
  expect(await t3.run("check")).toBe(0);
  expect(await t3.run("bind")).toBe(0);
  expect(t3.settings.providerInstances.claudeAgent.config).toMatchObject({ customModels: ["claude-test-1", "security/claude-opus-5-5", "security/claude-fable-5-2", "security/claude-mythos-5-2"] });
});

test("a T3 that lists no Claude instance gets T3's default Claude with the security/ models", async () => {
  const t3 = await t3With({});
  expect(await t3.run("bind")).toBe(0);
  expect(t3.settings.providerInstances.claudeAgent).toEqual({ driver: "claudeAgent", config: { customModels: ["security/claude-opus-5-5", "security/claude-fable-5-2", "security/claude-mythos-5-2"] } });
});

test("an unknown mode prints the usage", async () => {
  const t3 = await t3With({});
  expect(await t3.run("add")).toBe(2);
  expect(t3.lines).toEqual(["Usage: hedge security-models bind|check"]);
});
