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
  return { ...rest, ...(GIT_SSH_COMMAND ? { GIT_SSH_COMMAND } : {}), ...nightlyGitHubOverHttps(env), GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "true", SSH_ASKPASS: "false", SSH_ASKPASS_REQUIRE: "force" };
}

/** A nightly job runs while the SSH agent may be locked, so it reaches GitHub over https with the gh token, without the global config that may force SSH. */
function nightlyGitHubOverHttps(env: Record<string, string | undefined>) {
  const gh = env.HEDGE_NIGHTLY ? Bun.which("gh", { PATH: env.PATH ?? "" }) : null;
  if (!gh) return {};
  const sshUser = "git";
  const settings = [["url.https://github.com/.insteadOf", `${sshUser}@github.com:`], ["url.https://github.com/.insteadOf", `ssh://${sshUser}@github.com/`], ["credential.https://github.com.helper", `!'${gh}' auth git-credential`]];
  const first = Number(env.GIT_CONFIG_COUNT) || 0;
  const entries = settings.flatMap(([key, value], index) => [[`GIT_CONFIG_KEY_${first + index}`, key], [`GIT_CONFIG_VALUE_${first + index}`, value]]);
  return { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_COUNT: String(first + settings.length), ...Object.fromEntries(entries) };
}

const namesItsRepository = ["-C", "clone"];

/** git -C <dir> and git clone name their repository, so a hook's repository must not override it. */
export function envFor(command: string[], env: Record<string, string | undefined> = Bun.env) {
  return command[0] === "git" && namesItsRepository.includes(command[1] ?? "") ? withoutRepoEnv(env) : env;
}
