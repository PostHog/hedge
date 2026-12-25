import type { Machine } from "./commands.ts";

const inspect = `query($owner:String!,$name:String!){
  viewer{id login}
  repository(owner:$owner,name:$name){
    id nameWithOwner visibility viewerPermission isEmpty defaultBranchRef{
      name branchProtectionRule{...rule}
      target{... on Commit{oid signature{isValid signer{id}} tree{entries{name type mode}}}}
    }
    branchProtectionRules(first:1){totalCount nodes{...rule}}
  }
}
fragment rule on BranchProtectionRule{
  pattern creator{login} isAdminEnforced restrictsPushes blocksCreations allowsDeletions allowsForcePushes lockBranch requiresApprovingReviews
  pushAllowances(first:1){totalCount nodes{actor{... on User{id}}}}
  bypassForcePushAllowances(first:1){totalCount}
}`;

const protect = `mutation($input:CreateBranchProtectionRuleInput!){
  createBranchProtectionRule(input:$input){branchProtectionRule{id}}
}`;

type Rule = {
  pattern: string; creator: { login: string } | null; isAdminEnforced: boolean; restrictsPushes: boolean;
  blocksCreations: boolean; allowsDeletions: boolean; allowsForcePushes: boolean; lockBranch: boolean; requiresApprovingReviews: boolean;
  pushAllowances: { totalCount: number; nodes: { actor: { id?: string } | null }[] };
  bypassForcePushAllowances: { totalCount: number };
};

type Policy = {
  viewer: { id: string; login: string };
  repository: {
    id: string; nameWithOwner: string; visibility: string; viewerPermission: string;
    isEmpty: boolean; defaultBranchRef: {
      name: string; branchProtectionRule: Rule | null;
      target: { oid: string; signature: { isValid: boolean; signer: { id: string } | null } | null; tree: { entries: { name: string; type: string; mode: number }[] } };
    } | null;
    branchProtectionRules: { totalCount: number; nodes: Rule[] };
  };
};

export async function orgProfile(machine: Pick<Machine, "exec">, repo: string, login: string, create = false, tracked?: string, choseOrg = false) {
  const [owner, name] = repo.split("/");
  const stop = new Error(`Check the contents of ${repo} before using it. In GitHub, create a classic rule for its default branch yourself. Restrict pushes and branch creation to ${login} only. Disallow bypasses, deletion and force pushes. Run hedge setup again.`);
  const github = async (query: string, variables: Record<string, unknown>) => {
    const answer = await machine.exec(["gh", "api", "graphql", "--input", "-"], { input: JSON.stringify({ query, variables }) });
    const failed = new Error(`GitHub could not ${query === inspect ? "read" : "create"} branch protection for ${repo}. Check that the repo exists, GitHub is reachable, and you have admin access and private branch protection. Run hedge setup again.`);
    if (answer.code !== 0) throw failed;
    let result;
    try { result = JSON.parse(answer.stdout); } catch { throw failed; }
    if (result?.errors || !result?.data) throw failed;
    return result.data;
  };
  const read = async () => {
    const { viewer, repository }: Policy = await github(inspect, { owner: owner!, name: name! });
    if (!viewer?.id || viewer.login !== login || !repository?.id || repository.nameWithOwner.toLowerCase() !== repo.toLowerCase()) throw stop;
    if (repository.visibility !== "PRIVATE" || repository.viewerPermission !== "ADMIN") throw new Error(`Use a private profile repo where ${login} is an admin. Check ${repo} and run hedge setup again.`);
    if (!repository.defaultBranchRef?.name && !repository.isEmpty) throw stop;
    return { viewer, repository };
  };
  const { viewer, repository } = await read();
  const head = repository.defaultBranchRef;
  const tip = head?.target;
  const user = login.toLowerCase();
  const named = [`${user}-hedge`, `hedge-profile-${user}`, `fleet-profile-${user}`].includes(name!.toLowerCase());
  if (tracked && tracked !== (head?.name ?? "main")) throw new Error(`Use the protected branch ${head?.name ?? "main"} of ${repo} for your profile.`);
  const entries = tip?.tree.entries ?? [];
  const unprotected = repository.branchProtectionRules.totalCount === 0;
  if (named && unprotected) {
    const link = entries.find((entry) => entry.mode === 0o120000 && ["hedge.json", "fleet.json", "README.md", "about-me.md", "install.sh"].includes(entry.name));
    if (link) throw new Error(`${repo} holds ${link.name} as a link. Replace the link with a file, then run hedge setup again.`);
  }
  const file = ["hedge.json", "fleet.json"].find((name) => entries.some((entry) => entry.type === "blob" && [0o100644, 0o100755].includes(entry.mode) && entry.name === name));
  const migrate = head?.name === "main" && tip?.oid && tip.signature?.isValid && tip.signature.signer?.id === viewer.id && file;
  if (create && (!repository.isEmpty || !unprotected)) throw stop;
  const install = named && unprotected && (repository.isEmpty || migrate);
  if (install && migrate && !choseOrg) {
    const saved = await machine.exec(["gh", "api", `repos/${repo}/contents/${file}?ref=${tip.oid}`, "--jq", ".content"]);
    if (saved.code !== 0) throw stop;
    let preference;
    try { preference = JSON.parse(Buffer.from(saved.stdout, "base64").toString("utf8")).settings?.["base.profileOwner"]; }
    catch { throw stop; }
    if (preference === "own") throw new Error(`${repo} specifies base.profileOwner=own. Check the profile owner before using this organization profile.`);
    if (preference !== undefined && preference !== "org") throw stop;
  }
  if (install) {
    await github(protect, { input: {
      repositoryId: repository.id, pattern: "main", restrictsPushes: true, pushActorIds: [viewer.id],
      isAdminEnforced: true, blocksCreations: true, allowsForcePushes: false, allowsDeletions: false, requiresApprovingReviews: false,
    } });
  }
  const checked = install ? (await read()).repository : repository;
  if (install && (checked.isEmpty !== repository.isEmpty || checked.defaultBranchRef?.target.oid !== tip?.oid || checked.defaultBranchRef?.name !== head?.name)) throw stop;
  const rules = checked.branchProtectionRules;
  const branch = checked.defaultBranchRef?.name ?? "main";
  const rule = checked.defaultBranchRef ? checked.defaultBranchRef.branchProtectionRule : rules.totalCount === 1 && rules.nodes[0];
  if (rule && (rule.lockBranch || rule.requiresApprovingReviews)) throw new Error(`The rule on ${repo} prevents automatic profile updates. Check branch locking and required reviews.`);
  if (checked.id !== repository.id || (create && !checked.isEmpty) || !rule || rule.pattern !== branch
    || rule.creator?.login !== login || !rule.isAdminEnforced || !rule.restrictsPushes || !rule.blocksCreations || rule.allowsDeletions !== false || rule.allowsForcePushes !== false
    || rule.bypassForcePushAllowances?.totalCount !== 0 || rule.pushAllowances.totalCount !== 1 || rule.pushAllowances.nodes[0]?.actor?.id !== viewer.id) throw stop;
  return branch;
}
