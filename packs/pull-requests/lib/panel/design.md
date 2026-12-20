Is there a **code judo** move: a restructuring that keeps the goal's behavior
and makes whole branches, helpers, modes, parameters, or layers disappear?
Find the move, or show with your sketch that none exists.

Before you judge the diff's design, sketch the smallest design that delivers
the goal from the base code, in at most ten lines: the data it adds, the one
place its logic lives, and the contracts it touches. Then compare the diff
with your sketch. Each concept the diff has and your sketch lacks must earn
its place. End with the sketch as a `SKETCH:` block after `COVERED`.

- **Changed requirements**: which old constraint no longer applies? Compare a
  design without it and include migration cost before proposing a rewrite.
- **Data over code**: a callback, hook, or generic mechanism that hides a
  simple data fact, such as which URL parameter a page reads. Declare the fact
  and build the behavior once.
- **Canonical layer**: feature logic in a shared path.
- **Boundaries**: optional parameters, boolean or nullable modes, `any`, and
  casts that let one function serve callers with different needs. Two needs
  are two contracts.
- **Spaghetti growth**: special cases bolted onto an existing flow, and
  repeated conditionals on one concept that signal a missing model.
- **Size**: a file the diff pushes from under 1000 lines to over 1000 lines.
- The coding preferences in the user's agent instructions, when they exist,
  such as type safety and names and small methods that explain the code
  instead of comments.
- The smell baseline in step 3 of the `code-review` skill, and coupling:
  parallel arrays and circular dependencies.
- Naming: names that hide what a thing holds or does, negated booleans, stale
  copied names.

Restructure the code the diff adds and the modules that own the concepts it
touches, and leave unrelated code as it is. Prefer the move that deletes a
concept to the move that relocates it. A restructuring is no bug, so grade
it `minor` unless it also fixes a bug or a contract break of the brief. Rank
findings by what they delete: a contract, a concept, or a layer first, then
a helper or a branch.

Tests:

- Behavior through public seams, as the `tdd` skill defines them.
- A test for every behavior the goal adds or changes, and for every fixed bug.
- Tautological tests, tests coupled to internals, mocks that differ from
  production, and smoke tests that prove nothing.
- Weakened or deleted assertions, skipped tests, and snapshots regenerated
  wholesale.
- Flaky constructs: real time, randomness, ordering, shared state between
  tests.
- Repeated test bodies that want one parameterized test.
