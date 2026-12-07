export type SourceField = "repo" | "ref";

export type SourceInput = Record<SourceField, string>;

export type SourcePick = { repo: string; ref?: string };

export type SourceCheck = { pick?: SourcePick; problems: Partial<Record<SourceField, string>> };

const repoForm = /^[A-Za-z0-9_][A-Za-z0-9._-]*\/[A-Za-z0-9_][A-Za-z0-9._-]*$/;
const commitForm = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/;
const longestRepo = 140;

export const sourceProblems: Record<SourceField, string> = {
  repo: "Use owner/repo, such as acme/hedge-packs, with only letters, digits, dots, dashes, and underscores.",
  ref: "Use a full commit SHA of 40 or 64 hex characters. A branch, a tag, or a short SHA does not pin a commit.",
};

export const refusedFromLink: Record<SourceField, string> = {
  repo: "The link held a repository that is not owner/repo, so this page left it out. Type the repository yourself.",
  ref: "The link held a commit that is not a full commit SHA, so this page left it out. Type the full SHA yourself, or leave it empty.",
};

export const isRepo = (value: string) => value.length <= longestRepo && repoForm.test(value) && value.split("/").every((segment) => segment !== "." && segment !== "..");

export const isCommit = (value: string) => commitForm.test(value);

export function checkSource(input: SourceInput): SourceCheck {
  const repo = input.repo.trim();
  const ref = input.ref.trim();
  const problems: SourceCheck["problems"] = {};
  if (repo && !isRepo(repo)) problems.repo = sourceProblems.repo;
  if (ref && !isCommit(ref)) problems.ref = sourceProblems.ref;
  if (!repo || problems.repo || problems.ref) return { problems };
  return { pick: ref ? { repo, ref: ref.toLowerCase() } : { repo }, problems };
}

export const addPackPrompt = ({ repo, ref }: SourcePick) => `/hedge add pack ${repo}${ref ? ` --ref ${ref}` : ""}`;

export const addPackTemplate = "/hedge add pack <owner/repo>";

export const shareLink = (extendUrl: string, { repo, ref }: SourcePick) => `${extendUrl}?repo=${repo}${ref ? `&ref=${ref}` : ""}`;

export const readmeLink = (extendUrl: string, pick: SourcePick) => `[Add ${pick.repo} to Hedge](${shareLink(extendUrl, pick)})`;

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
    "1. Ask me what the pack should do. Then tell me if it stays content-only, with only instructions, guides, skills, workflows, and settings, or if it is executable because it runs code, such as a hook, a command, a job, or an MCP server.",
    `2. Make a public GitHub repository. For a pack, write packs/<name>/pack.json with "schema": 1. For skills only, write skills/<name>/SKILL.md and no packs/ folder. Start from ${engineFolder(engineRepo, "examples/starter-pack")}.`,
    `3. Keep pack.json to the fields of ${rawFile(engineRepo, "docs/pack.schema.json")}. Use no pack.ts, no symlinks, and no submodules. Put each file target under .config/hedge/packs/<name>/, .local/share/hedge/packs/<name>/, .config/hedge/hooks/<Event>/, or .config/hedge/mcp-gateway/upstreams/. Set config keys only as mcpServers.<name> for Claude, mcp_servers.<name> for Codex, or providerInstances.<id> for T3.`,
    "4. Run `hedge source validate <dir>` on the repository, and fix each problem that it prints.",
    `5. Commit and push. Then give me the full commit SHA and the share link ${extendUrl}?repo=<owner/repo>&ref=<sha> for the README.`,
  ].join("\n");
}
