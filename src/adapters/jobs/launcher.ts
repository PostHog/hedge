import { jobMark } from "../../usage/usage.ts";

export const jobsFolder = ".local/state/hedge/jobs";

export const launcherTarget = (id: string) => `${jobsFolder}/${id}.sh`;
export const logTarget = (id: string) => `${jobsFolder}/${id}.log`;
export const agentCopyTarget = (id: string) => `${jobsFolder}/${id}.plist`;

export const quote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

const session = '[ -r "$HOME/.config/hedge/session.sh" ] && . "$HOME/.config/hedge/session.sh"';

export function launcherScript(command: string[], path: string, log: string, settings?: string) {
  const stamp = settings === undefined ? [] : [`# settings ${settings}`];
  return ["#!/bin/sh", ...stamp, `PATH=${quote(path)}`, "export PATH", `${jobMark}=1`, `export ${jobMark}`, session, `exec ${command.map(quote).join(" ")} >>${quote(log)} 2>&1`, ""].join("\n");
}
