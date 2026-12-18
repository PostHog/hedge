export type Tone = "blue" | "red" | "yellow" | "sky" | "peach" | "lilac" | "mint" | "cream";

export type Art = { file: string; alt: string };

export type Role = { art: Art; tone: Tone; line: string };

const hog = (name: string, alt = ""): Art => ({ file: `${name}.png`, alt });

export const packCast: Record<string, Role> = {
  base: { art: hog("list-hog"), tone: "cream", line: "Plan work, review changes and share memory across machines. Set how your agents communicate and add extra guards." },
  "pull-requests": { art: hog("builder-hog-03"), tone: "yellow", line: "Every change passes proof, a second-model review and a QA swarm before it merges. Turn on a nightly loop, and it improves one area." },
  orchestration: { art: hog("professor-hog"), tone: "sky", line: "Big work becomes a map that one thread shapes with you." },
  communication: { art: hog("microphone-hog"), tone: "peach", line: "Agents write short, outcome-first updates in a voice you can make yours." },
  memory: { art: hog("reading-hog"), tone: "mint", line: "Every machine reads what your agents learn and what you save. Turn on Dream, and it tidies the notes each night." },
  guards: { art: hog("police-hog"), tone: "lilac", line: "Hooks refuse risky shell commands and too-new packages." },
  "posthog-self-driving": { art: hog("robot-hog"), tone: "red", line: "Claude Code claims reports in priority order and links tested fixes to your Inbox. Run on demand, weekly, daily or hourly." },
  slack: { art: hog("phone-pair-hogs"), tone: "cream", line: "Your own Slack reaction or mention starts a thread." },
  "incident-io": { art: hog("warning-hog"), tone: "red", line: "An agent that watches a risky change rings your phone." },
  hub: { art: hog("space-hog"), tone: "sky", line: "Link your machines and keep secrets on an always-on Linux machine. Add Slack, an MCP gateway or paging." },
  coder: { art: hog("laptop-hog-02"), tone: "blue", line: "Run your agents in devboxes on your own Coder deployment." },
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

export const teamRole = (line: string): Role => ({ art: hog("heart-hog"), tone: "yellow", line });

export const scenes = {
  loop: [
    {
      art: hog("professor-hog"),
      title: "Set the brief",
      says: "/build save my filters",
      detail: "You want to reuse a dashboard filter. Hedge asks who should see it. You choose “Only me.”",
      pack: "orchestration",
      packLabel: "Orchestration in Base",
    },
    {
      art: hog("x-ray-hog"),
      title: "Build and test",
      says: "They survive a reload.",
      detail: "Claude builds the feature, saves “Last 7 days” and reloads the dashboard to check that the filter sticks.",
      pack: "pull-requests",
      packLabel: "Quality gates in Base",
    },
    {
      art: hog("detective-hog"),
      title: "Review the code",
      says: "Can anyone open them?",
      detail: "Codex spots a privacy bug. Anyone with the link can open your filter. Claude fixes it and adds a test.",
      pack: "pull-requests",
      packLabel: "Quality gates in Base",
    },
    {
      art: hog("builder-hog-03"),
      title: "You decide",
      says: "Only you. Tests pass.",
      detail: "A second account can no longer open the link. The pull request shows the checks for this commit. You decide whether to merge.",
      pack: "pull-requests",
      packLabel: "Quality gates in Base",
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
    ...scenes.loop.map((beat) => beat.art.file),
    ...[scenes.mac, scenes.vm, scenes.hub, scenes.packs, scenes.empty, scenes.lessons, scenes.finale, scenes.extend, scenes.gate, scenes.packsFinale].map((art) => art.file),
    logos.light,
    logos.dark,
  ]),
];
