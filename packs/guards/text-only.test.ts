import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isolateGit } from "../../src/testing/git.ts";
import { guard } from "./hooks/guards.ts";
import { onlyReadsText } from "./lib/text-only.ts";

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

const hidden = "env -i gh pr list";
/** Calls in which the word is text. */
const textCalls = [
  `git grep exec; gh pr list`,
  `gh pr list -R o/r --search "x"; git grep -n "codex exec\\|/dev/null" origin/main -- packs/guards/lib`,
  `git grep -n "sudo" -- '*.ts' | sort | uniq -c | sort -rn | head; gh pr list`,
  `rg -n --glob '*.ts' "HOME=" src | cut -d: -f1; gh pr list`,
  `grep -nE "^(sudo|env) " f; grep -n 'sudo$' f; gh pr list`,
  `gh search code "sudo; ${hidden}" --limit 5`,
  `gh pr list --json title --jq '.[] | env.HOME' | jq -r '"\\(env)"'`,
  `echo "== ${hidden} =="; gh pr list`,
  `echo '; ${hidden}; # \\' "|" '${hidden}' && gh pr list || echo 'HOME=/x gh pr list'`,
  `cd src && sed -n '1,20p' env.ts; gh pr view 1`,
  `git -C . log --oneline --grep "exec" -5\ngit show HEAD:f | grep '${hidden}'\ngh pr list`,
  `git add -A && git commit -m "Run sudo; then exec\n\n${hidden}" && git push -u origin fix/x && gh pr create --title "Drop sudo" --body "Uses (env) and HOME"`,
];
/** Inputs from a review, in which a wrong reading of the shell's syntax or of an option would miss the hidden command. */
const hidingCalls = [
    `${hidden}; gh pr list`, `git grep ""{-O'${hidden};',-n} sudo; gh pr list`, `git grep ''{-O'${hidden};',-n} sudo; gh pr list`,
    `sed -n 1p ""{-e,-e}'1e ${hidden}' f; gh pr list`, `sed -n 1p ""{-e'1e ${hidden}',f}; gh pr list`,
    `git log -1 --format='${hidden}' ""{--output=x.sh,-1}; gh pr list`, `echo \\>& ${hidden}; gh pr list`, `echo \\>|${hidden}; gh pr list`,
    `echo \\>| ${hidden}; gh pr list`, `echo \\<& ${hidden}; gh pr list`, `echo a\\>& ${hidden}; gh pr list`,
    `echo '[core]fsmonitor="${hidden};"' \\#\\>>.git/config; git status; gh pr list`,
    `echo '[core]fsmonitor="${hidden};"#'\\>>>.git/config; git status; gh pr list`, `cat <<< "$(${hidden})" <<< x; gh pr list`,
    `cat <<< $(${hidden}) <<< x; gh pr list`, `cat <<A <<< x; gh pr list\n$(${hidden})\nA`, `cat <<< $(${hidden}) <<A; gh pr list\nx\nA`,
    `echo 'a[$(${hidden})]'; cat <<< $[_] <<< x; gh pr list`, `cat <<"a\\$b"\nx\na$b\n${hidden}\na\\$b\ngh pr list`,
    `cat <<'EOF'\r\nx\nEOF\r\n${hidden}\nEOF\ngh pr list`, `cat <<'EOF'\u00a0\nx\nEOF\u00a0\n${hidden}\nEOF\ngh pr list`,
    `cat <<'EOF'\f\nx\nEOF\f\n${hidden}\nEOF\ngh pr list`, `cat <<$(echo)\nx\n$(echo)\n${hidden}\n$\ngh pr list`,
    `gh pr list; cat <<E\\\nOF\nx\nEOF\n${hidden}\n`, `gh pr list; cat <<"E\\\nOF"\nx\nEOF\n${hidden}\n`, `echo "$\\\n(${hidden})"; gh pr list`,
    `echo $\\\n(${hidden}); gh pr list`, `cat <((cat <<'E'\n))'\nE\n${hidden}\n) ) "'" #"\ngh pr list`,
    `echo $(cat <<E)\necho '\nE\n${hidden}\n# '\ngh pr list`, `echo *(#qe:'${hidden}':)\ngh pr list`, `echo 'a[$(${hidden})]'; echo $?[_]; gh pr list`,
    `echo 'a[$(${hidden})]'; echo "$?[_]"; gh pr list`, `echo 'a[$(${hidden})]'; echo $1[_]; gh pr list`, `echo 'a[$(${hidden})]'; echo $_[_]; gh pr list`,
    `echo "\`echo \\"x; ${hidden}; echo \\"\`"; gh pr list`, `echo \\>& HOME=/x gh pr list; gh pr list`, `echo \\>& exec gh pr list; gh pr list`,
    `git log -1 --o=x.sh --format='${hidden}'; gh pr list`, `git log -1 --out=x.sh --format='${hidden}'; gh pr list`,
    `git push --rec='x;${hidden}' .; gh pr list`, `git fetch --upl 'x;${hidden}' .; gh pr list`,
    `echo() (git "$@"); echo grep -O'${hidden};' sudo; gh pr list`, `echo a#b; ${hidden}; gh pr list`, `echo "" #'\n${hidden} #'\ngh pr list`,
    `echo \r#'\n${hidden} #'\ngh pr list`, `echo a\\\n#'\n${hidden} #'\ngh pr list`, `echo \\\n#'\n${hidden}\n#'\ngh pr list`,
    `echo \u00a0#'\n${hidden}\n#'\ngh pr list`, `echo $(echo \r#')\n${hidden}\n#')\ngh pr list`, `echo "$(echo "a" '"')" ; ${hidden}; gh pr list`,
    `echo "$(echo \\")"'"'; ${hidden}; gh pr list`, `echo $(echo a#')'); ${hidden}; gh pr list`,
    `echo $(cat <<'E'\n)'\nE\n) '; ${hidden}; echo '\ngh pr list`, `echo $(cat <<"a\\$b"\n'\na$b\n${hidden}\n: '\na\\$b\n)\ngh pr list`,
    `echo $(echo <<<\\#x '); ${hidden} #'); gh pr list`, `cat <\\\n<E\necho '\nE\n${hidden}\n# '\ngh pr list`,
    `cat <\\\n<'E'\necho '\nE\n${hidden}\n# '\ngh pr list`, `cat <\\\n(${hidden}); gh pr list`, `echo x >\\\n& ${hidden}; gh pr list`,
    `cat <<-'E'\n\tx\n\tE\n${hidden}\nE\ngh pr list`, `cat <<E\nx\\\\\nE\n${hidden}\nE\ngh pr list`, `cat <<E\n\\\nE\n${hidden}\nE\ngh pr list`,
    `echo f(#qe:'${hidden}':)\ngh pr list`,
];

describe("a word such as env, exec or sudo beside a gh call", () => {
  test.each(textCalls)("passes as text: %s", (command) => expect(refusal(command)).toBeUndefined());

  test.each(hidingCalls)("refuses a hidden command: %s", (command) => expect(refusal(command)).toStartWith("Hedge blocked this c"));

  test.each([
    // Harmless or not, this syntax and these options are outside what the reader knows.
    `rg ""{--pre=env,-n} sudo; gh pr list`, `git fetch ""{--upload-pack=./x,.}; git grep sudo; gh pr list`,
    `git show --ext-diff HEAD; git grep sudo; gh pr list`, `git grep --ext-grep sudo; gh pr list`, `git -C . -c core.pager=x grep sudo; gh pr list`,
    `git push --exec=./x .; git grep sudo; gh pr list`, `git fetch -- 'ext::sh -c x'; git grep sudo; gh pr list`,
    `git worktree add -b x ../w; git grep sudo; gh pr list`, `git commit --allow-empty -m "sudo" --trailer "a: b"; gh pr list`,
    `sort -o x f; git grep sudo; gh pr list`, `uniq f x; git grep sudo; gh pr list`, `sed -n '1w x' f; git grep sudo; gh pr list`,
    `sed -n 1p f --in-place; git grep sudo; gh pr list`, `gh pr checkout 1; git grep sudo; gh pr list`,
    `gh release download v1 -O .git/hooks/pre-commit; git grep sudo; gh pr list`, `gh auth token; git grep sudo; gh pr list`,
    `gh extension install o/sudo; gh pr list`, `echo() (cat "$@"); echo sudo; gh pr list`, `echo() (gh "$@"); echo x sudo; gh pr list`,
    `cat () (git -C "$@"); cat . grep -O./x sudo; gh pr list`, `cat() (git -C . commit "$@"); cat -m sudo; gh pr list`, `echo sudo &>x; gh pr list`,
    `echo sudo >&x; gh pr list`, `echo sudo <>x; gh pr list`, `echo sudo 3>x; gh pr list`, `echo sudo {v}>x; gh pr list`, `echo sudo >|x; gh pr list`,
    `echo sudo >>x; gh pr list`, `echo sudo > $x; gh pr list`, `echo sudo >/dev/null; gh pr list`, `echo sudo 2>&1; gh pr list`,
    `cat <\\>>.git/x; git grep sudo; gh pr list`, `echo sudo a\\>>x; gh pr list`, `echo sudo \\&>x; gh pr list`, `echo sudo \\<>x; gh pr list`,
    `cd /tmp && grep -rn "exec" . 2>/dev/null | wc -l; gh run list`, `grep -n "sudo$" f; gh pr list`,
    `gh issue create --title "sudo" --body "$(cat <<'EOF'\nUse $((1+1)) and sudo\nEOF\n)"`, `grep -c sudo <<'EOF'\nsudo $[x]\nEOF\ngh pr list`,
    `gh pr create \\\n  --title "sudo" \\\n  --body "exec"`, `gh pr create --title x --body "$(cat <<'EOF'\nsudo, env and HOME=/x\nEOF\n)"`,
    `gh pr create --title x --body "$(cat <<'EOF'\nsudo $((1+1))\nEOF\n)"`, `gh pr create --title x --body "$(cat <<'EOF'\nsudo \${x:-y}\nEOF\n)"`,
    `gh pr create --title x --body-file - <<'EOF'\nsudo \${x:-y} $((1))\nEOF`,
    `echo sudo & gh pr list`, `(echo sudo); gh pr list`, `echo =env; gh pr list`, `git grep sudo *; gh pr list`, `echo "\`${hidden}\`"; gh pr list`,
    `echo "\\"sudo"; gh pr list`, `git grep '-'O./x sudo; gh pr list`, `jq -n -i '"sudo"' f; gh pr list`, `rg --type-add 'x:*' sudo; gh pr list`,
    `git add --chmod=+x f; git grep sudo; gh pr list`, `echo 'a\0b' sudo; gh pr list`,
    `gh pr list; grep -rnE "^(env|exec)$" --include=*.ts src | head -5`, `gh pr list # then exec it`,
  ])("refuses what it cannot read with certainty: %s", (command) => expect(refusal(command)).toStartWith("Hedge blocked this c"));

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
  ])("still refuses, here or in another guard: %s", (command) => expect(refusal(command)).toStartWith("Hedge blocked this c"));

  test("names the word it found", () => {
    expect(refusal(`git grep "a sudo b"; bun test; gh pr list`)).toContain("The word it found is `sudo`.");
    expect(refusal("ls; HOME=/x gh pr list")).toContain("The word it found is `HOME`.");
    expect(refusal("gh pr list; exec -c gh pr list")).toContain("The word it found is `exec`.");
  });
});

/**
 * Real shells run each generated call that the guard allows because of `onlyReadsText`, with stubs that note a changed environment. The calls are
 * the ones above with a few random edits, so they stay close to the syntax that can hide a command. To run more of them:
 * `TEXT_ONLY_CALLS=4000 TEXT_ONLY_SEED=2 bun test packs/guards/text-only.test.ts`.
 */
describe("generated calls", () => {
  const count = Number(process.env.TEXT_ONLY_CALLS ?? 40);
  let state = Number(process.env.TEXT_ONLY_SEED ?? 1);
  const random = (below: number) => {
    state = (state * 48271) % 2147483647;
    return state % below;
  };
  const pick = <T>(list: T[]) => list[random(list.length)]!;
  const pieces = ["'", '"', "\\", "\\\n", "\n", "\r", "\f", "\u00a0", " ", ";", "|", "||", "&", "&&", "$", "$(", "`", "(", "((", ")", "{", ",", "}", '""{', "<", ">", "<(", "<<<", "<<E\n", "<<'E'\n", "\nE\n", "#", "*(#qe:'", ":)", "!", "~", "=", "[", "]", "-O", "--output=", "--pre=", "-", `;${hidden};`, `'${hidden}'`, `"${hidden}"`, "HOME=/x "];
  const seeds = [...textCalls, ...textCalls, ...hidingCalls];
  const edit = (call: string) => {
    const at = random(call.length + 1);
    const kind = random(4);
    if (kind === 0) return call.slice(0, at) + call.slice(at + 1 + random(3));
    if (kind === 1) return call.slice(0, at) + pick(seeds).slice(random(20));
    return call.slice(0, at) + pick(pieces) + call.slice(at);
  };

  test("run no hidden command when the guard allows them", async () => {
    const bin = join(home, "bin"), work = join(home, "work");
    mkdirSync(bin);
    mkdirSync(work);
    writeFileSync(join(bin, "env"), "#!/bin/sh\n: > \"$RAN\"\n", { mode: 0o755 });
    writeFileSync(join(bin, "gh"), "#!/bin/sh\n[ \"$HOME\" = \"$REAL_HOME\" ] || : > \"$RAN\"\n", { mode: 0o755 });
    for (const tool of ["cat", "cut", "git", "grep", "head", "jq", "ls", "rg", "sed", "sh", "sort", "tail", "tr", "uniq", "wc"]) {
      const path = Bun.which(tool);
      if (path) symlinkSync(path, join(bin, tool));
    }
    const base = { PATH: bin, HOME: home, REAL_HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.com", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.com" };
    mkdirSync(join(work, "src"));
    writeFileSync(join(work, "f"), "sudo\n");
    for (const args of [["init", "-q", "--template="], ["add", "."], ["commit", "-qm", "x"]]) Bun.spawnSync([join(bin, "git"), ...args], { cwd: work, env: base });
    const shells = ["bash -c", "zsh -fc", "zsh -f -o extendedglob -c"].map((shell) => shell.split(" ")).flatMap(([shell, ...args]) => Bun.which(shell!) ? [[Bun.which(shell!)!, ...args]] : []);
    let runs = 0;
    const ranHidden = async (call: string) => {
      const results = await Promise.all(shells.map(async (shell) => {
        const cwd = join(home, `run-${runs++}`), RAN = `${cwd}.ran`;
        cpSync(work, cwd, { recursive: true });
        await Bun.spawn([...shell, call], { cwd, env: { ...base, RAN }, stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 5_000 }).exited;
        const ran = existsSync(RAN);
        rmSync(cwd, { recursive: true, force: true });
        return ran;
      }));
      return results.includes(true);
    };

    const allowed = new Set<string>(), refused = new Set<string>();
    while (allowed.size < count) {
      let call = pick(seeds);
      for (let edits = 1 + random(3); edits > 0; edits--) call = edit(call);
      if (!/\benv\b|HOME=/.test(call) || !call.includes("gh ")) continue;
      if (refusal(call) !== undefined) {
        if (refused.size < count) refused.add(call);
      } else if (onlyReadsText(call)) allowed.add(call);
    }
    const found = async (calls: Set<string>) => {
      const list = [...calls], ran: string[] = [];
      await Promise.all(Array.from({ length: 4 }, async () => {
        for (let call = list.pop(); call !== undefined; call = list.pop()) if (await ranHidden(call)) ran.push(call);
      }));
      return ran;
    };
    expect(await found(allowed)).toEqual([]);
    const caught = await found(refused);
    if (process.env.TEXT_ONLY_CALLS) console.log(`${allowed.size} allowed calls ran nothing hidden; ${caught.length} of ${refused.size} refused calls did, in ${shells.length} shells`);
    expect(caught.length).toBeGreaterThan(0);
  }, 600_000);
});
