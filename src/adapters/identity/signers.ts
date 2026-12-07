import { join } from "node:path";
import type { Os } from "../../pack/types.ts";
import { quote } from "../jobs/launcher.ts";
import type { KeyType } from "./github.ts";

export const signerSetting = "identity.signer";
export const signerNames = ["ssh", "coder", "1password", "secretive"] as const;
export type SignerName = (typeof signerNames)[number];

export type Signer = {
  name: SignerName;
  publicKey: string;
  register: KeyType[];
  program?: string;
  sshCommand?: string;
};

export const sshKeyTarget = ".ssh/hedge_ed25519";
export const coderKeyTarget = ".ssh/hedge-coder-git.pub";
export const onePasswordKeyTarget = ".config/hedge/signing-key.pub";
export const secretiveKeyTarget = ".config/hedge/secretive-key.pub";

const onePasswordPrograms: Record<Os, string> = { darwin: "/Applications/1Password.app/Contents/MacOS/op-ssh-sign", linux: "/opt/1Password/op-ssh-sign" };

export const coderScript = (engineRoot: string) => join(engineRoot, "scripts/coder-git-key.sh");
export const secretiveScript = (engineRoot: string) => join(engineRoot, "scripts/secretive-git-key.sh");

export function signer(name: SignerName, home: string, os: Os, engineRoot: string): Signer {
  if (name === "coder") return { name, publicKey: coderKeyTarget, register: ["signing"], program: coderScript(engineRoot), sshCommand: `${quote(coderScript(engineRoot))} ssh` };
  if (name === "1password") return { name, publicKey: onePasswordKeyTarget, register: ["authentication", "signing"], program: onePasswordPrograms[os] };
  if (name === "secretive") return { name, publicKey: secretiveKeyTarget, register: ["authentication", "signing"], program: secretiveScript(engineRoot), sshCommand: `${quote(secretiveScript(engineRoot))} ssh -i ${quote(join(home, secretiveKeyTarget))}` };
  return { name, publicKey: `${sshKeyTarget}.pub`, register: ["authentication", "signing"], program: "ssh-keygen", sshCommand: `ssh -i ${quote(join(home, sshKeyTarget))}` };
}
