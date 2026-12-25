import { homedir, hostname } from "node:os";
import { runCommand, stdoutPrinter } from "../../base/lib/command.ts";
import { modelFor } from "../../base/lib/models.ts";
import { optionalStringSetting, stringSetting } from "../../base/lib/settings.ts";
import { launchScratchThread, withT3Session } from "../../base/lib/t3/index.ts";
import { Coder } from "../../coder/lib/coder.ts";
import { capture } from "../../hub/lib/process.ts";
import { withoutMacNodes } from "../../hub/lib/hub-transport.ts";
import { devboxesOf, quote, shellLimitMs } from "../../hub/lib/machine.ts";
import { modelAnalyst, modelAsk } from "../lib/dream/analyze.ts";
import { checkerPrompt, checkerSchema, type Verdict } from "../lib/dream/audit.ts";
import { finderPrompt, finderSchema, readerPrompt, readerSchema } from "../lib/dream/check.ts";
import { answerPrompt, answerSchema, gradePrompt, gradeSchema, pickPrompt, pickSchema } from "../lib/dream/quiz.ts";
import { answerPrompt as examAnswerPrompt, answerSchema as examAnswerSchema, askPrompt, askSchema, condensePrompt, condenseSchema, rewritePrompt, rewriteSchema } from "../lib/dream/tune.ts";
import { boundedSpawn } from "../lib/dream/spawn.ts";
import { dreamCommand, dreamPeers, type DreamIo } from "../lib/dream/command.ts";

const home = homedir();
const env = Bun.env;

function boxes() {
  const coderUrl = optionalStringSetting("hub.coderUrl", env);
  const template = optionalStringSetting("hub.boxTemplate", env);
  if (!coderUrl || !template) return undefined;
  const coder = new Coder({ home, env, coderUrl, template });
  return { running: async () => (await coder.boxes(30_000)).filter((box) => box.status === "running").map((box) => box.name), ssh: (box: string, command: string) => coder.ssh(box, command, undefined, 120_000) };
}

const stdout = stdoutPrinter();
const io: DreamIo = {
  home,
  env,
  self: env.CODER_WORKSPACE_NAME ?? hostname(),
  cwd: process.cwd(),
  now: Date.now,
  print: (text) => stdout.print(text.endsWith("\n") || !text ? text : `${text}\n`),
  say: (line) => console.error(line),
  peers: () => dreamPeers(stringSetting("hub.alias", env), withoutMacNodes(devboxesOf(env, home), env), hostname()),
  onPeer: (alias, command) => capture(["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", alias, `bash -lc ${quote(command)}`], { timeoutMs: shellLimitMs }),
  boxes,
  git: (args) => capture(["git", ...args], { timeoutMs: shellLimitMs }),
  analyst: () => modelAnalyst(modelFor("lookup", env), home, env, boundedSpawn()),
  checker: () => modelAsk<Verdict>(modelFor("survey", env), home, env, boundedSpawn(), checkerPrompt, checkerSchema),
  factReader: () => modelAsk(modelFor("survey", env), home, env, boundedSpawn(), readerPrompt, readerSchema),
  factFinder: () => modelAsk(modelFor("survey", env), home, env, boundedSpawn(), finderPrompt, finderSchema),
  quizModels: () => {
    const survey = modelFor("survey", env);
    return {
      pick: modelAsk(survey, home, env, boundedSpawn(), pickPrompt, pickSchema),
      answer: modelAsk(survey, home, env, boundedSpawn(), answerPrompt, answerSchema),
      grade: modelAsk(modelFor("implementation", env), home, env, boundedSpawn(), gradePrompt, gradeSchema),
    };
  },
  tuneModels: () => {
    const [survey, implementation] = [modelFor("survey", env), modelFor("implementation", env)];
    return {
      ask: modelAsk(implementation, home, env, boundedSpawn(), askPrompt, askSchema),
      condense: modelAsk(survey, home, env, boundedSpawn(), condensePrompt, condenseSchema),
      answer: modelAsk(survey, home, env, boundedSpawn(), examAnswerPrompt, examAnswerSchema),
      grade: modelAsk(implementation, home, env, boundedSpawn(), gradePrompt, gradeSchema),
      rewrite: modelAsk(implementation, home, env, boundedSpawn(), rewritePrompt, rewriteSchema),
    };
  },
  launch: (title, prompt) => withT3Session((client) => launchScratchThread(client, { title, prompt, row: modelFor("implementation", env) }), { home, scopes: ["orchestration:read", "orchestration:operate"] }),
};

await runCommand(async () => {
  try {
    return await dreamCommand(Bun.argv.slice(2), io);
  } finally {
    await stdout.written();
  }
}, "hedge dream");
