import { afterEach, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync, writeSync, closeSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { gitEnv } from "../../../src/testing/git.ts";
import { spawnAsync } from "../../../src/testing/spawn.ts";
import { cleanFixtures, fixture } from "./proof-testing.ts";
import { decisionCommand } from "./decision-cli.ts";
import { hubLedger, ledgerPath, localLedger, type GateResult, type SshResult } from "./decision-ledger.ts";
import { gitLedger, LedgerUnavailable, run } from "./decision-store.ts";
import { migrateLedger } from "./decision-migrate.ts";

afterEach(cleanFixtures);

const remote = "git@github.com:example/profile.git";
const realGit = Bun.which("git")!;
const start = Date.parse("2026-12-11T10:00:00Z");
const gate = (pr: number, machine = "node"): GateResult => ({ type: "gate", repository: "example/product", pr, commit: String(pr % 10).repeat(40), passed: true, machine, at: "2026-12-11T09:00:00.000Z" });
const line = (event: GateResult) => JSON.stringify(event);

async function world() {
  const root = fixture("hedge-decision-store-");
  const [served, bin, profile] = ["github.com", "bin", "profile"].map((name) => join(root, name));
  const bare = join(served, "git/example/profile.git");
  for (const path of [bare, bin, profile]) mkdirSync(path, { recursive: true });
  const ssh = join(root, "ssh");
  writeFileSync(ssh, `#!/bin/sh\ncase "$1" in *@github.com) ;; *) exit 255;; esac\ncd "${served}/\${1%@*}" 2>/dev/null || { echo "ssh: connect to host github.com port 22: Connection refused" >&2; exit 255; }\nexec sh -c "git \${2#git-}"\n`, { mode: 0o755 });
  const visibility = join(root, "visibility");
  writeFileSync(visibility, "PRIVATE\n");
  writeFileSync(join(bin, "gh"), `#!/bin/sh\n[ "$1 $2 $3" = "repo view example/profile" ] || exit 1\ncat "${visibility}"\n`, { mode: 0o755 });
  const hook = join(root, "git-hook");
  writeFileSync(join(bin, "git"), `#!/bin/sh\nif [ -f "${hook}.sh" ] && [ "$3" = "$(cat "${hook}.on")" ]; then\n  mv "${hook}.sh" "${hook}.ran"\n  if [ -f "${hook}.instead" ]; then rm "${hook}.instead"; exec sh "${hook}.ran" "$@"; fi\n  "${realGit}" "$@"; code=$?\n  sh "${hook}.ran" "$@"\n  exit $code\nfi\nexec "${realGit}" "$@"\n`, { mode: 0o755 });
  const onGit = (subcommand: string, script: string, instead = false) => {
    writeFileSync(`${hook}.on`, subcommand);
    if (instead) writeFileSync(`${hook}.instead`, "");
    writeFileSync(`${hook}.sh`, script);
  };
  writeFileSync(join(profile, "hedge.json"), JSON.stringify({ hub: "hub" }));
  const env: Record<string, string | undefined> = {
    ...gitEnv, PATH: `${bin}:${process.env.PATH}`, GIT_SSH_COMMAND: ssh, GIT_SSH_VARIANT: "simple", GIT_ALLOW_PROTOCOL: "file:ssh",
    HEDGE_PROFILE_DIR: profile, HEDGE_SETTINGS: JSON.stringify({ "hub.alias": "hub" }),
  };
  const git = async (cwd: string, ...args: string[]) => {
    const result = await spawnAsync(["git", ...args], { cwd, env: env as Record<string, string> });
    if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  await git(root, "init", "-q", "--bare", bare);
  await git(profile, "init", "-q");
  await git(profile, "remote", "add", "origin", remote);
  const clock = { at: start, step: 0 };
  const notices: string[] = [];
  const machine = (name: string) => {
    const home = join(root, name);
    mkdirSync(join(home, ".config/hedge"), { recursive: true });
    writeFileSync(join(home, ".config/hedge/machine.json"), JSON.stringify({ schema: 1, name }));
    const ledger = gitLedger({ home, env, remote, machine: name, now: () => new Date((clock.at += clock.step)), sleep: async () => {}, notice: (text) => notices.push(`${name}: ${text}`) });
    return { name, home, ledger, pending: () => readFileSync(join(home, ".local/state/hedge/decisions/pending.jsonl"), "utf8") };
  };
  const hub = machine("hub");
  const migrate = async (on = hub, waiting: () => void = () => {}, migrateEnv: Record<string, string | undefined> = env) => {
    const printed: string[] = [];
    const code = await migrateLedger({ home: on.home, env: migrateEnv, machine: on.name, print: (text) => printed.push(text), now: () => new Date(clock.at), sleep: async () => waiting() });
    return { code, output: printed.join("\n") };
  };
  const branch = () => git(bare, "cat-file", "blob", "hedge-decisions:decisions.jsonl").then((text) => `${text}\n`, () => undefined);
  const unreachable = () => renameSync(served, `${served}.away`);
  const reachable = () => renameSync(`${served}.away`, served);
  return { root, bare, env, clock, notices, hub, machine, migrate, branch, git, visibility, unreachable, reachable, onGit };
}

const legacy = (home: string, text: string) => {
  mkdirSync(join(ledgerPath(home), ".."), { recursive: true });
  writeFileSync(ledgerPath(home), text);
};

test("before the hub migrates, reads fail closed and an append stays on this machine until the branch exists", async () => {
  const shared = await world();
  const node = shared.machine("node");
  legacy(shared.hub.home, `${line(gate(1, "hub"))}\n`);

  expect(await node.ledger.append(gate(2))).toEqual({ shared: false, why: expect.stringContaining("no hedge-decisions branch") });
  const refused = node.ledger.read();
  await expect(refused).rejects.toBeInstanceOf(LedgerUnavailable);
  await expect(refused).rejects.toThrow("run hedge decision migrate on the hub");

  expect((await shared.migrate()).code).toBe(0);
  expect(await node.ledger.sync()).toEqual({ shared: true });
  expect(await node.ledger.read()).toEqual([gate(1, "hub"), gate(2)]);
  expect(await shared.branch()).toBe(`${line(gate(1, "hub"))}\n${line(gate(2))}\n`);
  expect(node.pending()).toBe("");
});

test("migrate puts the hub's ledger on the branch byte for byte and fences the old path, so an old engine fails closed", async () => {
  const shared = await world();
  const old = `${line(gate(1, "hub"))}\n{"torn": \n${line(gate(2, "hub"))}\n`;
  legacy(shared.hub.home, old);

  const migrated = await shared.migrate();
  expect(migrated.code).toBe(0);
  expect(migrated.output).toContain("3 lines of the decision ledger are on the hedge-decisions branch of example/profile");
  expect(await shared.branch()).toBe(old);
  expect(readFileSync(`${ledgerPath(shared.hub.home)}.migrated`, "utf8")).toBe(old);
  expect(statSync(ledgerPath(shared.hub.home)).isDirectory()).toBe(true);

  await expect(localLedger(shared.hub.home).read()).rejects.toThrow();
  await expect(localLedger(shared.hub.home).append(gate(3, "hub"))).rejects.toThrow();
  const node = shared.machine("node");
  const overSsh = async (_host: string, command: string, stdin?: string): Promise<SshResult> => {
    const child = Bun.spawn(["bash", "-c", command], { env: { HOME: shared.hub.home, PATH: process.env.PATH }, stdin: stdin === undefined ? "ignore" : new Blob([stdin]), stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { code, stdout, stderr };
  };
  const oldNode = hubLedger(node.home, shared.env, overSsh);
  await expect(oldNode.read()).rejects.toThrow("hub hub unreachable over SSH");
  await expect(oldNode.append(gate(3))).rejects.toThrow("hub hub unreachable over SSH");
  expect(readFileSync(`${ledgerPath(shared.hub.home)}.migrated`, "utf8")).toBe(old);
});

test("migrate run again finds the branch verified and changes nothing", async () => {
  const shared = await world();
  legacy(shared.hub.home, `${line(gate(1, "hub"))}\n`);
  expect((await shared.migrate()).code).toBe(0);
  const first = await shared.git(shared.bare, "rev-parse", "hedge-decisions");

  const again = await shared.migrate();
  expect(again.code).toBe(0);
  expect(again.output).toContain("1 line of the decision ledger is on the hedge-decisions branch");
  expect(await shared.git(shared.bare, "rev-parse", "hedge-decisions")).toBe(first);
});

test("migrate carries the line of an old writer that was still appending while it waited", async () => {
  const shared = await world();
  legacy(shared.hub.home, `${line(gate(1, "hub"))}\n`);
  const writer = openSync(ledgerPath(shared.hub.home), "a");

  const migrated = await shared.migrate(shared.hub, () => writeSync(writer, `${line(gate(2, "hub"))}\n`));
  closeSync(writer);

  expect(migrated.code).toBe(0);
  expect(await shared.branch()).toBe(`${line(gate(1, "hub"))}\n${line(gate(2, "hub"))}\n`);
});

test("migrate run again after it stopped carries the file an old writer made at the old path", async () => {
  const shared = await world();
  legacy(shared.hub.home, "");
  writeFileSync(`${ledgerPath(shared.hub.home)}.migrated`, `${line(gate(1, "hub"))}\n`);
  writeFileSync(ledgerPath(shared.hub.home), `${line(gate(2, "hub"))}\n`);

  const migrated = await shared.migrate();

  expect(migrated.code).toBe(0);
  expect(await shared.branch()).toBe(`${line(gate(1, "hub"))}\n${line(gate(2, "hub"))}\n`);
  expect(statSync(ledgerPath(shared.hub.home)).isDirectory()).toBe(true);
});

test("migrate refuses a public profile repo before it moves or uploads anything", async () => {
  const shared = await world();
  const old = `${line(gate(1, "hub"))}\n`;
  legacy(shared.hub.home, old);
  writeFileSync(shared.visibility, "PUBLIC\n");

  await expect(shared.migrate()).rejects.toThrow("example/profile is not private");
  expect(readFileSync(ledgerPath(shared.hub.home), "utf8")).toBe(old);
  expect(await shared.branch()).toBeUndefined();
});

test("migrate refuses on a machine that is not the hub", async () => {
  const shared = await world();
  await expect(shared.migrate(shared.machine("node"))).rejects.toThrow("Run hedge decision migrate on the hub, hub");
  expect(await shared.branch()).toBeUndefined();
});

test("a decision one machine shares reaches another once that machine's copy is 30 seconds old", async () => {
  const shared = await world();
  legacy(shared.hub.home, "");
  await shared.migrate();
  const [one, two] = [shared.machine("one"), shared.machine("two")];

  expect(await one.ledger.append(gate(1, "one"))).toEqual({ shared: true });
  expect(await two.ledger.read()).toEqual([gate(1, "one")]);

  shared.clock.at += 10_000;
  await one.ledger.append(gate(2, "one"));
  expect(await two.ledger.read()).toEqual([gate(1, "one")]);
  shared.clock.at += 21_000;
  expect(await two.ledger.read()).toEqual([gate(1, "one"), gate(2, "one")]);
});

test("when another machine pushes first, the append fetches again and lands after it", async () => {
  const shared = await world();
  legacy(shared.hub.home, `${line(gate(1, "hub"))}\n`);
  await shared.migrate();
  const racer = join(shared.root, "racer.jsonl");
  writeFileSync(racer, `${line(gate(2, "two"))}\n`);
  writeFileSync(join(shared.bare, "hooks/pre-receive"), `#!/bin/sh
[ -e "$GIT_DIR/raced" ] && exit 0
touch "$GIT_DIR/raced"
unset GIT_QUARANTINE_PATH GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES
old=$(git rev-parse refs/heads/hedge-decisions)
blob=$({ git cat-file blob "$old:decisions.jsonl"; cat "${racer}"; } | git hash-object -w --stdin)
tree=$(printf '100644 blob %s\\tdecisions.jsonl\\n' "$blob" | git mktree)
git update-ref refs/heads/hedge-decisions "$(git commit-tree "$tree" -p "$old" -m race)" "$old"
`, { mode: 0o755 });
  const one = shared.machine("one");

  expect(await one.ledger.append(gate(3, "one"))).toEqual({ shared: true });

  expect(existsSync(join(shared.bare, "raced"))).toBe(true);
  expect(await shared.branch()).toBe([gate(1, "hub"), gate(2, "two"), gate(3, "one")].map((event) => `${line(event)}\n`).join(""));
  expect(await one.ledger.read()).toEqual([gate(1, "hub"), gate(2, "two"), gate(3, "one")]);
});

test("when GitHub cannot be reached, a read uses the last fetched copy with its pending lines, says how old it is, and fails closed after a day", async () => {
  const shared = await world();
  legacy(shared.hub.home, `${line(gate(1, "hub"))}\n`);
  await shared.migrate();
  const node = shared.machine("node");
  expect(await node.ledger.read()).toEqual([gate(1, "hub")]);

  shared.unreachable();
  shared.clock.at += 5 * 60_000;
  expect(await node.ledger.append(gate(2))).toEqual({ shared: false, why: expect.stringContaining("could not fetch") });
  expect(await node.ledger.read()).toEqual([gate(1, "hub"), gate(2)]);
  expect(shared.notices.at(-1)).toBe("node: Could not fetch the shared decision ledger, so this reads the copy fetched 5 minutes ago: could not fetch git@github.com:example/profile.git: ssh: connect to host github.com port 22: Connection refused.");

  shared.clock.at += 24 * 60 * 60_000;
  await expect(node.ledger.read()).rejects.toThrow("last fetched 24 hours ago");

  shared.reachable();
  expect(await node.ledger.read()).toEqual([gate(1, "hub"), gate(2)]);
  expect(await shared.branch()).toBe(`${line(gate(1, "hub"))}\n`);
  expect(await node.ledger.sync()).toEqual({ shared: true });
  expect(await shared.branch()).toBe(`${line(gate(1, "hub"))}\n${line(gate(2))}\n`);
});

test("a pending line that another push already shared leaves the queue without a second copy on the branch", async () => {
  const shared = await world();
  legacy(shared.hub.home, "");
  await shared.migrate();
  const [one, two] = [shared.machine("one"), shared.machine("two")];
  shared.unreachable();
  await one.ledger.append(gate(1, "one"));
  shared.reachable();
  await two.ledger.append(gate(1, "one"));

  expect(await one.ledger.read()).toEqual([gate(1, "one")]);
  expect(await one.ledger.sync()).toEqual({ shared: true });
  expect(await shared.branch()).toBe(`${line(gate(1, "one"))}\n`);
  expect(one.pending()).toBe("");
});

test("the store signs its commits when the machine signs commits", async () => {
  const shared = await world();
  const keys = join(shared.root, "keys");
  mkdirSync(keys);
  const made = await spawnAsync(["ssh-keygen", "-q", "-t", "ed25519", "-N", "", "-f", join(keys, "id")]);
  expect(made.exitCode).toBe(0);
  writeFileSync(join(keys, "allowed"), `test@example.com ${readFileSync(join(keys, "id.pub"), "utf8")}`);
  const config = join(shared.root, "gitconfig");
  writeFileSync(config, `[commit]\n\tgpgsign = true\n[gpg]\n\tformat = ssh\n[gpg "ssh"]\n\tallowedSignersFile = ${join(keys, "allowed")}\n[user]\n\tsigningkey = ${join(keys, "id.pub")}\n`);
  shared.env.GIT_CONFIG_GLOBAL = config;
  legacy(shared.hub.home, "");
  await shared.migrate();
  const node = shared.machine("node");

  await node.ledger.append(gate(1));

  expect((await spawnAsync(["git", "verify-commit", "hedge-decisions"], { cwd: shared.bare, env: shared.env as Record<string, string> })).exitCode).toBe(0);
  expect((await spawnAsync(["git", "verify-commit", "hedge-decisions~1"], { cwd: shared.bare, env: shared.env as Record<string, string> })).exitCode).toBe(0);
});

test("an append after a torn pending line keeps both lines apart", async () => {
  const shared = await world();
  legacy(shared.hub.home, "");
  await shared.migrate();
  const node = shared.machine("node");
  mkdirSync(join(node.home, ".local/state/hedge/decisions"), { recursive: true });
  appendFileSync(join(node.home, ".local/state/hedge/decisions/pending.jsonl"), '{"type":"ga');

  await node.ledger.append(gate(1));

  expect(await shared.branch()).toBe(`${line(gate(1))}\n`);
  expect(node.pending()).toBe("");
});

test("migrate refuses when the branch does not start with the lines of the hub's file", async () => {
  const shared = await world();
  legacy(shared.hub.home, `${line(gate(1, "hub"))}\n`);
  await shared.migrate();
  appendFileSync(`${ledgerPath(shared.hub.home)}.migrated`, `${line(gate(2, "hub"))}\n`);

  await expect(shared.migrate()).rejects.toThrow("The hedge-decisions branch of example/profile does not start with the lines of");
});

test("a sync builds on the commit it read, so a fetch that moves the branch meanwhile cannot drop another machine's line", async () => {
  const shared = await world();
  legacy(shared.hub.home, "");
  await shared.migrate();
  const [a, b] = [shared.machine("a"), shared.machine("b")];
  await a.ledger.append(gate(1, "a"));
  await b.ledger.append(gate(2, "b"));
  const before = await shared.git(shared.bare, "rev-parse", "hedge-decisions");
  await b.ledger.append(gate(4, "b"));
  const later = await shared.git(shared.bare, "rev-parse", "hedge-decisions");
  await shared.git(shared.bare, "update-ref", "refs/heads/hedge-decisions", before);
  shared.onGit("cat-file", `git --git-dir "${shared.bare}" update-ref refs/heads/hedge-decisions ${later}\ngit -C "$2" fetch --quiet ${remote} +refs/heads/hedge-decisions:refs/heads/hedge-decisions\n`);

  expect(await a.ledger.append(gate(3, "a"))).toEqual({ shared: true });

  expect(await shared.branch()).toBe([gate(1, "a"), gate(2, "b"), gate(4, "b"), gate(3, "a")].map((event) => `${line(event)}\n`).join(""));
});

test("a ledger file git cannot read fails the read closed, and an append leaves the branch as it was and keeps its line", async () => {
  const shared = await world();
  legacy(shared.hub.home, `${line(gate(1, "hub"))}\n`);
  await shared.migrate();
  const node = shared.machine("node");
  await node.ledger.append(gate(2));
  const failRead = `echo "fatal: unable to read the blob" >&2\nexit 128\n`;

  shared.onGit("cat-file", failRead, true);
  await expect(node.ledger.read()).rejects.toBeInstanceOf(LedgerUnavailable);
  shared.onGit("rev-parse", failRead, true);
  await expect(node.ledger.read()).rejects.toBeInstanceOf(LedgerUnavailable);

  shared.onGit("cat-file", failRead, true);
  const appended = await node.ledger.append(gate(3));

  expect(appended.shared).toBe(false);
  expect(await shared.branch()).toBe(`${line(gate(1, "hub"))}\n${line(gate(2))}\n`);
  expect(node.pending()).toBe(`${line(gate(3))}\n`);
});

test("migrate finds the missing branch through git in any language", async () => {
  const shared = await world();
  legacy(shared.hub.home, `${line(gate(1, "hub"))}\n`);
  shared.onGit("fetch", `[ "$LC_ALL" = C ] && exec "${realGit}" "$@"\n"${realGit}" "$@" 2> "$2/fetch-error"; code=$?\nsed "s/couldn't find remote ref/Remote-Referenz nicht gefunden/" "$2/fetch-error" >&2\nexit $code\n`, true);

  expect((await shared.migrate()).code).toBe(0);

  expect(await shared.branch()).toBe(`${line(gate(1, "hub"))}\n`);
});

test("migrate refuses before it fences the old path when this machine cannot make a ledger commit", async () => {
  const shared = await world();
  legacy(shared.hub.home, `${line(gate(1, "hub"))}\n`);
  const config = join(shared.root, "no-identity.gitconfig");
  writeFileSync(config, "[user]\n\tuseConfigOnly = true\n");
  const { GIT_AUTHOR_NAME: _an, GIT_AUTHOR_EMAIL: _ae, GIT_COMMITTER_NAME: _cn, GIT_COMMITTER_EMAIL: _ce, EMAIL: _email, ...rest } = shared.env;

  await expect(shared.migrate(shared.hub, () => {}, { ...rest, GIT_CONFIG_GLOBAL: config })).rejects.toThrow("cannot make the decision ledger's commits");

  expect(statSync(ledgerPath(shared.hub.home)).isFile()).toBe(true);
  expect(await shared.branch()).toBeUndefined();
});

test("a ledger command that runs inside a git hook leaves the hook's repository alone", async () => {
  const shared = await world();
  legacy(shared.hub.home, "");
  await shared.migrate();
  const hooked = join(shared.root, "product");
  await shared.git(shared.root, "init", "-q", hooked);
  const inHook = { ...shared.env, GIT_DIR: join(hooked, ".git"), GIT_INDEX_FILE: join(hooked, ".git/index"), GIT_WORK_TREE: hooked };
  const node = gitLedger({ home: join(shared.root, "node"), env: inHook, remote, machine: "node", now: () => new Date(shared.clock.at), sleep: async () => {}, notice: () => {} });

  expect(await node.append(gate(1))).toEqual({ shared: true });

  expect(await node.read()).toEqual([gate(1)]);
  expect(await shared.branch()).toBe(`${line(gate(1))}\n`);
  await expect(shared.git(hooked, "rev-parse", "--verify", "--quiet", "refs/heads/hedge-decisions")).rejects.toThrow();
  expect(await shared.git(hooked, "count-objects")).toBe("0 objects, 0 kilobytes");
});

test("migrate is no hedge decision command while nothing reads the branch", async () => {
  const shared = await world();
  const printed: string[] = [];

  await expect(decisionCommand(["migrate"], { home: shared.hub.home, cwd: shared.root, env: shared.env, print: (text) => printed.push(text) })).rejects.toThrow("Unknown command migrate");
  await decisionCommand(["--help"], { home: shared.hub.home, cwd: shared.root, env: shared.env, print: (text) => printed.push(text) });

  expect(printed.join("\n")).not.toContain("migrate");
});

test("a git call whose child keeps a pipe open ends with its process group at the deadline, without waiting for the pipe", async () => {
  const folder = fixture("hedge-decision-run-");
  const ready = join(folder, "ready");
  const held = join(folder, "held");
  Bun.spawnSync(["mkfifo", ready, held]);
  const grandchildEnded = readFile(held, "utf8");
  const deadline = new AbortController();
  const running = run(["sh", "-c", '{ sleep 1000 & } > "$1"; echo up > "$0"; wait', ready, held], { env: { PATH: process.env.PATH }, timeoutMs: 600_000, signal: deadline.signal });

  expect(await readFile(ready, "utf8")).toBe("up\n");
  deadline.abort();

  expect(await running).toEqual({ code: 124, stdout: "", stderr: "sh -c did not finish within 600 s" });
  expect(await grandchildEnded).toBe("");
});

test("a fetch time just after the clock still fails closed when the clock passes it during the failed fetch", async () => {
  const shared = await world();
  legacy(shared.hub.home, `${line(gate(1, "hub"))}\n`);
  await shared.migrate();
  const node = shared.machine("node");
  expect(await node.ledger.read()).toEqual([gate(1, "hub")]);

  shared.clock.at -= 2_500;
  shared.clock.step = 2_000;
  shared.unreachable();
  await expect(node.ledger.read()).rejects.toThrow("after this machine's clock");
});

test("a copy that passes one day old during the failed fetch fails closed", async () => {
  const shared = await world();
  legacy(shared.hub.home, `${line(gate(1, "hub"))}\n`);
  await shared.migrate();
  const node = shared.machine("node");
  expect(await node.ledger.read()).toEqual([gate(1, "hub")]);

  shared.clock.at += 24 * 3600_000 - 3_000;
  shared.clock.step = 2_000;
  shared.unreachable();
  await expect(node.ledger.read()).rejects.toThrow("more than a day");
});

test("a copy already past one day old stays untrusted when the clock moves back during the failed fetch", async () => {
  const shared = await world();
  legacy(shared.hub.home, `${line(gate(1, "hub"))}\n`);
  await shared.migrate();
  const node = shared.machine("node");
  expect(await node.ledger.read()).toEqual([gate(1, "hub")]);

  shared.clock.at += 24 * 3600_000 + 6_000;
  shared.clock.step = -4_000;
  shared.unreachable();
  await expect(node.ledger.read()).rejects.toThrow("more than a day");
});

test("a clock that moves back before the fetch time during the failed fetch fails closed", async () => {
  const shared = await world();
  legacy(shared.hub.home, `${line(gate(1, "hub"))}\n`);
  await shared.migrate();
  const node = shared.machine("node");
  expect(await node.ledger.read()).toEqual([gate(1, "hub")]);

  shared.clock.at += 63_000;
  shared.clock.step = -32_000;
  shared.unreachable();
  await expect(node.ledger.read()).rejects.toThrow("after this machine's clock");
});

test("an interrupt of Hedge during a git call ends the call's process group and still ends Hedge", async () => {
  const folder = fixture("hedge-decision-interrupt-");
  const [ready, gone] = [join(folder, "ready"), join(folder, "gone")];
  expect(Bun.spawnSync(["mkfifo", ready, gone]).exitCode).toBe(0);
  const hedge = Bun.spawn([process.execPath, join(import.meta.dir, "fixtures/interrupted-store-run.ts"), ready, gone], { stdout: "pipe", stderr: "ignore", stdin: "ignore" });
  const holderGone = readFile(gone, "utf8");
  const holder = Number((await readFile(ready, "utf8")).trim());
  try {
    hedge.kill("SIGINT");
    expect(await hedge.exited).toBe(130);
    expect(await new Response(hedge.stdout).text()).toBe("");
    expect(await holderGone).toBe("");
  } finally {
    try { process.kill(holder, "SIGKILL"); } catch {}
  }
});

test("when the push goes through but this machine's copy of the branch does not update, the line stays queued until a later sync finds it", async () => {
  const shared = await world();
  legacy(shared.hub.home, `${line(gate(9, "hub"))}\n`);
  await shared.migrate();
  const node = shared.machine("node");
  shared.onGit("update-ref", "echo \"fatal: cannot lock ref 'refs/heads/hedge-decisions': Unable to create 'refs/heads/hedge-decisions.lock': File exists.\" >&2\nexit 128\n", true);

  expect(await node.ledger.append(gate(1))).toEqual({ shared: false, why: expect.stringContaining("stay queued") });
  expect(node.pending()).toBe(`${line(gate(1))}\n`);
  expect(await node.ledger.read()).toEqual([gate(9, "hub"), gate(1)]);

  expect(await node.ledger.sync()).toEqual({ shared: true });
  expect(node.pending()).toBe("");
  expect(await shared.branch()).toBe(`${line(gate(9, "hub"))}\n${line(gate(1))}\n`);
});

test("a fetch time after this machine's clock is not fresh: a read fetches again, and fails closed when it cannot", async () => {
  const shared = await world();
  legacy(shared.hub.home, `${line(gate(1, "hub"))}\n`);
  await shared.migrate();
  const node = shared.machine("node");
  const other = shared.machine("other");
  expect(await node.ledger.read()).toEqual([gate(1, "hub")]);

  shared.clock.at -= 2 * 24 * 3600_000;
  expect(await other.ledger.append(gate(2, "other"))).toEqual({ shared: true });
  expect(await node.ledger.read()).toEqual([gate(1, "hub"), gate(2, "other")]);

  shared.clock.at -= 3600_000;
  shared.unreachable();
  const refused = node.ledger.read();
  await expect(refused).rejects.toBeInstanceOf(LedgerUnavailable);
  await expect(refused).rejects.toThrow("after this machine's clock");
});
