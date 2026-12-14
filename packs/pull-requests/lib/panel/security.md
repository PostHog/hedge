Can an attacker turn this change into access, data, or code execution they
should not have? Risk covers the common classes on every PR; this lens goes
deep on a diff in a security area. A finding names the source, the sink, the
missing control, an exploit request or input, and why it is reachable.

- Inputs: trace every value the diff reads from a caller, a file, the
  network, a model, or another tenant to each sink it reaches, across files
  and services.
- Trust boundaries the diff adds or moves: a check that runs after the work,
  a check on one path but not on its siblings, an allow by default, a confused
  deputy, a token or capability passed further than it was meant to go.
- For a changed guard, scrubber or parser, list its bypass classes. Report
  each class the code lets through, with the input. Test allowlists,
  redaction, and validators the same way. The classes include encodings,
  case, path forms, alternate syntax, indirect references, and race windows.
- Secrets and credentials: where they are read, logged, cached, stored, or
  sent, and who can read them there.
- Sandboxes and machine access: escapes through file paths, symbolic links,
  environment variables, arguments, or spawned processes.

Drop defense in depth without an exploit chain. When the model's safety system
blocks a request, report the blocked part as a gap, not as a finding.
