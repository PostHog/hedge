import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, linkSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { tempDirs } from "../../testing/git.ts";
import { t3Command, thisAccount, type Account, type Entry } from "./launcher.ts";

const temp = tempDirs();
const owned: string[] = [];
afterEach(() => {
  for (const dir of owned.splice(0)) {
    chmodSync(dir, 0o700);
    rmSync(dir, { recursive: true, force: true });
  }
  temp.cleanup();
});

const me = process.geteuid!();
const sessionEnv = { PATH: "/usr/bin:/bin", T3CODE_HOME: "/elsewhere/.t3", VITE_DEV_SERVER_URL: "http://127.0.0.1:5733" };
const launcherBody = '#!/bin/sh\necho "ran $* with T3CODE_HOME=$T3CODE_HOME dev server ${VITE_DEV_SERVER_URL:-none} in $(pwd)"\n';

function homeWithLauncher(home = temp.make("home-")) {
  mkdirSync(join(home, ".t3/bin"), { recursive: true, mode: 0o755 });
  writeFileSync(join(home, ".t3/bin/t3"), launcherBody, { mode: 0o755 });
  return realpathSync(home);
}

function underSharedTmp() {
  const dir = mkdtempSync("/tmp/hedge-launcher-");
  owned.push(dir);
  return homeWithLauncher(dir);
}

async function runT3(home: string, account?: Account) {
  const child = Bun.spawn(t3Command(home, "darwin", ["--version"], account), { env: sessionEnv, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { code, ran: stdout.trim(), said: stderr.trim() };
}

const refused = (said: string) => ({ code: 127, ran: "", said });
const reportIt = "Keep it as it is and report it as a Hedge issue.";
const changed = (who: string, path: string) => `Hedge runs no ~/.t3/bin/t3, because ${who} ${path}, so another account could have changed what is in it.`;
const writable = (path: string) => refused(`${changed("other accounts can write", path)} Make ${path} writable only by you, such as with chmod go-w ${path}.`);
const foreign = (path: string) => refused(`${changed("another account owns", path)} ${reportIt}`);
const unsafeLauncher = (who: string) => refused(`Hedge runs no ~/.t3/bin/t3, because ${who} it and could have changed it. ${reportIt}`);
const sudo = refused("Hedge runs no ~/.t3/bin/t3 as root. Run Hedge as yourself, not with sudo.");
const above = (who: string) => refused(`Hedge runs no ~/.t3/bin/t3, because ${who} ~/.., a folder above your home, and could change what Hedge runs. Hedge supports only a home whose folders above it only you or root can change.`);
const linked = (path: string) => refused(`Hedge runs only the t3 command that the T3 Code app writes to ~/.t3/bin, and ${path} is a link, so Hedge runs no t3. Hedge does not support a linked T3 home: keep it as it is and report it as a Hedge issue.`);
const missing = refused("T3 Code's t3 command is not in ~/.t3/bin. Open the T3 Code app once, so it writes its t3 command there.");

const folders = [
  ["~", ""],
  ["~/.t3", ".t3"],
  ["~/.t3/bin", ".t3/bin"],
] as const;

function seenAs(euid: number, changes: Record<string, Partial<Entry>>): Account {
  return { euid, inspect: (at) => {
    const entry = thisAccount.inspect(at);
    return entry && { ...entry, ...changes[at] };
  } };
}

const claimedBy = (uid: number, path: string) => seenAs(me, { [path]: { uid } });

describe("the T3 Code app's launcher on a Mac", () => {
  test("runs ~/.t3/bin/t3 from /, with T3CODE_HOME pinned to the home and no dev server, also when HOME ends in a slash", async () => {
    const home = homeWithLauncher();
    const ran = `ran --version with T3CODE_HOME=${home}/.t3 dev server none in /`;
    expect([await runT3(home), await runT3(`${home}/`)]).toEqual([{ code: 0, ran, said: "" }, { code: 0, ran, said: "" }]);
  });

  test("refuses a HOME that is relative, is a link, or holds . or .., even when it reaches the same folder, and runs nothing", async () => {
    const home = homeWithLauncher();
    mkdirSync(join(home, "deep"), { mode: 0o755 });
    const elsewhere = temp.make("alias-");
    symlinkSync(home, join(elsewhere, "home"));
    symlinkSync(join(home, "deep"), join(elsewhere, "deep"));
    const alias = refused("Hedge runs no ~/.t3/bin/t3, because HOME is not the real path of your home folder. Set HOME to that path, such as /Users/<you>, with no link, . or .. in it.");
    symlinkSync(join(home, "deep"), join(home, "inside"));
    const spellings = [relative(process.cwd(), home), join(elsewhere, "home"), `${join(elsewhere, "deep")}/..`, `${home}/inside/..`, `${home}/absent/..`, `${home}/.`];
    expect(await Promise.all(spellings.map((spelling) => runT3(spelling)))).toEqual(spellings.map(() => alias));
  });

  test("runs it below a root-owned sticky folder that every account can write, such as /tmp", async () => {
    const shared = statSync(realpathSync("/tmp"));
    expect([shared.uid, shared.mode & 0o1002]).toEqual([0, 0o1002]);
    const home = underSharedTmp();
    expect((await runT3(home)).code).toBe(0);
  });

  for (const [who, bit] of [["the group", 0o020], ["every account", 0o002]] as const) {
    for (const [shown, below] of folders) {
      test(`refuses when ${who} can write ${shown}, names it, and says only to fix it`, async () => {
        const home = homeWithLauncher();
        const path = join(home, below);
        chmodSync(path, statSync(path).mode | bit);
        expect(await runT3(home)).toEqual(writable(shown));
      });
    }

    test(`refuses when ${who} can write ~/.t3/bin/t3, and gives no step that would let a changed launcher pass`, async () => {
      const home = homeWithLauncher();
      const path = join(home, ".t3/bin/t3");
      chmodSync(path, statSync(path).mode | bit);
      expect(await runT3(home)).toEqual(unsafeLauncher("other accounts can write"));
    });
  }

  for (const [kind, change, shown, below] of [
    ["a linked ~/.t3", (home: string) => (rmSync(join(home, ".t3"), { recursive: true }), symlinkSync(join(homeWithLauncher(), ".t3"), join(home, ".t3"))), "~", ""],
    ["a linked ~/.t3/bin", (home: string) => (rmSync(join(home, ".t3/bin"), { recursive: true }), symlinkSync(join(homeWithLauncher(), ".t3/bin"), join(home, ".t3/bin"))), "~/.t3", ".t3"],
    ["no launcher", (home: string) => rmSync(join(home, ".t3/bin/t3")), "~/.t3/bin", ".t3/bin"],
    ["a folder that holds files at the launcher", (home: string) => (rmSync(join(home, ".t3/bin/t3")), mkdirSync(join(home, ".t3/bin/t3/data"), { recursive: true, mode: 0o755 })), "~/.t3/bin", ".t3/bin"],
  ] as const) {
    test(`with ${kind} below a ${shown} that others can write, says only to fix ${shown}, never to delete below it`, async () => {
      const home = homeWithLauncher();
      change(home);
      chmodSync(join(home, below), 0o777);
      expect(await runT3(home)).toEqual(writable(shown));
    });
  }

  for (const [shown, below] of folders.slice(1)) {
    test(`refuses a link at ${shown}, names it, and runs nothing`, async () => {
      const home = homeWithLauncher();
      const elsewhere = homeWithLauncher();
      rmSync(join(home, below), { recursive: true });
      symlinkSync(join(elsewhere, below), join(home, below));
      expect(await runT3(home)).toEqual(linked(shown));
    });
  }

  for (const [shown, below] of folders) {
    test(`refuses when another account owns ${shown}`, async () => {
      const home = homeWithLauncher();
      expect(await runT3(home, claimedBy(me + 1, join(home, below)))).toEqual(foreign(shown));
    });
  }

  test("refuses a launcher that another account owns", async () => {
    const home = homeWithLauncher();
    expect(await runT3(home, claimedBy(me + 1, join(home, ".t3/bin/t3")))).toEqual(unsafeLauncher("another account owns"));
  });

  test("refuses a home that root owns for an account that is not root", async () => {
    const home = homeWithLauncher();
    expect(await runT3(home, claimedBy(0, home))).toEqual(foreign("~"));
  });

  test("refuses to run the account's launcher as root, as sudo with the account's HOME would", async () => {
    const home = underSharedTmp();
    expect(await runT3(home, { euid: 0, inspect: thisAccount.inspect })).toEqual(sudo);
  });

  test("as root, names a folder above the home that another account owns, rather than taking it for sudo", async () => {
    const folder = realpathSync(mkdtempSync("/tmp/hedge-launcher-"));
    owned.push(folder);
    const home = homeWithLauncher(join(folder, "home"));
    const rootOwns = Object.fromEntries([home, join(home, ".t3"), join(home, ".t3/bin"), join(home, ".t3/bin/t3")].map((path) => [path, { uid: 0 }]));
    expect(await runT3(home, seenAs(0, { ...rootOwns, [folder]: { uid: me + 1 } }))).toEqual(above("another account owns"));
  });

  test("as root, refuses a root-owned sticky ~/.t3/bin that every account can write, which it allows only above the home", async () => {
    const home = underSharedTmp();
    expect(await runT3(home, seenAs(0, { [home]: { uid: 0 }, [join(home, ".t3")]: { uid: 0 }, [join(home, ".t3/bin")]: { uid: 0, mode: 0o41777 }, [join(home, ".t3/bin/t3")]: { uid: 0 } }))).toEqual(writable("~/.t3/bin"));
  });

  test("refuses a folder above the home that another account owns, and names it only from the home", async () => {
    const foreignAbove = above("another account owns");
    const folder = realpathSync(temp.make("above-"));
    const home = homeWithLauncher(join(folder, "home"));
    const said = await runT3(home, claimedBy(me + 1, folder));
    expect(said).toEqual(foreignAbove);
    expect(said.said).not.toContain(folder);
  });

  for (const [kind, mode] of [["every account can write", 0o777], ["the group can write", 0o775], ["is sticky but not root's", 0o1777]] as const) {
    test(`refuses a folder above the home that ${kind}`, async () => {
      const folder = realpathSync(temp.make("above-"));
      const home = homeWithLauncher(join(folder, "home"));
      chmodSync(folder, mode);
      expect(await runT3(home)).toEqual(above("other accounts can write"));
    });
  }

  for (const [kind, mode] of [["no one may run", 0o644], ["only the group and others may run", 0o655]] as const) {
    test(`takes a launcher that ${kind} as missing`, async () => {
      const home = homeWithLauncher();
      chmodSync(join(home, ".t3/bin/t3"), mode);
      expect(await runT3(home)).toEqual(missing);
    });
  }

  test("refuses a launcher that other accounts can write though no one may run it, rather than taking it as missing", async () => {
    const home = homeWithLauncher();
    chmodSync(join(home, ".t3/bin/t3"), 0o666);
    expect(await runT3(home)).toEqual(unsafeLauncher("other accounts can write"));
  });

  for (const [kind, replace] of [
    ["a folder", (path: string) => mkdirSync(path, { mode: 0o755 })],
    ["a named pipe", (path: string) => Bun.spawnSync(["mkfifo", "-m", "755", path])],
  ] as const) {
    test(`takes ${kind} at ~/.t3/bin/t3 as missing`, async () => {
      const home = homeWithLauncher();
      rmSync(join(home, ".t3/bin/t3"));
      replace(join(home, ".t3/bin/t3"));
      expect(await runT3(home)).toEqual(missing);
    });
  }

  test("checks a folder at ~/.t3/bin/t3 for its owner and write bits first, then takes it as missing", async () => {
    const home = homeWithLauncher();
    rmSync(join(home, ".t3/bin/t3"));
    mkdirSync(join(home, ".t3/bin/t3"), { mode: 0o755 });
    const own = await runT3(home);
    chmodSync(join(home, ".t3/bin/t3"), 0o777);
    expect([own, await runT3(home)]).toEqual([missing, unsafeLauncher("other accounts can write")]);
  });

  test("refuses a launcher that is a hard link, since another file can stand in for it", async () => {
    const home = homeWithLauncher();
    const other = join(temp.make("other-"), "script");
    linkSync(join(home, ".t3/bin/t3"), other);
    expect(await runT3(home)).toEqual(refused(`Hedge runs no ~/.t3/bin/t3, because it is a hard link, so another file can stand in for it. ${reportIt}`));
    rmSync(other);
    expect((await runT3(home)).code).toBe(0);
  });

  test("takes a home that is not a folder, or a ~/.t3 that is a file, as missing", async () => {
    const file = join(realpathSync(temp.make("file-")), "home");
    writeFileSync(file, "", { mode: 0o644 });
    const home = realpathSync(temp.make("home-"));
    writeFileSync(join(home, ".t3"), "", { mode: 0o644 });
    expect([await runT3(file), await runT3(home)]).toEqual([missing, missing]);
  });

  test("refuses a ~/.t3/bin that is a file another account owns or others can write, rather than taking it as missing", async () => {
    const home = realpathSync(temp.make("home-"));
    mkdirSync(join(home, ".t3"), { mode: 0o755 });
    const bin = join(home, ".t3/bin");
    writeFileSync(bin, "", { mode: 0o644 });
    const foreignFile = await runT3(home, claimedBy(me + 1, bin));
    chmodSync(bin, 0o666);
    expect([foreignFile, await runT3(home)]).toEqual([foreign("~/.t3/bin"), writable("~/.t3/bin")]);
  });

  test("takes a HOME whose real name ends in a newline with or without a trailing slash", async () => {
    const home = homeWithLauncher(join(realpathSync(temp.make("named-")), "home\n"));
    expect([(await runT3(home)).code, (await runT3(`${home}/`)).code]).toEqual([0, 0]);
  });
});
