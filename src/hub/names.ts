export const boxPrefix = "box-";
export const coderPrefix = "coder.";

const nodeName = /^[a-z0-9][a-z0-9.-]*$/;
const boxName = /^box-[a-z0-9]+(-[a-z0-9]+)*$/;

export const isNodeName = (name: string) => nodeName.test(name);
export const isKeptForBoxes = (name: string) => name.startsWith(boxPrefix);
export const isBoxName = (name: string) => boxName.test(name);
export const isCoderName = (name: string) => name.startsWith(coderPrefix);
export const isHubName = (name?: string, hub?: string, nodes: string[] = []) =>
  !!name && !!hub && (name === hub || (!nodes.includes(name) && (name === coderPrefix + hub || hub === coderPrefix + name)));
export const canBeDevbox = (name: string) => isNodeName(name) && !isKeptForBoxes(name);

export function sshName(alias: string): string {
  if (!isNodeName(alias)) throw new Error(`${JSON.stringify(alias)} is not an SSH name Hedge can use.`);
  return alias;
}
