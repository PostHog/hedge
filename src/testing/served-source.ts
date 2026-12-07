import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { git } from "./git.ts";

export type Served = { url: string; env: Record<string, string | undefined>; work: string };
export type ServeOptions = { executable?: string[]; links?: Record<string, string>; gitlinks?: string[]; objectFormat?: string; filters?: boolean };

export function serveSource(root: string, files: Record<string, string | Uint8Array>, { executable = [], links = {}, gitlinks = [], objectFormat = "sha1", filters = true }: ServeOptions = {}): Served {
  const work = join(root, "work");
  mkdirSync(work);
  git(work, "init", "-q", "-b", "main", `--object-format=${objectFormat}`);
  git(work, "config", "core.compression", "0");
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(work, path)), { recursive: true });
    writeFileSync(join(work, path), content);
  }
  for (const path of executable) chmodSync(join(work, path), 0o755);
  for (const [path, target] of Object.entries(links)) symlinkSync(target, join(work, path));
  git(work, "add", "-A");
  for (const path of gitlinks) git(work, "update-index", "--add", "--cacheinfo", `160000,${"1".repeat(objectFormat === "sha256" ? 64 : 40)},${path}`);
  git(work, "commit", "-q", "-m", "source");
  const user = "git";
  git(root, "clone", "-q", "--bare", work, join(root, "github.com", user, "example/tools.git"));
  const ssh = join(root, "ssh");
  writeFileSync(ssh, `#!/bin/sh\ncase "$1" in *@github.com) ;; *) exit 255;; esac\ncd "${join(root, "github.com")}/\${1%@*}" || exit 128\nexec sh -c "git -c uploadpack.allowFilter=${filters} \${2#git-}"\n`, { mode: 0o755 });
  return { url: `${user}@github.com:example/tools.git`, env: { PATH: process.env.PATH, HOME: root, GIT_SSH_COMMAND: ssh, GIT_SSH_VARIANT: "simple" }, work };
}
