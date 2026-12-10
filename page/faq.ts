export type Faq = { id: string; question: string; answer: string; more?: string[] };

export type FaqTopic = { title: string; faqs: Faq[] };

export const faqTopics: FaqTopic[] = [
  {
    title: "What Hedge is",
    faqs: [
      {
        id: "what-is-hedge",
        question: "What is Hedge?",
        answer: "Hedge is the process around your coding agents: the rules, skills, and workflows that turn Claude Code and Codex into a team that ships.",
        more: [
          "At its core is the `/build` skill. It brings together proven agent workflows, such as maps of tickets for big work, a QA swarm of reviewers, and a council of models for hard calls, so you get them without becoming an expert in each one.",
        ],
      },
      {
        id: "devbox-or-hedge",
        question: "How is Hedge different from a devbox or a cloud VM?",
        answer: "A devbox is the compute. Hedge is the workflows and orchestration that run on it.",
        more: ["Hedge does not make machines. It sets up the ones you bring, such as your Mac, a Linux VM, or your team's devboxes, and links them. The [Coder pack](packs/coder/) makes Coder workspaces your devboxes."],
      },
      {
        id: "what-is-different",
        question: "What makes Hedge different from other agent setups?",
        answer: "Proof is built into the workflow. An agent cannot skip or fake the quality and proof checks before a pull request is ready.",
        more: [
          "Every change comes back tested, reviewed by a second model, and proven to work. Each gap the agent could not prove is reported, needs an explicit accept on the record (yours in mode supervised, the agent's in modes auto and full), and goes into the pull request description.",
          "So you can trust that the agents checked their work, and ship pull requests without reading every line of the code.",
        ],
      },
      {
        id: "cost",
        question: "What does Hedge cost?",
        answer: "Hedge is free and open source under the MIT license. You pay only for your AI plans and for any machines you add.",
      },
    ],
  },
  {
    title: "Agents and AI plans",
    faqs: [
      {
        id: "any-plan",
        question: "Is Hedge tied to Claude or Codex?",
        answer: "No. Use any plan or agent that T3 Code runs, such as Antigravity or OpenCode, and switch provider in the middle of a thread.",
        more: ["Hedge is built for Claude Code and Codex first. Switching models mid-thread and running subagents on several providers at once are part of [T3 Code](https://t3.codes). For example, start a thread on Claude for research, switch to another provider to build, and ask the `council` skill to let several models weigh in on a hard call."],
      },
      {
        id: "share-subscriptions",
        question: "Can my machines share my subscriptions?",
        answer: "Yes. With the [Hub pack](packs/hub/), the hub holds your Claude and Codex subscriptions in one proxy, and every machine goes through it.",
        more: ["The proxy, CLIProxyAPI, balances the load: it puts the subscription whose quota resets first on top. This starts to pay off with more than two subscriptions. Until then, you can sign in on each machine."],
      },
    ],
  },
  {
    title: "Machines",
    faqs: [
      {
        id: "need-a-hub",
        question: "Do I need an always-on hub?",
        answer: "No. Hedge starts on your Mac. Add an always-on Linux VM when you want agents that keep working while your Mac sleeps.",
        more: ["The hub is a role, not a special machine. Make one of your always-on machines the hub, and it gets more services: it links your other machines, keeps your pack secrets, and can share your subscriptions and MCP servers with them."],
      },
      {
        id: "which-machines",
        question: "Which machines can join my Hedge? Must they be on a tailnet?",
        answer: "Any Linux machine you reach over SSH. Hedge does not need a tailnet.",
        more: ["That includes AWS EC2, Hetzner, a Coder workspace, or a box at home. Adding another Mac, such as a Mac mini, over SSH comes next."],
      },
      {
        id: "phone",
        question: "Can I close my laptop and follow my agents from my phone?",
        answer: "Yes. Let the work run on always-on machines, and read and steer every thread from T3 Code on your Mac or your phone.",
        more: ["Turn on T3 Connect in T3 Code, in Settings → Sharing & access, to see every machine there."],
      },
      {
        id: "localhost",
        question: "Can I open an app that runs on a remote machine in my browser?",
        answer: "Yes. Forward its port with Coder or Tailscale, or open it in T3 Code, whose newest releases tunnel a machine's localhost into the app.",
        more: ["Agents can also drive a browser on that machine to check their own work."],
      },
      {
        id: "setup-once",
        question: "Do I set up skills and MCP servers on each machine?",
        answer: "No. Every machine reads the same private profile repo, so your packs, skills, and agent instructions follow you.",
        more: ["With the [MCP gateway](packs/mcp-gateway/), the hub signs in to your MCP servers once for all your Linux machines. A Mac reaches it only when the hub is a Coder workspace."],
      },
    ],
  },
  {
    title: "Working with Hedge",
    faqs: [
      {
        id: "build",
        question: "What does /build do?",
        answer: "Type `/build` and say what you want. Small work goes straight to a pull request. Big work becomes a map of tickets that the thread shapes with you first.",
        more: ["Side work you agree to gets its own thread, so the thread you write in stays on its task. `/build` comes with the [Orchestration pack](packs/orchestration/)."],
      },
      {
        id: "read-the-code",
        question: "Do I still have to read the code?",
        answer: "Not line by line. Every pull request comes back proven and reviewed, and you pick how much you stay in the loop: mode supervised, auto, or full.",
        more: ["Mode supervised asks you at each decision. Mode auto aligns with you on scope up front and brings you one merge question. Mode full decides and merges on its own. See the [Quality gates pack](packs/pull-requests/)."],
      },
      {
        id: "loops-per-repo",
        question: "Can the nightly loops run on more than one repo?",
        answer: "Yes. Add one entry for each repo to `orchestration.loops`, each with its own project, quality area, critical paths, signal source, and ledger.",
        more: ["Each entry needs a `ledger` directory of its own. One entry may leave it out and use `orchestration.loopLedger`."],
      },
      {
        id: "goals-file",
        question: "The impact check asks for a goals file. Do I need one?",
        answer: "No. Without a goals file, the impact check simply starts your request.",
        more: ["With one, it checks whether new work pays into your goals, and names the metric that shows it worked. Ask your agent to set up `orchestration.goals` with you from your sprint or quarterly planning."],
      },
      {
        id: "own-infrastructure",
        question: "Can I use my team's own infrastructure, such as an AI gateway or an egress proxy?",
        answer: "Yes, through a [custom pack](extend/). Hedge is built first for people who come from a local setup, not for teams that already run their own cloud orchestration.",
      },
    ],
  },
];
