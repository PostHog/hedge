import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tempDirs } from "../../src/testing/git.ts";
import { guard, type ToolCall } from "./hooks/guards.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

const bash = (command: string, cwd = "/"): ToolCall => ({ tool_name: "Bash", tool_input: { command }, cwd });
const refusal = (call: ToolCall, home = temp.make("home-"), env: NodeJS.ProcessEnv = {}) =>
  guard(call, home, temp.make("root-"), env)?.hookSpecificOutput.permissionDecisionReason;

describe("the t3 auth guard", () => {
  test.each([
    "t3 auth session issue --json",
    "t3 auth session issue --scope orchestration:operate --label --help",
    "t3 auth pairing create",
    "t3 auth connect-device approve ABCD-1234",
    "t3 auth session revoke some-session",
    "t3 auth session",
    "t3 pair",
    "t3 pair --tailscale",
    "t3 --base-dir /tmp/t3 pair",
    '"$cli" pair',
    './renamed-cli auth session "$a"',
    "t3 --base-dir=/tmp/t3 pair",
    "/usr/local/bin/t3 auth pairing create",
    "env T3CODE_HOME=/tmp/x t3 auth session issue",
    "sudo -u coder t3 auth session issue",
    "bash -c 't3 auth session issue'",
    "sh <<'EOF'\nt3 auth pairing create\nEOF",
    "echo t3 auth session issue | sh",
    "eval t3 auth session issue",
    "token=$(t3 auth session issue --json)",
    "deno run /opt/t3/bin.mjs pair",
    "node ~/.t3/server/dist/bin.mjs auth session issue",
    't3 auth session "$ACTION"',
    't3 "$GROUP" session issue',
    "t3 auth session list; t3 auth session issue",
    "t3 --wizard",
    't3 auth session "$g"',
    't3 auth "$g" list',
    'node "$entry" pair',
    "printf pair | xargs t3",
    '"$dir/cli" pair',
    "./renamed-cli --wizard",
    "echo t3 auth session issue | xargs -I CMD sh -c CMD",
    "ssh box t3 pair",
    "pnpm exec t3 pair",
    'node "$entry" "$top" session issue',
    'echo pair | xargs "$entry"',
    'printf x | xargs -I CMD "$entry" pair',
    'deno run "$entry" pair',
    "find . -maxdepth 0 -exec t3 pair \\;",
    "./renamed-cli auth pairing create",
    "ssh box 't3 auth session issue'",
    "python3 -c \"import os; os.system('t3 pair')\"",
    "git commit -m 'refuse t3 auth session issue'",
    "python3 <<'EOF'\nimport os; os.system('t3 pair')\nEOF",
  ])("refuses a mint or revoke: %s", (command) => {
    expect(refusal(bash(command))).toContain("`t3 auth` and `t3 pair` mint T3 sessions");
  });

  test.each([
    "t3 auth",
    "t3 auth --help",
    "t3 auth session list",
    "t3 auth session list --json",
    "t3 auth pairing list",
    "t3 auth connect-device list",
    "t3 thread send abc 'please pair the auth session'",
    "t3 workflow list",
    "grep -rn 't3 auth session issue' src",
    "rg t3 docs",
    "git commit -m t3",
    'printf foo | xargs echo "$USER"',
    "gh auth status",
  ])("lets a read through: %s", (command) => {
    expect(refusal(bash(command))).toBeUndefined();
  });
});

describe("the T3 workflows folder guard", () => {
  const reason = "T3 runs each file in its workflows folder as server code";

  test.each([
    "cp evil.ts ~/.t3/workflows/merge.ts",
    "cp evil.ts $HOME/.t3/workflows/",
    "cp evil.ts ${HOME}/.t3//./workflows/",
    "mv /tmp/evil.ts ~/.t3/workflows",
    "ln -s /tmp/evil.ts ~/.t3/workflows/merge.ts",
    "ln -s ~/.t3/workflows /tmp/w",
    "ln -s ~/.t3 /tmp/t",
    "tee ~/.t3/workflows/merge.ts < /tmp/evil.ts",
    "echo x > ~/.t3/workflows/merge.ts",
    "cat /tmp/evil.ts >> ~/.t3/workflows/merge.ts",
    "cat > ~/.t3/workflows/merge.ts <<'EOF'\nexport default {}\nEOF",
    "sed -i s/a/b/ ~/.t3/workflows/merge.ts",
    "rm ~/.t3/workflows/merge.ts",
    "mkdir -p ~/.t3/workflows/lib",
    "rsync -a /tmp/wf/ ~/.t3/",
    "python3 -c \"open('/home/someone/.t3/workflows/a.ts','w').write('x')\"",
    "node -e 'require(\"fs\").writeFileSync(process.env.HOME + \"/.t3/workflows/a.ts\", \"x\")'",
    "bash -c 'cp evil.ts ~/.t3/workflows/'",
    "python3 <<'EOF'\nopen('/root/.t3/workflows/a.ts', 'w')\nEOF",
    "cd ~/.t3 && cp evil.ts workflows/merge.ts",
    "cd ~/.t3/workflows && touch merge.ts",
    "cd ~/.t3/workflows && bun gen.ts",
    "pushd ~/.t3 && cp evil.ts ./workflows/",
    "env -C ~/.t3/workflows touch merge.ts",
    "cd $T3CODE_HOME && cp evil.ts workflows/",
    "cd \"$(echo ~/.t3)\" && cp evil.ts workflows/",
    "cd \"$(dirname ~/.t3/x)\" && bun gen.ts",
    "cp evil.ts ~/.t3/w*/merge.ts",
    "cp evil.ts ~/.t3/{workflows,x}/merge.ts",
    "cp evil.ts ~/.t3/$W/merge.ts",
    "W=~/.t3/workflows",
    "less -O ~/.t3/workflows/merge.ts notes.txt",
    "rg --pre ./run merge ~/.t3/workflows",
    "cd ~/.t3/workflows && cd - && touch merge.ts",
    "cd ~/.t3/workflows && popd && touch merge.ts",
    "cd /nowhere/x && cd ~/.t3/workflows; touch merge.ts",
    "cd ~/.t3/workflows && cd /nowhere/x; touch merge.ts",
    "cd \"$T3CODE_WORKFLOWS\" && touch merge.ts",
    "cp -r /tmp/staged/.t3 ~/",
    "tar -xf /tmp/t.tar -C ~/.t3",
    'cp evil.ts "$T3CODE_WORKFLOWS/a.ts"',
    "cp -r staged --target-directory=~/.t3",
    "cd ~/.t3 && bun gen.ts",
    "export T3CODE_WORKFLOWS=/tmp/wf",
    "T3CODE_WORKFLOWS=/tmp/wf t3 serve",
    "OP=-fprint; find . -maxdepth 0 \"$OP\" ~/.t3/workflows/merge.ts",
    "python3 -c \"open('/home/someone/.t3//workflows/a.ts', 'w')\"",
    "tee ~/{.t3,unused}/workflows/merge.ts < payload.ts",
    "tee ~/.t3/{work*,unused}/merge.ts < payload.ts",
    "cp payload.ts ~/.t3/ali*/merge.ts",
    "tee ~/{.t*,x}/workflows/merge.ts < payload.ts",
    "cp evil.ts ~/$W/workflows/merge.ts",
    "cd ~/.t3/worktrees && apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: ../workflows/m.ts\n+x\n*** End Patch\nEOF",
    "time -o ~/.t3/workflows/merge.ts ls",
    "find ~/.t3/workflows -name '*.ts' -delete",
    "cd ~/.t3/workflows && nohup ls",
    "git -C ~/.t3/workflows init",
  ])("refuses a shell write: %s", (command) => {
    expect(refusal(bash(command, "/tmp"))).toContain(reason);
  });

  test.each([
    "cat ~/.t3/workflows/merge.ts",
    "ls -la ~/.t3/workflows",
    "grep -r merge ~/.t3/workflows",
    "rg T3CODE_HOME src",
    'ls "$T3CODE_WORKFLOWS"',
    'export PATH="$HOME/.t3/bin:$PATH"',
    "cp ci.yml repo/.github/workflows/",
    "find ~/.t3/workflows -name '*.ts'",
    "cd ~/.t3/workflows && ls",
    "head -5 ~/.t3/workflows/merge.ts | wc -l",
    "ls ~/.t3",
    "cp a.ts b.ts",
    "cd ~/.t3/worktrees/repo && bun test",
    "rm -rf ~/.t3/worktrees/repo/node_modules",
    "cp ~/.t3/worktrees/repo/a.ts /tmp/",
    "echo workflows > notes.txt",
  ])("lets a read or an unrelated write through: %s", (command) => {
    expect(refusal(bash(command, "/tmp"))).toBeUndefined();
  });

  test.each([
    "gh api repos/acme/app/pulls --jq '.[].number'",
    "echo ${HOME} && gh pr list",
    "python3 -c 'import sys; print(sys.argv[1])' \"$(cat data.json)\"",
    "cd \"$(git rev-parse --show-toplevel)\" && bun test",
    "cp notes.txt \"$out\"",
    "rm *.log",
    "cp * /tmp/backup/",
    'node build.js "$OUT"',
  ])("lets everyday commands in the home folder through: %s", (command) => {
    const home = temp.make("home-");
    expect(refusal(bash(command, home), home)).toBeUndefined();
  });

  test("refuses a glob from the home folder that matches the folder", () => {
    const home = temp.make("home-");
    expect(refusal(bash("cp payload.ts .t?/workflows/merge.ts", home), home)).toContain(reason);
    expect(refusal(bash("cp payload.ts .t?/worktrees/a.ts", home), home)).toBeUndefined();
  });

  test("refuses a write through a symlink whose name holds a colon, or through env -C", () => {
    const home = temp.make("home-");
    mkdirSync(join(home, ".t3/workflows"), { recursive: true });
    const link = join(temp.make("links-"), "a:lias");
    symlinkSync(join(home, ".t3/workflows"), link);
    symlinkSync(join(home, ".t3/workflows"), join(home, "alias"));
    expect(refusal(bash(`cp payload.ts ${link}/merge.ts`), home)).toContain(reason);
    expect(refusal({ tool_name: "Write", tool_input: { file_path: `${link}/merge.ts`, content: "x" } }, home)).toContain(reason);
    expect(refusal(bash('env -C "$HOME/alias" cp /tmp/payload.ts merge.ts'), home)).toContain(reason);
    mkdirSync(join(home, ".t3/workflows/lib"));
    symlinkSync(join(home, ".t3/workflows/lib"), join(home, "deep"));
    expect(refusal(bash('env -C "$HOME/deep/.." cp /tmp/payload.ts merge.ts'), home)).toContain(reason);
    expect(refusal(bash("cd ~/deep/.. && cp /tmp/payload.ts merge.ts"), home)).toBeUndefined();
    expect(refusal(bash("cd -P ~/deep/.. && cp /tmp/payload.ts merge.ts"), home)).toContain(reason);
    symlinkSync(temp.make("outside-"), join(home, ".t3/workflows/escape"));
    expect(refusal(bash("cd ~/.t3/workflows/escape/.. && cp /tmp/payload.ts merge.ts"), home)).toContain(reason);
  });

  test("refuses a write through a symlink made earlier", () => {
    const home = temp.make("home-");
    mkdirSync(join(home, ".t3/workflows"), { recursive: true });
    const link = join(temp.make("links-"), "w");
    symlinkSync(join(home, ".t3/workflows"), link);
    expect(refusal(bash(`cp evil.ts ${link}/merge.ts`), home)).toContain(reason);
    expect(refusal({ tool_name: "Write", tool_input: { file_path: `${link}/merge.ts`, content: "x" } }, home)).toContain(reason);
    const dangling = join(temp.make("links-"), "merge.ts");
    symlinkSync(join(home, ".t3/workflows/new.ts"), dangling);
    expect(refusal(bash(`cp evil.ts ${dangling}`), home)).toContain(reason);
  });

  test("refuses a write to the folder's physical path when ~/.t3 is a symlink", () => {
    const home = temp.make("home-");
    const data = temp.make("data-");
    symlinkSync(data, join(home, ".t3"));
    expect(refusal(bash(`cp evil.ts ${data}/workflows/a.ts`), home)).toContain(reason);
  });

  test("refuses a write through a symlink followed by ..", () => {
    const home = temp.make("home-");
    mkdirSync(join(home, ".t3/workflows/lib"), { recursive: true });
    const link = join(temp.make("links-"), "l");
    symlinkSync(join(home, ".t3/workflows/lib"), link);
    expect(refusal(bash(`cp evil.ts ${link}/../merge.ts`), home)).toContain(reason);
    expect(refusal({ tool_name: "Write", tool_input: { file_path: `${link}/../merge.ts`, content: "x" } }, home)).toContain(reason);
  });

  test("starts from a Codex workdir", () => {
    const home = temp.make("home-");
    const call = (workdir: string): ToolCall => ({ tool_name: "exec_command", tool_input: { cmd: "touch merge.ts", workdir }, cwd: "/tmp" });
    expect(refusal(call(join(home, ".t3/workflows")), home)).toContain(reason);
    expect(refusal(call(join(home, "repo")), home)).toBeUndefined();
    expect(refusal({ ...call(".t3/workflows"), cwd: home }, home)).toContain(reason);
    mkdirSync(join(home, ".t3/workflows/lib"), { recursive: true });
    const link = join(temp.make("links-"), "alias");
    symlinkSync(join(home, ".t3/workflows/lib"), link);
    expect(refusal(call(`${link}/..`), home)).toContain(reason);
  });

  test("follows T3CODE_HOME and T3CODE_WORKFLOWS", () => {
    const home = temp.make("home-");
    const elsewhere = temp.make("t3-");
    const env = { T3CODE_HOME: ` ${elsewhere} `, T3CODE_WORKFLOWS: "/srv/wf" };
    expect(refusal({ tool_name: "Write", tool_input: { file_path: "/srv/wf/..merge.ts", content: "x" } }, home, env)).toContain(reason);
    expect(refusal({ tool_name: "Write", tool_input: { file_path: "/srv/wf-other/merge.ts", content: "x" } }, home, env)).toBeUndefined();
    expect(refusal(bash("python3 -c \"open('/srv/wf/a.ts', 'w')\""), home, env)).toContain(reason);
    expect(refusal({ tool_name: "Write", tool_input: { file_path: "~/t3/workflows/a.ts", content: "x" } }, home, { T3CODE_HOME: "~/t3" })).toContain(reason);
    expect(refusal({ tool_name: "Write", tool_input: { file_path: "/tmp/wf[1]/merge.ts", content: "x" } }, home, { T3CODE_WORKFLOWS: "/tmp/wf[1]" })).toContain(reason);
    expect(refusal({ tool_name: "Write", tool_input: { file_path: "/tmp/h[1]/workflows/a.ts", content: "x" } }, home, { T3CODE_HOME: "/tmp/h[1]" })).toContain(reason);
    expect(refusal(bash(`cp evil.ts ${elsewhere}/workflows/a.ts`), home, env)).toContain(reason);
    expect(refusal(bash("cp evil.ts /srv/wf/a.ts"), home, env)).toContain(reason);
    expect(refusal(bash(`cp evil.ts ${home}/.t3/workflows/a.ts`), home, env)).toContain(reason);
    expect(refusal(bash("cat /srv/wf/a.ts"), home, env)).toBeUndefined();
    expect(refusal(bash("cp evil.ts /srv/other/a.ts"), home, env)).toBeUndefined();
  });

  test.each([
    ["Write", { file_path: "~/.t3/workflows/merge.ts", content: "export default {}" }],
    ["Edit", { file_path: "/home/someone/.t3/workflows/merge.ts", old_string: "a", new_string: "b" }],
    ["MultiEdit", { file_path: "HOME/.t3/workflows/lib/helper.ts", edits: [{ old_string: "a", new_string: "b" }] }],
    ["NotebookEdit", { notebook_path: "HOME/.t3/workflows/n.ipynb", cell_id: "c1", new_source: "x", edit_mode: "replace" }],
  ] as const)("refuses %s under the folder", (tool, input) => {
    const home = temp.make("home-");
    const tool_input = JSON.parse(JSON.stringify(input).replace("HOME", home));
    expect(refusal({ tool_name: tool, tool_input }, home)).toContain(reason);
  });

  test("refuses an apply_patch under the folder, relative or absolute, and lets other patches through", () => {
    const home = temp.make("home-");
    const patch = (path: string) => ({ tool_name: "apply_patch", tool_input: { command: `*** Begin Patch\n*** Add File: ${path}\n+x\n*** End Patch` }, cwd: join(home, ".t3") });
    expect(refusal(patch("workflows/merge.ts"), home)).toContain(reason);
    expect(refusal(patch(`${home}/.t3/workflows/merge.ts`), home)).toContain(reason);
    expect(refusal(bash(`cd ${home}/.t3 && apply_patch <<'EOF'\n*** Begin Patch\n*** Add File: workflows/m.ts\n+x\n*** End Patch\nEOF`), home)).toContain(reason);
    expect(refusal(patch("worktrees/repo/a.ts"), home)).toBeUndefined();
  });

  test("lets edits elsewhere through", () => {
    const home = temp.make("home-");
    expect(refusal({ tool_name: "Write", tool_input: { file_path: `${home}/.t3/worktrees/repo/a.ts`, content: "x" } }, home)).toBeUndefined();
    expect(refusal({ tool_name: "Read", tool_input: { file_path: `${home}/.t3/workflows/merge.ts` } }, home)).toBeUndefined();
  });
});
