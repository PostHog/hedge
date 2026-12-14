import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { credentialClaims, fingerprintOf, issueCredential } from "../../../slack-router/credential.ts";
import { isCredentialFor } from "../../slack/lib/router-client.ts";
import { usablePairing } from "../../slack/lib/shared-link.ts";
import { toBase64Url } from "../../../slack-router/wire.ts";
import { pipelinesIn } from "../lib/shell-words.ts";
import { guard, type HookEvent } from "./secret-guard.ts";

const signing = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", signing.privateKey));
const publicKey = toBase64Url(Buffer.from(await crypto.subtle.exportKey("spki", signing.publicKey)));
const routerCredential = issueCredential(randomBytes(32).toString("hex"), credentialClaims({ team: "T0000000001", user: "U0000000001", fingerprint: fingerprintOf(publicKey), generation: 3 }, Date.now()));
const userToken = ["xoxp", "1234567890", "1234567890", "a1B2c3D4e5a1B2c3D4e5a1B2"].join("-");
const pairingFile = JSON.stringify({ router: "https://router.example.com", team: "T0000000001", user: "U0000000001", userToken, credential: routerCredential, signingKey: publicKey, signingPrivateKey: toBase64Url(pkcs8) }, null, 2);

const toolEvent = (tool_response: unknown): HookEvent => ({ hook_event_name: "PostToolUse", tool_response });
const promptEvent = (prompt: string): HookEvent => ({ hook_event_name: "UserPromptSubmit", prompt });
const toolCall = (tool_name: string, tool_input: Record<string, unknown>) => ({ hook_event_name: "PreToolUse" as const, tool_name, tool_input });
const shown = (event: HookEvent) => JSON.stringify(guard("claude", event)?.hookSpecificOutput);
const codexTools = new Set(["exec_command", "shell", "shell_command", "local_shell", "apply_patch"]);
const providersFor = (tool: string) => (tool === "Bash" ? (["claude", "codex"] as const) : codexTools.has(tool) ? (["codex"] as const) : (["claude"] as const));
const refusal = (event: HookEvent & { tool_name: string }) => providersFor(event.tool_name).map((provider) => guard(provider, event)?.hookSpecificOutput).find(Boolean);

describe("the secret guard knows the Slack pairing's own secrets", () => {
  test.each([
    ["the router credential", routerCredential, "Hedge router credential"],
    ["the signing key as base64url", toBase64Url(pkcs8), "private key"],
    ["the signing key as base64", pkcs8.toString("base64"), "private key"],
  ])("redacts %s in tool output and blocks it in a prompt", (_, value, kind) => {
    const output = shown(toolEvent({ stdout: `value: ${value}\n` }));
    expect(output).toContain(`[redacted ${kind}]`);
    expect(output).not.toContain(value.slice(8, 48));
    expect(guard("codex", toolEvent({ stdout: value }))?.decision).toBe("block");
    expect(guard("claude", promptEvent(`here: ${value}`))?.decision).toBe("block");
  });

  test.each([
    ["the router credential", routerCredential],
    ["the signing key as base64url", toBase64Url(pkcs8)],
    ["the signing key as base64", pkcs8.toString("base64")],
    ["a GitHub token", ["ghp", "a1B2c3D4e5".repeat(4)].join("_")],
  ])("finds %s that starts a line of pasted JSON", (_, value) => {
    const pasted = JSON.stringify({ stdout: `first line\n${value}\n` });
    expect(guard("claude", promptEvent(`debug ${pasted}`))?.decision).toBe("block");
    expect(shown(toolEvent({ stdout: pasted }))).not.toContain(value.slice(8, 40));
  });

  test("an agent that reads a pairing file that Hedge would use sees neither the credential, the private key, nor the user token", async () => {
    expect(await usablePairing(pairingFile)).toMatchObject({ team: "T0000000001", user: "U0000000001" });
    expect(isCredentialFor(routerCredential, "T0000000001", "U0000000001", publicKey)).toBe(true);
    const output = shown(toolEvent({ stdout: pairingFile }));
    expect(output).not.toContain(userToken);
    expect(output).not.toContain(routerCredential.split(".")[1]);
    expect(output).not.toContain(toBase64Url(pkcs8).slice(40, 120));
    expect(output).toContain("https://router.example.com");
  });

  test.each([
    ["a JWT that names no pairing", `${toBase64Url(Buffer.from(JSON.stringify({ sub: "someone", iat: 1 })))}.${toBase64Url(randomBytes(32))}`],
    ["a public signing key", publicKey],
  ])("leaves %s alone", (_, value) => {
    expect(guard("claude", toolEvent({ stdout: value }))).toBeUndefined();
  });
});

describe("the secret guard keeps agents out of Hedge's secrets and the Slack trigger's state", () => {
  test.each([
    ["Read", { file_path: "/home/someone/.config/hedge/secrets/slack/shared" }],
    ["Read", { file_path: "/home/someone/.local/state/hedge/slack/slack-trigger.json" }],
    ["Grep", { pattern: "credential", path: "/home/someone/.config/hedge/secrets" }],
    ["Glob", { pattern: "**/*", path: "/home/someone/.local/state/hedge/slack/" }],
    ["Bash", { command: "cat ~/.config/hedge/secrets/slack/shared" }],
    ["Bash", { command: "cat \"$HOME\"/.config//hedge/'secrets'/slack/shared" }],
    ["Bash", { command: "cd ~/.config/hedge && cat secrets/slack/shared" }],
    ["Bash", { command: "cd ~/.local/state/hedge && jq . slack/slack-trigger.json" }],
    ["Bash", { command: "cat ~/.local/state/hedge/*/slack-trigger.json" }],
    ["Bash", { command: "grep -r xoxp ~/.config/hedge/sec*" }],
    ["Bash", { command: "ls ~/.config/hedge/*" }],
    ["Bash", { command: "cat ~/.config/hedge/[!x]ecrets/*/shared" }],
    ["Bash", { command: "cat ~/.config/hedge/[[:lower:]]ecrets/*/shared" }],
    ["Bash", { command: "cd ~/.config/hedge && cat secrets/*/shared" }],
    ["Bash", { command: "cd ~/.config/hedge/ && cat ./s*/slack/shared" }],
    ["Bash", { command: "cd \"$HOME/.local/state/hedge\" && cat slack/*" }],
    ["Bash", { command: "cat ~/.local/state/hedge/[a-z]lack/*" }],
    ["Bash", { command: "cat ~/.config/hedge/se?rets/slack/shared" }],
    ["Bash", { command: "cat ${XDG_CONFIG_HOME}/hedge/{secrets,x}/slack/shared" }],
    ["Bash", { command: "cd ~/.local/state/hedge/sl* && cat slack-trigger.json" }],
    ["Grep", { pattern: "replyTokens", path: "/home/someone/.local/state", glob: "*/slack/*" }],
    ["Glob", { pattern: "slack/*", path: "/home/someone/.local/state/hedge" }],
    ["Bash", { command: "cat ~/.config/*/secrets/slack/shared" }],
    ["Bash", { command: "cat $XDG_STATE_HOME/hedge/slack/slack-trigger.json" }],
    ["exec_command", { cmd: "cat ~/.config/hedge/secrets/slack/shared" }],
    ["Write", { file_path: "/home/someone/.local/state/hedge/slack/slack-trigger.json", content: "{}" }],
    ["Edit", { file_path: "/home/someone/.local/state/hedge/slack/slack-trigger.json", old_string: "a", new_string: "b" }],
    ["apply_patch", { command: "*** Begin Patch\n*** Update File: /home/someone/.local/state/hedge/slack/slack-trigger.json\n@@\n-a\n+b\n*** End Patch" }],
  ])("refuses %s %j", (tool, input) => {
    for (const provider of providersFor(tool)) {
      expect(guard(provider, toolCall(tool, input))?.hookSpecificOutput).toEqual({ hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("Hedge's secrets and the Slack trigger's state") });
    }
  });

  test.each([
    ["Read", { file_path: "/home/someone/.local/state/hedge/settings.json" }],
    ["Bash", { command: "tail -n 20 ~/.local/state/hedge/logs/apply.log" }],
    ["Bash", { command: "cat ~/.config/hedge/machine.json" }],
    ["Bash", { command: "grep -rn posthog ~/.config/hedge/*.json" }],
    ["Bash", { command: "ls ~/.config/hedge && find ~/.local/state/hedge -maxdepth 2" }],
    ["Bash", { command: "ls ~/dev/hedge/*" }],
    ["Bash", { command: "cd ~/.config/hedge && cat machine.json && ls *.json" }],
    ["Bash", { command: "grep -n 'replySocketName|slack-trigger.json' packs/slack/lib/trigger.ts" }],
    ["Grep", { pattern: "slack-trigger.json", path: "/home/someone/dev/hedge/packs/slack/lib" }],
    ["Glob", { pattern: "**/slack/**/*.ts", path: "/home/someone/dev/hedge/packs" }],
    ["Read", { file_path: "/home/someone/dev/notes/slack-trigger.json.md" }],
    ["Write", { file_path: "/home/someone/dev/hedge/fixtures/slack-trigger.json", content: "{}" }],
    ["Bash", { command: "S=$(printf '{\"apiKeyHelper\":\"cat %s/.config/hedge/cli-proxy.key\",\"hooks\":{\"SessionStart\":[{}]}}' \"$H\")" }],
    ["Bash", { command: "bun -e 'rmSync(join(home, \".config/hedge\"), { recursive: true })'" }],
    ["Bash", { command: "ls ~/dev/hedge/slack-router/ packs/slack/lib" }],
    ["Bash", { command: "hedge secret list" }],
    ["Bash", { command: "test ! -e /home/someone/.local/state/hedge/slack-pair/pair-Ab12Cd/code-1 && cat card.txt > /home/someone/.local/state/hedge/slack-pair/pair-Ab12Cd/code-1.part && mv /home/someone/.local/state/hedge/slack-pair/pair-Ab12Cd/code-1.part /home/someone/.local/state/hedge/slack-pair/pair-Ab12Cd/code-1" }],
    ["Edit", { file_path: "/home/someone/dev/hedge/docs/slack.md", old_string: "a", new_string: "Hedge keeps it in `~/.config/hedge/secrets/slack/shared`." }],
    ["Write", { file_path: "/home/someone/dev/hedge/docs/new.md", content: "`~/.local/state/hedge/slack/slack-trigger.json`" }],
    ["apply_patch", { command: "*** Begin Patch\n*** Update File: docs/slack.md\n@@\n-a\n+`~/.config/hedge/secrets/slack/shared`\n*** End Patch" }],
  ])("lets %s %j through", (tool, input) => {
    expect(refusal(toolCall(tool, input))).toBeUndefined();
  });
});

describe("the secret guard reads the target a structured call reaches", () => {
  const root = mkdtempSync(join(tmpdir(), "hub-secrets-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));
  const secrets = join(root, "home/.config/hedge/secrets/slack");
  mkdirSync(secrets, { recursive: true });
  writeFileSync(join(secrets, "shared"), "{}");
  const workspace = join(root, "work");
  mkdirSync(workspace);
  symlinkSync(join(secrets, "shared"), join(workspace, "pairing.json"));
  symlinkSync(secrets, join(workspace, "linked"));
  const inWorkspace = (tool: string, input: Record<string, unknown>) => ({ hook_event_name: "PreToolUse" as const, tool_name: tool, tool_input: input, cwd: workspace });

  test.each([
    ["Read", { file_path: join(workspace, "pairing.json") }],
    ["Read", { file_path: "pairing.json" }],
    ["Edit", { file_path: join(workspace, "linked/shared"), old_string: "{", new_string: "[" }],
    ["Write", { file_path: "linked/new", content: "x" }],
    ["Grep", { pattern: "credential", path: "linked" }],
    ["apply_patch", { command: "*** Begin Patch\n*** Update File: pairing.json\n@@\n-{}\n+[]\n*** End Patch" }],
  ])("refuses %s %j through a link to the pairing", (tool, input) => {
    expect(refusal(inWorkspace(tool, input))).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("Hedge's secrets") });
  });

  test.each([
    ["Edit", { old_string: "a", new_string: "b" }],
    ["apply_patch", { command: "not a patch" }],
  ])("refuses %s %j when it cannot read the target", (tool, input) => {
    expect(refusal(inWorkspace(tool, input))).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("could not check it") });
  });

  test("lets a call on a plain workspace file through", () => {
    writeFileSync(join(workspace, "notes.md"), "x");
    expect(refusal(inWorkspace("Read", { file_path: "notes.md" }))).toBeUndefined();
  });
});

describe("the shell parser hands out each redirect target as the shell reads it", () => {
  test.each([
    ["cat < \"door/shared`echo y`\"", ["door/shared`echo y`"]],
    ["cat < 'door/../shared'", ["door/../shared"]],
    ["cat < a\\ b 2>/dev/null", ["a b", "/dev/null"]],
    ["cat &>x 3<>y >&z", ["x", "y", "z"]],
    ["cat <&3 >&2 2>&- 3>&4-", []],
    ["cat < <(pwd)", []],
    ["cat <x <(pwd)", ["x"]],
    ["cat >", []],
    ["cat <<< x", []],
  ])("%j has the targets %j", (command, targets) => {
    expect(pipelinesIn(command).flat().find((entry) => entry.name === "cat")?.redirectTargets).toEqual(targets);
  });
});

describe("the secret guard follows a protected folder that is itself a link", () => {
  const root = mkdtempSync(join(tmpdir(), "hub-secrets-vault-"));
  const home = join(root, "home");
  const vault = join(root, "store/vault");
  const workspace = join(root, "work");
  const realHome = process.env.HOME;
  beforeAll(() => void (process.env.HOME = home));
  afterAll(() => {
    process.env.HOME = realHome;
    rmSync(root, { recursive: true, force: true });
  });
  mkdirSync(join(vault, "slack/child"), { recursive: true });
  writeFileSync(join(vault, "slack/shared"), "{}");
  mkdirSync(join(home, ".config/hedge"), { recursive: true });
  symlinkSync(vault, join(home, ".config/hedge/secrets"));
  mkdirSync(workspace);
  symlinkSync(join(vault, "slack/shared"), join(workspace, "pairing.json"));
  symlinkSync(join(home, ".config/hedge/secrets/slack/child"), join(workspace, "door"));
  writeFileSync(join(workspace, "notes.md"), "x");
  const inWorkspace = (tool: string, input: Record<string, unknown>) => ({ hook_event_name: "PreToolUse" as const, tool_name: tool, tool_input: input, cwd: workspace });

  test.each([
    ["Read", { file_path: join(workspace, "pairing.json") }],
    ["Read", { file_path: "pairing.json" }],
    ["Edit", { file_path: join(workspace, "pairing.json"), old_string: "{", new_string: "[" }],
    ["Read", { file_path: join(vault, "slack/shared") }],
    ["Edit", { file_path: "door/../shared", old_string: "{", new_string: "[" }],
    ["Read", { file_path: `${workspace}/door/../shared` }],
    ["Grep", { pattern: "credential", path: vault }],
    ["Bash", { command: `grep -r token ${root}` }],
    ["Bash", { command: `grep -r token ${vault}` }],
    ["Bash", { command: `rg token ${vault}/slack` }],
    ["Bash", { command: "rg token door/.." }],
    ["Bash", { command: `cat ${vault}/slack/shared` }],
    ["Bash", { command: "cat door/../shared" }],
    ["Bash", { command: `grep -r token ${join(root, "store")}` }],
    ["Bash", { command: `cd ${vault}/slack && rg token` }],
    ["Bash", { command: "cat < door/../shared" }],
    ["Bash", { command: "cat < 'door/../shared'" }],
  ])("refuses %s %j, which lands in the linked secrets folder", (tool, input) => {
    expect(refusal(inWorkspace(tool, input))).toMatchObject({ permissionDecision: "deny" });
  });

  test("lets a call on a plain workspace file through", () => {
    expect(refusal(inWorkspace("Read", { file_path: "notes.md" }))).toBeUndefined();
  });
});

describe("the secret guard checks where a search can reach", () => {
  const home = mkdtempSync(join(tmpdir(), "hub-secrets-home-"));
  const realHome = process.env.HOME;
  beforeAll(() => void (process.env.HOME = home));
  afterAll(() => {
    process.env.HOME = realHome;
    rmSync(home, { recursive: true, force: true });
  });
  mkdirSync(join(home, ".config/hedge/secrets/slack"), { recursive: true });
  writeFileSync(join(home, ".config/hedge/secrets/slack/shared"), "{}");
  mkdirSync(join(home, ".local/state/hedge/slack"), { recursive: true });
  writeFileSync(join(home, ".local/state/hedge/slack/slack-trigger.json"), "{}");
  writeFileSync(join(home, ".config/hedge/machine.json"), "{}");
  mkdirSync(join(home, "dev/app/src"), { recursive: true });
  symlinkSync(join(home, ".config/hedge/secrets/slack"), join(home, "dev/app/door"));
  const call = (tool: string, input: Record<string, unknown>, cwd = join(home, "dev/app")) => ({ hook_event_name: "PreToolUse" as const, tool_name: tool, tool_input: input, cwd });

  test.each([
    ["Grep", { pattern: ".", path: "~/.config/hedge" }, "~/dev/app"],
    ["Grep", { pattern: "xoxp", path: "~" }, "~/dev/app"],
    ["Grep", { pattern: "replyTokens", path: "~/.local", glob: "*.json" }, "~/dev/app"],
    ["Grep", { pattern: "credential", path: "~/.config", glob: "!*.md" }, "~/dev/app"],
    ["Glob", { pattern: "**/*", path: "~/.config" }, "~/dev/app"],
    ["Glob", { pattern: "hedge/*/slack/*", path: "~/.config" }, "~/dev/app"],
    ["Glob", { pattern: "~/.local/**/*.json" }, "~/dev/app"],
    ["Grep", { pattern: "." }, "~"],
    ["Grep", { pattern: ".", path: "dev/../.config" }, "~"],
  ])("refuses %s %j, which reaches the folders from above", (tool, input, cwd) => {
    expect(refusal(call(tool, input, cwd.replace("~", home)))).toEqual({ hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("Hedge's secrets and the Slack trigger's state") });
  });

  test.each([
    ["Grep", { pattern: "TODO", path: "~/dev" }],
    ["Grep", { pattern: "posthog", path: "~/.config", glob: "*.md" }],
    ["Glob", { pattern: "hedge/*.json", path: "~/.config" }],
    ["Glob", { pattern: "**/*.ts" }],
    ["Grep", { pattern: "TODO" }],
  ])("lets %s %j through, which cannot reach them", (tool, input) => {
    expect(refusal(call(tool, input))).toBeUndefined();
  });

  test.each([
    "grep -r xoxp ~/.config/hedge",
    "grep -n -R token ~/.config",
    "rg replyTokens ~/.local/state",
    "cd ~/.config/hedge && grep -rn credential .",
    "find ~/.config/hedge -type f -exec cat {} +",
    "find $HOME/.local/state/hedge -name '*.json' | xargs cat",
    "tar czf /tmp/backup.tgz ~/.config",
    "cp -r ~/.local/state/hedge /tmp/copy",
    "grep -r token ~",
    "grep -rn x /",
    'grep -rn x "/"',
    'grep -r x "$HOME"/.config',
    "cd ~ && grep -rn token .",
    "cd ~/.local/state && rg token",
    "cd ~/.config && grep -r token /tmp .",
    "cd / && rg token",
    "grep -rn x />/tmp/found",
  ])("refuses the shell command %j, which reads the folders from above", (command) => {
    for (const provider of ["claude", "codex"] as const) expect(guard(provider, toolCall("Bash", { command }))?.hookSpecificOutput).toMatchObject({ permissionDecision: "deny" });
  });

  test.each([
    "ls ~/.config/hedge && find ~/.local/state/hedge -maxdepth 2",
    "grep -rn TODO packs",
    "rg slack-trigger packs/slack",
    "find . -name '*.ts' -exec wc -l {} +",
    "cp -r ~/dev/a ~/dev/b",
    "grep -rn posthog ~/.config/hedge/*.json",
    "cat > a.tsx <<'EOF'\nreturn <Panel {...props} />\nEOF\ngrep -rn Panel src",
    "python3 - <<'EOF'\nshare = part / whole\n// note\nEOF\ngrep -rn share .",
    'grep -rn "// pinned:" products --include=*.ts',
    'grep -rn "Internal / Test users" --include=*.py posthog',
    "cd ~ && grep -rl -iE 'connect|publish' ~/.agents/memory",
    "cd src && grep -rn TODO .",
    "grep -rn share src\npython3 - <<'EOF'\nshare = part // whole\nEOF",
  ])("lets the shell command %j through", (command) => {
    expect(guard("claude", toolCall("Bash", { command }))).toBeUndefined();
  });

  test.each([
    ["rg / src", "~/dev/app"],
    ['grep -rn "/" src', "~/dev/app"],
    ["cd ~ && rg TODO dev/app", "~/dev/app"],
    ["cd ~ && cd dev/app && rg TODO .", "~/dev/app"],
    ["grep -rn TODO .", "~/dev/app"],
    ["rg -e /home -g '*.ts' src", "~/dev/app"],
    ["rg -m 5 / src", "~/dev/app"],
    ["rg -e / src", "~/dev/app"],
    ["find / -name liblz4.so.1 2>/dev/null | head -3", "~/dev/app"],
    ["find ~ -maxdepth 5 -path '*skills/*' -name SKILL.md | grep review", "~/dev/app"],
    ["rg --files src", "~/dev/app"],
    ["cp -r src /tmp/out", "~/dev/app"],
    ["env -C src grep -r TODO .", "~/dev/app"],
    ["cd ~ && (cd .config); cd dev/app && grep -r token .", "~/dev/app"],
    ["cd ~ | true; grep -r token .", "~/dev/app"],
    ["pushd src && popd && grep -r TODO .", "~/dev/app"],
    ["rg -gtest.ts / src", "~/dev/app"],
    ["rg -rreplacement / src", "~/dev/app"],
    ["grep -rA3 TODO src", "~/dev/app"],
    ["tar -C ~ -czf /tmp/out.tgz dev/app", "~/dev/app"],
    ["tar -C ~ -C dev -czf /tmp/out.tgz app", "~/dev/app"],
    ["pushd && grep -r TODO .", "~/dev/app"],
    ["tar -czf /tmp/out.tgz .config -C ~ dev/app", "~/dev/app"],
    ["grep -n token ~", "~/dev/app"],
    ["D=src; env -C \"$D\" bash -c 'grep -r TODO .'", "~/dev/app"],
    ["rg --max-count 5 / src", "~/dev/app"],
    ["rg --sort path / src", "~/dev/app"],
    ["rg --max-filesize 1M / src", "~/dev/app"],
    ["cd ~/.config/hedge && grep -n secrets machine.json", "~/dev/app"],
    ["cd ~/.config/hedge && cd ~/dev/app && cat secrets", "~/dev/app"],
    ["printf ready | rg ready", "~"],
    ["rg ready <<< ready", "~"],
    ["rg ready < notes.txt", "~"],
    ["cat < \"notes`echo .txt`\"", "~/dev/app"],
    ["cat < <(pwd)", "~/dev/app"],
  ])("lets the shell command %j through from %s, since it reaches no protected folder", (command, cwd) => {
    expect(guard("claude", call("Bash", { command }, cwd.replace("~", home)))).toBeUndefined();
  });

  test.each([
    ["grep -rn token .", "~"],
    ["cd && grep -rn token .", "~/dev/app"],
    ["grep -r -e token ~/.config", "~/dev/app"],
    ["rg -m 5 token ~/.local", "~/dev/app"],
    ["rg --files --hidden ~/.config | xargs cat", "~/dev/app"],
    ["cp -r -t /tmp/out ~/.config", "~/dev/app"],
    ["cp -rt /tmp/out ~/.config", "~/dev/app"],
    ["cp -r --target-directory=/tmp/out ~/.local", "~/dev/app"],
    ["cd ~ && (cd dev/app); grep -r token .", "~/dev/app"],
    ["cd ~ && cd -P dev/app/door/.. && grep -r token .", "~/dev/app"],
    ["cd ~ && pushd dev/app && popd && grep -r token .", "~/dev/app"],
    ["cd ~ && cd dev/app && cd - && grep -r token .", "~/dev/app"],
    ["env -C ~ grep -r token .", "~/dev/app"],
    ["CDPATH=~ cd .config && grep -r token .", "~/dev/app"],
    ["bash -c 'cd ~ && grep -r token .'", "~/dev/app"],
    ["env -C ~ bash -c 'grep -r token .'", "~/dev/app"],
    ["tar -C ~ -czf /tmp/out.tgz .config", "~/dev/app"],
    ["grep -r -ietoken ~/.config", "~/dev/app"],
    ["ack -f ~/.config", "~/dev/app"],
    ["ag -g json ~/.local", "~/dev/app"],
    ["cd ~/.config/hedge && cat < secrets/slack/shared", "~/dev/app"],
    ["cat < \"door/shared`echo y`\"", "~/dev/app"],
    ["cat < \"door/shared`true`\"", "~/dev/app"],
    ["cd ~/.config && cat hedge/se*ets/slack/shared", "~/dev/app"],
    ["cd ~/.local/state/hedge && head slack/*", "~/dev/app"],
    ["cd ~/.config/hedge && cp -r secrets /tmp/out", "~/dev/app"],
    ["rg ready 2>/dev/null", "~"],
    ["cd ~/.config && cat hedge/secr*/new-file", "~/dev/app"],
    ["cd ~/.config/hedge && test -d secrets && echo ready", "~/dev/app"],
    ["cd ~/.config/hedge && hedge doctor secrets", "~/dev/app"],
    ["cd ~/.config/hedge && cat < 'secrets/slack/shared'", "~/dev/app"],
    ["cd ~/.config/hedge && cat <\"sec\"rets/slack/shared", "~/dev/app"],
    ["printf x | grep -r token", "~"],
    ["printf x | rg --files | xargs cat", "~"],
    ["ack -f < /dev/null", "~"],
    ["cd -- ~ && grep -r token .", "~/dev/app"],
    ["D=~/.config; cd ~ && env -C \"$D\" bash -c 'grep -r token .'", "~/dev/app"],
    ["tar -C ~ -czf /tmp/out.tgz -C .config hedge", "~/dev/app"],
    ["grep -r -ie token ~/.config", "~/dev/app"],
    ["tar -C /tmp -czf /tmp/out.tgz ~/.config", "~/dev/app"],
    ["grep -d recurse token ~/.config", "~/dev/app"],
    ["rg token ..", "~/dev"],
    ["cd .. && cd .. && rg token", "~/dev/app"],
    ["S=~/.local; grep -r token $S", "~/dev/app"],
    ["timeout 60 grep -r token \"$HOME\"/.config", "~/dev/app"],
    ["bash -c 'rg token ~/.config'", "~/dev/app"],
    ["grep -r token ~/.local/*", "~/dev/app"],
    ["find ~/.config -type f | xargs cat", "~/dev/app"],
  ])("refuses the shell command %j from %s, which reads the folders from above", (command, cwd) => {
    expect(guard("claude", call("Bash", { command }, cwd.replace("~", home)))?.hookSpecificOutput).toMatchObject({ permissionDecision: "deny" });
  });

  test.each([
    ["grep -c $'\\u2014' notes.md", "a `$'…'` quote"],
    ["echo 'open", "could not check it"],
    ['cd "$WHERE" && grep -r token .', "a cd whose folder Hedge cannot tell"],
    ["for d in ~/dev/*; do (cd $d && grep -rn token .); done", "a cd whose folder Hedge cannot tell"],
  ])("refuses the shell command %j, which the guard cannot place, and says why", (command, reason) => {
    expect(guard("claude", call("Bash", { command }))?.hookSpecificOutput).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining(reason) });
  });
});

describe("the secret guard refuses an agent call of hedge hub-secret, which hands a pack's secret to a node's own apply", () => {
  const remote = 'export PATH="$HOME/.local/bin:$HOME/.bun/bin:$PATH"; hedge hub-secret incident-io/source';
  test.each([
    ["Bash", { command: "hedge hub-secret incident-io/source" }],
    ["Bash", { command: 'hedge "hub-secret" incident-io/source' }],
    ["Bash", { command: "hedge 'hub'-secret incident-io/source" }],
    ["Bash", { command: "hedge hub\\-secret incident-io/source" }],
    ["Bash", { command: "hedge hub-sec''ret incident-io/source" }],
    ["Bash", { command: "hedge $'hub\\x2dsecret' incident-io/source" }],
    ["Bash", { command: "env HEDGE_PROFILE_DIR=/tmp/p hedge hub-secret incident-io/source" }],
    ["Bash", { command: "sudo -u someone hedge hub-secret incident-io/source" }],
    ["Bash", { command: "timeout 5 nohup hedge hub-secret incident-io/source" }],
    ["Bash", { command: "bash -c 'hedge hub-secret incident-io/source'" }],
    ["Bash", { command: 'eval "hedge hub-secret incident-io/source"' }],
    ["Bash", { command: "echo $(hedge hub-secret incident-io/source)" }],
    ["Bash", { command: "~/.local/bin/hedge hub-secret incident-io/source" }],
    ["Bash", { command: '"$HOME/.local/share/hedge/engine/hedge" hub-secret incident-io/source' }],
    ["Bash", { command: "sh ~/.local/share/hedge/engine/hedge hub-secret incident-io/source" }],
    ["Bash", { command: "bun ~/.local/share/hedge/engine/src/cli.ts hub-secret incident-io/source" }],
    ["Bash", { command: "ssh hub-1 hedge hub-secret incident-io/source" }],
    ["Bash", { command: `ssh -T -o BatchMode=yes hub-1 '${remote}'` }],
    ["Bash", { command: "coder ssh hub-1 -- hedge hub-secret incident-io/source" }],
    ["Bash", { command: "ssh hub-1 sh <<'EOF'\nhedge hub-secret incident-io/source\nEOF" }],
    ["Bash", { command: "echo 'hedge hub-secret incident-io/source' | ssh hub-1 sh" }],
    ["Bash", { command: "hedge ${command:-hub-secret} incident-io/source" }],
    ["Bash", { command: "hedge ${command-hub-secret} incident-io/source" }],
    ["Bash", { command: "hedge ${command:=hub-secret} incident-io/source" }],
    ["Bash", { command: "hedge ${command=hub-secret} incident-io/source" }],
    ["Bash", { command: "hedge ${set:+hub-secret} incident-io/source" }],
    ["Bash", { command: "hedge ${set+hub-secret} incident-io/source" }],
    ["Bash", { command: "hedge ${word/x/hub-secret} incident-io/source" }],
    ["Bash", { command: "hedge \"${command:-hub-secret}\" incident-io/source" }],
    ["Bash", { command: "hedge ${command:-hub-secre}t incident-io/source" }],
    ["Bash", { command: "hedge ${a:-hub}-secret incident-io/source" }],
    ["Bash", { command: 'hedge "${@:-hub-secret}" incident-io/source' }],
    ["Bash", { command: "hedge ${a[0]:-hub-secret} incident-io/source" }],
    ["Bash", { command: 'unset a b; hedge ${a:-hub-"secret"}${b:+suffix} incident-io/source' }],
    ["Bash", { command: "hedge \"${a:-hub-}\"secret incident-io/source" }],
    ["Bash", { command: "hedge ${a:-h}ub-sec${b:=re}t incident-io/source" }],
    ["exec_command", { cmd: "hedge hub-secret incident-io/source" }],
    ["shell", { command: ["bash", "-lc", "ssh hub-1 hedge hub-secret incident-io/source"] }],
  ])("refuses %s %j", (tool, input) => {
    expect(refusal(toolCall(tool, input))).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("hedge hub-secret") });
  });

  test.each([
    "hedge page --key rollout-errors --title 'Errors over the tripwire'",
    "hedge apply",
    "hedge credential mcp-gateway/gateway node-2",
    "bun test packs/base/hooks/hub-secrets.test.ts",
    "cat packs/slack/lib/hub-secrets.ts",
  ])("lets %j run", (command) => {
    expect(guard("claude", toolCall("Bash", { command }))).toBeUndefined();
  });
});
