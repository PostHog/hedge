import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelRow } from "../../base/lib/models.ts";
import { askModel, sameFamilyRow, type Role } from "./proof-models.ts";

const row: ModelRow = { role: "review", work: "Review", provider: "claude", model: "review-model", effort: "high" };

test("a row of a T3 provider that has no CLI here fails with a cause that names the row", async () => {
  const neon = { ...row, provider: "antigravity", model: "gemini-4-neon" };
  expect(await askModel("reviewer", neon, { prompt: "Review it", cwd: tmpdir() }, { PATH: process.env.PATH }, 10_000)).toEqual({
    ok: false, cause: "hedge proof runs its models with the claude or codex CLI, and the review row names provider antigravity. Give that row a Claude or Codex model.", model: "gemini-4-neon",
  });
});

test.each<[Role, string]>([["judge", "HEDGE_PROOF_JUDGE"], ["reviewer", "HEDGE_PROOF_REVIEWER"]])(
  "a %s session starts without the lane's T3 thread id, and the lane keeps it",
  async (role, command) => {
    const env = { PATH: process.env.PATH, T3CODE_THREAD_ID: "mcp:lane", [command]: 'cat >/dev/null; echo "thread=${T3CODE_THREAD_ID:-none}"' };
    expect(await askModel(role, row, { prompt: "Judge it", cwd: tmpdir() }, env, 10_000)).toMatchObject({ ok: true, text: "thread=none" });
    expect(env.T3CODE_THREAD_ID).toBe("mcp:lane");
  },
);

test("a lean Claude judge gets the key helper of the user's settings, and none when the settings have none", async () => {
  const root = mkdtempSync(join(tmpdir(), "hedge-judge-key-"));
  try {
    const home = join(root, "home");
    const bin = join(root, "bin");
    mkdirSync(join(home, ".claude"), { recursive: true });
    mkdirSync(bin);
    writeFileSync(join(bin, "claude"), `#!/usr/bin/env bun
await Bun.stdin.text();
const argv = process.argv.slice(2);
const at = argv.indexOf("--settings");
const settings = at < 0 ? null : JSON.parse(argv[at + 1]!);
console.log(JSON.stringify({ type: "result", is_error: false, result: JSON.stringify({ settings, model: argv[argv.indexOf("--model") + 1], base: process.env.ANTHROPIC_BASE_URL }) }));
`, { mode: 0o755 });
    const env = { HOME: home, PATH: `${bin}:${process.env.PATH}` };
    const seen = async () => {
      const answer = await askModel("judge", row, { prompt: "Reply with the single word ok.", cwd: root }, env, 10_000);
      if (!answer.ok) throw new Error(answer.cause);
      return JSON.parse(answer.text) as { settings: Record<string, unknown> | null; model: string; base?: string };
    };
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ apiKeyHelper: "fake-proxy-key-helper", env: { ANTHROPIC_BASE_URL: "https://hub.example" } }));
    expect(await seen()).toEqual({ settings: { apiKeyHelper: "fake-proxy-key-helper" }, model: "review-model", base: "https://hub.example" });
    const replaced = await askModel("judge", row, { prompt: "Judge it", cwd: root }, { ...env, HEDGE_PROOF_JUDGE: 'cat >/dev/null; echo "judge-override:$*"' }, 10_000);
    expect(replaced).toMatchObject({ ok: true, text: "judge-override:" });
    writeFileSync(join(home, ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://hub.example" } }));
    expect(await seen()).toEqual({ settings: null, model: "review-model", base: "https://hub.example" });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test.each<[Role, string]>([["reviewer", "danger-full-access"], ["judge", "danger-full-access"]])(
  "a Codex %s runs with the %s sandbox",
  async (role, sandbox) => {
    const root = mkdtempSync(join(tmpdir(), "hedge-codex-sandbox-"));
    try {
      writeFileSync(join(root, "codex"), `#!/usr/bin/env bun
await Bun.stdin.text();
const argv = process.argv.slice(2);
await Bun.write(argv[argv.indexOf("-o") + 1]!, argv[argv.indexOf("-s") + 1]!);
`, { mode: 0o755 });
      const codex: ModelRow = { ...row, provider: "codex" };
      const answer = await askModel(role, codex, { prompt: "Review it", cwd: root }, { HOME: root, PATH: `${root}:${process.env.PATH}` }, 10_000);
      expect(answer).toMatchObject({ ok: true, text: sandbox });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  },
);

test("a Codex reviewer that spent its retries on a 429 and then waits stops as quota exhausted, not at the time limit", async () => {
  const root = mkdtempSync(join(tmpdir(), "hedge-codex-cooldown-"));
  try {
    writeFileSync(join(root, "codex"), `#!/bin/sh
cat >/dev/null
printf '%s\\n' '{"type":"thread.started","thread_id":"thread-1"}' '{"type":"turn.started"}' '{"type":"error","message":"Reconnecting... 1/5 (exceeded retry limit, last status: 429 Too Many Requests)"}'
exec tail -f /dev/null
`, { mode: 0o755 });
    const codex: ModelRow = { ...row, provider: "codex" };
    const env = { HOME: root, PATH: `${root}:${process.env.PATH}`, HEDGE_PROOF_QUOTA_GRACE_MS: "0" };
    expect(await askModel("reviewer", codex, { prompt: "Review it", cwd: root }, env, 2_000)).toEqual({
      ok: false, model: "review-model", cause: 'quota exhausted: no progress after "Reconnecting... 1/5 (exceeded retry limit, last status: 429 Too Many Requests)"',
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a GPT review lens takes the Codex reviewer row, not a row of another T3 provider listed first", () => {
  const antigravity: ModelRow = { role: "review", work: "Review", provider: "antigravity", model: "gemini-4-neon", effort: "high" };
  const codex: ModelRow = { role: "review-codex", work: "Review Claude's code", provider: "codex", model: "gpt-6.2", effort: "high" };
  expect(sameFamilyRow("gpt", { HEDGE_MODELS: JSON.stringify([antigravity, codex]) })).toEqual(codex);
});

test("sameFamilyRow prefers an optional fresh-eyes row matching the author's family", () => {
  const review: ModelRow = { role: "review", work: "Review Claude's code", provider: "codex", model: "gpt-6.1-sol", effort: "high" };
  const reviewCodex: ModelRow = { role: "review-codex", work: "Review GPT's code", provider: "claude", model: "claude-opus-5-5", effort: "high" };
  const freshCodex: ModelRow = { role: "fresh-eyes", work: "Fresh eyes", provider: "codex", model: "gpt-6.3-astra", effort: "high" };
  const freshNonCli: ModelRow = { role: "fresh-eyes", work: "Fresh eyes", provider: "antigravity", model: "gemini-4-neon", effort: "high" };
  const env = { HEDGE_MODELS: JSON.stringify([review, reviewCodex, freshCodex]) };
  expect(sameFamilyRow("gpt", env)).toEqual(freshCodex);
  expect(sameFamilyRow("claude", env)).toEqual(reviewCodex);
  expect(sameFamilyRow("gpt", { HEDGE_MODELS: JSON.stringify([review, reviewCodex, freshNonCli]) })).toEqual(review);
});
