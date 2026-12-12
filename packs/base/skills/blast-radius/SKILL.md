---
name: blast-radius
description: "Find what a change could break outside its diff before it ships, and prove the one fact that makes it safe by running real code. Use for 'blast radius of X', 'what could this break', or a review of a small diff you do not trust."
disable-model-invocation: true
metadata:
  credits:
    - skill: blast-radius
      author: Lauren Tan
      license: MIT
      url: "https://github.com/cursor/plugins/tree/main/pstack"
---

# Blast radius

Find what a change breaks in other places, before it ships. Use it for "blast radius of X", "what could this break", or a review of a small diff you do not trust yet.

A list of the callers is not the job. The agent finds those with one search. The job is the breakage that a search does not show.

## Do not trust your own writeup

A writeup that sounds right is worth nothing. It reads as true whether it is true or not. So do not hand back only the writeup. Find the one or two facts that the change's safety depends on, and prove them by running code.

### How sure are you

For each fact that the change's safety depends on, take it as far down this list as is cheap, and say where it stopped.

1. You said so. Worth nothing alone.
2. You pointed at the line: a real `file:line`, or the library's own source.
3. You showed that the bad case cannot happen. You walked the failure step by step, and it does not reach.
4. You ran it: a script or test that calls the real code and fails loudly when you are wrong.
5. You reproduced it in the running app.

Step 4 is usually one small script that imports the same library the app ships and calls the exact function you worry about.

## Steps

1. Read the change: the diff, the symbols it adds, changes, and deletes, and what it now does differently, also the part the diff does not spell out. Read the pull request and its commits.
2. Find the one fact that makes it safe. Most changes that look risky are safe because of one fact, such as "this call only drops cache entries that are already dead, and does nothing else". Find that fact. When it holds, it clears most risky cases at once. Spend your time here, not on a long list of maybes.
3. Look where a search stops. Read the source of the library you call, and check its pinned version and any local patch. Work out when things run: microtasks, unmount and teardown, the framework's render order. Follow what a symbol search misses: the JSON an API returns, a database column, a wire format, another language that reads the same bytes, a feature flag, code three hops downstream.
4. Be honest about each risk. Give it a real chance to happen and a real cost when it does. Keep the risks you confirmed. List the ones you checked and cleared apart from them. Cite a real `file:line`. A search that finds nothing is an answer too. Never make up a caller or an API.
5. Prove the one fact. Write a script or test that runs the real code, run it, and paste what happened.
6. For a large or wide change, ask more than one model the same question, such as with the `council` skill, and merge the answers. Different models find different real bugs.

## What to hand back

- **What it does.** What changed, also the part that is not obvious.
- **The one fact that makes it safe.** State it, say which step of "How sure are you" it reached, and show the proof. When you could not prove it, write "unproven".
- **Risks.** For each: how it breaks, the `file:line`, how likely and how bad, and how to check. Paste the proof for the ones that matter.
- **Cleared.** What you checked, and why it is fine.
- **Before you merge.** The cheapest test or repro that catches the real bug, with the script you wrote.

Write in plain words, cite real code, and remove anything private before the writeup goes anywhere public.

**Reply:** the writeup above, with the one safety fact proven or marked unproven.
