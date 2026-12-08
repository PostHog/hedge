import { afterAll, describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { credentialClaims, issueCredential } from "../../../slack-router/credential.ts";
import { toBase64Url } from "../../../slack-router/wire.ts";
import { guard, type HookEvent } from "./secret-guard.ts";

const routerCredential = issueCredential(randomBytes(32).toString("hex"), credentialClaims({ team: "T0000000001", user: "U0000000001", fingerprint: toBase64Url(randomBytes(32)), generation: 3 }, Date.now()));
const signing = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const pkcs8 = Buffer.from(await crypto.subtle.exportKey("pkcs8", signing.privateKey));
const publicKey = toBase64Url(Buffer.from(await crypto.subtle.exportKey("spki", signing.publicKey)));
const pairingFile = JSON.stringify({ router: "https://router.example.com", team: "T0000000001", user: "U0000000001", credential: routerCredential, signingPrivateKey: toBase64Url(pkcs8) }, null, 2);

const toolEvent = (tool_response: unknown): HookEvent => ({ hook_event_name: "PostToolUse", tool_response });
const promptEvent = (prompt: string): HookEvent => ({ hook_event_name: "UserPromptSubmit", prompt });
const toolCall = (tool_name: string, tool_input: Record<string, unknown>): HookEvent => ({ hook_event_name: "PreToolUse", tool_name, tool_input });
const shown = (event: HookEvent) => JSON.stringify(guard("claude", event)?.hookSpecificOutput);
const refusal = (event: HookEvent) => guard("claude", event)?.hookSpecificOutput;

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
    ["a GitHub token", ["ghp", "a1B2c3D4e5".repeat(4)].join("_")],
  ])("finds %s that starts a line of pasted JSON", (_, value) => {
    const pasted = JSON.stringify({ stdout: `first line\n${value}\n` });
    expect(guard("claude", promptEvent(`debug ${pasted}`))?.decision).toBe("block");
    expect(shown(toolEvent({ stdout: pasted }))).not.toContain(value.slice(8, 40));
  });

  test("an agent that reads the pairing file sees neither the credential nor the private key", () => {
    const output = shown(toolEvent({ stdout: pairingFile }));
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
    ["exec_command", { cmd: ["bash", "-lc", "cat ~/.config/hedge/secrets/slack/shared"] }],
    ["Write", { file_path: "/home/someone/.local/state/hedge/slack/slack-trigger.json", content: "{}" }],
    ["Edit", { file_path: "/home/someone/.local/state/hedge/slack/slack-trigger.json", old_string: "a", new_string: "b" }],
    ["apply_patch", { command: "*** Begin Patch\n*** Update File: /home/someone/.local/state/hedge/slack/slack-trigger.json\n@@\n-a\n+b\n*** End Patch" }],
  ])("refuses %s %j", (tool, input) => {
    for (const provider of ["claude", "codex"] as const) {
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
  const inWorkspace = (tool: string, input: Record<string, unknown>): HookEvent => ({ hook_event_name: "PreToolUse", tool_name: tool, tool_input: input, cwd: workspace });

  test.each([
    ["Read", { file_path: join(workspace, "pairing.json") }],
    ["Read", { file_path: "pairing.json" }],
    ["Edit", { file_path: join(workspace, "linked/shared"), old_string: "{", new_string: "[" }],
    ["Write", { file_path: "linked/new", content: "x" }],
    ["Grep", { pattern: "credential", path: "linked" }],
    ["apply_patch", { command: "*** Begin Patch\n*** Update File: pairing.json\n@@\n-{}\n+[]\n*** End Patch" }],
  ])("refuses %s %j through a link to the pairing", (tool, input) => {
    expect(guard("claude", inWorkspace(tool, input))?.hookSpecificOutput).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("Hedge's secrets") });
  });

  test.each([
    ["Edit", { old_string: "a", new_string: "b" }],
    ["apply_patch", { command: "not a patch" }],
  ])("refuses %s %j when it cannot read the target", (tool, input) => {
    expect(guard("claude", inWorkspace(tool, input))?.hookSpecificOutput).toMatchObject({ permissionDecision: "deny", permissionDecisionReason: expect.stringContaining("could not check it") });
  });

  test("lets a call on a plain workspace file through", () => {
    writeFileSync(join(workspace, "notes.md"), "x");
    expect(guard("claude", inWorkspace("Read", { file_path: "notes.md" }))).toBeUndefined();
  });
});
