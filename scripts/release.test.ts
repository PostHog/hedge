import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

type Step = { uses?: string; with?: Record<string, unknown>; run?: string };
type Job = { uses?: string; if?: string; environment?: string; steps: Step[] };
const read = (path: string) => Bun.YAML.parse(readFileSync(join(import.meta.dir, "..", ".github", path), "utf8"));
const workflow = (name: string) => (read(`workflows/${name}.yml`) as { jobs: Record<string, Job> }).jobs;
const publish = (read("actions/publish/action.yml") as { runs: { steps: Step[] } }).runs.steps;

test.each(["stable", "nightly"])("only the approved %s job can publish on its channel", (channel) => {
  const stable = channel === "stable";
  const job = workflow("sign-" + channel).publish!;
  expect(job.environment).toBe(stable ? "Release" : undefined);
  expect(job.if).toBe([
    "github.repository == 'PostHog/hedge'",
    "github.ref == 'refs/heads/main'",
    `github.event_name == '${stable ? "workflow_dispatch" : "schedule"}'`,
    `vars.HEDGE_${channel.toUpperCase()}_RELEASES == 'enabled'`,
  ].join(" && "));
  expect(job.steps[0]!.with).toMatchObject({ ref: "${{ job.workflow_sha }}", path: "publisher" });
  expect(job.steps[1]).toMatchObject({ uses: "./publisher/.github/actions/publish", with: { channel, signer: "${{ job.workflow_sha }}" } });
  for (const step of [...job.steps, ...publish]) {
    if (step.uses && !step.uses.startsWith("./")) expect(step.uses).toMatch(/@[a-f0-9]{40}$/);
    if (step.uses?.startsWith("actions/checkout@")) expect(step.with?.["persist-credentials"]).toBe(false);
  }
  const caller = workflow("release");
  const pin = caller.stable!.uses!.split("@")[1]!;
  expect(pin).toMatch(/^[a-f0-9]{40}$/);
  expect(caller[channel]!.uses).toBe(`PostHog/hedge/.github/workflows/sign-${channel}.yml@${pin}`);
});

test("the publisher verifies provenance before creating a release and excludes nightlies from latest", () => {
  const run = publish.at(-1)!.run!;
  expect(run).toContain('gh attestation verify manifest');
  expect(run).toContain('--signer-workflow "PostHog/hedge/.github/workflows/sign-$CHANNEL.yml" --signer-digest "$SIGNER"');
  expect(run).toContain('--source-ref refs/heads/main --source-digest "$GITHUB_SHA" --deny-self-hosted-runners');
  expect(run).toContain('if [[ $CHANNEL == nightly ]]; then flags=(--prerelease --latest=false');
  expect(run.indexOf("gh release create")).toBeGreaterThan(run.indexOf("gh attestation verify"));
});
