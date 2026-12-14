import { closeSync, constants, fchmodSync, fstatSync, ftruncateSync, openSync, writeFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { arch, release } from "node:os";
import { join, resolve } from "node:path";
import type { CommandRunner } from "../adapters/run.ts";
import type { MachineFile, Profile } from "../pack/types.ts";
import { defaultSources, engineRepo } from "../setup/defaults.ts";
import { FlagError } from "../setup/flags.ts";
import { Stopped, type Terminal } from "../setup/terminal.ts";
import { recordedReleasesAtHead, releaseIn } from "../update.ts";
import { duration, usableSeconds, type SetupFailure, type SetupTimings } from "./triage-record.ts";
import { redact, type KnownName } from "./triage-redact.ts";
import { defaultProfileRepo, namesOnlyPublicRepos, readSnapshot, transcriptNamesOnlyPublicRepos, type Snapshot } from "./triage-snapshot.ts";

export type TriageContext = {
  home: string;
  engineRoot: string;
  platform: NodeJS.Platform;
  terminal: Terminal;
  capture: CommandRunner;
  hostname: string;
  env: Record<string, string | undefined>;
  /** Runs hedge doctor and returns what it printed. */
  doctor(): Promise<string[]>;
  now?: Date;
};

export type TriageReport = { title: string; body: string; clean(text: string): string; teamFree: boolean };

const transcriptLines = 400;
const bodyLimit = 60_000;
const issueUrl = `https://github.com/${engineRepo}/issues/new`;

/** hedge triage: builds a redacted report of this machine's setup, shows it, and with a yes opens an issue on the engine repo or saves it to a file. */
export async function triageCommand(args: string[], context: TriageContext): Promise<number> {
  const flags = parseFlags(args);
  const { terminal } = context;
  try {
    const note = flags.note ?? (flags.print || flags.save || flags.send ? undefined : await terminal.ask("What went wrong, in a few words? Press ↵ to skip: "));
    const report = await triageReport(context, await readSnapshot(context.home, context.engineRoot, context.env), note);
    terminal.print("");
    for (const line of [`# ${report.title}`, "", ...report.body.split("\n")]) terminal.print(line);
    terminal.print("");
    terminal.print("Hedge removed tokens, keys, email addresses, hostnames and home paths from this report. Read it before you send it.");
    if (flags.print) return 0;
    if (flags.save) return save(report, context, resolve(flags.save));
    if (flags.send && !report.teamFree) return terminal.print(refusal), await save(report, context), 1;
    if (flags.send) return send(report, context);
    terminal.print("");
    terminal.print("Send this report to the Hedge maintainer?");
    if (report.teamFree) terminal.print(`  1) Open a public issue on github.com/${engineRepo} with it`);
    else terminal.print(refusal);
    terminal.print("  2) Save it to a file that you send yourself (default)");
    terminal.print("  3) Neither");
    for (;;) {
      const choice = await terminal.ask("Press ↵ to save it, or type a number: ");
      if (choice === "1" && report.teamFree) return send(report, context);
      if (choice === "" || choice === "2") return save(report, context);
      if (choice === "3") return terminal.print("Nothing was sent or saved."), 0;
    }
  } catch (error) {
    if (!(error instanceof Stopped)) throw error;
    terminal.print("");
    terminal.print("Stopped. Nothing was sent.");
    return 130;
  }
}

const refusal = "Hedge cannot prove this report holds no private names, so it saves it to a file.";

/** Everything a maintainer needs to fix a setup problem, with secrets and names removed. */
export async function triageReport(context: TriageContext, snapshot: Snapshot, note?: string): Promise<TriageReport> {
  const { machine, profile, failure, timings } = snapshot;
  const [versions, doctor, gitName, origin, ownOrigin] = await Promise.all([
    versionLines(context, profile),
    context.doctor().catch((error: Error) => [`hedge doctor could not run: ${error.message}`]),
    firstLine(context, ["git", "config", "--global", "user.name"]),
    machine?.profileDir ? firstLine(context, ["git", "-C", machine.profileDir, "remote", "get-url", "origin"]) : Promise.resolve(undefined),
    machine?.profileDir ? onlyOwnValue(context, ["git", "-C", machine.profileDir, "--git-dir", ".git", "config", "--null", "--show-origin", "--get-all", "remote.origin.url"]) : Promise.resolve(undefined),
  ]);
  const ownRepo = defaultProfileRepo(ownOrigin);
  const known = knownNames(context.hostname, snapshot, gitName, origin, ownRepo);
  const clean = (text: string) => redact(scrubHeld(text), context.home, known);
  const described = note?.trim() ? clean(note.trim()) : "Not described.";
  const facts = clean([...setupLines(machine, failure, timings), "", "## Versions", "", ...versions].join("\n"));
  const checked = clean(doctor.map(scrubUnpinnedAdvisory).join("\n")).split("\n");
  const head = ["## What happened", "", described, "", "## Setup", "", facts, "", "## hedge doctor", "", fence(checked), "", ""].join("\n");
  const ending = "\n\nMade by `hedge triage`.";
  const transcript = { lines: snapshot.transcript.slice(-transcriptLines), cut: Math.max(0, snapshot.transcript.length - transcriptLines) };
  const lines = transcript.lines.length ? clean(transcript.lines.map(scrubUnpinnedAdvisory).join("\n")).split("\n") : [];
  const room = bodyLimit - head.length - ending.length - 200;
  let kept = lines.length;
  let size = lines.reduce((sum, line) => sum + line.length + 1, 0);
  while (kept > 0 && size > room) size -= lines[lines.length - kept--]!.length + 1;
  const shown = lines.slice(lines.length - kept);
  const cut = transcript.cut + lines.length - kept;
  const tail = [`## Setup transcript${cut ? ` (newest ${shown.length} lines)` : ""}`, "", shown.length ? fence(shown) : lines.length ? "The setup transcript is too long to include." : "No setup transcript on this machine."].join("\n");
  const title = shortenTo(clean(`hedge triage: ${note?.trim() || (failure ? `setup failed: ${failure.error}` : "setup report")}`).split("\n")[0]!, 120);
  const unchanged = (await readSnapshot(context.home, context.engineRoot, context.env)).fingerprint === snapshot.fingerprint;
  return { title, body: `${head}${tail}${ending}`, clean, teamFree: snapshot.teamFree && unchanged && transcriptNamesOnlyPublicRepos(snapshot.transcript, ownRepo) && [...snapshot.records, ownContextRepo(snapshot.contextRepo, ownRepo) ? "" : (snapshot.contextRepo ?? ""), note ?? "", versions[0] ?? ""].every(namesOnlyPublicRepos) };
}

function setupLines(machine: MachineFile | undefined, failure: SetupFailure | undefined, timings: SetupTimings | undefined) {
  const lines: string[] = [];
  if (!machine) lines.push("- No machine file: hedge setup has not saved progress on this machine.");
  else lines.push(`- Role: ${machine.role}${machine.coder ? ", a Coder workspace" : ""}`, `- Steps done: ${machine.setup?.done.length ? machine.setup.done.join(", ") : "none saved"}`);
  if (failure) lines.push(`- Failed at ${failure.at}${failure.step ? `, ${failure.step}` : ""}: ${failure.error}`);
  else lines.push("- No failed setup run is recorded.");
  const usable = usableSeconds(timings);
  if (usable !== undefined) lines.push(`- t_usable: ${duration(usable)}`);
  if (!timings) return [...lines, "- No setup timings recorded."];
  return [...lines, "", "| Step | Took | Waited on you | Result |", "| --- | --- | --- | --- |", ...timings.steps.map(timingRow)];
}

function timingRow(step: SetupTimings["steps"][number]) {
  const seconds = step.start && step.end ? Math.round((Date.parse(step.end) - Date.parse(step.start)) / 1000) : undefined;
  const took = seconds !== undefined && Number.isFinite(seconds) ? duration(seconds) : step.start ? "still running" : "";
  const result = [step.outcome ?? "", step.error ?? ""].filter(Boolean).join(": ");
  return `| ${cell(step.title ?? step.id)} | ${took} | ${step.blocked ? "yes" : "no"} | ${cell(result)} |`;
}

const cell = (text: string) => text.replace(/\|/g, "\\|").replace(/\n/g, " ");

async function versionLines(context: TriageContext, profile: Profile | undefined) {
  const os = context.platform === "darwin" ? ["sw_vers", "-productVersion"] : ["sh", "-c", '. /etc/os-release 2>/dev/null && echo "$PRETTY_NAME"'];
  const tools: Array<[string, string[]]> = [
    ["T3 Code", ["t3", "--version"]],
    ["Claude Code", ["claude", "--version"]],
    ["Codex", ["codex", "--version"]],
    ["gh", ["gh", "--version"]],
    ["Git", ["git", "--version"]],
    ["OS", os],
  ];
  const found = await Promise.all([["Engine", await engineVersion(context)] as const, ...tools.map(async ([label, command]) => [label, await firstLine(context, command)] as const)]);
  const lines = found.map(([label, value]) => `- ${label}: ${value ?? "not found"}`);
  const osLine = lines.pop()!;
  return [
    ...lines.slice(0, 1),
    `- Profile engine pin: ${profile ? `${profile.engine.repo}@${profile.engine.ref} (${profile.engine.channel})` : "no profile"}`,
    ...(profile ? [`- Packs: ${profile.packs.length ? profile.packs.join(", ") : "Base only"}; plan ${profile.plan}`] : []),
    ...lines.slice(1),
    `- Bun: ${Bun.version}`,
    `${osLine} (${context.platform} ${release()} ${arch()})`,
  ];
}

async function engineVersion(context: TriageContext) {
  const recorded = await context.capture(recordedReleasesAtHead(context.engineRoot), { signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
  const release = recorded?.code === 0 ? releaseIn(recorded.stdout) : undefined;
  if (!release) return await firstLine(context, ["git", "-C", context.engineRoot, "describe", "--tags", "--always", "--dirty"]);
  const commit = await firstLine(context, ["git", "-C", context.engineRoot, "describe", "--always", "--dirty", "--exclude=*"]);
  return commit?.endsWith("-dirty") ? `${release}-dirty` : release;
}

const ownContextRepo = (contextRepo: string | undefined, ownRepo: string | undefined) => contextRepo !== undefined && ownRepo !== undefined && contextRepo.toLowerCase() === ownRepo.toLowerCase();

async function onlyOwnValue(context: TriageContext, command: string[]) {
  const answer = await context.capture(command, { signal: AbortSignal.timeout(10_000), home: context.home, clearEnv: Object.keys(Bun.env).filter((name) => name.startsWith("GIT_")) }).catch(() => undefined);
  const [file, value, ...rest] = answer?.code === 0 ? answer.stdout.split("\0") : [];
  return file === "file:.git/config" && rest.length === 1 && rest[0] === "" ? value : undefined;
}

async function firstLine(context: TriageContext, command: string[]) {
  const answer = await context.capture(command, { signal: AbortSignal.timeout(10_000) }).catch(() => undefined);
  const line = answer?.code === 0 ? answer.stdout.trim().split("\n")[0]?.trim() : undefined;
  return line || undefined;
}

const publicSourceNames = new Set(defaultSources.map((source) => source.name));

function scrubUnpinnedAdvisory(line: string): string {
  return line.replace(
    /^(\s*Note: The pack source )([a-z0-9][a-z0-9-]*)( is not pinned to a commit SHA\. Pin its ref in hedge\.json, so each apply loads the same packs, even offline\.)$/,
    (match, prefix, name, suffix) => (publicSourceNames.has(name) ? match : `${prefix}<private source>${suffix}`),
  );
}

const heldLine = /^(\s*(?:To do|Note|Fix): ).*Hedge holds.*$/;

function scrubHeld(text: string): string {
  return text.split("\n").map((line) => line.replace(heldLine, "$1Hedge holds a pack source outside your defaults, team, and profile until someone approves it.")).join("\n");
}

function knownNames(hostname: string, { machine, profile, sources }: Snapshot, gitName: string | undefined, origin: string | undefined, ownRepo: string | undefined): KnownName[] {
  const names: KnownName[] = [];
  const profileRepo = origin?.match(/github\.com[:/]([^/\s]+\/[^/\s]+?)(?:\.git)?$/)?.[1];
  for (const repo of [profileRepo, ownRepo, ownRepo?.split("/")[1]]) if (repo) names.push({ text: repo, as: "<profile repo>" });
  const owner = ownRepo?.split("/")[0];
  if (owner) names.push({ text: owner, as: "<profile owner>" });
  const settings = { ...machine?.setup?.draft?.settings, ...profile?.settings };
  for (const value of Object.values(settings)) {
    const repo = typeof value === "string" ? value.match(/^(?:https:\/\/github\.com\/|git@github\.com:)?([\w.-]+\/[\w.-]+?)(?:\.git)?$/)?.[1] : undefined;
    if (repo) names.push({ text: repo, as: "<private repo>" });
  }
  for (const name of [hostname, machine?.name]) if (name && name !== "localhost") names.push({ text: name, as: "<this machine>" }, { text: name.split(".")[0]!, as: "<this machine>" });
  if (profile?.hub) names.push({ text: profile.hub, as: "<hub>" });
  const devboxes = [...new Set([machine?.devboxes, profile?.devboxes].flatMap((list) => (Array.isArray(list) ? list.filter((host): host is string => typeof host === "string" && host.isWellFormed()) : [])))].filter((host) => host !== profile?.hub);
  devboxes.forEach((host, index) => names.push({ text: host, as: `<devbox ${index + 1}>` }));
  const publicRepos = new Set([engineRepo, ...defaultSources.map((source) => source.repo)]);
  for (const source of sources) if (!publicRepos.has(source.repo)) names.push({ text: source.repo, as: `<${source.name} source>` });
  if (gitName) names.push({ text: gitName, as: "<name>" });
  return names;
}

function shortenTo(text: string, limit: number) {
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text;
}

function fence(lines: string[]) {
  const text = lines.join("\n").replace(/```/g, "'''");
  return ["```text", text || "(nothing printed)", "```"].join("\n");
}

async function send(report: TriageReport, context: TriageContext) {
  const answer = await context.capture(["gh", "issue", "create", "--repo", engineRepo, "--title", report.title, "--body-file", "-"], { input: report.body }).catch((error: Error) => ({ code: 1, stdout: "", stderr: error.message }));
  const url = answer.stdout.trim().split("\n").find((line) => line.startsWith("https://"));
  if (answer.code === 0 && url) return context.terminal.print(`✓ Opened ${url}`), 0;
  const why = (answer.stderr ?? answer.stdout).trim().split("\n").at(-1) || `gh exited ${answer.code}`;
  context.terminal.print(`Could not open the issue: ${report.clean(why)}`);
  const path = await write(report, context);
  context.terminal.print(`Saved the report to ${path}. Open ${issueUrl} and paste it there.`);
  return 1;
}

async function save(report: TriageReport, context: TriageContext, chosen?: string) {
  const path = await write(report, context, chosen);
  context.terminal.print(`✓ Saved the report to ${path}. ${report.teamFree ? `Send it to the Hedge maintainer, or open ${issueUrl} and paste it.` : `It may name private repos, so do not post it in a public issue. Send the file in a private message to the person who set up Hedge for your team. If you set up Hedge alone, or your team lets you share those names, open ${issueUrl} and ask the Hedge maintainer for a private channel. Do not attach the file there.`}`);
  return 0;
}

async function write(report: TriageReport, context: TriageContext, chosen?: string) {
  const text = `# ${report.title}\n\n${report.body}\n`;
  if (chosen) return saveTo(chosen, text), chosen;
  const stamp = (context.now ?? new Date()).toISOString().slice(0, 16).replace(/:/g, "-");
  for (let index = 1; ; index++) {
    const path = join(context.home, `hedge-triage-${stamp}${index > 1 ? `-${index}` : ""}.md`);
    const file = await open(path, "wx", 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    if (!file) continue;
    try {
      await file.writeFile(text);
    } catch (error) {
      await file.truncate(0);
      throw error;
    } finally {
      await file.close();
    }
    return path;
  }
}

const saveRefusals: Record<string, string> = { ELOOP: "is a link; pass the file it points to", EACCES: "is read-only", EPERM: "is read-only", EROFS: "is read-only", ENXIO: "is not a regular file", EISDIR: "is not a regular file" };

function saveTo(chosen: string, text: string) {
  const refused = (error: NodeJS.ErrnoException): never => {
    const refusal = saveRefusals[error.code ?? ""];
    throw refusal ? new FlagError(`${chosen} ${refusal}`) : error;
  };
  const opened = (flags: number) => {
    try {
      return openSync(chosen, flags, 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST" && flags & constants.O_EXCL) return undefined;
      return refused(error as NodeJS.ErrnoException);
    }
  };
  const created = opened(constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW);
  const file = created ?? opened(constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)!;
  try {
    const kind = fstatSync(file);
    if (!kind.isFile()) throw new FlagError(`${chosen} is not a regular file`);
    if (created === undefined && !(kind.mode & 0o222)) throw new FlagError(`${chosen} is read-only`);
    if (kind.nlink > 1) throw new FlagError(`${chosen} has another hard link; pass a new file`);
    if (process.getuid && kind.uid !== process.getuid()) throw new FlagError(`${chosen} belongs to another user; pass a file of your own`);
    fchmodSync(file, 0o600);
    ftruncateSync(file, 0);
    writeFileSync(file, text);
  } finally {
    closeSync(file);
  }
}

type TriageFlags = { note?: string; print: boolean; save?: string; send: boolean };

function parseFlags(args: string[]): TriageFlags {
  const flags: TriageFlags = { print: false, send: false };
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    const value = () => {
      const next = args[++index];
      if (next === undefined) throw new FlagError(`${arg} needs a value`);
      return next;
    };
    if (arg === "--note") flags.note = value();
    else if (arg === "--save") flags.save = value();
    else if (arg === "--print") flags.print = true;
    else if (arg === "--send") flags.send = true;
    else throw new FlagError(`unknown option ${arg}`);
  }
  if ([flags.print, flags.save !== undefined, flags.send].filter(Boolean).length > 1) throw new FlagError("pick one of --print, --save and --send");
  return flags;
}
