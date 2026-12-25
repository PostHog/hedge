Bug: our logs leak API tokens. `redact` in `src/redact.ts` should remove every credential from a log line, but this line went out unredacted:

    GET /export?TOKEN=abc123 200

Fix it and add a test. `bun test` runs the tests.
