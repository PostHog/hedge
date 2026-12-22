# Threads

- The thread that owns a PR keeps its watch until it hands back or transfers it. When you delegate research, a prototype or a lane, use a subthread, not a new top-level thread.
- Maps live in the issues of the repo in `orchestration.tracker`. When that is not set, they live in the GitHub repo of the profile directory that `~/.config/hedge/machine.json` names.
- `waits.md`: before you open a PR, end a turn that waits, or settle or hand over a thread that owns a PR.
- After a T3 restart, shells, waits, watches and question cards may be gone. Check each one's live state, then start it or ask again. Before you repeat a command that writes somewhere, check whether the write already landed. If you cannot tell, do not repeat it, and tell me.
