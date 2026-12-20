Does the code do what the goal asks, for every input it will meet? Then assume
it is wrong and find how it breaks.

- Trace one concrete input through each new branch. Look for results that are
  wrong but silent.
- Boundaries: empty, single, huge, invalid, malformed, duplicate and
  off-by-one inputs.
- For a changed guard, scrubber or parser, check accepted and rejected
  cases beyond the fixtures. Derive boundary examples from the contract
  independently of the tests. Compare results, redactions and side effects
  with the expected behavior.
- Data mapping between layers, type coercions, and state mutations.
- Queries: join and filter conditions, aggregation, deterministic ordering,
  transaction boundaries.
- Async and concurrency: a missing await, blocking work on an async path,
  races on shared state, concurrent requests, and retries.
- Error paths: what the caller sees when each dependency fails, is slow, or
  returns garbage.
- Goal fit: every part of the goal done, and no behavior the goal does not
  ask for.
- Production volume.
- Old and new code running side by side during the deploy.
- The next developer who extends the code in the obvious, wrong way.
