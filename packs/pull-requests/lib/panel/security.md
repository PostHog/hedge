Does the change preserve the access and data handling rules for each actor?

Risk checks common controls on every PR. Here, follow the same identity
and permissions across each step of a changed operation, including service
calls, queued work and retries. Use the code, configuration and tests.

- Verify who can perform the operation, which tenant and resources it covers,
  and how each method and entry point enforces the same rule. Check that a
  missing or failed permission check denies access before work starts.
- Check that each delegated permission and token stays within its intended
  audience, scope and lifetime.
- For guards, parsers and redaction, compare the accepted, rejected and
  redacted results with the contract. Cover encodings, case conventions,
  path formats, alternate syntax, references and concurrent calls even
  when examples are missing from the docs or tests.
- For data from callers, files, services, models or other tenants, verify
  validation and encoding at the point of use. Include queries, command
  arguments, paths, URLs, templates and output across service boundaries.
- Verify where credentials and private data are read, sent, stored, logged
  or cached, who can read them and when access ends.
- Check that file paths, symbolic links, environment variables, arguments
  and child processes stay within the intended sandbox and machine permissions.

For each finding, cite the rule, the code or test that shows a different
result and the consequence under intended use. If you cannot verify a
control, report the missing evidence as a minor in FINDINGS. Name the
check or test needed to confirm it. Do not assume the control failed.
