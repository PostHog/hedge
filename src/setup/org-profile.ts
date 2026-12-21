import type { Machine } from "./commands.ts";

const inspect = `query($owner:String!,$name:String!){
  viewer{id login}
  repository(owner:$owner,name:$name){
    id nameWithOwner visibility viewerPermission isEmpty defaultBranchRef{
      name branchProtectionRule{...rule}
      target{... on Commit{oid signature{isValid signer{id}} tree{entries{name type}}}}
    }
    branchProtectionRules(first:1){totalCount nodes{...rule}}
  }
}
fragment rule on BranchProtectionRule{
  pattern creator{login} isAdminEnforced restrictsPushes blocksCreations allowsDeletions allowsForcePushes
  pushAllowances(first:1){totalCount nodes{actor{... on User{id}}}}
}`;

const protect = `mutation($repo:ID!,$user:ID!){
  createBranchProtectionRule(input:{
    repositoryId:$repo,pattern:"main",restrictsPushes:true,pushActorIds:[$user],
    isAdminEnforced:true,blocksCreations:true,allowsForcePushes:false,allowsDeletions:false,requiresApprovingReviews:false
  }){branchProtectionRule{id}}
}`;

type Rule = {
  pattern: string; creator: { login: string } | null; isAdminEnforced: boolean; restrictsPushes: boolean;
  blocksCreations: boolean; allowsDeletions: boolean; allowsForcePushes: boolean;
  pushAllowances: { totalCount: number; nodes: { actor: { id?: string } | null }[] };
};

type Policy = {
  viewer: { id: string; login: string };
  repository: {
    id: string; nameWithOwner: string; visibility: string; viewerPermission: string;
    isEmpty: boolean; defaultBranchRef: {
      name: string; branchProtectionRule: Rule | null;
      target: { oid: string; signature: { isValid: boolean; signer: { id: string } | null } | null; tree: { entries: { name: string; type: string }[] } };
    } | null;
    branchProtectionRules: { totalCount: number; nodes: Rule[] };
  };
};

export async function orgProfile(machine: Pick<Machine, "exec">, repo: string, login: string, create = false) {
  const [owner, name] = repo.split("/");
  if (owner!.toLowerCase() === login.toLowerCase()) return;
  const stop = new Error(`Check the contents of ${repo} before using it. In GitHub, create a classic rule for its default branch yourself. Restrict pushes and branch creation to ${login} only. Disallow bypasses, deletion and force pushes. Run hedge setup again.`);
  const github = async (query: string, variables: Record<string, string>) => {
    const answer = await machine.exec(["gh", "api", "graphql", "--input", "-"], { input: JSON.stringify({ query, variables }) });
    const failed = new Error(`GitHub could not ${query === inspect ? "read" : "create"} branch protection for ${repo}. Check your admin access and that your plan supports private branch protection. Run hedge setup again.`);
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
  const migrate = named && head?.name === "main" && tip?.oid && tip.signature?.isValid && tip.signature.signer?.id === viewer.id
    && tip.tree.entries.some((entry) => entry.type === "blob" && ["hedge.json", "fleet.json"].includes(entry.name));
  if (create && (!repository.isEmpty || repository.branchProtectionRules.totalCount !== 0)) throw stop;
  const install = create || (migrate && repository.branchProtectionRules.totalCount === 0);
  if (install) {
    await github(protect, { repo: repository.id, user: viewer.id });
  }
  const checked = install ? (await read()).repository : repository;
  if (install && (checked.defaultBranchRef?.target.oid !== tip?.oid || checked.defaultBranchRef?.name !== head?.name)) throw stop;
  const rules = checked.branchProtectionRules;
  const branch = checked.defaultBranchRef?.name ?? "main";
  const rule = checked.defaultBranchRef ? checked.defaultBranchRef.branchProtectionRule : rules.totalCount === 1 && rules.nodes[0];
  if (checked.id !== repository.id || (create && !checked.isEmpty) || !rule || rule.pattern !== branch
    || rule.creator?.login !== login || !rule.isAdminEnforced || !rule.restrictsPushes || !rule.blocksCreations || rule.allowsDeletions !== false || rule.allowsForcePushes !== false
    || rule.pushAllowances.totalCount !== 1 || rule.pushAllowances.nodes[0]?.actor?.id !== viewer.id) throw stop;
  return branch;
}
