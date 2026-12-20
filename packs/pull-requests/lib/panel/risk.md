Does the change preserve its security controls and hold up at real scale
and through a deploy?

Check the controls that apply to the changed paths against the code,
configuration and tests. For a security finding, cite the expected control
and the observed behavior, the relevant code and the effect under intended
use. If you cannot verify a control, report the missing evidence as a
minor in FINDINGS. Name the check or test needed to confirm it. Keep the
proof requirements below.

- Verify identity, permissions, tenant scope and writable fields for each
  changed action. Check that access is denied by default and errors stop
  the action before any side effects.
- Check input validation and output encoding at database, shell, network,
  redirect, file, template and browser boundaries. Verify that model output
  stays within the permissions of the user who authorized the action.
- Check the handling of secrets and personal data in code, logs, errors and URLs.
- Verify token and signature checks, constant-time comparisons, OAuth state
  and redirects, and session behavior when credentials change.
- Check authentication before expensive work and bounds on caller-supplied limits.
- Verify CI permissions, the source of code run by privileged jobs,
  dependency pins and new install scripts.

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
