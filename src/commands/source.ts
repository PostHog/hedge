import { isUtf8 } from "node:buffer";
import { readdir, readFile, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { checkParents } from "../files/install.ts";
import { t3StatePath, t3UserData, verifyAnsweredCard, withT3Session } from "../integrations/t3/index.ts";
import { profileFile } from "../legacy.ts";
import {
  answerHubLedgerCall, appendApproval, appendRevoke, currentRevokeEpoch, knownLedger, StaleEpochError, type ApprovalInput, type HubLedgerOptions, type LedgerOptions,
} from "../pack/approval-ledger.ts";
import { sourceName } from "../pack/manifest.ts";
import { auditSource, formatUntrustedAuditReport, showUntrusted, type AuditOptions } from "../pack/source-audit.ts";
import { trustClassOf, type ExemptSources } from "../pack/source-gate.ts";
import {
  approvalQuestion, approveOption, auditRequest, cancelOption, readInspection, saveInspection, skillFolders, treeDigest, type Inspected, type Inspection,
} from "../pack/source-inspection.ts";
import { inspectStaticSource, isFullCommitSha, readNoFollow, repoHash, validateRemoteRepo, validateSourceDirectory, type CapabilityCard, type SourceFile } from "../pack/source-policy.ts";
import { diffSourceFiles, materializeVerifiedSource, quarantinedFetch, verifiedManifestPath, verifiedSourceDir, verifyMaterializedSource } from "../pack/source-stage.ts";
import { sourceCache } from "../pack/sources.ts";
import type { Plan, ProfileFile, SourceRef } from "../pack/types.ts";
import { saveAnswers } from "../profile/profile.ts";
import { readLedger, referencedThirdParty } from "../reconciler/ledger.ts";
import { readOwners } from "../reconciler/quarantine.ts";
import type { Terminal } from "../setup/terminal.ts";

export type SourceIo = { print(line: string): void; fail(line: string): void; out(text: string): void; stdin(): ReadableStream<Uint8Array>; home: string };
export type SourceContext = SourceIo & {
  profileDir: string; profile: ProfileFile; plan(): Promise<Plan>; packSkills(): Promise<Array<{ pack: string; skill: string }>>; exempt: ExemptSources; hub?: HubLedgerOptions; env: Record<string, string | undefined>;
  terminal: Terminal; interactive: boolean; now(): Date; tempRoot: string;
};

export const sourceUsage = `Usage:
  hedge source inspect <owner/repo | name> [--ref <ref>] [--json]
  hedge source approve <owner/repo> --ref <sha> --name <name> [--thread <id>] [--allow-blocked]
  hedge source update <name> [--ref <ref>] [--json]
  hedge source remove <name> [--reason <text>]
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

export async function sourceCommand(args: string[], io: SourceIo, load: () => Promise<SourceContext>): Promise<number> {
  const [sub, ...rest] = args;
  try {
    if (sub !== undefined && Object.hasOwn(ledgerCalls, sub)) return await ledgerCall(ledgerCalls[sub as keyof typeof ledgerCalls], rest, io);
    if (sub === "validate") return await validate(rest, io);
    if (sub === "inspect") return await inspect(rest, await load());
    if (sub === "approve") return await approve(rest, await load());
    if (sub === "update") return await update(rest, await load());
    if (sub === "remove") return await remove(rest, await load());
    if (sub === "list") return await list(rest, await load());
    throw new UsageError(sub === undefined ? "name a subcommand" : `unknown subcommand ${sub}`);
  } catch (error) {
    if (!(error instanceof UsageError)) throw error;
    io.fail(`hedge source: ${error.message}\n${sourceUsage}`);
    return 2;
  }
}

async function ledgerCall(call: "read" | "append", rest: string[], io: SourceIo) {
  if (rest.length) throw new UsageError("the ledger calls take no arguments");
  const reply = await answerHubLedgerCall(io.home, call, await new Response(io.stdin()).text());
  io.out(reply.stdout);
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
  print(showUntrusted("capability card", lines.length ? lines.join("\n") : "It adds only instructions, guides, skills, workflows, and settings."));
}

async function validate(args: string[], io: SourceIo) {
  const flags = parse(args, [], ["--json"]);
  const result = await validateSourceDirectory(resolve(one(flags, "folder")));
  if (flags.switches.has("--json")) io.print(JSON.stringify(result.outcome === "refused" ? result : { outcome: "ok", layout: result.layout, chunks: result.chunks.length, card: result.card }));
  else if (result.outcome === "refused") for (const reason of ["Refused:", ...result.reasons.map((line) => `- ${line}`)]) io.print(reason);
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
  return { plan: plan.ai, rows: plan.models, home: ctx.home, env: ctx.env, ...(binary ? { binary } : {}), ...(configDir && isAbsolute(configDir) ? { claudeConfigDir: configDir } : {}) };
}

type Fetched = { ok: true; repoKey: string; commitSha: string; files: SourceFile[] } | { ok: false; outcome: "refused" | "incomplete"; reasons: string[] };

async function fetchCommit(ctx: SourceContext, repo: string, ref: string | undefined): Promise<Fetched> {
  const fetched = await quarantinedFetch(repo, ref, ctx.tempRoot, { env: ctx.env });
  if (fetched.outcome === "refused") return { ok: false, outcome: "refused", reasons: fetched.reasons };
  if (fetched.outcome === "failed") return { ok: false, outcome: "incomplete", reasons: [`could not fetch ${withoutCredentials(repo)}: ${fetched.error}`] };
  await fetched.cleanup();
  return { ok: true, repoKey: fetched.repoKey, commitSha: fetched.commitSha, files: fetched.entries.map(({ path, mode, bytes }) => ({ path, mode, bytes })) };
}

const credentials = /^([a-z][a-z0-9+.-]*:\/\/)[^@/]*@/i;
const withoutCredentials = (repo: string) => repo.replace(credentials, "$1<credentials>@").replace(/[?#].*$/s, "");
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
  if (json) return ctx.print(JSON.stringify({ outcome, reasons })), 1;
  ctx.print(`Inspection: ${outcome}. Hedge cannot approve this source${outcome === "incomplete" ? " until an inspection completes" : ""}.`);
  for (const reason of reasons) ctx.print(`- ${reason}`);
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
  const fetched = await fetchCommit(ctx, target.repo, target.ref);
  if (!fetched.ok) return stop(fetched.outcome, fetched.reasons.map((reason) => refusalOf(target.repo, reason)));
  const { repoKey, commitSha, files } = fetched;
  if (previous?.commitSha === commitSha) return ctx.print(json ? JSON.stringify({ outcome: "pinned", repoKey, commitSha }) : `${repoKey} is already pinned to ${commitSha}.`), 0;
  const plan = await ctx.plan();
  const inspected = await inspectStaticSource(files, { existingSkills: existingSkills(plan, previous?.dir) });
  if (inspected.outcome === "refused") return stop("refused", inspected.reasons);
  const diff = previous && diffSourceFiles(previous.files, files);
  view.print(`Pack source: ${repoKey} at ${commitSha}`);
  if (previous) await printChange(view, previous, diff!, inspected);
  printCard(view.print, inspected);
  if (diff !== undefined && diffUnread(previous!.files, files, diff)) return stop("incomplete", [`the diff from ${previous!.commitSha} is longer than the audit reads. Ask the person to review it, or pin a nearer commit with --ref`]);
  const inspectedAt = ctx.now().toISOString();
  const audit = await auditSource(auditRequest(repoKey, commitSha, inspected, diff), auditOptions(ctx, plan));
  view.print(formatUntrustedAuditReport(audit));
  if (audit.outcome === "incomplete") return stop("incomplete", ["the audit did not complete"]);
  const inspection: Inspection = {
    version: 1, repo: target.repo, repoKey, commitSha, capability: inspected.card.capability, verdict: audit.outcome, auditDigest: audit.auditDigest, epoch, inspectedAt,
    treeDigest: treeDigest(files), summary: audit.summary, findings: audit.findings, packs: inspected.packs.map((pack) => pack.name), skills: skillFolders(files),
  };
  await saveInspection(ctx.home, inspection);
  return printNext(ctx, inspection, target, json, { card: inspected.card, ...(diff === undefined ? {} : { changes: changedFiles(diff) }) });
}

async function printChange(ctx: Pick<SourceContext, "print">, previous: Previous, diff: string, inspected: Inspected) {
  const before = await inspectStaticSource(previous.files);
  const was = before.outcome === "ok" ? before.card.capability : "refused";
  const now = inspected.card.capability;
  ctx.print(`Update from ${previous.commitSha}: capability ${was === now ? `stays ${now}` : `${was} -> ${now}`}${was === "content-only" && now === "executable" ? ". It can now run code on your machines." : ""}`);
  ctx.print(showUntrusted("changed files", changedFiles(diff).join("\n") || "no file changed"));
}

const changedFiles = (diff: string) => diff.split("\n").filter((line) => /^(added|removed|changed|mode) /.test(line) || truncated.test(line));

function printNext(ctx: SourceContext, inspection: Inspection, target: Target, json: boolean, details: { card: CapabilityCard; changes?: string[] }) {
  const question = approvalQuestion(inspection);
  const name = target.name ?? suggestedName(inspection.repoKey);
  const command = `hedge source approve ${target.repo} --ref ${inspection.commitSha} --name ${name}`;
  if (json) {
    const { repoKey, commitSha, capability, verdict, auditDigest, epoch, summary, findings } = inspection;
    ctx.print(JSON.stringify({ repoKey, commitSha, capability, verdict, auditDigest, epoch, card: details.card, ...details.changes ? { changes: details.changes } : {}, summary, findings, question, options: [approveOption, cancelOption], approve: inspection.verdict === "block" ? `${command} --allow-blocked` : `${command} --thread <thread id>` }));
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

const suggestedName = (repoKey: string) => (repoKey.split(/[/:]/).at(-1) ?? "").toLowerCase().replace(/\.git$/, "").replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "pack-source";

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
  if (trustClassOf(ref, ctx.exempt) !== "third-party") throw new UsageError(`${name} is one of your ${trustClassOf(ref, ctx.exempt)} sources, and hedge source handles third-party sources only`);
  return ref;
}

async function update(args: string[], ctx: SourceContext) {
  const flags = parse(args, ["--ref"], ["--json"]);
  const ref = await thirdPartySource(ctx, one(flags, "source"));
  const repoKey = repoKeyOf(ref);
  const commitSha = ref.ref.toLowerCase();
  let files = await verifiedFiles(ctx, repoKey, commitSha);
  if (!files) {
    const fetched = await fetchCommit(ctx, ref.repo, commitSha);
    if (!fetched.ok) return stopped(ctx, fetched.outcome, [`the pinned commit ${commitSha} cannot be read for the diff`, ...fetched.reasons.map((reason) => refusalOf(ref.repo, reason))], flags.switches.has("--json"));
    files = fetched.files;
  }
  const previous = { commitSha, files, dir: verifiedSourceDir(sourceCache(ctx.home), repoKey, commitSha) };
  return inspectTarget(ctx, { repo: ref.repo, name: ref.name, ...(flags.values["--ref"] ? { ref: flags.values["--ref"] } : {}) }, flags.switches.has("--json"), previous);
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

async function approve(args: string[], ctx: SourceContext) {
  const flags = parse(args, ["--ref", "--name", "--thread"], ["--allow-blocked"]);
  const repo = one(flags, "repository");
  const commitSha = (flags.values["--ref"] ?? "").toLowerCase();
  const name = flags.values["--name"] ?? "";
  if (!isFullCommitSha(commitSha)) throw new UsageError("--ref takes the full commit SHA that hedge source inspect printed");
  if (!sourceName.test(name)) throw new UsageError("--name takes lowercase words joined by dashes");
  const remote = validateRemoteRepo(repo);
  if (!remote.ok) return ctx.fail(`hedge source: ${notARepository}`), 1;
  const { repoKey } = remote;
  const sources = await readProfileSources(ctx);
  const clash = sources.find((ref) => (ref.name === name) !== (repoKeyOf(ref) === repoKey));
  if (clash) return ctx.fail(`hedge source: your source ${clash.name} is ${clash.repo}. Pick another --name, or run hedge source update ${clash.name}.`), 1;
  const inspection = await readInspection(ctx.home, repoKey, commitSha);
  if (!inspection) return ctx.fail(`hedge source: no completed inspection of ${repoKey} at ${commitSha} on this machine. Run hedge source inspect ${repo} --ref ${commitSha} first.`), 1;
  const by = await approver(ctx, inspection, flags);
  if (typeof by === "string") return ctx.fail(by), 1;
  const fetched = await fetchCommit(ctx, repo, commitSha);
  if (!fetched.ok) return ctx.fail(`hedge source: ${fetched.reasons.map((reason) => refusalOf(repo, reason)).join("; ")}`), 1;
  if (fetched.repoKey !== repoKey || treeDigest(fetched.files) !== inspection.treeDigest) return ctx.fail(`hedge source: the files of ${commitSha} differ from the ones Hedge inspected. Inspect it again.`), 1;
  await materializeVerifiedSource(ctx.home, sourceCache(ctx.home), repoKey, commitSha, fetched.files);
  const verified = await verifyMaterializedSource(ctx.home, sourceCache(ctx.home), repoKey, commitSha);
  if (!verified.ok) return ctx.fail(`hedge source: the verified copy does not check out: ${verified.reason}`), 1;
  const { capability, verdict, auditDigest } = inspection;
  try {
    await appendApproval(ctx.home, { repoKey, commitSha, auditDigest, capability, verdict, ...by }, inspection.epoch, ledgerOf(ctx));
  } catch (error) {
    if (error instanceof StaleEpochError) return ctx.fail(`hedge source: ${error.message}`), 1;
    throw error;
  }
  if (ctx.hub) await knownLedger(ctx.home, { hub: ctx.hub }).catch(() => undefined);
  const pinned = { name, repo, ref: commitSha };
  const next = sources.some((ref) => ref.name === name) ? sources.map((ref) => (ref.name === name ? pinned : ref)) : [...sources, pinned];
  await saveAnswers(ctx.profileDir, { sources: next }, { push: true, decidedOn: { profile: ctx.profile, keys: ["sources"] } });
  ctx.print(`✓ Approved ${repoKey} at ${commitSha} and pinned it as the source ${name} in your profile.`);
  const off = inspection.packs.filter((pack) => !ctx.profile.packs.includes(pack));
  for (const pack of off) ctx.print(`Turn on its pack: hedge packs --add ${pack}`);
  for (const skill of inspection.packs.length ? [] : inspection.skills) ctx.print(`Turn on its skill: add "${name}:${skill}" to overrides.skills in your profile.`);
  ctx.print("Then run hedge apply. Read the source's SETUP.md only after that.");
  return 0;
}

async function sourcePacks(ctx: SourceContext, ref: SourceRef, repoKey: string) {
  const commitSha = ref.ref.toLowerCase();
  const fetched = async () => {
    const commit = await fetchCommit(ctx, ref.repo, commitSha);
    return commit.ok ? commit.files : undefined;
  };
  const files = (await verifiedFiles(ctx, repoKey, commitSha)) ?? (await fetched());
  return files && [...new Set(files.flatMap((file) => file.path.match(/^packs\/([^/]+)\/pack\.json$/)?.[1] ?? []))];
}

async function remove(args: string[], ctx: SourceContext) {
  const flags = parse(args, ["--reason"], []);
  const ref = await thirdPartySource(ctx, one(flags, "source"));
  const repoKey = repoKeyOf(ref);
  const reason = flags.values["--reason"];
  const packs = await sourcePacks(ctx, ref, repoKey);
  const inUse = [
    ...(packs === undefined ? [`Hedge cannot read which packs ${ref.name} ships at ${ref.ref}. Try again when ${withoutCredentials(ref.repo)} is reachable.`] : []),
    ...(packs ?? []).filter((pack) => ctx.profile.packs.includes(pack)).map((pack) => `Turn off its pack: hedge packs --remove ${pack}`),
    ...(ctx.profile.overrides?.skills ?? []).filter((skill) => skill.startsWith(`${ref.name}:`)).map((skill) => `Remove "${skill}" from overrides.skills in your profile.`),
    ...(await ctx.packSkills()).filter((item) => item.skill.startsWith(`${ref.name}:`) && !(packs ?? []).includes(item.pack)).map((item) => `Turn off the pack ${item.pack}, which links its skill ${item.skill}: hedge packs --remove ${item.pack}`),
  ];
  if (inUse.length) {
    ctx.fail(`hedge source: Hedge removed nothing, because your profile still uses ${ref.name}. First:`);
    for (const line of inUse) ctx.fail(`- ${line}`);
    ctx.fail(`Then run hedge source remove ${ref.name} again.`);
    return 1;
  }
  await appendRevoke(ctx.home, repoKey, { ...ledgerOf(ctx), ...(reason === undefined ? {} : { reason }) });
  const sources = await readProfileSources(ctx);
  await saveAnswers(ctx.profileDir, { sources: sources.filter((source) => source.name !== ref.name) }, { push: true, decidedOn: { profile: ctx.profile, keys: ["sources"] } });
  ctx.print(`✓ Revoked every approval of ${repoKey} and removed the source ${ref.name} from your profile.`);
  await prune(ctx, repoKey, sources.filter((source) => source.name !== ref.name && repoKeyOf(source) === repoKey).map((source) => source.ref.toLowerCase()));
  ctx.print("Run hedge apply to remove what its packs set up on this machine.");
  return 0;
}

async function prune(ctx: SourceContext, repoKey: string, pinned: string[]) {
  const root = join(sourceCache(ctx.home), ".verified", repoHash(repoKey));
  const steps = referencedThirdParty(await readLedger(ctx.home)).filter((origin) => origin.repoKey === repoKey).map((origin) => origin.commitSha);
  const owned = Object.values((await readOwners(ctx.home))?.packs ?? {}).filter((owner) => owner.repoKey === repoKey).map((owner) => owner.commitSha);
  const kept = (commit: string) => (steps.includes(commit) ? "a step it set up needs it for its undo" : owned.includes(commit) ? "hedge apply has not yet removed what its packs set up" : pinned.includes(commit) ? "another of your sources pins it" : undefined);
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
  const rows = (await readProfileSources(ctx)).map((ref) => {
    const trustClass = trustClassOf(ref, ctx.exempt);
    const repoKey = repoKeyOf(ref);
    if (trustClass !== "third-party") return { name: ref.name, trustClass, repoKey, ref: ref.ref, status: "exempt" };
    if ("error" in known) return { name: ref.name, trustClass, repoKey, ref: ref.ref, status: `unknown: ${known.error}` };
    const source = known.ledger.folded?.get(repoKey);
    const row = source?.approvals.get(ref.ref.toLowerCase());
    const status = row ? "approved" : (source?.epoch ?? 0) > 0 ? "revoked" : "held";
    return { name: ref.name, trustClass, repoKey, ref: ref.ref, status, epoch: source?.epoch ?? 0, ...(row ? { capability: row.capability, verdict: row.verdict } : {}), ...(known.ledger.mirror ? { fromMirror: true } : {}) };
  });
  if (flags.switches.has("--json")) return ctx.print(JSON.stringify(rows)), 0;
  if (!rows.length) ctx.print("Your profile has no pack sources.");
  for (const row of rows) ctx.print([row.name, row.trustClass, row.repoKey, row.ref, row.status, ..."capability" in row ? [row.capability, row.verdict] : [], ..."epoch" in row ? [`epoch ${row.epoch}`] : []].join("  "));
  return 0;
}
