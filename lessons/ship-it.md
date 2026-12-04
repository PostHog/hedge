---
title: Ship it
shelf: build
for: Your first proven pull request, before you ship it.
after: You know the three stops, how the mode picks one, which phrase changes it for one pull request, who approves, and what still waits for you.
---

## How far should it go?

Your first build is back. A draft pull request. Tested, reviewed, and proven. One question is left. How far should it go? Every pull request takes one path. The path has three stops. Draft. Ready. Merge. Your thread's mode picks the stop. And a phrase can change it.

## The mode sets the stop

Each thread runs in a mode. Mode supervised is the default. It stops at the draft. It asks you before each decision. You read the pull request first. Then you mark it ready yourself. Mode auto goes one stop further. It marks the pull request ready. Then it brings you one merge card. Mode full goes all the way. It decides alone, and merges. Only you switch the mode. Say mode supervised, mode auto, or mode full.

## A phrase changes one pull request

Is one pull request different? Then say so. Say draft PR, and it holds at the draft. Even in mode full. Say ship it, and it merges once approved. Even in mode supervised. The phrase covers that pull request only. The mode stays as it was. Who approves is a second question. By default, a teammate does.

## The merge waits for a gate

The merge stop is no blank check. The merge waits for a gate. Every check is green. Every bot finding is fixed, or answered. A teammate or your bot approved it. And no comment from a teammate waits for you. Does a teammate ask a question? Then the merge holds, until you answer. Is the change risky? Or a one-way door? Then it asks you first. In mode full, it asks a council of models.

## Then it watches the rollout

Merged is not done. In every mode, the agent watches the rollout. It waits for the deploy. Then it reads the errors and the logs. A risky change ships behind a feature flag. The flag turns on for your team first. Then for ten percent of users. Then half. Then everyone. A low-risk change skips the middle steps. A change with no flag gets a check an hour after the deploy. Before each step, it checks again. Between checks, the thread settles. It leaves your inbox. It comes back only with a problem.

## A bad sign turns it back

What if the errors climb? The agent checks again, half an hour later. Still bad? Then it turns the flag back a step. Fewer users see the change. It starts the fix in a new thread. It prepares a revert, but does not open it. Then it asks you, with the evidence and your options. From then on, the flag moves forward only when you say so. Or once a fix has shipped.

## Stamp it uses your approval bot

Some teams have an approval bot. It reads a pull request, and approves it. Name yours once, with one setting. Then say stamp it. Now the bot approves, not a teammate. That is all stamp it does. Your mode still decides the merge. Want the bot to approve, and merge? Say stamp it, ship it. But some code always goes to a person. Such as sign-in and permissions. Secrets. Billing. Database migrations. Code that another team owns? Then it asks you first. With no bot set, a teammate approves as usual.

## Pick your pace

So the mode sets your pace. Supervised stops at the draft. Auto stops at ready, with one merge card. Full merges on its own. A phrase changes one pull request. Draft PR holds it. Ship it merges it. Stamp it hands approval to your bot. In every mode, the rollout is watched. Start in mode supervised. Move up once you trust the proof.
