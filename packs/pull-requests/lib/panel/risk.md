Is the change safe against a hostile caller, and does it hold up at real scale
and through a deploy?

Security: a finding names the source, the sink, the missing control, an
exploit request, and why it is reachable. Drop a finding that misses one of
them. Also drop these findings: defense in depth, a missing header, and a
rate limit without an exploit chain.

- Access control on every method and action of a changed endpoint,
  permissions that allow by default, tenant scoping (IDOR), and mass
  assignment through writable fields.
- Injection: SQL in values and identifiers, shell, SSRF and open redirects,
  path traversal, XSS sinks, template injection, prompt injection that reaches
  a tool or an output sink.
- Secrets and personal data in code, logs, error reports, or URLs.
- Authentication: token checks, constant-time comparison, OAuth state and
  redirect checks, sessions on credential change, webhook signatures.
- Expensive work before authentication, and unbounded limits from the caller.
- CI and dependencies: `pull_request_target` with the PR head, loose pins,
  new install scripts.

Production:

- Performance: N+1 queries, a missing index on a new filter, unbounded loads,
  memory that grows with the input, missing pagination, unbounded date ranges.
- Migrations: lock type and duration, a reversible path, old and new code
  running side by side during the deploy, deploy order.
- Contracts: changed request or response shapes, serialized formats read by
  other services, cached data written in the old format.
- Reliability: timeouts, retries without a cap, missing idempotency on side
  effects, swallowed errors, cache invalidation on every serving path,
  cleanup of resources.
- Rollout: risky behavior behind a feature flag, safe behavior when the flag
  is off, manual deploy steps.
- Observability: logs or metrics where data is dropped or limited, and enough
  signal to see the change fail in production.

Grade:

- Grade the diff with the `merge-risk` rubric and the merge-risk rules in
  `pr-description`, from the hunks and the saved proofs, without the block
  in the body. End with a
  `GRADE: <low|medium|high> | <the category verdict that sets it, and its gap>`
  line after `COVERED`.
- Check the owed proofs against `PROOF.md` of the `qa-swarm` skill. A persisted input, a
  boundary format, or a high grade with no owed proof is a finding.
