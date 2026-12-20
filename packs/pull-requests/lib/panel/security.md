Does the change preserve the access and data handling rules for each actor?

Read the code, configuration and tests. For each changed operation, follow
the same identity and permissions across each step, including service calls,
queued work and retries. Compare the result with the documented contract.

- Verify who can perform the operation, which tenant and resources it covers,
  when permission is checked and what happens on denial or a failed check.
- For guards, parsers and redaction, compare the accepted, rejected and
  redacted results with the contract. Use ordinary examples from the docs
  and tests. Check the result at the point of use.
- Verify where credentials and private data are read, sent, stored, logged
  or cached, who can read them and when access ends.
- Check that file access, environment variables, arguments and child
  processes stay within the intended sandbox and machine permissions.

For each finding, cite the rule, the code or test that shows a different
result and the consequence under intended use. Record any check you cannot
verify as a gap. Missing evidence alone does not establish a defect.
