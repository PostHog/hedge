import { catalogOrder, packCatalog } from "../src/catalog.ts";

export type Tone = "blue" | "red" | "yellow" | "sky" | "peach" | "lilac" | "mint" | "cream";

export type Art = { file: string; alt: string };

export type Role = { art: Art; tone: Tone; line: string };

const hog = (name: string, alt = ""): Art => ({ file: `${name}.png`, alt });

export const packCast: Record<string, Role> = {
  base: { art: hog("list-hog"), tone: "cream", line: "Every machine gets safety rules, the model table, and nightly updates." },
  "pull-requests": { art: hog("builder-hog-03"), tone: "yellow", line: "Every change passes proof, a second-model review and a QA swarm before it merges. Turn on a nightly loop, and it improves one area." },
  orchestration: { art: hog("professor-hog"), tone: "sky", line: "Big work becomes a map that one thread shapes with you." },
  communication: { art: hog("microphone-hog"), tone: "peach", line: "Agents write short, outcome-first updates in a voice you can make yours." },
  memory: { art: hog("reading-hog"), tone: "mint", line: "Every machine reads what your agents learn and what you save. Turn on Dream, and it tidies the notes each night." },
  guards: { art: hog("police-hog"), tone: "lilac", line: "Hooks refuse risky shell commands and too-new packages." },
  "posthog-self-driving": { art: hog("robot-hog"), tone: "red", line: "Claude Code claims reports in priority order and links tested fixes to your Inbox. Run on demand, weekly, daily or hourly." },
  slack: { art: hog("phone-pair-hogs"), tone: "cream", line: "Your own Slack reaction or mention starts a thread." },
  "incident-io": { art: hog("warning-hog"), tone: "red", line: "An agent that watches a risky change rings your phone." },
  hub: { art: hog("space-hog"), tone: "sky", line: "The hub links your machines and keeps your pack secrets. Turn on recovery, and it continues threads after a usage limit." },
  coder: { art: hog("laptop-hog-02"), tone: "blue", line: "Your devboxes are Coder workspaces, and the hub keeps each one signed in to Coder." },
  "mcp-gateway": { art: hog("hog-welder"), tone: "mint", line: "Sign in once on the hub. Every machine reaches Slack, Gmail, and your MCP servers." },
  security: { art: hog("x-ray-hog"), tone: "blue", line: "Agents read your Wiz findings, and change nothing." },
};

export type Video = { file: string; poster: string; seconds: number };

const clip = (pack: string, seconds: number): Video => ({ file: `${pack}.mp4`, poster: `${pack}.jpg`, seconds });

export const packVideos: Record<string, Video> = {
  "pull-requests": clip("pull-requests", 28.5),
  orchestration: clip("orchestration", 30),
  memory: clip("memory", 29),
  slack: clip("slack", 20),
  hub: clip("hub", 28.5),
};

export const videoFiles = () => Object.values(packVideos).flatMap((video) => [video.file, video.poster]);

export const emojiFiles = () => ["hedge.png"];

export const packGroups = packCatalog.groups.map((group) => ({ title: group.name, blurb: group.blurb, packs: catalogOrder({ ...packCatalog, groups: [group] }) }));

export const teamRole = (line: string): Role => ({ art: hog("heart-hog"), tone: "yellow", line });

export const scenes = {
  problems: [
    { art: hog("burning-money-hog"), tone: "peach" as Tone, title: "Every machine needs its own setup", line: "You add rules, skills, hooks, and sign-ins by hand." },
    { art: hog("surprised-hog"), tone: "sky" as Tone, title: "Your machines stop matching", line: "Your laptop knows a rule that your devbox does not." },
    { art: hog("sleeping-hog"), tone: "lilac" as Tone, title: "Agents stop when your Mac sleeps", line: "Work overnight needs a machine that stays on." },
  ],
  loop: [
    {
      art: hog("professor-hog"),
      title: "Ask /build",
      says: "/build fix the login bug",
      detail: "Small fixes go straight to a branch. Big work becomes a clear map of tickets shaped with you first.",
      pack: "orchestration",
      packLabel: "Orchestration pack",
    },
    {
      art: hog("x-ray-hog"),
      title: "Proof & tests",
      says: "tests pass, proof saved",
      detail: "Before review starts, the agent runs the tests, exercises the real app, and saves proof to the pull request.",
      pack: "pull-requests",
      packLabel: "Quality gates pack",
    },
    {
      art: hog("detective-hog"),
      title: "Second-model review",
      says: "Codex reviews Claude",
      detail: "A model from another family reads the diff cold, checks every claim against the code, and flags real issues.",
      pack: "pull-requests",
      packLabel: "Quality gates pack",
    },
    {
      art: hog("builder-hog-03"),
      title: "Ready PR",
      says: "ready for your merge",
      detail: "You get a clear summary, the merge risk, and the proofs. You decide when to merge.",
      pack: "pull-requests",
      packLabel: "Quality gates pack",
    },
  ],
  mac: hog("desk-hog"),
  vm: hog("explorer-hog"),
  hub: hog("space-hog"),
  packs: hog("explorer-hog"),
  empty: hog("detective-hog"),
  lessons: hog("laptop-hog-02"),
  finale: hog("phone-pair-hogs"),
  extend: hog("builder-hog-03"),
  gate: hog("detective-hog"),
  packsFinale: hog("hog-welder"),
};

export const logos = { light: "posthog-logo-light.svg", dark: "posthog-logo-dark.svg" };

export const logoPacks = new Set(["posthog-self-driving"]);

export const artFiles = () => [
  ...new Set([
    ...Object.values(packCast).map((role) => role.art.file),
    teamRole("").art.file,
    ...scenes.problems.map((problem) => problem.art.file),
    ...scenes.loop.map((beat) => beat.art.file),
    ...[scenes.mac, scenes.vm, scenes.hub, scenes.packs, scenes.empty, scenes.lessons, scenes.finale, scenes.extend, scenes.gate, scenes.packsFinale].map((art) => art.file),
    logos.light,
    logos.dark,
  ]),
];
