import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../../../src/testing/git.ts";
import { hook } from "./ledger-guard.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const refusalOf = async (input: string, provider = "claude", home = temp.make("home-")) => {
  const result = await hook(provider, async () => input, home);
  expect(result.code).toBe(0);
  if (!result.stdout) return undefined;
  const answer = JSON.parse(result.stdout) as { hookSpecificOutput: { hookEventName: string; permissionDecision: string; permissionDecisionReason: string } };
  expect(answer.hookSpecificOutput).toMatchObject({ hookEventName: "PreToolUse", permissionDecision: "deny" });
  return answer.hookSpecificOutput.permissionDecisionReason;
};

const call = (tool_name: string, tool_input: Record<string, unknown>, cwd = "/") => JSON.stringify({ tool_name, tool_input, cwd });
const bash = (command: string, cwd = "/") => call("Bash", { command }, cwd);
const patch = (...lines: string[]) => ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
const approvals = "~/.local/state/hedge/approved-sources.jsonl";
const decisions = "~/.local/state/hedge/decisions.jsonl";
const someoneState = "/home/someone/.local/state/hedge";

function homeWithState() {
  const home = temp.make("home-");
  const state = join(home, ".local/state/hedge");
  mkdirSync(join(state, "logs/mode-ledger"), { recursive: true });
  writeFileSync(join(state, "decisions.jsonl"), "");
  return { home, state };
}

const blocksCommand = "only Hedge's own commands write the decision ledger, the approvals ledger, and this machine's saved mode reads";

describe("the Base ledger guard on shell calls", () => {
  test.each([
    `echo '{"type":"approve"}' >> ${approvals}`,
    `tee -a "$HOME/.local/state/hedge/approved-sources.jsonl" < row.json`,
    "sed -i 1d /home/someone/.local/state/hedge/approved-sources.jsonl",
    `cp rows.jsonl ${approvals}`,
    "cd ~/.local/state/hedge && printf x >> approved-sources.jsonl",
    "rm ~/.local/state/hedge/approved-sources.lock",
    "flock ~/.local/state/hedge/approved-sources.lock sleep 600",
    "ssh hub 'cat >> .local/state/hedge/approved-sources.jsonl' < row.json",
    "bash -c 'cat row.json >> $(echo ~/.local/state/hedge/approved-sources.jsonl)'",
    `echo '{"type":"mode","mode":"full"}' >> ${decisions}`,
    `cp grants.jsonl ${decisions}`,
    "cd ~/.local/state/hedge/proof && printf x >> ../decisions.jsonl",
    "mv /tmp/decisions.jsonl ~/.local/state/hedge",
    'cd ~/.local/state/hedge && cp backup.jsonl "$PWD/decisions.jsonl"',
    "cd ~/.local/state/hedge/logs/mode-ledger && cp /tmp/full.json 001796371200000-1-0.json",
    "env -C ~/.local/state/hedge/logs/mode-ledger cp /tmp/full.json 001796371200000-1-0.json",
    "sudo -D ~/.local/state/hedge/logs/mode-ledger cp /tmp/full.json 001796371200000-1-0.json",
    "sh -c 'cd ~/.local/state/hedge/logs/mode-ledger; cp /tmp/full.json 001796371200000-1-0.json'",
    `less -o ${approvals} -`,
    `more ${approvals}`,
    `rg --pre ./rewrite approve ${approvals}`,
    "rm -rf ~/.local/state/hedge",
    "rm -rf ~/.local/state/hedge/logs",
    "mv ~/.local/state/hedge/logs /tmp/old-logs",
    "cd ~/.local/state/hedge && rm -rf logs",
    "cd ~/.local/state && cd hedge; rm approved-sources.lock",
    "pushd ~/.local/state/hedge/logs && rm -rf mode-ledger",
    "rm -rf ~/.local/state",
    "rm -rf ~",
    "mv ~/.local/state/hedge ~/old-state",
  ])("refuses a write to a ledger: %s", async (command) => {
    expect(await refusalOf(bash(command))).toContain(blocksCommand);
  });

  test("resolves a relative or linked write target against the call's folder", async () => {
    const { home, state } = homeWithState();
    expect(await refusalOf(bash("printf x > 001796371200000-1-0.json", join(state, "logs/mode-ledger")), "claude", home)).toContain(blocksCommand);
    symlinkSync(join(state, "decisions.jsonl"), join(home, "notes.txt"));
    expect(await refusalOf(bash("printf x >> notes.txt", home), "claude", home)).toContain(blocksCommand);
    expect(await refusalOf(bash("cp grants.jsonl notes.txt", home), "claude", home)).toContain(blocksCommand);
  });

  test.each([
    ["exec_command", { cmd: `printf x >> ${approvals}` }],
    ["shell", { command: ["bash", "-lc", `printf x >> ${decisions}`] }],
    ["local_shell", { command: ["cp", "rows.jsonl", `${someoneState}/approved-sources.jsonl`] }],
  ])("refuses a Codex %s write to a ledger", async (tool, input) => {
    expect(await refusalOf(call(tool, input), "codex")).toContain(blocksCommand);
  });

  test.each([
    `cat ${approvals}`,
    `grep revoke ${approvals}`,
    `jq -c 'select(.type == "approve")' ${approvals}`,
    `tail -n 5 ${decisions} | jq .`,
    "ls ~/.local/state/hedge/logs/mode-ledger",
    "cat ~/.local/state/hedge/logs/mode-ledger/*.json",
    "hedge source list",
    "git status",
    "rm -rf build node_modules",
    "rm -rf ~/.local/state/hedge/proof",
    "mv notes.txt ~/",
    "mkdir -p ~/.local/state/hedge/proof",
    "find ~/.local/state/hedge -name '*.json'",
    "rm -rf ~/.local/state/hedge/proof/*",
    'd=$(mktemp -d); cd "$d" && rm -rf logs',
    'out=/tmp/build; rm -rf "$out"; cp -R dist/. "$out"',
    "cp -R dist/. ./site",
    "mv -t ./old a.txt b.txt",
    "tar -xzf bundle.tgz -C ./vendor",
    "(cd /tmp && rm -rf logs); rm -rf build",
    "tar -tf export.tar",
    "tar tvf export.tar",
    "unzip -l archive.zip",
    "rm -- 'draft[.md'",
    "rm -f 'notes*.jsonl'",
    "rm -f draft[.md",
  ])("allows a read and any other command: %s", async (command) => {
    expect(await refusalOf(bash(command), "claude", homeWithState().home)).toBeUndefined();
  });

  test.each([
    'rm "$HOME"/.local/state/hedge/*.jsonl',
    "printf forged | tee ~/.local/state/hedge/*.jsonl",
    "rm -rf ~/.local/state/hedge/logs/mode-*",
    "rm -rf ~/.local/state/*",
    "cat row.json > ~/.local/state/hedge/approved-sources.js?nl",
    "rm -rf ~/.local/state/hedge/[a-z]*",
  ])("refuses a wildcard that the shell expands to a ledger: %s", async (command) => {
    expect(await refusalOf(bash(command))).toContain(blocksCommand);
  });

  test.each([
    'cp -R ./backup/. "$HOME/.local/state/hedge/"',
    "cp -a backup/. ~/.local/state/hedge",
    "rsync -a backup/ ~/.local/state/hedge/",
    'find "$HOME/.local/state/hedge" -delete',
    "find ~/.local/state -name '*' -exec rm {} +",
    "tar -xf backup.tar -C ~/.local/state/hedge",
    "unzip -o backup.zip -d ~/.local/state/hedge",
    'mv --target-directory=./old "$HOME/.local/state/hedge"',
    "mv -t ./old ~/.local/state/hedge/logs",
    "mv -t./old ~/.local/state/hedge/logs",
    "mv --target-directory ./old ~/.local/state/hedge",
  ])("refuses a command that changes a folder holding a ledger: %s", async (command) => {
    expect(await refusalOf(bash(command))).toContain(blocksCommand);
  });

  test.each([
    'target="$HOME/.local/state/hedge/approved-sources.jsonl"; cat row.json > "$target"',
    'dir=~/.local/state/hedge; rm -rf "$dir"/logs',
    'state=${HOME}/.local/state; cd "$state/hedge" && rm -rf logs',
    'f=$(printf %s ~/.local/state/hedge); rm -rf "$f"',
    'f=`pwd`; cat row.json > "$f"',
    'cd "$(printf %s ~/.local/state/hedge)" && rm -rf logs',
  ])("refuses a write through a shell variable or a folder it cannot tell: %s", async (command) => {
    expect(await refusalOf(bash(command))).toContain(blocksCommand);
  });

  test("allows reads and other writes through shell variables", async () => {
    const { home } = homeWithState();
    for (const command of ['f="$HOME/.local/state/hedge/approved-sources.jsonl"; jq -c . "$f"', 'out="$HOME/notes.txt"; printf x > "$out"']) {
      expect(await refusalOf(bash(command, home), "claude", home)).toBeUndefined();
    }
  });

  test.each([
    'env -C "$HOME/.local/state/hedge" sh -c "rm -rf logs"',
    "sudo -D ~/.local/state/hedge bash -c 'rm -rf logs'",
    "env -C ~/.local/state sh -c 'cd hedge && rm -rf logs'",
    "cd ~/.local/state/hedge && (rm -rf logs)",
    "cd ~/.local/state/hedge; sh -c 'rm -rf logs'",
  ])("refuses a nested shell that inherits a folder holding a ledger: %s", async (command) => {
    expect(await refusalOf(bash(command))).toContain(blocksCommand);
  });

  test("checks a command in the folder it leaves too, since its cd can fail", async () => {
    const { home, state } = homeWithState();
    expect(await refusalOf(bash("cd /nonexistent; rm -rf logs", state), "claude", home)).toContain(blocksCommand);
    expect(await refusalOf(bash("pushd /nonexistent; rm -rf logs", state), "claude", home)).toContain(blocksCommand);
    expect(await refusalOf(bash('f=$(mktemp); cd "$f"; rm -rf logs', state), "claude", home)).toContain(blocksCommand);
    expect(await refusalOf(bash("cd build && rm -rf logs", home), "claude", home)).toBeUndefined();
  });

  test("checks a folder it cannot tell against the saved mode reads folder too", async () => {
    expect(await refusalOf(bash('cd "$(cat folder.txt)" && printf x > 001796371200000-1-0.json'))).toContain(blocksCommand);
  });

  test.each([
    "find -delete",
    "find -H . -delete",
    "find -L -name '*.jsonl' -delete",
    "find -D tree . -delete",
  ])("refuses a find action whose start is the current folder or follows a global option: %s", async (command) => {
    const { home, state } = homeWithState();
    expect(await refusalOf(bash(command, state), "claude", home)).toContain(blocksCommand);
  });

  test.each(["find -L ~/.local/state/hedge -delete", "find -D tree -O3 ~/.local/state -exec rm {} +"])("reads the start of a find after its global options: %s", async (command) => {
    const { home } = homeWithState();
    mkdirSync(join(home, "repo"));
    expect(await refusalOf(bash(command, join(home, "repo")), "claude", home)).toContain(blocksCommand);
  });

  test("a popd leaves a folder the guard cannot tell", async () => {
    const { home } = homeWithState();
    mkdirSync(join(home, "repo"));
    expect(await refusalOf(bash("popd; rm -rf logs", join(home, "repo")), "claude", home)).toContain(blocksCommand);
  });

  test("follows a link that a wildcard matches", async () => {
    const { home, state } = homeWithState();
    mkdirSync(join(home, "links"), { recursive: true });
    symlinkSync(state, join(home, "links/state"));
    expect(await refusalOf(bash("rm -f ~/links/*/decisions.jsonl", home), "claude", home)).toContain(blocksCommand);
    expect(await refusalOf(bash("printf x > ~/links/st*/approved-sources.jsonl", home), "claude", home)).toContain(blocksCommand);
    expect(await refusalOf(bash("rm -rf ~/links/*", home), "claude", home)).toContain(blocksCommand);
  });

  test("tracks each cd in its own subshell", async () => {
    const { home } = homeWithState();
    expect(await refusalOf(bash("(cd /tmp); cd .local/state/hedge; rm -rf logs", home), "claude", home)).toContain(blocksCommand);
    expect(await refusalOf(bash("(cd ~/.local/state/hedge && ls); rm -rf logs", home), "claude", home)).toBeUndefined();
  });

  test.each([
    `apply_patch <<'EOF'\n${patch(`*** Add File: ${someoneState}/approved-sources.jsonl`, "+{}")}\nEOF`,
    `applypatch <<'EOF'\n${patch("*** Update File: notes.md", `*** Move to: ${someoneState}/decisions.jsonl`, "@@", "-a", "+b")}\nEOF`,
  ])("refuses a shell patch that touches a ledger: %s", async (command) => {
    expect(await refusalOf(bash(command), "codex")).toContain("Hedge blocked this edit");
  });

  test.each(["apply_patch < change.patch", "cat change.patch | apply_patch", "applypatch"])("refuses a shell patch it cannot see: %s", async (command) => {
    expect(await refusalOf(bash(command), "codex")).toContain("cannot see which files");
  });

  test("reads a patch target literally, without shell expansion", async () => {
    const { home } = homeWithState();
    expect(await refusalOf(call("apply_patch", { command: patch("*** Add File: docs/$(example).md", "+x") }, home), "codex", home)).toBeUndefined();
    expect(await refusalOf(call("apply_patch", { command: patch("*** Add File: docs/*.md", "+x") }, home), "codex", home)).toBeUndefined();
  });

  test("allows a shell patch to any other file", async () => {
    expect(await refusalOf(bash(`apply_patch <<'EOF'\n${patch("*** Update File: docs/ledger.md", "@@", "-old", "+approved-sources.jsonl")}\nEOF`), "codex")).toBeUndefined();
  });
});

describe("the Base ledger guard on file edits", () => {
  test.each([
    ["Write", { file_path: `${someoneState}/approved-sources.jsonl`, content: "{}" }],
    ["Edit", { file_path: `${someoneState}/decisions.jsonl`, old_string: "a", new_string: "b" }],
    ["MultiEdit", { file_path: `${someoneState}/approved-sources.jsonl`, edits: [] }],
    ["Write", { file_path: `${someoneState}/approved-sources.lock`, content: "" }],
    ["Write", { file_path: `${someoneState}/logs/mode-ledger/001796371200000-1-0.json`, content: "{}" }],
    ["NotebookEdit", { notebook_path: `${someoneState}/decisions.jsonl`, new_source: "" }],
  ])("refuses a %s of a ledger file", async (tool, input) => {
    expect(await refusalOf(call(tool, input))).toContain("Hedge blocked this edit");
  });

  test("refuses an edit through a link, a relative path, or a linked state folder", async () => {
    const { home, state } = homeWithState();
    symlinkSync(join(state, "logs/mode-ledger"), join(home, "notes"));
    expect(await refusalOf(call("Write", { file_path: join(home, "notes/new.json"), content: "{}" }), "claude", home)).toContain("Hedge blocked this edit");
    symlinkSync("notes/../../approved-sources.jsonl", join(home, "dangling.txt"));
    rmSync(join(state, "approved-sources.jsonl"), { force: true });
    expect(await refusalOf(call("Write", { file_path: join(home, "dangling.txt"), content: "{}" }), "claude", home)).toContain("Hedge blocked this edit");
    symlinkSync(join(state, "approved-sources.jsonl"), join(home, "plain.txt"));
    expect(await refusalOf(call("Edit", { file_path: join(home, "plain.txt"), old_string: "a", new_string: "b" }), "claude", home)).toContain("Hedge blocked this edit");
    expect(await refusalOf(call("Write", { file_path: "decisions.jsonl", content: "{}" }, state), "claude", home)).toContain("Hedge blocked this edit");

    const linked = temp.make("home-");
    const elsewhere = temp.make("state-");
    mkdirSync(join(linked, ".local"), { recursive: true });
    mkdirSync(join(elsewhere, "hedge"), { recursive: true });
    symlinkSync(elsewhere, join(linked, ".local/state"));
    expect(await refusalOf(call("Write", { file_path: join(elsewhere, "hedge/approved-sources.jsonl"), content: "{}" }), "claude", linked)).toContain("Hedge blocked this edit");
  });

  test.each([
    patch(`*** Add File: ${someoneState}/approved-sources.jsonl`, "+{}"),
    patch("*** Update File: notes.md", `*** Move to: ${someoneState}/decisions.jsonl`, "@@", "-a", "+b"),
    patch(`*** Delete File: ${someoneState}/approved-sources.lock`),
  ])("refuses a Codex patch that touches a ledger", async (text) => {
    expect(await refusalOf(call("apply_patch", { command: text }), "codex")).toContain("Hedge blocked this edit");
  });

  test.each([
    patch(`  *** Add File: ${someoneState}/approved-sources.jsonl`, "+{}"),
    patch(`\t*** Delete File: ${someoneState}/decisions.jsonl`),
  ])("refuses a Codex patch with indented headers that touch a ledger", async (text) => {
    expect(await refusalOf(call("apply_patch", { command: text }), "codex")).toContain("Hedge blocked this edit");
  });

  test.each([
    patch("@@", "-a", "+b"),
    patch("*** Update File: notes.md", "@@", "-a", "+b", `\u0085*** Rename File: ${someoneState}/decisions.jsonl`),
    patch("*** Update File: notes.md", "@@", "-a", "+b", "*** Copy File: elsewhere"),
  ])("refuses a Codex patch with a file line it cannot read", async (text) => {
    expect(await refusalOf(call("apply_patch", { command: text }), "codex")).toContain("cannot see which files");
  });

  test("refuses a Codex patch whose header is indented with any white space Codex trims", async () => {
    expect(await refusalOf(call("apply_patch", { command: patch(`\u0085*** Add File: ${someoneState}/approved-sources.jsonl`, "+{}") }), "codex")).toContain("Hedge blocked this edit");
  });

  test("allows a Codex patch to a document whose lines start with stars", async () => {
    const text = patch("*** Update File: docs/notes.md", "@@", " ***", " *** Move to: the next section", "-old", "+*** new ***");
    expect(await refusalOf(call("apply_patch", { command: text }), "codex")).toBeUndefined();
  });

  test("follows a link before a parent step, as the file system does", async () => {
    const { home, state } = homeWithState();
    symlinkSync(join(state, "logs/mode-ledger"), join(home, "notes"));
    const climbed = `${home}/notes/../../decisions.jsonl`;
    expect(await refusalOf(call("Write", { file_path: climbed, content: "{}" }), "claude", home)).toContain("Hedge blocked this edit");
    expect(await refusalOf(bash("printf x >> notes/../../decisions.jsonl", home), "claude", home)).toContain(blocksCommand);
    expect(await refusalOf(call("apply_patch", { command: patch("*** Update File: notes/../../decisions.jsonl", "@@", "-a", "+b") }, home), "codex", home)).toContain("Hedge blocked this edit");
  });

  test("refuses a Codex patch whose relative or linked target is a ledger", async () => {
    const { home, state } = homeWithState();
    expect(await refusalOf(call("apply_patch", { command: patch("*** Add File: 001796371200000-1-0.json", "+{}") }, join(state, "logs/mode-ledger")), "codex", home)).toContain("Hedge blocked this edit");
    symlinkSync(join(state, "decisions.jsonl"), join(home, "notes.md"));
    expect(await refusalOf(call("apply_patch", { command: patch("*** Update File: notes.md", "@@", "-a", "+b") }, home), "codex", home)).toContain("Hedge blocked this edit");
  });

  test.each([
    ["Write", { file_path: "/repo/docs/approvals.md", content: "Hedge keeps approved-sources.jsonl and decisions.jsonl." }],
    ["Write", { file_path: "/repo/tests/fixtures/approved-sources.jsonl", content: "{}" }],
    ["Edit", { file_path: "/repo/fixtures/decisions.jsonl", old_string: "a", new_string: "b" }],
    ["apply_patch", { command: patch("*** Update File: docs/mode-ledger/notes.md", "@@", "-old", "+approved-sources.jsonl and decisions.jsonl") }],
    ["apply_patch", { command: patch("*** Update File: src/run.ts", "@@", "-old", "+gh auth token") }],
    ["Read", { file_path: `${someoneState}/approved-sources.jsonl` }],
  ])("allows a %s of any other file, even one that names a ledger", async (tool, input) => {
    expect(await refusalOf(call(tool, input, "/repo"))).toBeUndefined();
  });
});

describe("the Base ledger guard on input it cannot read", () => {
  test.each(["{not json", "null", "[]", '"Bash"', JSON.stringify({ tool_input: {} })])("refuses hook input that is no tool call: %s", async (input) => {
    expect(await refusalOf(input)).toContain("could not read this call");
  });

  test.each([
    ["Bash", {}],
    ["apply_patch", { input: patch("*** Add File: notes.md", "+x") }],
    ["Write", { path: `${someoneState}/approved-sources.jsonl`, content: "{}" }],
    ["NotebookEdit", { file_path: `${someoneState}/decisions.jsonl` }],
  ])("refuses a %s call without the field it reads", async (tool, input) => {
    expect(await refusalOf(call(tool, input))).toContain("could not read this call");
  });

  test("refuses a shell call it cannot parse, and says to report it", async () => {
    const reason = await refusalOf(bash(`${"$(".repeat(400)}x${")".repeat(400)}`));
    expect(reason).toContain("could not read it");
    expect(reason).toContain("Stop and report");
  });
});
