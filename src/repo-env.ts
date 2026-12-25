const repoLocation = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_IMPLICIT_WORK_TREE",
  "GIT_COMMON_DIR",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_SHALLOW_FILE",
  "GIT_GRAFT_FILE",
  "GIT_NO_REPLACE_OBJECTS",
  "GIT_REPLACE_REF_BASE",
  "GIT_PREFIX",
  "GIT_QUARANTINE_PATH",
];

/** The environment without the repository a Git hook set, so git -C <dir> works on <dir> and not on the repository that ran the hook. */
export function withoutRepoEnv(env: Record<string, string | undefined> = Bun.env): Record<string, string | undefined> {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !repoLocation.includes(name)));
}

export function promptlessGitEnv(env: Record<string, string | undefined> = Bun.env): Record<string, string | undefined> {
  const { GIT_SSH_COMMAND, ...rest } = withoutRepoEnv(env);
  return { ...rest, ...(GIT_SSH_COMMAND ? { GIT_SSH_COMMAND } : {}), GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "true", SSH_ASKPASS: "false", SSH_ASKPASS_REQUIRE: "force" };
}

const namesItsRepository = ["-C", "clone"];

/** The environment without gh's debug switches: gh logs to standard error, where Hedge reads its errors. */
export function ghEnv(env: Record<string, string | undefined> = Bun.env): Record<string, string | undefined> {
  const { DEBUG, GH_DEBUG, ...rest } = env;
  return rest;
}

/** git -C <dir> and git clone name their repository, so a hook's repository must not override it. */
export function envFor(command: string[], env: Record<string, string | undefined> = Bun.env) {
  if (command[0] === "gh") return ghEnv(env);
  return command[0] === "git" && namesItsRepository.includes(command[1] ?? "") ? withoutRepoEnv(env) : env;
}
