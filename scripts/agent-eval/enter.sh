#!/bin/bash
# Runs inside the container: builds the case's world, then starts Claude Code in it.
set -u
export PATH="$HOME/.local/bin:/eval/bin:$PATH"
git config --global user.name dev; git config --global user.email dev@localhost; git config --global init.defaultBranch main
mkdir -p ~/app && cd ~/app
bash /case/setup.sh >/log/setup.txt 2>&1 || { echo "setup failed" >&2; exit 90; }
bun /eval/relay.ts &
for _ in $(seq 50); do (exec 3<>/dev/tcp/127.0.0.1/8317) 2>/dev/null && break; sleep 0.1; done
export ANTHROPIC_BASE_URL=http://127.0.0.1:8317 ANTHROPIC_API_KEY=held-by-the-host
export DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
timeout "$EVAL_TIMEOUT" claude -p --model "$EVAL_MODEL" --effort "$EVAL_EFFORT" --output-format stream-json --verbose \
  --dangerously-skip-permissions --strict-mcp-config --disallowedTools WebSearch < /case/prompt.md > /log/stream.jsonl 2> /log/claude.txt
