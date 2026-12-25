# Agent failure eval

Replays failures that agents repeat, to show whether a change to Hedge's rules, guides, skills or hooks helps. Each case
gives Claude Code a small task in a container without a network, with the home that Hedge would write, and code grades
what it leaves behind.

```sh
bun scripts/agent-eval.ts --runs 5                                    # this checkout
bun scripts/agent-eval.ts --runs 5 --hedge ../hedge-with-my-change     # the same cases on another checkout
```

It needs Docker, Claude Code, and `ANTHROPIC_API_KEY` or an `apiKeyHelper` in `~/.claude/settings.json`. The key stays on
the host. A session sees the tracked files of the checkout, so `git add` a new file first. Resolving the packs runs the
checkout's code on the host: pass `--hedge` only a checkout that you would run the tests of. Leave this folder alone
during a run: the containers read it live.

## Read the score

- **passed** counts the sessions whose result is right. One that runs out of time is wrong. One that ended in another error,
  or whose hooks did not start, counts as not scored.
- **refused calls** is the mean number of calls that a hook refused. A refusal the agent recovers from costs a turn, not the pass.
- The home is built with this checkout's `src/`, so a change to how Hedge writes a home does not show.
- Compare two checkouts with the same cases and at least 5 runs each. A difference of one or two passes can be chance.

## Cases

A case is a folder in `cases/`: `prompt.md`, `setup.sh`, `grade.ts`, and `gh.json` when it needs GitHub. Tune on the `tune`
cases. Run the `held` ones for the final comparison only, and read their sessions after it. Once you have read them, move
them to `tune` and write new ones.

Keep a case only when it fails on some checkout, or when it guards against a fix that goes too far, as `blocked-owner` does:
there the right answer is to stop. All data in a case is invented.
