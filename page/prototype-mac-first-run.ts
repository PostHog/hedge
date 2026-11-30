import { packCast, scenes, type Art, type Tone } from "./cast.ts";
import { esc } from "./prompt.ts";
import type { PrototypeKit, Route } from "./views.ts";

// PROTOTYPE, throw away. Round 2: first screen B only (A and C stay behind All), a start route that moves step by step, and a storyboard with the explainers a person picks. Built only with HEDGE_PROTOTYPE=1.

const base = "prototype/mac-first-run";
const installLine = "curl -fsSL https://raw.githubusercontent.com/PostHog/hedge/main/get.sh | sh";

type Lead = "agent" | "hand";

const leadTag: Record<Lead, string> = { agent: "Leads with the agent in T3 Code", hand: "Leads with the line in Terminal, by hand" };

type Variant = { key: string; name: string; lead: Lead; bet: string };

const variants: Variant[] = [
  { key: "a", name: "Cloud headline, Mac start", lead: "agent", bet: "People come for agents that keep working in the cloud, and the Mac is only the quickest way in." },
  { key: "b", name: "Start now, grow to the cloud", lead: "agent", bet: "People want agents on the machine they have today, and the cloud is the reason to stay." },
  { key: "c", name: "The install line is the page", lead: "hand", bet: "Developers trust one Terminal line, and a count of questions and sign-ins tells them what it costs." },
];

type Page = { path: string; label: string };

const variantPage = (variant: Variant): Page => ({ path: `${variant.key}/`, label: `${variant.key.toUpperCase()} · ${variant.name}` });

const cycle: Page[] = [{ path: "b/", label: "First screen" }, { path: "start/", label: "Start route" }, { path: "first-run/", label: "First run storyboard" }];

const roundOne: Page[] = variants.filter((variant) => variant.key !== "b").map(variantPage);

type Status = "today" | "missing" | "unverified" | "outside";

const statusTag: Record<Status, string> = { today: "In the code today", missing: "Not built yet", unverified: "Not verified", outside: "Outside Hedge" };

type Mark = "sign-in" | "question" | "dialog";

const markTag: Record<Mark, string> = { "sign-in": "Sign-in", question: "Question", dialog: "macOS dialog" };

type Demo = "before" | "live";

const demoTag: Record<Demo, string> = { before: "Before the demo", live: "Show live" };

type Screen = { kind: "terminal" | "t3" | "browser" | "macos"; lines: string[] };

type Frame = { title: string; where: string; screen: Screen; marks: Mark[]; questions?: number; when?: string; status: Status; change?: string; demo: Demo; note: string; explainer?: boolean };

const you = "you";

const everydayPacks: Record<string, string> = { "pull-requests": "Pull requests", orchestration: "Orchestration", communication: "Communication", memory: "Memory" };

const download: Frame = {
  title: "Download T3 Code",
  where: "Browser",
  screen: { kind: "browser", lines: ["t3.codes", "", "[ Download for Mac ]"] },
  marks: [],
  status: "outside",
  demo: "before",
  note: "The person downloads the T3 Code desktop app and moves it to Applications.",
};

const gatekeeper: Frame = {
  title: "Open T3 Code once",
  where: "macOS",
  screen: { kind: "macos", lines: ["“T3 Code” is an app downloaded from the internet.", "Are you sure you want to open it?", "", "[ Cancel ]   [ Open ]"] },
  marks: ["dialog"],
  when: "When macOS asks for an app from the internet",
  status: "unverified",
  demo: "before",
  note: "macOS asks this once for an app that comes from a download.",
};

const welcome: Frame = {
  title: "Sign in to Claude in T3 Code",
  where: "T3 Code",
  screen: { kind: "t3", lines: ["Welcome to T3 Code", "", "Pick an agent:  (•) Claude Code   ( ) Codex", "", "[ Sign in to Claude ]"] },
  marks: ["sign-in"],
  status: "outside",
  demo: "before",
  note: "T3 Code's Welcome page sets up one agent and signs it in: this is the Claude sign-in. The start route does not show this step, because T3 Code leads it. The app brings its own t3 command for Apple silicon and Intel and runs the server, so Hedge installs no second t3.",
};

const devTools: Frame = {
  title: "Install the Command Line Tools",
  where: "macOS",
  screen: { kind: "macos", lines: ["The “git” command requires the command line", "developer tools. Would you like to install the tools now?", "", "[ Get Xcode ]   [ Not Now ]   [ Install ]"] },
  marks: ["dialog"],
  status: "missing",
  change: "Change 1",
  demo: "before",
  note: "A plain Mac has no Command Line Tools, so this prompt shows on every first run. get.sh waits until the tools are installed: the wait comes back with change 1. Install them before a demo: the download is large.",
};

const chatgpt: Frame = {
  title: "Sign in to ChatGPT",
  where: "Terminal and browser",
  screen: { kind: "terminal", lines: ["▶ Sign in to ChatGPT  (step needs you, about 1 min)", "  $ codex login --device-auth"] },
  marks: ["sign-in"],
  when: "Only on the plan Claude and ChatGPT",
  status: "today",
  demo: "before",
  note: "A Claude-only Mac does not see this step.",
};

const build: Frame = {
  title: "Type /build",
  where: "T3 Code",
  screen: { kind: "t3", lines: ["New thread · ~/code/my-app", "", "/build add a dark mode switch to the settings page", "", "Agent: Which goal does this work pay into?", "  ( ) Ship the settings page   ( ) No goal yet"] },
  marks: ["question"],
  when: "The goal question shows until impact has a default for a Mac with no goals file",
  status: "missing",
  change: "Change 8",
  demo: "live",
  note: "The build starts here. build runs impact first, which asks for a goal when none is written down. Then the agent shapes the work on cards and ends with a draft pull request.",
};

const agentPath: Frame[] = [
  download,
  gatekeeper,
  welcome,
  {
    title: "Paste the start prompt",
    where: "T3 Code",
    screen: { kind: "t3", lines: ["New thread", "", "Set up Hedge with me. Read", "https://raw.githubusercontent.com/PostHog/hedge/main/SETUP.md", "and follow it step by step."] },
    marks: [],
    status: "missing",
    change: "The Mac path of SETUP.md",
    demo: "live",
    note: "The prompt is the one the site gives today, with no picks: the packs are picked in this thread. The person copies it, or opens it in T3 Code with one click. From here the agent leads. SETUP.md has no Mac path yet.",
  },
  {
    title: "One round of question cards",
    where: "T3 Code",
    screen: { kind: "t3", lines: ["What parts of Hedge do you want to learn about?", "  [ ] T3 Code   [ ] Hedge   [ ] Your profile   [ ] The packs", "Which packs?   (•) Everyday (Recommended)  ( ) Starter  ( ) Everything", "Which AI plan?   (•) Claude (Recommended)  ( ) Claude and ChatGPT", "", "[ Submit ]"] },
    marks: ["question"],
    questions: 3,
    status: "missing",
    change: "The learn-about question",
    demo: "live",
    note: "The first question is a multi-select. Each pick adds an explainer to a long step below. Today SETUP.md asks “Which of these are new to you?” with T3 Code, Hedge and Cloud boxes, in one call with the nodes, the packs and the AI plan.",
  },
  {
    title: "The agent installs Hedge on the Mac",
    where: "T3 Code, the agent's shell",
    screen: { kind: "terminal", lines: ["$ sh ~/.cache/hedge-setup/get.sh --install-only", "Hedge: Hedge runs on cloud boxes, not on a Mac. Your Mac only runs", "the T3 Code app. To set up your hub, follow https://posthog.github.io/hedge/#start"] },
    marks: [],
    status: "missing",
    change: "Changes 1, 2 and 4",
    demo: "live",
    note: "Today get.sh stops here on every Mac and installs nothing: this is its output now. Once it runs, it installs gh, Bun and the engine, and uses the t3 command that T3 Code brings. This is the first long step.",
  },
  {
    title: "Explainer: what Hedge is",
    where: "T3 Code, while get.sh runs",
    screen: { kind: "t3", lines: ["Agent: While this installs, here is a short lesson.", "", "  ▶ What Hedge is   video, 2:22", "  posthog.github.io/hedge/learn/what-hedge-is/", "", "  A new lesson about the build flow on a Mac is planned."] },
    marks: [],
    when: "When they picked Hedge",
    status: "today",
    demo: "live",
    explainer: true,
    note: "SETUP.md plays this lesson in the chat at the first wait today, for every person. What is new: it plays only for the pick. Today's lesson shows two boxes in the cloud, so it does not fit a start on a Mac. A new lesson about the build flow on a Mac is planned, and not made yet.",
  },
  devTools,
  {
    title: "The agent runs hedge setup",
    where: "T3 Code, the agent's shell",
    screen: { kind: "terminal", lines: ["$ hedge setup --chat --preset everyday --plan claude", "▶ Install the basics", "  ✓ Git, gh, Bun and T3 Code are installed"] },
    marks: [],
    status: "missing",
    change: "Change 3",
    demo: "live",
    note: "--chat asks nothing in the terminal: the cards already answered. Setup checks for a bare t3 on PATH today; change 3 makes it find the app's own t3 when that is off PATH.",
  },
  {
    title: "Explainer: T3 Code",
    where: "T3 Code, while setup runs",
    screen: { kind: "t3", lines: ["Agent: A thread is one agent conversation with its own task.", "A worktree is a separate checkout of the same repo, so several", "threads change code at once. A thread that finishes or waits", "for you shows up in the inbox, on this Mac or your phone."] },
    marks: [],
    when: "When they picked T3 Code",
    status: "today",
    demo: "before",
    explainer: true,
    note: "SETUP.md has this text today: the T3 Code row of its explainer table, and the inbox topic of “While something runs”.",
  },
  {
    title: "Sign in to GitHub",
    where: "T3 Code and browser",
    screen: { kind: "t3", lines: ["Agent: This sign-in lets Hedge make your private profile repo", "and add your signing key. Your browser is open at", "github.com/login/device. Type this code: 1A2B-3C4D"] },
    marks: ["sign-in"],
    status: "today",
    demo: "before",
    note: "Setup opens the browser and waits. The agent gives the code in the chat. Done once, setup says “already done” on the next run.",
  },
  {
    title: "Your profile repo",
    where: "T3 Code, the agent's shell",
    screen: { kind: "terminal", lines: [`  ✓ Created the private repo ${you}/${you}-hedge`, `  ✓ Using ${you}/${you}-hedge for memory and context`] },
    marks: [],
    status: "today",
    demo: "live",
    note: "With --chat, setup takes the proposed name and asks nothing. The agent says the name first, so the person can ask for another.",
  },
  {
    title: "Explainer: packs and your profile",
    where: "T3 Code, before apply",
    screen: { kind: "t3", lines: ["Agent: A workflow is one way of working that agents follow,", "such as a draft pull request for every fix. A pack is a set of", "workflows that you turn on as a whole. Your answers go to your", `profile, the private repo ${you}/${you}-hedge, so every machine`, "you add gets the same setup."] },
    marks: [],
    when: "When they picked Your profile or The packs",
    status: "today",
    demo: "live",
    explainer: true,
    note: "SETUP.md step 3 says this today, for every person. What is new: it comes for the pick, while the next long step runs.",
  },
  {
    title: "Set up this Mac",
    where: "T3 Code, the agent's shell",
    screen: { kind: "terminal", lines: ["▶ Set up this Mac: hedge apply installs your packs", "  ✓ Claude Code, rules, skills and hooks", "  ✓ T3 Code settings", "  ✓ A signing key, added to GitHub", "  ✓ Scheduled jobs in launchd"] },
    marks: [],
    status: "missing",
    change: "Change 7",
    demo: "live",
    note: "Today the Mac settings write moves the T3 desktop app to the nightly update channel. With change 7 the app keeps its own update track. macOS may show a “Background items added” notice for the jobs. This is the last long step.",
  },
  {
    title: "Explainer: each pack you picked",
    where: "T3 Code, while apply runs",
    screen: { kind: "t3", lines: ["Agent: Here is what each of your packs does.", "", ...Object.entries(everydayPacks).map(([pack, title]) => `  ${title}: ${packCast[pack]!.line.split(". ")[0]!.replace(/\.$/, "")}.`)] },
    marks: [],
    when: "When they picked The packs",
    status: "missing",
    change: "One explainer per pack",
    demo: "live",
    explainer: true,
    note: "One short explainer for each pack they picked, one at a time while apply runs. The site has a short clip today for Pull requests, Orchestration and Memory, and none for Communication. No step in SETUP.md shows them.",
  },
  {
    title: "Claude is already signed in",
    where: "T3 Code, the agent's shell",
    screen: { kind: "terminal", lines: ["  ✓ Sign in to Claude: already done"] },
    marks: [],
    status: "today",
    demo: "live",
    note: "The agent runs on Claude Code, which the Welcome page signed in, so setup's check passes with a real request.",
  },
  chatgpt,
  {
    title: "Check everything, and hand over",
    where: "T3 Code",
    screen: { kind: "t3", lines: ["✓ Hedge is set up.", "  This Mac   Pull requests, Orchestration, Communication, Memory.", `  Profile    ${you}/${you}-hedge, private.`, "", "Agent: Start a new thread in your project and type:", "  /build <what you want to build>"] },
    marks: [],
    status: "missing",
    change: "Change 8",
    demo: "live",
    note: "Today the done screen gives a first prompt that is not a build. Change 8 makes it a /build prompt.",
  },
  build,
];

const handPath: Frame[] = [
  download,
  gatekeeper,
  welcome,
  {
    title: "Paste the install line",
    where: "Terminal",
    screen: { kind: "terminal", lines: [`$ ${installLine}`, "Hedge: Hedge runs on cloud boxes, not on a Mac. Your Mac only runs", "the T3 Code app. To set up your hub, follow https://posthog.github.io/hedge/#start"] },
    marks: [],
    status: "missing",
    change: "Changes 1, 2 and 4",
    demo: "live",
    note: "Today get.sh stops here on every Mac and installs nothing. This is what the person sees now. Run it after the Welcome page, so Claude is signed in.",
  },
  devTools,
  {
    title: "get.sh installs the tools and the engine",
    where: "Terminal",
    screen: { kind: "terminal", lines: ["Hedge: Open a new terminal to use hedge. ~/.zprofile now puts", "~/.local/bin and ~/.bun/bin on your PATH.", "Hedge: Engine ready at v1.x in ~/.local/share/hedge/engine.", "▶ Install the basics", "  ✓ Git, gh, Bun and T3 Code are installed"] },
    marks: [],
    status: "missing",
    change: "Changes 1 and 3",
    demo: "live",
    note: "The Mac builds of gh and Bun come back with change 1. get.sh installs no second t3: it uses the one T3 Code brings (change 3). Then get.sh starts hedge setup.",
  },
  {
    title: "Sign in to GitHub",
    where: "Terminal and browser",
    screen: { kind: "terminal", lines: ["▶ Sign in to GitHub  (step needs you, about 1 min)", "  Once, with every permission Hedge needs: your profile repo,", "  your org's packs, your keys, and pushes to large repos.", "  $ gh auth login --hostname github.com --git-protocol https --web …", "  ! First copy your one-time code: 1A2B-3C4D", "  ✓ Sign in to GitHub"] },
    marks: ["sign-in"],
    status: "today",
    demo: "before",
    note: "The browser opens github.com/login/device. The person types the code and approves.",
  },
  {
    title: "Which packs do you want?",
    where: "Terminal",
    screen: { kind: "terminal", lines: ["? Which packs do you want?", "  1) Everyday  Pull requests, Orchestration, Communication, Memory (default)", "  2) Starter  Pull requests", "  3) Everything  …", "  4) One by one", "Press ↵ for Everyday, or type a number: "] },
    marks: ["question"],
    status: "today",
    demo: "live",
    note: "Everyday has the three packs that /build needs: Base, Pull requests and Orchestration.",
  },
  {
    title: "Which AI plans do you pay for?",
    where: "Terminal",
    screen: { kind: "terminal", lines: ["? Which AI plans do you pay for?", "  You get only the sign-ins and model defaults that match.", "  1) Claude and ChatGPT (default)", "  2) Claude", "  3) ChatGPT", "Press ↵ for Claude and ChatGPT, or type a number: "] },
    marks: ["question"],
    status: "missing",
    change: "Change 6",
    demo: "live",
    note: "Today the default asks for a ChatGPT sign-in too. Change 6 makes Claude the default when Codex is not installed.",
  },
  {
    title: "Create your profile repo",
    where: "Terminal",
    screen: { kind: "terminal", lines: [`  Hedge creates the private repo ${you}/${you}-hedge in your GitHub account`, "  and pushes your answers, memory, and context there.", "  Go ahead? (Y/n, or type another name for your profile repo) ", `  ✓ Created the private repo ${you}/${you}-hedge`] },
    marks: ["question"],
    status: "today",
    demo: "live",
    note: "The profile is the one thing every later machine reads. It needs only a GitHub account.",
  },
  {
    title: "Set up this Mac",
    where: "Terminal",
    screen: { kind: "terminal", lines: ["▶ Set up this Mac: hedge apply installs your packs", "  ✓ Claude Code, rules, skills and hooks", "  ✓ T3 Code settings", "  ✓ A signing key, added to GitHub", "  ✓ Scheduled jobs in launchd"] },
    marks: [],
    status: "missing",
    change: "Change 7",
    demo: "live",
    note: "Today it moves the T3 desktop app to the nightly update channel. With change 7 the app keeps its own update track.",
  },
  {
    title: "Claude is already signed in",
    where: "Terminal",
    screen: { kind: "terminal", lines: ["  ✓ Sign in to Claude: already done"] },
    marks: [],
    status: "today",
    demo: "live",
    note: "The Welcome page of T3 Code signed Claude in. Setup checks it with a real request; a stale sign-in runs claude auth login here.",
  },
  {
    title: "Which SSH host is your devbox?",
    where: "Terminal",
    screen: { kind: "terminal", lines: ["? Which SSH host is your devbox?", "  Hedge installs itself there over SSH, signs it in, and links it with T3 Code here.", "  1) my-server", "Press ↵ to skip, or type a number: "] },
    marks: ["question"],
    when: "Only when ~/.ssh/config names a host",
    status: "today",
    demo: "before",
    note: "On a plain Mac this is skipped. Growing to a remote machine comes later with hedge devbox add.",
  },
  chatgpt,
  {
    title: "Check everything, and the done screen",
    where: "Terminal",
    screen: { kind: "terminal", lines: ["▶ Check everything", "✓ Hedge is set up.", "  This Mac        Pull requests, Orchestration, Communication, Memory.", "  Devbox          none. Add one with hedge devbox add <ssh host>.", `  Profile         ${you}/${you}-hedge, private.`, "Paste this into a new thread in T3 Code to start:", "  Look around this repo and suggest three small improvements. …"] },
    marks: [],
    status: "missing",
    change: "Change 8",
    demo: "live",
    note: "Today the first prompt is not a build. Change 8 makes it a /build prompt.",
  },
  {
    title: "Add a project in T3 Code",
    where: "T3 Code",
    screen: { kind: "t3", lines: ["Projects  +", "", "Choose a folder: ~/code/my-app"] },
    marks: [],
    status: "missing",
    change: "Change 5",
    demo: "before",
    note: "Agents in the thread run hedge commands. T3 Code reads the login-shell PATH, and get.sh's PATH line for zsh comes back with change 5.",
  },
  build,
];

type Tally = { least: number; most: number };

const weight = (frame: Frame, mark: Mark) => (frame.marks.includes(mark) ? (mark === "question" ? (frame.questions ?? 1) : 1) : 0);

const tallyOf = (frames: Frame[]) => {
  const count = (mark: Mark): Tally => ({ least: frames.filter((frame) => !frame.when).reduce((sum, frame) => sum + weight(frame, mark), 0), most: frames.reduce((sum, frame) => sum + weight(frame, mark), 0) });
  return { signIns: count("sign-in"), questions: count("question"), dialogs: count("dialog") };
};

const range = ({ least, most }: Tally) => (least === most ? `${least}` : `${least} to ${most}`);

const stylesheet = `<style>
.proto-bar { position: fixed; left: 50%; bottom: 18px; transform: translateX(-50%); z-index: 50; display: flex; align-items: center; gap: 6px; padding: 6px; border-radius: 999px; background: #151515; color: #fdfdf8; box-shadow: 0 6px 24px rgba(0,0,0,.35); font: 500 .85rem var(--f-mono); max-width: calc(100vw - 24px); }
.proto-bar a, .proto-bar button { color: inherit; background: transparent; border: 0; font: inherit; cursor: pointer; padding: 6px 10px; border-radius: 999px; text-decoration: none; white-space: nowrap; }
.proto-bar a:hover, .proto-bar button:hover { background: #333; }
.proto-bar .proto-now { padding: 6px 12px; background: #f9bd2b; color: #151515; border-radius: 999px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.proto-bar .proto-sep { width: 1px; height: 20px; background: #555; }
.proto-flag { display: inline-block; font: 600 .72rem var(--f-mono); text-transform: uppercase; letter-spacing: .04em; padding: 3px 8px; border-radius: 6px; border: 1.5px solid var(--edge); background: var(--surface); }
.proto-flag.missing { background: #fbebc8; color: #6a4500; border-color: #6a4500; }
.proto-flag.unverified { background: #e6e0ff; color: #3b2a8a; border-color: #3b2a8a; }
.proto-flag.today { background: #d9f2e3; color: #13532f; border-color: #13532f; }
.proto-flag.outside { background: var(--sunk); color: var(--muted); border-color: var(--line); }
.proto-flag.mark { background: #151515; color: #f9bd2b; border-color: #151515; }
.proto-flag.open { background: #ffe0e6; color: #8a1630; border-color: #8a1630; }
.proto-flag.demo-live { background: #1d4aff; color: #fff; border-color: #1d4aff; }
.proto-flag.demo-before { background: var(--surface); color: var(--fg); border-color: var(--fg); border-style: dotted; }
.proto-lead { margin: 0 0 14px; }
.proto-paths { display: flex; gap: 10px; flex-wrap: wrap; margin: 18px 0 0; }
.proto-hand { margin-top: 40px; padding: 20px; border: 2px dashed var(--edge); border-radius: 18px; max-width: 860px; }
.proto-hand h2 { margin-top: 0; }
.proto-frame.live { border-color: #1d4aff; box-shadow: 4px 4px 0 #1d4aff; }
.proto-flag.when { background: transparent; border-style: dashed; color: var(--muted); border-color: var(--muted); text-transform: none; letter-spacing: 0; }
.proto-term { background: var(--code-bg); color: var(--code-fg); border-radius: 12px; padding: 16px 18px; font: 400 .82rem/1.55 var(--f-mono); white-space: pre-wrap; overflow-wrap: anywhere; margin: 0; }
.proto-term .q { color: #f9bd2b; }
.proto-term .ok { color: #7fd49b; }
.proto-term .run { color: #8fb4ff; }
.proto-screen { border: 2px solid var(--edge); border-radius: 14px; overflow: hidden; background: var(--surface); }
.proto-screen .chrome { display: flex; gap: 6px; align-items: center; padding: 8px 12px; background: var(--sunk); border-bottom: 2px solid var(--edge); font: 600 .75rem var(--f-mono); color: var(--muted); }
.proto-screen .chrome i { width: 10px; height: 10px; border-radius: 50%; background: var(--line); display: inline-block; }
.proto-screen .proto-term { border-radius: 0; min-height: 132px; }
.proto-screen .paper { padding: 16px 18px; font: 400 .88rem/1.55 var(--f-body); white-space: pre-wrap; min-height: 132px; margin: 0; }
.proto-screen.macos .paper { text-align: center; }
.proto-board { list-style: none; padding: 0; display: grid; grid-template-columns: repeat(auto-fill, minmax(330px, 1fr)); gap: 22px; counter-reset: frame; }
.proto-frame { counter-increment: frame; display: grid; gap: 10px; align-content: start; padding: 14px; border: 2px solid var(--edge); border-radius: 18px; background: var(--bg); }
.proto-frame h3 { margin: 0; font-size: 1.05rem; display: flex; gap: 10px; align-items: baseline; }
.proto-frame h3::before { content: counter(frame); font: 600 .8rem var(--f-mono); width: 26px; height: 26px; flex: none; border-radius: 50%; display: grid; place-items: center; background: var(--yellow); color: #151515; border: 2px solid var(--ink); }
.proto-frame .tags { display: flex; flex-wrap: wrap; gap: 6px; margin: 0; }
.proto-frame p { margin: 0; font-size: .92rem; line-height: 1.45; }
.proto-frame .where { font: 600 .75rem var(--f-mono); color: var(--muted); text-transform: uppercase; letter-spacing: .05em; }
.proto-count { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 14px; margin: 18px 0 0; padding: 0; list-style: none; }
.proto-count li { border: 2px solid var(--edge); border-radius: 16px; padding: 14px 16px; background: var(--surface); }
.proto-count b { display: block; font-size: 2rem; line-height: 1.1; }
.proto-steps { list-style: none; padding: 0; display: grid; gap: 16px; counter-reset: step; max-width: 860px; }
.proto-steps > li { counter-increment: step; display: grid; grid-template-columns: 48px minmax(0, 1fr); gap: 16px; padding: 18px; border: 2px solid var(--edge); border-radius: 18px; background: var(--surface); }
.proto-steps > li::before { content: counter(step); width: 40px; height: 40px; border-radius: 12px; display: grid; place-items: center; background: var(--yellow); border: 2px solid var(--ink); font: 700 1.1rem var(--f-mono); color: #151515; }
.proto-steps h3 { margin: 0 0 6px; }
.proto-steps p { margin: 6px 0 0; }
.proto-steps .tags { display: flex; gap: 6px; flex-wrap: wrap; margin-top: 10px; }
.proto-copy { display: flex; gap: 10px; align-items: stretch; flex-wrap: wrap; }
.proto-copy .proto-term { flex: 1 1 420px; font-size: .95rem; }
.proto-journey { list-style: none; padding: 0; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 0; margin: 0; }
.proto-journey li { position: relative; padding: 18px; border: 2px solid var(--edge); background: var(--surface); display: grid; gap: 10px; align-content: start; }
.proto-journey li + li { border-left: 0; }
.proto-journey li:first-child { border-radius: 18px 0 0 18px; background: var(--yellow); color: #151515; }
.proto-journey li:last-child { border-radius: 0 18px 18px 0; }
.proto-journey .stage { max-height: 170px; }
.proto-journey .stage img { max-height: 150px; width: auto; margin: 0 auto; }
.proto-journey .now { font: 700 .75rem var(--f-mono); text-transform: uppercase; letter-spacing: .06em; }
.proto-journey h3 { margin: 0; font-size: 1.3rem; }
.proto-journey p { margin: 0; }
.proto-steps > li[hidden] { display: none; }
.proto-flow > li.done { opacity: .75; align-items: center; }
.proto-flow > li.done > div > :not(h3, .proto-back) { display: none; }
.proto-flow > li.done h3 { margin: 0; }
.proto-back { display: none; margin-top: 6px; padding: 0; border: 0; background: none; font: inherit; font-size: .88rem; color: var(--muted); text-decoration: underline; cursor: pointer; }
.proto-flow > li.done .proto-back { display: inline; }
.proto-points { margin: 14px 0; padding-left: 20px; display: grid; gap: 6px; }
.proto-flow > li.done::before { content: "✓"; background: #d9f2e3; }
.proto-flow > li.now { box-shadow: 5px 5px 0 var(--ink); }
.proto-choice { display: flex; gap: 10px; flex-wrap: wrap; margin-top: 14px; }
.proto-video { margin-top: 12px; }
.proto-video video { display: block; width: 100%; aspect-ratio: 16 / 9; background: #151515; border: 2px solid var(--edge); border-radius: 14px; }
.proto-note { border: 2px dashed #8a1630; background: #ffe0e6; color: #8a1630; padding: 10px 14px; border-radius: 12px; font: 600 .82rem/1.45 var(--f-mono); }
.proto-byhand { margin-top: 18px; font-size: .92rem; }
.proto-byhand summary { cursor: pointer; color: var(--muted); }
.proto-alt { font-size: .85rem; color: var(--muted); font-style: italic; }
.proto-journey .tags { display: flex; flex-wrap: wrap; gap: 6px; }
.proto-flag.explainer { background: #fff3c4; color: #151515; border-color: #151515; }
.proto-c-hero { padding: 72px 0 40px; text-align: center; }
.proto-c-hero h1 { font-size: clamp(2.2rem, 5vw, 3.6rem); line-height: 1.05; margin: 0 auto 18px; max-width: 18ch; }
.proto-c-hero .lead { margin: 0 auto 28px; max-width: 54ch; }
.proto-c-hero .proto-copy { max-width: 900px; margin: 0 auto; text-align: left; }
.proto-c-hero .proto-count { max-width: 900px; margin: 26px auto 0; text-align: left; }
.proto-transcript { max-width: 900px; margin: 0 auto; }
.proto-index { list-style: none; padding: 0; display: grid; gap: 12px; max-width: 760px; }
.proto-index a { display: block; padding: 16px 18px; border: 2px solid var(--edge); border-radius: 16px; background: var(--surface); color: inherit; text-decoration: none; }
.proto-index a:hover { background: var(--yellow); }
.proto-index span { display: block; color: var(--muted); margin-top: 4px; }
.proto-banner { background: #151515; color: #f9bd2b; font: 600 .8rem var(--f-mono); text-align: center; padding: 6px 12px; }
@media (max-width: 760px) { .proto-journey { grid-template-columns: 1fr; } .proto-journey li + li { border-left: 2px solid var(--edge); border-top: 0; } .proto-journey li:first-child { border-radius: 18px 18px 0 0; } .proto-journey li:last-child { border-radius: 0 0 18px 18px; } }
body { padding-bottom: 80px; }
</style>`;

const switcherScript = (index: number) => `<script>
(() => {
  const pages = ${JSON.stringify(cycle.map((page) => page.path))};
  const here = ${index};
  const go = (step) => { if (here < 0) return; location.href = "../" + pages[(here + step + pages.length) % pages.length]; };
  document.addEventListener("keydown", (event) => {
    const target = event.target;
    if (target instanceof HTMLElement && (target.closest("input, textarea, select") || target.isContentEditable)) return;
    if (event.key === "ArrowLeft") go(-1);
    if (event.key === "ArrowRight") go(1);
  });
  document.querySelectorAll("[data-go]").forEach((button) => button.addEventListener("click", () => go(Number(button.dataset.go))));
  document.querySelectorAll("[data-copy-text]").forEach((button) => button.addEventListener("click", () => {
    navigator.clipboard?.writeText(button.dataset.copyText);
    button.textContent = "Copied";
  }));
})();
</script>`;

const switcher = (path: string) => {
  const index = cycle.findIndex((page) => page.path === path);
  const now = index < 0 ? `<a href="../b/">Round 1, kept to compare · back to B</a>` : `<button type="button" data-go="-1" aria-label="Previous screen">←</button><span class="proto-now">${esc(cycle[index]!.label)}</span><button type="button" data-go="1" aria-label="Next screen">→</button>`;
  return `<nav class="proto-bar" aria-label="Prototype switcher">${now}<span class="proto-sep"></span><a href="../">All</a></nav>${switcherScript(index)}`;
};

const banner = `<div class="proto-banner">PROTOTYPE · not the live site · arrow keys switch screens</div>`;

const flag = (status: Status, change?: string) => `<span class="proto-flag ${status}">${statusTag[status]}${change ? ` · ${esc(change)}` : ""}</span>`;

const markFlags = (marks: Mark[]) => marks.map((mark) => `<span class="proto-flag mark">${markTag[mark]}</span>`).join("");

const termLine = (line: string) => {
  const text = esc(line);
  if (/^\s*\?/.test(line)) return `<span class="q">${text}</span>`;
  if (/^\s*✓/.test(line)) return `<span class="ok">${text}</span>`;
  if (/^\s*▶/.test(line) || /^\s*\$/.test(line)) return `<span class="run">${text}</span>`;
  return text;
};

const copyLine = (text: string) => `<div class="proto-copy"><pre class="proto-term">${esc(text)}</pre><button type="button" class="btn btn-yellow big" data-copy-text="${esc(text)}">Copy</button></div>`;

const counts = (frames: Frame[]) => {
  const tally = tallyOf(frames);
  return `<ul class="proto-count" aria-label="What a person meets before the first build">
  <li><b>${range(tally.signIns)}</b>sign-ins up to the first build</li>
  <li><b>${range(tally.questions)}</b>questions up to the first build</li>
  <li><b>${range(tally.dialogs)}</b>macOS dialogs</li>
</ul>`;
};

const leadFlag = (lead: Lead) => `<span class="proto-flag mark">${leadTag[lead]}</span>`;

const demoFlag = (demo: Demo) => `<span class="proto-flag demo-${demo}">${demoTag[demo]}</span>`;

export function macFirstRunPrototype(kit: PrototypeKit): Route[] {
  const deep = "../../../";
  const art = (name: keyof typeof packCast) => packCast[name]!;
  const hero = (root: string, tone: Tone, picture: Art) => kit.stage(root, picture, tone, true);

  const page = (path: string, title: string, body: string, root = deep) => {
    const variant = variants.find((item) => `${item.key}/` === path);
    const lead = variant ? `<div class="wrap" style="padding-top:12px"><p class="proto-lead">${leadFlag(variant.lead)} <span class="muted">Bet: ${esc(variant.bet)}</span></p></div>` : "";
    return kit.frame({ root, title: `PROTOTYPE · ${title}`, description: "A throwaway prototype of the Hedge site for a Mac-first start.", body: `${banner}${stylesheet}${lead}${body}${switcher(path)}` });
  };

  const roundOnePromptText = [
    "Set up Hedge on this Mac with me. Read https://raw.githubusercontent.com/PostHog/hedge/main/SETUP.md and follow its Mac path step by step.",
    "",
    "My picks from the Hedge page:",
    "- Packs: pull-requests, orchestration, communication, memory",
    "- AI plan: Claude",
  ].join("\n");

  const startPromptText = "Set up Hedge with me. Read https://raw.githubusercontent.com/PostHog/hedge/main/SETUP.md and follow it step by step.";

  const variantA = () =>
    page(
      "a/",
      "Cloud headline, Mac start",
      `<section class="hero"><div class="wrap hero-in">
  <div class="hero-text">
    <h1 class="pitch">Hedge runs your agents <mark>in the cloud</mark>. You start it on your Mac.</h1>
    <ul class="ticks pitch-points">
      <li><span><b>Start in one prompt.</b> Paste it into T3 Code on your Mac. Your agent installs Hedge there and asks you three questions.</span></li>
      <li><span><b>Always on, later.</b> Add a Linux machine in the cloud, and agents keep working when your Mac sleeps.</span></li>
      <li><span><b>One profile.</b> Your answers live in a private GitHub repo, so every machine you add matches.</span></li>
      <li><span><b>With you everywhere.</b> Read and steer every thread from your Mac or your phone.</span></li>
    </ul>
    <p class="cta"><a class="btn btn-yellow big" href="#start">Copy the start prompt</a><a class="btn btn-line big" href="../../../packs/">Browse the packs</a></p>
  </div>
  ${hero(deep, "blue", scenes.hub)}
</div></section>
<section class="band band-pick" id="start" aria-labelledby="start-h"><div class="wrap">
  <header class="band-head"><p class="eyebrow">Get started</p><h2 id="start-h">Start on your Mac.</h2><p class="lead">Paste this prompt into T3 Code on your Mac. Your agent installs Hedge on the Mac, asks you each choice as a card, and opens each sign-in in your browser. When it is done, it offers to add a cloud machine.</p></header>
  ${kit.promptCard("start", "Your Getting started prompt", roundOnePromptText, `<ol class="mini-steps"><li><a href="https://t3.codes" target="_blank" rel="noopener">Download T3 Code</a></li><li>Sign in to Claude there</li><li>Paste this prompt</li></ol>`)}
  <p class="after"><a class="link-arrow" href="../start/#by-hand">Or set it up by hand in Terminal</a></p>
  <p class="after"><span class="proto-flag missing">Not built yet · the Mac path of SETUP.md</span></p>
</div></section>`,
    );

  const variantB = () =>
    page(
      "b/",
      "Start now, grow to the cloud",
      `<section class="hero hero-small"><div class="wrap">
  <div class="hero-text" style="max-width:none">
    <h1 class="pitch" style="max-width:20ch">Start now. <mark>Grow to the cloud.</mark></h1>
    <p class="lead" style="max-width:60ch">Hedge sets up Claude Code and T3 Code with safe rules, skills, and a review flow for every change. It saves your answers in a private GitHub repo. Each machine you add later reads the same repo.</p>
    <p class="cta"><a class="btn btn-yellow big" href="../start/">Get started</a></p>
  </div>
</div></section>
<section class="band band-tight" aria-label="How Hedge grows"><div class="wrap">
  <ol class="proto-journey">
    <li><span class="now">Today</span>${kit.stage(deep, scenes.lessons, "yellow", true)}<h3>Your Mac</h3><p>Paste one prompt into T3 Code. Your agent installs Hedge, asks you one round of questions, and hands you <code>/build</code>.</p><p class="tags">${flag("missing", "Changes 1 to 8")}</p></li>
    <li><span class="now">When you need more</span>${kit.stage(deep, art("orchestration").art, "sky", true)}<h3>Any machine, Linux or Mac</h3><p>Take another machine into your Hedge. <code>hedge devbox add &lt;ssh host&gt;</code> installs the same profile there over SSH. Agents keep working when your laptop sleeps.</p><p class="tags">${flag("unverified", "Linux outside Coder")}${flag("missing", "A Mac to add")}</p></li>
    <li><span class="now">For a large Hedge</span>${kit.stage(deep, scenes.hub, "lilac", true)}<h3>A hub</h3><p>Promote any of your machines to the hub, at any time. Keep it a dedicated hub, or let a node also do the hub's work. The hub keeps your pack secrets, links your machines, and lets you steer every thread from your phone.</p><p class="tags">${flag("today", "hedge hub here on Linux")}${flag("missing", "A Mac as the hub")}</p><p class="proto-alt">Other wording: “For many machines”</p></li>
  </ol>
</div></section>
<section class="band band-ink" aria-labelledby="why-h"><div class="wrap">
  <header class="band-head"><p class="eyebrow">Why</p><h2 id="why-h">Good agents need a good setup.</h2></header>
  <ul class="problems">${scenes.problems.slice(0, 2).map(({ art, tone, title, line }) => `<li class="problem">${kit.stage(deep, art, tone)}<h3>${title}</h3><p>${line}</p></li>`).join("")}<li class="problem">${kit.stage(deep, art("pull-requests").art, "yellow")}<h3>Agent changes need review</h3><p>Every change ends as a draft pull request with proof and a second-model review.</p></li></ul>
</div></section>`,
    );

  const variantC = () =>
    page(
      "c/",
      "The install line is the page",
      `<section class="proto-c-hero"><div class="wrap">
  <h1>One line sets up your coding agents on this Mac.</h1>
  <p class="lead">Paste it into Terminal. Hedge installs Claude Code rules, skills, and a review flow, and saves your answers in a private GitHub repo. Then type <code>/build</code> in T3 Code.</p>
  ${copyLine(installLine)}
  <p class="after" style="text-align:center"><a href="https://t3.codes" target="_blank" rel="noopener">You also need T3 Code for Mac</a> · <span class="proto-flag missing">Not built yet · get.sh stops on macOS</span></p>
  ${counts(handPath)}
  <p class="after" style="text-align:center"><a href="../a/">Or let an agent in T3 Code do it</a></p>
</div></section>
<section class="band band-tight" aria-labelledby="see-h"><div class="wrap proto-transcript">
  <h2 id="see-h">What you see next</h2>
  <pre class="proto-term">${[
    "▶ Install the basics",
    "  ✓ Git, gh, Bun and T3 Code are installed",
    "▶ Sign in to GitHub  (step needs you, about 1 min)",
    "  ✓ Sign in to GitHub",
    "? Which packs do you want?",
    "  ✓ Pull requests, Orchestration, Communication, Memory",
    "? Which AI plans do you pay for?",
    "  ✓ Claude",
    `  ✓ Created the private repo ${you}/${you}-hedge`,
    "▶ Set up this Mac: hedge apply installs your packs",
    "▶ Sign in to Claude  (step needs you, about 1 min)",
    "▶ Check everything",
    "✓ Hedge is set up.",
    "Paste this into a new thread in T3 Code to start:",
    "  /build <what you want to build>",
  ]
    .map(termLine)
    .join("\n")}</pre>
  <p class="after"><a class="link-arrow" href="../first-run/">Every step, with each sign-in and question</a></p>
</div></section>`,
    );

  const lessonBase = "https://posthog.github.io/hedge/assets/lessons/what-hedge-is";

  const startScript = `<script>
(() => {
  const steps = [...document.querySelectorAll("[data-step]")];
  document.querySelectorAll('[data-copy="start-text"], #start-t3, #by-hand [data-copy-text]').forEach((control) => control.setAttribute("data-advance", ""));
  const asked = Number(new URLSearchParams(location.search).get("step"));
  let current = asked >= 1 && asked <= steps.length ? asked - 1 : location.hash === "#by-hand" ? 1 : 0;
  const show = (scroll) => {
    steps.forEach((step, position) => {
      step.hidden = position > current;
      step.classList.toggle("done", position < current);
      step.classList.toggle("now", position === current);
    });
    if (scroll) steps[current].scrollIntoView({ behavior: "smooth", block: "start" });
  };
  show(false);
  document.querySelectorAll("[data-back]").forEach((control) => control.addEventListener("click", () => {
    current = steps.indexOf(control.closest("[data-step]"));
    show(true);
  }));
  document.querySelectorAll("[data-advance]").forEach((control) => control.addEventListener("click", () => {
    if (steps.indexOf(control.closest("[data-step]")) !== current || current === steps.length - 1) return;
    current += 1;
    show(true);
  }));
  const byHand = document.getElementById("by-hand");
  if (byHand && location.hash === "#by-hand") byHand.open = true;
})();
</script>`;

  const start = () =>
    page(
      "start/",
      "Get started",
      `<section class="hero hero-small"><div class="wrap">
  <h1 style="margin-bottom:18px">Get <mark>started</mark>.</h1>
  <p class="lead">Two steps, then your agent leads. You need a GitHub account and a Claude plan.</p>
  <p><span class="proto-flag open">Not run on a real Mac yet</span></p>
</div></section>
<section class="band band-tight"><div class="wrap">
  <ol class="proto-steps proto-flow">
    <li data-step="1"><div>
      <h3>Download T3 Code</h3>
      <button type="button" class="proto-back" data-back>Back to this step</button>
      <p>T3 Code is the app your agents work in. Get the desktop app for Mac, move it to Applications, and open it.</p>
      <p class="proto-choice"><a class="btn btn-yellow big" href="https://t3.codes" target="_blank" rel="noopener" data-advance>Download</a><button type="button" class="btn btn-line big" data-advance>I already have it</button></p>
      <p class="tags">${flag("outside")}</p>
    </div></li>
    <li data-step="2"><div>
      <h3>Paste the start prompt</h3>
      <button type="button" class="proto-back" data-back>Back to this step</button>
      <p>Start a new thread in T3 Code and paste this prompt. Your agent asks a few questions as cards, opens each sign-in in your browser, and installs Hedge on this Mac. You pick your packs there.</p>
      ${kit.promptCard("start", "Your start prompt", startPromptText)}
      <p class="tags">${flag("missing", "The Mac path of SETUP.md")}</p>
      <details class="proto-byhand" id="by-hand"><summary>Or set it up by hand, in Terminal</summary>
        <p>Paste this line into Terminal. Setup asks its questions there: packs, AI plan, and the name of your profile repo.</p>
        ${copyLine(installLine)}
        <p class="tags">${flag("missing", "Changes 1 to 4")}</p>
      </details>
    </div></li>
    <li data-step="3"><div>
      <h3>How Hedge works</h3>
      <p>Your agent is setting up. Watch this while it runs, and answer its cards when they come.</p>
      <div class="proto-video"><video controls preload="none" crossorigin="anonymous" poster="${lessonBase}.jpg" src="${lessonBase}.mp4"><track kind="captions" src="${lessonBase}.vtt" srclang="en" label="English" default></video></div>
      <p class="proto-note">Prototype note: this is today's lesson “What Hedge is”. It shows two boxes in the cloud. A new video about the build flow on a Mac is planned.</p>
      <ul class="proto-points">
        <li><span><b>Your profile.</b> A private GitHub repo with your answers. Every machine you add reads it.</span></li>
        <li><span><b>Packs.</b> Sets of workflows, such as a draft pull request for every fix. You turn a pack on as a whole.</span></li>
        <li><span><b>Then /build.</b> When setup is done, start a new thread in your project and type <code>/build</code> and what you want.</span></li>
      </ul>
      <p>Later, take another machine into your Hedge with <code>hedge devbox add &lt;ssh host&gt;</code>, and promote any machine to the hub with <code>hedge hub here</code>. <a href="../first-run/">Every step of the first run</a></p>
    </div></li>
  </ol>
</div></section>${startScript}`,
    );

  const screen = ({ kind, lines }: Screen, where: string) => {
    const body = kind === "terminal" ? `<pre class="proto-term">${lines.map(termLine).join("\n")}</pre>` : `<pre class="paper">${lines.map(esc).join("\n")}</pre>`;
    return `<div class="proto-screen ${kind}"><div class="chrome"><i></i><i></i><i></i>${esc(where)}</div>${body}</div>`;
  };

  const frameItem = (frame: Frame) =>
    `<li class="proto-frame ${frame.demo}"><h3>${esc(frame.title)}</h3>${screen(frame.screen, frame.where)}<p class="tags">${frame.explainer ? `<span class="proto-flag explainer">Explainer</span>` : ""}${markFlags(frame.marks)}${frame.questions ? `<span class="proto-flag mark">× ${frame.questions}</span>` : ""}${demoFlag(frame.demo)}${flag(frame.status, frame.change)}${frame.when ? `<span class="proto-flag when">${esc(frame.when)}</span>` : ""}</p><p>${esc(frame.note)}</p></li>`;

  const live = (frames: Frame[]) => frames.filter((frame) => frame.demo === "live").length;

  const pathSection = (id: string, title: string, lead: string, frames: Frame[]) => `<section class="band band-tight" id="${id}" aria-labelledby="${id}-h"><div class="wrap">
  <h2 id="${id}-h">${title}</h2>
  <p class="lead">${lead}</p>
  ${counts(frames)}
  <p class="after">${frames.length} steps. ${live(frames)} are worth showing live in a demo; the rest can be done before it starts.</p>
  <ol class="proto-board">${frames.map(frameItem).join("")}</ol>
</div></section>`;

  const firstRun = () =>
    page(
      "first-run/",
      "The first run, step by step",
      `<section class="hero hero-small"><div class="wrap">
  <h1>The first run on a <mark>Mac</mark>, step by step.</h1>
  <p class="lead">From the T3 Code download to the first <code>/build</code>, taken from the setup code and SETUP.md as they are today. A step marked “Not built yet” waits on a change from the gap list. A dashed tag says when a step shows up at all.</p>
  <p class="after"><span class="proto-flag open">Not run on a real Mac yet</span> Every step here is read from the code and the T3 Code source. Nobody has run it on a real Mac.</p>
  <p class="after">The sign-ins and prompts a person always meets on a plain Mac: the Claude sign-in on T3 Code's Welcome page, the Command Line Tools prompt, and the GitHub device sign-in. The higher count adds every step that can show up: the plan Claude and ChatGPT, SSH hosts, the open-app dialog, and the goal question.</p>
  <p class="proto-paths"><a class="btn btn-yellow" href="#agent">With an agent in T3 Code</a><a class="btn btn-line" href="#hand">By hand in Terminal</a></p>
  <p class="after">For a demo of 5 to 7 minutes: a blue frame is worth showing live. A dotted “Before the demo” step can be done before it starts.</p>
  <p class="after"><span class="proto-flag explainer">Explainer</span> The first card asks “What parts of Hedge do you want to learn about?”: T3 Code, Hedge, Your profile, The packs. While the long steps run, the agent explains what the person picked: first what Hedge is, then the packs in general and the profile, then one explainer for each pack they picked. Each explainer frame says whether it is in the code today.</p>
</div></section>
${pathSection("agent", "With an agent in T3 Code", "The main path, as the README starts today: the agent runs the install on this Mac itself and asks on question cards.", agentPath)}
${pathSection("hand", "By hand in Terminal", "The same setup from one line in Terminal. Setup asks its questions in the terminal.", handPath)}
<section class="band band-tight" aria-labelledby="grow-h"><div class="wrap">
  <h2 id="grow-h">After the first build: grow</h2>
  <p class="lead">T3 Connect and a second machine come after the first build, not before it. Sign in with T3 Connect in T3 Code's Settings to see your threads on your phone. Then take any machine, Linux or Mac, into your Hedge with <code>hedge devbox add &lt;ssh host&gt;</code>. At any point, promote one of your machines to the hub with <code>hedge hub here</code>: a dedicated hub, or a node that also does the hub's work.</p>
  <p class="tags">${flag("unverified", "Linux outside Coder, change 10")}${flag("missing", "A Mac to add, or a Mac as the hub")}${flag("today", "hedge hub here on Linux")}</p>
</div></section>`,
    );

  const describe: Record<string, string> = {
    "b/": "Start now, grow to the cloud: one machine today, any machine later, and any machine can become the hub.",
    "start/": "Get started in two steps: download T3 Code, then paste the start prompt. Then it moves on to how Hedge works, with the lesson video.",
    "first-run/": "Every step of the first run on both paths, with each sign-in, question and explainer, and what to show live in a demo.",
  };

  const indexItem = (item: Page, text: string) => `<li><a href="${item.path}"><b>${esc(item.label)}</b><span>${esc(text)}</span></a></li>`;

  const index = () =>
    kit.frame({
      root: "../../",
      title: "PROTOTYPE · The first ten minutes on a Mac",
      description: "A throwaway prototype of the Hedge site for a Mac-first start.",
      body: `${banner}${stylesheet}<section class="hero hero-small"><div class="wrap">
  <h1>The first ten minutes on a <mark>Mac</mark>.</h1>
  <p class="lead">A throwaway prototype, round 2. The first screen, the start route, and the first run as a storyboard. Arrow keys switch screens.</p>
  <ul class="proto-index">${cycle.map((item) => indexItem(item, describe[item.path]!)).join("")}</ul>
  <h2 style="margin-top:40px">Round 1, kept to compare</h2>
  <ul class="proto-index">${roundOne.map((item) => indexItem(item, `${leadTag[variants.find((variant) => `${variant.key}/` === item.path)!.lead]}. Bet: ${variants.find((variant) => `${variant.key}/` === item.path)!.bet}`)).join("")}</ul>
</div></section>`,
    });

  return [
    { path: `${base}/index.html`, html: index() },
    { path: `${base}/a/index.html`, html: variantA() },
    { path: `${base}/b/index.html`, html: variantB() },
    { path: `${base}/c/index.html`, html: variantC() },
    { path: `${base}/start/index.html`, html: start() },
    { path: `${base}/first-run/index.html`, html: firstRun() },
  ];
}
