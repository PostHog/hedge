import { repoKey } from "../pack/sources.ts";
import type { AiPlan, SourceRef } from "../pack/types.ts";
import type { Machine } from "./commands.ts";

export const engineRepo = "PostHog/hedge";

export const needsHubPacks = ["hub", "mcp-gateway", "security"];

export const defaultPlan = (machine: Pick<Machine, "has">): AiPlan => (machine.has("codex") ? "both" : "claude");

export const defaultSources: SourceRef[] = [
  { name: "agent-skills", repo: "Silthus/agent-skills", ref: "0ac25c4d831d4c4fa7ea1787fd9d255a8f7bde1a" },
  { name: "mattpocock-skills", repo: "mattpocock/skills", ref: "4ae2317ddb22b046e26455e4f9c9b3aaaf62212d" },
];

export const teamRefs = (sources: SourceRef[] = []) => sources.filter((source) => !defaultSources.some((item) => item.name === source.name));

export const sameRepo = (left: SourceRef) => (right: SourceRef) => repoKey(left.repo) === repoKey(right.repo);

export const sameSource = (left: SourceRef) => (right: SourceRef) => left.name === right.name && sameRepo(left)(right);

const retiredDefaultRefs: Record<string, string[]> = {
  "agent-skills": [
    "997eb88e03cb322941f387ab577207335d77c414",
    "6595e9ffecd03afdede25947d8d09361026cda92",
    "f699760221f6f7dc17495590283977aefda2ecbc",
    "1b7330a7f1efb3809d54f4940a687fa45185c684",
    "d5c4315a1dcd81e79dffb59eb9168c7fd97a5ed6",
    "ba84cce4fa229a3780d38737ad03cf85c6f5969c",
    "9713b08d301b842be2d212e4f5eca304bcb5ef65",
  ],
};

export const followCurrentDefaults = (sources: SourceRef[]) =>
  sources.map((source) => {
    const current = defaultSources.find((item) => item.name === source.name && item.repo === source.repo);
    return current && retiredDefaultRefs[source.name]?.includes(source.ref) ? { ...source, ref: current.ref } : source;
  });
