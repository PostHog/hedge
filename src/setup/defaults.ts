import { isFullCommitSha } from "../pack/source-policy.ts";
import type { AiPlan, ProfileFile, SourceRef } from "../pack/types.ts";
import type { Machine } from "./commands.ts";

export const engineRepo = "PostHog/hedge";
export const bootstrapRevision = "2ab86c7b07a9e6997085f732d77e387c395ca11c";
export const setupRevision = "c3857a8e732a57433755a9e039f7b1883447fe43";
export const profileRelease = (engine: ProfileFile["engine"]) => engine.channel === "track" || ["main", "v1.0.0"].includes(engine.ref) ? "stable" : engine.ref;

export const ownDevboxPacks = ["posthog"];

export const needsHubPacks = ["hub", "mcp-gateway", "security"];

export const defaultPlan = (machine: Pick<Machine, "has">): AiPlan => (machine.has("codex") ? "both" : "claude");

export const makesOwnDevbox = (packs: string[]) => packs.some((pack) => ownDevboxPacks.includes(pack));

export const defaultSources: SourceRef[] = [
  { name: "agent-skills", repo: "Silthus/agent-skills", ref: "1adad8aafc32ea21a5bc90b033c9f96cf22ab3f9" },
  { name: "mattpocock-skills", repo: "mattpocock/skills", ref: "4ae2317ddb22b046e26455e4f9c9b3aaaf62212d" },
];

const retiredDefaultRefs: Record<string, string[]> = {
  "agent-skills": [
    "997eb88e03cb322941f387ab577207335d77c414",
    "6595e9ffecd03afdede25947d8d09361026cda92",
    "f699760221f6f7dc17495590283977aefda2ecbc",
    "1b7330a7f1efb3809d54f4940a687fa45185c684",
    "d5c4315a1dcd81e79dffb59eb9168c7fd97a5ed6",
    "ba84cce4fa229a3780d38737ad03cf85c6f5969c",
    "9713b08d301b842be2d212e4f5eca304bcb5ef65",
    "0ac25c4d831d4c4fa7ea1787fd9d255a8f7bde1a",
    "23523e177e06d451584a28a2aeec097b26d1bc34",
    "48da841bccb84998bdba544b962792ffbf1848b5",
    "40a75848c12ecabed44f3e918241c17c5be476dc",
    "1412a75a2162931c08aff66e9c6b807c1d62fe7f",
    "0e872bd2f2955242639b9ae0a2502673df4902bc",
    "6fb60439c8edffd24948d146727e0189f7dcff15",
    "1dc9c8e74c382cee7ecabb2187ddde93a794d4c7",
    "55a57966df0edd78b4d96c44a0d9486c13a69947",
    "a1cd105a1d2fd78dd3d6c40138697e5477537c06",
    "012fa877079248614f9dfdfdeee8fe7557577fda",
    "f6e69dea6f4415e38bec8f3352f0a472f50c4b23",
  ],
};

const defaultSourceFor = (source: SourceRef) => defaultSources.find((item) => item.name === source.name && item.repo.toLowerCase() === source.repo.toLowerCase());

export function defaultPinHint(source: SourceRef) {
  const current = defaultSourceFor(source);
  if (!current || current.ref === source.ref.toLowerCase() || !isFullCommitSha(source.ref)) return "";
  return `. If you reverted Hedge, run hedge update to move forward again. To stay on this engine, set the ref of ${source.name} in hedge.json to ${current.ref}, then run hedge apply`;
}

export const followCurrentDefaults = (sources: SourceRef[]) =>
  sources.map((source) => {
    const current = defaultSourceFor(source);
    return current && retiredDefaultRefs[source.name]?.includes(source.ref) ? { ...source, ref: current.ref } : source;
  });
