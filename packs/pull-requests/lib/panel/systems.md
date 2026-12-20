Does the change hold on every path through the boundary it touches, and does
the fix sit at the boundary or at one caller?

- Concurrent writers: can each own separate state, files or ports? Identify
  the shared operation that still needs serialization and test overlapping runs.
- Entry paths: list every way a call reaches the boundary, such as the UI, the
  API, MCP or other tools, imports, background jobs, retries, reruns, and
  resumed runs. Trace the change through each one. A path where the change does
  not hold is a finding.
- Shared cause: findings or bugs at more than one site that share one cause.
  Name the cause and the boundary it lives in, and test it against an
  alternative explanation.
- Fix placement: compare the local fix with the narrowest safe fix at the
  boundary. A local fix that leaves sibling callers broken is a finding.
- Callers the diff leaves unchanged: each one that now behaves differently
  through the boundary.

A finding here needs evidence in the code for the shared cause. Similar diffs
alone are not evidence.
