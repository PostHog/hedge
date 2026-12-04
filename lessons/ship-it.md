---
title: Ship it
shelf: build
for: Your first proven pull request, before you ship it.
after: You know what runs in every mode, what each mode decides and when it asks you, which phrase moves one pull request to draft, ready, or merge, who approves, and what still waits for you.
---

## Who decides, and when it ships

Your first build is back. A draft pull request. Tested, reviewed, and proven. Two questions are left. Who decides, and when it ships. One thread can open several pull requests. A stack of changes. Or parallel lanes in a map. Each pull request walks one path. Draft. Ready. Merge. Then the rollout. Your thread's mode decides how often you are asked. And a phrase moves one pull request.

## Some work runs in every mode

Some work never waits for you. In every mode, the agent writes the tests. It gets CI green. It fixes or answers every review bot comment. And it runs the proof gate. All of that happens before it comes to you. The merge gate holds in every mode too. The agent never merges past a failed gate. Only you can override one. And after any merge, in every mode, it watches the deploy and the rollout.

## Your mode is a dial

Your mode is a dial. It sets how often the agent stops to ask you. Mode supervised asks before every decision. Mode auto decides the routine calls. Mode full decides alone, with a council for hard calls. Supervised is the default. Only you turn the dial. Say mode supervised, mode auto, or mode full.

## Mode supervised asks you often

First, mode supervised. CI and the bots are green before it comes to you. So you never babysit a broken build. But it asks you before every decision. The plan. The review level, low, medium, or high. Each proof gap. Each design choice. Each hold or park. It stops at the draft. You read it, and you mark it ready yourself.

## Mode auto brings one merge card

Mode auto decides the routine calls itself. The plan. The review level. Small proof gaps. It lists every decision in a table on the merge card. It marks the pull request ready. It keeps CI green, and answers the bots. Is an approval bot set? Then its verdict goes on the card too. Once the merge gate holds, it brings you one merge card. You say merge, or keep it open. Some things still come to you at once. A big proof gap. A secret only you hold. A security finding, or a policy refusal. A destructive action you did not ask for. A new public contract, or a one-way door.

## Mode full runs on its own

Mode full makes every call alone. Hard calls go to a council of models. Such as a gap on a critical change, or a one-way door. Each model scores the call out of ten. It runs up to three rounds, to reach nine. Then it merges on a green gate. And it sends you one report at the end. But some stops hold even here. A failed merge gate. A guard or policy refusal. A destructive action you did not ask for. A secret or sign-in only you hold. A review that GitHub requires, or a danger area. It never bypasses branch protection. Each stop parks only that part. The rest goes on.

## A phrase moves one pull request

Side by side, each mode sets a default stop. Supervised stops at the draft. Auto stops at ready. Full merges. That default covers every pull request in the thread. Say this thread opened three. Say a phrase with one number, and only that one moves. There is one phrase for each stop. First, draft PR. It holds that pull request at the draft. Even in mode auto or full. Second, ready PR. It takes it to ready, with one merge card. Even in mode supervised or full. Third, ship it. It merges it once approved. Even in mode supervised or auto. Who approves is a second question. A teammate, by default. Or say stamp it, for your approval bot. You can combine them. Stamp it, ready PR. Or stamp it, ship it.

## The merge gate holds in every mode

Every merge waits for the same gate. Before auto brings a merge card. Before full, or ship it, merges. Every check is green. Every bot finding is fixed, or answered. The proof gate is green. A teammate or your bot approved it. And no question from a teammate waits for you. Does a teammate ask a question? Then the merge holds, until you answer. The agent never merges past a failed gate. Only you can override it.

## Then it watches the rollout

Merged is not done. In every mode, the agent watches the rollout. It waits for the deploy. Then it reads the errors and the logs. A risky change ships behind a feature flag. The flag turns on for your team first. Then for ten percent of users. Then half. Then everyone. A low-risk change skips the middle steps. A change with no flag gets a check an hour after the deploy. Before each step, it checks again. Between checks, the thread settles. It leaves your inbox. It comes back only with a problem.

## A bad sign turns it back

What if the errors climb? The agent checks again, half an hour later. Still bad? Then it turns the flag back a step. Fewer users see the change. It starts the fix in a new thread. It prepares a revert, but does not open it. Then it asks you, with the evidence and your options. From then on, the flag moves forward only when you say so. Or once a fix has shipped.

## Stamp it uses your approval bot

Some teams have an approval bot. It reads a pull request, and approves it. Name yours once, with one setting. Then say stamp it. Now the bot approves, not a teammate. That is all stamp it does. Your mode, or a phrase, still decides the stop. Want the bot to approve, and merge? Say stamp it, ship it. But some code always goes to a person. Such as sign-in and permissions. Secrets. Billing. Database migrations. Code that another team owns? Then it asks you first. With no bot set, a teammate approves as usual.

## Pick your pace

So pick how often you are asked. Supervised asks before each decision. Auto decides the routine, and brings one merge card. Full decides alone, with a council, and stops only where it must. For one pull request, say the phrase for its stop. Draft PR. Ready PR. Ship it. Say stamp it, and your bot approves. In every mode, the merge gate holds. And the rollout is watched. Start in mode supervised. Move up once you trust the proof.
