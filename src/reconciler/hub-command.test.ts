import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isolateGit, spawnGit, tempDirs } from "../testing/git.ts";
import { linkedHedges } from "../testing/linked.ts";

isolateGit();
const temp = tempDirs();
const servers: Array<{ stop(force?: boolean): void }> = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  temp.cleanup();
});

function healthServer() {
  const state = { status: 503 };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => new Response(null, { status: new URL(request.url).pathname === "/health" ? state.status : 404 }) });
  servers.push(server);
  return { port: server.port!, state };
}

async function committed(profile: string) {
  await spawnGit(profile, "init", "-q");
  await spawnGit(profile, "add", "-A");
  await spawnGit(profile, "commit", "-qm", "profile");
  return spawnGit(profile, "rev-parse", "--short", "HEAD");
}

test("a command placed on the hub runs on the hub when a node types it", async () => {
  const { hub, node } = linkedHedges(temp);
  await hub("apply");
  expect(await node("issued-admin", "here")).toEqual({ code: 0, output: 'yes ["here"]' });
});

test("a hub command from a node keeps each argument whole", async () => {
  const { hub, node } = linkedHedges(temp);
  await hub("apply");
  const tricky = ["two words", "$(touch pwned); echo 'x' | cat", "=printf"];
  expect(await node("issued-admin", ...tricky)).toEqual({ code: 0, output: `yes ${JSON.stringify(tricky)}` });
});

test("a hub command from a node gives back the hub's exit code", async () => {
  const { hub, node } = linkedHedges(temp);
  await hub("apply");
  expect(await node("issued-admin", "fail")).toEqual({ code: 3, output: 'yes ["fail"]' });
});

test("a command of a workflow that is off is refused on the hub, and from a node through the hub, until the workflow is on", async () => {
  const { hub, node, profile } = linkedHedges(temp);
  const refusal = "hedge: hedge issued-extra-admin belongs to the issued-extra workflow, which is off. Turn it on with hedge packs --workflows issued-extra=on.";
  expect(await hub("issued-extra-admin", "here")).toEqual({ code: 1, output: refusal });
  expect(await node("issued-extra-admin", "here")).toEqual({ code: 1, output: refusal });

  const file = join(profile, "hedge.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), workflows: { "issued-extra": true } }));
  expect(await hub("issued-extra-admin", "here")).toEqual({ code: 0, output: 'extra ["here"]' });
  expect(await node("issued-extra-admin", "here")).toEqual({ code: 0, output: 'extra ["here"]' });
});

test("a Mac runs a hub command on the hub when the command's workflow is on there, though the Mac itself lacks what the workflow needs", async () => {
  const { mac, profile } = linkedHedges(temp);
  const file = join(profile, "hedge.json");
  const { devboxes: _, ...saved } = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...saved, workflows: { "issued-extra": true } }));
  expect(await mac()("issued-extra-admin", "here")).toEqual({ code: 0, output: 'extra ["here"]' });
});

test("a command of a workflow that is chosen but cannot run on this machine names why", async () => {
  const { other, profile } = linkedHedges(temp);
  const file = join(profile, "hedge.json");
  const { hub: _, devboxes: __, ...saved } = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...saved, workflows: { "issued-extra": true } }));
  const solo = other({ schema: 1, role: "mac", name: "laptop-4" });
  expect(await solo("issued-extra-admin", "here")).toEqual({ code: 1, output: "hedge: hedge issued-extra-admin belongs to the issued-extra workflow, which is off on this machine: it needs devbox." });
});

test("a node runs a hub command's argument check before ssh, so refused words never reach a command line", async () => {
  const { node, hosts } = linkedHedges(temp);
  hosts["hub-1"] = "down";
  expect(await node("issued-admin", "typed-secret")).toEqual({ code: 2, output: "hedge issued-admin: that belongs on standard input." });
  expect((await node("issued-admin", "here")).output).toContain("ssh: connect to host hub-1 port 22: Connection refused");
});

test("a node fixes a hub command's words before ssh, and prints the command's note only when the hub call fails without an answer", async () => {
  const { hub, node, hosts } = linkedHedges(temp);
  await hub("apply");
  expect(await node("issued-admin", "keyed")).toEqual({ code: 0, output: 'yes ["keyed","--key","k1"]' });
  expect(await node("issued-admin", "keyed", "fail")).toEqual({ code: 3, output: 'yes ["keyed","fail","--key","k1"]\nhedge issued-admin: exit 3; retry with --key k1' });
  expect(await node("issued-admin", "keyed", "refused")).toEqual({ code: 1, output: "Hedge did not admit it." });
  expect(await node("issued-admin", "plain", "fail")).toEqual({ code: 3, output: 'yes ["plain","fail"]' });
  hosts["hub-1"] = "down";
  expect(await node("issued-admin", "keyed")).toEqual({ code: 1, output: "ssh: connect to host hub-1 port 22: Connection refused\nhedge issued-admin: ssh to the hub hub-1 exited 255. Either ssh could not reach the hub, or the command failed there with 255.\nhedge issued-admin: exit 255; retry with --key k1" });
});

test("the hub runs its own hub command", async () => {
  const { hub } = linkedHedges(temp);
  await hub("apply");
  expect(await hub("issued-admin", "here")).toEqual({ code: 0, output: 'yes ["here"]' });
});

test("a machine that the profile does not name cannot run a hub command, and says where it runs", async () => {
  const { other } = linkedHedges(temp);
  const box = other({ schema: 1, role: "devbox", coder: true, name: "box-lane" });
  expect(await box("issued-admin")).toEqual({ code: 1, output: "hedge: hedge issued-admin runs on the hub, hub-1. Run it there." });
});

test("while the hub does not answer, a hub command says so and exits 1, so a caller can fall back", async () => {
  const { node, hosts } = linkedHedges(temp);
  hosts["hub-1"] = "down";
  expect(await node("issued-admin")).toEqual({ code: 1, output: "ssh: connect to host hub-1 port 22: Connection refused\nhedge issued-admin: ssh to the hub hub-1 exited 255. Either ssh could not reach the hub, or the command failed there with 255." });
});

test("a Mac on a profile with a hub runs a hub command on the hub", async () => {
  const { hub, mac } = linkedHedges(temp);
  await hub("apply");
  expect(await mac()("issued-admin", "here")).toEqual({ code: 0, output: 'yes ["here"]' });
});

test("doctor names the profile commit", async () => {
  const { node, profile } = linkedHedges(temp);
  const commit = await committed(profile);
  expect((await node("doctor")).output).toContain(`Note: Your profile is at commit ${commit}. Every node of it should show the same commit.`);
});

test("doctor ignores commits outside the profile's own files and moves when a profile file changes", async () => {
  const { node, profile } = linkedHedges(temp);
  const profileCommit = await committed(profile);
  mkdirSync(join(profile, "memory"), { recursive: true });
  writeFileSync(join(profile, "memory/note.md"), "remember this\n");
  await spawnGit(profile, "add", "memory/note.md");
  await spawnGit(profile, "commit", "-qm", "memory: node-1");
  expect((await node("doctor")).output).toContain(`Note: Your profile is at commit ${profileCommit}. Every node of it should show the same commit.`);

  mkdirSync(join(profile, "packs/mine"), { recursive: true });
  writeFileSync(join(profile, "packs/mine/pack.json"), "{}\n");
  await spawnGit(profile, "add", "packs/mine/pack.json");
  await spawnGit(profile, "commit", "-qm", "add personal pack");
  const nextCommit = await spawnGit(profile, "rev-parse", "--short", "HEAD");
  expect(nextCommit).not.toBe(profileCommit);
  expect((await node("doctor")).output).toContain(`Note: Your profile is at commit ${nextCommit}. Every node of it should show the same commit.`);

  mkdirSync(join(profile, "skills/custom"), { recursive: true });
  writeFileSync(join(profile, "skills/custom/SKILL.md"), "---\nname: custom\n---\n");
  const saved = JSON.parse(readFileSync(join(profile, "hedge.json"), "utf8"));
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ ...saved, overrides: { skills: ["skills/custom"] } }));
  await spawnGit(profile, "add", "hedge.json", "skills/custom/SKILL.md");
  await spawnGit(profile, "commit", "-qm", "add profile skill");
  writeFileSync(join(profile, "skills/custom/SKILL.md"), "---\nname: custom\n---\nupdated\n");
  await spawnGit(profile, "add", "skills/custom/SKILL.md");
  await spawnGit(profile, "commit", "-qm", "update profile skill");
  const skillCommit = await spawnGit(profile, "rev-parse", "--short", "HEAD");
  expect((await node("doctor")).output).toContain(`Note: Your profile is at commit ${skillCommit}. Every node of it should show the same commit.`);
});

test("on a node, doctor names a served service that does not answer at loopback and fails", async () => {
  const { port } = healthServer();
  const { hub, node } = linkedHedges(temp, port);
  await hub("apply");
  await node("apply");
  const doctor = await node("doctor");
  expect(doctor.code).toBe(1);
  expect(doctor.output).toContain(`To do: issued/issued-api does not answer at http://127.0.0.1:${port}/health. Check this machine's forward to the hub hub-1, and the service on the hub.`);
});

test("on a node, doctor passes when each served service answers at loopback", async () => {
  const { port, state } = healthServer();
  state.status = 200;
  const { hub, node, profile } = linkedHedges(temp, port);
  await hub("apply");
  await node("apply");
  const commit = await committed(profile);
  expect(await node("doctor")).toEqual({ code: 0, output: `Note: Your profile is at commit ${commit}. Every node of it should show the same commit.\nEverything matches your profile.` });
});

test("on the hub, doctor names a served service that does not answer", async () => {
  const { port } = healthServer();
  const { hub } = linkedHedges(temp, port);
  await hub("apply");
  expect((await hub("doctor")).output).toContain(`To do: issued/issued-api does not answer at http://127.0.0.1:${port}/health. Check the service on this machine.`);
});

test("on the hub, doctor names only the install check of a service that is not installed yet", async () => {
  const { port } = healthServer();
  const { hub } = linkedHedges(temp, port);
  const doctor = await hub("doctor");
  expect(doctor.output).toContain("The issued service is not installed.");
  expect(doctor.output).not.toContain("does not answer");
});

test("a solo machine's doctor tests no served service, because it has no node to drift from", async () => {
  const { port } = healthServer();
  const { other, profile } = linkedHedges(temp, port);
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ schema: 1, engine: { repo: "example/engine", ref: "main", channel: "track" }, sources: [], packs: ["issued"], plan: "claude", settings: {}, workflows: {} }));
  const solo = other({ schema: 1, role: "linux", name: "solo-1" });
  await solo("apply");
  expect((await solo("doctor")).output).not.toContain("does not answer");
});
