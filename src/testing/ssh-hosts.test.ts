import { afterEach, expect, test } from "bun:test";
import { tempDirs } from "./git.ts";
import { sshHosts } from "./ssh-hosts.ts";

const temp = tempDirs();
afterEach(() => temp.cleanup());

test("the test ssh refuses option values that OpenSSH refuses, and runs a valid call in the host's home", async () => {
  const hosts = sshHosts(temp.make("ssh-"));
  hosts.up("node-1", temp.make("node-1-"));
  const call = (option: string) => hosts.runner(["ssh", "-o", "BatchMode=yes", "-o", option, "node-1", "echo ran"], {});
  for (const bad of ["ConnectTimeout=30junk", "ServerAliveCountMax=3junk", "ServerAliveInterval=", "BatchMode=maybe"]) expect((await call(bad)).code).toBe(255);
  expect(await call("ConnectTimeout=30")).toMatchObject({ code: 0, stdout: "ran\n" });
});
