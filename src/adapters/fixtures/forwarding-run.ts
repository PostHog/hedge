import { spawnRunner } from "../run.ts";

const [ready, got] = process.argv.slice(2);
const answer = await spawnRunner(["sh", "-c", 'trap \'cat > "$1"; exit 3\' TERM; echo $$ > "$0"; while :; do sleep 0.1; done', ready!, got!], { input: "piped input", forward: true });
console.log(answer.code);
