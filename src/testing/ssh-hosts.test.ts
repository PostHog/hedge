import { afterEach, expect, test } from "bun:test";
import { tempDirs } from "./git.ts";
import { sshHosts } from "./ssh-hosts.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

test("the test ssh accepts and refuses each option value as OpenSSH does, and runs a valid call in the host's home", async () => {
  const hosts = sshHosts(temp.make("ssh-"));
  hosts.up("node-1", temp.make("node-1-"));
  const call = (option: string) => hosts.runner(["ssh", "-o", "BatchMode=yes", "-o", option, "node-1", "echo ran"], {});
  const openSsh = (option: string) => Bun.spawnSync(["ssh", "-G", "-F", "/dev/null", "-o", option, "node-1"]).exitCode;
  const options = ["ConnectTimeout=30", "ConnectTimeout=30junk", "ServerAliveCountMax=3", "ServerAliveCountMax=3junk", "ServerAliveCountMax=2147483647", "ServerAliveCountMax=2147483648", "ServerAliveCountMax=999999999999", "ServerAliveInterval=", "ServerAliveInterval=15", "BatchMode=yes", "BatchMode=maybe"];
  for (const option of options) expect([option, (await call(option)).code === 255]).toEqual([option, openSsh(option) === 255]);
  expect(await call("ConnectTimeout=30")).toMatchObject({ code: 0, stdout: "ran\n" });
});
