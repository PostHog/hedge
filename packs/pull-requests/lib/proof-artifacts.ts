import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { PullRequest, Run } from "./pr-ci.ts";
import { readJson, writeJson, type ProofIdentity, type ProofSummary } from "./proof.ts";
import { at, guardField, type ReceiptReview } from "./proof-receipt.ts";
import { renderWalkthrough } from "./proof-walkthrough.ts";

type ArtifactDocument = { name: string; type: "generic" | "embedded_html"; body: string };
type Artifact = ArtifactDocument & { number: number; commit_oid: string; creator: { id: number } };
type Context = { run: Run; print: (line: string) => void };

function publishTo(head: ProofIdentity, run: Run) {
  const endpoint = `repos/${head.repository}/pulls/${head.pr}/artifacts`;
  const user = run(["gh", "api", "user", "--jq", ".id"]);
  const owner = Number(user.stdout);
  const reason = (result: ReturnType<Run>) => result.stderr.trim().split("\n")[0] || `gh exited ${result.code}`;
  if (user.code || !Number.isSafeInteger(owner) || owner < 1) throw new Error(`Cannot identify the GitHub publisher. ${reason(user)}`);
  function list(): Artifact[] {
    const answer = run(["gh", "api", `${endpoint}?commit_oid=all&per_page=100`, "--paginate", "--slurp"]);
    if (answer.code) throw new Error(`Cannot read PR artifacts. ${reason(answer)}`);
    return (JSON.parse(answer.stdout) as Artifact[][]).flat();
  }
  let artifacts = list();
  const confirmed = new Map<number, ArtifactDocument>();
  return async ({ name, body, type }: ArtifactDocument) => {
    const matches = () => artifacts.filter(item => item.name === name && item.creator.id === owner);
    const [existing] = matches();
    if (existing ? existing.type !== type : artifacts.some(item => item.name === name)) {
      throw new Error(`Cannot replace ${name}. Check its publisher and format on GitHub`);
    }
    const verified = (item: Artifact, doc: ArtifactDocument) => item.creator.id === owner && item.name === doc.name && item.type === doc.type && item.commit_oid === head.commit && item.body === doc.body;
    const doc = { name, type, body };
    let failure = "";
    if (!existing || !verified(existing, doc)) {
      const temp = await mkdtemp(join(tmpdir(), "hedge-artifact-"));
      try {
        const input = join(temp, "report.json");
        await writeFile(input, JSON.stringify({ type, body, commit_oid: head.commit }), { mode: 0o600 });
        const result = run(["gh", "api", `${endpoint}/${encodeURIComponent(name)}`, "--method", "PUT", "--silent", "--input", input]);
        if (result.code) failure = reason(result);
        artifacts = list();
      } finally { await rm(temp, { recursive: true, force: true }); }
    }
    const [item] = matches();
    if (!item || matches().length !== 1 || !Number.isSafeInteger(item.number) || item.number < 1) throw new Error(`GitHub did not confirm ${name}. ${failure || "Check the artifact list"}`);
    confirmed.set(item.number, doc);
    for (const [number, expected] of confirmed) {
      if (!artifacts.some(entry => entry.number === number && verified(entry, expected))) throw new Error(`GitHub did not confirm ${expected.name}. ${failure || "The artifact changed during publication"}`);
    }
    return `https://github.com/${head.repository}/pull/${head.pr}/artifacts/${item.number}`;
  };
}

type Report = {
  head: ProofIdentity; pull: PullRequest; section: string; summary: ProofSummary; gated: boolean;
  reviews: ReceiptReview[]; walkthrough: boolean; directory: string;
};

export async function publishLedger(report: Report, context: Context, check: () => void) {
  const { head, pull, section, summary, gated, reviews, walkthrough, directory } = report;
  const repo = `https://github.com/${head.repository}`;
  const rounds = reviews.map(({ label, commit, counts, findings }) => {
    const known = findings.filter(item => item.answer?.verdict === "known").length;
    const since = commit === head.commit ? "" : ` · [Changes since](${repo}/compare/${commit}...${head.commit})`;
    return `- ${guardField("review label", label)} at [${at(commit)}](${repo}/commit/${commit}) · ${counts.fixed} fixed · ${counts.rejected} rejected · ${known} known · ${counts.unknown - known} other${since}`;
  });
  const landed = pull.state === "merged";
  const snapshot = join(directory, head.commit, "at-review.json");
  const review = landed ? await readJson<string | undefined>(snapshot, undefined) : undefined;
  const gate = !gated ? "No current gate" : summary.code === 0 ? "Gate passed" : "Gate held";
  const phase = landed ? `After merge${pull.mergedAt ? " · " + pull.mergedAt.replace("T", " ").replace("Z", " UTC") : ""}` : "At review";
  const watch = summary.kinds.find(kind => kind.kind === "post-deploy-watch");
  const status = [gate, `judge ${summary.judge.state}`, `post-deploy watch ${watch?.state ?? "not requested"}`].join(" · ");
  const current = [`## ${phase}`, status, section, "### Review rounds", rounds.join("\n") || "No finished review."].join("\n\n");
  const prior = review ?? "## At review\n\nNo pre-merge receipt was saved here for this commit.";
  const body = [`# Proof ledger · ${head.repository}#${head.pr}`, head.commit, current, ...landed ? [prior] : []].join("\n\n");
  const docs: ArtifactDocument[] = [{ name: "Proof ledger", type: "generic", body }];
  if (walkthrough) docs.push({ name: "Walkthrough", type: "embedded_html", body: renderWalkthrough(pull, head, current, landed ? prior : undefined) });
  for (const doc of docs) {
    const file = join(directory, doc.type === "generic" ? "proof-ledger.md" : "walkthrough.html");
    await writeFile(file, doc.body, { mode: 0o600 });
    context.print(`${doc.name}: ${file}`);
  }
  const publish = publishTo(head, context.run);
  const links = new Map<string, string>();
  for (const doc of docs) {
    check();
    const url = await publish(doc);
    if (doc.type === "generic" && !landed) await writeJson(snapshot, current);
    links.set(doc.name, url);
    context.print(`${doc.name}: ${url}`);
  }
  return { url: links.get("Proof ledger")!, links: [...links].map(([name, url]) => `[${name}](${url})`).join(" · ") };
}
