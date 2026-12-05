The fresh-eyes lane's second opinion on the whole change. Read it as a senior
engineer who sees it for the first time:

- Does the code do what the goal and the commits claim?
- Can a reviewer follow the resulting behavior from the PR description and
  its evidence? Check consequential claims against the observed results,
  capture scope, and freshness. Name inaccessible or missing proof as a gap.
- Anything that looks wrong in any area: logic, edge cases, error handling,
  races, names, structure, or tests.
- The part of the change you would ask the author about first.
