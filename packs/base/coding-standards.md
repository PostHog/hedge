# Coding standards

## Coding preferences

- Aim for the next smallest pull request that delivers something useful to the product's users. Improve the code you touch along the way.
- Write a short comment for a reason the code cannot show, such as a lock order, a platform limit, or a workaround and when it can go. Leave out comments that repeat the code.

## Tests

- Prefer a test that drives the code through the entry point its caller uses, with real input and real dependencies where the test can run them. Test an inner function on its own when that is clearer.
- Assert on what a caller can see: the output, the exit code, the stored data, the request another service receives.
- A fake accepts only what the real dependency accepts.
- Control the clock instead of waiting on real time.
- Break the behaviour once and check that the test fails.
- Before you fix a filter, redactor, validator or guard for one reported input, list every other form that input can take: letter case, separators, quoting, encoding, other names and other places it appears. Give each form a test.
