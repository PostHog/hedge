import { isUtf8 } from "node:buffer";
import { readdir, readFile, rm } from "node:fs/promises";
import { isAbsolute, join, normalize, relative, resolve } from "node:path";
import { checkParents } from "../files/install.ts";
import { answeredCap, t3StatePath, t3UserData, verifyAnsweredCard, withT3Session } from "../integrations/t3/index.ts";
import { profileFile } from "../legacy.ts";
import {
  answerHubLedgerCall, appendApproval, appendRevoke, currentRevokeEpoch, knownLedger, StaleEpochError, type ApprovalInput, type HubLedgerOptions, type LedgerOptions,
} from "../pack/approval-ledger.ts";
import { sourceName } from "../pack/manifest.ts";
import { auditSource, escapeUntrustedText, formatUntrustedAuditReport, showUntrusted, showUntrustedLines, type AuditFinding, type AuditOptions } from "../pack/source-audit.ts";
import { effectiveTrustClass, pinnedTeamBranch, type ExemptSources } from "../pack/source-gate.ts";
import {
  approvalQuestion, approveOption, auditRequest, cancelOption, longestQuestion, readInspection, saveInspection, skillFolders, treeDigest, type Inspected, type Inspection,
} from "../pack/source-inspection.ts";
import { inspectStaticSource, isFullCommitSha, isSkillName, readNoFollow, repoHash, requiredSkillNames, validateRemoteRepo, validateSourceDirectory, type CapabilityCard, type SourceFile } from "../pack/source-policy.ts";
import { diffSourceFiles, materializeVerifiedSource, quarantinedFetch, verifiedManifestPath, verifiedSourceDir, verifyMaterializedSource } from "../pack/source-stage.ts";
import { sourceCache } from "../pack/sources.ts";
import type { Plan, ProfileFile, SourceRef } from "../pack/types.ts";
import { saveAnswers } from "../profile/profile.ts";
import { readLedger, referencedThirdParty } from "../reconciler/ledger.ts";
import { readOwners } from "../reconciler/quarantine.ts";
import type { Terminal } from "../setup/terminal.ts";

export type SourceIo = { print(line: string): void; fail(line: string): void; out(text: string): void | Promise<void>; stdin(): ReadableStream<Uint8Array>; home: string; isHub(): Promise<boolean> };
export type LoadedSource = { name: string; dir?: string; packs?: string[] };
export type SourceContext = SourceIo & {
  profileDir: string; profile: ProfileFile; plan(): Promise<Plan>; packSkills(): Promise<Array<{ pack: string; skill: string }>>; loadedSources(): Promise<LoadedSource[]>;
  reload(): Promise<{ profile: ProfileFile; hub?: HubLedgerOptions }>; resolvesWith(candidate: SourceRef, origin: { repoKey: string; dir: string }): Promise<string | undefined>;
  exempt: ExemptSources; hub?: HubLedgerOptions; env: Record<string, string | undefined>; claudeSecurityRow?: { provider: "claude"; model: string; effort: string };
  terminal: Terminal; interactive: boolean; now(): Date; tempRoot: string;
};

export const sourceUsage = `Usage:
  hedge source inspect <owner/repo | name> [--ref <ref>] [--json]
  hedge source approve <owner/repo> --ref <sha> --name <name> [--thread <id>] [--allow-blocked]
  hedge source update <name> [--ref <ref>] [--json]
  hedge source remove <name> [--reason <text>] [--revoke-only]
  hedge source list [--json]
  hedge source validate <dir> [--json]`;

class UsageError extends Error {}

type Flags = { positional: string[]; values: Record<string, string>; switches: Set<string> };

function parse(args: string[], valued: string[], switches: string[]): Flags {
  const flags: Flags = { positional: [], values: {}, switches: new Set() };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (valued.includes(arg)) {
      const value = args[++index];
      if (value === undefined || value.startsWith("--")) throw new UsageError(`${arg} needs a value`);
      flags.values[arg] = value;
    } else if (switches.includes(arg)) flags.switches.add(arg);
    else if (arg.startsWith("-")) throw new UsageError(`unknown option ${arg}`);
    else flags.positional.push(arg);
  }
  return flags;
}

function one(flags: Flags, what: string) {
  if (flags.positional.length !== 1) throw new UsageError(`name one ${what}`);
  return flags.positional[0]!;
}

const ledgerCalls = { "--ledger-read": "read", "--ledger-append": "append" } as const;

export async function sourceCommand(args: string[], io: SourceIo, load: (pull: boolean) => Promise<SourceContext>): Promise<number> {
  const [sub, ...rest] = args;
  try {
    if (sub !== undefined && Object.hasOwn(ledgerCalls, sub)) return await ledgerCall(ledgerCalls[sub as keyof typeof ledgerCalls], rest, io);
    if (sub === "validate") return await validate(rest, io);
    if (sub === "inspect") return await inspect(rest, await load(true));
    if (sub === "approve") return await approve(rest, await load(true));
    if (sub === "update") return await update(rest, await load(true));
    if (sub === "remove") return await remove(rest, await load(true));
    if (sub === "list") return await list(rest, await load(false));
    throw new UsageError(sub === undefined ? "name a subcommand" : `unknown subcommand ${sub}`);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    io.fail(`hedge source: ${error.message}\n${sourceUsage}`);
    return 2;
  }
}

async function ledgerCall(call: "read" | "append", rest: string[], io: SourceIo) {
  if (rest.length) throw new UsageError("the ledger calls take no arguments");
  if (!(await io.isHub())) return io.fail("hedge source: only the hub answers the ledger calls, because only the hub keeps the approvals ledger. This machine is not the hub."), 1;
  const reply = await answerHubLedgerCall(io.home, call, await new Response(io.stdin()).text());
  await io.out(reply.stdout);
  if (reply.stderr) io.fail(reply.stderr.replace(/\n$/, ""));
  return reply.code;
}

function cardLines(card: CapabilityCard) {
  const list = (label: string, items: string[]) => (items.length ? [`${label}: ${items.join(", ")}`] : []);
  const items = (label: string, values: Array<{ pack: string; id: string }>) => list(label, values.map((item) => `${item.pack}/${item.id}`));
  return [
    ...list("Files", card.filesTargets.map((item) => `${item.pack}: ${item.path} -> ~/${item.target}`)),
    ...list("Provider config", card.configKeys.map((item) => `${item.pack}: ${item.provider} ${item.key}`)),
    ...list("Commands", card.commandFiles), ...items("Jobs", card.jobs), ...items("Steps", card.steps), ...items("Checks", card.checks),
    ...items("Human steps", card.human), ...items("T3 project scripts", card.t3ProjectScripts), ...list("Codex rules", card.codexRules.map((rule) => `${rule.pack}: ${rule.path}`)),
    ...list("Skills", card.offeredSkills), ...list("Linked skills", card.linkedSkills), ...list("Skill name collisions", card.skillCollisions),
    ...list("Required skills", card.requiredSkills), ...list("External domains", card.externalDomains),
    ...list("Hidden characters", card.bidiOrZeroWidthFindings.map((found) => `${found.path}:${found.line} ${found.codepoint}`)), ...card.warnings,
  ];
}

function printCard(print: (line: string) => void, inspected: Inspected) {
  print(`Capability: ${inspected.card.capability}`);
  print(`Layout: ${inspected.layout}, ${inspected.textFiles.length + inspected.imageFiles.length} files in ${inspected.chunks.length} audit chunk${inspected.chunks.length === 1 ? "" : "s"}`);
  const lines = cardLines(inspected.card);
  print(showUntrustedLines("capability card", lines.length ? lines : ["It adds only instructions, guides, skills, workflows, and settings."]));
}

const reasonList = (reasons: string[]) => showUntrustedLines("reasons", reasons.map((reason) => `- ${reason}`));
const untrustedReasons = (reasons: string[]) => reasons.map((reason) => showUntrusted("reason", reason));
const escapedStrings = <T>(value: T): T =>
  (typeof value === "string" ? escapeUntrustedText(value) : Array.isArray(value) ? value.map(escapedStrings)
    : typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [escapeUntrustedText(key), escapedStrings(inner)])) : value) as T;
const untrustedFindings = (findings: AuditFinding[]) =>
  findings.map((finding) => ({ ...finding, path: showUntrusted("audit-finding-path", finding.path), summary: showUntrusted("audit-finding", finding.summary) }));

async function validate(args: string[], io: SourceIo) {
  const flags = parse(args, [], ["--json"]);
  const result = await validateSourceDirectory(resolve(one(flags, "folder")));
  if (flags.switches.has("--json")) io.print(JSON.stringify(result.outcome === "refused" ? { outcome: "refused", reasons: untrustedReasons(result.reasons) } : { outcome: "ok", layout: result.layout, chunks: result.chunks.length, card: escapedStrings(result.card) }));
  else if (result.outcome === "refused") io.print("Refused:"), io.print(reasonList(result.reasons));
  else printCard(io.print, result), io.print("Valid: hedge source inspect runs the same checks before its audit.");
  return result.outcome === "refused" ? 1 : 0;
}

const ledgerOf = (ctx: SourceContext): LedgerOptions => (ctx.hub ? { hub: ctx.hub } : {});
const skillTarget = /^\.(?:agents|claude|codex)\/skills\/([^/]+)(?:\/|$)/;
const fromSource = (file: Plan["files"][number], dir: string | undefined) => dir !== undefined && "source" in file && file.source.startsWith(`${dir}/`);
const existingSkills = (plan: Plan, except?: string) =>
  new Set(plan.files.flatMap((file) => (fromSource(file, except) ? [] : [file.target.match(skillTarget)?.[1]?.toLowerCase()].filter((name) => name !== undefined))));

function auditOptions(ctx: SourceContext, plan: Plan): AuditOptions {
  const configDir = ctx.env.CLAUDE_CONFIG_DIR;
  const binary = Bun.which("claude", { PATH: ctx.env.PATH ?? "" });
  const fallback = plan.ai !== "codex" && ctx.claudeSecurityRow ? { claudeDefaultSecurityRow: ctx.claudeSecurityRow } : {};
  return { plan: plan.ai, rows: plan.models, home: ctx.home, env: ctx.env, ...fallback, ...(binary ? { binary } : {}), ...(configDir && isAbsolute(configDir) ? { claudeConfigDir: configDir } : {}) };
}

type Fetched = { ok: true; repoKey: string; commitSha: string; files: SourceFile[] } | { ok: false; outcome: "refused" | "incomplete"; reasons: string[] };

async function fetchCommit(ctx: SourceContext, repo: string, ref: string | undefined): Promise<Fetched> {
  const fetched = await quarantinedFetch(repo, ref, ctx.tempRoot, { env: ctx.env });
  if (fetched.outcome === "refused") return { ok: false, outcome: "refused", reasons: fetched.reasons };
  if (fetched.outcome === "failed") return { ok: false, outcome: "incomplete", reasons: [`could not fetch ${withoutCredentials(repo)}: ${fetched.error}`] };
  await fetched.cleanup();
  return { ok: true, repoKey: fetched.repoKey, commitSha: fetched.commitSha, files: fetched.entries.map(({ path, mode, bytes }) => ({ path, mode, bytes })) };
}

const redactedAddress = "<redacted-url>";
const urlScheme = /^([a-z][a-z0-9+.-]*:\/\/)(.*)$/is;
const hidesUser = (scheme: string, user: string) => /^https?:\/\/$/i.test(scheme) || user.includes(":");

function withoutCredentials(repo: string): string {
  const url = urlScheme.exec(repo);
  if (!url) {
    const at = repo.lastIndexOf("@");
    return at >= 0 && repo.slice(0, at).includes(":") ? redactedAddress : repo.replace(/[?#].*$/s, "");
  }
  const [, scheme, rest] = url as unknown as [string, string, string];
  const end = rest.search(/[/?#]/);
  const authority = end < 0 ? rest : rest.slice(0, end);
  const after = end < 0 ? "" : rest.slice(end);
  if (after.includes("@")) return redactedAddress;
  const at = authority.lastIndexOf("@");
  const path = after.replace(/[?#].*$/s, "");
  if (at < 0) return `${scheme}${authority}${path}`;
  const user = authority.slice(0, at);
  return `${scheme}${hidesUser(scheme, user) ? "<credentials>" : user}@${authority.slice(at + 1)}${path}`;
}
const refusalOf = (repo: string, reason: string) => reason.replaceAll(JSON.stringify(repo), JSON.stringify(withoutCredentials(repo))).replaceAll(repo, withoutCredentials(repo));
const notARepository = "the repository is not owner/repo, an https:// or ssh:// URL, or user@host:path, or one of its segments is . or ..";
const truncated = /^\.\.\. \d+ more lines$/m;
const isText = (bytes: Uint8Array) => !bytes.includes(0) && isUtf8(bytes);

function diffUnread(previous: SourceFile[], files: SourceFile[], diff: string) {
  const before = new Map(previous.map((file) => [file.path, file.bytes]));
  const unlined = files.filter((file) => {
    const old = before.get(file.path);
    return old !== undefined && isText(old) && isText(file.bytes) && diff.split("\n").includes(`changed ${file.path} (no line diff)`);
  });
  return truncated.test(diff) || unlined.length > 0;
}

function stopped(ctx: SourceContext, outcome: "refused" | "incomplete", reasons: string[], json = false) {
  if (json) return ctx.print(JSON.stringify({ outcome, reasons: untrustedReasons(reasons) })), 1;
  ctx.print(`Inspection: ${outcome}. Hedge cannot approve this source${outcome === "incomplete" ? " until an inspection completes" : ""}.`);
  ctx.print(reasonList(reasons));
  return 1;
}

type Previous = { commitSha: string; files: SourceFile[]; dir: string };
type Target = { repo: string; ref?: string; name?: string };

async function inspectTarget(ctx: SourceContext, target: Target, json: boolean, previous?: Previous): Promise<number> {
  const view = json ? { ...ctx, print: () => {} } : ctx;
  const stop = (outcome: "refused" | "incomplete", reasons: string[]) => stopped(ctx, outcome, reasons, json);
  const remote = validateRemoteRepo(target.repo);
  if (!remote.ok) return stop("refused", [notARepository]);
  let epoch: number;
  try {
    epoch = await currentRevokeEpoch(ctx.home, remote.repoKey, ledgerOf(ctx));
  } catch (error) {
    return stop("incomplete", [`could not read the approvals ledger: ${(error as Error).message}`]);
  }
  const fromCommitSha = previous?.commitSha;
  const tooLong = questionTooLong({ repoKey: remote.repoKey, commitSha: "0".repeat(40), epoch, ...(fromCommitSha === undefined ? {} : { fromCommitSha }) });
  if (tooLong) return stop("refused", [tooLong]);
  const fetched = await fetchCommit(ctx, target.repo, target.ref);
  if (!fetched.ok) return stop(fetched.outcome, fetched.reasons.map((reason) => refusalOf(target.repo, reason)));
  const { repoKey, commitSha, files } = fetched;
  if (previous?.commitSha === commitSha) return ctx.print(json ? JSON.stringify({ outcome: "pinned", repoKey, commitSha }) : `${repoKey} is already pinned to ${commitSha}.`), 0;
  const fits = questionTooLong({ repoKey, commitSha, epoch, ...(fromCommitSha === undefined ? {} : { fromCommitSha }) });
  if (fits) return stop("refused", [fits]);
  const plan = await ctx.plan();
  const inspected = await inspectStaticSource(files, { existingSkills: existingSkills(plan, previous?.dir) });
  if (inspected.outcome === "refused") return stop("refused", inspected.reasons);
  const diff = previous && diffSourceFiles(previous.files, files);
  view.print(`Pack source: ${repoKey} at ${commitSha}`);
  if (previous) await printChange(view, previous, diff!, inspected);
  printCard(view.print, inspected);
  if (diff !== undefined && diffUnread(previous!.files, files, diff)) return stop("incomplete", [`the diff from ${previous!.commitSha} is longer than the audit reads. Ask the person to review it, or pin a nearer commit with --ref`]);
  const audit = await auditSource(auditRequest(repoKey, commitSha, inspected, diff, fromCommitSha), auditOptions(ctx, plan));
  const inspectedAt = ctx.now().toISOString();
  view.print(formatUntrustedAuditReport(audit));
  if (audit.outcome === "incomplete") return stop("incomplete", [`the audit did not complete: ${audit.reason}`]);
  const inspection: Inspection = {
    version: 1, repo: target.repo, repoKey, commitSha, capability: inspected.card.capability, verdict: audit.outcome, auditDigest: audit.auditDigest, epoch, inspectedAt,
    treeDigest: treeDigest(files), summary: audit.summary, findings: audit.findings, packs: inspected.packs.map((pack) => pack.name), skills: skillFolders(files),
    ...(fromCommitSha === undefined ? {} : { fromCommitSha }),
  };
  await saveInspection(ctx.home, inspection);
  return printNext(ctx, inspection, target, json, { card: inspected.card, ...(diff === undefined ? {} : { changes: changedFiles(diff) }) });
}

function questionTooLong(inspection: Parameters<typeof longestQuestion>[0]) {
  const length = longestQuestion(inspection);
  return length < answeredCap ? undefined : `its approval question would be ${length} characters, and a T3 question card holds under ${answeredCap}. Use a shorter address for the repository`;
}

async function printChange(ctx: Pick<SourceContext, "print">, previous: Previous, diff: string, inspected: Inspected) {
  const before = await inspectStaticSource(previous.files);
  const was = before.outcome === "ok" ? before.card.capability : "refused";
  const now = inspected.card.capability;
  ctx.print(`Update from ${previous.commitSha}: capability ${was === now ? `stays ${now}` : `${was} -> ${now}`}${was === "content-only" && now === "executable" ? ". It can now run code on your machines." : ""}`);
  const changed = changedFiles(diff);
  ctx.print(showUntrustedLines("changed files", changed.length ? changed : ["no file changed"]));
}

const changedFiles = (diff: string) => diff.split("\n").filter((line) => /^(added|removed|changed|mode) /.test(line) || truncated.test(line));

function printNext(ctx: SourceContext, inspection: Inspection, target: Target, json: boolean, details: { card: CapabilityCard; changes?: string[] }) {
  const question = approvalQuestion(inspection);
  const name = target.name ?? suggestedName(inspection.repoKey);
  const command = `hedge source approve ${target.repo} --ref ${inspection.commitSha} --name ${name}`;
  if (json) {
    const { repoKey, commitSha, capability, verdict, auditDigest, epoch, summary, findings } = inspection;
    const untrusted = { summary: showUntrusted("audit-summary", summary), findings: untrustedFindings(findings) };
    ctx.print(JSON.stringify({ repoKey, commitSha, capability, verdict, auditDigest, epoch, card: escapedStrings(details.card), ...details.changes ? { changes: escapedStrings(details.changes) } : {}, ...untrusted, question, options: [approveOption, cancelOption], approve: inspection.verdict === "block" ? `${command} --allow-blocked` : `${command} --thread <thread id>` }));
  } else if (inspection.verdict === "block") {
    ctx.print(`Revoke epoch: ${inspection.epoch}`);
    ctx.print(`The audit blocked this source. No question card can approve it. Only a person may approve it anyway, in their own terminal: ${command} --allow-blocked`);
  } else {
    ctx.print(`Revoke epoch: ${inspection.epoch}`);
    ctx.print(`Ask the person this exact question on a T3 question card with the options "${approveOption}" and "${cancelOption}" and no custom answer:`);
    ctx.print(question);
    ctx.print(`When they choose "${approveOption}", run: ${command} --thread <thread id>`);
  }
  return inspection.verdict === "block" ? 1 : 0;
}

const engineSource = "engine";
const suggestedName = (repoKey: string) => {
  const name = (repoKey.split(/[/:]/).at(-1) ?? "").toLowerCase().replace(/\.git$/, "").replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "pack-source";
  return name === engineSource ? `${engineSource}-packs` : name;
};

async function readProfileSources(ctx: SourceContext): Promise<SourceRef[]> {
  const file = JSON.parse(await readFile(profileFile(ctx.profileDir), "utf8")) as { sources?: SourceRef[] };
  return file.sources ?? [];
}

const repoKeyOf = (ref: SourceRef) => validateRemoteRepo(ref.repo).ok ? (validateRemoteRepo(ref.repo) as { repoKey: string }).repoKey : ref.repo;

async function inspect(args: string[], ctx: SourceContext) {
  const flags = parse(args, ["--ref"], ["--json"]);
  const asked = one(flags, "repository or source");
  const named = (await readProfileSources(ctx)).find((ref) => ref.name === asked);
  const ref = flags.values["--ref"] ?? named?.ref;
  return inspectTarget(ctx, { repo: named?.repo ?? asked, ...(ref ? { ref } : {}), ...(named ? { name: named.name } : {}) }, flags.switches.has("--json"));
}

async function verifiedFiles(ctx: SourceContext, repoKey: string, commitSha: string): Promise<SourceFile[] | undefined> {
  const verified = await verifyMaterializedSource(ctx.home, sourceCache(ctx.home), repoKey, commitSha);
  if (!verified.ok) return undefined;
  const manifest = JSON.parse(new TextDecoder().decode(await readNoFollow(verifiedManifestPath(sourceCache(ctx.home), repoKey, commitSha)))) as { files: Array<{ path: string; mode: SourceFile["mode"]; size: number }> };
  return Promise.all(manifest.files.map(async (file) => ({ path: file.path, mode: file.mode, bytes: await readNoFollow(join(verified.dir, file.path), file.size) })));
}

async function thirdPartySource(ctx: SourceContext, name: string) {
  const ref = (await readProfileSources(ctx)).find((source) => source.name === name);
  if (!ref) throw new UsageError(`your profile has no source ${name}`);
  const trustClass = await effectiveTrustClass(ref, ctx.exempt, sourceCache(ctx.home));
  if (trustClass !== "third-party") throw new UsageError(`${name} is one of your ${trustClass} sources, and hedge source handles third-party sources only`);
  const branch = pinnedTeamBranch(ref, ctx.exempt);
  if (branch) throw new UsageError(teamCommit(ref.repo, branch));
  return ref;
}

const teamCommit = (repo: string, branch: string) => `${repo} is one of your team repositories: Hedge loads a commit of it only from ${branch}, and no approval loads one. Pin a commit on ${branch} in your profile`;

async function update(args: string[], ctx: SourceContext) {
  const flags = parse(args, ["--ref"], ["--json"]);
  const ref = await thirdPartySource(ctx, one(flags, "source"));
  const json = flags.switches.has("--json");
  const repoKey = repoKeyOf(ref);
  const commitSha = ref.ref.toLowerCase();
  if (!isFullCommitSha(commitSha)) {
    if (!json) ctx.print(`Your profile pins ${ref.name} to ${ref.ref}, which is not a commit that Hedge approved, so Hedge audits the whole commit and not a diff.`);
    return inspectTarget(ctx, { repo: ref.repo, name: ref.name, ref: flags.values["--ref"] ?? ref.ref }, json);
  }
  let files = await verifiedFiles(ctx, repoKey, commitSha);
  if (!files) {
    const fetched = await fetchCommit(ctx, ref.repo, commitSha);
    if (!fetched.ok) return stopped(ctx, fetched.outcome, [`the pinned commit ${commitSha} cannot be read for the diff`, ...fetched.reasons.map((reason) => refusalOf(ref.repo, reason))], json);
    files = fetched.files;
  }
  const previous = { commitSha, files, dir: verifiedSourceDir(sourceCache(ctx.home), repoKey, commitSha) };
  return inspectTarget(ctx, { repo: ref.repo, name: ref.name, ...(flags.values["--ref"] ? { ref: flags.values["--ref"] } : {}) }, json, previous);
}

function printBlocked(ctx: SourceContext, inspection: Inspection) {
  ctx.print(`Audit: block, digest ${inspection.auditDigest}`);
  ctx.print(showUntrusted("audit-summary", inspection.summary));
  for (const finding of inspection.findings) ctx.print(`- ${finding.severity} ${finding.category}\n${showUntrusted("audit-finding", `${finding.path}:${finding.line} ${finding.summary}`)}`);
}

async function approver(ctx: SourceContext, inspection: Inspection, flags: Flags): Promise<Pick<ApprovalInput, "approvedBy" | "threadId" | "messageId"> | string> {
  const command = `hedge source approve ${flags.positional[0]} --ref ${inspection.commitSha} --name ${flags.values["--name"]}`;
  if (inspection.verdict === "block") {
    if (!flags.switches.has("--allow-blocked")) return `To do: the audit blocked ${inspection.repoKey}, so no question card can approve it. Only a person may approve it anyway, in their own terminal: ${command} --allow-blocked`;
    if (!ctx.interactive) return "To do: --allow-blocked needs a person at an interactive terminal. Ask them to run this command in their own terminal.";
    printBlocked(ctx, inspection);
    const typed = await ctx.terminal.ask(`The audit blocked this source. To approve it anyway, type ${inspection.repoKey}: `);
    return typed === inspection.repoKey ? { approvedBy: "tty-allow-blocked" } : "You did not type the source, so Hedge approved nothing.";
  }
  if (flags.switches.has("--allow-blocked")) return `--allow-blocked approves only a blocked audit, and this audit is ${inspection.verdict}`;
  const thread = flags.values["--thread"] ?? ctx.env.T3CODE_THREAD_ID;
  if (!thread) return `To do: approval needs the person's answer on a T3 question card. Ask the question that hedge source inspect printed, then run ${command} --thread <thread id> on the machine that hosts the thread.`;
  const ask = { question: approvalQuestion(inspection), approve: approveOption, cancel: cancelOption, after: inspection.inspectedAt };
  const card = await withT3Session((client) => verifyAnsweredCard(client, thread, ask, t3StatePath(t3UserData(ctx.home))), { home: ctx.home }).catch((error: Error) => ({ ok: false as const, reason: error.message }));
  return card.ok ? { approvedBy: "t3-card", threadId: card.threadId, messageId: card.messageId } : `Hedge approved nothing: ${card.reason}.`;
}

function pinCheck(sources: SourceRef[], name: string, repoKey: string, inspection: Inspection | undefined, repo: string, commitSha: string): string | undefined {
  const clash = sources.find((ref) => (ref.name === name) !== (repoKeyOf(ref) === repoKey));
  if (clash) return `your source ${clash.name} is ${withoutCredentials(clash.repo)}. Pick another --name, or run hedge source update ${clash.name}.`;
  if (!inspection) return `no completed inspection of ${repoKey} at ${commitSha} on this machine. Run hedge source inspect ${repo} --ref ${commitSha} first.`;
  return pinProblem(inspection, sources.find((ref) => ref.name === name)?.ref.toLowerCase(), name);
}

function pinProblem(inspection: Inspection, pinned: string | undefined, name: string) {
  const again = `Run hedge source update ${name} --ref ${inspection.commitSha}, ask its new question, and approve again.`;
  const from = inspection.fromCommitSha;
  if (pinned === undefined) return from === undefined ? undefined : `the inspection read an update of ${name} from ${from}, and your profile no longer pins ${name}. Run hedge source inspect again.`;
  if (pinned === inspection.commitSha || pinned === from) return undefined;
  if (from === undefined && !isFullCommitSha(pinned)) return undefined;
  if (from === undefined) return `your profile pins ${name} to ${pinned}, so approving ${inspection.commitSha} needs the audit of the diff between them. ${again}`;
  return `the inspection read the update of ${name} from ${from}, and your profile now pins ${pinned}. ${again}`;
}

const packsIn = (files: ReadonlyArray<SourceFile>) => [...new Set(files.flatMap((file) => file.path.match(/^packs\/([^/]+)\/pack\.json$/)?.[1] ?? []))];

async function packConflict(ctx: SourceContext, name: string, packs: string[]): Promise<string | undefined> {
  if (!packs.length) return undefined;
  const refs = await readProfileSources(ctx);
  for (const source of (await ctx.loadedSources()).filter((each) => each.name !== name)) {
    const ref = refs.find((each) => each.name === source.name);
    const shipped = source.packs ?? (ref && (await knownPacks(ctx, ref, repoKeyOf(ref)) ?? await fetchedPacks(ctx, ref)));
    if (shipped === undefined) return `Hedge cannot read which packs your source ${source.name} ships, so it cannot check that the pack names of ${name} are free. Try again when ${source.name} loads.`;
    const taken = packs.filter((pack) => shipped.includes(pack));
    if (taken.length) return `the source ${source.name} already ships the pack ${taken.join(", ")}, and Hedge pins no two packs with one name. Ask the source's owner to rename the pack.`;
  }
  return undefined;
}

async function approve(args: string[], ctx: SourceContext) {
  const flags = parse(args, ["--ref", "--name", "--thread"], ["--allow-blocked"]);
  const repo = one(flags, "repository");
  const commitSha = (flags.values["--ref"] ?? "").toLowerCase();
  const name = flags.values["--name"] ?? "";
  if (!isFullCommitSha(commitSha)) throw new UsageError("--ref takes the full commit SHA that hedge source inspect printed");
  if (!sourceName.test(name)) throw new UsageError("--name takes lowercase words joined by dashes");
  if (name === engineSource) throw new UsageError(`--name ${engineSource} names Hedge's own packs. Pick another name`);
  const remote = validateRemoteRepo(repo);
  if (!remote.ok) return ctx.fail(`hedge source: ${notARepository}`), 1;
  const { repoKey } = remote;
  const teamBranch = pinnedTeamBranch({ name, repo, ref: commitSha }, ctx.exempt);
  if (teamBranch) return ctx.fail(`hedge source: ${teamCommit(repo, teamBranch)}`), 1;
  const inspection = await readInspection(ctx.home, repoKey, commitSha);
  const first = pinCheck(await readProfileSources(ctx), name, repoKey, inspection, repo, commitSha);
  if (first !== undefined || inspection === undefined) return ctx.fail(`hedge source: ${first}`), 1;
  const conflict = await packConflict(ctx, name, inspection.packs);
  if (conflict) return ctx.fail(`hedge source: ${conflict}`), 1;
  const by = await approver(ctx, inspection, flags);
  if (typeof by === "string") return ctx.fail(by), 1;
  const fetched = await fetchCommit(ctx, repo, commitSha);
  if (!fetched.ok) return ctx.fail(`hedge source: Hedge approved nothing:\n${reasonList(fetched.reasons.map((reason) => refusalOf(repo, reason)))}`), 1;
  if (fetched.repoKey !== repoKey || treeDigest(fetched.files) !== inspection.treeDigest) return ctx.fail(`hedge source: the files of ${commitSha} differ from the ones Hedge inspected. Inspect it again.`), 1;
  await materializeVerifiedSource(ctx.home, sourceCache(ctx.home), repoKey, commitSha, fetched.files);
  const verified = await verifyMaterializedSource(ctx.home, sourceCache(ctx.home), repoKey, commitSha);
  if (!verified.ok) return ctx.fail(`hedge source: the verified copy does not check out: ${verified.reason}`), 1;
  const { profile, hub } = await ctx.reload();
  const sources = await readProfileSources(ctx);
  const moved = pinCheck(sources, name, repoKey, inspection, repo, commitSha);
  if (moved) return ctx.fail(`hedge source: Hedge approved nothing: ${moved}`), 1;
  const broken = await ctx.resolvesWith({ name, repo, ref: commitSha }, { repoKey, dir: verified.dir });
  if (broken) return ctx.fail(`hedge source: Hedge approved nothing and keeps your pin, because your profile would not resolve with ${name} at ${commitSha}:\n${showUntrusted("reason", broken)}`), 1;
  const { capability, verdict, auditDigest } = inspection;
  try {
    await appendApproval(ctx.home, { repoKey, commitSha, auditDigest, capability, verdict, ...by }, inspection.epoch, hub ? { hub } : {});
  } catch (error) {
    if (error instanceof StaleEpochError) return ctx.fail(`hedge source: ${error.message}`), 1;
    throw error;
  }
  const pinned = { name, repo, ref: commitSha };
  const next = sources.some((ref) => ref.name === name) ? sources.map((ref) => (ref.name === name ? pinned : ref)) : [...sources, pinned];
  await saveAnswers(ctx.profileDir, { sources: next }, { push: true, decidedOn: { profile, keys: ["sources"] } });
  ctx.print(`✓ Approved ${repoKey} at ${commitSha} and pinned it as the source ${name} in your profile.`);
  const off = inspection.packs.filter((pack) => !profile.packs.includes(pack));
  for (const pack of off) ctx.print(`Turn on its pack: hedge packs --add ${pack}`);
  const skills = inspection.packs.length ? [] : inspection.skills;
  if (skills.length) ctx.print("Turn on its skills: add each of these to overrides.skills in your profile."), ctx.print(showUntrustedLines("skills", skills.map((skill) => `${name}:${skill}`)));
  ctx.print("Then run hedge apply. Read the source's SETUP.md only after that.");
  return 0;
}

async function knownPacks(ctx: SourceContext, ref: SourceRef, repoKey: string): Promise<string[] | undefined> {
  const commitSha = ref.ref.toLowerCase();
  const files = await verifiedFiles(ctx, repoKey, commitSha).catch(() => undefined);
  if (files) return packsIn(files);
  if (!isFullCommitSha(commitSha)) return undefined;
  return (await readInspection(ctx.home, repoKey, commitSha).catch(() => undefined))?.packs;
}

async function fetchedPacks(ctx: SourceContext, ref: SourceRef) {
  const commit = await fetchCommit(ctx, ref.repo, ref.ref);
  return commit.ok ? packsIn(commit.files) : undefined;
}

async function packUses(ctx: SourceContext, ref: SourceRef, repoKey: string, loaded: LoadedSource[]): Promise<{ packs: string[]; lines: string[] }> {
  const elsewhere = new Set(loaded.filter((source) => source.name !== ref.name).flatMap((source) => source.packs ?? []));
  const maybe = ctx.profile.packs.filter((pack) => !elsewhere.has(pack));
  const owned = Object.entries((await readOwners(ctx.home))?.packs ?? {}).filter(([, owner]) => owner.repoKey === repoKey).map(([pack]) => pack);
  const packs = (await knownPacks(ctx, ref, repoKey)) ?? (maybe.length ? await fetchedPacks(ctx, ref) : []);
  if (packs === undefined) {
    const why = `Hedge has no copy of ${ref.ref} and cannot reach ${withoutCredentials(ref.repo)}, so it cannot tell which packs ${ref.name} ships`;
    return { packs: owned, lines: maybe.map((pack) => `Turn off the pack ${pack}, which may come from it: hedge packs --remove ${pack}. ${why}.`) };
  }
  return { packs: [...new Set([...packs, ...owned])], lines: packs.filter((pack) => ctx.profile.packs.includes(pack)).map((pack) => `Turn off its pack: hedge packs --remove ${pack}`) };
}

type PackManifest = { name: string; folder: string; skills?: string[] };

function manifestsIn(files: ReadonlyArray<SourceFile>): PackManifest[] {
  return files.flatMap((file) => {
    const folder = file.path.match(/^packs\/([^/]+)\/pack\.json$/)?.[1];
    if (folder === undefined) return [];
    let manifest: unknown;
    try {
      manifest = JSON.parse(new TextDecoder().decode(file.bytes));
    } catch {
      return [{ name: folder, folder }];
    }
    if (typeof manifest !== "object" || manifest === null || Array.isArray(manifest)) return [{ name: folder, folder }];
    const record = manifest as Record<string, unknown>;
    const name = typeof record.name === "string" ? record.name : folder;
    if (record.skills === undefined) return [{ name, folder, skills: [] }];
    return [Array.isArray(record.skills) && record.skills.every((skill) => typeof skill === "string") ? { name, folder, skills: record.skills as string[] } : { name, folder }];
  });
}

function requiredBy(files: ReadonlyArray<SourceFile>, manifest: PackManifest): Array<{ pack: string; skill: string }> {
  return (manifest.skills ?? []).filter((skill) => !skill.includes(":")).flatMap((skill) => {
    const file = files.find((each) => each.path === normalize(join("packs", manifest.folder, skill, "SKILL.md")));
    return file ? requiredSkillNames(new TextDecoder().decode(file.bytes)).map((name) => ({ pack: manifest.name, skill: name })) : [];
  });
}

async function cachedFiles(ctx: SourceContext, ref: SourceRef): Promise<SourceFile[] | undefined> {
  const commitSha = ref.ref.toLowerCase();
  if (!isFullCommitSha(commitSha)) return undefined;
  return verifiedFiles(ctx, repoKeyOf(ref), commitSha).catch(() => undefined);
}

async function savedInspection(ctx: SourceContext, ref: SourceRef): Promise<Inspection | undefined> {
  const commitSha = ref.ref.toLowerCase();
  if (!isFullCommitSha(commitSha)) return undefined;
  return readInspection(ctx.home, repoKeyOf(ref), commitSha).catch(() => undefined);
}

type HeldSkills = { linkers: Array<{ pack: string; skill: string }>; requirers: Array<{ pack: string; skill: string }>; lines: string[] };

async function heldSkillLinks(ctx: SourceContext, ref: SourceRef, loaded: LoadedSource[], packs: string[]): Promise<HeldSkills> {
  const refs = await readProfileSources(ctx);
  const enabled = (pack: string) => ctx.profile.packs.includes(pack);
  const known = new Set([...packs, ...loaded.flatMap((source) => source.packs ?? [])]);
  const linkers: Array<{ pack: string; skill: string }> = [];
  const requirers: Array<{ pack: string; skill: string }> = [];
  const unread = new Set<string>();
  const unknown = new Set<string>();
  for (const source of loaded.filter((each) => each.dir === undefined && each.name !== ref.name)) {
    const other = refs.find((each) => each.name === source.name);
    const files = other && (await cachedFiles(ctx, other));
    if (files) {
      for (const manifest of manifestsIn(files)) {
        known.add(manifest.name);
        if (!enabled(manifest.name)) continue;
        if (manifest.skills === undefined) unread.add(source.name);
        for (const skill of manifest.skills ?? []) linkers.push({ pack: manifest.name, skill });
        requirers.push(...requiredBy(files, manifest));
      }
      continue;
    }
    const inspected = other && (await savedInspection(ctx, other));
    for (const pack of inspected?.packs ?? []) known.add(pack);
    if (!inspected) unknown.add(source.name);
    else if (inspected.packs.some(enabled)) unread.add(source.name);
  }
  if (ctx.profile.packs.some((pack) => !known.has(pack))) for (const name of unknown) unread.add(name);
  const lines = unread.size ? [`Hedge cannot read which skills your source ${[...unread].join(", ")} links while it does not load, so it cannot tell whether one of its packs links a skill of ${ref.name}.`] : [];
  return { linkers, requirers, lines };
}

async function sourceSkills(ctx: SourceContext, ref: SourceRef): Promise<string[] | undefined> {
  const files = await cachedFiles(ctx, ref);
  const folders = files ? skillFolders(files) : (await savedInspection(ctx, ref))?.skills;
  return folders?.map((folder) => folder.split("/").at(-1)!);
}

const needsSkill = / needs it, /;

function linkedSkills(dir: string | undefined, offered: string[] | undefined, ref: SourceRef, plan: Plan): { skills: string[]; callers: (skill: string) => string[] } | string {
  if (dir !== undefined) {
    const skills = [...new Set(plan.files.flatMap((file) => (fromSource(file, dir) ? [file.target.match(skillTarget)?.[1]].filter((skill) => skill !== undefined) : [])))];
    return { skills, callers: (skill) => Object.entries(plan.packSkills ?? {}).filter(([, targets]) => targets.some((target) => target.endsWith(`/${skill}`))).map(([pack]) => pack) };
  }
  const missing = plan.dropped.filter((entry) => entry.item.startsWith("skill ") && isSkillName(entry.item.slice("skill ".length)) && needsSkill.test(entry.reason));
  if (offered === undefined) return missing.length ? `Hedge has no copy of ${ref.name} to tell whether a skill your profile uses needs one of its skills in metadata.requires.` : { skills: [], callers: () => [] };
  return { skills: offered, callers: (skill) => [...new Set(missing.filter((entry) => entry.item === `skill ${skill.toLowerCase()}`).map((entry) => entry.pack))] };
}

async function requiredSkillUses(ctx: SourceContext, ref: SourceRef, dir: string | undefined, packs: string[], named: Set<string>): Promise<string[]> {
  const offered = dir === undefined ? await sourceSkills(ctx, ref) : undefined;
  if (dir === undefined && offered?.length === 0) return [];
  let plan: Plan;
  try {
    plan = await ctx.plan();
  } catch (error) {
    return [`Hedge cannot resolve your profile to check which skills need ${ref.name} (${(error as Error).message}). Fix the profile first.`];
  }
  const linked = linkedSkills(dir, offered, ref, plan);
  if (typeof linked === "string") return [linked];
  const overridden = new Set((ctx.profile.overrides?.skills ?? []).filter((skill) => skill.startsWith(`${ref.name}:`)).map((skill) => skill.split("/").at(-1)!.split(":").at(-1)!));
  const lines: string[] = [];
  for (const skill of linked.skills) {
    const callers = linked.callers(skill).filter((pack) => !packs.includes(pack) && !named.has(pack));
    for (const caller of callers) {
      if (caller === "profile" && overridden.has(skill)) continue;
      lines.push(caller === "profile"
        ? `A skill in overrides.skills of your profile names its skill ${skill} in metadata.requires. Remove that skill from overrides.skills.`
        : `Turn off the pack ${caller}, whose skills name its skill ${skill} in metadata.requires: hedge packs --remove ${caller}`);
    }
  }
  return [...new Set(lines)];
}

async function heldRequirements(ctx: SourceContext, ref: SourceRef, requirers: HeldSkills["requirers"], packs: string[]): Promise<string[]> {
  const callers = requirers.filter((item) => !packs.includes(item.pack) && isSkillName(item.skill));
  if (!callers.length) return [];
  const offered = await sourceSkills(ctx, ref);
  if (offered === undefined) return [`Hedge has no copy of ${ref.name} to tell whether a skill your profile uses needs one of its skills in metadata.requires.`];
  return callers.flatMap(({ pack, skill }) => offered
    .filter((name) => name.toLowerCase() === skill)
    .map((name) => `Turn off the pack ${pack}, whose skills name its skill ${name} in metadata.requires: hedge packs --remove ${pack}`));
}

async function remove(args: string[], ctx: SourceContext) {
  const flags = parse(args, ["--reason"], ["--revoke-only"]);
  const ref = await thirdPartySource(ctx, one(flags, "source"));
  const repoKey = repoKeyOf(ref);
  const reason = flags.values["--reason"];
  const revoking = { ...ledgerOf(ctx), ...(reason === undefined ? {} : { reason }) };
  if (flags.switches.has("--revoke-only")) {
    await appendRevoke(ctx.home, repoKey, revoking);
    ctx.print(`✓ Revoked every approval of ${withoutCredentials(repoKey)}. Your profile still pins ${ref.name}, and hedge apply holds its packs and skills until a person approves a commit of it again.`);
    ctx.print(`Turn off what uses it, then run hedge source remove ${ref.name} to unpin it.`);
    return 0;
  }
  const loaded = await ctx.loadedSources();
  const { packs, lines } = await packUses(ctx, ref, repoKey, loaded);
  const held = await heldSkillLinks(ctx, ref, loaded, packs);
  const linkers = [...(await ctx.packSkills()), ...held.linkers].filter((item) => item.skill.startsWith(`${ref.name}:`) && !packs.includes(item.pack));
  const inUse = [
    ...lines,
    ...held.lines,
    ...(ctx.profile.overrides?.skills ?? []).filter((skill) => skill.startsWith(`${ref.name}:`)).map((skill) => `Remove "${skill}" from overrides.skills in your profile.`),
    ...linkers.map((item) => `Turn off the pack ${item.pack}, which links its skill ${item.skill}: hedge packs --remove ${item.pack}`),
    ...(await requiredSkillUses(ctx, ref, loaded.find((source) => source.name === ref.name)?.dir, packs, new Set(linkers.map((item) => item.pack)))),
    ...(await heldRequirements(ctx, ref, held.requirers, packs)),
  ].filter((line, index, all) => all.indexOf(line) === index);
  if (inUse.length) {
    ctx.fail(`hedge source: Hedge removed nothing, because your profile still uses ${ref.name}. First:`);
    for (const line of inUse) ctx.fail(`- ${line}`);
    ctx.fail(`Then run hedge source remove ${ref.name} again. To stop the source now without unpinning it, run hedge source remove ${ref.name} --revoke-only.`);
    return 1;
  }
  await appendRevoke(ctx.home, repoKey, revoking);
  const sources = await readProfileSources(ctx);
  await saveAnswers(ctx.profileDir, { sources: sources.filter((source) => source.name !== ref.name) }, { push: true, decidedOn: { profile: ctx.profile, keys: ["sources"] } });
  ctx.print(`✓ Revoked every approval of ${withoutCredentials(repoKey)} and removed the source ${ref.name} from your profile.`);
  await prune(ctx, repoKey, sources.filter((source) => source.name !== ref.name && repoKeyOf(source) === repoKey).map((source) => source.ref.toLowerCase()));
  ctx.print("Run hedge apply to remove what its packs set up on this machine.");
  return 0;
}

async function prune(ctx: SourceContext, repoKey: string, pinned: string[]) {
  const root = join(sourceCache(ctx.home), ".verified", repoHash(repoKey));
  const steps = referencedThirdParty(await readLedger(ctx.home)).filter((origin) => origin.repoKey === repoKey).map((origin) => origin.commitSha);
  const owners = await readOwners(ctx.home);
  const owned = [...Object.values(owners?.packs ?? {}), ...Object.values(owners?.sources ?? {}), ...(owners?.retired ?? [])].filter((owner) => owner.repoKey === repoKey).map((owner) => owner.commitSha);
  const kept = (commit: string) => (steps.includes(commit) ? "a step it set up needs it for its undo" : owned.includes(commit) ? "hedge apply has not yet removed what it set up" : pinned.includes(commit) ? "another of your sources pins it" : undefined);
  for (const entry of await readdir(root).catch(() => [] as string[])) {
    if (!isFullCommitSha(entry)) continue;
    const why = kept(entry);
    if (why) {
      ctx.print(`Kept ${join(root, entry)}: ${why}.`);
      continue;
    }
    await checkParents(ctx.home, relative(ctx.home, join(root, entry)));
    await rm(join(root, entry), { recursive: true, force: true });
    await rm(`${join(root, entry)}.manifest.json`, { force: true });
  }
}

async function list(args: string[], ctx: SourceContext) {
  const flags = parse(args, [], ["--json"]);
  if (flags.positional.length) throw new UsageError("hedge source list takes no source");
  const known = await knownLedger(ctx.home, ledgerOf(ctx)).then((ledger) => ({ ledger }), (error: Error) => ({ error: error.message }));
  const rows = await Promise.all((await readProfileSources(ctx)).map(async (ref) => {
    const trustClass = await effectiveTrustClass(ref, ctx.exempt, sourceCache(ctx.home));
    const repoKey = repoKeyOf(ref);
    const shown = { name: ref.name, trustClass, repoKey: withoutCredentials(repoKey), ref: ref.ref };
    if (trustClass !== "third-party") return { ...shown, status: "exempt" };
    if (pinnedTeamBranch(ref, ctx.exempt)) return { ...shown, status: "held" };
    if ("error" in known) return { ...shown, status: `unknown: ${known.error}` };
    const source = known.ledger.folded?.get(repoKey);
    const row = source?.approvals.get(ref.ref.toLowerCase());
    const status = row ? "approved" : (source?.epoch ?? 0) > 0 ? "revoked" : "held";
    return { ...shown, status, epoch: source?.epoch ?? 0, ...(row ? { capability: row.capability, verdict: row.verdict } : {}), ...(known.ledger.mirror ? { fromMirror: true } : {}) };
  }));
  if (flags.switches.has("--json")) return ctx.print(JSON.stringify(rows)), 0;
  if (!rows.length) ctx.print("Your profile has no pack sources.");
  for (const row of rows) ctx.print([row.name, row.trustClass, row.repoKey, row.ref, row.status, ..."capability" in row ? [row.capability, row.verdict] : [], ..."epoch" in row ? [`epoch ${row.epoch}`] : []].join("  "));
  return 0;
}
