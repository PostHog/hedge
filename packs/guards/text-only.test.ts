import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolateGit } from "../../src/testing/git.ts";
import { guard } from "./hooks/guards.ts";

isolateGit();
let home: string;
const inherited = process.env.GH_CONFIG_DIR;
beforeAll(() => {
  home = mkdtempSync(join(tmpdir(), "text-only-"));
  process.env.GH_CONFIG_DIR = join(home, "gh");
});
afterAll(() => {
  if (inherited === undefined) delete process.env.GH_CONFIG_DIR;
  else process.env.GH_CONFIG_DIR = inherited;
  rmSync(home, { recursive: true, force: true });
});

const refusal = (command: string) => guard({ tool_name: "Bash", tool_input: { command }, cwd: home }, home, home)?.hookSpecificOutput.permissionDecisionReason;

describe("a word such as env, exec or sudo beside a gh call", () => {
  test.each([
    `gh pr list -R o/r --search "x"; git grep -n "codex exec\\|/dev/null" origin/main -- packs/guards/lib`,
    `git grep -n "GH_TOKEN\\|sudo" origin/main; gh pr list -R o/r`,
    `git grep exec; gh pr list`,
    `gh pr list; grep -rnE "^(env|exec)$" --include=*.ts src | head -5`,
    `rg -n 'GH_CONFIG_DIR|HOME=' packs 2>/dev/null | sort -u | wc -l && gh pr list`,
    `gh search code "sudo; env -i gh" --limit 5`,
    `gh pr list --jq '.[] | env.HOME'`,
    `gh pr list --json title | jq -r '.[] | env.HOME'`,
    `echo "== env and exec =="; gh pr list`,
    `cd src && sed -n '1,20p' env.ts; gh pr view 1`,
    `git -C . log --oneline --grep "exec" -5; gh pr list`,
    `git commit -m "Run sudo; then exec" && gh pr create --title "Drop sudo" --body "Uses (env) and HOME"`,
    `gh pr create --title x --body "$(cat <<'EOF'\nRun it with sudo; HOME=/x is not needed.\nEOF\n)"`,
    `gh pr list # then exec it`,
  ])("passes as text: %s", (command) => expect(refusal(command)).toBeUndefined());

  test.each([
    // A wrapper, an assignment or a builtin that changes the environment.
    `sudo gh pr list`, `doas gh pr list`, `env X=1 gh pr list`, `exec gh pr list`, `command env -i gh pr list`, `time env -i gh pr list`,
    `HOME=/x gh pr list`, `export HOME=/x; gh pr list`, `declare -x HOME=/x; gh pr list`, `unset HOME; gh pr list`, `read HOME < f; gh pr list`,
    `printf -v HOME /x; gh pr list`, `for HOME in /x; do gh pr list; done`, `: \${HOME:=/x}; gh pr list`, `echo \${HOME:=/x}; gh pr list`,
    // A program that runs its arguments or its input.
    `bash -c 'env -i gh pr list'; gh pr list`, `sh -c "sudo gh pr list"; gh pr list`, `eval 'env -i gh pr list'; gh pr list`,
    `echo $(env -i gh pr list); gh pr list`, `echo \`env -i gh pr list\`; gh pr list`, `cat <(env -i gh pr list); gh pr list`,
    `echo 'env -i gh pr list' | xargs -I{} sh -c {}; gh pr list`,
    `find . -exec env -i gh pr list ';'; gh pr list`, `trap 'env -i gh pr list' EXIT; gh pr list`, `python3 -c 'run("env -i gh pr list")'; gh pr list`,
    `sh <<'EOF'\nenv -i gh pr list\nEOF\ngh pr list`, `cat <<'EOF' | sh\nenv -i gh pr list\nEOF\ngh pr list`, `sh <<< 'env -i gh pr list'; gh pr list`,
    `echo 'env -i gh pr list' | sh; gh pr list`, `echo 'env -i gh pr list' > >(sh); gh pr list`, `(echo 'env -i gh pr list') | sh; gh pr list`,
    `coproc env -i gh pr list; gh pr list`, `gh extension exec demo ';env -i gh pr list'`, `gh demo ';env -i gh pr list'`,
    `gh repo clone o/r -- -c 'core.sshCommand=x;env -i gh pr list'`, `gh config set pager 'x;env -i gh pr list'; gh pr list`,
    // A command, option or word that an expansion makes.
    `X='env -i'; $X gh pr list; gh pr list`,
    `{env,-i,gh,pr,list}; gh pr list`, `echo 'a -O./x'; git grep $_ sudo; gh pr list`, `git grep -{O./x,n} sudo; gh pr list`, `git grep {-O./x,-n} sudo; gh pr list`,
    `echo '$(env -i gh pr list)'; echo "\${_@P}"; gh pr list`, `echo 'a[$(env -i gh pr list)]'; echo $((_)); gh pr list`,
    `echo 'a[$(env -i gh pr list)]'; echo $[_]; gh pr list`, `echo 'a[$(env -i gh pr list)]'; cat <<< $[_]; gh pr list`,
    `echo $'\\x65nv'; gh pr list`,
    // Another meaning for a reader's name.
    `grep() ("$@"); grep env -i gh pr list; gh pr list`, `grep() { "$@"; }; grep env -i gh pr list; gh pr list`, `function grep { "$@"; }; grep env -i gh pr list; gh pr list`,
    `alias grep=env; grep -i gh pr list; gh pr list`, `PATH=./bin grep env -i gh pr list; gh pr list`, `export PATH=./bin; grep env x; gh pr list`,
    `./grep env -i gh pr list; gh pr list`, `hash -p ./x grep; grep env -i gh; gh pr list`, `. ./lib.sh; grep env -i gh; gh pr list`,
    // An option that runs a program or loads a config.
    `git grep -O'x;env -i gh pr list' x; gh pr list`, `git grep -nO./x sudo; gh pr list`, `git grep --open-files-in-pager=env x; gh pr list`,
    `git grep --op=env x; gh pr list`, `git -c core.pager='env -i gh' log; gh pr list`, `git fetch --upload-pac 'x;env -i gh pr list' .; gh pr list`,
    `git push --exe 'x;HOME=/x gh pr list' .; gh pr list`, `git bisect run env -i gh pr list; gh pr list`, `git fetch 'ext::env -i gh pr list'; gh pr list`,
    `git fetch --upload-pac=./x .; git grep sudo; gh pr list`, `git branch 'x;env -i gh pr list'; gh pr list`,
    `rg --pre env x; gh pr list`, `rg --hostname-bin=env x; gh pr list`, `grep --filter='*:env -i gh' x; gh pr list`, `grep ---x sudo; gh pr list`,
    `sort --compress-program=env f; gh pr list`, `sed -n '1e env -i gh pr list' f; gh pr list`, `sed -n 1p -e 'e env -i gh' f; gh pr list`,
    // Text kept in a file, which a later command or a Git hook can run.
    `echo 'env -i gh pr list' > x.sh; sh x.sh; gh pr list`, `echo 'env -i gh pr list' > .git/hooks/pre-commit; git commit -m x; gh pr list`,
    `echo 'env -i gh pr list' | tee x.sh; gh pr list`, `git log -1 --format='env -i gh pr list' --output=x.sh; gh pr list`,
    `if env -i gh pr list; then gh pr list; fi`, `! env -i gh pr list; gh pr list`,
  ])("still refuses: %s", (command) => expect(refusal(command)).toContain("so this guard cannot tell which gh aliases run"));

  test.each([
    `echo x | xargs env -i gh pr list`,
    `echo env; $_ -i gh pr list`,
    `$(echo env) -i gh pr list`,
    `f() { "$@"; }; f env -i gh pr list; gh pr list`,
  ])("still refuses, here or in another guard: %s", (command) => expect(refusal(command)).toStartWith("Hedge blocked this command"));

  test("names the word, its part of the call, and the command that keeps it from counting as text", () => {
    const reason = refusal(`git grep -n "a sudo b" origin/main; bun test; gh pr list`);
    expect(reason).toContain("The word is `sudo`, in `git grep -n a sudo b origin/main`.");
    expect(reason).toContain("`bun` may do more");
    expect(refusal("ls; HOME=/x gh pr list")).toContain("The word is `HOME`, in `HOME=/x gh pr list`.");
    expect(refusal("gh pr list; exec -c gh pr list")).toContain("The word is `exec`, in `exec -c gh pr list`.");
  });
});
