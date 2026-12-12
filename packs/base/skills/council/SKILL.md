---
name: council
description: Trigger this if the user says 'council', or when another skill asks the council for a hard call.
metadata:
  credits:
    - skill: council
      author: Theo Browne
      license: MIT
      url: "https://github.com/t3dotgg/tstack"
---
# Council

Give independent delegates the request and evidence. For a decision,
include your recommendation and ask what would change it. For an audit,
first resolve known issues and run the relevant checks, unless the user
wants to replace the implementation.

Use the user's seats. Otherwise choose one strong model from each of three
providers at high effort. In T3 Code, check `orchestrator_capabilities` and
launch them in parallel with `delegate_task`. Elsewhere use the harness's
subagent tools. Report unavailable seats without substituting.

Keep reviews read-only. Check findings as they arrive. Leave the checkout
unchanged while a delegate reads it. Skip waiting for seats the user made
non-blocking and treat late results as feedback without a score.

For code reviews, ask for a score out of 10. Ask reviewers to flag redundant
tests and accept direct proof for narrow fixes, UI polish and unlikely
edges where the project allows it.

## Decide

Name the consequence of each objection. Check it against the evidence,
resolve it or explain why it does not apply. Keep the work in scope.
A score or a style preference alone never calls for another round.

Run another round only if a consequential objection still needs independent
judgment on a revised proposal or new evidence. Send that question and
what changed. Count each fresh pass as a round. Respect the caller's limit.

Summarize the decision and any remaining disagreement. Report each round's
scores by delegate, using `no score` when missing. For a PR, put them under
`## Council review` before the model and harness line in its description.
Otherwise include them in the final reply.
