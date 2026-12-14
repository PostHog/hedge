export type SourceField = "repo" | "ref";

export type SourceInput = Record<SourceField, string>;

export type SourcePick = { repo: string; ref?: string };

export type SourceCheck = { pick?: SourcePick; problems: Partial<Record<SourceField, string>> };

const ownerForm = /^[A-Za-z0-9]+(?:-[A-Za-z0-9]+)*$/;
const nameForm = /^[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const commitForm = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/;
const longestOwner = 39;
const longestName = 100;
const sourceFields: SourceField[] = ["repo", "ref"];

export const sourceProblems: Record<SourceField, string> = {
  repo: "Use owner/repo, such as acme/hedge-packs, with no spaces. The owner takes letters, digits, and single dashes. The repo takes letters, digits, dots, dashes, and underscores, and does not end in .git.",
  ref: "Use a full commit SHA of 40 or 64 hex characters, with no spaces. A branch, a tag, or a short SHA does not pin a commit.",
};

export type LinkRefusal = "invalid" | "empty" | "repeated";

export const refusedFromLink: Record<SourceField, Record<LinkRefusal, string>> = {
  repo: {
    invalid: "The link held a repository that is not owner/repo, so this page left it out. Type the repository yourself.",
    empty: "The link held an empty repository, so this page left it out. Type the repository yourself.",
    repeated: "The link held more than one repository, so this page left them all out. Type the repository yourself.",
  },
  ref: {
    invalid: "The link held a commit that is not a full commit SHA, so this page left it out. Type the full SHA yourself, or leave it empty.",
    empty: "The link held an empty commit, so this page left it out. Type the full SHA yourself, or leave it empty.",
    repeated: "The link held more than one commit, so this page left them all out. Type the full SHA yourself, or leave it empty.",
  },
};

export function isRepo(value: string) {
  const parts = value.split("/");
  if (parts.length !== 2) return false;
  const [owner, name] = parts as [string, string];
  return owner.length <= longestOwner && ownerForm.test(owner) && name.length <= longestName && nameForm.test(name) && !/\.git$/i.test(name);
}

export const isCommit = (value: string) => commitForm.test(value);

const fits = (field: SourceField, value: string) => (field === "repo" ? isRepo(value) : isCommit(value));

export type LinkedSource = { input: SourceInput; refused: Partial<Record<SourceField, LinkRefusal>> };

export function readSourceLink(search: string): LinkedSource {
  const query = new URLSearchParams(search);
  const input: SourceInput = { repo: "", ref: "" };
  const refused: LinkedSource["refused"] = {};
  for (const field of sourceFields) {
    const values = query.getAll(field);
    if (values.length === 0) continue;
    const value = values[0]!;
    if (values.length > 1) refused[field] = "repeated";
    else if (value === "") refused[field] = "empty";
    else if (!fits(field, value)) refused[field] = "invalid";
    else input[field] = value;
  }
  return { input, refused };
}

export function checkSource(input: SourceInput): SourceCheck {
  const { repo, ref } = input;
  const problems: SourceCheck["problems"] = {};
  if (repo && !isRepo(repo)) problems.repo = sourceProblems.repo;
  if (ref && !isCommit(ref)) problems.ref = sourceProblems.ref;
  if (!repo || problems.repo || problems.ref) return { problems };
  return { pick: ref ? { repo, ref: ref.toLowerCase() } : { repo }, problems };
}

export const addPackPrompt = ({ repo, ref }: SourcePick) => `/hedge add pack ${repo}${ref ? ` --ref ${ref}` : ""}`;

export const addPackTemplate = "/hedge add pack <owner/repo>";

export const shareLink = (extendUrl: string, { repo, ref }: SourcePick) => `${extendUrl}?repo=${repo}${ref ? `&ref=${ref}` : ""}`;

export const markdownText = (value: string) => value.replace(/[\\`*_[\]<>]/g, "\\$&");

export const readmeLink = (extendUrl: string, pick: SourcePick) => `[Add ${markdownText(pick.repo)} to Hedge](${shareLink(extendUrl, pick)})`;

export function pagesUrl(engineRepo: string) {
  const [owner, name] = engineRepo.split("/");
  return `https://${owner!.toLowerCase()}.github.io/${name}/`;
}

export const engineFile = (engineRepo: string, path: string) => `https://github.com/${engineRepo}/blob/main/${path}`;

export const engineFolder = (engineRepo: string, path: string) => `https://github.com/${engineRepo}/tree/main/${path}`;

const rawFile = (engineRepo: string, path: string) => `https://raw.githubusercontent.com/${engineRepo}/main/${path}`;

export function buildPackPrompt(engineRepo: string) {
  const extendUrl = `${pagesUrl(engineRepo)}extend/`;
  return [
    `Build a Hedge pack with me. Read ${rawFile(engineRepo, "docs/packs.md")} and follow it.`,
    "",
    "1. Ask me what the pack should do. Then tell me if it stays content-only or is executable. It stays content-only when every pack.json uses only schema, name, title, summary, day, cost, risk, requires, instructions, guides, skills, workflows, and settings, and every file has no executable bit and is .md, .markdown, .txt, an image (.png, .gif, .webp, .jpg, .jpeg), LICENSE, NOTICE, COPYING, .gitignore, .gitattributes, or packs/<name>/pack.json. Any other pack.json field, such as files, config, jobs, steps, or checks, any other file (such as a script or another .json file), or an executable bit makes it executable.",
    `2. Make a public GitHub repository. For a pack, write packs/<name>/pack.json with "schema": 1. For skills only, write skills/<name>/SKILL.md and no packs/ folder. Start from ${engineFolder(engineRepo, "examples/starter-pack")}.`,
    `3. Keep pack.json to the fields of ${rawFile(engineRepo, "docs/pack.schema.json")}. Use no pack.ts, no symlinks, and no submodules. Put each file target under .config/hedge/packs/<name>/, .local/share/hedge/packs/<name>/, .config/hedge/hooks/<Event>/, or .config/hedge/mcp-gateway/upstreams/. Set config keys only as mcpServers.<name> for Claude, mcp_servers.<name> for Codex, or providerInstances.<id> for T3.`,
    "4. Run `hedge source validate <dir>` on the repository, and fix each problem that it prints. It reads pack.json as data and runs nothing from the repository.",
    `5. Commit and push. Then give me the full commit SHA and the share link ${extendUrl}?repo=<owner/repo>&ref=<sha> for the README.`,
  ].join("\n");
}
