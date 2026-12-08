import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withoutCredentials } from "../credentials.ts";
import { approvalIn, knownLedger, type ApprovalRow, type HubLedgerOptions, type KnownLedger } from "./approval-ledger.ts";
import { loadPacks } from "./manifest.ts";
import { fetchDestination, fetchedAsNamed, isFullCommitSha, normalizeRepoKey, validateRemoteRepo, validateSourceDirectory } from "./source-policy.ts";
import { materializeVerifiedSource, quarantinedFetch, treeDigest, verifiedSourceDir, verifyMaterializedSource, type Verified } from "./source-stage.ts";
import { branchRef, cachedSource, commitOnBranch, fetchSource, loadedCommit, type Clock } from "./sources.ts";
import type { FetchedSource, ProfileSource, SourceOrigin, SourceRef, TrustClass } from "./types.ts";

export type ExemptSources = { defaults: SourceRef[]; teams: SourceRef[]; profile?: ProfileSource };
export type SourceGate = { home: string; exempt: ExemptSources; hub?: HubLedgerOptions; fetch: boolean; clock?: Clock; env?: Record<string, string | undefined>; tempRoot?: string };
export type Vouch = (origin: SourceOrigin) => Promise<{ ok: true; dir?: string } | { ok: false; reason: string }>;

const branchOf = (ref: string) => ref.replace(/^refs\/heads\//, "");
const sameRepo = (first: string, second: string) => normalizeRepoKey(first) === normalizeRepoKey(second) && fetchDestination(first) === fetchDestination(second);

export function trustClassOf(ref: SourceRef, exempt: ExemptSources): Exclude<TrustClass, "engine"> {
  if (!fetchedAsNamed(ref.repo)) return "third-party";
  if (exempt.defaults.some((known) => sameRepo(known.repo, ref.repo) && known.ref.toLowerCase() === ref.ref.toLowerCase())) return "default";
  if (isFullCommitSha(ref.ref)) return "third-party";
  const branch = branchOf(ref.ref);
  if (exempt.profile?.destination && fetchDestination(ref.repo) === exempt.profile.destination && normalizeRepoKey(ref.repo) === exempt.profile.repoKey && branch === exempt.profile.branch) return "profile";
  if (exempt.teams.some((team) => sameRepo(team.repo, ref.repo) && branchOf(team.ref) === branch)) return "team";
  return "third-party";
}

export function pinnedTeamBranch(ref: SourceRef, exempt: ExemptSources): string | undefined {
  if (!fetchedAsNamed(ref.repo) || !isFullCommitSha(ref.ref)) return undefined;
  const team = exempt.teams.find((known) => sameRepo(known.repo, ref.repo) && !isFullCommitSha(known.ref));
  return team && branchOf(team.ref);
}

export async function gatedSource(ref: SourceRef, cacheRoot: string, gate: SourceGate): Promise<FetchedSource> {
  const source = await sourceOf(ref, cacheRoot, gate);
  if (!("error" in source)) return source;
  const error = withoutCredentials(source.error);
  return { ...source, error: source.gated ? error.replace(/\s*[\r\n\u2028\u2029]+\s*/g, " ") : error };
}

export async function effectiveTrustClass(ref: SourceRef, exempt: ExemptSources, cacheRoot: string): Promise<Exclude<TrustClass, "engine">> {
  const trustClass = trustClassOf(ref, exempt);
  const branch = trustClass === "third-party" ? pinnedTeamBranch(ref, exempt) : undefined;
  return branch && (await commitOnBranch(ref, branch, cacheRoot, false)).state === "on" ? "team" : trustClass;
}

async function sourceOf(ref: SourceRef, cacheRoot: string, gate: SourceGate): Promise<FetchedSource> {
  const trustClass = trustClassOf(ref, gate.exempt);
  if (trustClass !== "third-party") return exempt(ref, trustClass, cacheRoot, gate);
  const branch = pinnedTeamBranch(ref, gate.exempt);
  if (!branch) return thirdParty(ref, cacheRoot, gate);
  const onBranch = await commitOnBranch(ref, branch, cacheRoot, gate.fetch, gate.clock);
  if (onBranch.state === "on") return exempt(ref, "team", cacheRoot, gate);
  if (onBranch.state === "unknown") return { ref, error: `Hedge loads none of ${ref.name}: ${onBranch.say}` };
  return held(ref, repoKeyOf(ref), `Hedge holds ${ref.name}: ${onBranch.say}. Pin a commit on ${branch}`);
}

function repoKeyOf(ref: SourceRef): string {
  const remote = validateRemoteRepo(ref.repo);
  return remote.ok ? remote.repoKey : normalizeRepoKey(ref.repo);
}

async function exempt(ref: SourceRef, trustClass: Exclude<TrustClass, "third-party" | "engine">, cacheRoot: string, gate: SourceGate): Promise<FetchedSource> {
  const asked = trustClass === "default" ? ref : branchRef(ref);
  const loaded = gate.fetch ? await fetchSource(asked, cacheRoot, undefined, gate.clock) : await cachedSource(asked, cacheRoot, gate.clock);
  if ("error" in loaded) return { ...loaded, ref };
  const commitSha = ((await loadedCommit(asked, cacheRoot)) ?? "").toLowerCase();
  if (isFullCommitSha(ref.ref) && commitSha !== ref.ref.toLowerCase()) return { ref, error: `the cached checkout of ${ref.name} is not ${ref.ref}; run hedge apply` };
  return { ...loaded, ref, origin: { trustClass, repoKey: normalizeRepoKey(ref.repo), commitSha } };
}

const held = (ref: SourceRef, repoKey: string, reason: string): FetchedSource => ({ ref, error: reason, gated: { repoKey } });

async function thirdParty(ref: SourceRef, cacheRoot: string, gate: SourceGate): Promise<FetchedSource> {
  const remote = validateRemoteRepo(ref.repo);
  const repoKey = repoKeyOf(ref);
  if (!remote.ok) return held(ref, repoKey, `Hedge holds ${ref.name}: ${remote.reason}. A source outside your defaults, team, and profile needs a repository Hedge can fetch`);
  if (!isFullCommitSha(ref.ref)) return held(ref, repoKey, `Hedge holds ${ref.name}: ${ref.repo} is not one of your default, team, or profile sources, so it needs a full commit SHA, not ${ref.ref}. Pin it to a commit, then approve it`);
  const commitSha = ref.ref.toLowerCase();
  const approval = await approvalOf(gate, repoKey, commitSha);
  if (!approval.ok) return held(ref, repoKey, `Hedge holds ${ref.name}: ${approval.reason}`);
  if (!approval.row) return held(ref, repoKey, `Hedge holds ${ref.name}: nobody approved ${ref.repo} at ${commitSha.slice(0, 12)}${approval.mirror ? ", as far as this machine's copy of the hub's approvals shows" : ""}. Inspect it with hedge source inspect ${ref.name}, then approve it`);
  const verified = await verifiedCopy(ref, repoKey, commitSha, cacheRoot, gate, approval.row.treeDigest);
  if (!verified.ok) return "outage" in verified ? { ref, error: verified.reason } : held(ref, repoKey, `Hedge holds ${ref.name}: ${verified.reason}`);
  const inspection = await validateSourceDirectory(verified.dir, { inspectedOnly: true });
  if (inspection.outcome === "refused") return held(ref, repoKey, `Hedge holds ${ref.name}: ${inspection.reasons.join("; ")}`);
  if (inspection.card.capability !== approval.row.capability) return held(ref, repoKey, `Hedge holds ${ref.name}: it was approved as ${approval.row.capability}, but its files are ${inspection.card.capability}`);
  try {
    return { ref, dir: verified.dir, packs: await loadPacks(verified.dir), origin: { trustClass: "third-party", repoKey, commitSha } };
  } catch (error) {
    return held(ref, repoKey, `Hedge holds ${ref.name}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const hubReads = new WeakMap<SourceGate, Promise<KnownLedger>>();

function ledgerOf(gate: SourceGate): Promise<KnownLedger> {
  const options = { ...(gate.hub ? { hub: gate.hub } : {}), offline: !gate.fetch };
  if (!gate.hub || !gate.fetch) return knownLedger(gate.home, options);
  const read = hubReads.get(gate) ?? knownLedger(gate.home, options);
  hubReads.set(gate, read);
  return read;
}

async function approvalOf(gate: SourceGate, repoKey: string, commitSha: string): Promise<{ ok: true; row?: ApprovalRow; mirror: boolean } | { ok: false; reason: string }> {
  try {
    return { ok: true, ...approvalIn(await ledgerOf(gate), repoKey, commitSha) };
  } catch (error) {
    return { ok: false, reason: `Hedge could not read the approvals of ${repoKey}, so it loads none of it: ${error instanceof Error ? error.message : String(error)}` };
  }
}

type Copy = { ok: true; dir: string } | { ok: false; reason: string; outage?: true };

async function verifiedCopy(ref: SourceRef, repoKey: string, commitSha: string, cacheRoot: string, gate: SourceGate, approved: string | undefined): Promise<Copy> {
  const present = await verifyMaterializedSource(gate.home, cacheRoot, repoKey, commitSha);
  if (present.ok && fitsApproval(present, approved)) return present;
  const dir = verifiedSourceDir(cacheRoot, repoKey, commitSha);
  if (present.ok) return { ok: false, reason: `${otherFiles(dir)}. Hedge loads none of it and leaves the copy for you to inspect` };
  if (existsSync(dir)) return { ok: false, reason: `its verified copy at ${dir} does not match the approved commit: ${present.reason}. Hedge loads none of it and leaves the copy for you to inspect` };
  if (!gate.fetch) return { ok: false, reason: `its verified copy does not check out: ${present.reason}. Run hedge apply to fetch it` };
  const fetched = await quarantinedFetch(ref.repo, commitSha, gate.tempRoot ?? join(tmpdir(), `hedge-sources-${process.getuid?.() ?? "user"}`), gate.env ? { env: gate.env } : {});
  if (fetched.outcome === "failed") return { ok: false, reason: `could not fetch ${commitSha.slice(0, 12)} of ${ref.repo}: ${fetched.error}`, outage: true };
  if (fetched.outcome === "refused") return { ok: false, reason: fetched.reasons.join("; ") };
  try {
    if (fetched.repoKey !== repoKey || fetched.commitSha !== commitSha) return { ok: false, reason: `${ref.repo} answered with another commit` };
    if (approved !== undefined && treeDigest(fetched.entries) !== approved) return { ok: false, reason: `the files of ${commitSha.slice(0, 12)} differ from the ones that were approved` };
    await materializeVerifiedSource(gate.home, cacheRoot, repoKey, commitSha, fetched.entries);
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  } finally {
    await fetched.cleanup();
  }
  const written = await verifyMaterializedSource(gate.home, cacheRoot, repoKey, commitSha);
  if (!written.ok) return { ok: false, reason: written.reason };
  return fitsApproval(written, approved) ? written : { ok: false, reason: otherFiles(written.dir) };
}

const fitsApproval = (copy: Extract<Verified, { ok: true }>, approved: string | undefined) => approved === undefined || copy.inspectedDigest === approved;
const otherFiles = (dir: string) => `its verified copy at ${dir} holds other files than the ones that were approved`;

export function vouchFor(cacheRoot: string, gate: SourceGate, loaded: SourceOrigin[]): Vouch {
  return async (origin) => {
    if (origin.trustClass !== "third-party") {
      return loaded.some((source) => source.trustClass !== "third-party" && source.repoKey === origin.repoKey) ? { ok: true } : { ok: false, reason: `no loaded ${origin.trustClass} source is ${origin.repoKey}` };
    }
    const approval = await approvalOf(gate, origin.repoKey, origin.commitSha);
    if (!approval.ok) return approval;
    if (!approval.row) return { ok: false, reason: `nobody approved ${origin.repoKey} at ${origin.commitSha.slice(0, 12)}` };
    const verified = await verifyMaterializedSource(gate.home, cacheRoot, origin.repoKey, origin.commitSha);
    if (!verified.ok) return { ok: false, reason: verified.reason };
    if (!fitsApproval(verified, approval.row.treeDigest)) return { ok: false, reason: otherFiles(verified.dir) };
    const inspection = await validateSourceDirectory(verified.dir, { inspectedOnly: true });
    if (inspection.outcome === "refused") return { ok: false, reason: inspection.reasons.join("; ") };
    if (inspection.card.capability !== approval.row.capability) return { ok: false, reason: `it was approved as ${approval.row.capability}, but its files are ${inspection.card.capability}` };
    return { ok: true, dir: verified.dir };
  };
}
